//! Each save publishes one immutable version under the authenticated account.

use std::fs;
use std::io::{self, ErrorKind, Write as _};
use std::path::Path;
use std::time::UNIX_EPOCH;

use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{DefaultBodyLimit, Path as RoutePath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tempfile::NamedTempFile;
use tokio::sync::Semaphore;
use tokio::task::spawn_blocking;
use zobrist_core::pgn;

use crate::diagnostics::{Action, Category, SaveDiagnostics, Step};
use crate::storage::Storage;
use crate::{ApiError, User};

const NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "Analysis not found.");
const CONFLICT: ApiError = ApiError(
    StatusCode::CONFLICT,
    "A newer version is available. Keep your draft and compare the latest version.",
);
const FULL: ApiError = ApiError(
    StatusCode::PAYLOAD_TOO_LARGE,
    "Your storage is full. This version was not saved.",
);
const STORAGE: ApiError = ApiError(
    StatusCode::INTERNAL_SERVER_ERROR,
    "Cannot access the analysis history.",
);

// Reserve space for the JSON keys and a full u64 version on every restore.
pub(super) const ANALYSIS_BYTES: usize = 2 * 1024 * 1024;
pub(super) const TITLE_CHARS: usize = 200;

/// The storage of an account holds thousands of versions, and nobody looks through more than these.
const LISTED_VERSIONS: usize = 200;

/// Reading a posted game takes memory, so all accounts together read four at a time and further
/// requests wait.
pub(super) static GAMES: Semaphore = Semaphore::const_new(4);

pub(super) fn routes(storage: Storage, diagnostics: Option<SaveDiagnostics>) -> Router {
    Router::new()
        .route("/analyses", get(list).post(create))
        .route("/analyses/{id}", get(latest).put(update))
        .route("/analyses/{id}/versions", get(history))
        .route("/analyses/{id}/versions/{version}", get(previous))
        .layer(DefaultBodyLimit::max(ANALYSIS_BYTES + 64))
        .layer(Extension(diagnostics))
        .with_state(storage)
}

#[derive(Deserialize, Serialize)]
struct Analysis {
    id: String,
    title: String,
    version: u64,
    pgn: String,
}

#[derive(Serialize)]
struct Summary {
    id: String,
    title: String,
    version: u64,
}

/// An analysis whose latest version cannot be read.
#[derive(Serialize)]
struct Damaged {
    id: String,
    version: u64,
}

/// What the file of a version tells without being read.
#[derive(Serialize)]
struct SavedVersion {
    version: u64,
    /// When it was saved, in seconds since 1970.
    time: u64,
    bytes: u64,
}

#[derive(Serialize)]
struct Library {
    items: Vec<Summary>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    damaged: Vec<Damaged>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Draft {
    title: String,
    pgn: String,
    version: Option<u64>,
}

type Body = Result<Json<Draft>, JsonRejection>;

enum Failure {
    Answer(ApiError),
    Storage(Step, Category),
}

impl From<ApiError> for Failure {
    fn from(error: ApiError) -> Self {
        Self::Answer(error)
    }
}

impl From<Failure> for ApiError {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Answer(error) => error,
            Failure::Storage(..) => STORAGE,
        }
    }
}

fn storage(step: Step) -> impl FnOnce(io::Error) -> Failure {
    move |error| Failure::Storage(step, Category::of(&error))
}

struct SaveError {
    error: ApiError,
    reference: Option<String>,
}

impl From<ApiError> for SaveError {
    fn from(error: ApiError) -> Self {
        Self {
            error,
            reference: None,
        }
    }
}

impl IntoResponse for SaveError {
    fn into_response(self) -> Response {
        let Some(reference) = self.reference else {
            return self.error.into_response();
        };
        let ApiError(status, error) = self.error;
        let body = Json(json!({ "error": error, "reference": reference }));
        (status, body).into_response()
    }
}

async fn with_library<T: Send + 'static>(
    storage: Storage,
    user: User,
    work: impl FnOnce(&Path) -> Result<T, Failure> + Send + 'static,
) -> Result<Json<T>, Failure> {
    let folder = storage.folder(&user.id);
    spawn_blocking(move || work(&folder))
        .await
        .map_err(|_| Failure::Storage(Step::RunTask, Category::Interrupted))?
        .map(Json)
}

async fn save(
    storage: Storage,
    user: User,
    diagnostics: Option<SaveDiagnostics>,
    action: Action,
    work: impl FnOnce(&Path) -> Result<Analysis, Failure> + Send + 'static,
) -> Result<Json<Analysis>, SaveError> {
    let place = GAMES.acquire().await.map_err(|_| STORAGE)?;
    let work = move |folder: &Path| {
        // The place stays taken if the client leaves while the game is being read.
        let _place = place;
        work(folder)
    };
    let (step, category) = match with_library(storage, user, work).await {
        Ok(analysis) => return Ok(analysis),
        Err(Failure::Answer(error)) => return Err(error.into()),
        Err(Failure::Storage(step, category)) => (step, category),
    };
    let mut reference = None;
    if let Some(diagnostics) = diagnostics {
        reference = spawn_blocking(move || diagnostics.record(action, step, category))
            .await
            .ok()
            .flatten();
    }
    Err(SaveError {
        error: STORAGE,
        reference,
    })
}

