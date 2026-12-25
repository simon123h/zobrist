//! Reads, creates and extends game databases. Reads, adds and replaces games in PGN files.
//!
//! # File format, version 3
//!
//! A file only grows. Everything that was written stays where it is, and what is new follows it.
//! All integers are little-endian unless a table says that they are numbers. A number holds seven
//! bits per byte, lowest first, and sets the high bit of every byte but the last. A string is a
//! number of bytes followed by that many UTF-8 bytes. All indexes count from zero. All checksums
//! are IEEE CRC-32.
//!
//! | Header bytes | Field |
//! |---|---|
//! | 0–7 | `ZOBRIST\0` (the eighth byte is zero) |
//! | 8–11 | Version, a `u32` |
//! | 12–19 | File offset of the newest state, a `u64` |
//! | 20–23 | Its length, a `u32` |
//! | 24–27 | Its checksum, a `u32` |
//!
//! A state says what the collection holds since it was saved.
//!
//! | State bytes | Field |
//! |---|---|
//! | 0–7 | File offset of the state before it, a `u64`, or zero |
//! | 8–15 | When it was saved, in milliseconds since 1970, a `u64` |
//! | 16–23 | Number of games, a `u64` |
//! | 24–27 | Checksum of the 24 bytes before this field, a `u32` |
//! | 28–35 | Number of tag values, a `u64` |
//! | 36–39 | Number of segments, a `u32` |
//! | 40–43 | Number of position indexes, a `u32` |
//! | 60 each | For each segment its file offset, its games and the lengths of its five parts, all `u64`, and the checksum of its block checksums, a `u32` |
//! | 16 each | For each position index its file offset and its length, both `u64` |
//!
//! Earlier states keep at least their first 28 bytes. The segments and indexes that they name may
//! be gone once a file was written again without its superseded bytes.
//!
//! An append writes its segment and the new state behind the newest state and syncs them. Then it
//! replaces bytes 12 to 27 in one write. They lie in one disk sector, so after a crash the file
//! has either the old games or also the new ones. Readers ignore what follows the newest state.
//!
//! ## Segments
//!
//! A segment holds five parts without padding, and then a `u32` checksum for every 16 KiB of them,
//! counted from the start of the segment. Each part of the collection consists of that part of
//! all segments, one after the other. Indexes into a part count from the start of the first
//! segment. A tag value may occur again in a later segment, with an index of its own.
//!
//! | Part | Fields in file order |
//! | --- | --- |
//! | Games | For each game a byte of flags, the number of its main-line moves, its start position if it has one, the number of its tags, and for each tag the numbers that are the indexes of its name and its value. |
//! | Moves | One `u16` per main-line move. Bits 0–5 give the start square and 6–11 the target square (a1 = 0, h1 = 7, h8 = 63). Bits 12–15 give the promotion (0 none, 2 knight, 3 bishop, 4 rook, 5 queen). Castling targets the rook's square. The whole word `0xffff` is a null move. |
//! | Annotations | For each game with annotations, a sequence of the instructions below ending with byte 0. |
//! | Tag names | Strings in order of first appearance. |
//! | Tag values | Strings in order of first appearance. |
//!
//! | Flag bits | Meaning |
//! | --- | --- |
//! | 0–1 | Result (0 unknown, 1 White wins, 2 Black wins, 3 draw) |
//! | 2 | A start position follows as a FEN string, including en passant and both clocks. Other games use the standard opening position. |
//! | 3 | The start position is one of Chess960. |
//! | 4 | The game has annotations. |
//!
//! Each annotation instruction starts with one byte. Operands follow immediately.
//!
//! | Byte | Instruction |
//! | --- | --- |
//! | 0 | End game. |
//! | 1 | Play the next move from this game's main line in Moves. |
//! | 2 | Play the following `u16` move inside a variation, encoded as in Moves. |
//! | 3 | Begin a variation of the preceding move. |
//! | 4 | End the current variation. |
//! | 5 | Add the following string as a comment. |
//! | 6 | Add the following `u8` annotation symbol to the preceding move. |
//!
//! An append that finds small segments at the end writes their games again in its own segment,
//! which keeps their number small.
//!
//! A game that replaces another one keeps its number. Its segment is written again, and so are the
//! position indexes from that game on. Its new tag names and values follow all others, so a
//! segment can hold them without any game.

