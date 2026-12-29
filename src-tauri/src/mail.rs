//! Tauri SMTP transport (plan e-invoicing, D12): sends the core's
//! `OutgoingMail` through lettre under one 30-second total deadline.
//!
//! A mail server delivers a message only once it has read the line with a
//! single dot that ends it. The sending thread asks the `Gate` before every
//! step, and must pass it before writing that line; the caller closes the
//! gate when the deadline passes. So a timeout is one of two things: the
//! gate was still open, and the message can no longer be delivered, or the
//! whole message was handed over and only the server's answer is missing.
//! No SMTP client can tell in the second case whether it was delivered.

use std::io::ErrorKind;
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use erp_core::mail::OutgoingMail;
use lettre::message::header::ContentType;
use lettre::message::{Attachment, Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::{Credentials, DEFAULT_MECHANISMS};
use lettre::transport::smtp::client::{SmtpConnection, Tls, TlsParameters};
use lettre::transport::smtp::commands::{Data, Mail, Rcpt};
use lettre::transport::smtp::extension::{ClientId, Extension, MailBodyParameter, MailParameter};
use lettre::transport::smtp::response::{Response, Severity};
use lettre::transport::smtp::Error as SmtpError;
use lettre::{Address, Message};

// `GatedBody` stops a send by unwinding its thread.
#[cfg(panic = "abort")]
compile_error!("mail.rs needs panic = \"unwind\"");

const TIMEOUT: Duration = Duration::from_secs(30);
const BODY_CHUNK: usize = 32 * 1024;

/// No `timeout:` here: the screens add "it may still be delivered" to that.
const NOT_SENT_MESSAGE: &str =
    "the mail server did not answer within 30 s; the message was not sent";
const UNCONFIRMED_MESSAGE: &str = "timeout: the message was handed to the mail server, which did \
    not confirm it within 30 s; it may still be delivered";
const LOST_MESSAGE: &str = "the connection was lost before the mail server confirmed the message; \
    it may still be delivered";

const OPEN: u8 = 0;
const HANDED_OVER: u8 = 1;
const CLOSED: u8 = 2;

/// Decides, once, whether the message may be completed.
struct Gate {
    state: AtomicU8,
    deadline: Instant,
}

/// The deadline has passed; the caller decides what that means.
#[derive(Debug, PartialEq)]
struct Expired;

impl Gate {
    fn new(limit: Duration) -> Self {
        Self {
            state: AtomicU8::new(OPEN),
            deadline: Instant::now() + limit,
        }
    }

    /// Time left for the next step.
    fn remaining(&self) -> Result<Duration, Expired> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || self.state.load(Ordering::SeqCst) == CLOSED {
            return Err(Expired);
        }
        Ok(left)
    }

    fn settle(&self, state: u8) -> bool {
        self.state
            .compare_exchange(OPEN, state, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// Claim the right to end the message, which lets the server deliver it.
    fn hand_over(&self) -> Result<(), Expired> {
        self.remaining()?;
        if self.settle(HANDED_OVER) {
            Ok(())
        } else {
            Err(Expired)
        }
    }

    /// Forbid ending the message, unless that already happened.
    fn close(&self) {
        self.settle(CLOSED);
    }

    fn handed_over(&self) -> bool {
        self.state.load(Ordering::SeqCst) == HANDED_OVER
    }
}

/// The message in pieces. lettre writes the ending dot when the pieces run
/// out, so running out is what passes the gate. An iterator cannot report an
/// error and stopping early would deliver half a message, so an expired gate
/// unwinds out of lettre instead (without a panic message).
struct GatedBody<'a> {
    chunks: std::slice::Chunks<'a, u8>,
    gate: &'a Gate,
}

impl<'a> Iterator for GatedBody<'a> {
    type Item = &'a [u8];

    fn next(&mut self) -> Option<&'a [u8]> {
        let chunk = self.chunks.next();
        let allowed = match chunk {
            Some(_) => self.gate.remaining().map(|_| ()),
            None => self.gate.hand_over(),
        };
        if let Err(expired) = allowed {
            panic::resume_unwind(Box::new(expired));
        }
        chunk
    }
}

