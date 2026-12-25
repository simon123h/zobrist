//! What players tell the people who run the server. Each message is one file in the folder of its
//! account, so it is backed up and removed together with everything else the account stores.

use std::fs;
use std::io::{self, ErrorKind};
use std::ops::Not;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{DefaultBodyLimit, Path as RoutePath, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use tokio::task::spawn_blocking;

use crate::administration::authorize;
use crate::mail::{Email, Mail};
use crate::storage::{FEEDBACK, Person, Storage};
use crate::{ApiError, User};

const TEXT_CHARS: usize = 10_000;
const VERSION_CHARS: usize = 40;
// JSON may write one character as two escapes of six bytes.
const BODY_BYTES: usize = TEXT_CHARS * 12 + 1024;
const DAY: u64 = 24 * 60 * 60;
/// Feedback does not count towards the storage limit, so its number is limited instead.
const MESSAGES_A_DAY: usize = 20;

const TOO_LONG: ApiError = ApiError(
    StatusCode::PAYLOAD_TOO_LARGE,
    "Your feedback is longer than 10,000 characters. Shorten it.",
);
const NOT_SAVED: ApiError = ApiError(
    StatusCode::INTERNAL_SERVER_ERROR,
    "Your feedback was not saved. Try again.",
);
const NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "Feedback not found.");
const FAILED: ApiError = ApiError(
    StatusCode::INTERNAL_SERVER_ERROR,
    "Cannot access the feedback.",
);

#[derive(Clone)]
struct Feedback {
    storage: Storage,
    mail: Mail,
    /// Held while messages are counted or changed, so that no request undoes another.
    writing: Arc<Mutex<()>>,
}

