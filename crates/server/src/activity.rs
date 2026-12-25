//! What players use, only for accounts that agreed to it. Every name in an entry is a variant of an
//! enum, so no text of a player can reach the disk.

use std::cmp::Reverse;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write as _};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, JsonRejection, PathRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, Path as RoutePath, Query, State};
use axum::http::{StatusCode, header};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use tokio::sync::OwnedMutexGuard;
use tokio::task::spawn_blocking;

use crate::administration::{NOT_FOUND, authorize};
use crate::feedback::{App, valid_version};
use crate::log::{Event as Logged, LookReason};
use crate::storage::{ACTIVITY, Storage};
use crate::{ApiError, User};

const DAY: u64 = 24 * 60 * 60;
/// Today is one of them.
const KEPT_DAYS: u64 = 90;
/// How long an app may keep a batch and send it again.
const RESENT_DAYS: u64 = 7;
const ANSWER_BYTES: usize = 1024;
/// More than anybody gives by hand.
const KEPT_ANSWERS: usize = 100;
const BATCH_BYTES: usize = 64 * 1024;
const BATCH_ENTRIES: usize = 500;
/// Entries do not count towards the storage limit, so their number is limited instead.
const BYTES_A_DAY: u64 = 1024 * 1024;
/// For all accounts together. Beyond it, the oldest days go first.
const TOTAL_BYTES: u64 = 1024 * 1024 * 1024;

/// How many entries of an account an administrator sees.
const SHOWN: usize = 1_000;

const TOO_LARGE: ApiError = ApiError(
    StatusCode::PAYLOAD_TOO_LARGE,
    "A batch holds at most 500 entries and 64 KiB.",
);
const FAILED: ApiError = ApiError(
    StatusCode::INTERNAL_SERVER_ERROR,
    "Cannot access the log of this account.",
);

struct Refusal {
    error: ApiError,
    /// The seconds after which the app can send the same batch again.
    wait: Option<&'static str>,
}

impl From<ApiError> for Refusal {
    fn from(error: ApiError) -> Self {
        Self { error, wait: None }
    }
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        match self.wait {
            Some(seconds) => ([(header::RETRY_AFTER, seconds)], self.error).into_response(),
            None => self.error.into_response(),
        }
    }
}

/// The answer of a player. Only a yes to the log can also share topics.
#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(tag = "log", rename_all = "lowercase", deny_unknown_fields)]
enum Answer {
    Yes {
        /// Whether the topics of questions to the Assistant are shared too.
        topics: bool,
        /// The version of the question that the player saw.
        text: u32,
    },
    No {
        text: u32,
    },
}

