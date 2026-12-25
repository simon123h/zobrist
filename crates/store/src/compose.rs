//! Create collections and append games to them.
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead as _, Read as _, Seek as _, Write as _};
use std::num::NonZeroU64;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use zobrist_core::game::Game;
use zobrist_core::pgn::Entry;

use crate::codec::{self, Decoder, Dictionary, Location};
use crate::storage::{Source, VALUES};
use crate::writer::{Exchange, Growth, STAGED, publish_new, stage};
use crate::{Database, DatabaseWriter, PendingWrite, PgnBatch, PgnWriteConflict, StagingDirectory};

impl Database {
    /// Volume and file number of the snapshot, even after its path has been reused.
    pub fn file_identity(&self) -> io::Result<[u64; 2]> {
        file_identity(&self.source.file)
    }
}

#[cfg(windows)]
fn file_identity(file: &File) -> io::Result<[u64; 2]> {
    let info = winapi_util::file::information(file)?;
    Ok([info.volume_serial_number(), info.file_index()])
}

#[cfg(unix)]
fn file_identity(file: &File) -> io::Result<[u64; 2]> {
    use std::os::unix::fs::MetadataExt as _;
    let info = file.metadata()?;
    Ok([info.dev(), info.ino()])
}

/// A game published in a collection. A directory sync warning must never prompt a second write.
#[derive(Debug)]
pub struct StoredGame {
    /// One-based number of the game.
    pub number: u64,
    /// The identity of the file that holds the game, which stays the same after a write in place.
    pub file_identity: [u64; 2],
    /// The game is visible, but it could not be flushed to disk.
    pub sync_error: Option<io::Error>,
}

/// Append one game to an existing collection and report publication and durability.
/// Open databases remain snapshots. Reopen the path to see the new game and indexes.
pub fn append_database_game(path: &Path, game: &Game) -> io::Result<StoredGame> {
    append_database_game_excluding(path, game, None)
}

/// As for [`append_database_game`], but never append to the original collection of a copy.
pub fn append_database_game_excluding(
    path: &Path,
    game: &Game,
    original_file: Option<[u64; 2]>,
) -> io::Result<StoredGame> {
    let path = std::path::absolute(path)?;
    if !fs::symlink_metadata(&path)?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    if let Some(identity) = original_file
        && identity == file_identity(&File::open(&path)?)?
    {
        return Err(io::Error::other(
            "Choose a different database to keep the source unchanged.",
        ));
    }
    let task = PendingWrite::default();
    let mut addition = Addition::to(&path, &task)?;
    let number = addition.earlier.game_count() + 1;
    addition.growth.push(game)?;
    let (file_identity, sync_error) =
        addition.finish(&task, 1, |added| added == game, |_| Ok(()))?;
    Ok(StoredGame {
        number,
        file_identity,
        sync_error,
    })
}

/// Replaces the game with this number, but only while the collection holds `held` there.
/// Otherwise it refuses with [`PgnWriteConflict::GameChanged`]. All other games keep their
/// numbers. Open databases remain snapshots, as after an append.
pub fn replace_database_game(
    path: &Path,
    number: NonZeroU64,
    game: &Game,
    held: &Game,
) -> io::Result<StoredGame> {
    let path = std::path::absolute(path)?;
    if !fs::symlink_metadata(&path)?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let task = PendingWrite::default();
    let addition = Addition::begin(&path, &task, |collection| {
        match Exchange::new(collection, number, game)? {
            Some((exchange, stored)) if stored == *held => Ok(Some(exchange)),
            _ => Err(PgnWriteConflict::GameChanged.into()),
        }
    })?;
    let (file_identity, sync_error) =
        addition.finish(&task, 0, |replaced| replaced == game, |_| Ok(()))?;
    Ok(StoredGame {
        number: number.get(),
        file_identity,
        sync_error,
    })
}

/// Games that are being added to a collection, or one that takes the place of another. They go
/// behind the others in its own file, or into a file that replaces it.
struct Addition {
    path: PathBuf,
    earlier: Database,
    exchange: Option<Exchange>,
    growth: Growth,
    replacement: Option<Replacement>,
    unpublished: Unpublished,
}

/// The unfinished file, and what the file that it replaces must still look like then.
pub(super) struct Replacement {
    parent: File,
    staging: Arc<StagingDirectory>,
    pub source: File,
    original: fs::Metadata,
}

impl Replacement {
    /// Starts to replace this collection. Returns also the empty file for the new one.
    pub(super) fn of(path: &Path, task: &PendingWrite) -> io::Result<(Self, File)> {
        let (parent, source, original) = open_for_append(path)?;
        let (staging, file) = stage(path, task)?;
        let replacement = Self {
            parent,
            staging,
            source,
            original,
        };
        Ok((replacement, file))
    }

    /// Replaces the collection unless its file has changed since. Returns whether flushing the
    /// folder failed.
    pub(super) fn publish(
        self,
        path: &Path,
        mut written: Database,
        task: &PendingWrite,
        remember: impl FnOnce(&mut Database) -> io::Result<()>,
    ) -> io::Result<Option<io::Error>> {
        written.publish()?;
        let prepared = self.staging.0.join(STAGED);
        fs::set_permissions(&prepared, self.original.permissions())?;
        written.source.file.sync_all()?;
        task.begin_publication()?;
        remember(&mut written)?;
        drop(written);
        publish_replacement(path, &prepared, &self.source, &self.original)?;
        Ok(self.parent.sync_all().err())
    }
}