mod annotations;
mod codec;
mod compose;
mod game_set;
mod import;
mod index_file;
mod list_tables;
mod material;
mod names;
mod novelty;
mod pending_write;
mod pgn_file;
mod pgn_history;
mod placement;
mod positions;
mod preparation;
mod query;
mod reference;
mod search_text;
mod shared_games;
mod storage;
mod upgrade;
mod writer;

pub use annotations::{AnnotationKind, AnnotationQuery};
pub use game_set::GameSet;
pub use import::{
    ImportError, PgnReport, build_reference, import_pgn, import_pgn_export_for_task,
    import_pgn_for_task, import_pgn_text_for_task, problem_line, read_pgn_entries, zip_pgns,
};
pub use material::{BishopSquares, MaterialQuery, SideMaterial};
pub use names::{NameColumn, NameKind, NameList, NameQuery, NameRow};
pub use novelty::Novelty;
pub use pending_write::PendingWrite;
pub use pgn_file::{
    PgnBatch, PgnGameRow, PgnWriteConflict, add_pgn_game, add_pgn_games, list_pgn_games,
    read_listed_pgn_games, read_pgn_game, replace_pgn_game,
};
pub use placement::PlacementQuery;

pub use pgn_history::{
    PgnHistory, PgnState, PgnStateDetails, delete_pgn_game, pgn_states, prepare_pgn_restore,
    restore_pgn_state,
};

pub use compose::{
    AddedGames, GameKey, StoredGame, append_database_game, append_database_game_excluding,
    compose_collection, replace_database_game,
};
pub use preparation::{
    OpeningLine, PlayerRecord, Preparation, PreparedOpening, PreparedSide, PreparedVariation,
};
pub use query::{
    ComparisonGame, ComparisonMove, DatabaseMove, GameColumn, GameList, GameQuery, HeaderRanges,
    PositionComparison, PositionMatches, RatedPlayers, pgn_eco, pgn_rating, pgn_year,
};
pub use reference::ReferenceCount;
pub use search_text::{PlayerSearch, SearchText};

pub use upgrade::upgrade_database;
pub use writer::{DatabaseWriter, publish_new};

use std::error::Error;
use std::fmt;
use std::fs::{self, DirBuilder, File};
use std::io::{self, Read};
use std::iter;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once, OnceLock, PoisonError};

use index_file::{Covered, PositionIndex};
use storage::{PartReader, Place, Save, Source, State};
use zobrist_core::game::Game;

const MAGIC: &[u8; 8] = b"ZOBRIST\0";
const VERSION: u32 = 3;
/// The version of the file format that this build reads and writes.
pub const FORMAT_VERSION: u32 = VERSION;
static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

/// Why a database could not be opened or a stored game could not be read.
#[derive(Debug)]
pub enum OpenError {
    /// Reading the file failed.
    Read(io::Error),
    /// The file does not identify itself as a zobrist database.
    NotDatabase,
    /// The header names another format version.
    Version {
        /// The version in the file.
        found: u32,
        /// The version this reader supports.
        expected: u32,
    },
    /// A length, checksum, or game record is invalid.
    Damaged,
}

impl fmt::Display for OpenError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Read(error) => error.fmt(formatter),
            Self::NotDatabase => formatter.write_str("not a zobrist database"),
            Self::Version { found, expected } if found < expected => write!(
                formatter,
                "database version {found}, which `zobrist database upgrade` converts to {expected}"
            ),
            Self::Version { found, expected } => {
                write!(formatter, "database version {found}, expected {expected}")
            }
            Self::Damaged => formatter.write_str("damaged zobrist database"),
        }
    }
}

impl Error for OpenError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Read(error) => Some(error),
            Self::NotDatabase | Self::Version { .. } | Self::Damaged => None,
        }
    }
}

impl From<io::Error> for OpenError {
    fn from(error: io::Error) -> Self {
        if matches!(
            error.kind(),
            io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof
        ) {
            Self::Damaged
        } else {
            Self::Read(error)
        }
    }
}

#[derive(Debug, Default)]
struct Indexes {
    position_pages: query::PositionPages,
    dictionary: OnceLock<codec::Dictionary>,
    loading_dictionary: Mutex<()>,
    /// The dictionary for reading single games, which knows most tag values only by their place.
    on_demand: OnceLock<codec::Dictionary>,
    shared_games: Mutex<Option<Arc<shared_games::SharedGames>>>,
    repertoire: Mutex<positions::Repertoire>,
    annotated: Mutex<Option<game_set::Answer<AnnotationQuery>>>,
    with_material: Mutex<Option<game_set::Answer<MaterialQuery>>>,
    with_placement: Mutex<Option<game_set::Answer<PlacementQuery>>>,
}