impl Feedback {
    fn writing(&self) -> MutexGuard<'_, ()> {
        self.writing.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

pub(super) fn routes(storage: Storage, mail: Mail) -> Router {
    Router::new()
        .route("/admin/feedback", get(list))
        .route("/admin/feedback/{account}/{id}", put(mark))
        .route_layer(middleware::from_fn_with_state(storage.clone(), authorize))
        .route(
            "/feedback",
            post(send).layer(DefaultBodyLimit::max(BODY_BYTES)),
        )
        .with_state(Feedback {
            storage,
            mail,
            writing: Arc::default(),
        })
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum App {
    Web,
    Desktop,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    text: String,
    app: App,
    version: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Record {
    text: String,
    app: App,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    done: bool,
    /// Stays true when the server stops before the email has left.
    #[serde(default, rename = "notEmailed", skip_serializing_if = "Not::not")]
    not_emailed: bool,
}

#[derive(Serialize)]
struct Entry {
    id: String,
    account: Person,
    /// Seconds since 1970.
    time: u64,
    #[serde(flatten)]
    record: Record,
}

#[derive(Serialize)]
struct Entries {
    items: Vec<Entry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mark {
    done: bool,
}

pub(super) fn valid_version(version: Option<&str>) -> bool {
    version.is_none_or(|version| {
        version.chars().count() <= VERSION_CHARS && !version.contains(char::is_control)
    })
}

async fn send(
    State(feedback): State<Feedback>,
    Extension(user): Extension<User>,
    message: Result<Json<Message>, JsonRejection>,
) -> Result<Json<()>, ApiError> {
    let Json(message) = message.map_err(|error| match error.status() {
        StatusCode::PAYLOAD_TOO_LARGE => TOO_LONG,
        status => ApiError(status, "Invalid feedback."),
    })?;
    let text = message.text.trim();
    if text.is_empty() {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Enter your feedback."));
    }
    if text.chars().count() > TEXT_CHARS {
        return Err(TOO_LONG);
    }
    if !valid_version(message.version.as_deref()) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Invalid version."));
    }
    let record = Record {
        text: text.to_owned(),
        app: message.app,
        version: message.version,
        done: false,
        not_emailed: feedback.mail.is_on(),
    };
    spawn_blocking(move || {
        let folder = feedback.storage.folder(&user.id).join(FEEDBACK);
        let writing = feedback.writing();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| NOT_SAVED)?
            .as_secs();
        let sent = ids(&folder).map_err(|_| NOT_SAVED)?;
        let recent = sent
            .iter()
            .filter(|(time, _)| time.saturating_add(DAY) > now)
            .count();
        if recent >= MESSAGES_A_DAY {
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "You sent 20 messages within 24 hours. Try again later.",
            ));
        }
        let mut random = [0; 4];
        getrandom::fill(&mut random).map_err(|_| NOT_SAVED)?;
        let id = format!("{now}-{}", hex::encode(random));
        write(&folder, &id, &record).map_err(|_| NOT_SAVED)?;
        drop(writing);
        if record.not_emailed && email(&feedback, &user.id, &record) {
            let _writing = feedback.writing();
            // An administrator can have marked the message meanwhile. The mark stays, and if this
            // fails, the message only claims that its email is missing.
            if let Ok(Some(mut record)) = read(&folder, &id) {
                record.not_emailed = false;
                write(&folder, &id, &record).unwrap_or_default();
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| NOT_SAVED)??;
    Ok(Json(()))
}

fn email(feedback: &Feedback, sender: &str, record: &Record) -> bool {
    let Some(Person { id, name, email }) = feedback.storage.person(sender) else {
        return false;
    };
    let app = match record.app {
        App::Web => "Web",
        App::Desktop => "Desktop",
    };
    let version = record.version.as_deref().unwrap_or_default();
    let contact = email.as_ref().unwrap_or(&id);
    // A subject is one line of a limited length, whatever the account is called.
    let shown: String = name
        .chars()
        .filter(|character| !character.is_control())
        .take(100)
        .collect();
    feedback.mail.send(&Email {
        subject: &format!("Feedback from {shown}"),
        text: format!("{}\n\n{name}, {contact}\n{app} {version}", record.text).trim_end(),
        reply_to: email.as_deref(),
    })
}

async fn list(State(feedback): State<Feedback>) -> Result<Json<Entries>, ApiError> {
    spawn_blocking(move || {
        let mut items = Vec::new();
        let mut warning = None;
        for account in feedback.storage.people() {
            let folder = feedback.storage.folder(&account.id).join(FEEDBACK);
            for (time, id) in ids(&folder)? {
                let Some(record) = read(&folder, &id)? else {
                    warning = Some("Some feedback is hidden because its file is damaged.");
                    continue;
                };
                items.push(Entry {
                    id,
                    account: account.clone(),
                    time,
                    record,
                });
            }
        }
        items.sort_by(|a, b| b.time.cmp(&a.time).then_with(|| a.id.cmp(&b.id)));
        Ok(Json(Entries { items, warning }))
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(|_: io::Error| FAILED)
}

async fn mark(
    State(feedback): State<Feedback>,
    path: Result<RoutePath<(String, String)>, PathRejection>,
    mark: Result<Json<Mark>, JsonRejection>,
) -> Result<Json<Entry>, ApiError> {
    let RoutePath((account, id)) = path.map_err(|_| NOT_FOUND)?;
    let Json(Mark { done }) =
        mark.map_err(|error| ApiError(error.status(), "Invalid feedback state."))?;
    let time = time_of(&id).ok_or(NOT_FOUND)?;
    let account = feedback.storage.person(&account).ok_or(NOT_FOUND)?;
    spawn_blocking(move || {
        let folder = feedback.storage.folder(&account.id).join(FEEDBACK);
        let _writing = feedback.writing();
        let record = match read(&folder, &id) {
            Ok(record) => record.ok_or(FAILED)?,
            Err(error) if error.kind() == ErrorKind::NotFound => return Err(NOT_FOUND),
            Err(_) => return Err(FAILED),
        };
        let record = Record { done, ..record };
        write(&folder, &id, &record).map_err(|_| FAILED)?;
        Ok(Json(Entry {
            id,
            account,
            time,
            record,
        }))
    })
    .await
    .map_err(|_| FAILED)?
}

/// An ID is the time in seconds and eight random hexadecimal digits, so it is a safe file name.
fn time_of(id: &str) -> Option<u64> {
    let (time, random) = id.split_once('-')?;
    let valid = time.bytes().all(|byte| byte.is_ascii_digit())
        && random.len() == 8
        && random
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    valid.then(|| time.parse().ok()).flatten()
}

fn ids(folder: &Path) -> io::Result<Vec<(u64, String)>> {
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let name = entry?.file_name();
        if let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".json"))
            && let Some(time) = time_of(id)
        {
            ids.push((time, id.to_owned()));
        }
    }
    Ok(ids)
}

/// Returns nothing for a file that holds no message.
fn read(folder: &Path, id: &str) -> io::Result<Option<Record>> {
    let bytes = fs::read(folder.join(format!("{id}.json")))?;
    Ok(serde_json::from_slice(&bytes).ok())
}

fn write(folder: &Path, id: &str, record: &Record) -> io::Result<()> {
    fs::create_dir_all(folder)?;
    let mut staged = NamedTempFile::new_in(folder)?;
    serde_json::to_writer(&mut staged, record)?;
    staged.as_file().sync_all()?;
    staged.persist(folder.join(format!("{id}.json")))?;
    Ok(())
}