/// Removes what was written behind the collection in its file, unless that was published.
struct Unpublished(Option<(Arc<Source>, u64)>);

impl Drop for Unpublished {
    fn drop(&mut self) {
        if let Some((source, end)) = self.0.take() {
            source.file.set_len(end).ok();
        }
    }
}

impl Addition {
    fn to(path: &Path, task: &PendingWrite) -> io::Result<Self> {
        Self::begin(path, task, |_| Ok(None))
    }

    /// Opens the collection for writing and then asks which of its games to exchange.
    fn begin(
        path: &Path,
        task: &PendingWrite,
        exchange: impl Fn(&Database) -> io::Result<Option<Exchange>>,
    ) -> io::Result<Self> {
        let prepare = |file: File| {
            let earlier = Database::from_file(file).map_err(io::Error::other)?;
            let exchange = exchange(&earlier)?;
            let earlier = match &exchange {
                Some(exchange) => earlier.indexed_before(exchange.game)?,
                None => earlier,
            };
            io::Result::Ok((earlier, exchange))
        };
        if let Some(target) = open_alone(path)? {
            // Another append can have replaced the file before this one could lock it.
            if file_identity(&target)? != file_identity(&File::open(path)?)? {
                return Err(changed_collection());
            }
            let (earlier, mut exchange) = prepare(target)?;
            if !Growth::is_wasteful(&earlier, exchange.as_ref()) {
                let end = earlier.place.end();
                let unpublished = Unpublished(Some((Arc::clone(&earlier.source), end)));
                return Ok(Self {
                    path: path.to_owned(),
                    growth: Growth::extend(&earlier, exchange.as_mut())?,
                    earlier,
                    exchange,
                    replacement: None,
                    unpublished,
                });
            }
        }
        let (replacement, file) = Replacement::of(path, task)?;
        let source = replacement.source.try_clone()?;
        let (earlier, mut exchange) = prepare(source)?;
        Ok(Self {
            path: path.to_owned(),
            growth: Growth::rewrite(&earlier, exchange.as_mut(), file, task)?,
            earlier,
            exchange,
            replacement: Some(replacement),
            unpublished: Unpublished(None),
        })
    }

    /// Publishes the new games once they and the earlier ones have been read back. A game that
    /// takes the place of another one is expected before those that were added. The owner can
    /// remember the complete collection before its file shows them. Returns the identity of the
    /// file and whether flushing it failed.
    fn finish(
        mut self,
        task: &PendingWrite,
        added: u64,
        expected: impl FnMut(&Game) -> bool,
        remember: impl FnOnce(&mut Database) -> io::Result<()>,
    ) -> io::Result<([u64; 2], Option<io::Error>)> {
        let mut written = self.growth.finish(&self.path, task)?;
        let exchange = self.exchange.as_ref();
        verify_growth(&self.earlier, &written, exchange, added, expected)?;
        let identity = written.file_identity()?;
        if let Some(replacement) = self.replacement {
            let sync_error = replacement.publish(&self.path, written, task, remember)?;
            return Ok((identity, sync_error));
        }
        written.source.file.sync_data()?;
        task.begin_publication()?;
        remember(&mut written)?;
        self.unpublished.0 = None;
        written.publish()?;
        Ok((identity, written.source.file.sync_data().err()))
    }
}

/// Opens the collection for writing, unless its file cannot be changed in place. No other append
/// can change or replace it while the file is open.
fn open_alone(path: &Path) -> io::Result<Option<File>> {
    let mut options = File::options();
    options.read(true).write(true);
    #[cfg(windows)]
    let (file, links) = {
        use std::os::windows::fs::OpenOptionsExt as _;
        const READ_AND_DELETE: u32 = 1 | 4;
        const SHARING_VIOLATION: i32 = 32;
        // A lock would stop the readers. Denying write access stops only other appends.
        let file = match options.share_mode(READ_AND_DELETE).open(path) {
            Err(error) if error.raw_os_error() == Some(SHARING_VIOLATION) => return Ok(None),
            opened => opened?,
        };
        let links = winapi_util::file::information(&file)?.number_of_links();
        (file, links)
    };
    #[cfg(unix)]
    let (file, links) = {
        use std::os::unix::fs::MetadataExt as _;
        let file = options.open(path)?;
        file.try_lock()?;
        let links = file.metadata()?.nlink();
        (file, links)
    };
    if file.metadata()?.permissions().readonly() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // The games under a second name of the file must stay as they are.
    Ok((links == 1).then_some(file))
}

/// The directory, the open file and the metadata that a replacement is checked against.
fn open_for_append(path: &Path) -> io::Result<(File, File, fs::Metadata)> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let parent = crate::open_directory(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    options.write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        // The desktop's cached readers allow replacement but deny in-place writes.
        const READ_AND_DELETE: u32 = 1 | 4;
        options.share_mode(READ_AND_DELETE);
    }
    let source = options.open(path)?;
    let original = source.metadata()?;
    if original.permissions().readonly() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok((parent, source, original))
}

