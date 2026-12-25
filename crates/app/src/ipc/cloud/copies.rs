//! Copies of Zobrist Cloud collections on this device, which need no connection afterwards.
//!
//! The server describes the file of a collection and gives a link to it that expires. The link
//! leads to another host, so its request carries no sign-in, and it is neither stored nor shown.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Read, Seek as _, SeekFrom, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use sysinfo::{DiskRefreshKind, Disks};
use ts_rs::TS;
use url::Url;
use zobrist_store::{Database, FORMAT_VERSION, OpenError, PendingWrite, publish_new};

use super::{
    ACCOUNT_LIMIT, CONNECT_WAIT, CloudConnection, CloudRefusal, CloudState, REPLY_WAIT, RootCerts,
    TlsConfig, TlsProvider,
};
use crate::ipc::database_collection::{CollectionCard, check_new_collection, publish_listed};
use crate::ipc::file_collection::{lock_collection, publish_collection, read_list};
use crate::ipc::{Response, RunningWrite, SharedGames};

const LIST: &str = "cloud-copies.json";
/// A download keeps this distance between two points that are safely on the disk. After a crash
/// the bytes behind the last one may be missing although the file has its length.
const STEP: u64 = if cfg!(any(test, feature = "webdriver")) {
    4096
} else {
    64 * 1024 * 1024
};
/// Room that stays free on the disk.
const SPARE: u64 = 100_000_000;
/// The largest file on the file systems of most USB sticks.
const SMALL_FILE: u64 = 4 * 1024 * 1024 * 1024 - 1;
/// A pause and a cancel wait for the last read, so it stays short.
const SILENCE: Duration = Duration::from_secs(if cfg!(feature = "webdriver") { 2 } else { 10 });
/// Attempts in a row without a single byte before the player is asked.
const ATTEMPTS: u32 = 8;
const MOMENT: Duration = if cfg!(test) {
    Duration::from_millis(5)
} else {
    Duration::from_secs(1)
};
const LOST: &str = "The connection was lost. Continue when you are online again.";
const UNEXPECTED: &str = "Zobrist Cloud returned an unexpected answer. Try again later.";
const DAMAGED: &str =
    "The downloaded file is damaged, so it was deleted. Continue to download it again.";

/// What the view can ask about copies of cloud collections.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum CloudCopyRequest {
    /// The copies on this device and their downloads. Nothing is sent.
    ListCloudCopies,
    /// Ask Zobrist Cloud which collections of the account can be downloaded.
    OfferCloudCopies,
    /// Start or continue a download and answer when it ends or stops.
    DownloadCloudCopy {
        /// A collection of the account, or one with an unfinished download.
        collection: String,
        /// The new file, for a download that starts.
        #[ts(optional)]
        destination: Option<PathBuf>,
    },
    /// Stop a download and keep what has arrived.
    PauseCloudCopy {
        /// The collection.
        collection: String,
    },
    /// Stop a download and delete what has arrived.
    CancelCloudCopy {
        /// The collection.
        collection: String,
    },
}

/// One version of the file of a collection, as Zobrist Cloud describes it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CloudFile {
    sha256: String,
    date: String,
    #[ts(type = "number")]
    bytes: u64,
    format_version: u32,
    #[ts(type = "number")]
    games: u64,
    /// Credit, source and license of the games.
    notice: String,
}

impl CloudFile {
    fn plain(&self) -> bool {
        let digest = self.sha256.as_bytes();
        let date = self.date.as_bytes();
        digest.len() == 64
            && digest
                .iter()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            && date.len() == 10
            && date.iter().enumerate().all(|(place, byte)| match place {
                4 | 7 => *byte == b'-',
                _ => byte.is_ascii_digit(),
            })
            && self.bytes > 0
    }
}

/// A file with the link to it.
#[derive(Deserialize)]
struct Described {
    #[serde(flatten)]
    file: CloudFile,
    url: Url,
}

/// A collection that the player can download.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct CloudOffer {
    collection: String,
    name: String,
    file: CloudFile,
    /// Whether this version of the app can read the file.
    readable: bool,
}

/// The collections that can be downloaded or the reason there are none.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum CloudOffers {
    /// Zobrist Cloud answered.
    Offered {
        /// Those with a file, in the order of the account.
        offers: Vec<CloudOffer>,
    },
    /// Nothing can be shown.
    Refused {
        /// The reason, without detail.
        refusal: CloudRefusal,
    },
}