async fn list(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
) -> Result<Json<Library>, ApiError> {
    with_library(storage, user, |folder| {
        let mut items = Vec::new();
        let mut damaged = Vec::new();
        let mut warning = None;
        for entry in entries(folder)? {
            let entry = entry.map_err(|_| STORAGE)?;
            let Some(id) = entry
                .file_name()
                .to_str()
                .filter(|id| valid_id(id))
                .map(str::to_owned)
            else {
                continue;
            };
            if !entry.file_type().map_err(|_| STORAGE)?.is_dir() {
                continue;
            }
            let directory = entry.path();
            if let Some(version) = newest(&directory)? {
                let Some(analysis) = read_version(&directory, &id, version)? else {
                    warning = Some(
                        "Some saved analyses are hidden because their latest version is damaged.",
                    );
                    damaged.push(Damaged { id, version });
                    continue;
                };
                items.push(Summary {
                    id,
                    title: analysis.title,
                    version,
                });
            }
        }
        items.sort_by(|a, b| a.title.cmp(&b.title).then(a.id.cmp(&b.id)));
        damaged.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(Library {
            items,
            damaged,
            warning,
        })
    })
    .await
    .map_err(ApiError::from)
}

async fn latest(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    path: Result<RoutePath<String>, PathRejection>,
) -> Result<Json<Analysis>, ApiError> {
    let RoutePath(id) = path.map_err(|_| NOT_FOUND)?;
    with_library(storage, user, move |folder| read(folder, &id, None))
        .await
        .map_err(ApiError::from)
}

async fn history(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    path: Result<RoutePath<String>, PathRejection>,
) -> Result<Json<Vec<SavedVersion>>, ApiError> {
    let RoutePath(id) = path.map_err(|_| NOT_FOUND)?;
    with_library(storage, user, move |folder| saved_versions(folder, &id))
        .await
        .map_err(ApiError::from)
}

async fn previous(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    path: Result<RoutePath<(String, String)>, PathRejection>,
) -> Result<Json<Analysis>, ApiError> {
    let RoutePath((id, version)) = path.map_err(|_| NOT_FOUND)?;
    let version = version.parse().map_err(|_| NOT_FOUND)?;
    with_library(storage, user, move |folder| {
        read(folder, &id, Some(version))
    })
    .await
    .map_err(ApiError::from)
}

async fn create(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    Extension(diagnostics): Extension<Option<SaveDiagnostics>>,
    body: Body,
) -> Result<Json<Analysis>, SaveError> {
    let draft = parse(body, false)?;
    let (accounts, owner) = (storage.clone(), user.id.clone());
    save(storage, user, diagnostics, Action::Create, move |_| {
        let mut random = [0; 16];
        getrandom::fill(&mut random)
            .map_err(|_| Failure::Storage(Step::GenerateId, Category::Other))?;
        let id = hex::encode(random);
        publish(&accounts, &owner, id, draft, 1)
    })
    .await
}

async fn update(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    Extension(diagnostics): Extension<Option<SaveDiagnostics>>,
    path: Result<RoutePath<String>, PathRejection>,
    body: Body,
) -> Result<Json<Analysis>, SaveError> {
    let RoutePath(id) = path.map_err(|_| NOT_FOUND)?;
    let draft = parse(body, true)?;
    let (accounts, owner) = (storage.clone(), user.id.clone());
    save(storage, user, diagnostics, Action::Update, move |folder| {
        let current = read(folder, &id, None)?;
        if Some(current.version) != draft.version {
            return Err(CONFLICT.into());
        }
        let version = current.version.checked_add(1).ok_or(Failure::Storage(
            Step::AdvanceVersion,
            Category::VersionLimit,
        ))?;
        publish(&accounts, &owner, id, draft, version)
    })
    .await
}

