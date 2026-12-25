//! Downloads from a loopback server that stands in for Zobrist Cloud and for the host of its files.

use std::io::{BufRead as _, BufReader};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Instant;

use serde_json::{Value, json};
use zobrist_store::import_pgn;

use super::*;
use crate::ipc::DesktopRequest;
use crate::ipc::cloud::CloudAccess;
use crate::ipc::workos::ZobristAccount;

const CODE: &str = "synthetic-preview-code-0123456789abcdef";
const NOTICE: &str = "Synthetic Archive\n(c) by Ada\nLicense: CC BY-NC 4.0";

/// What the host does with one request for the file.
#[derive(Clone, Copy)]
enum Act {
    /// Send the rest.
    Serve,
    /// Hang up after this many bytes.
    Break(usize),
    /// Send this many bytes and then nothing until `Host::hang_up`.
    Hold(usize),
    /// Say that the link has expired.
    Expire,
    /// Ignore the range and send everything.
    Whole,
}

struct Offered {
    bytes: Vec<u8>,
    digest: String,
    date: &'static str,
    format_version: u32,
    /// The size that the description names.
    size: u64,
}

impl Offered {
    fn new(bytes: Vec<u8>, date: &'static str) -> Self {
        Self {
            digest: hex::encode(Sha256::digest(&bytes)),
            size: bytes.len().try_into().unwrap(),
            bytes,
            date,
            format_version: 3,
        }
    }
}

struct Host {
    origin: String,
    /// The versions, the newest first. Without one the collection has no download.
    offered: Arc<Mutex<Vec<Offered>>>,
    acts: Arc<Mutex<Vec<Act>>>,
    /// The start that each request for the file asked for.
    starts: Arc<Mutex<Vec<u64>>>,
    descriptions: Arc<AtomicU32>,
    /// Connections of `Act::Hold`.
    held: Arc<Mutex<Vec<TcpStream>>>,
    profile: tempfile::TempDir,
}

fn answer(stream: &mut TcpStream, status: u16, headers: &str, body: &[u8], length: usize) {
    let _sent = write!(
        stream,
        "HTTP/1.1 {status} Host\r\nContent-Length: {length}\r\nConnection: close\r\n{headers}\r\n"
    )
    .and_then(|()| stream.write_all(body));
}