/// What a download does at the moment.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
pub enum CloudCopyStage {
    /// Bytes arrive.
    Loading,
    /// The connection is lost, and the app tries again.
    Waiting,
    /// Everything is here and is compared with the checksum.
    Checking,
    /// Waits for the player.
    Paused,
    /// The app was closed during the download.
    Interrupted,
}

/// An unfinished download.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct CloudCopyDownload {
    file: CloudFile,
    stage: CloudCopyStage,
    /// The bytes that are here, or the checked ones during the check.
    #[ts(type = "number")]
    received: u64,
    /// Why it stopped or started over.
    message: Option<String>,
}

/// A collection that the player has downloaded or is downloading.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct CloudCopy {
    collection: String,
    name: String,
    path: PathBuf,
    /// The finished copy, if its file is still in its place.
    installed: Option<CloudFile>,
    download: Option<CloudCopyDownload>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Download {
    file: CloudFile,
    paused: bool,
}

/// A copy as `cloud-copies.json` holds it.
#[derive(Clone, Deserialize, Serialize)]
struct SavedCopy {
    name: String,
    path: PathBuf,
    installed: Option<CloudFile>,
    download: Option<Download>,
}

impl SavedCopy {
    /// The unfinished file lies beside its destination, so its last step needs no second copy.
    fn part(&self) -> PathBuf {
        let mut name = self.path.clone().into_os_string();
        name.push(".part");
        name.into()
    }
}

type SavedCopies = BTreeMap<String, SavedCopy>;

fn read(directory: &Path) -> io::Result<SavedCopies> {
    read_list(
        &directory.join(LIST),
        "the list of downloaded databases",
        "Your databases are untouched. Restore the list from a backup or move it aside.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )
}

fn edit<T>(directory: &Path, change: impl FnOnce(&mut SavedCopies) -> T) -> io::Result<T> {
    let _lock = lock_collection(directory, "cloud-copies.lock")?;
    let mut copies = read(directory)?;
    let result = change(&mut copies);
    publish_collection(&directory.join(LIST), &copies)?;
    Ok(result)
}

/// The download of this process. The lists on disk hold everything that outlives it.
#[derive(Default)]
pub(super) struct Copies {
    /// Held by the one download that runs, also while a blocked read outlives its pause.
    work: Mutex<()>,
    running: Mutex<Option<(String, CloudCopyStage, u64)>>,
    messages: Mutex<BTreeMap<String, String>>,
}

impl Copies {
    fn show(&self, collection: &str, stage: CloudCopyStage, received: u64) {
        *self.running.lock().unwrap_or_else(PoisonError::into_inner) =
            Some((collection.to_owned(), stage, received));
    }

    fn say(&self, collection: &str, message: Option<String>) {
        let mut messages = self.messages.lock().unwrap_or_else(PoisonError::into_inner);
        match message {
            Some(message) => messages.insert(collection.to_owned(), message),
            None => messages.remove(collection),
        };
    }

    fn list(&self, directory: &Path) -> io::Result<Vec<CloudCopy>> {
        let running = self
            .running
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let messages = self
            .messages
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let shown = |(collection, copy): (String, SavedCopy)| {
            let part = copy.part();
            let message = messages.get(&collection).cloned();
            let download = copy.download.map(|Download { file, paused }| {
                let live = running.as_ref().filter(|live| live.0 == collection);
                let (stage, received) = match live {
                    Some((_, stage, received)) if !paused => (*stage, *received),
                    _ => (
                        if paused || message.is_some() {
                            CloudCopyStage::Paused
                        } else {
                            CloudCopyStage::Interrupted
                        },
                        fs::metadata(part).map_or(0, |part| part.len()),
                    ),
                };
                CloudCopyDownload {
                    file,
                    stage,
                    received,
                    message,
                }
            });
            CloudCopy {
                collection,
                name: copy.name,
                installed: copy.installed.filter(|_| copy.path.is_file()),
                path: copy.path,
                download,
            }
        };
        Ok(read(directory)?
            .into_iter()
            .map(shown)
            .filter(|copy| copy.installed.is_some() || copy.download.is_some())
            .collect())
    }
}

/// Why a download stops for something that Zobrist Cloud said.
const fn explain(refusal: CloudRefusal) -> &'static str {
    match refusal {
        CloudRefusal::Unavailable | CloudRefusal::SignedOut | CloudRefusal::Expired => {
            "Sign in to Zobrist to go on with the download."
        }
        CloudRefusal::Waiting => "Your Zobrist account is waiting for approval.",
        CloudRefusal::Blocked => "Your Zobrist account is blocked.",
        CloudRefusal::Offline => LOST,
        CloudRefusal::CollectionMissing => "Zobrist Cloud no longer offers this database.",
        CloudRefusal::GameMissing
        | CloudRefusal::PageMissing
        | CloudRefusal::Mismatch
        | CloudRefusal::Changed
        | CloudRefusal::Failed => UNEXPECTED,
    }
}

