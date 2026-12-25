//! The bytes of a collection file: its header, its states and the checked blocks of its segments.

use std::fs::File;
use std::io::{self, BufRead, Read};
use std::sync::Arc;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};

use crate::codec::damaged;
use crate::{MAGIC, OpenError, VERSION, index_file, read_bytes};

pub(super) const PARTS: usize = 5;
pub(super) const GAMES: usize = 0;
pub(super) const MOVES: usize = 1;
pub(super) const ANNOTATIONS: usize = 2;
pub(super) const NAMES: usize = 3;
pub(super) const VALUES: usize = 4;

/// Magic, version and the place of the newest state.
pub(super) const HEADER: u64 = 28;
/// Where the header names the newest state.
pub(super) const NEWEST: u64 = 12;
/// The bytes of a segment that share a checksum.
pub(super) const BLOCK: usize = 16 * 1024;
const SEGMENT_ENTRY: u64 = 60;
const INDEX_ENTRY: u64 = 16;
const STATE_START: usize = 44;

/// An open file. Its size is that of the time when it was opened or last written.
#[derive(Debug)]
pub(super) struct Source {
    pub file: File,
    #[cfg(test)]
    pub bytes_read: AtomicU64,
}

impl Source {
    pub(super) fn new(file: File) -> Self {
        Self {
            file,
            #[cfg(test)]
            bytes_read: AtomicU64::default(),
        }
    }

    pub(super) fn read(&self, buffer: &mut [u8], offset: u64) -> io::Result<()> {
        #[cfg(test)]
        self.bytes_read
            .fetch_add(buffer.len() as u64, Ordering::Relaxed);
        #[cfg(unix)]
        return std::os::unix::fs::FileExt::read_exact_at(&self.file, buffer, offset);
        #[cfg(windows)]
        {
            let (mut buffer, mut offset) = (buffer, offset);
            while !buffer.is_empty() {
                match std::os::windows::fs::FileExt::seek_read(&self.file, buffer, offset) {
                    Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                    Ok(count) => {
                        buffer = &mut buffer[count..];
                        offset += count as u64;
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(error) => return Err(error),
                }
            }
            Ok(())
        }
    }

    pub(super) fn write(&self, bytes: &[u8], offset: u64) -> io::Result<()> {
        #[cfg(unix)]
        return std::os::unix::fs::FileExt::write_all_at(&self.file, bytes, offset);
        #[cfg(windows)]
        {
            let (mut bytes, mut offset) = (bytes, offset);
            while !bytes.is_empty() {
                match std::os::windows::fs::FileExt::seek_write(&self.file, bytes, offset) {
                    Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                    Ok(count) => {
                        bytes = &bytes[count..];
                        offset += count as u64;
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(error) => return Err(error),
                }
            }
            Ok(())
        }
    }
}

/// Where a state lies in the file, as the header names it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Place {
    pub offset: u64,
    pub length: u32,
    pub checksum: u32,
}

impl Place {
    /// Reads the header of a collection with this format version.
    pub(super) fn newest(source: &Source, version: u32) -> Result<Self, OpenError> {
        let mut magic = [0; MAGIC.len()];
        match source.read(&mut magic, 0) {
            Ok(()) if &magic == MAGIC => {}
            Ok(()) => return Err(OpenError::NotDatabase),
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                return Err(OpenError::NotDatabase);
            }
            Err(error) => return Err(OpenError::Read(error)),
        }
        let mut found = [0; 4];
        source.read(&mut found, MAGIC.len() as u64)?;
        let found = u32::from_le_bytes(found);
        if found != version {
            return Err(OpenError::Version {
                found,
                expected: VERSION,
            });
        }
        let mut place = [0; 16];
        source.read(&mut place, NEWEST)?;
        let mut place = place.as_slice();
        Ok(Self {
            offset: u64::from_le_bytes(read_bytes(&mut place)?),
            length: u32::from_le_bytes(read_bytes(&mut place)?),
            checksum: u32::from_le_bytes(read_bytes(&mut place)?),
        })
    }

    pub(super) fn bytes(self) -> [u8; 16] {
        let mut bytes = [0; 16];
        bytes[..8].copy_from_slice(&self.offset.to_le_bytes());
        bytes[8..12].copy_from_slice(&self.length.to_le_bytes());
        bytes[12..].copy_from_slice(&self.checksum.to_le_bytes());
        bytes
    }

    pub(super) fn end(self) -> u64 {
        self.offset + u64::from(self.length)
    }
}