/// The file of an account holds one for each change, oldest first, as proof of what it agreed to.
#[derive(Deserialize, Serialize)]
struct Answered {
    /// Seconds since 1970.
    time: u64,
    answer: Answer,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sent {
    /// Random, so that the server knows a batch that arrives again.
    batch: String,
    app: App,
    version: Option<String>,
    /// When the app sent the batch, by its own clock.
    #[serde(rename = "sent")]
    time: u64,
    /// Read one by one, because a newer app can know names that this server does not.
    entries: Vec<Value>,
}

/// One line of a file.
#[derive(Deserialize, Serialize)]
struct Batch {
    #[serde(rename = "batch")]
    id: String,
    app: App,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    entries: Vec<Entry>,
}

#[derive(Deserialize, Serialize)]
struct Entry {
    /// Seconds since 1970.
    time: u64,
    #[serde(flatten)]
    event: Event,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Event {
    Opened {
        page: Page,
    },
    Clicked {
        button: Button,
        /// How many times in a row.
        count: NonZeroU32,
    },
    Did {
        action: Action,
        #[serde(flatten)]
        outcome: Outcome,
    },
    Searched {
        place: Place,
        found: bool,
    },
    /// A question to the Assistant.
    Asked {
        #[serde(flatten)]
        topic: Topic,
    },
}

/// A page or a tile of an app.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Page {
    Analyses,
    Assistant,
    Cloud,
    Collections,
    Comments,
    Databases,
    EndgameTablebase,
    Engines,
    EvaluationGraph,
    Events,
    Files,
    KeyboardShortcuts,
    MyGames,
    Notation,
    OpeningRepertoire,
    Settings,
    Tactics,
    User,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Button {
    AnalyseGame,
    EngineAnalysis,
    FewerLines,
    FlipBoard,
    MoreLines,
    NewAnalysis,
    NewBoard,
    NewGame,
    Preview,
    Redo,
    SaveGame,
    SplitView,
    Undo,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Action {
    AddDatabase,
    AddEngine,
    AnalyseGames,
    ConnectChessCom,
    ConnectLichess,
    CreateDatabase,
    DownloadTablebase,
    ImportChessBase,
    ImportChessCom,
    ImportLichess,
    ImportPgn,
    SolvePuzzles,
    TrainRepertoire,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "result", rename_all = "lowercase")]
enum Outcome {
    Started,
    Finished,
    Cancelled,
    Failed { reason: Reason },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Reason {
    DiskFull,
    MissingFile,
    NoConnection,
    Other,
    Refused,
    UnreadableFile,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Place {
    Analyses,
    Events,
    Files,
    Games,
    LichessStudies,
    Position,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "topic", rename_all = "kebab-case")]
enum Topic {
    UsingZobrist { feature: Feature },
    Chess,
    Other,
}

/// What a question about the use of Zobrist is about. No name stands in two of these lists.
#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum Feature {
    Page(Page),
    Button(Button),
    Action(Action),
}

#[derive(Serialize)]
struct Received {
    /// Entries with names that this server does not know, that are too old or not shared.
    skipped: usize,
}

#[derive(Deserialize)]
struct Look {
    reason: LookReason,
}

#[derive(Serialize)]
struct Shown {
    app: App,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(flatten)]
    entry: Entry,
}

/// What an administrator sees of an account.
#[derive(Serialize)]
struct Used {
    answer: Option<Answer>,
    /// The newest first.
    entries: Vec<Shown>,
    /// Whether older entries exist that are left out.
    more: bool,
}

/// A lock that a request waits for without a thread, and that moves into the thread that works.
/// So the work keeps it when the connection closes.
type Turn = Arc<tokio::sync::Mutex<()>>;

#[derive(Clone)]
struct Activity(Arc<Shared>);

struct Shared {
    storage: Storage,
    folder: PathBuf,
    /// Held while files change, so that no entry is stored after a no. One lock for all accounts
    /// keeps the log to a single thread.
    writing: Turn,
    /// One request of an account at a time may wait for `writing`, so none can hold up the others.
    accounts: Mutex<BTreeMap<String, Turn>>,
}

pub(super) fn routes(storage: Storage) -> Router {
    Router::new()
        .route("/admin/accounts/{id}/activity", get(used))
        .route_layer(middleware::from_fn_with_state(storage.clone(), authorize))
        .route(
            "/activity",
            post(add)
                .layer(DefaultBodyLimit::max(BATCH_BYTES))
                .delete(forget),
        )
        .route(
            "/activity/settings",
            get(answered)
                .put(answer)
                .layer(DefaultBodyLimit::max(ANSWER_BYTES)),
        )
        .with_state(Activity::open(storage))
}

impl Activity {
    fn open(storage: Storage) -> Self {
        let activity = Self(Arc::new(Shared {
            folder: storage.shared_file("activity"),
            storage,
            writing: Turn::default(),
            accounts: Mutex::default(),
        }));
        // An error here must not stop the server. The next hour tries again.
        activity.clean().unwrap_or_default();
        let shared = Arc::downgrade(&activity.0);
        // Old days have to go on a server that nobody uses too.
        thread::spawn(move || {
            loop {
                thread::sleep(Duration::from_hours(1));
                let Some(shared) = shared.upgrade() else {
                    break;
                };
                let activity = Self(shared);
                let _writing = activity.0.writing.blocking_lock();
                activity.clean().unwrap_or_default();
            }
        });
        activity
    }