/// An open database. Opening it reads its directories, and every block of games is verified when
/// it is read. Later changes of the file do not change what an open database holds.
/// Clones share the open file and its in-memory indexes, with independent read cursors.
#[derive(Clone, Debug)]
pub struct Database {
    source: Arc<Source>,
    /// The place of the state that this database shows.
    place: Place,
    state: Arc<State>,
    indexes: Arc<Indexes>,
    index: Option<Arc<PositionIndex>>,
}

impl Database {
    /// Opens a database.
    pub fn open(path: &Path) -> Result<Self, OpenError> {
        Self::from_file(File::open(path).map_err(OpenError::Read)?)
    }

    /// Reads the same handle for which the caller obtained a file identity.
    pub fn from_file(file: File) -> Result<Self, OpenError> {
        let source = Arc::new(Source::new(file));
        let mut place = Place::newest(&source, VERSION)?;
        loop {
            let opened = Self::at(Arc::clone(&source), place);
            // An append can replace the place while it is read.
            let current = match opened {
                Err(OpenError::Damaged) => Place::newest(&source, VERSION)?,
                _ => place,
            };
            if current == place {
                return opened;
            }
            place = current;
        }
    }

    /// Opens the state at this place.
    fn at(source: Arc<Source>, place: Place) -> Result<Self, OpenError> {
        let state = Arc::new(State::read(&source, place)?);
        // Without a sound index searches read the games.
        let index = match PositionIndex::read(&source, &state.indexes) {
            Err(error) if error.kind() != io::ErrorKind::InvalidData => return Err(error.into()),
            index => index.ok().flatten(),
        };
        let index = index.filter(|index| {
            let covered = index.covered;
            covered.games <= state.games()
                && covered.values <= state.values
                && covered.values_length <= state.lengths()[storage::VALUES]
        });
        Ok(Self {
            source,
            place,
            state,
            indexes: Arc::default(),
            index: index.map(Arc::new),
        })
    }

    /// Reads every block of games and compares its checksum with the stored one.
    pub fn verify(&self) -> Result<(), OpenError> {
        Ok(State::verify(&self.source, &self.state.segments)?)
    }

    /// Reads the whole index and compares its checksums with the stored ones. An index is also
    /// damaged if it leaves so many games that they need one.
    ///
    /// Such a collection still answers everything from its games, but slowly.
    pub fn verify_index(&self) -> Result<(), OpenError> {
        let pieces = self.index.as_ref().map_or(&[][..], |index| &index.pieces);
        // One that could not be opened leaves all games.
        let covered = pieces.last().map_or(0, |piece| piece.covered.games);
        if self.index.is_none() && !self.state.indexes.is_empty()
            || self.game_count() - covered >= writer::UNINDEXED
        {
            return Err(OpenError::Damaged);
        }
        for piece in pieces {
            piece.verify()?;
        }
        Ok(())
    }

    /// The number of games in the collection.
    #[must_use]
    pub fn game_count(&self) -> u64 {
        self.state.games()
    }

    /// When the collection was saved and how many games it had then, from the last time to the
    /// first. The times are milliseconds since 1970.
    pub fn saves(&self) -> impl Iterator<Item = Result<(u64, u64), OpenError>> + '_ {
        let mut next = Some(self.place.offset);
        iter::from_fn(move || {
            let offset = next.take()?;
            let save = Save::read(&self.source, offset);
            // Each state lies behind the one before it, so this ends.
            next = save
                .as_ref()
                .ok()
                .map(|save| save.previous)
                .filter(|previous| (storage::HEADER..offset).contains(previous));
            Some(
                save.map(|save| (save.saved, save.games))
                    .map_err(OpenError::from),
            )
        })
    }

    /// Reads games in stored order. Each call starts again at the first game.
    /// The iterator stops after the first read or decoding error.
    pub fn games(
        &mut self,
    ) -> Result<impl Iterator<Item = Result<Game, OpenError>> + '_, OpenError> {
        self.games_from(0, codec::Location::default())
    }

    /// Reads games in stored order, starting with the one that has this original number.
    /// The iterator stops after the first read or decoding error.
    pub fn games_starting_at(
        &self,
        number: NonZeroU64,
    ) -> Result<impl Iterator<Item = Result<Game, OpenError>> + '_, OpenError> {
        let target = (number.get() - 1).min(self.game_count());
        let (first, location) = self.near(target);
        let mut decoder = codec::Decoder::new(self, first, location)?;
        for _ in first..target {
            decoder.skip_stored_game()?;
        }
        Ok(remaining_games(decoder))
    }

    fn games_from(
        &self,
        number: u64,
        location: codec::Location,
    ) -> Result<impl Iterator<Item = Result<Game, OpenError>> + '_, OpenError> {
        Ok(remaining_games(codec::Decoder::new(
            self, number, location,
        )?))
    }

    /// Reads the games after these.
    fn decoder_after(&self, covered: Covered) -> io::Result<codec::Decoder<'_>> {
        if covered.games == 0 {
            codec::Decoder::new(self, 0, covered.location)
        } else {
            codec::Decoder::for_few_games(self, covered.games, covered.location)
        }
    }

    /// The number of a game shortly before this one, and where it lies. Without a sound index
    /// that is the first game.
    fn near(&self, number: u64) -> (u64, codec::Location) {
        let near = self.index.as_ref().map(|index| index.near(number));
        near.and_then(Result::ok).unwrap_or_default()
    }

    fn reader(&self, part: usize, position: u64) -> io::Result<PartReader<'_>> {
        PartReader::new(&self.source, &self.state.segments, part, position)
    }
}

