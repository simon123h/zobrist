//! Writes a collection of an earlier format version again in the current format.
//!
//! # File format, version 2
//!
//! Zobrist wrote these files from version 0.4.0 on. Only their indexes differ from the current
//! format. They have no ratings, codes, texts and orders, and their footer does not name these.
//!
//! # File format, version 1
//!
//! Zobrist wrote these files up to version 0.3.0. All integers are little-endian and all
//! checksums IEEE CRC-32. A file starts with the eight bytes `ZOBRIST\0`, a `u32` version and the
//! `u64` number of bytes after the version. Seven parts follow without padding. The last 172
//! bytes are a table and its checksum. For each part the table holds the number of the part
//! (`u32`, from 1), its file offset, its length (both `u64`) and its checksum (`u32`).
//!
//! A string is a `u64` byte count followed by that many UTF-8 bytes. All indexes count from zero.
//!
//! | Part | Fields in file order |
//! | --- | --- |
//! | 1 Games | One 18-byte record per game. Bytes 0–7 give its first move index, 8–15 its main-line move count, 16 its result as in the current format, and 17 its flags (bit 0 start position, bit 1 annotations). |
//! | 2 Moves | As in the current format. |
//! | 3 Start positions | For each game with flag bit 0 set, one byte for the castling mode (0 standard, 1 Chess960), then a FEN string. |
//! | 4 Tag names | Strings. |
//! | 5 Tag values | Strings. |
//! | 6 Tags | For each game, a `u64` tag count followed by that many (`u64` name index, `u64` value index) pairs in tag order. |
//! | 7 Annotations | As in the current format, with strings as above. |

use std::fs::File;
use std::io::{self, BufRead, Read};
use std::path::Path;
use std::sync::Arc;

use crc32fast::Hasher;

use crate::codec::{self, ANNOTATED, CHESS_960, Encoder, RESULT, START, damaged, write_number};
use crate::compose::Replacement;
use crate::storage::{ANNOTATIONS, GAMES, MOVES, NAMES, Place, Source, State, VALUES};
use crate::writer::Growth;
use crate::{Database, MAGIC, OpenError, PendingWrite, VERSION, read_bytes};

const FIRST_PART: u64 = 20;
const TABLE: usize = 7 * 24;
const GAME_WIDTH: u64 = 18;

/// Writes a collection of an earlier format version again in the current format.
///
/// The new file takes the place of the old one only after all its games have been read back. It
/// changes nothing if the file already has the current version.
pub fn upgrade_database(path: &Path, task: &PendingWrite) -> io::Result<()> {
    let path = std::path::absolute(path)?;
    let (replacement, file) = Replacement::of(&path, task)?;
    let source = Source::new(replacement.source.try_clone()?);
    let (growth, count) = match version(&source).map_err(io::Error::other)? {
        VERSION => return Ok(()),
        2 => {
            let earlier = without_index(source).map_err(io::Error::other)?;
            let growth = Growth::rewrite(&earlier, None, file, task)?;
            (growth, earlier.game_count())
        }
        _ => copy_parts(parts(&source).map_err(io::Error::other)?, file)?,
    };
    let written = growth.finish(&path, task)?;
    written.replay(task)?;
    if written.game_count() != count {
        return Err(damaged());
    }
    let synced = replacement.publish(&path, written, task, |_| Ok(()))?;
    synced.map_or(Ok(()), Err)
}

/// Opens a collection of version 2 as if it had no index.
fn without_index(source: Source) -> Result<Database, OpenError> {
    let place = Place::newest(&source, 2)?;
    let mut state = State::read(&source, place)?;
    state.indexes.clear();
    Ok(Database {
        source: Arc::new(source),
        place,
        state: Arc::new(state),
        indexes: Arc::default(),
        index: None,
    })
}