impl Host {
    fn serve(offered: Vec<Offered>, acts: &[Act]) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let host = Self {
            origin: format!("http://{}", listener.local_addr().unwrap()),
            offered: Arc::new(Mutex::new(offered)),
            acts: Arc::new(Mutex::new(acts.to_vec())),
            starts: Arc::default(),
            descriptions: Arc::default(),
            held: Arc::default(),
            profile: tempfile::tempdir().unwrap(),
        };
        let origin = host.origin.clone();
        let (offered, acts) = (Arc::clone(&host.offered), Arc::clone(&host.acts));
        let held = Arc::clone(&host.held);
        let (starts, descriptions) = (Arc::clone(&host.starts), Arc::clone(&host.descriptions));
        thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut lines = Vec::new();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.trim_end().is_empty() {
                        break;
                    }
                    lines.push(line.trim_end().to_ascii_lowercase());
                }
                let Some(target) = lines.first().and_then(|line| line.split(' ').nth(1)) else {
                    continue;
                };
                let signed_in = lines.contains(&format!("authorization: bearer {CODE}"));
                if let Some(digest) = target.strip_prefix("/file/") {
                    assert!(!lines.iter().any(|line| line.starts_with("authorization")));
                    let start: usize = lines
                        .iter()
                        .find_map(|line| line.strip_prefix("range: bytes=")?.strip_suffix('-'))
                        .map_or(0, |start| start.parse().unwrap());
                    starts.lock().unwrap().push(start.try_into().unwrap());
                    let offered = offered.lock().unwrap();
                    let file = offered.iter().find(|file| file.digest == digest).unwrap();
                    let act = {
                        let mut acts = acts.lock().unwrap();
                        if acts.is_empty() {
                            Act::Serve
                        } else {
                            acts.remove(0)
                        }
                    };
                    let whole = file.bytes.len();
                    let rest = &file.bytes[start..];
                    let range = format!("Content-Range: bytes {start}-{}/{whole}\r\n", whole - 1);
                    let (status, range) = if start > 0 {
                        (206, range.as_str())
                    } else {
                        (200, "")
                    };
                    match act {
                        Act::Serve => answer(&mut stream, status, range, rest, rest.len()),
                        Act::Break(count) => {
                            answer(&mut stream, status, range, &rest[..count], rest.len());
                        }
                        Act::Hold(count) => {
                            answer(&mut stream, status, range, &rest[..count], rest.len());
                            held.lock().unwrap().push(stream);
                        }
                        Act::Expire => answer(&mut stream, 403, "", b"", 0),
                        Act::Whole => answer(&mut stream, 200, "", &file.bytes, whole),
                    }
                } else if !signed_in {
                    answer(&mut stream, 401, "", b"", 0);
                } else if target == "/api/me" {
                    let body = r#"{"id":"player","collections":[{"id":"archive","name":"Synthetic Archive"},{"id":"other","name":"Other"}]}"#;
                    answer(&mut stream, 200, "", body.as_bytes(), body.len());
                } else {
                    descriptions.fetch_add(1, Ordering::Relaxed);
                    let offered = offered.lock().unwrap();
                    let file = target
                        .strip_prefix("/api/collections/archive/download")
                        .and_then(|query| match query.strip_prefix("?sha256=") {
                            Some(digest) => offered.iter().find(|file| file.digest == digest),
                            None => offered.first(),
                        });
                    match file {
                        Some(file) => {
                            let body = json!({
                                "sha256": file.digest, "date": file.date, "bytes": file.size,
                                "formatVersion": file.format_version, "games": 40,
                                "notice": NOTICE, "url": format!("{origin}/file/{}", file.digest),
                                "expiresAt": 1
                            })
                            .to_string();
                            answer(&mut stream, 200, "", body.as_bytes(), body.len());
                        }
                        None => answer(&mut stream, 404, "", b"", 0),
                    }
                }
            }
        });
        host
    }

    /// A start of the app. The profile stays the same.
    fn app(&self) -> App<'_> {
        App {
            host: self,
            cloud: CloudState::new(
                CloudAccess::preview(&self.origin, CODE.as_bytes()),
                ZobristAccount::disabled(),
            ),
            games: SharedGames::default(),
        }
    }

    fn path(&self) -> PathBuf {
        self.profile.path().join("Archive.zobrist")
    }

    fn part(&self) -> PathBuf {
        self.profile.path().join("Archive.zobrist.part")
    }

    fn hang_up(&self) {
        self.held.lock().unwrap().clear();
    }

    fn starts(&self) -> Vec<u64> {
        self.starts.lock().unwrap().clone()
    }
}

struct App<'a> {
    host: &'a Host,
    cloud: CloudState,
    games: SharedGames,
}

impl App<'_> {
    fn ask(&self, request: Value) -> io::Result<Value> {
        let request: DesktopRequest = serde_json::from_value(request).unwrap();
        let write = self.games.start_write(&request)?;
        let DesktopRequest::CloudCopies(request) = request else {
            unreachable!()
        };
        let directory = self.host.profile.path();
        request
            .answer(&self.cloud, &self.games, directory, write.as_ref())
            .map(|answer| json!(answer))
    }

    /// Starts the download and answers with the archive as the view gets it.
    fn start(&self) -> io::Result<Value> {
        self.ask(json!({
            "type": "DownloadCloudCopy", "collection": "archive", "destination": self.host.path()
        }))
        .map(|answer| answer["copies"][0].clone())
    }

    fn go_on(&self) -> Value {
        self.ask(json!({"type": "DownloadCloudCopy", "collection": "archive"}))
            .unwrap()["copies"][0]
            .clone()
    }

    fn list(&self) -> Value {
        self.ask(json!({"type": "ListCloudCopies"})).unwrap()["copies"].clone()
    }

    fn wait_for(&self, stage: &str, received: usize) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let download = &self.list()[0]["download"];
            if download["stage"] == stage && download["received"] == received {
                return;
            }
            assert!(Instant::now() < deadline, "still {download}");
            thread::sleep(Duration::from_millis(5));
        }
    }
}