fn remaining_games(
    mut decoder: codec::Decoder<'_>,
) -> impl Iterator<Item = Result<Game, OpenError>> + '_ {
    let mut finished = false;
    iter::from_fn(move || {
        if finished {
            return None;
        }
        let next = decoder.next_game();
        finished = !matches!(next, Ok(Some(_)));
        next.map_err(OpenError::from).transpose()
    })
}

fn read_bytes<const N: usize>(source: &mut impl Read) -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    source.read_exact(&mut bytes)?;
    Ok(bytes)
}

/// A folder for unfinished files, with the lock that says its program still runs.
struct StagingDirectory(PathBuf, Once, Mutex<Option<File>>);

impl StagingDirectory {
    fn beside(target: &Path) -> io::Result<Self> {
        let name = target.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        let parent = target.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let directory = DirBuilder::new();
        #[cfg(unix)]
        let directory = {
            use std::os::unix::fs::DirBuilderExt as _;
            let mut directory = directory;
            directory.mode(0o700);
            directory
        };
        loop {
            let number = NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed);
            let temporary = format!(".zobrist-{}-{number}", process::id());
            if name.eq_ignore_ascii_case(temporary.as_str()) {
                continue;
            }
            let path = parent.join(temporary);
            match directory.create(&path) {
                Ok(()) => return Ok(Self(path, Once::new(), Mutex::default())),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
    }

    /// Tells other programs that this folder is in use until it is removed. Without support for
    /// locks it stays unmarked, and nobody else removes it.
    fn claim(&self) {
        let unlocked = self.0.join("new-lock");
        // Nobody may see the lock file before it is locked.
        if let Ok(lock) = File::create_new(&unlocked)
            && lock.try_lock().is_ok()
            && fs::rename(unlocked, self.0.join("lock")).is_ok()
        {
            *self.2.lock().unwrap_or_else(PoisonError::into_inner) = Some(lock);
        }
    }

    /// Removes the folders beside the target whose programs were killed before they finished.
    fn sweep(target: &Path) {
        let entries = target.parent().and_then(|parent| fs::read_dir(parent).ok());
        for entry in entries.into_iter().flatten().flatten() {
            let name = entry.file_name();
            let numbers = name
                .to_str()
                .and_then(|name| name.strip_prefix(".zobrist-")?.split_once('-'));
            if let Some((process, number)) = numbers
                && process.parse::<u32>().is_ok()
                && number.parse::<u64>().is_ok()
                // Network folders lock only files that are open for writing.
                && let Ok(lock) = File::options().write(true).open(entry.path().join("lock"))
                && lock.try_lock().is_ok()
            {
                drop(lock);
                fs::remove_dir_all(entry.path()).ok();
            }
        }
    }

    fn remove(&self) {
        self.1.call_once(|| {
            // Windows removes no folder with an open file in it.
            drop(self.2.lock().unwrap_or_else(PoisonError::into_inner).take());
            fs::remove_dir_all(&self.0).ok();
        });
    }
}

impl Drop for StagingDirectory {
    fn drop(&mut self) {
        self.remove();
    }
}

fn open_directory(path: &Path) -> io::Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        // Opening a directory requires FILE_FLAG_BACKUP_SEMANTICS.
        options.write(true).custom_flags(0x0200_0000);
    }
    options.open(path)
}