fn refused(refusal: CloudRefusal) -> io::Error {
    io::Error::other(explain(refusal))
}

fn size(bytes: u64) -> String {
    let (unit, name) = if bytes < 1_000_000_000 {
        (1_000_000, "MB")
    } else {
        (1_000_000_000, "GB")
    };
    let tenths = bytes / (unit / 10);
    format!("{}.{} {name}", tenths / 10, tenths % 10)
}

/// The free bytes on the disk of a folder and whether it only takes files below 4 GiB.
/// Nothing for a place that the system does not list, such as some network folders.
fn room(folder: &Path) -> Option<(u64, bool)> {
    // Windows lists its drives without the prefix that a canonical path gets there.
    let folder = if cfg!(windows) {
        std::path::absolute(folder)
    } else {
        folder.canonicalize()
    }
    .ok()?;
    let disks =
        Disks::new_with_refreshed_list_specifics(DiskRefreshKind::nothing().with_storage()).ok()?;
    let disk = disks
        .iter()
        .filter(|disk| folder.starts_with(disk.mount_point()))
        .max_by_key(|disk| disk.mount_point().components().count())?;
    // Linux lists neither tmpfs nor most network folders. The disk around one is not its disk.
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt as _;
        let device = |path: &Path| fs::metadata(path).ok().map(|found| found.dev());
        if device(&folder) != device(disk.mount_point()) {
            return None;
        }
    }
    let system = disk.file_system().to_string_lossy().to_ascii_lowercase();
    let small = matches!(system.as_str(), "vfat" | "msdos" | "fat" | "fat32");
    Some((disk.available_space(), small))
}

fn check_room(room: Option<(u64, bool)>, bytes: u64, missing: u64) -> io::Result<()> {
    let Some((free, small)) = room else {
        return Ok(());
    };
    if small && bytes > SMALL_FILE {
        return Err(io::Error::other(
            "This disk cannot hold files over 4 GB. Choose a folder on another disk.",
        ));
    }
    if free < missing.saturating_add(SPARE) {
        return Err(io::Error::other(format!(
            "There is not enough space on this disk. The download needs {}, and {} are free.",
            size(missing.saturating_add(SPARE)),
            size(free),
        )));
    }
    Ok(())
}

fn check_readable(file: &CloudFile) -> io::Result<()> {
    if file.format_version > FORMAT_VERSION {
        return Err(io::Error::other(
            "This database needs a newer version of Zobrist. Update the app first.",
        ));
    }
    Ok(())
}

fn folder(path: &Path) -> io::Result<&Path> {
    path.parent()
        .filter(|folder| folder.is_dir())
        .ok_or_else(|| io::Error::other("The folder of the download is not available."))
}

fn written(error: &io::Error, path: &Path) -> io::Error {
    io::Error::other(if error.kind() == ErrorKind::StorageFull {
        "The disk is full. Free some space and continue.".to_owned()
    } else {
        format!("Could not write {}. {error}", path.display())
    })
}

/// What the host of the file answers.
enum Reply {
    /// The file from this byte on.
    From(u64, Box<dyn Read>),
    /// The link is no longer valid.
    Expired,
    /// No connection, or an answer that a later attempt can change.
    Lost,
}

