//! Who did what and when, for the administrators. Each day is one file with a line per entry, so
//! an old day goes without a change to the others.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write as _};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tokio::task::spawn_blocking;

use crate::ApiError;
use crate::administration::authorize;
use crate::storage::{Person, PlanLimits, Storage, Tier, is_false};

const DAY: u64 = 24 * 60 * 60;
const KEPT_DAYS: u64 = 90;
const SHOWN: usize = 1_000;

const FAILED: ApiError = ApiError(StatusCode::INTERNAL_SERVER_ERROR, "Cannot read the log.");

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Event {
    SignedUp,
    SignedIn,
    /// The person has no account ID before the first sign-in, so these two name the address.
    Invited {
        email: String,
        storage_bytes: u64,
    },
    Uninvited {
        email: String,
    },
    Activated {
        account: String,
        storage_bytes: u64,
    },
    Blocked {
        account: String,
    },
    StorageChanged {
        account: String,
        storage_bytes: u64,
        /// Whether the account follows its plan from here on.
        #[serde(default, skip_serializing_if = "is_false")]
        by_plan: bool,
    },
    TierChanged {
        account: String,
        tier: Tier,
    },
    LimitsChanged(PlanLimits),
    EmailsOn {
        to: String,
    },
    EmailsOff,
    /// In seconds. An account whose time was taken back to zero no longer has the engine.
    EngineTimeChanged {
        account: String,
        from: u64,
        to: u64,
    },
    /// What all accounts together may use in a month.
    EngineLimitChanged {
        seconds: u64,
    },
    /// Read what the account used.
    Looked {
        account: String,
        reason: LookReason,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum LookReason {
    Support,
    Error,
    Abuse,
}

/// Names its accounts by ID only, so the log always shows their current name and address.
#[derive(Deserialize, Serialize)]
struct Entry {
    /// Seconds since 1970.
    time: u64,
    by: String,
    #[serde(flatten)]
    event: Event,
}

impl Entry {
    fn accounts(&self) -> impl Iterator<Item = &str> {
        let about = match &self.event {
            Event::Activated { account, .. }
            | Event::Blocked { account }
            | Event::StorageChanged { account, .. }
            | Event::TierChanged { account, .. }
            | Event::EngineTimeChanged { account, .. }
            | Event::Looked { account, .. } => Some(account.as_str()),
            Event::SignedUp
            | Event::SignedIn
            | Event::Invited { .. }
            | Event::Uninvited { .. }
            | Event::LimitsChanged(_)
            | Event::EmailsOn { .. }
            | Event::EmailsOff
            | Event::EngineLimitChanged { .. } => None,
        };
        about.into_iter().chain([self.by.as_str()])
    }
}

fn now() -> io::Result<u64> {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?;
    Ok(time.as_secs())
}

#[derive(Clone)]
pub(super) struct Log(Arc<Shared>);

struct Shared {
    folder: PathBuf,
    writing: Mutex<()>,
}

/// The newest entries first.
#[derive(Default)]
struct Newest {
    entries: Vec<Entry>,
    more: bool,
    damaged: bool,
}

impl Log {
    pub(super) fn open(folder: PathBuf) -> Self {
        let log = Self(Arc::new(Shared {
            folder,
            writing: Mutex::default(),
        }));
        let shared = Arc::downgrade(&log.0);
        // Old days have to go on a server that nobody uses too. The next request that needs the
        // log tries again after an error here.
        thread::spawn(move || {
            while let Some(shared) = shared.upgrade() {
                let log = Self(shared);
                let writing = log.writing();
                log.days().unwrap_or_default();
                drop(writing);
                drop(log);
                thread::sleep(Duration::from_secs(DAY));
            }
        });
        log
    }

    /// Held while files change, so that nobody reads one that goes.
    fn writing(&self) -> MutexGuard<'_, ()> {
        self.0
            .writing
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Call this before the change itself. Then a stop in between can leave an entry without its
    /// change, but never a change without its entry.
    pub(super) fn add(&self, by: &str, event: Event) -> io::Result<()> {
        let time = now()?;
        let entry = serde_json::to_string(&Entry {
            time,
            by: by.to_owned(),
            event,
        })?;
        let today = time / DAY;
        let _writing = self.writing();
        self.days()?;
        fs::create_dir_all(&self.0.folder)?;
        let mut file = OpenOptions::new()
            .append(true)
            .create(true)
            .open(self.0.folder.join(format!("{today}.jsonl")))?;
        // The line break comes first, so an entry that was cut off cannot damage the next one.
        file.write_all(format!("\n{entry}").as_bytes())?;
        file.sync_data()
    }

    /// Removes the days that are too old and returns the others. Call it while `writing` is held.
    fn days(&self) -> io::Result<BTreeMap<u64, PathBuf>> {
        let files = match fs::read_dir(&self.0.folder) {
            Ok(files) => files,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(error) => return Err(error),
        };
        let mut days = BTreeMap::new();
        for file in files {
            let path = file?.path();
            if path
                .extension()
                .is_some_and(|extension| extension == "jsonl")
                && let Some(day) = path.file_stem().and_then(|day| day.to_str()?.parse().ok())
            {
                days.insert(day, path);
            }
        }
        let kept = days.split_off(&(now()? / DAY).saturating_sub(KEPT_DAYS));
        for old in days.values() {
            fs::remove_file(old)?;
        }
        Ok(kept)
    }

    fn newest(&self) -> io::Result<Newest> {
        let mut newest = Newest::default();
        let _writing = self.writing();
        for path in self.days()?.values().rev() {
            for line in fs::read_to_string(path)?.lines().rev() {
                if line.is_empty() {
                    continue;
                }
                let Ok(entry) = serde_json::from_str(line) else {
                    newest.damaged = true;
                    continue;
                };
                if newest.entries.len() == SHOWN {
                    newest.more = true;
                    return Ok(newest);
                }
                newest.entries.push(entry);
            }
        }
        Ok(newest)
    }
}

#[derive(Serialize)]
struct Page {
    entries: Vec<Entry>,
    /// The accounts that the entries name.
    people: Vec<Person>,
    /// Whether older entries exist that this page leaves out.
    more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

pub(super) fn routes(storage: Storage) -> Router {
    Router::new()
        .route("/admin/log", get(list))
        .route_layer(middleware::from_fn_with_state(storage.clone(), authorize))
        .with_state(storage)
}

async fn list(State(storage): State<Storage>) -> Result<Json<Page>, ApiError> {
    spawn_blocking(move || {
        let Newest {
            entries,
            more,
            damaged,
        } = storage.log().newest()?;
        let named: HashSet<&str> = entries.iter().flat_map(Entry::accounts).collect();
        let people = storage
            .people()
            .into_iter()
            .filter(|person| named.contains(person.id.as_str()))
            .collect();
        Ok(Json(Page {
            entries,
            people,
            more,
            warning: damaged.then_some("Some entries are hidden because they are damaged."),
        }))
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(|_: io::Error| FAILED)
}