    fn turn(&self, account: &str) -> Turn {
        let mut accounts = self
            .0
            .accounts
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        accounts.entry(account.to_owned()).or_default().clone()
    }

    /// Runs `work` while `writing` is held, after the account got its turn.
    async fn write<T: Send + 'static>(
        self,
        turn: OwnedMutexGuard<()>,
        work: impl FnOnce(&Self) -> T + Send + 'static,
    ) -> Result<T, ApiError> {
        let writing = self.0.writing.clone().lock_owned().await;
        spawn_blocking(move || {
            let _held = (writing, turn);
            work(&self)
        })
        .await
        .map_err(|_| FAILED)
    }

    fn days(&self) -> io::Result<BTreeMap<u64, PathBuf>> {
        let folders = match fs::read_dir(&self.0.folder) {
            Ok(folders) => folders,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(error) => return Err(error),
        };
        let mut days = BTreeMap::new();
        for folder in folders {
            let folder = folder?;
            if let Some(day) = folder.file_name().to_str().and_then(|day| day.parse().ok()) {
                days.insert(day, folder.path());
            }
        }
        Ok(days)
    }

    /// Deletes what the server keeps no longer. Call it while `writing` is held.
    fn clean(&self) -> io::Result<()> {
        let first = (now()? / DAY).saturating_sub(KEPT_DAYS - 1);
        let mut bytes = 0;
        for (day, folder) in self.days()?.iter().rev() {
            for file in fs::read_dir(folder)? {
                bytes += file?.metadata()?.len();
            }
            if *day < first || bytes > TOTAL_BYTES {
                fs::remove_dir_all(folder)?;
            }
        }
        // Their players cannot reach the settings to say no. An old yes must not count again when
        // the account is active again, so the player is asked anew.
        for account in self.0.storage.blocked() {
            self.forget(&account)?;
            let answers = self.0.storage.folder(&account).join(ACTIVITY);
            if answers.exists() {
                fs::remove_file(answers)?;
            }
        }
        Ok(())
    }

    /// The files of one account, with their days.
    fn files(&self, account: &str) -> io::Result<BTreeMap<u64, PathBuf>> {
        let name = file_name(account);
        let mut files = self.days()?;
        files.retain(|_, day| {
            day.push(&name);
            day.exists()
        });
        Ok(files)
    }

