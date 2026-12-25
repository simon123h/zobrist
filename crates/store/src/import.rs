use std::cell::RefCell;
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use ruzstd::decoding::errors::{FrameDecoderError, ReadFrameHeaderError};
use ruzstd::decoding::{BlockDecodingStrategy, FrameDecoder};
use sha2::{Digest, Sha256};
use shakmaty::Outcome;
use zip::ZipArchive;
use zobrist_core::game::{Game, Move};
use zobrist_core::pgn::{self, Entry, Problem, Reason};

use crate::{DatabaseWriter, PendingWrite};

/// A compressed file may always hold this many bytes of PGN, however small it is.
const SMALL_PGN: u64 = 64 << 20;
/// A larger PGN may have this many times the size of its compressed file. Real collections have
/// 3 to 14 times that size.
const LARGEST_EXPANSION: u64 = 32;

/// Totals for PGN entries read in source order.
#[derive(Default)]
pub struct PgnReport {
    /// Games kept, including games recovered up to a bad move.
    pub games: u64,
    /// Moves in the main lines of the games kept.
    pub main_line_moves: usize,
    /// Variations across all games.
    pub variations: usize,
    /// Comments across all games.
    pub comments: usize,
    /// Damaged games, games left out and runs of stray text.
    pub problems: usize,
}

/// An I/O error reading the PGN, or creating the database and its report.
#[derive(Debug)]
pub enum ImportError {
    /// Reading the source PGN failed.
    Read(io::Error),
    /// Creating the database or recording a diagnostic failed.
    Create(io::Error),
}

/// Builds a fresh collection from ordered, curated plain PGNs. Every source must
/// contain finished games with unique, nonempty `GameURL`, `Source`, `SourceURL`,
/// `License` and `LicenseURL` tags per game. The curator supplies stable game URLs
/// and verifies the source, license and event before import.
///
/// Returns (games, duplicates). Only identical PGN exports with the same `GameURL`
/// may repeat. A changed record, even a correction, requires resolving the
/// disagreement in the inputs. Memory holds one URL and digest per distinct game.
pub fn build_reference(sources: &[PathBuf], destination: &Path) -> io::Result<(usize, usize)> {
    let mut writer = DatabaseWriter::create(destination)?;
    let mut seen = HashMap::new();
    let mut duplicates = 0;
    let mut encoded = Vec::new();
    for source in sources {
        let mut number = 0;
        let mut collect = |entry| {
            number += 1;
            if let Some(reason) = problem_line(&entry) {
                return Err(io::Error::other(reason));
            }
            let Entry::Game { game, .. } = entry else {
                return Err(io::Error::other("expected a game"));
            };
            let required = |name: &str| {
                let mut tags = game.tags().iter().filter(|tag| tag.name == name);
                match (tags.next(), tags.next()) {
                    (Some(tag), None) if !matches!(tag.value.trim(), "" | "?") => {
                        Ok(tag.value.as_str())
                    }
                    _ => Err(io::Error::other(format!(
                        "expected one nonempty {name} tag"
                    ))),
                }
            };
            let url = required("GameURL")?.trim();
            for name in ["Source", "SourceURL", "License", "LicenseURL"] {
                required(name)?;
            }
            if game.result() == Outcome::Unknown || required("Result")? != game.result().to_string()
            {
                return Err(io::Error::other(
                    "expected a finished game with matching Result",
                ));
            }
            if game.steps().next().is_none() {
                return Err(io::Error::other("game has no moves"));
            }
            if game.steps().any(|step| step.node().played() == Move::Null) {
                return Err(io::Error::other("null move in main line"));
            }
            encoded.clear();
            pgn::write_game(&game, &mut encoded)?;
            let digest = Sha256::digest(&encoded);
            if let Some(previous) = seen.get(url) {
                if previous != &digest {
                    return Err(io::Error::other(format!("conflict for GameURL {url}")));
                }
                duplicates += 1;
            } else {
                seen.insert(url.to_owned(), digest);
                writer.push(&game)?;
            }
            Ok(())
        };
        let mut result = Ok(());
        let read = File::open(source).and_then(|file| {
            pgn::read_complete_games(file, |entry| {
                if result.is_ok() {
                    result = collect(entry);
                }
            })
        });
        let location = if result.is_err() { number } else { number + 1 };
        result.and(read).map_err(|error| {
            io::Error::other(format!("{} at game {location}: {error}", source.display()))
        })?;
        if number == 0 {
            return Err(io::Error::other(format!("{} is empty", source.display())));
        }
    }
    if seen.is_empty() {
        return Err(io::Error::other("expected at least one source"));
    }
    writer.finish()?;
    Ok((seen.len(), duplicates))
}