/// Copies the games of version 1. Returns also their number.
fn copy_parts(parts: [Part<'_>; 7], file: File) -> io::Result<(Growth, u64)> {
    let [
        mut games,
        mut moves,
        mut starts,
        mut names,
        mut values,
        mut tags,
        mut annotations,
    ] = parts;
    let mut growth = Growth::create(file)?;

    let count = games.left / GAME_WIDTH;
    let mut move_index = 0_u64;
    for _ in 0..count {
        copy_game(
            &mut games,
            &mut starts,
            &mut tags,
            &mut growth.parts[GAMES],
            &mut move_index,
        )?;
        growth.games += 1;
        growth.write_full_segment()?;
    }
    for part in [&games, &starts, &tags] {
        part.check_end()?;
    }
    loop {
        let bytes = moves.fill_buf()?;
        if bytes.is_empty() {
            break;
        }
        let count = bytes.len();
        growth.parts[MOVES].extend_from_slice(bytes);
        moves.consume(count);
        growth.write_full_segment()?;
    }
    moves.check_end()?;
    while !annotations.fill_buf()?.is_empty() {
        copy_instruction(&mut annotations, &mut growth.parts[ANNOTATIONS])?;
        growth.write_full_segment()?;
    }
    annotations.check_end()?;
    while !names.fill_buf()?.is_empty() {
        copy_string(&mut names, &mut growth.parts[NAMES])?;
    }
    names.check_end()?;
    let mut value_count = 0;
    while !values.fill_buf()?.is_empty() {
        copy_string(&mut values, &mut growth.parts[VALUES])?;
        value_count += 1;
        growth.write_full_segment()?;
    }
    values.check_end()?;
    growth.encoder = Encoder::new(Vec::new(), value_count);
    Ok((growth, count))
}

/// The format version of a collection that can be upgraded or has the current version.
fn version(source: &Source) -> Result<u32, OpenError> {
    let mut header = [0; 12];
    match source.read(&mut header, 0) {
        Ok(()) if header.starts_with(MAGIC) => {}
        Err(error) if error.kind() != io::ErrorKind::UnexpectedEof => {
            return Err(OpenError::Read(error));
        }
        _ => return Err(OpenError::NotDatabase),
    }
    let mut header = &header[MAGIC.len()..];
    match u32::from_le_bytes(read_bytes(&mut header)?) {
        found @ 1..=VERSION => Ok(found),
        found => Err(OpenError::Version {
            found,
            expected: VERSION,
        }),
    }
}

/// Finds the seven parts of a collection of version 1.
fn parts(source: &Source) -> Result<[Part<'_>; 7], OpenError> {
    let end = source.file.metadata()?.len();
    let table_offset = end
        .checked_sub(TABLE as u64 + 4)
        .filter(|offset| *offset >= FIRST_PART)
        .ok_or(OpenError::Damaged)?;
    let mut length = [0; 8];
    source.read(&mut length, 12)?;
    if u64::from_le_bytes(length) != end - 12 {
        return Err(OpenError::Damaged);
    }
    let mut table = [0; TABLE + 4];
    source.read(&mut table, table_offset)?;
    let (table, checksum) = table.split_at(TABLE);
    if crc32fast::hash(table).to_le_bytes() != *checksum {
        return Err(OpenError::Damaged);
    }
    let mut table = table;
    let mut next = FIRST_PART;
    let mut found = Vec::with_capacity(7);
    for kind in 1..=7 {
        let stored_kind = u32::from_le_bytes(read_bytes(&mut table)?);
        let offset = u64::from_le_bytes(read_bytes(&mut table)?);
        let length = u64::from_le_bytes(read_bytes(&mut table)?);
        let checksum = u32::from_le_bytes(read_bytes(&mut table)?);
        if stored_kind != kind || offset != next || length > table_offset - next {
            return Err(OpenError::Damaged);
        }
        next += length;
        found.push(Part {
            source,
            offset,
            left: length,
            buffer: Vec::new(),
            next: 0,
            read: Hasher::new(),
            checksum,
        });
    }
    let found = <[_; 7]>::try_from(found).map_err(|_| OpenError::Damaged)?;
    if next != table_offset || !found[0].left.is_multiple_of(GAME_WIDTH) {
        return Err(OpenError::Damaged);
    }
    Ok(found)
}

/// Reads one part from its start to its end, and compares its checksum there.
struct Part<'source> {
    source: &'source Source,
    /// Where the next bytes for the buffer lie, and how many follow them.
    offset: u64,
    left: u64,
    buffer: Vec<u8>,
    next: usize,
    read: Hasher,
    checksum: u32,
}