    fn answers(&self, account: &str) -> io::Result<Vec<Answered>> {
        match fs::read(self.0.storage.folder(account).join(ACTIVITY)) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    fn answer(&self, account: &str) -> io::Result<Option<Answer>> {
        Ok(self.answers(account)?.last().map(|last| last.answer))
    }

    /// Call it while `writing` is held.
    fn set_answer(&self, account: &str, answer: Answer) -> io::Result<()> {
        // First the entries, so that a stop in between never leaves them behind a no.
        if matches!(answer, Answer::No { .. }) {
            self.forget(account)?;
        }
        let mut answers = self.answers(account)?;
        let last = answers.last().map(|last| last.answer);
        if last == Some(answer) {
            return Ok(());
        }
        if matches!(last, Some(Answer::Yes { topics: true, .. }))
            && matches!(answer, Answer::Yes { topics: false, .. })
        {
            self.forget_topics(account)?;
        }
        answers.push(Answered {
            time: now()?,
            answer,
        });
        let kept = &answers[answers.len().saturating_sub(KEPT_ANSWERS)..];
        let folder = self.0.storage.folder(account);
        fs::create_dir_all(&folder)?;
        replace(
            &folder.join(ACTIVITY),
            serde_json::to_string(kept)?.as_bytes(),
        )
    }

    /// Call it while `writing` is held.
    fn forget(&self, account: &str) -> io::Result<()> {
        for file in self.files(account)?.values() {
            fs::remove_file(file)?;
        }
        Ok(())
    }

    /// Call it while `writing` is held.
    fn forget_topics(&self, account: &str) -> io::Result<()> {
        for file in self.files(account)?.values() {
            let mut kept = String::new();
            // A damaged line can hold a topic, so it goes too.
            for mut batch in batches(file)? {
                batch
                    .entries
                    .retain(|entry| !matches!(entry.event, Event::Asked { .. }));
                kept.push('\n');
                kept.push_str(&serde_json::to_string(&batch)?);
            }
            replace(file, kept.as_bytes())?;
        }
        Ok(())
    }

    /// Reads the batch only now, because one can take many times its size in memory. Call it while
    /// `writing` is held.
    fn add(&self, account: &str, sent: &[u8]) -> Result<Received, Refusal> {
        let Json(sent) = Json::<Sent>::from_bytes(sent)
            .map_err(|error| ApiError(error.status(), "Invalid batch."))?;
        if sent.entries.len() > BATCH_ENTRIES {
            return Err(TOO_LARGE.into());
        }
        if !valid_batch_id(&sent.batch) || !valid_version(sent.version.as_deref()) {
            return Err(ApiError(StatusCode::BAD_REQUEST, "Invalid batch.").into());
        }
        let Some(Answer::Yes { topics, .. }) = self.answer(account).map_err(|_| FAILED)? else {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "This account does not share what it uses.",
            )
            .into());
        };
        let received = now().map_err(|_| FAILED)?;
        let all = sent.entries.len();
        let entries: Vec<Entry> = sent
            .entries
            .into_iter()
            .filter_map(|entry| serde_json::from_value(entry).ok())
            .filter(|entry: &Entry| topics || !matches!(entry.event, Event::Asked { .. }))
            .filter_map(|entry| {
                // The clock of the app can be wrong, but not how much time passed on it.
                let age = sent.time.saturating_sub(entry.time);
                (age <= RESENT_DAYS * DAY).then(|| Entry {
                    time: received.saturating_sub(age),
                    ..entry
                })
            })
            .collect();
        let answer = Received {
            skipped: all - entries.len(),
        };
        if entries.is_empty() {
            return Ok(answer);
        }
        let batch = Batch {
            id: sent.batch,
            app: sent.app,
            version: sent.version,
            entries,
        };
        self.store(account, received / DAY, &batch)
            .map_err(|_| FAILED)?
            .then_some(answer)
            .ok_or_else(|| later("3600", "This account sent too much today."))
    }

    /// Call it while `writing` is held.
    fn used(&self, account: &str) -> io::Result<Used> {
        let mut entries: Vec<Shown> = Vec::new();
        for (day, file) in self.files(account)?.iter().rev() {
            // A batch can arrive days after its entries, so a file read earlier can hold older ones.
            let end = (day + 1) * DAY;
            let newer = entries.iter().filter(|shown| shown.entry.time >= end);
            if newer.count() > SHOWN {
                break;
            }
            for batch in batches(file)? {
                entries.extend(batch.entries.into_iter().map(|entry| Shown {
                    app: batch.app,
                    version: batch.version.clone(),
                    entry,
                }));
            }
        }
        entries.sort_by_key(|shown| Reverse(shown.entry.time));
        let more = entries.len() > SHOWN;
        entries.truncate(SHOWN);
        Ok(Used {
            answer: self.answer(account)?,
            entries,
            more,
        })
    }

    /// Whether the batch is stored now. It is not when the account has no space left today.
    fn store(&self, account: &str, today: u64, batch: &Batch) -> io::Result<bool> {
        for (_, file) in self
            .files(account)?
            .range(today.saturating_sub(RESENT_DAYS)..)
        {
            if batches(file)?.iter().any(|stored| stored.id == batch.id) {
                return Ok(true);
            }
        }
        let day = self.0.folder.join(today.to_string());
        fs::create_dir_all(&day)?;
        let mut file = OpenOptions::new()
            .append(true)
            .create(true)
            .open(day.join(file_name(account)))?;
        // The line break comes first, so a batch that was cut off cannot damage the next one.
        let line = format!("\n{}", serde_json::to_string(batch)?);
        if file.metadata()?.len() + line.len() as u64 > BYTES_A_DAY {
            return Ok(false);
        }
        file.write_all(line.as_bytes())?;
        file.sync_data()?;
        Ok(true)
    }
}

