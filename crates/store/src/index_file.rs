//! The part of a collection file that answers a position search with a handful of short reads.
//!
//! A position index covers a run of games. The indexes of a collection follow one another from its
//! first game on. Games that were added since have none, and a search replays them.
//!
//! # Layout
//!
//! All integers are little-endian. A number has a variable length, as in the games. The game
//! numbers of an index count from its first game and take three bytes if it covers at most 2²⁴
//! games, otherwise four. Offsets of regions count from the start of the index. Every checksum is
//! an IEEE CRC-32 of the bytes named before it.
//!
//! | Region | Content |
//! | --- | --- |
//! | Cards | Blocks of 32 games, each followed by its checksum. A block starts with where its first game lies: the `u64` byte offset in Games, the index in Moves and the byte offset in Annotations. |
//! | Years | A `u16` per game. Bits 0–13 are the year of its date or `0x3fff`, bits 14–15 its result as in the games. |
//! | Lists | The tables of `list_tables.rs`. |
//! | Tag values | The `u64` offset in Tag values of every 32nd string from the first that no earlier index covers, in groups of 512, each followed by its checksum. |
//! | Positions | For each bucket, the lists it refers to and then the bucket. |
//! | Card directory | The `u64` offset of each block, and of the end of the cards. |
//! | Bucket directory | A `u64` per bucket. Bits 0–23 are its length, bits 24–63 its offset. |
//! | Footer | As `u64`: the numbers of the first game and of all games of the index. Where the game after the last one lies, as in a block of cards, and the number of tag values and their bytes up to there. The offsets of the years, the tag values and the card directory, and the number of buckets. Then as `u32` the checksums of the years and of both directories. Then the `u64` offsets of the ratings and the codes, and for each column of the lists the `u64` offsets of its three regions and the `u32` checksums of its texts and groups. Last the checksum of the footer. |
//!
//! A card has a byte of flags (bits 0–1 the result, bit 2 a set-up position, bits 3–5 whether
//! an ECO code, White's and Black's ratings follow), the number of main-line moves, the distance
//! in Games from the first game of the block if it has a set-up position, and the texts of a game
//! row: White, Black, date, event, then those named by the flags. A text is one more than its
//! number of bytes and its bytes, or a zero if it equals that text of the game before.
//!
//! ## Positions
//!
//! A position has an 80-bit key. The first bits choose its bucket, the next 16 are its tag there.
//! Positions with equal keys count as the same, which chance makes unlikely even in a billion of
//! them. Each game counts once, where it first reaches the position in its main line.
//!
//! A bucket has a `u16` number of common positions, then for each its tag and the distance of its
//! list before the bucket in five bytes. The tag and game number of every game with a less common
//! position follow, and the checksum. Tags can agree by chance, so a reader replays those games.
//!
//! A list belongs to a position that at least 32 games share. It starts with the ten bytes of the
//! key, a `u32` number of games and a `u16` number of moves. Each move has its `u16` code from
//! Moves (`0xfffe` for the end of the game) and four `u32` counts: games, White wins, Black wins
//! and draws. The checksum follows. The games come in order, in groups of 512, each followed by
//! its checksum. A game is its number, the ply of the position (255 means replay the game to find
//! it) and the index of its next move in this list.

use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, BufRead, Read, Seek, SeekFrom, Write};
use std::ops::{Range, RangeInclusive};
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::thread;

use crc32fast::Hasher;
use shakmaty::{Chess, Color, EnPassantMode, Outcome, Position};

use crate::codec::{
    Decoder, IndexedGame, Location, damaged, read_number, result_code, result_from_code,
    write_number,
};
use crate::list_tables::{ListFields, ListTables, Selection};
use crate::query::Filter;
use crate::storage::{Source, VALUES};
use crate::writer::Output;
use crate::{Database, PendingWrite, PgnGameRow, StagingDirectory, pgn_year};

const FOOTER: usize = 11 * 8 + 4 * 4 + ListTables::BYTES;
const CARDS: usize = 32;
pub(super) const BLOCK_GAMES: u64 = CARDS as u64;
const SPAN_BLOCKS: usize = 512;
const SPAN_GAMES: u64 = SPAN_BLOCKS as u64 * BLOCK_GAMES;
const COMMON_GAMES: usize = 32;
const BUCKET_GAMES: u64 = 512;
const GROUP: usize = 512;
/// How many games of a list to read at once when most of it is needed.
const SCAN: usize = 128 * GROUP;
// The number of partitions is fixed by the first byte of a key, which their files leave out.
const PARTITIONS: usize = 256;
/// The bytes of a game at a position in a partition, if the previous game there is close.
const ENTRY_BYTES: usize = 13;
const VALUE_STRIDE: u64 = 32;
const LINE_END: u16 = 0xfffe;
const UNKNOWN_YEAR: u16 = 0x3fff;
const LIST_COUNTS: usize = 18;
// Holds the counts of any list and its first group, so that a common position takes one read.
const LIST_START: usize = 8192;
pub(super) const READERS: usize = 8;

/// A key does not depend on the order of moves, the clocks or the castling mode.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Key {
    high: u64,
    low: u16,
}

impl Key {
    fn new(position: &Chess) -> Self {
        // Fractional digits of pi. Stored files depend on them.
        const LANES: [[u64; 6]; 2] = [
            [
                0x243f_6a88_85a3_08d3,
                0x1319_8a2e_0370_7344,
                0xa409_3822_299f_31d0,
                0x082e_fa98_ec4e_6c89,
                0x4528_21e6_38d0_1377,
                0xbe54_66cf_34e9_0c6c,
            ],
            [
                0xc0ac_29b7_c97c_50dd,
                0x3f84_d5b5_b547_0917,
                0x9216_d5d9_8979_fb1b,
                0xd131_0ba6_98df_b5ac,
                0x2ffd_72db_d01a_dfb7,
                0xb8e1_afed_6a26_7e96,
            ],
        ];
        let board = position.board();
        let en_passant = position
            .ep_square(EnPassantMode::Legal)
            .map_or(64, u64::from);
        // The kings are the pieces that no other set holds.
        let sets = [
            (board.white().0, board.black().0),
            (board.pawns().0, board.knights().0),
            (board.bishops().0, board.rooks().0),
            (board.queens().0, position.castles().castling_rights().0),
            (u64::from(position.turn() == Color::White), en_passant),
        ];
        let [high, low] = LANES.map(|lane| {
            sets.iter().zip(lane).fold(lane[5], |state, (set, digits)| {
                let (low, high) = (set.0 ^ digits).carrying_mul(set.1 ^ state, 0);
                low ^ high
            })
        });
        let [first, second, ..] = low.to_le_bytes();
        Self {
            high,
            low: u16::from_le_bytes([first, second]),
        }
    }

    fn bytes(self) -> [u8; 10] {
        let mut bytes = [0; 10];
        bytes[..8].copy_from_slice(&self.high.to_be_bytes());
        bytes[8..].copy_from_slice(&self.low.to_be_bytes());
        bytes
    }

    fn bucket(self, bits: u32) -> io::Result<usize> {
        usize::try_from(self.high >> (64 - bits)).map_err(|_| damaged())
    }

    /// The bits that tell the positions of one bucket apart.
    fn tag(self, bits: u32) -> [u8; 2] {
        let [first, second, ..] = (self.high << bits).to_be_bytes();
        [first, second]
    }
}

fn number_bytes(games: u64) -> usize {
    if games <= 1 << 24 { 3 } else { 4 }
}

/// The bytes of this many offsets of tag values with their checksums.
fn sealed_offsets(offsets: u64) -> u64 {
    offsets * 8 + offsets.div_ceil(GROUP as u64) * 4
}

/// The bytes before the games of a list, with their checksum.
fn head_length(list: &[u8]) -> io::Result<usize> {
    let moves = list
        .get(14..16)
        .and_then(<[u8]>::first_chunk)
        .ok_or_else(damaged)?;
    Ok(16 + usize::from(u16::from_le_bytes(*moves)) * LIST_COUNTS + 4)
}

fn read_fixed(bytes: &[u8]) -> u64 {
    let mut number = [0; 8];
    number[..bytes.len()].copy_from_slice(bytes);
    u64::from_le_bytes(number)
}

pub(super) fn seal(bytes: &mut Vec<u8>, start: usize) {
    let checksum = crc32fast::hash(&bytes[start..]);
    bytes.extend_from_slice(&checksum.to_le_bytes());
}

pub(super) fn unseal(bytes: &[u8]) -> io::Result<&[u8]> {
    let (content, checksum) = bytes.split_last_chunk().ok_or_else(damaged)?;
    if crc32fast::hash(content) == u32::from_le_bytes(*checksum) {
        Ok(content)
    } else {
        Err(damaged())
    }
}