/// A database of more than two steps.
fn database(event: &str) -> Vec<u8> {
    let folder = tempfile::tempdir().unwrap();
    let (source, path) = (
        folder.path().join("made.pgn"),
        folder.path().join("made.zobrist"),
    );
    let games: Vec<String> = (0..200)
        .map(|number| {
            format!(
                "[Event \"{event} {number}\"]\n[White \"Player {number}\"]\n[Result \"1-0\"]\n\n1. e4 {{Note {number} on a long line of text}} e5 2. Nf3 1-0\n\n"
            )
        })
        .collect();
    fs::write(&source, games.concat()).unwrap();
    import_pgn(&source, &path, |_| Ok(())).unwrap();
    let bytes = fs::read(path).unwrap();
    assert!(bytes.len() > 10_000);
    bytes
}

#[test]
fn a_download_lists_the_checked_file_with_its_credit() {
    let bytes = database("First");
    let host = Host::serve(vec![Offered::new(bytes.clone(), "2026-12-01")], &[]);
    let app = host.app();
    let file = json!({
        "sha256": hex::encode(Sha256::digest(&bytes)), "date": "2026-12-01", "bytes": bytes.len(),
        "formatVersion": 3, "games": 40, "notice": NOTICE
    });
    assert_eq!(
        app.ask(json!({"type": "OfferCloudCopies"})).unwrap()["answer"],
        json!({"type": "Offered", "offers": [
            {"collection": "archive", "name": "Synthetic Archive", "file": file, "readable": true}
        ]})
    );
    assert_eq!(
        app.start().unwrap(),
        json!({
            "collection": "archive", "name": "Synthetic Archive", "path": host.path(),
            "installed": file, "download": null
        })
    );
    assert_eq!(fs::read(host.path()).unwrap(), bytes);
    assert!(!host.part().exists());
    assert_eq!(
        fs::read_to_string(host.profile.path().join("Archive (source and license).txt")).unwrap(),
        NOTICE
    );

    let listed = |name: &str| -> Value {
        serde_json::from_slice(&fs::read(host.profile.path().join(name)).unwrap()).unwrap()
    };
    assert_eq!(listed("databases.json"), json!([host.path()]));
    assert_eq!(
        listed("library.json")[host.path().to_str().unwrap()],
        json!({"title": "Synthetic Archive", "role": "Reference", "favorite": false, "searches": []})
    );
    let saved = fs::read_to_string(host.profile.path().join(LIST)).unwrap();
    assert!(!saved.contains("/file/") && !saved.contains(CODE));

    fs::remove_file(host.path()).unwrap();
    assert_eq!(host.app().list(), json!([]));
}

#[test]
fn a_new_download_starts_with_a_file_of_its_own() {
    let bytes = database("First");
    let host = Host::serve(vec![Offered::new(bytes.clone(), "2026-12-01")], &[]);
    let other = host.profile.path().join("Other.zobrist");
    fs::write(&other, "other games").unwrap();
    fs::hard_link(&other, host.part()).unwrap();
    assert!(host.app().start().unwrap()["installed"].is_object());
    assert_eq!(fs::read(host.path()).unwrap(), bytes);
    assert_eq!(fs::read_to_string(other).unwrap(), "other games");
}

#[test]
fn a_broken_connection_goes_on_where_it_stopped() {
    let bytes = database("First");
    let host = Host::serve(
        vec![Offered::new(bytes.clone(), "2026-12-01")],
        &[Act::Break(5000), Act::Break(0), Act::Break(1000)],
    );
    assert!(host.app().start().unwrap()["installed"].is_object());
    assert_eq!(host.starts(), [0, 5000, 5000, 6000]);
    assert_eq!(fs::read(host.path()).unwrap(), bytes);
}

#[test]
fn an_expired_link_is_replaced_once_for_the_same_version() {
    let bytes = database("First");
    let host = Host::serve(
        vec![Offered::new(bytes.clone(), "2026-12-01")],
        &[Act::Break(5000), Act::Expire],
    );
    assert!(host.app().start().unwrap()["installed"].is_object());
    assert_eq!(host.starts(), [0, 5000, 5000]);
    // One before the start, one for each link.
    assert_eq!(host.descriptions.load(Ordering::Relaxed), 3);

    let host = Host::serve(
        vec![Offered::new(bytes, "2026-12-01")],
        &[Act::Expire, Act::Expire],
    );
    let download = &host.app().start().unwrap()["download"];
    assert_eq!(download["stage"], "Paused");
    assert_eq!(download["message"], UNEXPECTED);
}