fn parse(body: Body, updating: bool) -> Result<Draft, ApiError> {
    let Json(mut draft) =
        body.map_err(|error| ApiError(error.status(), "Invalid analysis request."))?;
    draft.title = draft.title.trim().to_owned();
    let refusal = if draft.title.is_empty() {
        Some("Enter a title.")
    } else if draft.title.chars().count() > TITLE_CHARS {
        Some("The title is longer than 200 characters. Shorten it.")
    } else if draft.title.contains(char::is_control) {
        Some("The title contains a character that cannot be stored. Type it again.")
    } else if draft.version.is_some() != updating || draft.version == Some(0) {
        Some("Invalid version.")
    } else {
        None
    };
    if let Some(message) = refusal {
        return Err(ApiError(StatusCode::BAD_REQUEST, message));
    }
    if serde_json::to_vec(&(&draft.title, &draft.pgn))
        .map_err(|_| STORAGE)?
        .len()
        > ANALYSIS_BYTES
    {
        return Err(ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Analysis too large.",
        ));
    }
    Ok(draft)
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn entries(folder: &Path) -> Result<impl Iterator<Item = io::Result<fs::DirEntry>>, Failure> {
    match fs::read_dir(folder) {
        Ok(entries) => Ok(Some(entries).into_iter().flatten()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None.into_iter().flatten()),
        Err(error) => Err(storage(Step::ListVersions)(error)),
    }
}

fn versions(directory: &Path) -> Result<Vec<u64>, Failure> {
    let mut versions = Vec::new();
    for entry in entries(directory)? {
        let path = entry.map_err(storage(Step::ListVersions))?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            let version = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .and_then(|stem| stem.parse::<u64>().ok())
                .ok_or(Failure::Storage(Step::ListVersions, Category::Damaged))?;
            versions.push(version);
        }
    }
    Ok(versions)
}

fn newest(directory: &Path) -> Result<Option<u64>, Failure> {
    Ok(versions(directory)?.into_iter().max())
}

/// The newest versions of an analysis, the newest first. Their numbers give the order, because a
/// copy of the files can lose the times.
fn saved_versions(folder: &Path, id: &str) -> Result<Vec<SavedVersion>, Failure> {
    if !valid_id(id) {
        return Err(NOT_FOUND.into());
    }
    let directory = folder.join(id);
    let mut versions = versions(&directory)?;
    if versions.is_empty() {
        return Err(NOT_FOUND.into());
    }
    versions.sort_unstable_by(|a, b| b.cmp(a));
    versions.truncate(LISTED_VERSIONS);
    versions
        .into_iter()
        .map(|version| {
            let file = fs::metadata(directory.join(format!("{version}.json")))
                .map_err(storage(Step::ListVersions))?;
            let saved = file.modified().map_err(storage(Step::ListVersions))?;
            Ok(SavedVersion {
                version,
                time: saved
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |time| time.as_secs()),
                bytes: file.len(),
            })
        })
        .collect()
}

fn read(folder: &Path, id: &str, version: Option<u64>) -> Result<Analysis, Failure> {
    if !valid_id(id) {
        return Err(NOT_FOUND.into());
    }
    let directory = folder.join(id);
    let version = match version {
        Some(version) => version,
        None => newest(&directory)?.ok_or(NOT_FOUND)?,
    };
    read_version(&directory, id, version)?
        .ok_or(Failure::Storage(Step::ReadVersion, Category::Damaged))
}

fn read_version(directory: &Path, id: &str, version: u64) -> Result<Option<Analysis>, Failure> {
    let bytes = fs::read(directory.join(format!("{version}.json"))).map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            NOT_FOUND.into()
        } else {
            storage(Step::ReadVersion)(error)
        }
    })?;
    Ok(serde_json::from_slice::<Analysis>(&bytes)
        .ok()
        .filter(|analysis| analysis.id == id && analysis.version == version))
}

fn publish(
    accounts: &Storage,
    owner: &str,
    id: String,
    draft: Draft,
    version: u64,
) -> Result<Analysis, Failure> {
    let invalid = || {
        ApiError(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Enter one valid PGN game.",
        )
    };
    if !pgn::is_single_game(draft.pgn.as_bytes()) {
        return Err(invalid().into());
    }
    let directory = accounts.folder(owner).join(&id);
    let analysis = Analysis {
        id,
        title: draft.title,
        version,
        pgn: draft.pgn,
    };
    let content =
        serde_json::to_vec(&analysis).map_err(|error| storage(Step::WriteVersion)(error.into()))?;
    let reservation = accounts.reserve(owner, content.len() as u64).ok_or(FULL)?;
    if version == 1 {
        fs::create_dir_all(&directory).map_err(storage(Step::CreateDirectory))?;
    }
    let mut staged = NamedTempFile::new_in(&directory).map_err(storage(Step::StageVersion))?;
    staged
        .write_all(&content)
        .map_err(storage(Step::WriteVersion))?;
    staged
        .as_file()
        .sync_all()
        .map_err(storage(Step::SyncVersion))?;
    // Two devices can read the same base. Only one may publish its successor.
    staged
        .persist_noclobber(directory.join(format!("{version}.json")))
        .map_err(|error| {
            if error.error.kind() == ErrorKind::AlreadyExists {
                CONFLICT.into()
            } else {
                storage(Step::PublishVersion)(error.error)
            }
        })?;
    reservation.keep();
    Ok(analysis)
}