/// Checks that a written collection holds the games of the `earlier` one unchanged and in place,
/// except for an exchanged one, followed by `added` games. `expected` accepts the new games in
/// order.
fn verify_growth(
    earlier: &Database,
    written: &Database,
    exchange: Option<&Exchange>,
    added: u64,
    mut expected: impl FnMut(&Game) -> bool,
) -> io::Result<()> {
    let unexpected = |problem: &str| io::Error::new(io::ErrorKind::InvalidData, problem);
    // What stays at its place in the same file was not written.
    let kept = if written.file_identity()? == earlier.file_identity()? {
        let segments = earlier.state.segments.iter().zip(&written.state.segments);
        segments
            .take_while(|(earlier, written)| earlier.segment == written.segment)
            .count()
    } else {
        0
    };
    let lengths = earlier.state.lengths();
    let first = earlier.state.segments.get(kept);
    let first = first.map_or(lengths, |segment| segment.before);
    // Where the earlier games end in the parts of the written collection.
    let mut ends = lengths;
    for (part, start) in first.into_iter().enumerate() {
        let (gone, new) = exchange.map_or((lengths[part]..lengths[part], 0), |exchange| {
            let new = exchange.bytes[part].len() as u64;
            (exchange.earlier[part].clone(), new)
        });
        let after = gone.start + new;
        // Without a change here, the game can lie before the first segment that was written.
        let start = start.min(gone.start);
        let same = same_bytes(earlier, written, part, start..gone.start, start)?
            && same_bytes(earlier, written, part, gone.end..lengths[part], after)?;
        if !same {
            return Err(unexpected(
                "The existing games did not read back unchanged.",
            ));
        }
        ends[part] = after + (lengths[part] - gone.end);
    }
    let count = earlier.game_count();
    let dictionary = Dictionary::of_added(written, earlier.state.values, lengths[VALUES])?;
    let decoder =
        |number, location| Decoder::with_dictionary(written, &dictionary, number, location);
    if let Some(exchange) = exchange {
        let starts = std::array::from_fn(|part| exchange.earlier[part].start);
        let end = std::array::from_fn(|part| starts[part] + exchange.bytes[part].len() as u64);
        let mut decoder = decoder(exchange.game, Location::after(starts))?;
        let game = decoder.next_game()?;
        if !game.is_some_and(|game| expected(&game)) || decoder.location() != Location::after(end) {
            return Err(unexpected("The new game did not read back unchanged."));
        }
    }
    // The names and values of an exchanged game lie behind the others and belong to no other game.
    let mut decoder = decoder(count, Location::after(ends))?;
    let mut read = 0;
    while let Some(game) = decoder.next_game()? {
        read += 1;
        if !expected(&game) {
            return Err(unexpected("The new game did not read back unchanged."));
        }
    }
    if read != added || dictionary.values() as u64 != written.state.values {
        return Err(unexpected("The new game did not read back unchanged."));
    }
    Ok(())
}

/// Whether these bytes of a part lie in the written collection from this position on.
fn same_bytes(
    earlier: &Database,
    written: &Database,
    part: usize,
    range: Range<u64>,
    position: u64,
) -> io::Result<bool> {
    let mut stored = earlier
        .reader(part, range.start)?
        .take(range.end - range.start);
    let mut copied = written.reader(part, position)?;
    loop {
        let bytes = stored.fill_buf()?;
        if bytes.is_empty() {
            return Ok(true);
        }
        let copy = copied.fill_buf()?;
        let count = bytes.len().min(copy.len());
        if count == 0 || bytes[..count] != copy[..count] {
            return Ok(false);
        }
        stored.consume(count);
        copied.consume(count);
    }
}

/// Names a game by the value of one tag. The first of these tags that a game has decides, and its
/// function reads the key from the value.
#[derive(Clone, Copy, Debug)]
pub struct GameKey(pub &'static [(&'static str, ReadKey)]);

type ReadKey = fn(&str) -> Option<Cow<'_, str>>;

impl GameKey {
    /// The key of this game, if it has one.
    #[must_use]
    pub fn of(self, game: &Game) -> Option<String> {
        let (value, read) = self
            .0
            .iter()
            .find_map(|(name, read)| Some((game.tag(name)?, read)))?;
        read(value).map(Cow::into_owned)
    }
}

impl Database {
    /// Those of these keys that a game of the collection has.
    fn known_keys(
        &self,
        key: GameKey,
        wanted: &HashSet<&str>,
        task: &PendingWrite,
    ) -> io::Result<HashSet<String>> {
        // A value can stand in several tags, and each tag reads it in its own way.
        let mut named = HashMap::new();
        codec::visit_values(self, |index, value| {
            if index.is_multiple_of(TAGS_BETWEEN_CHECKS) {
                task.check()?;
            }
            for (place, (_, read)) in key.0.iter().enumerate() {
                if let Some(name) = read(value).filter(|name| wanted.contains(name.as_ref())) {
                    named.insert((place, index), name.into_owned());
                }
            }
            Ok(())
        })?;
        let mut known = HashSet::new();
        if named.is_empty() {
            return Ok(known);
        }
        let mut read = 0_u64;
        codec::visit_tags(self, |tags| {
            read += 1;
            if read.is_multiple_of(TAGS_BETWEEN_CHECKS) {
                task.check()?;
            }
            let tag = key.0.iter().enumerate().find_map(|(place, (name, _))| {
                let &(_, value) = tags.iter().find(|(tag, _)| tag == name)?;
                Some((place, value))
            });
            known.extend(tag.and_then(|tag| named.get(&tag)).cloned());
            Ok(())
        })?;
        Ok(known)
    }
}

