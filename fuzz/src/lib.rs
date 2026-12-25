//! What the fuzz targets share: a limit on memory, scratch files and valid checksums.

use std::alloc::{GlobalAlloc, Layout, System};
use std::fs;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Counts the bytes that the program holds, so that a target can fail on an input that takes far
/// more memory than its size explains, long before the machine runs out.
struct Counting;

static HELD: AtomicUsize = AtomicUsize::new(0);
static MOST: AtomicUsize = AtomicUsize::new(0);

#[global_allocator]
static ALLOCATOR: Counting = Counting;

fn add(bytes: usize) {
    let held = HELD.fetch_add(bytes, Ordering::Relaxed) + bytes;
    MOST.fetch_max(held, Ordering::Relaxed);
}

// SAFETY: Every call goes to the system allocator unchanged.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        add(layout.size());
        unsafe { System.alloc(layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        add(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        HELD.fetch_sub(layout.size(), Ordering::Relaxed);
        unsafe { System.dealloc(pointer, layout) }
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        add(size);
        HELD.fetch_sub(layout.size(), Ordering::Relaxed);
        unsafe { System.realloc(pointer, layout, size) }
    }
}

/// Runs `work` and returns the most bytes that it held at one time on top of what was there.
pub fn most_held<T>(work: impl FnOnce() -> T) -> (T, usize) {
    let before = HELD.load(Ordering::Relaxed);
    MOST.store(before, Ordering::Relaxed);
    let result = work();
    (result, MOST.load(Ordering::Relaxed).saturating_sub(before))
}

/// Runs `work` and fails if it held more than a fixed amount and a multiple of its input.
pub fn within_memory<T>(
    input: usize,
    fixed: usize,
    per_byte: usize,
    work: impl FnOnce() -> T,
) -> T {
    let (result, held) = most_held(work);
    assert!(
        held <= fixed + per_byte * input,
        "{held} bytes held at one time for an input of {input} bytes"
    );
    result
}

/// A directory of this process. Set `TMPDIR` to a file system in memory, because every input is
/// written to a file first.
pub fn scratch() -> PathBuf {
    let path = std::env::temp_dir().join(format!("zobrist-fuzz-{}", process::id()));
    // An earlier process can have had the same number.
    fs::remove_dir_all(&path).ok();
    fs::create_dir_all(&path).expect("a scratch directory");
    path
}

/// Writes the input to a file, over an earlier one.
pub fn write(path: &Path, bytes: &[u8]) {
    fs::write(path, bytes).expect("the scratch directory takes files");
}

/// The next number of a small generator. Mutations need no better one.
pub fn random(seed: &mut u32) -> usize {
    *seed ^= *seed << 13;
    *seed ^= *seed >> 17;
    *seed ^= *seed << 5;
    *seed as usize
}

fn number<const N: usize>(bytes: &[u8], offset: usize) -> Option<[u8; N]> {
    bytes.get(offset..)?.first_chunk().copied()
}

fn u64_at(bytes: &[u8], offset: usize) -> Option<usize> {
    usize::try_from(u64::from_le_bytes(number(bytes, offset)?)).ok()
}

/// Makes the checksum behind these bytes match them.
fn seal(bytes: &mut [u8], content: Range<usize>) -> Option<()> {
    let checksum = crc32fast::hash(bytes.get(content.clone())?);
    bytes
        .get_mut(content.end..)?
        .first_chunk_mut()
        .map(|place: &mut [u8; 4]| *place = checksum.to_le_bytes())
}

const MAGIC: &[u8] = b"ZOBRIST\0";
const VERSION: u8 = 3;
const DATABASE_HEADER: usize = 28;
const STATE_START: usize = 44;
const SEGMENT_ENTRY: usize = 60;
const BLOCK: usize = 16 * 1024;

/// What the newest state of a game database names.
#[derive(Clone, Default)]
pub struct Collection {
    /// The number of games and the five parts of each segment.
    pub segments: Vec<(u64, [Vec<u8>; 5])>,
    /// The number of tag values.
    pub values: u64,
    pub indexes: Vec<Vec<u8>>,
}

impl Collection {
    pub fn read(file: &[u8]) -> Option<Self> {
        if !file.starts_with(MAGIC) || *file.get(MAGIC.len())? != VERSION {
            return None;
        }
        let state = u64_at(file, 12)?;
        let count = |offset: usize| {
            let count = u32::from_le_bytes(number(file, state.checked_add(offset)?)?);
            usize::try_from(count).ok()
        };
        let part = |offset: usize, length: usize| {
            let bytes = file.get(offset..offset.checked_add(length)?)?;
            Some(bytes.to_vec())
        };
        let mut collection = Self {
            values: u64_at(file, state.checked_add(28)?)? as u64,
            ..Self::default()
        };
        let mut entry = state + STATE_START;
        for _ in 0..count(36)? {
            let mut offset = u64_at(file, entry)?;
            let mut parts = <[Vec<u8>; 5]>::default();
            for (index, bytes) in parts.iter_mut().enumerate() {
                *bytes = part(offset, u64_at(file, entry + 16 + index * 8)?)?;
                offset += bytes.len();
            }
            let games = u64_at(file, entry + 8)? as u64;
            collection.segments.push((games, parts));
            entry += SEGMENT_ENTRY;
        }
        for _ in 0..count(40)? {
            let index = part(u64_at(file, entry)?, u64_at(file, entry + 8)?)?;
            collection.indexes.push(index);
            entry += 16;
        }
        Some(collection)
    }

    /// The tag values that the segments really hold.
    pub fn stored_values(&self) -> u64 {
        let parts = self.segments.iter().flat_map(|(_, parts)| &parts[4]);
        let mut bytes = parts.copied();
        let mut count = 0;
        while let Some(first) = bytes.next() {
            let mut length = u64::from(first & 0x7f);
            let mut last = first;
            for shift in (7..64).step_by(7) {
                if last < 0x80 {
                    break;
                }
                last = bytes.next().unwrap_or_default();
                length |= u64::from(last & 0x7f) << shift;
            }
            bytes.by_ref().take(length as usize).for_each(drop);
            count += 1;
        }
        count
    }

    /// A game database of these segments and indexes with matching checksums.
    pub fn file(&self) -> Vec<u8> {
        let mut file = MAGIC.to_vec();
        file.resize(DATABASE_HEADER, 0);
        file[MAGIC.len()] = VERSION;
        let mut entries = Vec::new();
        for (games, parts) in &self.segments {
            let start = file.len();
            entries.extend((start as u64).to_le_bytes());
            entries.extend(games.to_le_bytes());
            for part in parts {
                entries.extend((part.len() as u64).to_le_bytes());
                file.extend_from_slice(part);
            }
            let blocks = file[start..].chunks(BLOCK);
            let checksums: Vec<_> = blocks
                .flat_map(|block| crc32fast::hash(block).to_le_bytes())
                .collect();
            entries.extend(crc32fast::hash(&checksums).to_le_bytes());
            file.extend(checksums);
        }
        for index in &self.indexes {
            entries.extend((file.len() as u64).to_le_bytes());
            entries.extend((index.len() as u64).to_le_bytes());
            file.extend_from_slice(index);
        }

        let games = self
            .segments
            .iter()
            .fold(0_u64, |sum, (games, _)| sum.wrapping_add(*games));
        let mut state = [0, 0, games].map(u64::to_le_bytes).concat();
        state.extend(crc32fast::hash(&state).to_le_bytes());
        state.extend(self.values.to_le_bytes());
        state.extend((self.segments.len() as u32).to_le_bytes());
        state.extend((self.indexes.len() as u32).to_le_bytes());
        state.extend(entries);
        let offset = file.len() as u64;
        file[12..20].copy_from_slice(&offset.to_le_bytes());
        file[20..24].copy_from_slice(&(state.len() as u32).to_le_bytes());
        file[24..28].copy_from_slice(&crc32fast::hash(&state).to_le_bytes());
        file.extend(state);
        file
    }
}

const VERSION_1_HEADER: usize = 20;
const VERSION_1_TABLE: usize = 7 * 24;

/// The seven parts of a game database of format version 1.
pub fn version_1_parts(file: &[u8]) -> Option<[Vec<u8>; 7]> {
    if !file.starts_with(MAGIC) || *file.get(MAGIC.len())? != 1 {
        return None;
    }
    let table = file.len().checked_sub(VERSION_1_TABLE + 4)?;
    let mut parts = <[Vec<u8>; 7]>::default();
    for (index, part) in parts.iter_mut().enumerate() {
        let offset = u64_at(file, table + index * 24 + 4)?;
        let length = u64_at(file, table + index * 24 + 12)?;
        *part = file.get(offset..offset.checked_add(length)?)?.to_vec();
    }
    Some(parts)
}

/// A game database of format version 1 with a matching table and checksums.
pub fn version_1_file(parts: &[Vec<u8>; 7]) -> Vec<u8> {
    let mut file = MAGIC.to_vec();
    file.resize(VERSION_1_HEADER, 0);
    file[MAGIC.len()] = 1;
    let mut table = Vec::new();
    for (kind, part) in (1_u32..).zip(parts) {
        table.extend(kind.to_le_bytes());
        table.extend((file.len() as u64).to_le_bytes());
        table.extend((part.len() as u64).to_le_bytes());
        table.extend(crc32fast::hash(part).to_le_bytes());
        file.extend_from_slice(part);
    }
    file.extend_from_slice(&table);
    file.extend(crc32fast::hash(&table).to_le_bytes());
    let end = (file.len() - 12) as u64;
    file[12..VERSION_1_HEADER].copy_from_slice(&end.to_le_bytes());
    file
}

/// The tables for lists: the offsets of the ratings and codes, and for each of four columns three
/// offsets and two checksums.
const LISTS: usize = 2 * 8 + 4 * 32;
const INDEX_FOOTER: usize = 11 * 8 + 4 * 4 + LISTS;

/// Makes the checksums of a position index match its bytes again, wherever its directories still
/// lead to a place in it. The reader refuses anything else before it reads the content. The index
/// has to be the first of its collection.
pub fn seal_index(file: &mut [u8]) -> Option<()> {
    let footer = file.len().checked_sub(INDEX_FOOTER)?;
    let games = u64_at(file, footer + 8)?;
    let value_blocks = u64_at(file, footer + 40)?.div_ceil(32);
    let years = u64_at(file, footer + 56)?;
    let values = u64_at(file, footer + 64)?;
    let directory = u64_at(file, footer + 72)?;
    let buckets = u64_at(file, footer + 80)?;
    let blocks = games.div_ceil(32) + 1;
    let bucket_directory = directory.checked_add(blocks.checked_mul(8)?)?;
    let width = if games <= 1 << 24 { 5 } else { 6 };

    for block in 1..blocks {
        let start = u64_at(file, directory + (block - 1) * 8)?;
        let end = u64_at(file, directory + block * 8)?;
        if let Some(end) = end.checked_sub(4).filter(|end| start <= *end) {
            seal(file, start..end);
        }
    }
    for bucket in 0..buckets.min(1 << 16) {
        let place = u64_at(file, bucket_directory + bucket * 8)?;
        let (start, length) = (place >> 24, place & 0xff_ffff);
        let Some(length) = length.checked_sub(4) else {
            continue;
        };
        let common = number(file, start).map_or(0, u16::from_le_bytes);
        for row in 0..usize::from(common) {
            let Some(distance) = number::<5>(file, start + 2 + row * 7 + 2) else {
                break;
            };
            let mut bytes = [0; 8];
            bytes[..5].copy_from_slice(&distance);
            let distance = u64::from_le_bytes(bytes) as usize;
            if let Some(list) = start.checked_sub(distance) {
                seal_list(file, list, width);
            }
        }
        seal(file, start..start + length);
    }
    let mut group = values;
    for first in (0..value_blocks.min(1 << 16)).step_by(512) {
        let end = group.checked_add((value_blocks - first).min(512) * 8)?;
        if seal(file, group..end).is_none() {
            break;
        }
        group = end + 4;
    }
    for (content, checksum) in [
        (years..years.checked_add(games * 2)?, footer + 88),
        (directory..bucket_directory, footer + 92),
        (bucket_directory..footer, footer + 96),
    ] {
        let sum = crc32fast::hash(file.get(content)?);
        file[checksum..checksum + 4].copy_from_slice(&sum.to_le_bytes());
    }
    seal_lists(file, footer + 100, games);
    seal(file, footer..footer + INDEX_FOOTER - 4)
}

fn seal_lists(file: &mut [u8], tables: usize, games: usize) -> Option<()> {
    for (table, width) in [(tables, 4), (tables + 8, 2)] {
        let mut group = u64_at(file, table)?;
        for first in (0..games.min(1 << 20)).step_by(16 * 1024) {
            let end = group.checked_add((games - first).min(16 * 1024) * width)?;
            if seal(file, group..end).is_none() {
                break;
            }
            group = end + 4;
        }
    }
    for column in 0..4 {
        let column = tables + 16 + column * 32;
        let [texts, order, groups] = [0, 8, 16].map(|offset| u64_at(file, column + offset));
        let (texts, order, groups) = (texts?, order?, groups?);
        let count = games.min(1 << 20).div_ceil(4096);
        for group in 0..count {
            let start = u64_at(file, groups.checked_add(group * 8)?);
            let end = u64_at(file, groups.checked_add(group * 8 + 8)?);
            if let (Some(start), Some(end)) = (start, end.and_then(|end| end.checked_sub(4)))
                && start <= end
            {
                seal(file, start..end);
            }
        }
        for (content, checksum) in [
            (texts..order, column + 24),
            (groups..groups.checked_add(count * 8 + 8)?, column + 28),
        ] {
            if let Some(content) = file.get(content) {
                let sum = crc32fast::hash(content);
                file[checksum..checksum + 4].copy_from_slice(&sum.to_le_bytes());
            }
        }
    }
    Some(())
}

fn seal_list(file: &mut [u8], start: usize, width: usize) -> Option<()> {
    let count = u32::from_le_bytes(number(file, start + 10)?) as usize;
    let moves = usize::from(u16::from_le_bytes(number(file, start + 14)?));
    let head = start + 16 + moves * 18;
    seal(file, start..head)?;
    let mut group = head + 4;
    for first in (0..count).step_by(512) {
        let end = group + (count - first).min(512) * width;
        seal(file, group..end)?;
        group = end + 4;
    }
    Some(())
}