/// Reads the PGN once and publishes a new database after all games and diagnostics are written.
/// A ZIP must contain a single PGN. A `.pgn.zst` file may contain several Zstandard frames.
/// A PGN that is far larger than its compressed file is refused, unless it is given unpacked.
/// An existing destination is refused. `diagnostics` receives each problem as `Some` in source
/// order, then `None` to finish writing the report before the destination is published.
pub fn import_pgn(
    source: &Path,
    destination: &Path,
    diagnostics: impl FnMut(Option<String>) -> io::Result<()>,
) -> Result<PgnReport, ImportError> {
    import_pgn_for_task(
        source,
        None,
        destination,
        &PendingWrite::default(),
        diagnostics,
        || (),
    )
    .map(|(report, ())| report)
}

/// Imports a PGN with an owner's permission to publish the new database. After the file
/// is staged, `before_publication` can acquire what its caller needs to register it.
/// For a multi-PGN ZIP, pass the full member name and checksum returned by [`zip_pgns`].
pub fn import_pgn_for_task<T>(
    source: &Path,
    member: Option<(&str, u32)>,
    destination: &Path,
    task: &PendingWrite,
    diagnostics: impl FnMut(Option<String>) -> io::Result<()>,
    before_publication: impl FnOnce() -> T,
) -> Result<(PgnReport, T), ImportError> {
    let file = File::open(source).map_err(ImportError::Read)?;
    let compressed = file.metadata().map_err(ImportError::Read)?.len();
    let mut import = StagedPgn::new(destination, task, diagnostics)?;
    let collect = |entry| import.push(&entry);
    let extension = source.extension().unwrap_or_default();
    if extension.eq_ignore_ascii_case("zip") {
        let mut archive = ZipArchive::new(BufReader::new(file))
            .map_err(|error| ImportError::Read(zip_error(error)))?;
        let members = zip_members(&mut archive).map_err(ImportError::Read)?;
        let index = match member {
            Some(choice) => {
                members
                    .iter()
                    .find(|(_, name, crc)| (name.as_str(), *crc) == choice)
                    .ok_or_else(|| {
                        ImportError::Read(zip_error("The selected PGN changed. Choose it again."))
                    })?
                    .0
            }
            None if members.len() == 1 => members[0].0,
            None => {
                return Err(ImportError::Read(zip_error(
                    "Multiple PGNs found. Choose one to import.",
                )));
            }
        };
        let game_file = archive
            .by_index_with_options(
                index,
                zip::read::ZipReadOptions::new().enforce_header_consistency(true),
            )
            .map_err(|error| ImportError::Read(zip_error(error)))?;
        read_pgn_entries(
            Unpacked::new(game_file, compressed),
            |error| ImportError::Read(zip_error(error)),
            collect,
        )?;
    } else if member.is_some() {
        return Err(ImportError::Read(zip_error("Choose a ZIP archive.")));
    } else if extension.eq_ignore_ascii_case("zst") {
        if !source
            .file_stem()
            .and_then(|stem| Path::new(stem).extension())
            .is_some_and(|inner| inner.eq_ignore_ascii_case("pgn"))
        {
            return Err(ImportError::Read(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Choose a .pgn.zst file.",
            )));
        }
        let stream = Zstandard {
            source: BufReader::new(file),
            frame: FrameDecoder::new(),
            written: 0,
        };
        read_pgn_entries(
            Unpacked::new(stream, compressed),
            |error| {
                ImportError::Read(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Could not decode the Zstandard PGN. {error}"),
                ))
            },
            collect,
        )?;
    } else {
        read_pgn_entries(file, ImportError::Read, collect)?;
    }
    import.finish(before_publication)
}

