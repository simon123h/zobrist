//! Emails to the people who run the server, sent through Resend. An administrator enters the key
//! in the web app, so nobody needs access to the machine to change it.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::get;
use axum::{Extension, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tempfile::NamedTempFile;
use tokio::task::spawn_blocking;

use crate::administration::authorize;
use crate::log::{Event, Log};
use crate::storage::Storage;
use crate::{ApiError, User, https_agent};

/// The free plan of Resend sends 100 emails a day, and sign-up emails may share it.
const EMAILS_A_DAY: u32 = 50;
const DAY: u64 = 24 * 60 * 60;

const FAILED: ApiError = ApiError(
    StatusCode::INTERNAL_SERVER_ERROR,
    "Cannot change the email settings.",
);

/// Hands an email to Resend with this key.
pub(super) type Post = Arc<dyn Fn(&str, &Value) -> Result<(), Failure> + Send + Sync>;

pub(super) enum Failure {
    /// Resend answered that it does not accept this key, sender or email.
    Refused,
    Unreachable,
}

pub(super) struct Email<'a> {
    pub(super) subject: &'a str,
    pub(super) text: &'a str,
    /// Where an answer goes.
    pub(super) reply_to: Option<&'a str>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    to: String,
    key: String,
}

/// What an administrator sees of the settings. The key never leaves the server again.
#[derive(Serialize)]
struct Destination {
    to: String,
}

#[derive(Clone)]
pub(super) struct Mail(Arc<Shared>);

struct Shared {
    file: PathBuf,
    post: Post,
    log: Log,
    settings: Mutex<Option<Settings>>,
    /// The current day and how many emails left on it.
    sent: Mutex<(u64, u32)>,
}

impl Mail {
    pub(super) fn open(file: PathBuf, post: Post, log: Log) -> Self {
        // The site has to start without emails too. Then the page Administration shows them as off.
        let settings = fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Self(Arc::new(Shared {
            file,
            post,
            log,
            settings: Mutex::new(settings),
            sent: Mutex::default(),
        }))
    }

    fn settings(&self) -> MutexGuard<'_, Option<Settings>> {
        self.0
            .settings
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn is_on(&self) -> bool {
        self.settings().is_some()
    }

    /// Returns whether the email left.
    pub(super) fn send(&self, email: &Email<'_>) -> bool {
        let Some(settings) = self.settings().clone() else {
            return false;
        };
        self.may_send() && self.post(&settings, email).is_ok()
    }

    fn may_send(&self) -> bool {
        let today = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |time| time.as_secs() / DAY);
        let mut sent = self.0.sent.lock().unwrap_or_else(PoisonError::into_inner);
        if sent.0 != today {
            *sent = (today, 0);
        }
        sent.1 += 1;
        sent.1 <= EMAILS_A_DAY
    }

    fn post(&self, Settings { to, key }: &Settings, email: &Email<'_>) -> Result<(), Failure> {
        let domain = to.rsplit_once('@').map_or("", |(_, domain)| domain);
        let mut body = json!({
            "from": format!("Zobrist feedback <no-reply@{domain}>"),
            "to": [to],
            "subject": email.subject,
            "text": email.text,
        });
        if let Some(address) = email.reply_to {
            body["reply_to"] = address.into();
        }
        (self.0.post)(key, &body)
    }

    // Both changes hold the settings for as long as they touch the file. Two at the same time would
    // otherwise leave a file that does not match what the server does until its next start.
    fn store(&self, by: &str, settings: Settings) -> io::Result<()> {
        let mut current = self.settings();
        let folder = self.0.file.parent().ok_or(ErrorKind::NotFound)?;
        fs::create_dir_all(folder)?;
        // Only the account of the server can read a temporary file, and it stays that way.
        let mut staged = NamedTempFile::new_in(folder)?;
        serde_json::to_writer(&mut staged, &settings)?;
        staged.as_file().sync_all()?;
        let to = settings.to.clone();
        self.0.log.add(by, Event::EmailsOn { to })?;
        staged.persist(&self.0.file)?;
        *current = Some(settings);
        Ok(())
    }

    fn turn_off(&self, by: &str) -> io::Result<()> {
        let mut current = self.settings();
        if current.is_some() {
            self.0.log.add(by, Event::EmailsOff)?;
        }
        match fs::remove_file(&self.0.file) {
            Err(error) if error.kind() != ErrorKind::NotFound => return Err(error),
            Ok(()) | Err(_) => (),
        }
        *current = None;
        Ok(())
    }
}

pub(super) fn resend(key: &str, email: &Value) -> Result<(), Failure> {
    let status = https_agent()
        .post("https://api.resend.com/emails")
        .header("Authorization", format!("Bearer {key}"))
        .header("Content-Type", "application/json")
        .send(email.to_string().as_bytes())
        .map_err(|_| Failure::Unreachable)?
        .status();
    if status.is_success() {
        Ok(())
    } else if status.is_client_error() && status != StatusCode::TOO_MANY_REQUESTS {
        Err(Failure::Refused)
    } else {
        Err(Failure::Unreachable)
    }
}

pub(super) fn routes(storage: Storage, mail: Mail) -> Router {
    Router::new()
        .route("/admin/email", get(show).put(change).delete(turn_off))
        .route_layer(middleware::from_fn_with_state(storage, authorize))
        .with_state(mail)
}

async fn show(State(mail): State<Mail>) -> Json<Option<Destination>> {
    let to = mail.settings().as_ref().map(|settings| settings.to.clone());
    Json(to.map(|to| Destination { to }))
}

async fn change(
    State(mail): State<Mail>,
    Extension(user): Extension<User>,
    settings: Result<Json<Settings>, JsonRejection>,
) -> Result<Json<Destination>, ApiError> {
    let Json(settings) =
        settings.map_err(|error| ApiError(error.status(), "Invalid email settings."))?;
    if !valid_address(&settings.to) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Enter an email address."));
    }
    if settings.key.is_empty()
        || settings.key.len() > 200
        || !settings.key.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "Enter the key from Resend.",
        ));
    }
    spawn_blocking(move || {
        let test = Email {
            subject: "Zobrist can send you feedback",
            text: "This is a test. From now on, each new feedback arrives at this address.",
            reply_to: None,
        };
        mail.post(&settings, &test)
            .map_err(|failure| match failure {
                Failure::Refused => ApiError(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "Resend refused the test email. Check the key and the domain of the address.",
                ),
                Failure::Unreachable => ApiError(
                    StatusCode::BAD_GATEWAY,
                    "Resend did not take the test email. Try again later.",
                ),
            })?;
        let to = settings.to.clone();
        mail.store(&user.id, settings).map_err(|_| FAILED)?;
        Ok(Json(Destination { to }))
    })
    .await
    .map_err(|_| FAILED)?
}

async fn turn_off(
    State(mail): State<Mail>,
    Extension(user): Extension<User>,
) -> Result<Json<Option<Destination>>, ApiError> {
    spawn_blocking(move || mail.turn_off(&user.id))
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
    Ok(Json(None))
}

/// The address becomes part of a sender, so it holds nothing that has a meaning there.
fn valid_address(address: &str) -> bool {
    let plain = |part: &str| {
        !part.is_empty()
            && part.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_' | b'+')
            })
    };
    address.len() <= 254
        && address
            .split_once('@')
            .is_some_and(|(name, domain)| plain(name) && plain(domain) && domain.contains('.'))
}