/// Asks for a file from `start` on. The link holds its own permission, so nothing of the account
/// goes along.
fn request(link: &Url, start: u64, bytes: u64) -> Reply {
    let mut settings = ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_connect(Some(CONNECT_WAIT))
        .timeout_per_read(Some(SILENCE));
    if link.scheme() == "http" {
        settings = settings.proxy(None);
    }
    let mut call = settings.build().new_agent().get(link.as_str());
    if start > 0 {
        call = call.header("Range", format!("bytes={start}-"));
    }
    let Ok(response) = call.call() else {
        return Reply::Lost;
    };
    let from = match response.status().as_u16() {
        200 => 0,
        206 if response
            .headers()
            .get("Content-Range")
            .and_then(|range| range.to_str().ok())
            .is_some_and(|range| range == format!("bytes {start}-{}/{bytes}", bytes - 1)) =>
        {
            start
        }
        403 => return Reply::Expired,
        _ => return Reply::Lost,
    };
    Reply::From(from, Box::new(response.into_body().into_reader()))
}

/// Waits longer after each failed attempt, but at most half a minute.
fn wait(attempt: u32, task: &PendingWrite) -> io::Result<()> {
    for _ in 0..(1 << attempt).min(30) {
        task.check()?;
        thread::sleep(MOMENT);
    }
    task.check()
}

impl CloudState {
    /// Asks for the newest version of a collection's file, or for the one with this hash.
    fn describe(&self, collection: &str, digest: Option<&str>) -> Result<Described, CloudRefusal> {
        let access = self.access()?;
        let epoch = self.desk().epoch;
        let mut address = access.address(&["api", "collections", collection, "download"]);
        if let Some(digest) = digest {
            address.query_pairs_mut().append_pair("sha256", digest);
        }
        match access.fetch(&address, REPLY_WAIT, ACCOUNT_LIMIT)? {
            (200, body) => serde_json::from_slice::<Described>(&body)
                .ok()
                .filter(|described| {
                    // Only a server on this machine may give a link without encryption.
                    let safe = described.url.scheme() == "https"
                        || (described.url.scheme() == "http"
                            && access.origin.scheme() == "http"
                            && described.url.host() == access.origin.host());
                    safe && described.file.plain()
                        && digest.is_none_or(|digest| digest == described.file.sha256)
                })
                .ok_or(CloudRefusal::Failed),
            (401, _) => Err(self.expire(&access, epoch)),
            (403, _) => Err(match self.connect() {
                CloudConnection::Refused { refusal } => refusal,
                CloudConnection::Connected { .. } => CloudRefusal::Failed,
            }),
            (404, _) => Err(CloudRefusal::CollectionMissing),
            (502..=504, _) => Err(CloudRefusal::Offline),
            _ => Err(CloudRefusal::Failed),
        }
    }

    fn offers(&self) -> CloudOffers {
        let collections = match self.connect() {
            CloudConnection::Connected { collections } => collections,
            CloudConnection::Refused { refusal } => return CloudOffers::Refused { refusal },
        };
        let mut offers = Vec::new();
        for collection in collections {
            match self.describe(&collection.id, None) {
                Ok(Described { file, .. }) => offers.push(CloudOffer {
                    readable: check_readable(&file).is_ok(),
                    collection: collection.id,
                    name: collection.name,
                    file,
                }),
                Err(CloudRefusal::CollectionMissing) => {}
                Err(refusal) => return CloudOffers::Refused { refusal },
            }
        }
        CloudOffers::Offered { offers }
    }

    /// Notes a new download. Whatever is refused here leaves nothing behind.
    fn begin(
        &self,
        directory: &Path,
        collection: &str,
        path: PathBuf,
        task: &PendingWrite,
    ) -> io::Result<()> {
        check_new_collection(&path)?;
        for (name, copy) in read(directory)? {
            if copy.download.is_none() {
                continue;
            }
            if name == collection {
                return Err(io::Error::other(
                    "This database is already being downloaded.",
                ));
            }
            if copy.path == path {
                return Err(io::Error::other(
                    "Another download already uses this file name. Choose a new file.",
                ));
            }
        }
        let Described { file, .. } = self.describe(collection, None).map_err(refused)?;
        check_readable(&file)?;
        check_room(room(folder(&path)?), file.bytes, file.bytes)?;
        let name = self.desk().session.as_ref().and_then(|session| {
            let listed = session
                .collections
                .iter()
                .find(|entry| entry.id == collection)?;
            Some(listed.name.clone())
        });
        let copy = SavedCopy {
            name: name.unwrap_or_else(|| collection.to_owned()),
            path,
            installed: None,
            download: Some(Download {
                file,
                paused: false,
            }),
        };
        task.check()?;
        // Bytes of a forgotten download must not become part of this one.
        remove(&copy.part())
            .and_then(|()| File::create_new(copy.part()))
            .map_err(|error| written(&error, &copy.part()))?;
        edit(directory, |copies| {
            copies.insert(collection.to_owned(), copy);
        })
    }

