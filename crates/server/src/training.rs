//! The training results of an account, which are the same on all devices of the player. The server
//! does not read them. It keeps their order and tells each device what it does not have yet.
//!
//! The file of an account starts with a header. Each further line is one entry. Lines are only
//! added, so a marker for "seen up to here" is the place of the last line and the stamp in it.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead as _, BufReader, ErrorKind, Seek as _, SeekFrom, Write as _};
use std::ops::{ControlFlow, Range};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use tokio::task::spawn_blocking;

use crate::storage::Storage;
use crate::{ApiError, User};

const FILE: &str = "training.jsonl";
const REQUEST_BYTES: usize = 2 * 1024 * 1024;
const BODY_BYTES: usize = 256 * 1024;
const ANSWER_BYTES: u64 = 2 * 1024 * 1024;
const LIST_BYTES: u64 = 100 * 1024 * 1024;

const FAILED: ApiError = ApiError(
    StatusCode::INTERNAL_SERVER_ERROR,
    "Cannot access the training results.",
);

#[derive(Clone)]
struct Training {
    storage: Storage,
    /// The devices of one account take turns. Whoever waits holds no thread that others need.
    turns: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
}

pub(super) fn routes(storage: Storage) -> Router {
    Router::new()
        .route("/sync", get(state))
        .route(
            "/sync/training",
            post(sync).put(switch).delete(delete_everything),
        )
        .layer(DefaultBodyLimit::max(REQUEST_BYTES))
        .with_state(Training {
            storage,
            turns: Arc::default(),
        })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct News {
    marker: Option<String>,
    entries: Vec<Entry>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    id: String,
    /// Belongs to the app and keeps the exact numbers and order that the app wrote.
    body: Box<RawValue>,
}

#[derive(Serialize)]
struct Answer {
    saving: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    restart: Option<Restart>,
    entries: Vec<Entry>,
    marker: String,
    more: bool,
    refused: Vec<Refused>,
}

/// The server took nothing, and its entries start at the beginning of the list.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
enum Restart {
    /// The device keeps what it has and sends what the list lacks.
    Merge,
    /// Everything was deleted, so the device drops what it has.
    Forget,
}

#[derive(Serialize)]
struct Refused {
    id: String,
    reason: Reason,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Reason {
    KindFull,
    StorageFull,
}

#[derive(Serialize)]
struct Overview {
    training: Saved,
}

#[derive(Serialize)]
struct Saved {
    saving: bool,
    bytes: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Switch {
    saving: bool,
}

#[derive(Serialize)]
struct Deleted {
    marker: String,
}

async fn state(
    State(training): State<Training>,
    Extension(user): Extension<User>,
) -> Result<Json<Overview>, ApiError> {
    training.with_list(user, |list| Ok(list.overview())).await
}

async fn switch(
    State(training): State<Training>,
    Extension(user): Extension<User>,
    switch: Result<Json<Switch>, JsonRejection>,
) -> Result<Json<Overview>, ApiError> {
    let Json(Switch { saving }) =
        switch.map_err(|error| ApiError(error.status(), "Invalid setting."))?;
    training
        .with_list(user, move |list| {
            list.switch(saving)?;
            Ok(list.overview())
        })
        .await
}

async fn delete_everything(
    State(training): State<Training>,
    Extension(user): Extension<User>,
) -> Result<Json<Deleted>, ApiError> {
    training
        .with_list(user, |list| {
            // Every device has to see that this round is newer, also if the clock was set back.
            list.start_round(now()?.max(list.header.round.saturating_add(1)))?;
            Ok(Deleted {
                marker: list.marker(None),
            })
        })
        .await
}

async fn sync(
    State(training): State<Training>,
    Extension(user): Extension<User>,
    news: Result<Json<News>, JsonRejection>,
) -> Result<Json<Answer>, ApiError> {
    let Json(news) = news.map_err(|error| match error.status() {
        status @ StatusCode::PAYLOAD_TOO_LARGE => {
            ApiError(status, "One request can hold at most 2 MB.")
        }
        status => ApiError(status, "Invalid training results."),
    })?;
    for Entry { id, body } in &news.entries {
        if !valid_id(id) || !body.get().starts_with('{') {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "Invalid training results.",
            ));
        }
        if body.get().len() > BODY_BYTES {
            return Err(ApiError(
                StatusCode::PAYLOAD_TOO_LARGE,
                "One training result can hold at most 256 KB.",
            ));
        }
    }
    training
        .with_list(user, move |list| list.exchange(news))
        .await
}

fn valid_id(id: &str) -> bool {
    id.len() == 16
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Milliseconds since 1970.
fn now() -> io::Result<u64> {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?;
    u64::try_from(time.as_millis()).map_err(io::Error::other)
}

impl Training {
    async fn with_list<T: Send + 'static>(
        self,
        user: User,
        work: impl FnOnce(&mut List) -> io::Result<T> + Send + 'static,
    ) -> Result<Json<T>, ApiError> {
        let turn = self
            .turns
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(user.id.clone())
            .or_default()
            .clone();
        let turn = turn.lock_owned().await;
        spawn_blocking(move || {
            let _turn = turn;
            work(&mut List::open(self.storage, user.id)?).map(Json)
        })
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Header {
    /// 0 until everything is deleted for the first time, then the time of the last deletion.
    round: u64,
    saving: bool,
}

impl Header {
    /// Always as long for one round, so that the switch can be changed in its place.
    fn line(self) -> String {
        let Self { round, saving } = self;
        format!("{{\"round\":{round},\"saving\":{saving:<5}}}\n")
    }
}

#[derive(Deserialize, Serialize)]
struct Line<'a> {
    id: &'a str,
    /// Random for each write. After a backup was put back, another line can lie at the same place.
    stamp: &'a str,
    #[serde(borrow)]
    body: &'a RawValue,
}

/// The last line that a device has seen.
struct Seen {
    place: u64,
    stamp: String,
}

struct List {
    storage: Storage,
    owner: String,
    folder: PathBuf,
    header: Header,
    /// 0 while there is no file.
    length: u64,
}

impl List {
    fn open(storage: Storage, owner: String) -> io::Result<Self> {
        let folder = storage.folder(&owner);
        let (header, length) = match File::open(folder.join(FILE)) {
            Ok(file) => {
                let length = file.metadata()?.len();
                let mut line = String::new();
                BufReader::new(file).read_line(&mut line)?;
                (serde_json::from_str(&line)?, length)
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let header = Header {
                    round: 0,
                    saving: true,
                };
                (header, 0)
            }
            Err(error) => return Err(error),
        };
        Ok(Self {
            storage,
            owner,
            folder,
            header,
            length,
        })
    }

    /// Where the first entry begins.
    fn start(&self) -> u64 {
        self.header.line().len() as u64
    }

    fn overview(&self) -> Overview {
        Overview {
            training: Saved {
                saving: self.header.saving,
                bytes: self.length.saturating_sub(self.start()),
            },
        }
    }

    fn switch(&mut self, saving: bool) -> io::Result<()> {
        self.header.saving = saving;
        if self.length == 0 {
            return self.clear();
        }
        let mut file = OpenOptions::new()
            .write(true)
            .open(self.folder.join(FILE))?;
        file.write_all(self.header.line().as_bytes())?;
        file.sync_all()
    }

    fn start_round(&mut self, round: u64) -> io::Result<()> {
        self.header.round = round;
        self.clear()
    }

    /// Leaves only the header.
    fn clear(&mut self) -> io::Result<()> {
        let before = self.length;
        self.create("")?;
        self.storage.count(&self.owner, before, self.length);
        Ok(())
    }

    /// Puts a new file in the place of the old one, so that no part of the old one is left.
    fn create(&mut self, lines: &str) -> io::Result<()> {
        fs::create_dir_all(&self.folder)?;
        let text = self.header.line() + lines;
        let mut staged = NamedTempFile::new_in(&self.folder)?;
        staged.write_all(text.as_bytes())?;
        staged.as_file().sync_all()?;
        staged.persist(self.folder.join(FILE))?;
        self.length = text.len() as u64;
        Ok(())
    }

    fn append(&mut self, lines: &str) -> io::Result<()> {
        let mut file = OpenOptions::new()
            .append(true)
            .open(self.folder.join(FILE))?;
        if let Err(error) = file
            .write_all(lines.as_bytes())
            .and_then(|()| file.sync_all())
        {
            file.set_len(self.length)?;
            return Err(error);
        }
        self.length += lines.len() as u64;
        Ok(())
    }

    /// Visits each line with its place, and returns where the last one that was wanted ends.
    fn read(
        &self,
        from: u64,
        mut visit: impl FnMut(Range<u64>, Line<'_>) -> ControlFlow<()>,
    ) -> io::Result<u64> {
        if self.length == 0 {
            return Ok(0);
        }
        let mut file = BufReader::new(File::open(self.folder.join(FILE))?);
        file.seek(SeekFrom::Start(from))?;
        let mut place = from;
        let mut text = Vec::new();
        loop {
            text.clear();
            file.read_until(b'\n', &mut text)?;
            // An interrupted write can leave a part of a line. No device was told that it is saved.
            if !text.ends_with(b"\n") {
                return Ok(place);
            }
            let next = place + text.len() as u64;
            if visit(place..next, serde_json::from_slice(&text)?).is_break() {
                return Ok(place);
            }
            place = next;
        }
    }

    /// Where the entries begin that a device lacks, unless its last line is not in this file.
    fn after(&self, seen: &Seen) -> io::Result<Option<u64>> {
        if seen.place >= self.length {
            return Ok(None);
        }
        let mut file = BufReader::new(File::open(self.folder.join(FILE))?);
        file.seek(SeekFrom::Start(seen.place))?;
        let mut text = Vec::new();
        file.read_until(b'\n', &mut text)?;
        let same = text.ends_with(b"\n")
            && serde_json::from_slice(&text).is_ok_and(|line: Line<'_>| line.stamp == seen.stamp);
        Ok(same.then_some(seen.place + text.len() as u64))
    }

    fn marker(&self, seen: Option<&Seen>) -> String {
        let (owner, round) = (tag(&self.owner), self.header.round);
        match seen {
            None => format!("{owner}.{round}"),
            Some(Seen { place, stamp }) => format!("{owner}.{round}.{place}.{stamp}"),
        }
    }

    /// The round and the last line in a marker, unless it is one of another account.
    fn understand(&self, marker: &str) -> Option<(u64, Option<Seen>)> {
        let parts: Vec<_> = marker.split('.').collect();
        let (owner, round, seen) = match parts[..] {
            [owner, round] => (owner, round, None),
            [owner, round, place, stamp] => {
                let place = place.parse().ok()?;
                let stamp = stamp.to_owned();
                (owner, round, Some(Seen { place, stamp }))
            }
            _ => return None,
        };
        (owner == tag(&self.owner)).then_some((round.parse().ok()?, seen))
    }

    fn exchange(&mut self, News { marker, entries }: News) -> io::Result<Answer> {
        let mut restart = Some(Restart::Merge);
        let mut last = None;
        let mut from = None;
        if let Some((round, seen)) = marker.and_then(|marker| self.understand(&marker)) {
            match (round.cmp(&self.header.round), seen) {
                (Ordering::Less, _) => restart = Some(Restart::Forget),
                (Ordering::Equal, None) => restart = None,
                (Ordering::Equal, Some(seen)) => {
                    from = self.after(&seen)?;
                    if from.is_some() {
                        restart = None;
                        last = Some(seen);
                    }
                }
                // This file is a copy from before the player deleted everything.
                (Ordering::Greater, _) => self.start_round(round)?,
            }
        }
        let from = from.unwrap_or_else(|| self.start());

        let mut refused = Vec::new();
        let mut own = HashSet::new();
        if restart.is_none() && self.header.saving && !entries.is_empty() {
            refused = self.add(&entries)?;
            own.extend(entries.iter().map(|entry| entry.id.as_str()));
        }

        let mut missing = Vec::new();
        let mut more = false;
        self.read(from, |place, Line { id, stamp, body }| {
            if place.end - from > ANSWER_BYTES {
                more = true;
                return ControlFlow::Break(());
            }
            if !own.contains(id) {
                missing.push(Entry {
                    id: id.to_owned(),
                    body: body.to_owned(),
                });
            }
            last = Some(Seen {
                place: place.start,
                stamp: stamp.to_owned(),
            });
            ControlFlow::Continue(())
        })?;
        Ok(Answer {
            saving: self.header.saving,
            restart,
            entries: missing,
            marker: self.marker(last.as_ref()),
            more,
            refused,
        })
    }

    /// Adds what the list lacks and returns what does not fit.
    fn add(&mut self, entries: &[Entry]) -> io::Result<Vec<Refused>> {
        let start = self.start();
        let mut new: HashSet<_> = entries.iter().map(|entry| entry.id.as_str()).collect();
        let end = self.read(start, |_, line| {
            new.remove(line.id);
            ControlFlow::Continue(())
        })?;
        if end < self.length {
            let file = OpenOptions::new()
                .write(true)
                .open(self.folder.join(FILE))?;
            file.set_len(end)?;
            self.storage.count(&self.owner, self.length, end);
            self.length = end;
        }

        let mut random = [0; 4];
        getrandom::fill(&mut random).map_err(|error| io::Error::other(error.to_string()))?;
        let stamp = hex::encode(random);
        let mut lines = String::new();
        let mut refused = Vec::new();
        let mut reservations = Vec::new();
        let mut reserved = self.length;
        for Entry { id, body } in entries {
            if !new.remove(id.as_str()) {
                continue;
            }
            let stamp = &stamp;
            // JSON has line ends only between its parts, where a space means the same.
            let line = serde_json::to_string(&Line { id, stamp, body })?.replace(['\r', '\n'], " ");
            let length = self.length.max(start) + (lines.len() + line.len() + 1) as u64;
            let reason = if length - start > LIST_BYTES {
                Reason::KindFull
            } else if let Some(reservation) =
                self.storage.reserve_growth(&self.owner, reserved, length)
            {
                reservations.push(reservation);
                reserved = length;
                lines.push_str(&line);
                lines.push('\n');
                continue;
            } else {
                Reason::StorageFull
            };
            refused.push(Refused {
                id: id.clone(),
                reason,
            });
        }
        if lines.is_empty() {
            return Ok(refused);
        }
        if self.length == 0 {
            self.create(&lines)?;
        } else {
            self.append(&lines)?;
        }
        for reservation in reservations {
            reservation.keep();
        }
        Ok(refused)
    }
}

/// Marks to which account a marker belongs, so that a mix-up in an app can't delete anything.
fn tag(owner: &str) -> String {
    hex::encode(&Sha256::digest(owner)[..4])
}