fn later(seconds: &'static str, reason: &'static str) -> Refusal {
    Refusal {
        error: ApiError(StatusCode::TOO_MANY_REQUESTS, reason),
        wait: Some(seconds),
    }
}

fn now() -> io::Result<u64> {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?;
    Ok(time.as_secs())
}

fn file_name(account: &str) -> String {
    format!("{}.jsonl", hex::encode(Sha256::digest(account)))
}

/// Leaves out damaged lines.
fn batches(file: &Path) -> io::Result<Vec<Batch>> {
    // A line that was cut off can end within a character, so the file need not be valid text.
    let lines = fs::read(file)?;
    Ok(lines
        .split(|byte| *byte == b'\n')
        .filter_map(|line| serde_json::from_slice(line).ok())
        .collect())
}

fn replace(file: &Path, content: &[u8]) -> io::Result<()> {
    let folder = file.parent().ok_or(ErrorKind::InvalidInput)?;
    let mut staged = NamedTempFile::new_in(folder)?;
    staged.write_all(content)?;
    staged.as_file().sync_all()?;
    staged.persist(file)?;
    Ok(())
}

fn valid_batch_id(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

async fn answered(
    State(activity): State<Activity>,
    Extension(user): Extension<User>,
) -> Result<Json<Option<Answer>>, ApiError> {
    spawn_blocking(move || activity.answer(&user.id))
        .await
        .map_err(|_| FAILED)?
        .map(Json)
        .map_err(|_| FAILED)
}

async fn answer(
    State(activity): State<Activity>,
    Extension(user): Extension<User>,
    answer: Result<Json<Answer>, JsonRejection>,
) -> Result<Json<Answer>, ApiError> {
    let Json(answer) = answer.map_err(|error| ApiError(error.status(), "Invalid answer."))?;
    let turn = activity.turn(&user.id).lock_owned().await;
    activity
        .write(turn, move |activity| activity.set_answer(&user.id, answer))
        .await?
        .map_err(|_| FAILED)?;
    Ok(Json(answer))
}

async fn add(
    State(activity): State<Activity>,
    Extension(user): Extension<User>,
    sent: Result<Bytes, BytesRejection>,
) -> Result<Json<Received>, Refusal> {
    let sent = sent.map_err(|error| match error.status() {
        StatusCode::PAYLOAD_TOO_LARGE => TOO_LARGE,
        status => ApiError(status, "Invalid batch."),
    })?;
    let turn = activity
        .turn(&user.id)
        .try_lock_owned()
        .map_err(|_| later("60", "Another batch of this account is still being stored."))?;
    activity
        .write(turn, move |activity| activity.add(&user.id, &sent))
        .await?
        .map(Json)
}

async fn forget(
    State(activity): State<Activity>,
    Extension(user): Extension<User>,
) -> Result<Json<()>, ApiError> {
    let turn = activity.turn(&user.id).lock_owned().await;
    activity
        .write(turn, move |activity| activity.forget(&user.id))
        .await?
        .map_err(|_| FAILED)?;
    Ok(Json(()))
}

async fn used(
    State(activity): State<Activity>,
    Extension(user): Extension<User>,
    account: Result<RoutePath<String>, PathRejection>,
    look: Result<Query<Look>, QueryRejection>,
) -> Result<Json<Used>, ApiError> {
    let Query(Look { reason }) = look.map_err(|_| {
        ApiError(
            StatusCode::BAD_REQUEST,
            "Give a reason: support, error or abuse.",
        )
    })?;
    let RoutePath(account) = account.map_err(|_| NOT_FOUND)?;
    if activity.0.storage.person(&account).is_none() {
        return Err(NOT_FOUND);
    }
    let turn = activity.turn(&account).lock_owned().await;
    activity
        .write(turn, move |activity| {
            let look = Logged::Looked {
                account: account.clone(),
                reason,
            };
            activity.0.storage.log().add(&user.id, look)?;
            activity.used(&account)
        })
        .await?
        .map(Json)
        .map_err(|_: io::Error| FAILED)
}
