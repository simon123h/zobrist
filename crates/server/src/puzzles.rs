//! Ready-made puzzles that players download for offline use. A folder holds the list of packages
//! and each package as a file named after its SHA-256.

use std::collections::HashMap;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Path as RoutePath, Request, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};
use http_body_util::BodyExt;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::time::Instant;
use tower_http::services::ServeFile;

use crate::{ApiError, User};

const DOWNLOADS_AT_A_TIME: usize = 2;
const BYTES_A_DAY: u64 = 1_000_000_000;
const DAY: Duration = Duration::from_hours(24);
/// A package is small, so one of the running downloads ends soon.
const WAIT_FOR_ANOTHER: Duration = Duration::from_secs(5);

const NOT_FOUND: Refusal = Refusal::Error(StatusCode::NOT_FOUND, "Puzzle package not found.");
const NO_SUCH_RANGE: Refusal = Refusal::Error(
    StatusCode::RANGE_NOT_SATISFIABLE,
    "This puzzle package has no such range.",
);
const FAILED: Refusal = Refusal::Error(
    StatusCode::INTERNAL_SERVER_ERROR,
    "Cannot read this puzzle package.",
);

#[derive(Deserialize, Serialize)]
struct List {
    packages: Vec<Package>,
    #[serde(flatten)]
    source: Map<String, Value>,
}

/// The server hands on what only the app needs, such as the rating range, without reading it.
#[derive(Deserialize, Serialize)]
struct Package {
    sha256: String,
    bytes: u64,
    #[serde(flatten)]
    description: Map<String, Value>,
}

#[derive(Clone)]
struct Puzzles {
    list: Arc<List>,
    files: Arc<HashMap<String, PathBuf>>,
    accounts: Accounts,
}

type Accounts = Arc<Mutex<HashMap<String, Usage>>>;

/// What one account loads now and has loaded in the 24 hours from `since` on.
struct Usage {
    running: usize,
    /// Includes what the running downloads will still send, so that together they keep the limit.
    bytes: u64,
    since: Instant,
}

/// Counts as running until it is dropped, which happens once its answer is sent or given up.
struct Download {
    accounts: Accounts,
    account: String,
    /// The 24 hours in which `unsent` counts.
    since: Instant,
    unsent: u64,
}

/// Why a download does not start.
enum Refusal {
    Error(StatusCode, &'static str),
    /// The account may try again after this time.
    TooMany(&'static str, Duration),
}

pub(super) fn routes(directory: &Path) -> Result<Router, Box<dyn Error>> {
    let path = directory.join("puzzles.json");
    let mut list: List = fs::read(&path)
        .map_err(Box::<dyn Error>::from)
        .and_then(|text| Ok(serde_json::from_slice(&text)?))
        .map_err(|error| format!("{}: {error}", path.display()))?;
    let mut files = HashMap::new();
    for package in &mut list.packages {
        let path = directory.join(&package.sha256);
        let file = fs::metadata(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        if !file.is_file() || file.len() != package.bytes {
            return Err(format!(
                "{}: Expected a file of {} bytes.",
                path.display(),
                package.bytes
            )
            .into());
        }
        let url = format!("/api/puzzles/packages/{}", package.sha256);
        package.description.insert("url".into(), url.into());
        files.insert(package.sha256.clone(), path);
    }
    Ok(Router::new()
        .route("/puzzles/packages", get(packages))
        .route("/puzzles/packages/{sha256}", get(package))
        .with_state(Puzzles {
            list: Arc::new(list),
            files: Arc::new(files),
            accounts: Arc::default(),
        }))
}

async fn packages(State(puzzles): State<Puzzles>) -> Response {
    Json(&*puzzles.list).into_response()
}

async fn package(
    State(puzzles): State<Puzzles>,
    Extension(user): Extension<User>,
    RoutePath(sha256): RoutePath<String>,
    request: Request,
) -> Result<Response, Refusal> {
    let path = puzzles.files.get(&sha256).ok_or(NOT_FOUND)?;
    let mut download = Download::start(puzzles.accounts, user.id)?;
    let response = ServeFile::new(path)
        .try_call(request)
        .await
        .map_err(|_| FAILED)?;
    match response.status() {
        StatusCode::OK | StatusCode::PARTIAL_CONTENT => {}
        StatusCode::RANGE_NOT_SATISFIABLE => return Err(NO_SUCH_RANGE),
        _ => return Err(FAILED),
    }
    let length = response
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|length| length.to_str().ok()?.parse().ok());
    download.reserve(length.ok_or(FAILED)?)?;
    Ok(response.map(|body| {
        Body::new(body.map_frame(move |frame| {
            download.sent(frame.data_ref().map_or(0, Bytes::len));
            frame
        }))
    }))
}

impl Download {
    fn start(accounts: Accounts, account: String) -> Result<Self, Refusal> {
        let mut all = accounts.lock().unwrap_or_else(PoisonError::into_inner);
        let usage = all.entry(account.clone()).or_insert_with(|| Usage {
            running: 0,
            bytes: 0,
            since: Instant::now(),
        });
        if usage.running == DOWNLOADS_AT_A_TIME {
            return Err(Refusal::TooMany(
                "Two puzzle packages are being downloaded already. Try again in a moment.",
                WAIT_FOR_ANOTHER,
            ));
        }
        usage.running += 1;
        let since = usage.since;
        drop(all);
        Ok(Self {
            accounts,
            account,
            since,
            unsent: 0,
        })
    }

    fn reserve(&mut self, bytes: u64) -> Result<(), Refusal> {
        let mut all = self.accounts.lock().unwrap_or_else(PoisonError::into_inner);
        let usage = all.get_mut(&self.account).ok_or(FAILED)?;
        let left = DAY.saturating_sub(usage.since.elapsed());
        if left.is_zero() {
            usage.bytes = 0;
            usage.since = Instant::now();
        }
        if usage.bytes + bytes > BYTES_A_DAY {
            return Err(Refusal::TooMany(
                "You have downloaded 1 GB of puzzles today. Try again later.",
                left,
            ));
        }
        usage.bytes += bytes;
        self.since = usage.since;
        self.unsent = bytes;
        Ok(())
    }

    fn sent(&mut self, bytes: usize) {
        self.unsent = self.unsent.saturating_sub(bytes as u64);
    }
}

impl Drop for Download {
    fn drop(&mut self) {
        let mut all = self.accounts.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(usage) = all.get_mut(&self.account) {
            usage.running -= 1;
            // The next 24 hours count from zero, without this download.
            if usage.since == self.since {
                usage.bytes -= self.unsent;
            }
        }
    }
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        match self {
            Self::Error(status, message) => ApiError(status, message).into_response(),
            Self::TooMany(message, wait) => (
                [(header::RETRY_AFTER, wait.as_secs().max(1).to_string())],
                ApiError(StatusCode::TOO_MANY_REQUESTS, message),
            )
                .into_response(),
        }
    }
}