enum SendError {
    Expired,
    Failed(String),
}

impl From<Expired> for SendError {
    fn from(_: Expired) -> Self {
        Self::Expired
    }
}

impl From<SmtpError> for SendError {
    fn from(error: SmtpError) -> Self {
        let mut source = std::error::Error::source(&error);
        while let Some(cause) = source {
            if let Some(io) = cause.downcast_ref::<std::io::Error>() {
                // Windows says TimedOut, Unix says WouldBlock.
                if matches!(io.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) {
                    return Self::Expired;
                }
            }
            source = cause.source();
        }
        Self::Failed(error.to_string())
    }
}

fn mailbox(address: &str, name: Option<&str>) -> Result<Mailbox, String> {
    let email = address
        .parse::<Address>()
        .map_err(|error| error.to_string())?;
    Ok(Mailbox::new(name.map(ToOwned::to_owned), email))
}

/// Mail without a Message-ID is often taken for spam. The sender's own domain
/// goes in it: the usual default, this PC's name, is nobody's business.
fn message_id(from_address: &str) -> String {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    let domain = from_address.rsplit('@').next().unwrap_or("localhost");
    let count = COUNT.fetch_add(1, Ordering::Relaxed);
    format!("<{nanos:x}.{:x}.{count:x}@{domain}>", std::process::id())
}

/// Build the MIME message: From (with optional name), To, Cc, Reply-To,
/// Subject and a mixed multipart body with the plain-text part plus one
/// attachment part per attachment.
pub fn build_message(mail: &OutgoingMail) -> Result<Message, String> {
    let mut builder = Message::builder()
        .from(mailbox(&mail.from_address, mail.from_name.as_deref())?)
        .subject(mail.subject.clone())
        .message_id(Some(message_id(&mail.from_address)));
    if let Some(reply_to) = &mail.reply_to {
        builder = builder.reply_to(mailbox(reply_to, None)?);
    }
    for address in &mail.to {
        builder = builder.to(mailbox(address, None)?);
    }
    for address in &mail.cc {
        builder = builder.cc(mailbox(address, None)?);
    }

    let mut multipart = MultiPart::mixed().singlepart(
        SinglePart::builder()
            .header(ContentType::TEXT_PLAIN)
            .body(mail.text.clone()),
    );
    for attachment in &mail.attachments {
        let content_type =
            ContentType::parse(&attachment.content_type).map_err(|error| error.to_string())?;
        let part = Attachment::new(attachment.filename.clone())
            .body(attachment.content.clone(), content_type);
        multipart = multipart.singlepart(part);
    }

    builder
        .multipart(multipart)
        .map_err(|error| error.to_string())
}

/// `ssl` is TLS from the first byte, `starttls` insists on the upgrade and
/// `none` never encrypts.
fn tls_mode(mail: &OutgoingMail) -> Result<Tls, String> {
    let parameters = || TlsParameters::new(mail.host.clone()).map_err(|error| error.to_string());
    match mail.security.as_str() {
        "ssl" => Ok(Tls::Wrapper(parameters()?)),
        "starttls" => Ok(Tls::Required(parameters()?)),
        "none" => Ok(Tls::None),
        other => Err(format!("unknown security mode: {other}")),
    }
}

/// Everything the sending thread needs.
struct Job {
    host: String,
    port: u16,
    tls: Tls,
    credentials: Option<Credentials>,
    message: Message,
}

fn arm(connection: &mut SmtpConnection, gate: &Gate) -> Result<(), SendError> {
    let left = gate.remaining()?;
    connection
        .set_timeout(Some(left))
        .map_err(|error| SendError::Failed(error.to_string()))
}

