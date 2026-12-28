//! Clock abstraction used for every timestamp in erp-core.

use std::time::{SystemTime, UNIX_EPOCH};

/// Current wall-clock time as unix seconds.
///
/// Callers that need a deterministic timestamp must use [`crate::Core::now`],
/// which layers the frozen override on top of this function.
pub fn system_now() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs() as i64,
        Err(_) => 0,
    }
}

/// Current wall-clock time as unix milliseconds (0 when the clock is before
/// the epoch or overflows).
pub fn system_now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(0),
        Err(_) => 0,
    }
}

/// Current wall-clock time in the machine's local timezone.
pub fn local_now() -> chrono::DateTime<chrono::Local> {
    chrono::Local::now()
}
