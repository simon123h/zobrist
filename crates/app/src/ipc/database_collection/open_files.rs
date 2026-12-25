//! Open handles to native collections. Each one keeps the state in which it was opened.
use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::SystemTime;

use zobrist_store::{Database, OpenError, PositionComparison};

use super::{database_error, upgrades};

// Compare usually needs a small number of active sources. Never keep a handle per
// registered collection, and never hold the whole cache locked during file I/O.
const CAPACITY: usize = 4;

#[derive(PartialEq, Eq)]
struct Revision {
    length: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
    /// The start of the file names its newest state with a checksum. A save changes it last.
    header: [u8; 28],
    #[cfg(windows)]
    identity: same_file::Handle,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

impl Revision {
    fn read(path: &Path) -> io::Result<(Self, File)> {
        let mut file = File::open(path)?;
        #[cfg(windows)]
        let identity = same_file::Handle::from_file(file.try_clone()?)?;
        let metadata = file.metadata()?;
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            (
                metadata.dev(),
                metadata.ino(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            )
        };
        let mut header = [0; 28];
        let count = file.read(&mut header)?;
        header[count..].fill(0);
        Ok((
            Self {
                length: metadata.len(),
                modified: metadata.modified()?,
                created: metadata.created().ok(),
                header,
                #[cfg(any(unix, windows))]
                identity,
            },
            file,
        ))
    }
}

struct Opened {
    revision: Revision,
    database: Database,
}

#[derive(Default)]
struct Slot {
    file: Mutex<Option<Opened>>,
}

static OPEN: Mutex<VecDeque<(PathBuf, Arc<Slot>)>> = Mutex::new(VecDeque::new());

fn slot(path: &Path) -> Arc<Slot> {
    let mut files = OPEN.lock().unwrap_or_else(PoisonError::into_inner);
    let slot = files
        .iter()
        .position(|(key, _)| key == path)
        .and_then(|index| files.remove(index))
        .map_or_else(|| Arc::new(Slot::default()), |(_, slot)| slot);
    files.push_front((path.to_owned(), Arc::clone(&slot)));
    let expired = (files.len() > CAPACITY).then(|| files.pop_back());
    drop(files);
    drop(expired);
    slot
}

pub(super) fn open(path: &Path, rank: usize) -> io::Result<Database> {
    Ok(open_revision(path, rank)?.0)
}

fn open_revision(path: &Path, rank: usize) -> io::Result<(Database, Revision)> {
    // Overflow sources must not evict the same four hot indexes on every comparison.
    let slot = if rank < CAPACITY {
        slot(path)
    } else {
        Arc::new(Slot::default())
    };
    let mut file = slot.file.lock().unwrap_or_else(PoisonError::into_inner);
    let read =
        || Revision::read(path).map_err(|error| io::Error::new(error.kind(), "File unavailable"));
    let (mut revision, mut reader) = read()?;
    if let Some(known) = file.take()
        && known.revision == revision
    {
        let database = known.database.clone();
        *file = Some(known);
        return Ok((database, revision));
    }
    if matches!(
        Database::from_file(reader.try_clone()?),
        Err(OpenError::Version { found, expected }) if found < expected
    ) {
        drop(reader);
        upgrades::upgrade(path)?;
        (revision, reader) = read()?;
    }
    let database = Database::from_file(reader).map_err(database_error)?;
    let (current, _) = Revision::read(path)?;
    if current != revision {
        return Err(io::Error::other(
            "The database changed while it was being opened. Please retry.",
        ));
    }
    *file = Some(Opened {
        revision,
        database: database.clone(),
    });
    Ok((database, current))
}

pub(in crate::ipc) fn with_position_source(
    path: &Path,
    scan: impl FnOnce(Database) -> Result<PositionComparison, OpenError>,
) -> io::Result<PositionComparison> {
    super::file_name(path)?;
    let (database, revision) = open_revision(path, 0)?;
    let matches = scan(database).map_err(database_error)?;
    if Revision::read(path).is_ok_and(|(current, _)| current == revision) {
        Ok(matches)
    } else {
        Err(io::Error::other(
            "The database changed during the search. Please retry.",
        ))
    }
}

pub(super) fn forget(path: &Path) {
    OPEN.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .retain(|(key, _)| key != path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use shakmaty::{Chess, Outcome};
    use std::{env, fs, process};
    use zobrist_core::game::GameBuilder;
    use zobrist_store::DatabaseWriter;

    #[test]
    fn large_comparisons_reuse_the_full_cache_budget() -> io::Result<()> {
        let root = env::temp_dir().join(format!("zobrist-many-{}", process::id()));
        fs::create_dir(&root)?;
        let paths = (0..=CAPACITY)
            .map(|index| root.join(format!("{index}.zobrist")))
            .collect::<Vec<_>>();
        for path in &paths {
            DatabaseWriter::create(path)?.finish()?;
        }
        let cached = || {
            OPEN.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .iter()
                .filter(|(key, _)| paths.contains(key))
                .map(|(_, slot)| Arc::clone(slot))
                .collect::<Vec<_>>()
        };
        let _first = super::super::open_comparison(&paths)?;
        let before = cached();
        let _second = super::super::open_comparison(&paths)?;
        let shared = cached()
            .iter()
            .filter(|item| before.iter().any(|old| Arc::ptr_eq(item, old)))
            .count();
        assert_eq!(shared, CAPACITY);
        for path in &paths {
            forget(path);
        }
        fs::remove_dir_all(root)
    }

    #[test]
    fn refuses_matches_when_the_collection_is_replaced_during_search() -> io::Result<()> {
        let root = env::temp_dir().join(format!("zobrist-scan-{}", process::id()));
        fs::create_dir(&root)?;
        let path = root.join("games.zobrist");
        let pgn = root.join("games.pgn");
        fs::write(&pgn, "[Event \"Original\"]\n\n1. e4 *\n")?;
        zobrist_store::import_pgn(&pgn, &path, |_| Ok(())).unwrap();
        let other = root.join("other.zobrist");
        DatabaseWriter::create(&other)?.finish()?;
        let result = with_position_source(&path, |database| {
            Database::compare_position_by_source(
                &[database],
                &shakmaty::Chess::new(),
                None,
                None,
                std::num::NonZeroUsize::MIN,
                |_| {
                    fs::rename(&other, &path).unwrap();
                    None
                },
            )
        });
        forget(&path);
        fs::remove_dir_all(root)?;
        assert_eq!(
            result.unwrap_err().to_string(),
            "The database changed during the search. Please retry."
        );
        Ok(())
    }

    #[test]
    fn shows_a_game_added_in_place_and_still_notices_damage() -> io::Result<()> {
        let root = env::temp_dir().join(format!("zobrist-grown-cache-{}", process::id()));
        fs::create_dir(&root)?;
        let path = root.join("games.zobrist");
        let game = GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown);
        let mut writer = DatabaseWriter::create(&path)?;
        writer.push(&game)?;
        writer.finish()?;
        let mut damaged = fs::read(&path)?;
        damaged[28] ^= 1;
        let prior = open(&path, 0)?;
        for number in 2..4 {
            zobrist_store::append_database_game(&path, &game)?;
            let current = open(&path, 0)?;
            assert_eq!(current.game_count(), number);
            assert_eq!(current.file_identity()?, prior.file_identity()?);
        }
        assert_eq!(prior.game_count(), 1);
        drop(prior);

        fs::write(&path, damaged)?;
        let mut damaged = open(&path, 0)?;
        assert!(damaged.game(std::num::NonZeroU64::MIN).is_err());
        drop(damaged);
        forget(&path);
        fs::remove_dir_all(root)
    }

    #[test]
    fn an_earlier_format_is_upgraded_when_it_is_first_opened() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("games.zobrist");
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../store/tests/fixtures");
        fs::copy(fixtures.join("version-1.zobrist"), &path)?;
        assert_eq!(open(&path, 0)?.game_count(), 2);
        let upgraded = fs::read(&path)?;
        forget(&path);
        assert_eq!(open(&path, 0)?.game_count(), 2);
        assert_eq!(fs::read(&path)?, upgraded);
        forget(&path);
        Ok(())
    }

    #[test]
    fn refreshes_after_replacement_and_refuses_a_missing_or_damaged_source() -> io::Result<()> {
        let root = env::temp_dir().join(format!("zobrist-open-cache-{}", process::id()));
        fs::create_dir(&root)?;
        let path = root.join("games.zobrist");
        DatabaseWriter::create(&path)?.finish()?;
        let prior = open(&path, 0)?;
        assert_eq!(prior.game_count(), 0);
        assert_eq!(open(&path, 0)?.game_count(), 0);
        fs::rename(&path, root.join("old.zobrist"))?;
        assert!(open(&path, 0).is_err());
        fs::write(&path, b"not a collection")?;
        assert!(open(&path, 0).is_err());
        fs::remove_file(&path)?;
        let pgn = root.join("sample.pgn");
        fs::write(&pgn, "[Event \"New\"]\n\n1. e4 *\n")?;
        zobrist_store::import_pgn(&pgn, &path, |_| Ok(()))
            .map_err(|e| io::Error::other(format!("{e:?}")))?;
        assert_eq!(open(&path, 0)?.game_count(), 1);
        assert_eq!(prior.game_count(), 0);
        forget(&path);
        drop(prior);
        fs::remove_dir_all(root)
    }
}