#[test]
fn a_host_that_ignores_the_range_starts_at_zero() {
    let bytes = database("First");
    let host = Host::serve(
        vec![Offered::new(bytes.clone(), "2026-12-01")],
        &[Act::Break(5000), Act::Whole],
    );
    assert!(host.app().start().unwrap()["installed"].is_object());
    assert_eq!(fs::read(host.path()).unwrap(), bytes);
}

#[test]
fn a_connection_that_stays_away_asks_the_player_and_a_restart_goes_on() {
    let bytes = database("First");
    let mut acts = vec![Act::Break(5000)];
    acts.extend([Act::Break(0); 8]);
    let host = Host::serve(vec![Offered::new(bytes.clone(), "2026-12-01")], &acts);
    let app = host.app();
    let download = &app.start().unwrap()["download"];
    assert_eq!(download["stage"], "Paused");
    assert_eq!(download["received"], 5000);
    assert_eq!(download["message"], LOST);

    let app = host.app();
    assert_eq!(app.list()[0]["download"]["stage"], "Interrupted");
    assert!(app.go_on()["installed"].is_object());
    // Only whole steps are sure to be on the disk after the end of the app.
    assert_eq!(host.starts().last(), Some(&4096));
    assert_eq!(fs::read(host.path()).unwrap(), bytes);
}

#[test]
fn a_pause_keeps_the_bytes_and_a_cancelled_download_leaves_nothing() {
    let bytes = database("First");
    let host = Host::serve(
        vec![Offered::new(bytes.clone(), "2026-12-01")],
        &[Act::Hold(5000), Act::Hold(100)],
    );
    let app = host.app();
    thread::scope(|scope| {
        let running = scope.spawn(|| app.start());
        app.wait_for("Loading", 5000);
        assert_eq!(
            app.start().unwrap_err().to_string(),
            "A database is already being downloaded. Wait for it or pause it first."
        );
        let paused = app
            .ask(json!({"type": "PauseCloudCopy", "collection": "archive"}))
            .unwrap();
        assert_eq!(paused["copies"][0]["download"]["stage"], "Paused");
        assert_eq!(paused["copies"][0]["download"]["received"], 5000);
        host.hang_up();
        running.join().unwrap().unwrap();
    });
    assert_eq!(host.app().list()[0]["download"]["stage"], "Paused");

    thread::scope(|scope| {
        let running = scope.spawn(|| app.go_on());
        app.wait_for("Loading", 4196);
        assert_eq!(
            json!(app.games.prepare_to_close(false)),
            json!({"type": "PrepareToClose", "message": null})
        );
        host.hang_up();
        assert_eq!(running.join().unwrap()["download"]["stage"], "Interrupted");
    });
    assert_eq!(
        app.start().unwrap_err().to_string(),
        "This database is already being downloaded."
    );
    let taken = json!({
        "type": "DownloadCloudCopy", "collection": "other", "destination": host.path()
    });
    assert_eq!(
        app.ask(taken).unwrap_err().to_string(),
        "Another download already uses this file name. Choose a new file."
    );
    assert_eq!(fs::metadata(host.part()).unwrap().len(), 4196);
    let left = app
        .ask(json!({"type": "CancelCloudCopy", "collection": "archive"}))
        .unwrap();
    assert_eq!(left["copies"], json!([]));
    assert!(!host.part().exists());
    assert!(!host.path().exists());
}

#[test]
fn other_content_never_reaches_files() {
    let bytes = database("First");
    let mut offered = Offered::new(bytes.clone(), "2026-12-01");
    offered.bytes[9000] ^= 1;
    let host = Host::serve(vec![offered], &[]);
    let app = host.app();
    let download = &app.start().unwrap()["download"];
    assert_eq!(download["stage"], "Paused");
    assert_eq!(download["received"], 0);
    assert_eq!(download["message"], DAMAGED);
    assert!(!host.path().exists());
    assert!(!host.profile.path().join("databases.json").exists());

    host.offered.lock().unwrap()[0].bytes = bytes;
    assert!(app.go_on()["installed"].is_object());
}