    fn download(
        &self,
        directory: &Path,
        collection: &str,
        destination: Option<PathBuf>,
        task: &PendingWrite,
    ) -> io::Result<()> {
        let copies = &self.copies;
        let _work = copies.work.lock().unwrap_or_else(PoisonError::into_inner);
        copies.say(collection, None);
        let begun = match destination {
            Some(path) => self.begin(directory, collection, path, task),
            None => edit(directory, |copies| {
                if let Some(copy) = copies.get_mut(collection)
                    && let Some(download) = &mut copy.download
                {
                    download.paused = false;
                }
            }),
        };
        let result = begun.and_then(|()| {
            // A pause needs no explanation. Any other reason to stop stays with the download, since
            // the page that asked may be closed.
            let failure = match self.load(directory, collection, task) {
                Ok(Some(copy)) => install(directory, collection, &copy, task)
                    .err()
                    .filter(|error| error.kind() != ErrorKind::Interrupted),
                Ok(None) => None,
                Err(error) => task.check().is_ok().then_some(error),
            };
            let Some(failure) = failure else {
                return Ok(());
            };
            let finished = read(directory)?
                .get(collection)
                .is_some_and(|copy| copy.download.is_none());
            if finished {
                // The file has its name, but Files does not list it. No download can say so.
                return Err(failure);
            }
            copies.say(collection, Some(failure.to_string()));
            Ok(())
        });
        *copies
            .running
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = None;
        result
    }