/// Five parts that lie back to back in the file, followed by the checksums of their blocks.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Segment {
    pub offset: u64,
    pub games: u64,
    pub lengths: [u64; PARTS],
    /// The checksum of the block checksums.
    pub checksum: u32,
}

impl Segment {
    pub(super) fn length(&self) -> u64 {
        self.lengths.iter().sum()
    }

    /// The bytes in the file, with the block checksums.
    pub(super) fn stored(&self) -> u64 {
        self.length() + self.length().div_ceil(BLOCK as u64) * 4
    }

    /// Where a part starts in this segment.
    fn start(&self, part: usize) -> u64 {
        self.lengths[..part].iter().sum()
    }
}

/// A segment with what is needed to read it.
#[derive(Clone, Debug)]
pub(super) struct StoredSegment {
    pub segment: Segment,
    /// The bytes of each part, and the games, in the segments before this one.
    pub before: [u64; PARTS],
    pub games_before: u64,
    pub checksums: Arc<[u32]>,
}

impl StoredSegment {
    /// Reads and checks the block that holds this byte of the segment.
    fn block(&self, source: &Source, byte: u64, buffer: &mut Vec<u8>) -> io::Result<usize> {
        let block = byte / BLOCK as u64;
        let start = block * BLOCK as u64;
        let length = (self.segment.length() - start).min(BLOCK as u64);
        let number = usize::try_from(block).map_err(|_| damaged())?;
        buffer.resize(usize::try_from(length).map_err(|_| damaged())?, 0);
        source.read(buffer, self.segment.offset + start)?;
        if crc32fast::hash(buffer) != self.checksums[number] {
            return Err(damaged());
        }
        usize::try_from(byte - start).map_err(|_| damaged())
    }
}

/// What a collection held when it was saved.
#[derive(Clone, Debug, Default)]
pub(super) struct State {
    pub previous: u64,
    /// Milliseconds since 1970.
    pub saved: u64,
    pub segments: Vec<StoredSegment>,
    /// The number of tag values.
    pub values: u64,
    /// The file offsets and lengths of the position indexes.
    pub indexes: Vec<(u64, u64)>,
}

/// The part of a state that stays when its games lie elsewhere.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Save {
    pub previous: u64,
    pub saved: u64,
    pub games: u64,
}

impl Save {
    pub(super) const BYTES: usize = 28;

    pub(super) fn bytes(self) -> [u8; Self::BYTES] {
        let mut bytes = [0; Self::BYTES];
        bytes[..8].copy_from_slice(&self.previous.to_le_bytes());
        bytes[8..16].copy_from_slice(&self.saved.to_le_bytes());
        bytes[16..24].copy_from_slice(&self.games.to_le_bytes());
        let checksum = crc32fast::hash(&bytes[..24]);
        bytes[24..].copy_from_slice(&checksum.to_le_bytes());
        bytes
    }

    pub(super) fn read(source: &Source, offset: u64) -> io::Result<Self> {
        let mut bytes = [0; Self::BYTES];
        source.read(&mut bytes, offset)?;
        Self::from_bytes(&mut bytes.as_slice())
    }

    fn from_bytes(input: &mut &[u8]) -> io::Result<Self> {
        let checksum = input.get(..24).map(crc32fast::hash);
        let mut number = || read_bytes(input).map(u64::from_le_bytes);
        let save = Self {
            previous: number()?,
            saved: number()?,
            games: number()?,
        };
        if checksum != Some(u32::from_le_bytes(read_bytes(input)?)) {
            return Err(damaged());
        }
        Ok(save)
    }
}

impl State {
    pub(super) fn games(&self) -> u64 {
        self.segments
            .last()
            .map_or(0, |last| last.games_before + last.segment.games)
    }

    /// The bytes of each part in all segments.
    pub(super) fn lengths(&self) -> [u64; PARTS] {
        self.segments.last().map_or([0; PARTS], |last| {
            std::array::from_fn(|part| last.before[part] + last.segment.lengths[part])
        })
    }

    /// The bytes that the segments and indexes take in the file.
    pub(super) fn held(&self) -> u64 {
        let segments = self.segments.iter().map(|stored| stored.segment.stored());
        let indexes = self.indexes.iter().map(|(_, length)| length);
        segments.sum::<u64>() + indexes.sum::<u64>()
    }