/// Runs jobs on several cores and hands over their results in order. Only as many results as
/// there are threads are in memory at any time.
pub(super) fn in_order<T: Send>(
    jobs: usize,
    work: impl Fn(usize) -> io::Result<T> + Sync,
    mut take: impl FnMut(T) -> io::Result<()>,
) -> io::Result<()> {
    // More threads would mostly wait for the disk, and each needs its own share of memory.
    let threads = thread::available_parallelism()
        .map_or(1, usize::from)
        .min(8);
    if threads == 1 {
        return (0..jobs).try_for_each(|job| take(work(job)?));
    }
    let work = &work;
    thread::scope(|scope| {
        let mut running = VecDeque::new();
        for job in 0..jobs {
            running.push_back(start(scope, move || work(job)));
            if running.len() == threads
                && let Some(first) = running.pop_front()
            {
                take(first()?)?;
            }
        }
        running.into_iter().try_for_each(|job| take(job()?))
    })
}

/// Reads scattered records with several readers, since a disk answers them side by side.
pub(super) fn read_together<T: Sync, R: Send>(
    items: &[T],
    read: impl Fn(&T) -> io::Result<R> + Sync,
) -> io::Result<Vec<R>> {
    let share = items.len().div_ceil(READERS).max(2);
    let read = &read;
    thread::scope(|scope| {
        let mut shares = items.chunks(share);
        let first = shares.next().unwrap_or_default();
        let others: Vec<_> = shares
            .map(|share| {
                start(scope, move || {
                    share.iter().map(read).collect::<io::Result<Vec<_>>>()
                })
            })
            .collect();
        let mut results: Vec<R> = first.iter().map(read).collect::<io::Result<_>>()?;
        for other in others {
            results.extend(other()?);
        }
        Ok(results)
    })
}

/// Starts the work on a thread of its own and returns what waits for its result. A busy server
/// can reach its limit of threads, and then the work runs on the thread that waits.
fn start<'scope, T: Send + 'scope>(
    scope: &'scope thread::Scope<'scope, '_>,
    work: impl Fn() -> T + Copy + Send + 'scope,
) -> impl FnOnce() -> T {
    let running = thread::Builder::new().spawn_scoped(scope, work);
    move || match running {
        Ok(running) => running
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic)),
        Err(_) => work(),
    }
}

/// The part of the index that one run of games contributes.
struct Span {
    cards: Vec<u8>,
    blocks: Vec<usize>,
    years: Vec<u16>,
    lists: ListFields,
    partitions: Vec<Vec<u8>>,
}

impl Span {
    /// Reads the games from one number to another. They count from the first game of the index.
    fn read(
        database: &Database,
        start: u64,
        locations: &[Location],
        first: u64,
        end: u64,
        last: bool,
    ) -> io::Result<Self> {
        let mut span = Self {
            cards: Vec::new(),
            blocks: Vec::new(),
            years: Vec::new(),
            lists: ListFields::default(),
            partitions: vec![Vec::new(); PARTITIONS],
        };
        let mut previous = vec![first; PARTITIONS];
        let location = |number: u64| {
            usize::try_from(number / BLOCK_GAMES)
                .ok()
                .and_then(|block| locations.get(block))
                .ok_or_else(damaged)
        };
        let mut decoder = Decoder::for_few_games(database, start + first, *location(first)?)?;
        let mut texts: [String; 7] = Default::default();
        let mut block = 0;
        let mut block_games = 0;
        for number in first..end {
            if number.is_multiple_of(BLOCK_GAMES) {
                block = span.cards.len();
                span.blocks.push(block);
                let location = *location(number)?;
                span.cards
                    .extend_from_slice(location_bytes(location).as_flattened());
                block_games = location.games;
                texts = Default::default();
            }
            let game = decoder.index_game(start + number + 1, |position, ply, next| {
                let [partition, key @ ..] = Key::new(position).bytes();
                let partition = usize::from(partition);
                let output = &mut span.partitions[partition];
                output.extend_from_slice(&key);
                output.push(u8::try_from(ply).unwrap_or(u8::MAX));
                output.extend_from_slice(&next.unwrap_or(LINE_END).to_le_bytes());
                write_number(output, number - previous[partition]);
                previous[partition] = number;
            })?;
            span.years
                .push(packed_year(&game.row.date, result_code(game.result)));
            span.lists.add(&game.row)?;
            write_card(&mut span.cards, game, block_games, &mut texts);
            if (number + 1).is_multiple_of(BLOCK_GAMES) || (last && number + 1 == end) {
                seal(&mut span.cards, block);
            }
        }
        Ok(span)
    }
}

/// The year and the result of a game as the index holds them.
pub(super) fn packed_year(date: &str, result: u8) -> u16 {
    pgn_year(date).unwrap_or(UNKNOWN_YEAR) | u16::from(result) << 14
}

/// The year in this form, or none if the game has an unknown one.
pub(super) fn known_year(packed: u16) -> Option<u16> {
    let year = packed & UNKNOWN_YEAR;
    (year != UNKNOWN_YEAR).then_some(year)
}

/// The games that a list can hold, told from their years and results alone.
#[derive(Clone, Debug)]
pub(super) struct Wanted {
    pub years: RangeInclusive<u16>,
    pub unknown_years: bool,
    /// Whether games with each stored code of a result are wanted.
    pub results: [bool; 4],
}

impl Wanted {
    pub(super) fn admits(&self, packed: u16) -> bool {
        self.results[usize::from(packed >> 14)]
            && known_year(packed).map_or(self.unknown_years, |year| self.years.contains(&year))
    }
}

fn write_card(
    output: &mut Vec<u8>,
    game: IndexedGame,
    block_games: u64,
    previous: &mut [String; 7],
) {
    let row = game.row;
    output.push(
        result_code(game.result)
            | u8::from(game.set_up.is_some()) << 2
            | u8::from(row.eco.is_some()) << 3
            | u8::from(row.white_elo.is_some()) << 4
            | u8::from(row.black_elo.is_some()) << 5,
    );
    write_number(output, game.moves);
    if let Some(place) = game.set_up {
        write_number(output, place - block_games);
    }
    let texts = [
        Some(row.white),
        Some(row.black),
        Some(row.date),
        Some(row.event),
        row.eco,
        row.white_elo,
        row.black_elo,
    ];
    for (text, previous) in texts.into_iter().zip(previous) {
        let Some(text) = text else {
            continue;
        };
        if text == *previous {
            write_number(output, 0);
        } else {
            write_number(output, text.len() as u64 + 1);
            output.extend_from_slice(text.as_bytes());
            *previous = text;
        }
    }
}

/// One game at a position, as the partition files hold it.
#[derive(Clone, Copy, Default)]
struct Entry {
    high: u64,
    low: u16,
    next: u16,
    game: u32,
    ply: u8,
}

impl Entry {
    fn key(&self) -> Key {
        Key {
            high: self.high,
            low: self.low,
        }
    }
}

/// Where the runs of a partition lie in the temporary file, with their first game.
type Runs = Vec<(u64, usize, u64)>;

struct Partition<'a> {
    first: u8,
    bucket_bits: u32,
    width: usize,
    years: &'a [u16],
}

