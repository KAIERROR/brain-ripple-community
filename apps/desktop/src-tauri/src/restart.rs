//! How long the app waits before it starts the Bridge again. tests/restart_delay.rs takes this file in too, so it uses
//! nothing else of the app.

use std::time::Duration;

/// A Bridge that ran this long was working; one that ended sooner counts as one more failed start.
const STEADY: Duration = Duration::from_secs(60);

/// Restart delays: 1 s, 2 s, 4 s … up to a minute.
pub fn backoff(attempt: u32) -> Duration {
    Duration::from_secs(1u64 << attempt.min(6)).min(Duration::from_secs(60))
}

/// The failed starts in a row.
#[derive(Default)]
pub struct Restarts {
    failed: u32,
}

impl Restarts {
    /// The wait after a Bridge that ran for `ran` (zero: it never started). Only the time counts: a Bridge says that it
    /// runs before the server has answered it.
    pub fn wait_after(&mut self, ran: Duration) -> Duration {
        if ran >= STEADY {
            self.failed = 0;
        }
        let wait = backoff(self.failed);
        self.failed = self.failed.saturating_add(1);
        wait
    }
}