    pub(super) fn add(&mut self, segment: Segment, checksums: Arc<[u32]>) {
        self.segments.push(StoredSegment {
            segment,
            before: self.lengths(),
            games_before: self.games(),
            checksums,
        });
    }

    pub(super) fn read(source: &Source, place: Place) -> Result<Self, OpenError> {
        let size = source.file.metadata()?.len();
        let length = usize::try_from(place.length).map_err(|_| OpenError::Damaged)?;
        if place.offset < HEADER
            || place
                .offset
                .checked_add(u64::from(place.length))
                .is_none_or(|end| end > size)
        {
            return Err(OpenError::Damaged);
        }
        let mut bytes = vec![0; length];
        source.read(&mut bytes, place.offset)?;
        if crc32fast::hash(&bytes) != place.checksum || length < STATE_START {
            return Err(OpenError::Damaged);
        }
        let mut input = bytes.as_slice();
        let save = Save::from_bytes(&mut input)?;
        let values = u64::from_le_bytes(read_bytes(&mut input)?);
        let segments = u32::from_le_bytes(read_bytes(&mut input)?);
        let indexes = u32::from_le_bytes(read_bytes(&mut input)?);
        if input.len() as u64
            != u64::from(segments) * SEGMENT_ENTRY + u64::from(indexes) * INDEX_ENTRY
        {
            return Err(OpenError::Damaged);
        }
        let mut state = Self {
            previous: save.previous,
            saved: save.saved,
            values,
            ..Self::default()
        };
        let lies_before = |offset: u64, length: Option<u64>| {
            offset >= HEADER
                && length
                    .and_then(|length| offset.checked_add(length))
                    .is_some_and(|end| end <= place.offset)
        };
        for _ in 0..segments {
            let mut number = || read_bytes(&mut input).map(u64::from_le_bytes);
            let mut segment = Segment {
                offset: number()?,
                games: number()?,
                ..Segment::default()
            };
            for length in &mut segment.lengths {
                *length = number()?;
            }
            segment.checksum = u32::from_le_bytes(read_bytes(&mut input)?);
            let length = segment
                .lengths
                .iter()
                .try_fold(0, |sum: u64, length| sum.checked_add(*length));
            // Checked first, so that the sums and products of the lengths fit. A game takes at
            // least three bytes.
            if !lies_before(segment.offset, length)
                || !lies_before(segment.offset, Some(segment.stored()))
                || segment.games > segment.lengths[GAMES] / 3
            {
                return Err(OpenError::Damaged);
            }
            let count = segment.length().div_ceil(BLOCK as u64);
            let count = usize::try_from(count).map_err(|_| OpenError::Damaged)?;
            let mut checksums = vec![0; count * 4];
            source.read(&mut checksums, segment.offset + segment.length())?;
            if crc32fast::hash(&checksums) != segment.checksum {
                return Err(OpenError::Damaged);
            }
            let (checksums, _) = checksums.as_chunks();
            let checksums = checksums.iter().map(|bytes| u32::from_le_bytes(*bytes));
            state.add(segment, checksums.collect());
        }
        for _ in 0..indexes {
            let offset = u64::from_le_bytes(read_bytes(&mut input)?);
            let length = u64::from_le_bytes(read_bytes(&mut input)?);
            if !lies_before(offset, Some(length)) {
                return Err(OpenError::Damaged);
            }
            state.indexes.push((offset, length));
        }
        // A string takes at least one byte, for its length.
        if state.games() != save.games || values > state.lengths()[VALUES] {
            return Err(OpenError::Damaged);
        }
        Ok(state)
    }

    pub(super) fn bytes(&self) -> Vec<u8> {
        let save = Save {
            previous: self.previous,
            saved: self.saved,
            games: self.games(),
        };
        let mut bytes = save.bytes().to_vec();
        bytes.extend_from_slice(&self.values.to_le_bytes());
        for count in [self.segments.len(), self.indexes.len()] {
            let count = u32::try_from(count).unwrap_or(u32::MAX);
            bytes.extend_from_slice(&count.to_le_bytes());
        }
        for StoredSegment { segment, .. } in &self.segments {
            bytes.extend_from_slice(&segment.offset.to_le_bytes());
            bytes.extend_from_slice(&segment.games.to_le_bytes());
            for length in segment.lengths {
                bytes.extend_from_slice(&length.to_le_bytes());
            }
            bytes.extend_from_slice(&segment.checksum.to_le_bytes());
        }
        for (offset, length) in &self.indexes {
            bytes.extend_from_slice(&offset.to_le_bytes());
            bytes.extend_from_slice(&length.to_le_bytes());
        }
        bytes
    }

