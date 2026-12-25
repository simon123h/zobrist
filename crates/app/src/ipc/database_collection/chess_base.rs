//! Private Windows converter. Its only output is a staged database and audit.

use std::fs::{self, File};
use std::io::{self, BufRead as _, BufReader, ErrorKind, Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

use serde::Deserialize;

use super::super::file_collection::{CHESS_BASE_UNAVAILABLE, is_chess_base};
use super::super::long_tasks::ChessBaseTask;
use super::{CatalogEdit, Response, file_name, open_source};

const SAMPLE: u32 = 1_000;

pub(super) fn import(
    directory: &Path,
    source: &Path,
    destination: &Path,
    sample: bool,
    task: &ChessBaseTask,
) -> io::Result<Response> {
    if !cfg!(windows) {
        return Err(io::Error::other(CHESS_BASE_UNAVAILABLE));
    }
    let runtime = std::env::current_exe()?.with_file_name("import");
    convert(directory, source, destination, sample, task, &runtime)
}

fn convert(
    directory: &Path,
    source: &Path,
    destination: &Path,
    sample: bool,
    task: &ChessBaseTask,
    runtime: &Path,
) -> io::Result<Response> {
    let _worker = task.start()?;
    let audit = destination.with_added_extension("report.jsonl");
    file_name(source)?;
    if !is_chess_base(source) || !source.is_file() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Choose a .cbh or .2cbh file beside its companion files.",
        ));
    }
    file_name(destination)?;
    if !destination
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zobrist"))
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Choose a new .zobrist file.",
        ));
    }
    for path in [destination, &audit] {
        match fs::symlink_metadata(path) {
            Ok(_) => {
                return Err(io::Error::new(
                    ErrorKind::AlreadyExists,
                    format!("{} already exists. Choose a new name.", path.display()),
                ));
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    for file in ["node.exe", "zobrist-import.mjs", "zobrist-bridge.exe"] {
        if !runtime.join(file).is_file() {
            return Err(io::Error::new(ErrorKind::NotFound, CHESS_BASE_UNAVAILABLE));
        }
    }
    let stage = create_stage(destination)?;
    let database = stage.join("converted.zobrist");
    let report = database.with_added_extension("report.jsonl");
    let result = (|| {
        run_converter(runtime, source, &database, sample, task)?;
        task.check()?;
        let summary = verify(&database, &report, sample)?;
        let catalog = directory.join("databases.json");
        let edit = CatalogEdit::open(directory, &catalog)?;
        // After the final cancellation point, quit waits for both links and the catalog.
        task.check()?;
        fs::hard_link(&report, &audit).map_err(|error| {
            io::Error::new(error.kind(), format!("Could not save {}. Use a new name on a drive that supports hard links. {error}", audit.display()))
        })?;
        // Never unlink a published name. Another writer may already have replaced it.
        fs::hard_link(&database, destination).map_err(|error| {
            io::Error::new(
                error.kind(),
                format!(
                    "Only the audit was saved at {}. Could not create {}. {error}",
                    audit.display(),
                    destination.display()
                ),
            )
        })?;
        let entries = edit
            .update(|paths| paths.insert(destination.to_owned()))
            .map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!(
                        "Saved {} and {}. {error} Use “Open file…” to register the saved file.",
                        destination.display(),
                        audit.display()
                    ),
                )
            })?;
        Ok::<_, io::Error>((entries, summary))
    })();
    let cleanup = remove_stage(&stage).err().map(|error| {
        format!(
            "Could not remove the temporary folder {}. {error}",
            stage.display()
        )
    });
    let (entries, summary) = result.map_err(|error| match &cleanup {
        Some(warning) => io::Error::new(error.kind(), format!("{error} {warning}")),
        None => error,
    })?;
    Ok(Response::ImportChessBase {
        entries,
        path: destination.to_owned(),
        audit,
        games: summary.games,
        skipped: summary.non_games,
        warnings: summary.records_with_warnings,
        cleanup,
    })
}

