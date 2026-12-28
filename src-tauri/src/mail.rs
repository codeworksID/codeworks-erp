//! Tauri SMTP transport (plan e-invoicing, D12): sends the core's
//! `OutgoingMail` through lettre under one 30-second total deadline.

use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use erp_core::mail::OutgoingMail;
use lettre::message::header::ContentType;
use lettre::message::{Attachment, Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::Credentials;
use lettre::transport::smtp::{SmtpTransport, SmtpTransportBuilder};
use lettre::{Address, Message, Transport};

const TIMEOUT_SECS: u64 = 30;
const TIMEOUT_MESSAGE: &str = "timeout: the mail server did not finish within 30 s";

fn mailbox(address: &str, name: Option<&str>) -> Result<Mailbox, String> {
    let email = address
        .parse::<Address>()
        .map_err(|error| error.to_string())?;
    Ok(Mailbox::new(name.map(ToOwned::to_owned), email))
}

/// Build the MIME message: From (with optional name), To, Cc, Reply-To,
/// Subject and a mixed multipart body with the plain-text part plus one
/// attachment part per attachment.
pub fn build_message(mail: &OutgoingMail) -> Result<Message, String> {
    let mut builder = Message::builder()
        .from(mailbox(&mail.from_address, mail.from_name.as_deref())?)
        .subject(mail.subject.clone());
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

fn transport_builder(mail: &OutgoingMail) -> Result<SmtpTransportBuilder, String> {
    let builder = match mail.security.as_str() {
        "ssl" => SmtpTransport::relay(mail.host.as_str()).map_err(|error| error.to_string())?,
        "starttls" => {
            SmtpTransport::starttls_relay(mail.host.as_str()).map_err(|error| error.to_string())?
        }
        "none" => SmtpTransport::builder_dangerous(mail.host.as_str()),
        other => return Err(format!("unknown security mode: {other}")),
    };
    let builder = builder
        .port(mail.port)
        .timeout(Some(Duration::from_secs(TIMEOUT_SECS)));
    let builder = match &mail.username {
        Some(username) => builder.credentials(Credentials::new(
            username.clone(),
            mail.password.clone().unwrap_or_default(),
        )),
        None => builder,
    };
    Ok(builder)
}

/// Send one message. The lettre call runs on a spawned thread so the
/// whole send (connect, TLS, login, data) is bounded by 30 seconds.
pub fn send(mail: &OutgoingMail) -> Result<(), String> {
    let message = build_message(mail)?;
    let transport = transport_builder(mail)?.build();
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let result = transport
            .send(&message)
            .map(|_| ())
            .map_err(|error| error.to_string());
        let _ = sender.send(result);
    });
    match receiver.recv_timeout(Duration::from_secs(TIMEOUT_SECS)) {
        Ok(result) => result,
        Err(RecvTimeoutError::Timeout) => Err(TIMEOUT_MESSAGE.to_string()),
        Err(RecvTimeoutError::Disconnected) => {
            Err("mail send thread stopped unexpectedly".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use erp_core::mail::MailAttachment;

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
    }
}
