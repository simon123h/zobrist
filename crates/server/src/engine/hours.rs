//! The time that each account has left for the engine, and how long all of them together may use it
//! in a month.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use time::OffsetDateTime;
use tokio::sync::OwnedSemaphorePermit;
use tokio::task::{JoinHandle, spawn_blocking};
use tokio::time::{Duration, Instant, sleep, sleep_until, timeout, timeout_at};
use zobrist_engine::remote::Reason;

use super::TimeLeft;
use crate::log::Event;
use crate::storage::Storage;

/// Lies beside the folders of the accounts. An older version of the server leaves it alone.
const FILE: &str = "engine.json";
const VERSION: u8 = 1;
/// How much time is written down as used before it is used.
const PIECE: u64 = 60;
/// How long the disk may take to write that down. The next piece is due this long before its use.
pub(super) const WRITING: Duration = Duration::from_secs(10);
/// How long the engine rests after a start that failed.
const RECOVERY: Duration = Duration::from_secs(1);

#[derive(Deserialize, Serialize)]
struct Stored {
    version: u8,
    #[serde(flatten)]
    book: Book,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Book {
    /// What all accounts together may use in a month.
    shared_seconds: u64,
    /// What they used. An account that is deleted gives nothing of it back.
    used_seconds: u64,
    month: Month,
    /// How many changes administrators have made. An analysis changes only the time.
    revision: u64,
    /// The balance of each account that has the engine. It stays here when it is used up.
    accounts: BTreeMap<String, TimeLeft>,
    /// What analyses took from each of these balances. No more than that comes back to it.
    #[serde(skip)]
    taken: BTreeMap<String, u64>,
}

/// The month that the used time belongs to, such as `2026-12`.
#[derive(Clone, Copy, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(into = "String", try_from = "String")]
struct Month {
    year: u16,
    month: u8,
}

impl Month {
    fn now() -> Self {
        let now = OffsetDateTime::now_utc();
        Self {
            year: u16::try_from(now.year()).unwrap_or_default(),
            month: now.month().into(),
        }
    }
}

impl From<Month> for String {
    fn from(Month { year, month }: Month) -> Self {
        format!("{year:04}-{month:02}")
    }
}

impl TryFrom<String> for Month {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        text.split_once('-')
            .and_then(|(year, month)| {
                let year = year.parse().ok()?;
                let month = month.parse().ok()?;
                Some(Self { year, month })
            })
            .filter(|month| (1..=12).contains(&month.month) && String::from(*month) == text)
            .ok_or("Expected a month such as 2026-12.")
    }
}

impl Book {
    /// Begins a new month and forgets the accounts that no longer exist. A clock that goes back
    /// gives no used time back.
    fn turn(&mut self, month: Month, storage: &Storage) {
        if month > self.month {
            self.month = month;
            self.used_seconds = 0;
        }
        self.accounts.retain(|id, _| storage.account(id).is_some());
    }
}

#[derive(Clone)]
pub(super) struct Hours(Arc<Shared>);

struct Shared {
    path: PathBuf,
    storage: Storage,
    /// Held while the file changes. Whoever only reads the book never waits for the disk.
    file: Mutex<()>,
    /// Nothing if the file cannot be read. Then nobody has the engine, and the file stays as it
    /// is for whoever repairs it.
    book: Mutex<Option<Book>>,
}