fn create_stage(destination: &Path) -> io::Result<PathBuf> {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    loop {
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = destination.with_file_name(format!(".cb-import-{}-{number}", process::id()));
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
}

fn remove_stage(stage: &Path) -> io::Result<()> {
    // On cancellation the bridge sees EOF and can still be releasing its staging files.
    for attempt in 0..=20 {
        match fs::remove_dir_all(stage) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) if attempt == 20 => return Err(error),
            Err(_) => thread::sleep(Duration::from_millis(50)),
        }
    }
    Ok(())
}

fn run_converter(
    runtime: &Path,
    source: &Path,
    database: &Path,
    sample: bool,
    task: &ChessBaseTask,
) -> io::Result<()> {
    let diagnostic = database.with_file_name("diagnostic.txt");
    let mut command = Command::new(runtime.join("node.exe"));
    command
        .current_dir(runtime)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .arg("--")
        .arg(runtime.join("zobrist-import.mjs"))
        .arg(source)
        .arg(database)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(File::create_new(&diagnostic)?);
    if sample {
        command.arg("--limit").arg(SAMPLE.to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    task.check()?;
    let mut child = command.spawn()?;
    loop {
        match task.check().and_then(|()| child.try_wait()) {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                let bytes = tail(&diagnostic)?;
                let reason = String::from_utf8_lossy(&bytes);
                return Err(io::Error::other(format!(
                    "Import failed ({status}). {}",
                    reason.trim()
                )));
            }
            Ok(None) => thread::sleep(Duration::from_millis(75)),
            Err(error) => {
                drop(child.kill());
                child.wait()?;
                return Err(error);
            }
        }
    }
}

fn tail(path: &Path) -> io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    let offset = file.metadata()?.len().saturating_sub(8192);
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    file.take(8192).read_to_end(&mut bytes)?;
    Ok(bytes)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    records: u32,
    start: u32,
    end: u32,
    skip_invalid: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    games: u32,
    offered: u32,
    non_games: u32,
    rejected: u32,
    records_with_warnings: u32,
}