/// How many values or games are read before the player's wish to cancel is noticed.
const TAGS_BETWEEN_CHECKS: u64 = 1024;

/// What a batch added to a native collection.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct AddedGames {
    /// Games appended after the games the collection already had.
    pub added: u64,
    /// Games whose key the collection or an earlier game of the batch already had.
    pub skipped: u64,
    /// Games that could not be read completely.
    pub left_out: u64,
}

impl PgnBatch {
    /// Adds the new games of the batch to a native collection in one staged write.
    /// A game of the batch is skipped when the collection or an earlier game of the batch has its
    /// key, and left out when it cannot be read completely.
    /// The target must have the expected file identity, or be absent for a new collection.
    /// The owner records the complete collection before its file shows the new games. Without
    /// a new game nothing is published and the file stays unchanged.
    pub fn add_new_to_database(
        mut self,
        target: &Path,
        expected: Option<[u64; 2]>,
        key: GameKey,
        remember: impl FnOnce(&mut Database) -> io::Result<()>,
    ) -> io::Result<AddedGames> {
        let games = self.games.ok_or_else(crate::pgn_file::failed_write)?;
        let mut report = AddedGames::default();
        if games == 0 {
            return Ok(report);
        }
        let task = Arc::clone(&self.write);
        task.check()?;
        let path = std::path::absolute(target)?;
        let mut names = Vec::new();
        let mut read = 0;
        self.read_games(|game| {
            task.check()?;
            read += 1;
            names.push(match game {
                Some(game) => Some(key.of(&game).ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        "A downloaded game does not say which game it is.",
                    )
                })?),
                None => None,
            });
            Ok(())
        })?;
        if read != games {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "The downloaded games could not be read back one by one.",
            ));
        }
        let mut seen;
        let mut target = if let Some(identity) = expected {
            let addition = Addition::to(&path, &task)?;
            if addition.earlier.file_identity()? != identity {
                return Err(changed_collection());
            }
            let wanted = names.iter().flatten().map(String::as_str).collect();
            seen = addition.earlier.known_keys(key, &wanted, &task)?;
            Target::Existing(Box::new(addition))
        } else {
            seen = HashSet::new();
            Target::New(Box::new(DatabaseWriter::create_for_task(&path, &task)?))
        };

        let mut added = Vec::new();
        let mut names = names.into_iter();
        self.read_games(|game| {
            task.check()?;
            let (Some(game), Some(name)) = (game, names.next().flatten()) else {
                report.left_out += 1;
                return Ok(());
            };
            if seen.insert(name.clone()) {
                match &mut target {
                    Target::Existing(addition) => addition.growth.push(&game)?,
                    Target::New(writer) => writer.push(&game)?,
                }
                added.push(name);
            } else {
                report.skipped += 1;
            }
            Ok(())
        })?;
        report.added = added.len() as u64;
        if added.is_empty() {
            return Ok(report);
        }
        match target {
            Target::Existing(addition) => {
                let mut names = added.iter();
                let expected = |game: &Game| key.of(game).as_ref() == names.next();
                let (_, sync_error) = addition.finish(&task, report.added, expected, remember)?;
                sync_error.map_or(Ok(report), Err)
            }
            Target::New(mut writer) => {
                let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
                let parent = crate::open_directory(parent)?;
                let prepared = writer.complete(&task)?;
                task.begin_publication()?;
                remember(&mut Database::open(&prepared).map_err(io::Error::other)?)?;
                publish_new(&prepared, &path)?;
                drop(writer);
                parent.sync_all()?;
                Ok(report)
            }
        }
    }
}

impl PgnBatch {
    /// Passes on the games in order, or nothing for one that cannot be read completely.
    fn read_games(
        &mut self,
        mut visit: impl FnMut(Option<Box<Game>>) -> io::Result<()>,
    ) -> io::Result<()> {
        self.file.rewind()?;
        crate::read_pgn_entries(
            &self.file,
            |error| error,
            |entry| match entry {
                Entry::Game { game, problem, .. } => visit(problem.is_none().then_some(game)),
                Entry::StrayText { .. } => Ok(()),
            },
        )
    }
}

/// Where the games of a batch go.
enum Target {
    Existing(Box<Addition>),
    New(Box<DatabaseWriter>),
}

fn publish_replacement(
    path: &Path,
    prepared: &Path,
    source: &File,
    original: &fs::Metadata,
) -> io::Result<()> {
    // Check the path under the lock in case another append already published a longer collection.
    #[cfg(not(windows))]
    source.try_lock()?;
    #[cfg(windows)]
    let _alone = replace_alone(path)?;
    #[cfg(windows)]
    {
        // A replacement may have the same size and timestamps, but its header names another state.
        const HEADER: usize = crate::storage::HEADER as usize;
        let header = |mut file: &File| {
            file.rewind()?;
            crate::read_bytes::<HEADER>(&mut file)
        };
        if header(source)? != header(&File::open(path)?)? {
            return Err(changed_collection());
        }
    }
    let current = fs::symlink_metadata(path)?;
    if !current.is_file()
        || current.len() != original.len()
        || current.modified()? != original.modified()?
        || current.created().ok() != original.created().ok()
        || current.permissions() != original.permissions()
    {
        return Err(changed_collection());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        if current.dev() != original.dev()
            || current.ino() != original.ino()
            || current.ctime() != original.ctime()
            || current.ctime_nsec() != original.ctime_nsec()
        {
            return Err(changed_collection());
        }
    }
    fs::rename(prepared, path)
}