impl Partition<'_> {
    fn read(&self, file: &Path, runs: &Runs) -> io::Result<Vec<Vec<Entry>>> {
        let mut file = File::open(file)?;
        let buckets = 1_usize << (self.bucket_bits - 8);
        // Hashes spread evenly over the buckets, except for the few most common positions.
        let bytes: usize = runs.iter().map(|(_, length, _)| length).sum();
        let expected = bytes / ENTRY_BYTES / buckets;
        let mut entries: Vec<_> = (0..buckets)
            .map(|_| Vec::with_capacity(expected + expected / 4))
            .collect();
        let mut bytes = Vec::new();
        for &(offset, length, mut game) in runs {
            file.seek(SeekFrom::Start(offset))?;
            bytes.resize(length, 0);
            file.read_exact(&mut bytes)?;
            let mut run = bytes.as_slice();
            while !run.is_empty() {
                let key: [u8; 9] = crate::read_bytes(&mut run)?;
                let [ply, next @ ..] = crate::read_bytes::<3>(&mut run)?;
                game += read_number(&mut run)?;
                let mut high = [self.first; 8];
                high[1..].copy_from_slice(&key[..7]);
                let entry = Entry {
                    high: u64::from_be_bytes(high),
                    low: u16::from_be_bytes([key[7], key[8]]),
                    next: u16::from_le_bytes(next),
                    game: u32::try_from(game).map_err(|_| damaged())?,
                    ply,
                };
                entries[entry.key().bucket(self.bucket_bits)? % buckets].push(entry);
            }
        }
        Ok(entries)
    }

    /// Encodes the lists and buckets, and the place of each bucket relative to the first list.
    fn encode(&self, buckets: Vec<Vec<Entry>>) -> io::Result<(Vec<u8>, Vec<[usize; 2]>)> {
        let mut output = Vec::new();
        let mut places = Vec::with_capacity(buckets.len());
        for mut entries in buckets {
            // Equal keys stay in the order of games and plies.
            entries.sort_by_key(|entry| (entry.high, entry.low));
            let mut common = Vec::new();
            let mut rare = Vec::new();
            for games in entries.chunk_by_mut(|a, b| a.key() == b.key()) {
                let mut count = 0;
                for index in 0..games.len() {
                    // A game that repeats the position counts where it first reached it.
                    if count == 0 || games[count - 1].game != games[index].game {
                        games[count] = games[index];
                        count += 1;
                    }
                }
                let games = &games[..count];
                let tag = games[0].key().tag(self.bucket_bits);
                if count < COMMON_GAMES {
                    for entry in games {
                        rare.extend_from_slice(&tag);
                        rare.extend_from_slice(&entry.game.to_le_bytes()[..self.width]);
                    }
                } else {
                    common.push((tag, output.len()));
                    self.write_list(&mut output, games)?;
                }
            }
            let start = output.len();
            let count = u16::try_from(common.len()).map_err(|_| too_large())?;
            output.extend_from_slice(&count.to_le_bytes());
            for (tag, list) in common {
                output.extend_from_slice(&tag);
                let distance = (start - list).to_le_bytes();
                output.extend_from_slice(&distance[..5]);
            }
            output.extend_from_slice(&rare);
            seal(&mut output, start);
            places.push([start, output.len() - start]);
        }
        Ok((output, places))
    }

    fn write_list(&self, output: &mut Vec<u8>, games: &[Entry]) -> io::Result<()> {
        let mut moves: Vec<(u16, [usize; 4])> = Vec::new();
        let mut rows = Vec::with_capacity(games.len() * (self.width + 2) + 64);
        for group in games.chunks(GROUP) {
            let start = rows.len();
            for entry in group {
                let index = moves
                    .iter()
                    .position(|(next, _)| *next == entry.next)
                    .unwrap_or_else(|| {
                        moves.push((entry.next, [0; 4]));
                        moves.len() - 1
                    });
                let game = usize::try_from(entry.game).map_err(|_| damaged())?;
                add_result(&mut moves[index].1, usize::from(self.years[game] >> 14));
                rows.extend_from_slice(&entry.game.to_le_bytes()[..self.width]);
                rows.push(entry.ply);
                rows.push(u8::try_from(index).map_err(|_| damaged())?);
            }
            seal(&mut rows, start);
        }
        let start = output.len();
        output.extend_from_slice(&games[0].key().bytes());
        let count = u32::try_from(games.len()).map_err(|_| too_large())?;
        output.extend_from_slice(&count.to_le_bytes());
        let count = u16::try_from(moves.len()).map_err(|_| damaged())?;
        output.extend_from_slice(&count.to_le_bytes());
        for (next, counts) in moves {
            output.extend_from_slice(&next.to_le_bytes());
            for count in counts {
                let count = u32::try_from(count).map_err(|_| too_large())?;
                output.extend_from_slice(&count.to_le_bytes());
            }
        }
        seal(output, start);
        output.extend_from_slice(&rows);
        Ok(())
    }
}

pub(super) fn too_large() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "The database is too large for a position index",
    )
}

/// Writes numbers and returns their checksum.
pub(super) fn write_table(
    output: &mut Output,
    rows: impl Iterator<Item = impl AsRef<[u8]>>,
) -> io::Result<u32> {
    let mut checksum = Hasher::new();
    for row in rows {
        checksum.update(row.as_ref());
        output.write(row.as_ref())?;
    }
    Ok(checksum.finalize())
}

/// What the cards leave for the rest of the index.
struct Cards {
    blocks: Vec<u64>,
    years: Vec<u16>,
    lists: ListFields,
    runs: Vec<Runs>,
}

impl Database {
    /// Writes an index of the games that these indexes leave, and returns where it lies.
    ///
    /// Every main line is validated. Until it returns, the work needs about 13 bytes of disk space
    /// per move in the folder. Its memory grows with the games, to about 240 bytes for each.
    pub(super) fn write_index(
        &self,
        covered: Covered,
        output: &mut Output,
        folder: &StagingDirectory,
        task: &PendingWrite,
    ) -> io::Result<(u64, u64)> {
        let start = output.offset;
        let unsorted = folder.0.join("entries");
        let games = self.game_count() - covered.games;
        let (cards, location) = {
            let file = task.prepare(|_| File::create(&unsorted))?;
            self.write_cards(covered, output, file, task)?
        };
        let Cards {
            blocks,
            years,
            lists,
            runs,
        } = cards;
        let years_offset = output.offset - start;
        let years_checksum = write_table(output, years.iter().map(|year| year.to_le_bytes()))?;
        // Its memory is free again before the positions need theirs.
        let lists = lists.write(output, start)?;
        let values_offset = output.offset - start;
        let (values, values_length) = self.write_values(covered, output, task)?;
        let positions = location.move_index - covered.location.move_index + games;
        let buckets = write_positions(positions, output, start, &unsorted, &runs, &years, task)?;
        fs::remove_file(unsorted)?;

        let directory_offset = output.offset - start;
        let blocks_checksum = write_table(output, blocks.iter().map(|block| block.to_le_bytes()))?;
        let buckets_checksum =
            write_table(output, buckets.iter().map(|bucket| bucket.to_le_bytes()))?;
        let mut footer = Vec::with_capacity(FOOTER);
        footer.extend_from_slice(&covered.games.to_le_bytes());
        footer.extend_from_slice(&games.to_le_bytes());
        footer.extend_from_slice(location_bytes(location).as_flattened());
        for number in [
            values,
            values_length,
            years_offset,
            values_offset,
            directory_offset,
            buckets.len() as u64,
        ] {
            footer.extend_from_slice(&number.to_le_bytes());
        }
        for checksum in [years_checksum, blocks_checksum, buckets_checksum] {
            footer.extend_from_slice(&checksum.to_le_bytes());
        }
        lists.write_to(&mut footer);
        seal(&mut footer, 0);
        output.write(&footer)?;
        output.flush()?;
        Ok((start, output.offset - start))
    }

    /// Writes the cards. Returns also where a game after the last one would lie.
    fn write_cards(
        &self,
        covered: Covered,
        output: &mut Output,
        mut unsorted: File,
        task: &PendingWrite,
    ) -> io::Result<(Cards, Location)> {
        let start = output.offset;
        let games = self.game_count() - covered.games;
        u32::try_from(games).map_err(|_| too_large())?;
        let (locations, end) = self.block_locations(covered)?;
        let mut cards = Cards {
            blocks: Vec::with_capacity(locations.len() + 1),
            years: Vec::new(),
            lists: ListFields::default(),
            runs: vec![Runs::new(); PARTITIONS],
        };
        let spans = usize::try_from(games.div_ceil(SPAN_GAMES)).map_err(|_| too_large())?;
        let mut written = 0;
        in_order(
            spans,
            |span| {
                task.check()?;
                let first = span as u64 * SPAN_GAMES;
                let end = games.min(first + SPAN_GAMES);
                Span::read(self, covered.games, &locations, first, end, end == games)
            },
            |span| {
                let place = output.offset - start;
                let starts = span.blocks.iter().map(|start| *start as u64);
                cards.blocks.extend(starts.map(|start| place + start));
                output.write(&span.cards)?;
                let first = cards.years.len() as u64;
                cards.years.extend(span.years);
                cards.lists.append(span.lists)?;
                for (runs, bytes) in cards.runs.iter_mut().zip(span.partitions) {
                    unsorted.write_all(&bytes)?;
                    runs.push((written, bytes.len(), first));
                    written += bytes.len() as u64;
                }
                Ok(())
            },
        )?;
        cards.blocks.push(output.offset - start);
        Ok((cards, end))
    }

    /// Writes where the tag values lie. Returns the number and the bytes of all up to the last.
    fn write_values(
        &self,
        covered: Covered,
        output: &mut Output,
        task: &PendingWrite,
    ) -> io::Result<(u64, u64)> {
        let mut part = self.reader(VALUES, covered.values_length)?;
        let mut values = 0;
        let mut group = Vec::new();
        while !part.fill_buf()?.is_empty() {
            if values % VALUE_STRIDE == 0 {
                group.extend_from_slice(&part.position.to_le_bytes());
                if group.len() == GROUP * 8 {
                    task.check()?;
                    seal(&mut group, 0);
                    output.write(&group)?;
                    group.clear();
                }
            }
            let length = read_number(&mut part)?;
            crate::codec::skip(&mut part, length)?;
            values += 1;
        }
        if !group.is_empty() {
            seal(&mut group, 0);
            output.write(&group)?;
        }
        Ok((covered.values + values, part.position))
    }

    /// Where every 32nd game lies that these indexes leave, and the end of the last game.
    fn block_locations(&self, covered: Covered) -> io::Result<(Vec<Location>, Location)> {
        let mut decoder = Decoder::for_few_games(self, covered.games, covered.location)?;
        let mut locations = Vec::new();
        for number in 0..self.game_count() - covered.games {
            if number.is_multiple_of(BLOCK_GAMES) {
                locations.push(decoder.location());
            }
            decoder.skip_stored_game()?;
        }
        decoder.check_end()?;
        Ok((locations, decoder.location()))
    }