/// A positive answer of the wrong class belongs to another command.
fn expect(response: &Response, severity: Severity) -> Result<(), SendError> {
    if response.code().severity == severity {
        Ok(())
    } else {
        Err(SendError::Failed(format!(
            "unexpected reply code {}",
            response.code()
        )))
    }
}

/// The SMTP conversation of lettre's `SmtpTransport`, with the gate asked
/// before each step and every socket limited to the time left. Gives back
/// the connection once the server has accepted the message.
fn converse(job: &Job, gate: &Gate) -> Result<SmtpConnection, SendError> {
    let hello = ClientId::default();
    let wrapper = match &job.tls {
        Tls::Wrapper(parameters) => Some(parameters),
        _ => None,
    };
    let mut connection = SmtpConnection::connect(
        (job.host.as_str(), job.port),
        Some(gate.remaining()?),
        &hello,
        wrapper,
        None,
    )?;
    if let Tls::Required(parameters) = &job.tls {
        arm(&mut connection, gate)?;
        connection.starttls(parameters, &hello)?;
    }
    if let Some(credentials) = &job.credentials {
        arm(&mut connection, gate)?;
        connection.auth(DEFAULT_MECHANISMS, credentials)?;
    }

    let envelope = job.message.envelope();
    let body = job.message.formatted();
    let mut options = Vec::new();
    let mut addresses = envelope.from().into_iter().chain(envelope.to());
    if !addresses.all(|address| AsRef::<str>::as_ref(address).is_ascii()) {
        if !connection
            .server_info()
            .supports_feature(Extension::SmtpUtfEight)
        {
            return Err(SendError::Failed(
                "the mail server does not accept addresses with special characters".to_string(),
            ));
        }
        options.push(MailParameter::SmtpUtfEight);
    }
    if !body.is_ascii() {
        if !connection
            .server_info()
            .supports_feature(Extension::EightBitMime)
        {
            return Err(SendError::Failed(
                "the mail server does not accept 8-bit messages".to_string(),
            ));
        }
        options.push(MailParameter::Body(MailBodyParameter::EightBitMime));
    }

    arm(&mut connection, gate)?;
    connection.command(Mail::new(envelope.from().cloned(), options))?;
    for address in envelope.to() {
        arm(&mut connection, gate)?;
        connection.command(Rcpt::new(address.clone(), Vec::new()))?;
    }
    arm(&mut connection, gate)?;
    let ready = connection.command(Data)?;
    expect(&ready, Severity::PositiveIntermediate)?;

    arm(&mut connection, gate)?;
    let pieces = GatedBody {
        chunks: body.chunks(BODY_CHUNK),
        gate,
    };
    match connection.message_iter(pieces) {
        Ok(response) => expect(&response, Severity::PositiveCompletion).map(|()| connection),
        // A refusal is an answer: the message was not accepted.
        Err(error) if error.is_permanent() || error.is_transient() => {
            Err(SendError::Failed(error.to_string()))
        }
        Err(error) => match SendError::from(error) {
            SendError::Failed(detail) if gate.handed_over() => {
                Err(SendError::Failed(format!("{LOST_MESSAGE}: {detail}")))
            }
            other => Err(other),
        },
    }
}

/// Send one message; the whole send (name lookup, connect, TLS, login, data)
/// is bounded by 30 seconds.
pub fn send(mail: &OutgoingMail) -> Result<(), String> {
    send_within(mail, TIMEOUT)
}