/// Stops other replacements of this collection while the file is open. A Windows lock on the
/// collection itself would refuse its readers.
#[cfg(windows)]
fn replace_alone(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt as _;
    const DELETE_ON_CLOSE: u32 = 0x0400_0000;
    const SHARING_VIOLATION: i32 = 32;
    let mut name = std::ffi::OsString::from(".");
    name.push(path.file_name().ok_or(io::ErrorKind::InvalidInput)?);
    name.push(".zobrist-lock");
    File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .custom_flags(DELETE_ON_CLOSE)
        .open(path.with_file_name(name))
        .map_err(|error| match error.raw_os_error() {
            Some(SHARING_VIOLATION) => io::ErrorKind::WouldBlock.into(),
            _ => error,
        })
}

fn changed_collection() -> io::Error {
    io::Error::other("The database changed while the game was being saved. Please retry.")
}

/// With no sources create an empty database. A single input is a verified, byte-identical
/// copy. Two or more are streamed in order, preserving annotations and duplicate games.
/// The owner must call [`PendingWrite::finish`] once registration is complete.
pub fn compose_collection(
    sources: &[PathBuf],
    destination: &Path,
    task: &PendingWrite,
) -> io::Result<u64> {
    if sources.iter().collect::<BTreeSet<_>>().len() != sources.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Select each source only once.",
        ));
    }
    task.check()?;
    if let [source] = sources {
        return copy_verified(source, destination, task);
    }
    let mut output = DatabaseWriter::create_for_task(destination, task)?;
    let mut count = 0;
    for path in sources {
        task.check()?;
        let problem =
            |error| io::Error::other(format!("Could not read {}: {error}", path.display()));
        let mut input = Database::open(path).map_err(problem)?;
        for game in input.games().map_err(problem)? {
            task.check()?;
            output.push(&game.map_err(problem)?)?;
            count += 1;
        }
    }
    output.finish_for_task(task, || ())?;
    Ok(count)
}