/// Imports PGN text under the same rules as [`import_pgn_for_task`] imports a file.
pub fn import_pgn_text_for_task<T>(
    text: &str,
    destination: &Path,
    task: &PendingWrite,
    before_publication: impl FnOnce() -> T,
) -> Result<(PgnReport, T), ImportError> {
    let mut import = StagedPgn::new(destination, task, |_| Ok(()))?;
    read_pgn_entries(text.as_bytes(), ImportError::Read, |entry| {
        import.push(&entry)
    })?;
    import.finish(before_publication)
}

/// Imports an in-memory PGN export. Leaves out a complete game whose start position is not legal
/// or whose variant is not supported, and tells `diagnostics` like [`import_pgn`]. Refuses the
/// whole export if a game is damaged or cut off, or if no game remains.
pub fn import_pgn_export_for_task<T>(
    bytes: &[u8],
    destination: &Path,
    task: &PendingWrite,
    diagnostics: impl FnMut(Option<String>) -> io::Result<()>,
    before_publication: impl FnOnce() -> T,
) -> Result<(PgnReport, T), ImportError> {
    let refused = |reason| ImportError::Read(io::Error::new(io::ErrorKind::InvalidData, reason));
    let damaged = |number: u64| {
        refused(format!(
            "Game {number} is missing, incomplete or unsupported. Check it and try again."
        ))
    };
    let mut import = StagedPgn::new(destination, task, diagnostics)?;
    let mut number = 0;
    let mut result = Ok(());
    let read = pgn::read_complete_games(bytes, |entry| {
        if result.is_err() {
            return;
        }
        number += 1;
        result = match &entry {
            Entry::Game {
                game,
                problem,
                range: Some(_),
                ..
            } if !game.tags().is_empty() => match (unsupported(game, problem.as_ref()), problem) {
                (Some(reason), _) => import.leave_out(left_out_line(number, game, &reason)),
                (None, None) => import.push(&entry),
                (None, Some(_)) => Err(damaged(number)),
            },
            Entry::Game { .. } | Entry::StrayText { .. } => Err(damaged(number)),
        };
    });
    result?;
    if read.is_err() || number == 0 {
        return Err(damaged(number + 1));
    }
    if import.report.games == 0
        && let Some(line) = task.pgn_progress().2
    {
        return Err(refused(format!("{line} No game remains.")));
    }
    import.finish(before_publication)
}

/// Why zobrist cannot hold a game of an export, although the game itself is not damaged.
fn unsupported(game: &Game, problem: Option<&Problem>) -> Option<String> {
    match game.tag("Variant") {
        None | Some("Standard" | "From Position" | "Chess960") => problem
            .is_some_and(|problem| problem.reason == Reason::InvalidFen)
            .then(|| "its start position is not legal".to_owned()),
        Some(variant) => Some(format!("the variant {variant} is not supported")),
    }
}

/// Names a game of an export by its chapter on Lichess, or else by its event.
fn left_out_line(number: u64, game: &Game, reason: &str) -> String {
    let name = game
        .tag("ChapterName")
        .or_else(|| game.tag("Event"))
        .map_or_else(String::new, |name| format!(" “{name}”"));
    format!("Game {number}{name} was left out: {reason}.")
}

struct StagedPgn<'a, F> {
    writer: DatabaseWriter,
    report: PgnReport,
    task: &'a PendingWrite,
    diagnostics: F,
}

impl<'a, F: FnMut(Option<String>) -> io::Result<()>> StagedPgn<'a, F> {
    fn new(
        destination: &Path,
        task: &'a PendingWrite,
        diagnostics: F,
    ) -> Result<Self, ImportError> {
        Ok(Self {
            writer: DatabaseWriter::create_for_task(destination, task)
                .map_err(ImportError::Create)?,
            report: PgnReport::default(),
            task,
            diagnostics,
        })
    }