#[test]
fn a_version_that_is_gone_starts_over_with_the_new_one() {
    let new = database("Second");
    let host = Host::serve(
        vec![Offered::new(database("First"), "2026-11-01")],
        &[
            Act::Break(5000),
            Act::Expire,
            Act::Break(300),
            Act::Expire,
            Act::Expire,
        ],
    );
    let app = host.app();
    assert_eq!(
        app.start().unwrap()["download"]["file"]["date"],
        "2026-11-01"
    );
    *host.offered.lock().unwrap() = vec![Offered::new(new.clone(), "2026-12-01")];
    let copy = app.go_on();
    assert_eq!(copy["installed"]["date"], "2026-12-01");
    assert_eq!(fs::read(host.path()).unwrap(), new);
    assert_eq!(host.starts().last(), Some(&0));

    host.offered.lock().unwrap().clear();
    assert_eq!(
        app.ask(json!({"type": "OfferCloudCopies"})).unwrap()["answer"],
        json!({"type": "Offered", "offers": []})
    );
}

#[test]
fn a_download_that_cannot_work_leaves_nothing_behind() {
    let refused = |change: fn(&mut Offered)| {
        let mut offered = Offered::new(database("First"), "2026-12-01");
        change(&mut offered);
        let host = Host::serve(vec![offered], &[]);
        let app = host.app();
        let reason = app.start().unwrap_err().to_string();
        assert_eq!(app.list(), json!([]));
        assert!(!host.part().exists());
        assert_eq!(host.starts(), Vec::<u64>::new());
        reason
    };
    assert_eq!(
        refused(|file| file.format_version = 4),
        "This database needs a newer version of Zobrist. Update the app first."
    );
    let reason = refused(|file| file.size = 4_000_000_000_000_000);
    assert!(
        reason.starts_with(
            "There is not enough space on this disk. The download needs 4000000.1 GB, and "
        ),
        "{reason}"
    );
    assert_eq!(refused(|file| file.date = "tomorrow!!"), UNEXPECTED);

    let host = Host::serve(vec![Offered::new(database("First"), "2026-12-01")], &[]);
    fs::write(host.path(), "mine").unwrap();
    assert_eq!(
        host.app().start().unwrap_err().to_string(),
        format!(
            "A file already exists at {}. Choose a new file.",
            host.path().display()
        )
    );
    assert_eq!(fs::read(host.path()).unwrap(), b"mine");
}

#[test]
fn a_file_saved_under_the_same_name_meanwhile_stays() {
    let bytes = database("First");
    let host = Host::serve(
        vec![Offered::new(bytes.clone(), "2026-12-01")],
        &[Act::Expire, Act::Expire],
    );
    let app = host.app();
    app.start().unwrap();
    fs::write(host.path(), "mine").unwrap();
    let path = host.profile.path().join("Archive 2.zobrist");
    assert_eq!(app.go_on()["path"], json!(path));
    assert_eq!(fs::read(host.path()).unwrap(), b"mine");
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(Database::open(&path).unwrap().game_count(), 200);
}

#[test]
fn a_disk_has_to_hold_the_whole_file() {
    let whole = 10_465_207_025;
    assert!(check_room(Some((10_565_207_025, false)), whole, whole).is_ok());
    assert_eq!(
        check_room(Some((3_249_000_000, false)), whole, whole)
            .unwrap_err()
            .to_string(),
        "There is not enough space on this disk. The download needs 10.5 GB, and 3.2 GB are free."
    );
    assert!(check_room(Some((3_249_000_000, false)), whole, 3_000_000_000).is_ok());
    assert_eq!(
        check_room(Some((99_000_000_000, true)), whole, whole)
            .unwrap_err()
            .to_string(),
        "This disk cannot hold files over 4 GB. Choose a folder on another disk."
    );
    assert!(check_room(None, whole, whole).is_ok());
}

