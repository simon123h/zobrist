//! Whole collections for offline use. The files lie in a storage service that speaks the S3
//! protocol. This server only signs links to them, so a download never passes through it.

use std::error::Error;
use std::fs;
use std::io::ErrorKind;
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::rejection::{PathRejection, QueryRejection};
use axum::extract::{Path as RoutePath, Query, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Extension, Json, Router};
use hmac::digest::InvalidLength;
use hmac::{Hmac, KeyInit as _, Mac as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use tokio::sync::Semaphore;
use tokio::task::spawn_blocking;
use url::{Host, Url};

use crate::diagnostics::utc;
use crate::{ApiError, User, https_agent};

const LINK_SECONDS: u64 = 60 * 60;
const LIST_SECONDS: u64 = 60;
const LIST_BYTES: u64 = 1024 * 1024;
/// Each request to the storage holds a thread that the searches need too.
const REQUESTS: usize = 4;

const NOT_OFFERED: ApiError = ApiError(
    StatusCode::NOT_FOUND,
    "This collection has no such download.",
);
const UNAVAILABLE: ApiError = ApiError(
    StatusCode::BAD_GATEWAY,
    "Downloads are not available right now. Try again later.",
);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    endpoint: String,
    region: String,
    bucket: String,
    key_id: String,
    key: String,
}

/// A bucket with one list for each collection and one file for each version.
pub(super) struct Bucket {
    settings: Settings,
    requests: Arc<Semaphore>,
}

/// One version of a collection. The newest comes first in the list.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    sha256: String,
    date: String,
    bytes: u64,
    format_version: u16,
    games: u64,
    notice: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Download {
    #[serde(flatten)]
    entry: Entry,
    url: String,
    expires_at: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Wanted {
    sha256: Option<String>,
}

impl Bucket {
    /// The settings lie beside the configuration, because they hold a secret and because a server
    /// from before this feature refuses a configuration with an unknown member.
    pub(super) fn beside(config: &Path) -> Result<Option<Self>, Box<dyn Error>> {
        let content = match fs::read(config.with_added_extension("downloads")) {
            Ok(content) => content,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("Cannot read the download settings: {error}").into()),
        };
        // The error of the parser can quote the key.
        let settings =
            serde_json::from_slice(&content).map_err(|_| "Invalid download settings.")?;
        Ok(Some(Self::new(settings)?))
    }

    fn new(mut settings: Settings) -> Result<Self, &'static str> {
        let url = Url::parse(&settings.endpoint).map_err(|_| "Invalid download endpoint.")?;
        let origin = url.origin().ascii_serialization();
        let local = url.scheme() == "http" && url.host() == Some(Host::Ipv4(Ipv4Addr::LOCALHOST));
        if !(url.scheme() == "https" || local)
            || settings
                .endpoint
                .strip_suffix('/')
                .unwrap_or(&settings.endpoint)
                != origin
        {
            return Err("Invalid download endpoint.");
        }
        settings.endpoint = origin;
        // These become part of an address without any escaping.
        for name in [&settings.region, &settings.bucket, &settings.key_id] {
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_'))
            {
                return Err("Invalid download settings.");
            }
        }
        if settings.key.is_empty() {
            return Err("Invalid download settings.");
        }
        Ok(Self {
            settings,
            requests: Arc::new(Semaphore::new(REQUESTS)),
        })
    }

    /// A link that lets anyone read one file for some seconds, signed with AWS Signature Version 4.
    pub(super) fn link(&self, file: &str, now: u64, seconds: u64) -> Result<String, InvalidLength> {
        let Settings {
            endpoint,
            region,
            bucket,
            key_id,
            key,
        } = &self.settings;
        let time = utc(now).replace(['-', ':'], "");
        let day = time.split('T').next().unwrap_or_default();
        let host = endpoint
            .split_once("://")
            .map_or(endpoint.as_str(), |(_, host)| host);
        let path = format!("/{bucket}/{file}");
        let query = format!(
            "X-Amz-Algorithm=AWS4-HMAC-SHA256\
             &X-Amz-Credential={key_id}%2F{day}%2F{region}%2Fs3%2Faws4_request\
             &X-Amz-Date={time}&X-Amz-Expires={seconds}&X-Amz-SignedHeaders=host"
        );
        let request = format!("GET\n{path}\n{query}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD");
        let text = format!(
            "AWS4-HMAC-SHA256\n{time}\n{day}/{region}/s3/aws4_request\n{}",
            hex::encode(Sha256::digest(request))
        );
        let mut signature = format!("AWS4{key}").into_bytes();
        for part in [day, region, "s3", "aws4_request", &text] {
            let mut step = Hmac::<Sha256>::new_from_slice(&signature)?;
            step.update(part.as_bytes());
            signature = step.finalize().into_bytes().to_vec();
        }
        Ok(format!(
            "{endpoint}{path}?{query}&X-Amz-Signature={}",
            hex::encode(signature)
        ))
    }

    fn versions(&self, collection: &str, now: u64) -> Result<Vec<Entry>, ApiError> {
        let link = self
            .link(&format!("{collection}.json"), now, LIST_SECONDS)
            .map_err(|_| UNAVAILABLE)?;
        let mut response = https_agent().get(&link).call().map_err(|_| UNAVAILABLE)?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(Vec::new());
        }
        if response.status() != StatusCode::OK {
            return Err(UNAVAILABLE);
        }
        let list = response
            .body_mut()
            .with_config()
            .limit(LIST_BYTES)
            .read_to_vec()
            .map_err(|_| UNAVAILABLE)?;
        let entries: Vec<Entry> = serde_json::from_slice(&list).map_err(|_| UNAVAILABLE)?;
        // A hash becomes the name of a file in a signed link.
        if entries.iter().all(|entry| is_hash(&entry.sha256)) {
            Ok(entries)
        } else {
            Err(UNAVAILABLE)
        }
    }
}

fn is_hash(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn routes(bucket: Option<Bucket>) -> Router {
    Router::new()
        .route("/collections/{id}/download", get(download))
        .with_state(bucket.map(Arc::new))
}

async fn download(
    Extension(user): Extension<User>,
    State(bucket): State<Option<Arc<Bucket>>>,
    path: Result<RoutePath<String>, PathRejection>,
    query: Result<Query<Wanted>, QueryRejection>,
) -> Result<Json<Download>, ApiError> {
    let RoutePath(id) = path.map_err(|_| NOT_OFFERED)?;
    let Query(wanted) =
        query.map_err(|_| ApiError(StatusCode::BAD_REQUEST, "Invalid download query."))?;
    let bucket = bucket
        .filter(|_| user.database(&id).is_some())
        .ok_or(NOT_OFFERED)?;
    let place = bucket
        .requests
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| UNAVAILABLE)?;
    spawn_blocking(move || {
        // Kept until the storage has answered, even when the player has gone.
        let _place = place;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| UNAVAILABLE)?
            .as_secs();
        let entry = bucket
            .versions(&id, now)?
            .into_iter()
            .find(|entry| {
                wanted
                    .sha256
                    .as_ref()
                    .is_none_or(|hash| *hash == entry.sha256)
            })
            .ok_or(NOT_OFFERED)?;
        let url = bucket
            .link(&entry.sha256, now, LINK_SECONDS)
            .map_err(|_| UNAVAILABLE)?;
        Ok(Json(Download {
            entry,
            url,
            expires_at: now + LINK_SECONDS,
        }))
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}