    /// Brings the whole file of a noted download to the disk and checks it.
    fn load(
        &self,
        directory: &Path,
        collection: &str,
        task: &PendingWrite,
    ) -> io::Result<Option<SavedCopy>> {
        loop {
            let Some(copy) = read(directory)?.remove(collection) else {
                return Ok(None);
            };
            let Some(Download { file, .. }) = &copy.download else {
                return Ok(None);
            };
            let path = copy.part();
            folder(&path)?;
            // The end of the app or a full disk can come between the name of the file and its entry
            // in the list. Such a file takes its last step again.
            if !path.exists() && self.has_name(collection, file, &copy.path, task)? {
                fs::rename(&copy.path, &path).map_err(|error| written(&error, &path))?;
            }
            let mut part = File::options()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&path)
                .map_err(|error| written(&error, &path))?;
            if self.fetch(collection, file, (&mut part, &path), task)? {
                self.check(collection, file, (part, &path), task)?;
                return Ok(Some(copy));
            }
            let Described { file, .. } = self.describe(collection, None).map_err(refused)?;
            check_readable(&file)?;
            part.set_len(0)?;
            self.copies.say(
                collection,
                Some(format!(
                    "A newer version replaced the one you were downloading, so the download started over with the version of {}.",
                    file.date
                )),
            );
            edit(directory, |copies| {
                if let Some(copy) = copies.get_mut(collection)
                    && let Some(download) = &mut copy.download
                {
                    download.file = file;
                }
            })?;
        }
    }

    /// Fetches the missing bytes. Answers false if this version is no longer offered.
    fn fetch(
        &self,
        collection: &str,
        file: &CloudFile,
        (part, path): (&mut File, &Path),
        task: &PendingWrite,
    ) -> io::Result<bool> {
        let bytes = file.bytes;
        let mut length = match part.metadata()?.len() {
            whole if whole == bytes => bytes,
            here if here < bytes => here - here % STEP,
            _ => 0,
        };
        part.set_len(length)?;
        check_room(room(folder(path)?), bytes, bytes - length)?;
        self.copies
            .show(collection, CloudCopyStage::Loading, length);
        let mut link = None;
        let mut expired = false;
        let mut attempts = 0;
        while length < bytes {
            task.check()?;
            let found = match link.take() {
                Some(link) => Ok(link),
                None => self
                    .describe(collection, Some(&file.sha256))
                    .map(|described| described.url),
            };
            let before = length;
            match found {
                Ok(found) => match request(&found, length, bytes) {
                    Reply::From(start, reader) => {
                        length = self.copy(collection, file, start, reader, (part, path), task)?;
                        link = Some(found);
                    }
                    Reply::Expired if expired => return Err(io::Error::other(UNEXPECTED)),
                    Reply::Expired => {
                        expired = true;
                        continue;
                    }
                    Reply::Lost => link = Some(found),
                },
                Err(CloudRefusal::CollectionMissing) => return Ok(false),
                Err(CloudRefusal::Offline) => {}
                Err(refusal) => return Err(refused(refusal)),
            }
            if length > before {
                attempts = 0;
                expired = false;
            }
            if length < bytes {
                attempts += 1;
                if attempts > ATTEMPTS {
                    return Err(io::Error::other(LOST));
                }
                self.copies
                    .show(collection, CloudCopyStage::Waiting, length);
                wait(attempts, task)?;
            }
        }
        Ok(true)
    }

    /// Appends what arrives and answers with the new length, also when the connection breaks.
    fn copy(
        &self,
        collection: &str,
        file: &CloudFile,
        start: u64,
        mut reader: impl Read,
        (part, path): (&mut File, &Path),
        task: &PendingWrite,
    ) -> io::Result<u64> {
        let mut length = start;
        let disk = |error: io::Error| written(&error, path);
        part.set_len(length).map_err(disk)?;
        part.seek(SeekFrom::Start(length)).map_err(disk)?;
        let mut block = vec![0; 256 * 1024];
        while length < file.bytes {
            task.check()?;
            let count = match reader.read(&mut block) {
                Ok(0) | Err(_) => break,
                Ok(count) => count,
            };
            let next = length + u64::try_from(count).map_err(io::Error::other)?;
            if next > file.bytes {
                part.set_len(0).map_err(disk)?;
                return Err(io::Error::other(DAMAGED));
            }
            part.write_all(block.get(..count).unwrap_or_default())
                .map_err(disk)?;
            if length / STEP != next / STEP {
                part.sync_data().map_err(disk)?;
            }
            length = next;
            self.copies
                .show(collection, CloudCopyStage::Loading, length);
        }
        Ok(length)
    }

    /// Compares the file on the disk with the checksum. A wrong one is emptied.
    fn check(
        &self,
        collection: &str,
        file: &CloudFile,
        (mut part, path): (File, &Path),
        task: &PendingWrite,
    ) -> io::Result<()> {
        part.sync_all().map_err(|error| written(&error, path))?;
        if self.digest(collection, &mut part, task)? != file.sha256 {
            part.set_len(0)?;
            return Err(io::Error::other(DAMAGED));
        }
        drop(part);
        match Database::open(path) {
            // The app converts an earlier version when it first opens the database.
            Ok(_) => Ok(()),
            Err(OpenError::Version { found, expected }) if found < expected => Ok(()),
            Err(error) => Err(io::Error::other(format!(
                "Zobrist cannot open the downloaded database: {error}."
            ))),
        }
    }

    /// Whether the whole file of a download already lies in its place.
    fn has_name(
        &self,
        collection: &str,
        file: &CloudFile,
        path: &Path,
        task: &PendingWrite,
    ) -> io::Result<bool> {
        Ok(fs::symlink_metadata(path)
            .is_ok_and(|found| found.is_file() && found.len() == file.bytes)
            && self.digest(collection, &mut File::open(path)?, task)? == file.sha256)
    }

    fn digest(&self, collection: &str, file: &mut File, task: &PendingWrite) -> io::Result<String> {
        file.seek(SeekFrom::Start(0))?;
        let mut digest = Sha256::new();
        let mut block = vec![0; 1024 * 1024];
        let mut checked = 0;
        loop {
            task.check()?;
            self.copies
                .show(collection, CloudCopyStage::Checking, checked);
            let count = file.read(&mut block)?;
            if count == 0 {
                break;
            }
            digest.update(block.get(..count).unwrap_or_default());
            checked += u64::try_from(count).map_err(io::Error::other)?;
        }
        Ok(hex::encode(digest.finalize()))
    }

    fn cancel(&self, directory: &Path, collection: &str) -> io::Result<()> {
        // The download has lost its permission and leaves the file once its last read ends.
        let _work = self
            .copies
            .work
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        self.copies.say(collection, None);
        let part = edit(directory, |copies| {
            let copy = copies.get_mut(collection)?;
            copy.download.take()?;
            let part = copy.part();
            if copy.installed.is_none() {
                copies.remove(collection);
            }
            Some(part)
        })?;
        part.map_or(Ok(()), |part| remove(&part))
    }
}