    fn push(&mut self, entry: &Entry) -> Result<(), ImportError> {
        self.task.check().map_err(ImportError::Create)?;
        let diagnostic = self.report.count(entry);
        if diagnostic.is_some() || self.report.games == 1 || self.report.games.is_multiple_of(256) {
            self.task
                .record_pgn_progress(&self.report, diagnostic.as_deref());
        }
        if diagnostic.is_some() {
            (self.diagnostics)(diagnostic).map_err(ImportError::Create)?;
        }
        if let Entry::Game { game, .. } = entry {
            self.writer.push(game).map_err(ImportError::Create)?;
        }
        Ok(())
    }

    fn leave_out(&mut self, line: String) -> Result<(), ImportError> {
        self.task.check().map_err(ImportError::Create)?;
        self.report.problems += 1;
        self.task.record_pgn_progress(&self.report, Some(&line));
        (self.diagnostics)(Some(line)).map_err(ImportError::Create)
    }

    fn finish<T>(
        mut self,
        before_publication: impl FnOnce() -> T,
    ) -> Result<(PgnReport, T), ImportError> {
        self.task.record_pgn_progress(&self.report, None);
        (self.diagnostics)(None).map_err(ImportError::Create)?;
        let prepared = self
            .writer
            .finish_for_task(self.task, before_publication)
            .map_err(ImportError::Create)?;
        Ok((self.report, prepared))
    }
}

/// Full names and checksums of the PGNs available for import, in archive order.
pub fn zip_pgns(source: &Path) -> io::Result<Vec<(String, u32)>> {
    let mut archive = ZipArchive::new(BufReader::new(File::open(source)?)).map_err(zip_error)?;
    Ok(zip_members(&mut archive)?
        .into_iter()
        .map(|(_, name, crc)| (name, crc))
        .collect())
}

fn zip_members(archive: &mut ZipArchive<BufReader<File>>) -> io::Result<Vec<(usize, String, u32)>> {
    if archive.has_duplicate_names() {
        return Err(zip_error(
            "Duplicate entries. Choose a ZIP with unique file names.",
        ));
    }
    // Bound the choices and their display names before sending them to the view.
    let indices = archive
        .file_names_raw()
        .enumerate()
        .filter_map(|(index, name)| {
            name.last_chunk::<4>()
                .is_some_and(|suffix| suffix.eq_ignore_ascii_case(b".pgn"))
                .then_some(index)
        })
        .take(257)
        .collect::<Vec<_>>();
    if indices.is_empty() {
        return Err(zip_error("No PGN file found in this ZIP."));
    }
    if indices.len() > 256 {
        return Err(zip_error("Choose an archive containing at most 256 PGNs."));
    }
    let mut members = Vec::new();
    for index in indices {
        let file = archive.by_index_raw(index).map_err(zip_error)?;
        if !file.is_file() {
            return Err(zip_error("The PGN must be a regular file."));
        }
        let name = file.name().map_err(zip_error)?.into_owned();
        if name.len() > 1024 || name.chars().any(char::is_control) {
            return Err(zip_error(
                "A PGN file name is too long or contains control characters.",
            ));
        }
        if members.iter().any(|(_, existing, _)| existing == &name) {
            return Err(zip_error("Duplicate PGN file names."));
        }
        members.push((index, name, file.crc32()));
    }
    Ok(members)
}

fn zip_error(error: impl std::fmt::Display) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        format!("Could not read the ZIP archive. {error}"),
    )
}

/// The PGN of a compressed file. Reading fails once it is far larger than its file.
struct Unpacked<R> {
    pgn: R,
    allowed: u64,
}

impl<R> Unpacked<R> {
    fn new(pgn: R, compressed: u64) -> Self {
        Self {
            pgn,
            allowed: compressed.saturating_mul(LARGEST_EXPANSION).max(SMALL_PGN),
        }
    }
}

impl<R: Read> Read for Unpacked<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.pgn.read(buffer)?;
        self.allowed = self.allowed.checked_sub(count as u64).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "The PGN is far larger than its file. Unpack it yourself and import the PGN.",
            )
        })?;
        Ok(count)
    }
}