fn verify(database: &Path, report: &Path, sample: bool) -> io::Result<Summary> {
    let mut first = String::new();
    BufReader::new(File::open(report)?.take(8192)).read_line(&mut first)?;
    let header: Header = serde_json::from_str(&first)?;
    let bytes = tail(report)?;
    let last = bytes
        .rsplit(|byte| *byte == b'\n')
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    let summary: Summary = serde_json::from_slice(last)?;
    let requested = if sample {
        header.records.min(SAMPLE)
    } else {
        header.records
    };
    if header.start != 1
        || header.end != requested
        || header.skip_invalid
        || summary.games == 0
        || summary.games != summary.offered
        || summary.rejected != 0
        || summary.records_with_warnings > summary.games
        || summary.games.checked_add(summary.non_games) != Some(requested)
        || open_source(database, usize::MAX)?.game_count() != u64::from(summary.games)
    {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "The database and audit counts disagree.",
        ));
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use std::env;

    use serde_json::json;

    use super::*;
    use crate::ipc::SharedGames;

    #[test]
    fn refuses_other_inputs_and_keeps_both_existing_outputs() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("cb-existing-{}", process::id()));
        fs::create_dir(&directory)?;
        let source = directory.join("Title.cbh");
        let destination = directory.join("Title.zobrist");
        let report = directory.join("Title.zobrist.report.jsonl");
        fs::write(&source, b"source")?;
        let task = ChessBaseTask::default();
        let run = |source, destination| {
            convert(&directory, source, destination, false, &task, &directory)
        };
        assert_eq!(
            run(&source, &source).unwrap_err().kind(),
            ErrorKind::InvalidInput
        );
        assert_eq!(
            run(Path::new("relative.cbh"), &destination)
                .unwrap_err()
                .kind(),
            ErrorKind::InvalidInput
        );
        let missing_converter = run(&source, &destination).unwrap_err();
        assert_eq!(missing_converter.kind(), ErrorKind::NotFound);
        assert_eq!(
            missing_converter.to_string(),
            "This version cannot open ChessBase databases yet. Export them as PGN in ChessBase and open that file."
        );
        fs::write(&report, b"old audit")?;
        assert_eq!(
            run(&source, &destination).unwrap_err().kind(),
            ErrorKind::AlreadyExists
        );
        assert!(!destination.exists());
        fs::write(&destination, b"old database")?;
        assert_eq!(
            run(&source, &destination).unwrap_err().kind(),
            ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(&source)?, b"source");
        assert_eq!(fs::read(&report)?, b"old audit");
        assert_eq!(fs::read(&destination)?, b"old database");
        assert!(!directory.join("databases.json").exists());
        fs::remove_dir_all(directory)
    }

    #[test]
    fn a_partial_or_inconsistent_audit_cannot_publish() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("cb-audit-{}", process::id()));
        fs::create_dir(&directory)?;
        let database = directory.join("converted.zobrist");
        let report = directory.join("audit.jsonl");
        let source = directory.join("round.pgn");
        fs::write(&source, "[Result \"*\"]\n\n1. e4 *\n")?;
        zobrist_store::import_pgn(&source, &database, |_| Ok(()))
            .map_err(|error| io::Error::other(format!("{error:?}")))?;
        let header = json!({"start":1, "end":2, "records":2, "skipInvalid":false});
        let summary =
            json!({"games":1,"offered":1,"rejected":0,"nonGames":1,"recordsWithWarnings":1});
        fs::write(&report, format!("{header}\n{summary}\n"))?;
        let checked = verify(&database, &report, false)?;
        assert_eq!(checked.games, 1);
        assert_eq!(checked.non_games, 1);
        assert_eq!(checked.records_with_warnings, 1);
        for (field, invalid) in [
            ("games", 2),
            ("offered", 2),
            ("rejected", 1),
            ("nonGames", 0),
            ("recordsWithWarnings", 3),
        ] {
            let mut changed = summary.clone();
            changed[field] = json!(invalid);
            fs::write(&report, format!("{header}\n{changed}\n"))?;
            assert!(verify(&database, &report, false).is_err());
        }
        fs::write(&report, format!("{header}\n"))?;
        assert!(verify(&database, &report, false).is_err());
        let other =
            json!({"games":2,"offered":2,"rejected":0,"nonGames":0,"recordsWithWarnings":1});
        fs::write(&report, format!("{header}\n{other}\n"))?;
        assert!(verify(&database, &report, false).is_err());
        fs::remove_dir_all(directory)
    }

    #[test]
    fn cancel_only_stops_the_selected_conversion_and_quit_stops_a_queued_one() -> io::Result<()> {
        let games = SharedGames::default();
        let import = serde_json::from_value(json!({
            "type":"ImportChessBase", "source":"a.cbh", "destination":"a.zobrist", "sample":false
        }))?;
        let first = games.start_write(&import)?.unwrap();
        assert!(games.start_write(&import).is_err());
        assert!(!games.cancel_chess_base_import(Path::new("other.zobrist")));
        first.chess_base().unwrap().check()?;
        assert!(games.cancel_chess_base_import(Path::new("a.zobrist")));
        assert_eq!(
            first.chess_base().unwrap().start().unwrap_err().kind(),
            ErrorKind::Interrupted
        );
        drop(first);
        let next = games.start_write(&import)?.unwrap();
        assert_eq!(
            json!(games.prepare_to_close(false)),
            json!({
                "type":"PrepareToClose",
                "message":"An import is still running. Zobrist closes when it finishes. Close again to stop it and quit."
            })
        );
        assert_eq!(
            json!(games.prepare_to_close(true)),
            json!({"type":"PrepareToClose","message":null})
        );
        assert_eq!(
            next.chess_base().unwrap().start().unwrap_err().kind(),
            ErrorKind::Interrupted
        );
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn windows_converts_and_registers_only_verified_collections() -> io::Result<()> {
        let Some(fixtures) = env::var_os("ZOBRIST_TEST_CHESSBASE").map(PathBuf::from) else {
            return Ok(());
        };
        let runtime = fixtures.join("import");
        let directory = env::temp_dir().join(format!("cb-round-{}", process::id()));
        fs::create_dir(&directory)?;
        for (name, sample, games, skipped) in [
            ("tiny.cbh", false, 1, 1),
            ("tiny.2cbh", false, 1, 0),
            ("large.cbh", true, 999, 1),
        ] {
            let source = fixtures.join(name);
            let destination = directory.join(format!("Runde ü {name}.zobrist"));
            let report = destination.with_added_extension("report.jsonl");
            let bytes = fs::read(&source)?;
            let task = ChessBaseTask::default();
            let answer = json!(convert(
                &directory,
                &source,
                &destination,
                sample,
                &task,
                &runtime
            )?);
            assert_eq!(answer["type"], "ImportChessBase");
            assert_eq!(answer["games"], games);
            assert_eq!(answer["skipped"], skipped);
            assert_eq!(answer["warnings"], games);
            assert_eq!(answer["audit"], json!(report));
            assert_eq!(answer["path"], json!(destination));
            assert_eq!(answer["cleanup"], json!(null));
            assert!(report.is_file());
            assert!(super::super::paths(&directory.join("databases.json"))?.contains(&destination));
            assert_eq!(fs::read(&source)?, bytes);
        }
        let catalog = fs::read(directory.join("databases.json"))?;
        let missing = directory.join("missing.cbh");
        fs::copy(fixtures.join("tiny.cbh"), &missing)?;
        let destination = directory.join("missing.zobrist");
        let error = convert(
            &directory,
            &missing,
            &destination,
            false,
            &ChessBaseTask::default(),
            &runtime,
        )
        .unwrap_err();
        assert!(error.to_string().contains(".cbg"), "{error}");
        assert!(!destination.exists());
        assert!(!destination.with_added_extension("report.jsonl").exists());
        assert_eq!(fs::read(directory.join("databases.json"))?, catalog);
        fs::remove_dir_all(directory)
    }

    #[cfg(windows)]
    #[test]
    fn windows_cancels_the_converter_while_records_are_streaming() -> io::Result<()> {
        let Some(fixtures) = env::var_os("ZOBRIST_TEST_CHESSBASE").map(PathBuf::from) else {
            return Ok(());
        };
        let directory = env::temp_dir().join(format!("cb-stop-{}", process::id()));
        fs::create_dir(&directory)?;
        let source = fixtures.join("large.cbh");
        let destination = directory.join("result.zobrist");
        let runtime = fixtures.join("import");
        let games = SharedGames::default();
        let request = serde_json::from_value(json!({
            "type":"ImportChessBase", "source":source, "destination":destination, "sample":false
        }))?;
        let write = games.start_write(&request)?.unwrap();
        let task = write.chess_base().unwrap();
        thread::scope(|scope| {
            let worker =
                scope.spawn(|| convert(&directory, &source, &destination, false, task, &runtime));
            let mut streaming = false;
            for _ in 0..500 {
                if let Some(stage) = fs::read_dir(&directory)?
                    .flatten()
                    .find(|item| item.path().is_dir())
                    && fs::read_dir(stage.path())?.flatten().any(|entry| {
                        entry
                            .path()
                            .join("audit.jsonl")
                            .metadata()
                            .is_ok_and(|file| file.len() > 0)
                    })
                {
                    streaming = true;
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            assert!(games.cancel_chess_base_import(&destination));
            let error = worker.join().unwrap().unwrap_err();
            assert!(streaming, "the converter did not start its audit");
            assert_eq!(error.to_string(), "Import cancelled.");
            assert_eq!(fs::read_dir(&directory)?.count(), 0);
            Ok::<_, io::Error>(())
        })?;
        fs::remove_dir(directory)
    }
}