fn copy_verified(source: &Path, destination: &Path, task: &PendingWrite) -> io::Result<u64> {
    let target = std::path::absolute(destination)?;
    if target.try_exists()? {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    let mut input = File::open(source)?;
    let (staging, mut file) = task.stage(&target, |directory| {
        let file = File::create_new(directory.0.join("copy"))?;
        Ok((directory, file))
    })?;
    let mut buffer = vec![0; 128 * 1024];
    loop {
        task.check()?;
        let read = input.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])?;
    }
    file.sync_all()?;
    drop(file);
    let path = staging.0.join("copy");
    let copy = Database::open(&path).map_err(io::Error::other)?;
    copy.verify().map_err(io::Error::other)?;
    let games = copy.game_count();
    drop(copy);
    let parent = crate::open_directory(target.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    task.begin_publication()?;
    publish_new(&path, &target)?;
    drop(staging);
    parent.sync_all()?;
    Ok(games)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::StagingDirectory;
    use shakmaty::{Chess, Outcome};
    use std::sync::atomic::Ordering;
    use std::{env, process};
    use zobrist_core::game::GameBuilder;

    #[test]
    fn a_delayed_append_cannot_overwrite_a_completed_append() -> io::Result<()> {
        let root = StagingDirectory::beside(&env::temp_dir().join("append.zobrist"))?;
        let path = root.0.join("games.zobrist");
        DatabaseWriter::create(&path)?.finish()?;
        let source = File::open(&path)?;
        let original = source.metadata()?;
        let pending = GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown);
        let prepared = root.0.join("prepared.zobrist");
        let mut writer = DatabaseWriter::create(&prepared)?;
        writer.push(&pending)?;
        writer.finish()?;
        let written = Database::open(&prepared).unwrap();
        verify_growth(&Database::open(&path).unwrap(), &written, None, 1, |game| {
            game == &pending
        })?;

        let other = GameBuilder::new(Vec::new(), Chess::new()).finish("1-0".parse().unwrap());
        assert_eq!(append_database_game(&path, &other)?.number, 1);
        let saved = fs::read(&path)?;
        assert!(publish_replacement(&path, &prepared, &source, &original).is_err());
        // The refused replacement holds its lock until then, and on Windows a lock stops readers.
        drop(source);
        assert_eq!(fs::read(&path)?, saved);
        Ok(())
    }

    #[test]
    fn a_wrong_number_of_tag_values_refuses_an_append() -> io::Result<()> {
        let root = StagingDirectory::beside(&env::temp_dir().join("values.zobrist"))?;
        let path = root.0.join("games.zobrist");
        let game = |name: &str| {
            let tag = zobrist_core::game::Tag {
                name: "White".to_owned(),
                value: name.to_owned(),
            };
            GameBuilder::new(vec![tag], Chess::new()).finish(Outcome::Unknown)
        };
        let mut writer = DatabaseWriter::create(&path)?;
        writer.push(&game("Alpha"))?;
        writer.finish()?;
        let sound = fs::read(&path)?;
        for values in [0, 2] {
            fs::write(&path, &sound)?;
            let file = File::options().read(true).write(true).open(&path)?;
            let mut database = Database::from_file(file).unwrap();
            Arc::make_mut(&mut database.state).values = values;
            let state = database.state.bytes();
            database.place.checksum = crc32fast::hash(&state);
            database.source.write(&state, database.place.offset)?;
            database.publish()?;
            drop(database);

            let changed = fs::read(&path)?;
            assert!(append_database_game(&path, &game("Beta")).is_err());
            assert_eq!(fs::read(&path)?, changed);
        }
        Ok(())
    }

    #[test]
    fn final_check_rejects_a_replacement_with_matching_size_and_times() -> io::Result<()> {
        let root = StagingDirectory::beside(&env::temp_dir().join("append.zobrist"))?;
        let path = root.0.join("games.zobrist");
        let replacement = root.0.join("other.zobrist");
        let create = |target: &Path, result| -> io::Result<()> {
            let mut writer = DatabaseWriter::create(target)?;
            let game = GameBuilder::new(Vec::new(), Chess::new());
            writer.push(&game.finish(result))?;
            writer.finish()
        };
        create(&path, Outcome::Unknown)?;
        let prepared = root.0.join("prepared.zobrist");
        fs::copy(&path, &prepared)?;
        let source = File::open(&path)?;
        let original = source.metadata()?;
        create(&replacement, "1-0".parse().unwrap())?;
        let times = fs::FileTimes::new().set_modified(original.modified()?);
        #[cfg(windows)]
        let times = {
            use std::os::windows::fs::FileTimesExt as _;
            times.set_created(original.created()?)
        };
        File::options()
            .write(true)
            .open(&replacement)?
            .set_times(times)?;
        let external = fs::read(&replacement)?;
        fs::rename(&replacement, &path)?;
        assert_eq!(fs::metadata(&path)?.len(), original.len());
        assert_eq!(fs::metadata(&path)?.modified()?, original.modified()?);
        assert!(publish_replacement(&path, &prepared, &source, &original).is_err());
        assert_eq!(fs::read(&path)?, external);
        Ok(())
    }

    const WHOLE: ReadKey = |value| Some(value.into());
    const ROUND: ReadKey = |value| Some(format!("round {value}").into());

    #[test]
    fn a_batch_reads_the_stored_games_only_as_far_as_their_keys_need() -> io::Result<()> {
        let root = StagingDirectory::beside(&env::temp_dir().join("reads.zobrist"))?;
        let path = root.0.join("games.zobrist");
        let key = GameKey(&[("GameId", WHOLE), ("Site", WHOLE)]);
        let known = |wanted: &str| -> io::Result<(HashSet<String>, u64)> {
            let database = Database::open(&path).map_err(io::Error::other)?;
            let opened = database.source.bytes_read.load(Ordering::Relaxed);
            let found =
                database.known_keys(key, &HashSet::from([wanted]), &PendingWrite::default())?;
            let read = database.source.bytes_read.load(Ordering::Relaxed) - opened;
            Ok((found, read))
        };
        let mut batch = PgnBatch::new()?;
        let moves = "1. Nf3 Nf6 2. Ng1 Ng8 ".repeat(100);
        for game in 0..400 {
            batch.push(&format!(
                "[Event \"Elsewhere\"]\n[Site \"site {game}\"]\n[GameId \"id {game}\"]\n\
                 [Result \"1-0\"]\n\n{moves} 1-0\n"
            ))?;
        }
        batch.push("[Site \"only site\"]\n[Result \"1-0\"]\n\n1. e4 1-0\n")?;
        batch.add_new_to_database(&path, None, key, |_| Ok(()))?;
        let all = Database::open(&path).map_err(io::Error::other)?;
        let [games, moves, _, names, values] = all.state.lengths();
        // Each part can start and end inside a block of 16 KiB.
        let blocks = |parts: u64| 2 * parts * 16 * 1024;
        assert!(moves > 10 * (games + names + values));

        let (found, read) = known("id 1000")?;
        assert_eq!(found, HashSet::new());
        assert!(read <= values + blocks(1), "{read} bytes");
        for (wanted, is_known) in [
            ("id 7", true),
            ("only site", true),
            // The first tag of a game decides, so its other tags do not name it.
            ("site 7", false),
            ("Elsewhere", false),
        ] {
            let (found, read) = known(wanted)?;
            assert_eq!(found.contains(wanted), is_known, "{wanted}");
            assert!(read <= games + names + values + blocks(3), "{read} bytes");
        }
        Ok(())
    }

    #[test]
    fn a_batch_adds_only_the_games_whose_key_the_collection_does_not_hold() -> io::Result<()> {
        let root = StagingDirectory::beside(&env::temp_dir().join("batch.zobrist"))?;
        let path = root.0.join("Lichess Rook.zobrist");
        let identity = || file_identity(&File::open(&path)?).map(Some);
        let key = GameKey(&[("GameId", WHOLE)]);
        let record =
            |id: &str, moves: &str| format!("[GameId \"{id}\"]\n[Result \"1-0\"]\n\n{moves} 1-0\n");
        let add = |games: &[(&str, &str)], create: bool| {
            let mut batch = PgnBatch::new()?;
            for (id, moves) in games {
                batch.push(&record(id, moves))?;
            }
            batch.add_new_to_database(&path, if create { None } else { identity()? }, key, |_| {
                Ok(())
            })
        };
        let keys = || -> io::Result<Vec<String>> {
            let mut database = Database::open(&path).map_err(io::Error::other)?;
            database
                .games()
                .map_err(io::Error::other)?
                .map(|game| Ok(key.of(&game.map_err(io::Error::other)?).unwrap_or_default()))
                .collect()
        };

        assert_eq!(
            PgnBatch::new()?.add_new_to_database(&path, None, key, |_| Ok(()))?,
            AddedGames::default()
        );
        assert!(!path.try_exists()?);
        // The same moves under two keys are two games. A key is case-sensitive.
        let first = [
            ("AbCd1234", "1. e4 {Keep} (1. d4) e5"),
            ("abcd1234", "1. e4 e5"),
            ("AbCd1234", "1. e4 {Keep} (1. d4) e5"),
            ("Zz99yy88", "1. e4 e5"),
        ];
        assert_eq!(
            add(&first, true)?,
            AddedGames {
                added: 3,
                skipped: 1,
                left_out: 0
            }
        );
        assert_eq!(keys()?, ["AbCd1234", "abcd1234", "Zz99yy88"]);
        assert_eq!(
            add(&[("Qq11ww22", "1. c4")], true).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );

        let saved = fs::read(&path)?;
        assert_eq!(
            add(&first, false)?,
            AddedGames {
                added: 0,
                skipped: 4,
                left_out: 0
            }
        );
        let write = Arc::new(PendingWrite::default());
        let mut abandoned = PgnBatch::for_task(&write)?;
        abandoned.push(&record("Qq11ww22", "1. c4"))?;
        write.abandon();
        assert_eq!(
            abandoned
                .add_new_to_database(&path, identity()?, key, |_| Ok(()))
                .unwrap_err()
                .kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(fs::read(&path)?, saved);

        let mut overlap = PgnBatch::new()?;
        overlap.push(&record("Zz99yy88", "1. e4 e5"))?;
        overlap.push(
            "[GameId \"Va11rr22\"]\n[Variant \"Antichess\"]\n[Result \"1-0\"]\n\n1. Ke3 1-0\n",
        )?;
        overlap.push(&record("Nn55mm66", "1. Nf3"))?;
        assert_eq!(
            overlap.add_new_to_database(&path, identity()?, key, |_| Ok(()))?,
            AddedGames {
                added: 1,
                skipped: 1,
                left_out: 1
            }
        );
        assert_eq!(keys()?, ["AbCd1234", "abcd1234", "Zz99yy88", "Nn55mm66"]);
        let mut database = Database::open(&path).map_err(io::Error::other)?;
        let kept = database
            .games()
            .map_err(io::Error::other)?
            .next()
            .transpose()
            .map_err(io::Error::other)?
            .unwrap();
        assert_eq!(kept.counts().comments, 1);
        assert_eq!(kept.counts().variations, 1);
        Ok(())
    }

    #[test]
    fn a_batch_gives_the_same_games_as_writing_all_at_once() -> io::Result<()> {
        const GAMES: [&str; 5] = [
            "[White \"Ada\"]\n[Black \"Bo\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0\n",
            "[White \"Bo\"]\n[Black \"Ada\"]\n[Result \"0-1\"]\n\n{Start} 1. d4 $1 (1. c4 c5) d5 0-1\n",
            "[White \"Cy\"]\n[Round \"Ada\"]\n[Result \"0-1\"]\n\n0-1\n",
            "[FEN \"4k3/8/8/8/8/8/8/4K2R w K - 0 1\"]\n[White \"New\"]\n[Result \"1-0\"]\n\n1. O-O 1-0\n",
            "[Round \"New\"]\n[Black \"Cy\"]\n[Result \"1/2-1/2\"]\n\n1. e4 {Last} 1/2-1/2\n",
        ];
        let root = StagingDirectory::beside(&env::temp_dir().join("batch.zobrist"))?;
        let add = |path: &Path, games: &[&str], identity| {
            let mut batch = PgnBatch::new()?;
            for game in games {
                batch.push(game)?;
            }
            // The last game shares a value with another one, in a tag that names it otherwise.
            let key = GameKey(&[("White", WHOLE), ("Round", ROUND)]);
            batch.add_new_to_database(path, identity, key, |_| Ok(()))
        };
        let games = |path: &Path| -> io::Result<Vec<Game>> {
            let mut database = Database::open(path).map_err(io::Error::other)?;
            let games = database.games().map_err(io::Error::other)?;
            games.collect::<Result<_, _>>().map_err(io::Error::other)
        };
        let whole = root.0.join("whole.zobrist");
        assert_eq!(add(&whole, &GAMES, None)?.added, 5);
        let whole = games(&whole)?;
        for first in 1..5 {
            let path = root.0.join(format!("{first}.zobrist"));
            add(&path, &GAMES[..first], None)?;
            let identity = file_identity(&File::open(&path)?)?;
            let added = add(&path, &GAMES, Some(identity))?;
            assert_eq!(
                (added.added, added.skipped),
                (5 - first as u64, first as u64)
            );
            assert_eq!(games(&path)?, whole);
        }
        Ok(())
    }

    #[test]
    fn batches_extend_an_indexed_collection_and_show_it_to_the_owner_first() -> io::Result<()> {
        let root = StagingDirectory::beside(&env::temp_dir().join("rounds.zobrist"))?;
        let path = root.0.join("Rounds.zobrist");
        let key = GameKey(&[("GameId", WHOLE)]);
        for round in 1..=3 {
            let mut batch = PgnBatch::new()?;
            for game in 0..200 {
                batch.push(&format!(
                    "[Event \"Round {round}\"]\n[GameId \"{round}-{game}\"]\n[Tag{round} \"{game}\"]\n\
                     [Result \"1-0\"]\n\n1. e4 e5 1-0\n"
                ))?;
            }
            let identity = match File::open(&path) {
                Ok(file) => Some(file_identity(&file)?),
                Err(_) => None,
            };
            let mut shown = 0;
            batch.add_new_to_database(&path, identity, key, |prepared| {
                shown = prepared.game_count();
                Ok(())
            })?;
            assert_eq!(shown, round * 200);
        }
        let mut database = Database::open(&path).map_err(io::Error::other)?;
        let last = database.game(600.try_into().unwrap());
        let last = last.map_err(io::Error::other)?.unwrap();
        assert_eq!(last.tag("Event"), Some("Round 3"));
        assert_eq!(last.tag("Tag3"), Some("199"));
        Ok(())
    }

    #[test]
    fn a_batch_does_not_publish_when_the_game_or_collection_cannot_be_identified() -> io::Result<()>
    {
        let root = StagingDirectory::beside(&env::temp_dir().join("batch.zobrist"))?;
        let path = root.0.join("Lichess Rook.zobrist");
        let key = GameKey(&[("GameId", WHOLE)]);
        let batch = || -> io::Result<PgnBatch> {
            let mut games = PgnBatch::new()?;
            games.push("[GameId \"Qq11ww22\"]\n[Result \"1-0\"]\n\n1. c4 1-0\n")?;
            Ok(games)
        };
        let refuse =
            |_: &mut Database| Err(io::Error::other("Could not save the database identity."));
        assert_eq!(
            batch()?
                .add_new_to_database(&path, None, key, refuse)
                .unwrap_err()
                .to_string(),
            "Could not save the database identity."
        );
        assert!(!path.try_exists()?);
        compose_collection(&[], &path, &PendingWrite::default())?;
        let saved = fs::read(&path)?;
        let identity = file_identity(&File::open(&path)?)?;
        let mut unnamed = PgnBatch::new()?;
        unnamed.push("[Result \"1-0\"]\n\n1. c4 1-0\n")?;
        assert_eq!(
            unnamed
                .add_new_to_database(&path, Some(identity), key, |_| Ok(()))
                .unwrap_err()
                .to_string(),
            "A downloaded game does not say which game it is."
        );
        let other = [identity[0], identity[1] ^ 1];
        assert_eq!(
            batch()?
                .add_new_to_database(&path, Some(other), key, |_| Ok(()))
                .unwrap_err()
                .to_string(),
            "The database changed while the game was being saved. Please retry."
        );
        assert_eq!(
            batch()?
                .add_new_to_database(&path, Some(identity), key, refuse)
                .unwrap_err()
                .to_string(),
            "Could not save the database identity."
        );
        assert_eq!(fs::read(&path)?, saved);
        Ok(())
    }

    #[test]
    fn creates_copies_and_merges_without_replacing_inputs() -> io::Result<()> {
        let root = env::temp_dir().join(format!("zobrist-compose-{}", process::id()));
        fs::create_dir(&root)?;
        let empty = root.join("empty.zobrist");
        let pgn = root.join("source.pgn");
        let first = root.join("first.zobrist");
        let second = root.join("copy.zobrist");
        let merged = root.join("merge.zobrist");
        let attempt = root.join("partial.zobrist");
        let write = |sources: &[PathBuf], dest: &Path| {
            let task = PendingWrite::default();
            let result = compose_collection(sources, dest, &task);
            task.finish();
            result
        };
        assert_eq!(write(&[], &empty)?, 0);
        assert_eq!(
            Database::open(&empty)
                .map_err(io::Error::other)?
                .game_count(),
            0
        );
        fs::write(&pgn, "[Event \"A\"]\n\n1. e4 {Keep} (1. d4) *\n")?;
        crate::import_pgn(&pgn, &first, |_| Ok(()))
            .map_err(|error| io::Error::other(format!("{error:?}")))?;
        let original = fs::read(&first)?;
        assert_eq!(write(std::slice::from_ref(&first), &second)?, 1);
        assert_eq!(fs::read(&second)?, original);
        assert_eq!(write(&[first.clone(), empty, second.clone()], &merged)?, 2);
        let mut db = Database::open(&merged).map_err(io::Error::other)?;
        let games = db
            .games()
            .map_err(io::Error::other)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(io::Error::other)?;
        assert_eq!(games.len(), 2);
        for game in games {
            assert_eq!(game.counts().variations, 1);
            assert_eq!(game.counts().comments, 1);
        }
        drop(db);
        assert!(write(&[first.clone(), first.clone()], &attempt).is_err());
        assert!(write(&[first.clone(), pgn.clone()], &attempt).is_err());
        assert!(write(&[pgn], &attempt).is_err());
        assert!(write(&[second], &first).is_err());
        let abandoned = PendingWrite::default();
        abandoned.abandon();
        assert!(compose_collection(&[], &attempt, &abandoned).is_err());
        assert!(!attempt.try_exists()?);
        assert_eq!(fs::read(&first)?, original);
        fs::remove_dir_all(root)
    }
}