// A frame boundary can fall in the middle of a game. Only the end of the last frame
// is EOF for the PGN reader.
struct Zstandard {
    source: BufReader<File>,
    frame: FrameDecoder,
    written: u64,
}

impl Read for Zstandard {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        loop {
            let count = self.frame.read(buffer)?;
            if count > 0 || buffer.is_empty() {
                self.written += count as u64;
                return Ok(count);
            }
            if !self.frame.is_finished() {
                self.frame
                    .decode_blocks(&mut self.source, BlockDecodingStrategy::UptoBlocks(1))
                    .map_err(io::Error::other)?;
                continue;
            }
            if self.frame.content_size() != 0 && self.frame.content_size() != self.written {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Incorrect frame size.",
                ));
            }
            if let Some(checksum) = self.frame.get_checksum_from_data()
                && self.frame.get_calculated_checksum() != Some(checksum)
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Frame checksum mismatch.",
                ));
            }
            if self.frame.bytes_read_from_source() != 0 && self.source.fill_buf()?.is_empty() {
                return Ok(0);
            }
            match self.frame.reset(&mut self.source) {
                Ok(()) => self.written = 0,
                Err(FrameDecoderError::ReadFrameHeaderError(ReadFrameHeaderError::SkipFrame {
                    length,
                    ..
                })) => {
                    let length = u64::from(length);
                    if io::copy(&mut self.source.by_ref().take(length), &mut io::sink())? != length
                    {
                        return Err(io::ErrorKind::UnexpectedEof.into());
                    }
                }
                Err(error) => return Err(io::Error::other(error)),
            }
        }
    }
}

/// Stops reading the PGN when its consumer fails, including when the input is a pipe.
/// `read_error` distinguishes an unreadable source from a failure in the consumer.
pub fn read_pgn_entries<E>(
    file: impl Read,
    read_error: impl FnOnce(io::Error) -> E,
    mut each: impl FnMut(Entry) -> Result<(), E>,
) -> Result<(), E> {
    let failure = RefCell::new(None);
    let input = PgnInput {
        file,
        failure: &failure,
    };
    let read = pgn::read_games(input, |entry| {
        if failure.borrow().is_none()
            && let Err(error) = each(entry)
        {
            failure.replace(Some(error));
        }
    });
    match failure.into_inner() {
        Some(error) => Err(error),
        None => read.map_err(read_error),
    }
}

struct PgnInput<'a, R, E> {
    file: R,
    failure: &'a RefCell<Option<E>>,
}

impl<R: Read, E> Read for PgnInput<'_, R, E> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.failure.borrow().is_some() {
            Ok(0)
        } else {
            self.file.read(buffer)
        }
    }
}

impl PgnReport {
    /// Adds one entry to the totals and returns its diagnostic when present.
    pub fn count(&mut self, entry: &Entry) -> Option<String> {
        if let Entry::Game { game, .. } = entry {
            self.games += 1;
            let counts = game.counts();
            self.main_line_moves += counts.main_line_moves;
            self.variations += counts.variations;
            self.comments += counts.comments;
        }
        let line = problem_line(entry)?;
        self.problems += 1;
        Some(line)
    }
}

/// The diagnostic for a damaged game or stray text, including its place in the PGN.
#[must_use]
pub fn problem_line(entry: &Entry) -> Option<String> {
    match entry {
        Entry::Game { game, problem, .. } => problem.as_ref().map(|problem| {
            let kept = match game.counts().main_line_moves {
                1 => "1 move kept".to_owned(),
                moves => format!("{moves} moves kept"),
            };
            format!(
                "game {} ({} - {}): {}, {kept}",
                problem.game_number,
                game.tag("White").unwrap_or("?"),
                game.tag("Black").unwrap_or("?"),
                problem.reason,
            )
        }),
        Entry::StrayText { after_game, .. } => Some(format!(
            "after game {after_game}: text that is not part of a game"
        )),
    }
}