/// Removes a file that may be gone already.
fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Writes the credit beside the games, as the license asks. It stays when the app is gone.
/// Answers false if another text already has the name.
fn write_credit(text: &Path, notice: &str) -> io::Result<bool> {
    match File::create_new(text) {
        Ok(mut created) => created
            .write_all(notice.as_bytes())
            .map(|()| true)
            .map_err(|error| {
                let _removed = fs::remove_file(text);
                written(&error, text)
            }),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            Ok(fs::read(text).is_ok_and(|found| found == notice.as_bytes()))
        }
        Err(error) => Err(written(&error, text)),
    }
}

/// Gives a checked file its name and lists it in Files.
fn install(
    directory: &Path,
    collection: &str,
    copy: &SavedCopy,
    task: &PendingWrite,
) -> io::Result<()> {
    let Some(Download { file, .. }) = &copy.download else {
        return Ok(());
    };
    let folder = folder(&copy.path)?;
    let name = copy.path.file_stem().unwrap_or_default().to_string_lossy();
    let card = CollectionCard::reference(copy.name.clone());
    publish_listed(directory, Some(card), task, || {
        // The player may have saved another file under this name since the start.
        let mut path = copy.path.clone();
        let mut number = 1;
        loop {
            let text = path.with_file_name(format!(
                "{} (source and license).txt",
                path.file_stem().unwrap_or_default().to_string_lossy()
            ));
            if !path.exists() && write_credit(&text, &file.notice)? {
                match publish_new(&copy.part(), &path) {
                    Err(error) if error.kind() == ErrorKind::AlreadyExists && path.exists() => {}
                    Err(error) => return Err(written(&error, &path)),
                    Ok(()) => break,
                }
            }
            number += 1;
            path = folder.join(format!("{name} {number}.zobrist"));
        }
        // Some drives give the name by a rename, and then the unfinished file is already gone.
        let _removed = fs::remove_file(copy.part());
        edit(directory, |copies| {
            let installed = Some(file.clone());
            copies.insert(
                collection.to_owned(),
                SavedCopy {
                    name: copy.name.clone(),
                    path: path.clone(),
                    installed,
                    download: None,
                },
            );
        })?;
        Ok(path)
    })
}

impl CloudCopyRequest {
    /// Answers on the blocking worker that owns this request. A download stays until its end.
    pub fn answer(
        self,
        cloud: &CloudState,
        games: &SharedGames,
        directory: &Path,
        write: Option<&RunningWrite>,
    ) -> io::Result<Response> {
        let copies = || cloud.copies.list(directory);
        match self {
            Self::ListCloudCopies => Ok(Response::ListCloudCopies { copies: copies()? }),
            Self::OfferCloudCopies => Ok(Response::OfferCloudCopies {
                answer: cloud.offers(),
            }),
            Self::DownloadCloudCopy {
                collection,
                destination,
            } => {
                let standalone = PendingWrite::default();
                let task = write.map_or(&standalone, |write| write.permission().as_ref());
                cloud.download(directory, &collection, destination, task)?;
                Ok(Response::DownloadCloudCopy { copies: copies()? })
            }
            Self::PauseCloudCopy { collection } => {
                edit(directory, |copies| {
                    if let Some(copy) = copies.get_mut(&collection)
                        && let Some(download) = &mut copy.download
                    {
                        download.paused = true;
                    }
                })?;
                games.stop_cloud_copy(&collection);
                Ok(Response::PauseCloudCopy { copies: copies()? })
            }
            Self::CancelCloudCopy { collection } => {
                games.stop_cloud_copy(&collection);
                cloud.cancel(directory, &collection)?;
                Ok(Response::CancelCloudCopy { copies: copies()? })
            }
        }
    }
}

#[cfg(test)]
mod tests;