    /// Replays every game with its variations and finds damage.
    pub(super) fn replay(&self, task: &PendingWrite) -> io::Result<()> {
        let games = self.game_count();
        let (locations, _) = self.block_locations(Covered::default())?;
        let spans: Vec<_> = locations
            .chunks(SPAN_BLOCKS)
            .map(|blocks| blocks[0])
            .collect();
        in_order(
            spans.len(),
            |span| {
                task.check()?;
                let first = span as u64 * SPAN_GAMES;
                let mut decoder = Decoder::new(self, first, spans[span])?;
                for _ in first..games.min(first + SPAN_GAMES) {
                    decoder.next_game()?;
                }
                Ok(())
            },
            Ok,
        )
    }
}

/// Writes the lists and buckets, and returns the bucket directory.
fn write_positions(
    positions: u64,
    output: &mut Output,
    index_start: u64,
    unsorted: &Path,
    runs: &[Runs],
    years: &[u16],
    task: &PendingWrite,
) -> io::Result<Vec<u64>> {
    let bucket_bits = (positions / BUCKET_GAMES).max(PARTITIONS as u64).ilog2();
    let mut buckets = Vec::new();
    in_order(
        PARTITIONS,
        |index| {
            task.check()?;
            let partition = Partition {
                first: u8::try_from(index).map_err(|_| damaged())?,
                bucket_bits,
                width: number_bytes(years.len() as u64),
                years,
            };
            partition.encode(partition.read(unsorted, &runs[index])?)
        },
        |(bytes, places)| {
            for [start, length] in places {
                let start = output.offset - index_start + start as u64;
                if length >= 1 << 24 || start >= 1 << 40 {
                    return Err(too_large());
                }
                buckets.push(start << 24 | length as u64);
            }
            output.write(&bytes)
        },
    )?;
    Ok(buckets)
}

/// What the indexes of a collection cover up to a certain game.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Covered {
    pub games: u64,
    /// Where the next game lies.
    pub location: Location,
    /// The tag values up to the last of these games, and their bytes.
    pub values: u64,
    pub values_length: u64,
}

/// The indexes of a collection, which cover its games from the first on.
#[derive(Debug)]
pub(super) struct PositionIndex {
    pub pieces: Vec<IndexPiece>,
    pub covered: Covered,
}

/// An open index whose directories have been verified. Everything else is verified on each read.
#[derive(Debug)]
pub(super) struct IndexPiece {
    source: Arc<Source>,
    /// Where the index lies in the file.
    offset: u64,
    /// Where the directories start.
    length: u64,
    pub before: Covered,
    pub covered: Covered,
    blocks: Vec<u64>,
    buckets: Vec<u64>,
    years: OnceLock<Vec<u16>>,
    years_offset: u64,
    years_checksum: u32,
    pub lists: ListTables,
    values_offset: u64,
}

/// The main line and row of a game.
pub(super) struct Card {
    pub row: PgnGameRow,
    pub result: Outcome,
    pub move_index: u64,
    pub moves: u64,
    /// Where the game lies in its part, unless it has the standard opening position.
    pub set_up: Option<u64>,
}

/// The games with a position.
pub(super) enum Games {
    Common(List),
    /// Games that may have the position, in ascending order. Replay them to find out.
    Candidates(Vec<u64>),
}

/// The games of a common position in their original order.
pub(super) struct List {
    pub count: usize,
    /// The stored codes of the next moves, or none where the game ends.
    pub moves: Vec<Option<u16>>,
    /// For each of these moves the games, White wins, Black wins and draws.
    pub counts: Vec<[usize; 4]>,
    games: u64,
    start: Vec<u8>,
}

/// Adjacent games of a list, and how often each next move was played in those that count.
pub(super) struct Run {
    ranks: Range<usize>,
    pub counts: Vec<[usize; 4]>,
}

impl Run {
    /// How many of the games have one of the selected next moves.
    pub(super) fn matching(&self, selected: Option<&[bool]>) -> usize {
        self.counts
            .iter()
            .enumerate()
            .filter(|(next, _)| selected.is_none_or(|selected| selected[*next]))
            .map(|(_, [games, ..])| games)
            .sum()
    }
}

pub(super) struct ListedGame {
    pub number: u64,
    /// Main-line moves before the position, or none if the game must be replayed to count them.
    pub ply: Option<usize>,
    pub next: usize,
}

impl PositionIndex {
    /// Opens the indexes at these places, unless there is none.
    pub(super) fn read(source: &Arc<Source>, places: &[(u64, u64)]) -> io::Result<Option<Self>> {
        let mut pieces = Vec::with_capacity(places.len());
        let mut covered = Covered::default();
        for &place in places {
            let piece = IndexPiece::read(Arc::clone(source), place, covered)?;
            covered = piece.covered;
            pieces.push(piece);
        }
        Ok((!pieces.is_empty()).then(|| Self { pieces, covered }))
    }

    /// The indexed game at or shortly before this number, and where it lies.
    pub(super) fn near(&self, number: u64) -> io::Result<(u64, Location)> {
        let piece = self
            .pieces
            .partition_point(|piece| piece.covered.games <= number);
        let Some(piece) = self.pieces.get(piece) else {
            return Ok((self.covered.games, self.covered.location));
        };
        let number = number - piece.before.games;
        let block = piece.block(number / BLOCK_GAMES)?;
        let location = read_location(&mut unseal(&block)?)?;
        Ok((piece.before.games + number - number % BLOCK_GAMES, location))
    }

    /// Reads the rows of these zero-based game numbers, which are in ascending order.
    pub(super) fn cards(&self, games: &[u64]) -> io::Result<Vec<Card>> {
        let mut cards = Vec::with_capacity(games.len());
        let mut games = games;
        for piece in &self.pieces {
            let covered;
            (covered, games) =
                games.split_at(games.partition_point(|game| *game < piece.covered.games));
            cards.append(&mut piece.cards(covered)?);
        }
        Ok(cards)
    }

    /// Reads one of the tag values of the indexed games.
    pub(super) fn value(&self, database: &Database, number: u64) -> io::Result<String> {
        let piece = self
            .pieces
            .partition_point(|piece| piece.covered.values <= number);
        let piece = self.pieces.get(piece).ok_or_else(damaged)?;
        piece.value(database, number)
    }
}

impl IndexPiece {
    fn read(source: Arc<Source>, place: (u64, u64), before: Covered) -> io::Result<Self> {
        let (offset, stored) = place;
        let end = stored.checked_sub(FOOTER as u64).ok_or_else(damaged)?;
        let mut footer = [0; FOOTER];
        source.read(&mut footer, offset + end)?;
        let mut footer = unseal(&footer)?;
        let mut number = || crate::read_bytes(&mut footer).map(u64::from_le_bytes);
        let [first, games] = [number()?, number()?];
        let location = Location {
            games: number()?,
            move_index: number()?,
            annotations: number()?,
        };
        let [values, values_length] = [number()?, number()?];
        let [years_offset, values_offset, directory_offset] = [number()?, number()?, number()?];
        let buckets = number()?;
        let mut checksum = || crate::read_bytes(&mut footer).map(u32::from_le_bytes);
        let [years_checksum, blocks_checksum, buckets_checksum] =
            [checksum()?, checksum()?, checksum()?];
        let lists = ListTables::read(&mut footer)?;
        let blocks = games.div_ceil(BLOCK_GAMES) + 1;
        let directories = blocks
            .checked_add(buckets)
            .and_then(|count| count.checked_mul(8));
        let offsets = values
            .checked_sub(before.values)
            .ok_or_else(damaged)?
            .div_ceil(VALUE_STRIDE);
        let offsets = sealed_offsets(offsets);
        if first != before.games
            || games == 0
            || u32::try_from(games).is_err()
            || !buckets.is_power_of_two()
            || buckets < PARTITIONS as u64
            || values_offset
                .checked_add(offsets)
                .is_none_or(|end| end > directory_offset)
            || directories.and_then(|length| directory_offset.checked_add(length)) != Some(end)
        {
            return Err(damaged());
        }
        let directories = usize::try_from(end - directory_offset).map_err(|_| damaged())?;
        let mut bytes = vec![0; directories];
        source.read(&mut bytes, offset + directory_offset)?;
        let blocks = usize::try_from(blocks).map_err(|_| damaged())?;
        let (blocks, buckets) = bytes.split_at(blocks * 8);
        if crc32fast::hash(blocks) != blocks_checksum
            || crc32fast::hash(buckets) != buckets_checksum
        {
            return Err(damaged());
        }
        let numbers = |bytes: &[u8]| {
            let (numbers, _) = bytes.as_chunks();
            let numbers = numbers.iter().map(|number| u64::from_le_bytes(*number));
            numbers.collect::<Vec<_>>()
        };
        Ok(Self {
            source,
            offset,
            length: directory_offset,
            before,
            covered: Covered {
                games: first.checked_add(games).ok_or_else(damaged)?,
                location,
                values,
                values_length,
            },
            blocks: numbers(blocks),
            buckets: numbers(buckets),
            years: OnceLock::new(),
            years_offset,
            years_checksum,
            lists,
            values_offset,
        })
    }