/// The list of the disks leaves out this one, as it does many network folders.
#[cfg(target_os = "linux")]
#[test]
fn a_disk_that_the_system_does_not_list_is_not_taken_for_the_one_around_it() {
    assert_eq!(room(Path::new("/proc")), None);
}

#[test]
fn a_file_that_takes_the_name_at_the_last_moment_stays() {
    let bytes = database("First");
    let host = Host::serve(vec![Offered::new(bytes.clone(), "2026-12-01")], &[]);
    let app = host.app();
    // Another import holds the list of the databases until its own file has the name.
    let list = lock_collection(host.profile.path(), "databases.lock").unwrap();
    let copy = thread::scope(|scope| {
        let running = scope.spawn(|| app.start());
        app.wait_for("Checking", bytes.len());
        thread::sleep(Duration::from_millis(100));
        fs::write(host.path(), "mine").unwrap();
        drop(list);
        running.join().unwrap().unwrap()
    });
    let path = host.profile.path().join("Archive 2.zobrist");
    assert_eq!(copy["path"], json!(path));
    assert_eq!(fs::read(host.path()).unwrap(), b"mine");
    assert_eq!(fs::read(path).unwrap(), bytes);
    assert!(!host.part().exists());
    let texts = ["Archive", "Archive 2"].map(|name| {
        let text = format!("{name} (source and license).txt");
        host.profile.path().join(text).exists()
    });
    assert_eq!(texts, [false, true]);
}

#[test]
fn a_finished_file_that_could_not_be_noted_is_not_loaded_again() {
    let bytes = database("First");
    let host = Host::serve(vec![Offered::new(bytes.clone(), "2026-12-01")], &[]);
    let app = host.app();
    let list = lock_collection(host.profile.path(), "databases.lock").unwrap();
    let lock = host.profile.path().join("cloud-copies.lock");
    let download = thread::scope(|scope| {
        let running = scope.spawn(|| app.start());
        app.wait_for("Checking", bytes.len());
        // The file can still get its name, but the list of the copies takes no change.
        fs::remove_file(&lock).unwrap();
        fs::create_dir(&lock).unwrap();
        drop(list);
        running.join().unwrap().unwrap()["download"].clone()
    });
    assert_eq!(download["stage"], "Paused");
    assert!(download["message"].is_string());

    fs::remove_dir(&lock).unwrap();
    let copy = app.go_on();
    assert_eq!(copy["installed"]["date"], "2026-12-01");
    assert_eq!(copy["path"], json!(host.path()));
    assert_eq!(fs::read(host.path()).unwrap(), bytes);
    assert!(!host.part().exists());
    assert_eq!(host.starts(), [0]);
}

#[test]
fn a_finished_file_that_files_could_not_list_says_so() {
    let bytes = database("First");
    let host = Host::serve(vec![Offered::new(bytes.clone(), "2026-12-01")], &[]);
    let app = host.app();
    // Both lists can be read, but the labels take no change.
    let staged = host.profile.path().join("library.tmp");
    fs::create_dir(&staged).unwrap();
    let error = app.start().unwrap_err().to_string();
    assert!(
        error.starts_with(&format!(
            "The database was saved at {}.",
            host.path().display()
        )) && error.ends_with("Use “Open file…” to register the saved file."),
        "{error}"
    );
    assert_eq!(app.list()[0]["installed"]["date"], "2026-12-01");
    assert_eq!(fs::read(host.path()).unwrap(), bytes);
}

#[test]
fn a_text_of_the_player_beside_the_file_stays() {
    let bytes = database("First");
    let host = Host::serve(vec![Offered::new(bytes.clone(), "2026-12-01")], &[]);
    let text = |name: &str| {
        let name = format!("{name} (source and license).txt");
        host.profile.path().join(name)
    };
    fs::write(text("Archive"), "mine").unwrap();
    let path = host.profile.path().join("Archive 2.zobrist");
    assert_eq!(host.app().start().unwrap()["path"], json!(path));
    assert_eq!(fs::read(path).unwrap(), bytes);
    assert_eq!(fs::read_to_string(text("Archive")).unwrap(), "mine");
    assert_eq!(fs::read_to_string(text("Archive 2")).unwrap(), NOTICE);
}