impl Hours {
    pub(super) fn open(storage: Storage) -> Self {
        let path = storage.shared_file(FILE);
        let book = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .ok()
                .filter(|stored: &Stored| stored.version == VERSION)
                .map(|stored| stored.book),
            // Nobody has the engine until an administrator says so.
            Err(error) if error.kind() == ErrorKind::NotFound => Some(Book {
                month: Month::now(),
                ..Book::default()
            }),
            Err(_) => None,
        };
        let forget = book.as_ref().is_some_and(|book| {
            let mut accounts = book.accounts.keys();
            accounts.any(|id| storage.account(id).is_none())
        });
        let hours = Self(Arc::new(Shared {
            path,
            storage,
            file: Mutex::default(),
            book: Mutex::new(book),
        }));
        if forget {
            // If this fails, the next analysis does it.
            hours.change(|_| Ok(())).ok();
        }
        hours
    }

    fn stored(&self) -> MutexGuard<'_, Option<Book>> {
        // Every change is one assignment, so a panic elsewhere leaves nothing half done.
        self.0.book.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The book as it stands, unless its file is damaged.
    pub(super) fn book(&self) -> Option<Book> {
        let mut book = self.stored().clone()?;
        book.turn(Month::now(), &self.0.storage);
        Some(book)
    }

    /// Changes the book on disk first, so that a failure leaves the old state in use.
    fn change<T>(&self, change: impl FnOnce(&mut Book) -> Result<T, Reason>) -> Result<T, Reason> {
        let _file = self.0.file.lock().unwrap_or_else(PoisonError::into_inner);
        let mut book = self.stored().clone().ok_or(Reason::Unavailable)?;
        book.turn(Month::now(), &self.0.storage);
        let answer = change(&mut book)?;
        self.write(&book).map_err(|_| Reason::Unavailable)?;
        *self.stored() = Some(book);
        Ok(answer)
    }

    fn write(&self, book: &Book) -> io::Result<()> {
        let folder = self.0.path.parent().ok_or(ErrorKind::InvalidInput)?;
        fs::create_dir_all(folder)?;
        let mut staged = NamedTempFile::new_in(folder)?;
        let stored = Stored {
            version: VERSION,
            book: book.clone(),
        };
        serde_json::to_writer(&mut staged, &stored)?;
        staged.as_file().sync_all()?;
        staged.persist(&self.0.path)?;
        // Otherwise the old file can come back after a power cut, and with it used time.
        #[cfg(unix)]
        fs::File::open(folder)?.sync_all()?;
        Ok(())
    }

    pub(super) fn share(&self, by: &str, seconds: u64) -> Result<(), Reason> {
        self.change(|book| {
            if seconds != book.shared_seconds {
                self.log(by, Event::EngineLimitChanged { seconds })?;
                book.revision += 1;
            }
            book.shared_seconds = seconds;
            Ok(())
        })
    }

    /// Adds time to the balance of an account, or takes some back. Taking back all of it takes the
    /// engine away too. Changes nothing and answers `false` if an administrator has changed the
    /// book since the given revision.
    pub(super) fn credit(
        &self,
        by: &str,
        account: String,
        revision: u64,
        seconds: i64,
    ) -> Result<bool, Reason> {
        self.change(|book| {
            if revision != book.revision {
                return Ok(false);
            }
            let before = book.accounts.remove(&account);
            let from = before.map_or(0, |balance| balance.seconds_left);
            let to = from.saturating_add_signed(seconds);
            let after = (to > 0).then_some(TimeLeft { seconds_left: to });
            if after.is_none() {
                book.taken.remove(&account);
            }
            if before != after {
                let account = account.clone();
                self.log(by, Event::EngineTimeChanged { account, from, to })?;
                book.revision += 1;
            }
            book.accounts
                .extend(after.map(|balance| (account, balance)));
            Ok(true)
        })
    }

    fn log(&self, by: &str, event: Event) -> Result<(), Reason> {
        let log = self.0.storage.log();
        log.add(by, event).map_err(|_| Reason::Unavailable)
    }

    /// The balance of an account, if it has the engine.
    pub(super) fn left(&self, account: &str) -> Option<TimeLeft> {
        self.stored().as_ref()?.accounts.get(account).copied()
    }

    /// Writes down the next minute as used, or less if there is not that much left.
    fn take(&self, account: &str) -> Result<u64, Reason> {
        self.change(|book| {
            let balance = book.accounts.get_mut(account).ok_or(Reason::Hours)?;
            let shared = book.shared_seconds.saturating_sub(book.used_seconds);
            let seconds = match (balance.seconds_left, shared) {
                (0, _) => return Err(Reason::Hours),
                (_, 0) => return Err(Reason::SharedHours),
                (own, shared) => own.min(shared).min(PIECE),
            };
            balance.seconds_left -= seconds;
            *book.taken.entry(account.to_owned()).or_default() += seconds;
            book.used_seconds += seconds;
            Ok(seconds)
        })
    }

    /// Replaces the time that was taken for an analysis by the time that it used.
    fn settle(&self, account: &str, taken: u64, used: u64) -> Result<(), Reason> {
        self.change(|book| {
            let rest = taken.saturating_sub(used);
            let more = used.saturating_sub(taken);
            // An account that lost the engine meanwhile gets nothing back, even if it has a new
            // balance by now.
            if let Some(balance) = book.accounts.get_mut(account) {
                let taken = book.taken.entry(account.to_owned()).or_default();
                let back = rest.min(*taken);
                *taken -= back;
                let left = balance.seconds_left.saturating_add(back);
                balance.seconds_left = left.saturating_sub(more);
            }
            // A new month has forgotten what was taken before it.
            book.used_seconds = book.used_seconds.saturating_sub(rest) + more;
            Ok(())
        })
    }
}