fn send_within(mail: &OutgoingMail, limit: Duration) -> Result<(), String> {
    let job = Job {
        host: mail.host.clone(),
        port: mail.port,
        tls: tls_mode(mail)?,
        credentials: mail.username.as_ref().map(|username| {
            Credentials::new(username.clone(), mail.password.clone().unwrap_or_default())
        }),
        message: build_message(mail)?,
    };
    let gate = Arc::new(Gate::new(limit));
    let (sender, receiver) = mpsc::channel();
    // A thread, because the system's name lookup has no timeout of its own.
    let worker_gate = Arc::clone(&gate);
    thread::spawn(move || {
        let result = panic::catch_unwind(AssertUnwindSafe(|| converse(&job, &worker_gate)));
        match result {
            Ok(Ok(mut connection)) => {
                let _ = sender.send(Ok(()));
                // Say goodbye only after reporting success: a slow answer to
                // QUIT must not turn a sent message into a timeout.
                let _ = connection.set_timeout(Some(Duration::from_secs(2)));
                connection.abort();
            }
            Ok(Err(error)) => {
                let _ = sender.send(Err(error));
            }
            Err(cause) if cause.is::<Expired>() => {
                let _ = sender.send(Err(SendError::Expired));
            }
            Err(cause) => panic::resume_unwind(cause),
        }
    });

    let mut answer = receiver.recv_timeout(limit);
    if matches!(answer, Err(RecvTimeoutError::Timeout)) {
        gate.close();
        // The answer may have come in at the last moment.
        if let Ok(late) = receiver.try_recv() {
            answer = Ok(late);
        }
    }
    match answer {
        Ok(Ok(())) => Ok(()),
        Ok(Err(SendError::Failed(message))) => Err(message),
        Ok(Err(SendError::Expired)) | Err(RecvTimeoutError::Timeout) => {
            Err(if gate.handed_over() {
                UNCONFIRMED_MESSAGE
            } else {
                NOT_SENT_MESSAGE
            }
            .to_string())
        }
        Err(RecvTimeoutError::Disconnected) => Err(if gate.handed_over() {
            LOST_MESSAGE.to_string()
        } else {
            "mail send thread stopped unexpectedly".to_string()
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use erp_core::mail::MailAttachment;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::thread::JoinHandle;

    fn sample_mail() -> OutgoingMail {
        OutgoingMail {
            host: "smtp.example.test".to_string(),
            port: 587,
            security: "starttls".to_string(),
            username: Some("mailer".to_string()),
            password: Some("secret".to_string()),
            from_address: "billing@example.test".to_string(),
            from_name: Some("CodeWorks Billing".to_string()),
            reply_to: Some("support@example.test".to_string()),
            to: vec!["customer@example.test".to_string()],
            cc: vec!["finance@example.test".to_string()],
            subject: "Hello".to_string(),
            text: "Hello there".to_string(),
            attachments: vec![MailAttachment {
                filename: "invoice-017.pdf".to_string(),
                content_type: "application/pdf".to_string(),
                content: b"%PDF-1.4 invoice".to_vec(),
            }],
        }
    }

    #[test]
    fn builds_a_message_with_subject_and_attachment() {
        let message = build_message(&sample_mail()).expect("message");
        let formatted = String::from_utf8_lossy(&message.formatted()).to_string();
        assert!(formatted.contains("Subject: Hello"), "{formatted}");
        assert!(formatted.contains("invoice-017.pdf"), "{formatted}");
        assert!(formatted.contains("Message-ID: <"), "{formatted}");
        assert_ne!(message_id("a@shop.co"), message_id("a@shop.co"));
        assert!(message_id("a@shop.co").ends_with("@shop.co>"));
    }
    const LIMIT: Duration = Duration::from_millis(600);

    /// A mail server on this PC. `serve` gets the one connection; joining
    /// gives what it returns.
    fn fake_server<T: Send + 'static>(
        serve: impl FnOnce(TcpStream) -> T + Send + 'static,
    ) -> (u16, JoinHandle<T>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("address").port();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .expect("read timeout");
            serve(stream)
        });
        (port, server)
    }

    fn local_mail(port: u16, security: &str) -> OutgoingMail {
        OutgoingMail {
            host: "127.0.0.1".to_string(),
            port,
            security: security.to_string(),
            username: None,
            password: None,
            ..sample_mail()
        }
    }

    /// Everything the client still sends until it closes the connection.
    fn read_to_close(stream: &mut TcpStream) -> String {
        let mut bytes = Vec::new();
        if let Err(error) = stream.read_to_end(&mut bytes) {
            // Closing with unread data resets the connection.
            assert!(
                // Windows reports a dropped connection in either way.
                matches!(
                    error.kind(),
                    ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
                ),
                "{error}"
            );
        }
        String::from_utf8_lossy(&bytes).to_string()
    }

    /// Read until `end`; false when the client closed first.
    fn read_until(stream: &mut TcpStream, seen: &mut String, end: &str) -> bool {
        let from = seen.len();
        let mut buffer = [0u8; 4096];
        while !seen[from..].ends_with(end) {
            match stream.read(&mut buffer) {
                Ok(0) | Err(_) => return false,
                Ok(count) => seen.push_str(&String::from_utf8_lossy(&buffer[..count])),
            }
        }
        true
    }

    /// Answer commands up to and including `last`, each after `delay`.
    fn answer_until(stream: &mut TcpStream, last: &str, delay: Duration) -> String {
        let mut seen = String::new();
        let _ = stream.write_all(b"220 test\r\n");
        loop {
            let from = seen.len();
            if !read_until(stream, &mut seen, "\r\n") {
                return seen;
            }
            let command = seen[from..].to_string();
            thread::sleep(delay);
            let reply: &[u8] = if command.starts_with("DATA") {
                b"354 go\r\n"
            } else {
                b"250 ok\r\n"
            };
            let _ = stream.write_all(reply);
            if command.starts_with(last) {
                return seen;
            }
        }
    }

    #[test]
    fn maps_the_security_setting() {
        let mode = |security: &str| tls_mode(&local_mail(1, security));
        assert!(matches!(mode("ssl"), Ok(Tls::Wrapper(_))));
        assert!(matches!(mode("starttls"), Ok(Tls::Required(_))));
        assert!(matches!(mode("none"), Ok(Tls::None)));
        assert!(mode("tls").is_err());
    }

    #[test]
    fn ssl_starts_with_a_tls_handshake() {
        let (port, server) = fake_server(|mut stream| {
            let mut first = [0u8; 1];
            stream.read_exact(&mut first).expect("first byte");
            first[0]
        });
        assert!(send_within(&local_mail(port, "ssl"), LIMIT).is_err());
        assert_eq!(server.join().expect("server"), 0x16);
    }

    #[test]
    fn starttls_never_falls_back_to_plain_text() {
        let (port, server) = fake_server(|mut stream| {
            answer_until(&mut stream, "EHLO", Duration::ZERO) + &read_to_close(&mut stream)
        });
        let mail = OutgoingMail {
            username: Some("mailer".to_string()),
            password: Some("secret".to_string()),
            ..local_mail(port, "starttls")
        };
        let error = send_within(&mail, Duration::from_secs(5)).expect_err("no STARTTLS");
        assert!(error.contains("STARTTLS"), "{error}");
        let seen = server.join().expect("server");
        assert!(!seen.contains("AUTH") && !seen.contains("MAIL"), "{seen}");
    }

    #[test]
    fn none_sends_the_message_in_plain_text() {
        let (port, server) = fake_server(|mut stream| {
            let mut seen = answer_until(&mut stream, "DATA", Duration::ZERO);
            assert!(read_until(&mut stream, &mut seen, "\r\n.\r\n"));
            stream.write_all(b"250 queued\r\n").expect("reply");
            // QUIT is never answered, which must not matter.
            seen + &read_to_close(&mut stream)
        });
        assert_eq!(
            send_within(&local_mail(port, "none"), Duration::from_secs(10)),
            Ok(())
        );
        let seen = server.join().expect("server");
        assert!(seen.contains("MAIL FROM:<billing@example.test>"), "{seen}");
        assert!(seen.contains("RCPT TO:<customer@example.test>"), "{seen}");
        assert!(seen.contains("RCPT TO:<finance@example.test>"), "{seen}");
        assert!(seen.contains("invoice-017.pdf"), "{seen}");
        assert!(seen.ends_with("\r\n.\r\nQUIT\r\n"), "{seen}");
    }

    #[test]
    fn a_silent_server_times_out_as_not_sent() {
        for security in ["none", "starttls", "ssl"] {
            let (port, server) = fake_server(|mut stream| read_to_close(&mut stream));
            let started = Instant::now();
            assert_eq!(
                send_within(&local_mail(port, security), LIMIT),
                Err(NOT_SENT_MESSAGE.to_string())
            );
            assert!(started.elapsed() < LIMIT * 4, "{:?}", started.elapsed());
            // The client hangs up and never names a sender.
            assert!(!server.join().expect("server").contains("MAIL"));
        }
    }

    /// The old bug: a slow server kept the send going after the timeout.
    #[test]
    fn a_slow_server_gets_no_message_after_the_timeout() {
        let (port, server) = fake_server(|mut stream| {
            answer_until(&mut stream, "DATA", LIMIT / 3) + &read_to_close(&mut stream)
        });
        assert_eq!(
            send_within(&local_mail(port, "none"), LIMIT),
            Err(NOT_SENT_MESSAGE.to_string())
        );
        let seen = server.join().expect("server");
        assert!(seen.contains("EHLO"), "{seen}");
        assert!(!seen.contains("Subject:"), "{seen}");
    }

    #[test]
    fn a_missing_confirmation_says_it_may_still_be_delivered() {
        let (port, server) = fake_server(|mut stream| {
            let mut seen = answer_until(&mut stream, "DATA", Duration::ZERO);
            let whole = read_until(&mut stream, &mut seen, "\r\n.\r\n");
            read_to_close(&mut stream);
            whole
        });
        assert_eq!(
            send_within(&local_mail(port, "none"), Duration::from_secs(2)),
            Err(UNCONFIRMED_MESSAGE.to_string())
        );
        assert!(server.join().expect("server"));
    }

    #[test]
    fn a_connection_lost_after_the_message_is_not_called_unsent() {
        let (port, server) = fake_server(|mut stream| {
            let mut seen = answer_until(&mut stream, "DATA", Duration::ZERO);
            read_until(&mut stream, &mut seen, "\r\n.\r\n")
        });
        let error =
            send_within(&local_mail(port, "none"), Duration::from_secs(10)).expect_err("lost");
        assert!(error.starts_with(LOST_MESSAGE), "{error}");
        assert!(server.join().expect("server"));
    }

    #[test]
    fn a_refused_message_reports_the_servers_answer() {
        let (port, server) = fake_server(|mut stream| {
            let mut seen = answer_until(&mut stream, "DATA", Duration::ZERO);
            read_until(&mut stream, &mut seen, "\r\n.\r\n");
            let _ = stream.write_all(b"554 spam\r\n");
        });
        let error =
            send_within(&local_mail(port, "none"), Duration::from_secs(10)).expect_err("refused");
        assert!(error.contains("spam"), "{error}");
        assert!(!error.contains("delivered"), "{error}");
        server.join().expect("server");
    }

    #[test]
    fn a_closed_gate_stops_the_body_before_its_end() {
        let gate = Gate::new(Duration::from_secs(60));
        let mut body = GatedBody {
            chunks: b"abcd".chunks(2),
            gate: &gate,
        };
        assert_eq!(body.next(), Some(&b"ab"[..]));
        assert_eq!(body.next(), Some(&b"cd"[..]));
        gate.close();
        let cause = panic::catch_unwind(AssertUnwindSafe(|| body.next())).expect_err("stops");
        assert!(cause.is::<Expired>());
        assert!(!gate.handed_over());

        let gate = Gate::new(Duration::from_secs(60));
        assert_eq!(gate.hand_over(), Ok(()));
        gate.close();
        assert!(gate.handed_over());
    }
}