    /// Reads every region and finds damage. The directories were verified when it was opened.
    pub(super) fn verify(&self) -> io::Result<()> {
        let mut every_game = self.select(&Filter::default())?;
        self.visit_rows(&every_game, &|(), _| (), &mut |()| ())?;
        self.years()?;
        self.verify_lists(&mut every_game)?;
        let blocks = self.values().div_ceil(VALUE_STRIDE);
        for block in (0..blocks).step_by(GROUP) {
            self.value_offset(block)?;
        }
        self.verify_positions(self.values_offset + sealed_offsets(blocks))
    }

    /// Reads the lists and buckets, which start at this offset, in their order in the file.
    fn verify_positions(&self, start: u64) -> io::Result<()> {
        const BUCKETS: usize = 512;
        let end = |place: u64| (place >> 24).checked_add(place & 0xff_ffff);
        let runs: Vec<_> = self.buckets.chunks(BUCKETS).collect();
        in_order(
            runs.len(),
            |run| {
                let mut offset = match run.checked_sub(1) {
                    Some(before) => end(runs[before][BUCKETS - 1]).ok_or_else(damaged)?,
                    None => start,
                };
                for &place in runs[run] {
                    let end = end(place).ok_or_else(damaged)?;
                    let length = end.checked_sub(offset).ok_or_else(damaged)?;
                    let length = usize::try_from(length).map_err(|_| damaged())?;
                    let bytes = self.bytes(offset, length)?;
                    let lists = (place >> 24).checked_sub(offset).ok_or_else(damaged)?;
                    let lists = usize::try_from(lists).map_err(|_| damaged())?;
                    let (lists, bucket) = bytes.split_at_checked(lists).ok_or_else(damaged)?;
                    self.verify_stored_lists(lists)?;
                    unseal(bucket)?;
                    offset = end;
                }
                if run + 1 == runs.len() && offset != self.length {
                    return Err(damaged());
                }
                Ok(())
            },
            Ok,
        )
    }

    fn verify_stored_lists(&self, mut lists: &[u8]) -> io::Result<()> {
        let width = number_bytes(self.games()) + 2;
        while !lists.is_empty() {
            let (head, after) = lists
                .split_at_checked(head_length(lists)?)
                .ok_or_else(damaged)?;
            let mut counted = &unseal(head)?[10..];
            let count = u32::from_le_bytes(crate::read_bytes(&mut counted)?);
            let count = usize::try_from(count).map_err(|_| damaged())?;
            let length = count * width + count.div_ceil(GROUP) * 4;
            let (games, rest) = after.split_at_checked(length).ok_or_else(damaged)?;
            for group in games.chunks(GROUP * width + 4) {
                unseal(group)?;
            }
            lists = rest;
        }
        Ok(())
    }

    /// The number of games that this index covers.
    pub(super) fn games(&self) -> u64 {
        self.covered.games - self.before.games
    }