/// The time of one analysis. It is written down as used before it is used, so a crash of the
/// server never leaves used time out.
pub(super) struct Meter {
    hours: Hours,
    account: String,
    start: Instant,
    taken: u64,
    /// The next piece, while it is being written down.
    next: Option<JoinHandle<Result<u64, Reason>>>,
    /// Kept until the time is settled, so that the next analysis knows what is left.
    _place: OwnedSemaphorePermit,
}

impl Meter {
    /// Begins with the first piece, or tells why there is none.
    pub(super) async fn start(
        hours: Hours,
        account: String,
        place: OwnedSemaphorePermit,
    ) -> Result<Self, Reason> {
        let mut meter = Self {
            hours,
            account,
            start: Instant::now(),
            taken: 0,
            next: None,
            _place: place,
        };
        let first = timeout(WRITING, meter.extend()).await;
        meter.start = Instant::now();
        match first {
            Ok(Ok(())) => Ok(meter),
            Ok(Err(reason)) => Err(reason),
            Err(_) => {
                meter.cancel();
                Err(Reason::Unavailable)
            }
        }
    }

    /// What the account has left now.
    pub(super) fn seconds(&self) -> u64 {
        let left = self.hours.left(&self.account);
        self.taken
            .saturating_add(left.map_or(0, |balance| balance.seconds_left))
            .saturating_sub(self.start.elapsed().as_secs())
    }

    /// When the time that was taken so far is over.
    fn end(&self) -> Instant {
        self.start + Duration::from_secs(self.taken)
    }

    /// Takes one piece after the other until there is none, and tells why when the time is over.
    pub(super) async fn run(&mut self) -> Reason {
        loop {
            let end = self.end();
            sleep_until(end - WRITING).await;
            let now = Instant::now();
            // The start of the engine may have outlasted the time. The disk gets its time even so.
            let due = if end > now { end } else { now + WRITING };
            match timeout_at(due, self.extend()).await {
                Ok(Ok(())) => {}
                Ok(Err(reason)) => {
                    sleep_until(end).await;
                    return reason;
                }
                Err(_) => return Reason::Unavailable,
            }
        }
    }

    /// Takes the next piece. Whoever stops waiting for it can wait again later.
    async fn extend(&mut self) -> Result<(), Reason> {
        let next = self.next.get_or_insert_with(|| {
            let (hours, account) = (self.hours.clone(), self.account.clone());
            spawn_blocking(move || hours.take(&account))
        });
        let taken = next.await;
        self.next = None;
        self.taken += taken.map_err(|_| Reason::Unavailable)??;
        Ok(())
    }

    /// Counts the time since the start, without holding up the player for it. A second that has
    /// begun counts.
    pub(super) fn stop(mut self) {
        let time = self.start.elapsed();
        tokio::spawn(async move { self.settle(time).await });
    }

    /// Counts nothing, because the engine never began to work. The next analysis waits a moment.
    pub(super) fn cancel(mut self) {
        tokio::spawn(async move {
            self.settle(Duration::ZERO).await;
            sleep(RECOVERY).await;
            drop(self);
        });
    }

    /// Writes down the time that counts.
    async fn settle(&mut self, time: Duration) {
        if self.next.is_some() {
            self.extend().await.ok();
        }
        let taken = self.taken;
        let begun = u64::try_from(time.as_millis().div_ceil(1000)).unwrap_or(u64::MAX);
        // The analysis ends a moment after its time is over, and that moment is free.
        let used = time.as_secs().max(begun.min(taken));
        if used != taken {
            let (hours, account) = (self.hours.clone(), self.account.clone());
            // If this fails, the account loses little more than a minute.
            let settle = move || hours.settle(&account, taken, used);
            drop(spawn_blocking(settle).await);
        }
    }
}