    /// Reads every block of these segments on several cores and compares its checksum.
    pub(super) fn verify(source: &Source, segments: &[StoredSegment]) -> io::Result<()> {
        const BLOCKS: usize = 512;
        let mut runs = Vec::new();
        for segment in segments {
            let blocks = 0..segment.checksums.len();
            runs.extend(blocks.step_by(BLOCKS).map(|first| (segment, first)));
        }
        index_file::in_order(
            runs.len(),
            |run| {
                let (segment, first) = runs[run];
                let mut buffer = Vec::new();
                for block in first..segment.checksums.len().min(first + BLOCKS) {
                    segment.block(source, (block * BLOCK) as u64, &mut buffer)?;
                }
                Ok(())
            },
            Ok,
        )
    }
}

/// Reads one part of all segments as if it were a file of its own.
pub(super) struct PartReader<'file> {
    source: &'file Source,
    segments: &'file [StoredSegment],
    part: usize,
    /// The bytes of the part before the next one to read.
    pub position: u64,
    block: Vec<u8>,
    /// The next byte and the end of the part in the block.
    next: usize,
    end: usize,
}

impl<'file> PartReader<'file> {
    pub(super) fn new(
        source: &'file Source,
        segments: &'file [StoredSegment],
        part: usize,
        position: u64,
    ) -> io::Result<Self> {
        let first = segments.partition_point(|stored| {
            stored.before[part] + stored.segment.lengths[part] <= position
        });
        let reader = Self {
            source,
            segments: &segments[first..],
            part,
            position,
            block: Vec::new(),
            next: 0,
            end: 0,
        };
        let length = segments
            .last()
            .map_or(0, |last| last.before[part] + last.segment.lengths[part]);
        if position > length {
            return Err(damaged());
        }
        Ok(reader)
    }

    /// Reads the next bytes. A stored length can be wrong, so this sets memory aside only for
    /// bytes that are there.
    pub(super) fn read_vec(&mut self, length: u64) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        if self.by_ref().take(length).read_to_end(&mut bytes)? as u64 != length {
            return Err(damaged());
        }
        Ok(bytes)
    }
}

impl BufRead for PartReader<'_> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        while self.next == self.end
            && let [stored, later @ ..] = self.segments
        {
            let read = self.position - stored.before[self.part];
            let length = stored.segment.lengths[self.part];
            if read == length {
                self.segments = later;
                continue;
            }
            let start = stored.segment.start(self.part);
            self.next = stored.block(self.source, start + read, &mut self.block)?;
            let left = usize::try_from(length - read).unwrap_or(usize::MAX);
            self.end = self.block.len().min(self.next.saturating_add(left));
        }
        Ok(&self.block[self.next..self.end])
    }

    fn consume(&mut self, count: usize) {
        self.next += count;
        self.position += count as u64;
    }
}

impl Read for PartReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let available = self.fill_buf()?;
        let count = available.len().min(buffer.len());
        buffer[..count].copy_from_slice(&available[..count]);
        self.consume(count);
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File};
    use std::sync::Arc;
    use std::{env, io};

    use super::*;
    use crate::{DatabaseWriter, StagingDirectory};

    #[test]
    fn segments_that_claim_too_many_games_are_damage() -> io::Result<()> {
        let root = StagingDirectory::beside(&env::temp_dir().join("claims.zobrist"))?;
        let path = root.0.join("games.zobrist");
        DatabaseWriter::create(&path)?.finish()?;
        let file = File::options().read(true).write(true).open(&path)?;
        let source = Source::new(file);
        let end = fs::metadata(&path)?.len();
        for (games, sound) in [([0, 0], true), ([0, 1], false), ([u64::MAX, 2], false)] {
            let mut state = State::default();
            for games in games {
                let segment = Segment {
                    offset: HEADER,
                    games,
                    ..Segment::default()
                };
                state.segments.push(StoredSegment {
                    segment,
                    before: [0; PARTS],
                    games_before: 0,
                    checksums: Arc::default(),
                });
            }
            let bytes = state.bytes();
            source.write(&bytes, end)?;
            let place = Place {
                offset: end,
                length: u32::try_from(bytes.len()).unwrap(),
                checksum: crc32fast::hash(&bytes),
            };
            assert_eq!(State::read(&source, place).is_ok(), sound);
        }
        Ok(())
    }
}