impl Part<'_> {
    /// Refuses a part whose bytes changed or that holds more than the games need.
    fn check_end(&self) -> io::Result<()> {
        if self.left > 0
            || self.next < self.buffer.len()
            || self.read.clone().finalize() != self.checksum
        {
            return Err(damaged());
        }
        Ok(())
    }
}

impl BufRead for Part<'_> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        const BUFFER: usize = 128 * 1024;
        if self.next == self.buffer.len() && self.left > 0 {
            let count = usize::try_from(self.left).map_or(BUFFER, |left| left.min(BUFFER));
            self.buffer.resize(count, 0);
            self.source.read(&mut self.buffer, self.offset)?;
            self.read.update(&self.buffer);
            self.next = 0;
            self.offset += count as u64;
            self.left -= count as u64;
        }
        Ok(&self.buffer[self.next..])
    }

    fn consume(&mut self, count: usize) {
        self.next += count;
    }
}

impl Read for Part<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let available = self.fill_buf()?;
        let count = available.len().min(buffer.len());
        buffer[..count].copy_from_slice(&available[..count]);
        self.consume(count);
        Ok(count)
    }
}

fn copy_game(
    games: &mut Part<'_>,
    starts: &mut Part<'_>,
    tags: &mut Part<'_>,
    output: &mut Vec<u8>,
    move_index: &mut u64,
) -> io::Result<()> {
    if u64::from_le_bytes(read_bytes(games)?) != *move_index {
        return Err(damaged());
    }
    let moves = u64::from_le_bytes(read_bytes(games)?);
    *move_index = move_index.checked_add(moves).ok_or_else(damaged)?;
    let [result, flags] = read_bytes(games)?;
    let chess_960 = match (flags & 1 != 0).then(|| read_bytes(starts)).transpose()? {
        None | Some([0]) => 0,
        Some([1]) => CHESS_960,
        Some(_) => return Err(damaged()),
    };
    if result > RESULT || flags > 3 {
        return Err(damaged());
    }
    output.push(
        result
            | if flags & 1 != 0 { START } else { 0 }
            | chess_960
            | if flags & 2 != 0 { ANNOTATED } else { 0 },
    );
    write_number(output, moves);
    if flags & 1 != 0 {
        copy_string(starts, output)?;
    }
    let count = u64::from_le_bytes(read_bytes(tags)?);
    write_number(output, count);
    for _ in 0..count.checked_mul(2).ok_or_else(damaged)? {
        write_number(output, u64::from_le_bytes(read_bytes(tags)?));
    }
    Ok(())
}

/// Copies one annotation instruction. Reading the game checks what it means.
fn copy_instruction(input: &mut Part<'_>, output: &mut Vec<u8>) -> io::Result<()> {
    let [instruction] = read_bytes(input)?;
    output.push(instruction);
    match instruction {
        codec::VARIATION_MOVE => copy_bytes(input, output, 2),
        codec::COMMENT => copy_string(input, output),
        codec::SYMBOL => copy_bytes(input, output, 1),
        _ => Ok(()),
    }
}

fn copy_string(input: &mut Part<'_>, output: &mut Vec<u8>) -> io::Result<()> {
    let length = u64::from_le_bytes(read_bytes(input)?);
    write_number(output, length);
    copy_bytes(input, output, length)
}

fn copy_bytes(input: &mut Part<'_>, output: &mut Vec<u8>, count: u64) -> io::Result<()> {
    if input.take(count).read_to_end(output)? as u64 != count {
        return Err(damaged());
    }
    Ok(())
}