    /// The part of these ascending game numbers, which count from one, that this index covers.
    pub(super) fn covers<'a>(&self, numbers: &'a [u64]) -> &'a [u64] {
        let start = numbers.partition_point(|number| *number <= self.before.games);
        let end = numbers.partition_point(|number| *number <= self.covered.games);
        &numbers[start..end]
    }

    pub(super) fn bytes(&self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        if self
            .length
            .checked_sub(offset)
            .is_none_or(|left| left < length as u64)
        {
            return Err(damaged());
        }
        let mut bytes = vec![0; length];
        self.source.read(&mut bytes, self.offset + offset)?;
        Ok(bytes)
    }

    /// Reads a block of cards. Its number counts from the first game of this index.
    fn block(&self, block: u64) -> io::Result<Vec<u8>> {
        let block = usize::try_from(block).map_err(|_| damaged())?;
        let [start, end] = self
            .blocks
            .get(block..)
            .and_then(|blocks| blocks.first_chunk::<2>())
            .ok_or_else(damaged)?;
        let length = end.checked_sub(*start).ok_or_else(damaged)?;
        self.bytes(*start, usize::try_from(length).map_err(|_| damaged())?)
    }

    pub(super) fn cards(&self, games: &[u64]) -> io::Result<Vec<Card>> {
        let block = |game: &u64| (game - self.before.games) / BLOCK_GAMES;
        let blocks: Vec<_> = games.chunk_by(|a, b| block(a) == block(b)).collect();
        let cards = read_together(&blocks, |games| self.block_cards(games))?;
        Ok(cards.into_iter().flatten().collect())
    }

    fn block_cards(&self, games: &[u64]) -> io::Result<Vec<Card>> {
        let block = (games[0] - self.before.games) / BLOCK_GAMES;
        let bytes = self.block(block)?;
        let first = self.before.games + block * BLOCK_GAMES;
        let mut stored = StoredCards::new(unseal(&bytes)?, first)?;
        let mut cards = Vec::with_capacity(games.len());
        for &wanted in games {
            while stored.next < wanted {
                stored.read()?;
            }
            let move_index = stored.move_index;
            stored.read()?;
            let mut row = PgnGameRow::default();
            let result = stored.copy_to(&mut row)?;
            cards.push(Card {
                row,
                result,
                move_index,
                moves: stored.moves,
                set_up: stored.set_up,
            });
        }
        Ok(cards)
    }

    /// Runs this work for the rows of adjacent games on several cores and hands over the results
    /// in the order of the games.
    pub(super) fn visit_rows<T: Default + Send>(
        &self,
        selection: &Selection,
        visit: &(impl Fn(&mut T, &PgnGameRow) + Sync),
        take: &mut impl FnMut(T),
    ) -> io::Result<()> {
        const BLOCKS: usize = 512;
        let blocks = self.blocks.len() - 1;
        let is_selected = |block: &usize| selection.has_block(block * CARDS);
        // Starting a thread takes time, so runs without a selected block get none.
        let runs = (0..blocks).step_by(BLOCKS).filter_map(|first| {
            let mut selected = (first..blocks.min(first + BLOCKS)).filter(is_selected);
            let first = selected.next()?;
            Some((first, selected.next_back().unwrap_or(first)))
        });
        let runs: Vec<_> = runs.collect();
        in_order(
            runs.len(),
            |run| {
                let (first, last) = runs[run];
                let blocks = &self.blocks[first..=last + 1];
                let length = blocks[blocks.len() - 1].checked_sub(blocks[0]);
                let length = length.and_then(|length| usize::try_from(length).ok());
                let bytes = self.bytes(blocks[0], length.ok_or_else(damaged)?)?;
                let mut bytes = bytes.as_slice();
                let mut visited = T::default();
                let mut row = PgnGameRow::default();
                for (block, ends) in (first..).zip(blocks.windows(2)) {
                    let length = ends[1].checked_sub(ends[0]);
                    let length = length.and_then(|length| usize::try_from(length).ok());
                    let (block_bytes, rest) = length
                        .and_then(|length| bytes.split_at_checked(length))
                        .ok_or_else(damaged)?;
                    bytes = rest;
                    if !is_selected(&block) {
                        continue;
                    }
                    let games = self.before.games + block as u64 * BLOCK_GAMES;
                    let mut stored = StoredCards::new(unseal(block_bytes)?, games)?;
                    for game in block * CARDS.. {
                        if stored.next == self.covered.games.min(games + BLOCK_GAMES) {
                            break;
                        }
                        stored.read()?;
                        if selection.contains(game) {
                            stored.copy_to(&mut row)?;
                            visit(&mut visited, &row);
                        }
                    }
                }
                Ok(visited)
            },
            |visited| {
                take(visited);
                Ok(())
            },
        )
    }

    fn value(&self, database: &Database, number: u64) -> io::Result<String> {
        let number = number - self.before.values;
        let block = number / VALUE_STRIDE;
        let start = self.value_offset(block)?;
        let end = if (block + 1) * VALUE_STRIDE < self.values() {
            self.value_offset(block + 1)?
        } else {
            self.covered.values_length
        };
        let length = end.checked_sub(start).ok_or_else(damaged)?;
        let bytes = database.reader(VALUES, start)?.read_vec(length)?;
        let mut rest = bytes.as_slice();
        let mut value = rest;
        for _ in 0..=number % VALUE_STRIDE {
            let length = read_number(&mut rest)?;
            let length = usize::try_from(length).map_err(|_| damaged())?;
            (value, rest) = rest.split_at_checked(length).ok_or_else(damaged)?;
        }
        String::from_utf8(value.to_vec()).map_err(|_| damaged())
    }

    /// The number of tag values that this index covers.
    fn values(&self) -> u64 {
        self.covered.values - self.before.values
    }

    fn value_offset(&self, block: u64) -> io::Result<u64> {
        const NUMBERS: u64 = GROUP as u64;
        let blocks = self.values().div_ceil(VALUE_STRIDE);
        let first = block - block % NUMBERS;
        let count = usize::try_from(NUMBERS.min(blocks - first)).map_err(|_| damaged())?;
        let offset = self.values_offset + first / NUMBERS * (NUMBERS * 8 + 4);
        let group = self.bytes(offset, count * 8 + 4)?;
        let (offsets, _) = unseal(&group)?.as_chunks();
        let index = usize::try_from(block - first).map_err(|_| damaged())?;
        Ok(u64::from_le_bytes(offsets[index]))
    }

    /// The year and result of every game.
    pub(super) fn years(&self) -> io::Result<&[u16]> {
        if let Some(years) = self.years.get() {
            return Ok(years);
        }
        let length = usize::try_from(self.games() * 2).map_err(|_| damaged())?;
        let bytes = self.bytes(self.years_offset, length)?;
        if crc32fast::hash(&bytes) != self.years_checksum {
            return Err(damaged());
        }
        let (years, _) = bytes.as_chunks();
        let years = years.iter().map(|year| u16::from_le_bytes(*year)).collect();
        Ok(self.years.get_or_init(|| years))
    }

    pub(super) fn find(&self, target: &Chess) -> io::Result<Games> {
        let key = Key::new(target);
        let bits = self.buckets.len().ilog2();
        let place = self.buckets[key.bucket(bits)?];
        let start = place >> 24;
        let length = usize::try_from(place & 0xff_ffff).map_err(|_| damaged())?;
        let bucket = self.bytes(start, length)?;
        let mut bucket = unseal(&bucket)?;
        let tag = key.tag(bits);
        for _ in 0..u16::from_le_bytes(crate::read_bytes(&mut bucket)?) {
            let [first, second, distance @ ..] = crate::read_bytes::<7>(&mut bucket)?;
            if [first, second] == tag {
                let list = start
                    .checked_sub(read_fixed(&distance))
                    .ok_or_else(damaged)?;
                if let Some(list) = self.list(key, list)? {
                    return Ok(Games::Common(list));
                }
            }
        }
        let width = 2 + number_bytes(self.games());
        let rare = bucket.len() / width;
        // Positions are ordered by the bits that follow those of the bucket.
        let mut low = 0;
        let mut high = rare;
        while low < high {
            let middle = low.midpoint(high);
            if bucket[middle * width..][..2] < tag[..] {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        let mut candidates: Vec<_> = bucket[low * width..]
            .chunks_exact(width)
            .take_while(|entry| entry[..2] == tag)
            .map(|entry| self.before.games + read_fixed(&entry[2..]))
            .collect();
        // Another position can have the same tag.
        candidates.sort_unstable();
        candidates.dedup();
        Ok(Games::Candidates(candidates))
    }

    /// The games to replay for a position, in ascending order.
    pub(super) fn games_with(&self, target: &Chess) -> io::Result<Vec<u64>> {
        let mut games = Vec::new();
        match self.find(target)? {
            Games::Candidates(candidates) => games = candidates,
            Games::Common(list) => self.visit_all(&list, |game| games.push(game.number))?,
        }
        Ok(games)
    }

    /// Reads the list at this offset, or none if it belongs to another position.
    fn list(&self, key: Key, offset: u64) -> io::Result<Option<List>> {
        let available = usize::try_from(self.length.saturating_sub(offset)).unwrap_or(usize::MAX);
        let mut start = self.bytes(offset, available.min(LIST_START))?;
        let length = head_length(&start)?;
        let moves = (length - 20) / LIST_COUNTS;
        let mut head = unseal(start.get(..length).ok_or_else(damaged)?)?;
        if crate::read_bytes(&mut head)? != key.bytes() {
            return Ok(None);
        }
        let count = u32::from_le_bytes(crate::read_bytes(&mut head)?);
        let count = usize::try_from(count).map_err(|_| damaged())?;
        head = &head[2..];
        let mut codes = Vec::with_capacity(moves);
        let mut counts = Vec::with_capacity(moves);
        for _ in 0..moves {
            let next = u16::from_le_bytes(crate::read_bytes(&mut head)?);
            codes.push((next != LINE_END).then_some(next));
            let mut row = [0; 4];
            for count in &mut row {
                *count = usize::try_from(u32::from_le_bytes(crate::read_bytes(&mut head)?))
                    .map_err(|_| damaged())?;
            }
            counts.push(row);
        }
        start.drain(..length);
        Ok(Some(List {
            count,
            moves: codes,
            counts,
            games: offset + length as u64,
            start,
        }))
    }

    /// Counts the next moves of a list, in several runs if only some years count.
    pub(super) fn runs(
        &self,
        list: &List,
        years: Option<&RangeInclusive<u16>>,
    ) -> io::Result<Vec<Run>> {
        let Some(years) = years else {
            return Ok(vec![Run {
                ranks: 0..list.count,
                counts: list.counts.clone(),
            }]);
        };
        let packed = self.years()?;
        let ranks: Vec<_> = (0..list.count).step_by(SCAN).collect();
        read_together(&ranks, |&rank| {
            let mut counts = vec![[0; 4]; list.moves.len()];
            self.visit_listed(list, rank, SCAN, |game| {
                if let Some(result) = result_within(packed, game.number - self.before.games, years)?
                {
                    add_result(&mut counts[game.next], result);
                }
                Ok(())
            })?;
            Ok(Run {
                ranks: rank..list.count.min(rank + SCAN),
                counts,
            })
        })
    }

    /// The games at these ranks among those that match the years and, if any, the next moves.
    /// The `hidden` numbers, in ascending order, have no rank.
    pub(super) fn page(
        &self,
        list: &List,
        runs: &[Run],
        selected: Option<&[bool]>,
        years: Option<&RangeInclusive<u16>>,
        hidden: &[u64],
        wanted: Range<usize>,
    ) -> io::Result<Vec<ListedGame>> {
        let mut page = Vec::with_capacity(wanted.len());
        if wanted.start >= list.count {
            return Ok(page);
        }
        if selected.is_none() && years.is_none() && hidden.is_empty() {
            self.visit_listed(list, wanted.start, wanted.len(), |game| {
                if page.len() < wanted.len() {
                    page.push(game);
                }
                Ok(())
            })?;
            return Ok(page);
        }
        let years = years
            .map(|years| self.years().map(|packed| (packed, years)))
            .transpose()?;
        let mut rank = 0;
        for run in runs {
            let end = rank + run.matching(selected);
            if hidden.is_empty() && end <= wanted.start {
                rank = end;
                continue;
            }
            for start in run.ranks.clone().step_by(SCAN) {
                if rank == end || rank >= wanted.end {
                    break;
                }
                self.visit_listed(list, start, SCAN, |game| {
                    if selected.is_some_and(|selected| !selected[game.next]) {
                        return Ok(());
                    }
                    if let Some((packed, years)) = years
                        && result_within(packed, game.number - self.before.games, years)?.is_none()
                    {
                        return Ok(());
                    }
                    if hidden.binary_search(&(game.number + 1)).is_ok() {
                        return Ok(());
                    }
                    if wanted.contains(&rank) {
                        page.push(game);
                    }
                    rank += 1;
                    Ok(())
                })?;
            }
        }
        Ok(page)
    }

    /// Visits every game of a list in ascending order.
    pub(super) fn visit_all(
        &self,
        list: &List,
        mut visit: impl FnMut(ListedGame),
    ) -> io::Result<()> {
        for rank in (0..list.count).step_by(SCAN) {
            self.visit_listed(list, rank, SCAN, |game| {
                visit(game);
                Ok(())
            })?;
        }
        Ok(())
    }

    /// Visits about as many games of a list as wanted, from this rank to the end of a group.
    fn visit_listed(
        &self,
        list: &List,
        rank: usize,
        wanted: usize,
        mut visit: impl FnMut(ListedGame) -> io::Result<()>,
    ) -> io::Result<()> {
        let width = number_bytes(self.games()) + 2;
        let sealed = GROUP * width + 4;
        let skipped = rank / GROUP;
        let first = skipped * GROUP;
        let end = ((rank + wanted).div_ceil(GROUP) * GROUP).min(list.count);
        let count = end.checked_sub(first).ok_or_else(damaged)?;
        let offset = skipped * sealed;
        let length = count * width + count.div_ceil(GROUP) * 4;
        let read;
        let bytes = if let Some(bytes) = list.start.get(offset..offset + length) {
            bytes
        } else {
            read = self.bytes(list.games + offset as u64, length)?;
            read.as_slice()
        };
        let mut before = rank - first;
        for group in bytes.chunks(sealed) {
            for entry in unseal(group)?.chunks_exact(width).skip(before) {
                let [ply, next] = [entry[width - 2], entry[width - 1]];
                let next = usize::from(next);
                if next >= list.moves.len() {
                    return Err(damaged());
                }
                visit(ListedGame {
                    number: self.before.games + read_fixed(&entry[..width - 2]),
                    ply: (ply != u8::MAX).then_some(usize::from(ply)),
                    next,
                })?;
            }
            before = 0;
        }
        Ok(())
    }
}

/// The cards of one block, read one after the other.
struct StoredCards<'a> {
    input: &'a [u8],
    /// The game that the next card belongs to, and where the collection holds it.
    next: u64,
    move_index: u64,
    /// Where the first game of the block lies in its part.
    games: u64,
    /// The last card that was read.
    flags: u8,
    moves: u64,
    set_up: Option<u64>,
    texts: [&'a [u8]; 7],
}

impl<'a> StoredCards<'a> {
    fn new(mut input: &'a [u8], first: u64) -> io::Result<Self> {
        let location = read_location(&mut input)?;
        Ok(Self {
            input,
            next: first,
            move_index: location.move_index,
            games: location.games,
            flags: 0,
            moves: 0,
            set_up: None,
            texts: [&[]; 7],
        })
    }

    fn has_text(&self, index: usize) -> bool {
        index < 4 || self.flags & (1 << (index - 1)) != 0
    }

    fn read(&mut self) -> io::Result<()> {
        [self.flags] = crate::read_bytes(&mut self.input)?;
        self.moves = read_number(&mut self.input)?;
        self.set_up = if self.flags & 4 != 0 {
            let distance = read_number(&mut self.input)?;
            Some(self.games.checked_add(distance).ok_or_else(damaged)?)
        } else {
            None
        };
        for index in 0..self.texts.len() {
            if !self.has_text(index) {
                continue;
            }
            let length = usize::try_from(read_number(&mut self.input)?).map_err(|_| damaged())?;
            if let Some(length) = length.checked_sub(1) {
                (self.texts[index], self.input) =
                    self.input.split_at_checked(length).ok_or_else(damaged)?;
            }
        }
        self.next += 1;
        self.move_index = self
            .move_index
            .checked_add(self.moves)
            .ok_or_else(damaged)?;
        Ok(())
    }

    /// Reuses the memory of the row, which holds the card of another game.
    fn copy_to(&self, row: &mut PgnGameRow) -> io::Result<Outcome> {
        let result = result_from_code(self.flags & 3)?;
        row.number = self.next;
        for (index, text) in [
            (0, &mut row.white),
            (1, &mut row.black),
            (2, &mut row.date),
            (3, &mut row.event),
        ] {
            replace_text(text, self.texts[index])?;
        }
        row.result.clear();
        row.result.push_str(result.as_str());
        for (index, text) in [
            (4, &mut row.eco),
            (5, &mut row.white_elo),
            (6, &mut row.black_elo),
        ] {
            if self.has_text(index) {
                replace_text(text.get_or_insert_default(), self.texts[index])?;
            } else {
                *text = None;
            }
        }
        Ok(result)
    }
}

/// Neighbours often share a text, which then needs neither a check nor a copy.
fn replace_text(text: &mut String, bytes: &[u8]) -> io::Result<()> {
    if text.as_bytes() != bytes {
        text.clear();
        text.push_str(str::from_utf8(bytes).map_err(|_| damaged())?);
    }
    Ok(())
}

fn read_location(input: &mut &[u8]) -> io::Result<Location> {
    let mut number = || crate::read_bytes(input).map(u64::from_le_bytes);
    Ok(Location {
        games: number()?,
        move_index: number()?,
        annotations: number()?,
    })
}

fn location_bytes(location: Location) -> [[u8; 8]; 3] {
    [location.games, location.move_index, location.annotations].map(u64::to_le_bytes)
}

/// The stored code of the result, unless the game was played in other years.
fn result_within(
    packed: &[u16],
    game: u64,
    years: &RangeInclusive<u16>,
) -> io::Result<Option<usize>> {
    let packed = usize::try_from(game)
        .ok()
        .and_then(|game| packed.get(game))
        .ok_or_else(damaged)?;
    let year = packed & UNKNOWN_YEAR;
    Ok((year != UNKNOWN_YEAR && years.contains(&year)).then_some(usize::from(packed >> 14)))
}

/// Counts one more game with the stored code of its result.
fn add_result(counts: &mut [usize; 4], result: usize) {
    counts[0] += 1;
    if result != 0 {
        counts[result] += 1;
    }
}

#[cfg(test)]
mod tests {
    use std::error::Error;
    use std::num::{NonZeroU64, NonZeroUsize};
    use std::sync::atomic::Ordering;
    use std::{env, process, slice};

    use zobrist_core::game::{Game, GameBuilder, Tag};

    use super::*;
    use crate::{DatabaseWriter, GameColumn, GameQuery, append_database_game};

    #[test]
    fn a_search_with_an_index_leaves_the_other_games_alone() -> Result<(), Box<dyn Error>> {
        let name = format!("zobrist-index-reads-{}", process::id());
        let directory = StagingDirectory::beside(&env::temp_dir().join(name))?;
        let path = directory.0.join("games");
        let play = |moves: &str| -> Result<GameBuilder, Box<dyn Error>> {
            let mut game = GameBuilder::new(Vec::new(), Chess::new());
            for san in moves.split_whitespace() {
                game.play(san.parse()?).map_err(|_| "Illegal move")?;
            }
            Ok(game)
        };
        let shuffle = "Nf3 Nf6 Ng1 Ng8 ".repeat(20);
        let common = play(&shuffle)?.finish(Outcome::Unknown);
        let rare = play(&format!("a3 h6 {shuffle}"))?.finish(Outcome::Unknown);
        let mut writer = DatabaseWriter::create(&path)?;
        for number in 0..2000 {
            writer.push(if number % 700 == 699 { &rare } else { &common })?;
        }
        for number in 0..200 {
            let tag = Tag {
                name: "Site".to_owned(),
                value: format!("{number:02000}"),
            };
            writer.push(&GameBuilder::new(vec![tag], Chess::new()).finish(Outcome::Unknown))?;
        }
        writer.finish()?;

        let database = Database::open(&path)?;
        let [_, moves, _, _, values] = database.state.lengths();
        assert!(moves > 300_000 && values > 400_000);
        let mut before = 0;
        let mut read = || {
            let bytes = database.source.bytes_read.load(Ordering::Relaxed);
            bytes - std::mem::replace(&mut before, bytes)
        };
        let search = |sources: &[Database], moves: &str| -> Result<usize, Box<dyn Error>> {
            let target = play(moves)?.position().clone();
            let page = NonZeroUsize::MIN;
            Ok(Database::compare_position(sources, &target, None, None, page)?.total)
        };

        let opened = read();
        assert!(opened < 20_000, "{opened} bytes read");
        assert_eq!(search(slice::from_ref(&database), "Nf3 Nf6")?, 1998);
        let common = read();
        assert!(common < 30_000, "{common} bytes read");
        let query = GameQuery {
            results: vec!["*".to_owned()],
            sort: GameColumn::Date,
            ..GameQuery::default()
        };
        let page = Some(NonZeroUsize::MIN);
        assert_eq!(database.clone().query(&query, page)?.total, 2200);
        let list = database.clone().query(&GameQuery::default(), page)?;
        assert_eq!(list.rows.len(), 100);
        let listed = read();
        assert!(listed < 40_000, "{listed} bytes read");

        // The parts are read in checked blocks of 16 KiB. One group of tag values has 32 of
        // 2,000 bytes.
        let site = format!("{:02000}", 77);
        let game = database.clone().game(NonZeroU64::new(2078).unwrap())?;
        assert_eq!(game.unwrap().tags()[0].value, site);
        let one = read();
        assert!(one < 200_000, "{one} bytes read");
        // The two games hold 328 bytes of moves.
        assert_eq!(search(slice::from_ref(&database), "a3 h6")?, 2);
        let alone = read();
        assert!(alone < 60_000, "{alone} bytes read");
        assert_eq!(search(&[database.clone(), database.clone()], "a3 h6")?, 4);
        let together = read();
        assert!(together < 200_000, "{together} bytes read");
        Ok(())
    }

    #[test]
    fn a_list_by_year_or_result_reads_only_the_rows_it_may_show() -> Result<(), Box<dyn Error>> {
        const GAMES: u64 = 40_000;
        let name = format!("zobrist-index-years-{}", process::id());
        let directory = StagingDirectory::beside(&env::temp_dir().join(name))?;
        let mut writer = DatabaseWriter::create(&directory.0.join("games"))?;
        for number in 0..GAMES {
            let tag = |name: &str, value: String| Tag {
                name: name.to_owned(),
                value,
            };
            let tags = vec![
                tag("White", format!("White {number:0100}")),
                tag("Date", format!("{}.01.01", 1900 + number / 400)),
            ];
            let result = if number % 1000 == 7 {
                result_from_code(3)?
            } else {
                Outcome::Unknown
            };
            writer.push(&GameBuilder::new(tags, Chess::new()).finish(result))?;
        }
        writer.finish()?;
        let mut database = Database::open(&directory.0.join("games"))?;
        // The first list also reads the years and results.
        for (sort, descending, years, results, total, first) in [
            (
                GameColumn::Number,
                false,
                Some(1950..=1951),
                vec![],
                800,
                20_001,
            ),
            (
                GameColumn::Number,
                true,
                Some(1950..=1951),
                vec![],
                800,
                20_800,
            ),
            (
                GameColumn::White,
                true,
                Some(1950..=1951),
                vec![],
                800,
                20_800,
            ),
            (GameColumn::White, true, None, vec![], 40_000, 40_000),
            (GameColumn::Event, false, None, vec![], 40_000, 1),
            (GameColumn::Date, true, None, vec![], 40_000, 39_601),
            (GameColumn::Date, false, None, vec![], 40_000, 1),
            (GameColumn::Result, true, None, vec![], 40_000, 8),
            (GameColumn::Result, false, None, vec![], 40_000, 1),
            (
                GameColumn::Number,
                false,
                None,
                vec!["1/2-1/2".to_owned()],
                40,
                8,
            ),
        ] {
            let before = database.source.bytes_read.load(Ordering::Relaxed);
            let query = GameQuery {
                years,
                results,
                sort,
                descending,
                ..GameQuery::default()
            };
            let list = database.query(&query, Some(NonZeroUsize::MIN))?;
            assert_eq!(list.total, total, "{query:?}");
            assert_eq!(list.rows[0].number, first, "{query:?}");
            let read = database.source.bytes_read.load(Ordering::Relaxed) - before;
            assert!(read < 400_000, "{query:?}: {read} bytes read");
        }
        Ok(())
    }

    /// Stores games with an index and reads both back, with the place of the index in the file.
    fn indexed(path: &Path, games: &[Game]) -> Result<(Database, usize), Box<dyn Error>> {
        let mut writer = DatabaseWriter::create(path)?;
        for game in games {
            writer.push(game)?;
        }
        writer.finish()?;
        let database = Database::open(path)?;
        let start = usize::try_from(database.state.indexes[0].0)?;
        Ok((database, start))
    }

    fn only(database: &Database) -> Result<&IndexPiece, Box<dyn Error>> {
        let index = database.index.as_ref().ok_or("No index")?;
        assert_eq!(index.pieces.len(), 1);
        Ok(&index.pieces[0])
    }

    #[test]
    fn lengths_in_an_index_are_checked_before_memory_is_set_aside() -> Result<(), Box<dyn Error>> {
        let name = format!("zobrist-index-lengths-{}", process::id());
        let directory = StagingDirectory::beside(&env::temp_dir().join(name))?;
        let path = directory.0.join("games");
        let tag = |name: &str, value: &str| Tag {
            name: name.to_owned(),
            value: value.to_owned(),
        };
        let mut tags = vec![tag("White", "Anderssen, Adolf")];
        // One more tag value than the first entry of their table covers.
        tags.extend((0..VALUE_STRIDE).map(|number| tag("Note", &number.to_string())));
        let mut game = GameBuilder::new(tags, Chess::new());
        game.play("a3".parse()?).map_err(|_| "Illegal move")?;
        let target = game.position().clone();
        let game = game.finish(Outcome::Unknown);
        let mut games =
            vec![GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown); 128];
        games[0] = game.clone();
        let (stored, start) = indexed(&path, &games)?;
        let index = only(&stored)?;
        let sound = fs::read(&path)?;
        let changed = |from: usize, to: usize, change: &dyn Fn(&mut [u8])| {
            let mut bytes = sound.clone();
            let (from, to) = (start + from, start + to);
            change(&mut bytes[from..to]);
            let checksum = crc32fast::hash(&bytes[from..to]).to_le_bytes();
            bytes[to..to + 4].copy_from_slice(&checksum);
            fs::write(&path, bytes)?;
            Database::open(&path)
        };

        // The card starts behind three offsets with its flags and its number of moves, which here
        // takes in the start of the name. The nine bytes left of it follow as the name.
        let card = usize::try_from(index.blocks[0])?;
        let next = usize::try_from(index.blocks[1])? - 4;
        let database = changed(card, next, &|block| {
            block[25..33].copy_from_slice(&[0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]);
            block[33] = 10;
        })?;
        only(&database)?;
        let page = NonZeroUsize::MIN;
        let sources = slice::from_ref(&database);
        let found = Database::compare_position(sources, &target, None, None, page)?;
        assert_eq!(found.total, 1);
        assert_eq!(found.rows[0].row.white, "Anderssen, Adolf");

        // The second entry of the table of tag values says where the first 32 of them end.
        let values = usize::try_from(index.values_offset)?;
        let mut database = changed(values, values + 16, &|table| {
            table[8..].copy_from_slice(&(1_u64 << 50).to_le_bytes());
        })?;
        only(&database)?;
        assert_eq!(database.game(NonZeroU64::MIN)?.ok_or("No game")?, game);

        // The footer holds the number of tag values. The table has two entries.
        let end = usize::try_from(stored.state.indexes[0].1)?;
        let mut database = changed(end - FOOTER, end - 4, &|footer| {
            footer[40..48].copy_from_slice(&u64::MAX.to_le_bytes());
        })?;
        assert!(database.index.is_none());
        assert_eq!(database.game(NonZeroU64::MIN)?.ok_or("No game")?, game);
        Ok(())
    }

    #[test]
    fn a_list_of_games_out_of_order_is_still_searched() -> Result<(), Box<dyn Error>> {
        const GAMES: usize = 4 * COMMON_GAMES;
        let name = format!("zobrist-index-order-{}", process::id());
        let directory = StagingDirectory::beside(&env::temp_dir().join(name))?;
        let path = directory.0.join("games");
        let game = GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown);
        let (database, start) = indexed(&path, &vec![game; GAMES])?;
        let Games::Common(list) = only(&database)?.find(&Chess::new())? else {
            return Err("No list".into());
        };
        let mut bytes = fs::read(&path)?;
        let start = start + usize::try_from(list.games)?;
        let end = start + GAMES * 5;
        // Swap the numbers of the first and the last game.
        for byte in 0..3 {
            bytes.swap(start + byte, end - 5 + byte);
        }
        let checksum = crc32fast::hash(&bytes[start..end]).to_le_bytes();
        bytes[end..end + 4].copy_from_slice(&checksum);
        fs::write(&path, bytes)?;
        let database = Database::open(&path)?;
        only(&database)?;
        // Two sources make the search replay the games of the list one after the other.
        let sources = [database.clone(), database.clone()];
        let page = NonZeroUsize::MIN;
        let found = Database::compare_position(&sources, &Chess::new(), None, None, page)?;
        assert_eq!(found.total, 2 * GAMES);
        Ok(())
    }

    #[test]
    fn added_games_leave_the_other_tag_values_alone() -> Result<(), Box<dyn Error>> {
        let name = format!("zobrist-index-added-{}", process::id());
        let directory = StagingDirectory::beside(&env::temp_dir().join(name))?;
        let path = directory.0.join("games");
        let game = |site: String| {
            let name = "Site".to_owned();
            GameBuilder::new(vec![Tag { name, value: site }], Chess::new()).finish(Outcome::Unknown)
        };
        let mut writer = DatabaseWriter::create(&path)?;
        for number in 0..200 {
            writer.push(&game(format!("{number:02000}")))?;
        }
        writer.finish()?;
        append_database_game(&path, &game("Added".to_owned()))?;

        let mut database = Database::open(&path)?;
        assert!(database.state.lengths()[VALUES] > 400_000);
        let added = database.game(NonZeroU64::new(201).unwrap())?;
        assert_eq!(added.unwrap().tags()[0].value, "Added");
        let read = database.source.bytes_read.load(Ordering::Relaxed);
        assert!(read < 60_000, "{read} bytes read");
        Ok(())
    }

    #[test]
    fn indexes_of_added_games_grow_together() -> Result<(), Box<dyn Error>> {
        let name = format!("zobrist-index-pieces-{}", process::id());
        let directory = StagingDirectory::beside(&env::temp_dir().join(name))?;
        let path = directory.0.join("games");
        let game = GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown);
        indexed(&path, &vec![game.clone(); 1000])?;
        let mut pieces = Vec::new();
        for _ in 0..700 {
            append_database_game(&path, &game)?;
            let database = Database::open(&path)?;
            let index = database.index.as_ref().ok_or("No index")?;
            let games: Vec<_> = index.pieces.iter().map(IndexPiece::games).collect();
            if pieces.last() != Some(&games) {
                pieces.push(games);
            }
        }
        // An index takes in those before it that cover at most twice as many games.
        let expected: [&[u64]; 6] = [
            &[1000],
            &[1000, 128],
            &[1000, 256],
            &[1000, 384],
            &[1000, 384, 128],
            &[1640],
        ];
        assert_eq!(pieces, expected);
        Ok(())
    }
}
