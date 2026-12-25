//! The parts of an index that filter and order game lists without reading the cards.
//!
//! The first two have a fixed width for each game, in groups of 16,384 games that are each
//! followed by their checksum.
//!
//! | Region | Content |
//! | --- | --- |
//! | Ratings | The ratings of White and Black as two `u16`, zero for a missing or unreadable one. |
//! | Codes | The place of the ECO code between A00 and E99 as a `u16`, or `0xffff`. |
//!
//! Then come White, Black, the date and the event. Each has three regions:
//!
//! | Region | Content |
//! | --- | --- |
//! | Texts | The distinct texts in ascending order of their bytes. For each the number of its games, the number of first bytes that it shares with the text before it, the number of its other bytes, and these. |
//! | Order | The games in the order of their texts and then of their numbers, in groups of 4,096 that are each followed by their checksum. A game is its distance from the game before it in the group, or from zero. The distance `d` is stored as the number `2d`, or `-2d - 1` if it is negative. |
//! | Groups | The `u64` offset of each group of the order, and of the end of the last one. |

use std::collections::HashMap;
use std::io;
use std::ops::Range;

use crate::codec::{damaged, read_number, write_number};
use crate::index_file::{IndexPiece, in_order, seal, too_large, unseal, write_table};
use crate::query::{Filter, HeaderRanges, pgn_eco, pgn_rating};
use crate::writer::Output;
use crate::{PgnGameRow, read_bytes};

/// White, Black, the date and the event.
pub(super) const COLUMNS: usize = 4;
pub(super) const WHITE: usize = 0;
pub(super) const BLACK: usize = 1;
pub(super) const DATE: usize = 2;
pub(super) const EVENT: usize = 3;

const NO_CODE: u16 = u16::MAX;
/// The games of a group of ratings or codes. Their bits fill whole words.
const GROUP_GAMES: usize = 16 * 1024;
const GROUP_WORDS: usize = GROUP_GAMES / 64;
/// The games of a group of an order.
const GROUP_RANKS: usize = 4096;

/// The distinct texts of a column, and which of them each game has.
#[derive(Default)]
struct Texts {
    known: HashMap<String, u32>,
    games: Vec<u32>,
}

impl Texts {
    fn add(&mut self, text: &str) -> io::Result<()> {
        let place = if let Some(place) = self.known.get(text) {
            *place
        } else {
            let place = u32::try_from(self.known.len()).map_err(|_| too_large())?;
            self.known.insert(text.to_owned(), place);
            place
        };
        self.games.push(place);
        Ok(())
    }

    fn append(&mut self, later: Self) -> io::Result<()> {
        let mut places = vec![0; later.known.len()];
        for (text, place) in later.known {
            let next = u32::try_from(self.known.len()).map_err(|_| too_large())?;
            places[place as usize] = *self.known.entry(text).or_insert(next);
        }
        let games = later.games.iter().map(|place| places[*place as usize]);
        self.games.extend(games);
        Ok(())
    }

    /// Writes the three regions. The offsets count from the start of the index.
    fn write(self, output: &mut Output, index_start: u64) -> io::Result<Column> {
        let mut texts = self.known.into_iter().collect::<Vec<_>>();
        texts.sort_unstable();
        let mut counts = vec![0_usize; texts.len()];
        for text in &self.games {
            counts[*text as usize] += 1;
        }
        let texts_offset = output.offset - index_start;
        let mut next = 0;
        let mut ranks = vec![0; texts.len()];
        let mut before = "";
        let rows = texts.iter().map(|(text, place)| {
            let games = counts[*place as usize];
            ranks[*place as usize] = next;
            next += games;
            let pairs = text.bytes().zip(before.bytes());
            let shared = pairs.take_while(|(byte, other)| byte == other).count();
            before = text;
            let mut row = Vec::with_capacity(text.len() + 4);
            write_number(&mut row, games as u64);
            write_number(&mut row, shared as u64);
            write_number(&mut row, (text.len() - shared) as u64);
            row.extend_from_slice(&text.as_bytes()[shared..]);
            row
        });
        let texts_checksum = write_table(output, rows)?;
        let mut order = vec![0; self.games.len()];
        for (game, text) in (0_u32..).zip(&self.games) {
            let rank = &mut ranks[*text as usize];
            order[*rank] = game;
            *rank += 1;
        }
        let order_offset = output.offset - index_start;
        let mut groups = Vec::with_capacity(order.len() / GROUP_RANKS + 2);
        let mut bytes = Vec::new();
        for games in order.chunks(GROUP_RANKS) {
            groups.push(output.offset - index_start);
            let mut before = 0;
            for game in games {
                let distance = i64::from(*game) - before;
                before = i64::from(*game);
                write_number(&mut bytes, (distance << 1 ^ distance >> 63).cast_unsigned());
            }
            seal(&mut bytes, 0);
            output.write(&bytes)?;
            bytes.clear();
        }
        groups.push(output.offset - index_start);
        let groups_offset = output.offset - index_start;
        let groups_checksum = write_table(output, groups.iter().map(|group| group.to_le_bytes()))?;
        Ok(Column {
            offsets: [texts_offset, order_offset, groups_offset],
            checksums: [texts_checksum, groups_checksum],
        })
    }
}

/// What the tables say about a run of games, before it is written.
#[derive(Default)]
pub(super) struct ListFields {
    ratings: Vec<[u16; 2]>,
    codes: Vec<u16>,
    columns: [Texts; COLUMNS],
}

impl ListFields {
    pub(super) fn add(&mut self, row: &PgnGameRow) -> io::Result<()> {
        let rating = |elo: &Option<String>| elo.as_deref().and_then(pgn_rating).unwrap_or(0);
        self.ratings
            .push([rating(&row.white_elo), rating(&row.black_elo)]);
        let code = row.eco.as_deref().and_then(pgn_eco);
        self.codes.push(code.unwrap_or(NO_CODE));
        let texts = [&row.white, &row.black, &row.date, &row.event];
        let mut columns = self.columns.iter_mut().zip(texts);
        columns.try_for_each(|(column, text)| column.add(text))
    }

    /// Adds the games that follow these.
    pub(super) fn append(&mut self, later: Self) -> io::Result<()> {
        self.ratings.extend(later.ratings);
        self.codes.extend(later.codes);
        let mut columns = self.columns.iter_mut().zip(later.columns);
        columns.try_for_each(|(column, later)| column.append(later))
    }

    pub(super) fn write(self, output: &mut Output, index_start: u64) -> io::Result<ListTables> {
        let mut tables = ListTables {
            ratings: output.offset - index_start,
            ..ListTables::default()
        };
        let ratings = self.ratings.iter().map(|[white, black]| {
            let ([a, b], [c, d]) = (white.to_le_bytes(), black.to_le_bytes());
            [a, b, c, d]
        });
        write_groups(output, ratings)?;
        tables.codes = output.offset - index_start;
        write_groups(output, self.codes.iter().map(|code| code.to_le_bytes()))?;
        for (stored, column) in tables.columns.iter_mut().zip(self.columns) {
            *stored = column.write(output, index_start)?;
        }
        Ok(tables)
    }
}

fn write_groups<const N: usize>(
    output: &mut Output,
    rows: impl Iterator<Item = [u8; N]>,
) -> io::Result<()> {
    let mut group = Vec::with_capacity(GROUP_GAMES * N + 4);
    for row in rows {
        group.extend_from_slice(&row);
        if group.len() == GROUP_GAMES * N {
            seal(&mut group, 0);
            output.write(&group)?;
            group.clear();
        }
    }
    if !group.is_empty() {
        seal(&mut group, 0);
        output.write(&group)?;
    }
    Ok(())
}

/// Where the texts, the order and the groups of a column lie. Each group of the order has its own
/// checksum, and the texts and the groups have one each.
#[derive(Clone, Copy, Debug, Default)]
struct Column {
    offsets: [u64; 3],
    checksums: [u32; 2],
}

/// Where the tables lie in an index.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct ListTables {
    ratings: u64,
    codes: u64,
    columns: [Column; COLUMNS],
}

impl ListTables {
    /// The bytes that the footer of an index holds for them.
    pub(super) const BYTES: usize = 2 * 8 + COLUMNS * (3 * 8 + 2 * 4);

    pub(super) fn write_to(&self, footer: &mut Vec<u8>) {
        for offset in [self.ratings, self.codes] {
            footer.extend_from_slice(&offset.to_le_bytes());
        }
        for column in &self.columns {
            for offset in column.offsets {
                footer.extend_from_slice(&offset.to_le_bytes());
            }
            for checksum in column.checksums {
                footer.extend_from_slice(&checksum.to_le_bytes());
            }
        }
    }

    pub(super) fn read(footer: &mut &[u8]) -> io::Result<Self> {
        let mut tables = Self {
            ratings: u64::from_le_bytes(read_bytes(footer)?),
            codes: u64::from_le_bytes(read_bytes(footer)?),
            ..Self::default()
        };
        for column in &mut tables.columns {
            for offset in &mut column.offsets {
                *offset = u64::from_le_bytes(read_bytes(footer)?);
            }
            for checksum in &mut column.checksums {
                *checksum = u32::from_le_bytes(read_bytes(footer)?);
            }
        }
        Ok(tables)
    }
}

/// Some of the games of an index, with a bit for each. They count from its first game.
pub(super) struct Selection {
    words: Vec<u64>,
    games: usize,
    pub count: usize,
}

impl Selection {
    fn none(games: usize) -> Self {
        Self {
            words: vec![0; games.div_ceil(64)],
            games,
            count: 0,
        }
    }

    pub(super) fn contains(&self, game: usize) -> bool {
        let word = self.words.get(game / 64);
        word.is_some_and(|word| word >> (game % 64) & 1 == 1)
    }

    /// Whether any of the 32 games from this one on is selected. It is the first of a block.
    pub(super) fn has_block(&self, first: usize) -> bool {
        let word = self.words.get(first / 64);
        word.is_some_and(|word| word >> (first % 64) & 0xffff_ffff != 0)
    }

    fn insert(&mut self, game: usize) {
        self.words[game / 64] |= 1 << (game % 64);
    }

    fn is_every_game(&self) -> bool {
        self.count == self.games
    }

    /// The selected games in ascending order.
    pub(super) fn games(&self) -> impl DoubleEndedIterator<Item = usize> + Clone + '_ {
        let words = self.words.iter().enumerate();
        words
            .filter(|(_, word)| **word != 0)
            .flat_map(|(index, word)| {
                let bits = (0..64).filter(move |bit| word >> bit & 1 == 1);
                bits.map(move |bit| index * 64 + bit)
            })
    }

    fn keep(&mut self, others: &Self) {
        for (word, other) in self.words.iter_mut().zip(&others.words) {
            *word &= other;
        }
    }

    fn counted(mut self) -> Self {
        let ones = self.words.iter().map(|word| word.count_ones() as usize);
        self.count = ones.sum();
        self
    }

    /// The games whose place in the list passes the test.
    fn of<T>(items: &[T], admits: impl Fn(&T) -> bool) -> Self {
        let words = items.chunks(64).map(|items| {
            let bits = items.iter().enumerate();
            bits.fold(0, |word, (bit, item)| word | u64::from(admits(item)) << bit)
        });
        Self {
            words: words.collect(),
            games: items.len(),
            count: 0,
        }
        .counted()
    }
}

impl IndexPiece {
    /// The games that pass every filter.
    pub(super) fn select(&self, filter: &Filter) -> io::Result<Selection> {
        let games = usize::try_from(self.games()).map_err(|_| damaged())?;
        let mut selection = if let Some(wanted) = &filter.wanted {
            Selection::of(self.years()?, |packed| wanted.admits(*packed))
        } else {
            let mut every = Selection::none(games);
            every.words.fill(u64::MAX);
            if let Some(last) = every.words.last_mut() {
                *last >>= games.next_multiple_of(64) - games;
            }
            every
        };
        let HeaderRanges { ratings, codes } = &filter.ranges;
        if ratings.is_some() {
            self.retain(&mut selection, self.lists.ratings, |[a, b, c, d]| {
                let known = |bytes| Some(u16::from_le_bytes(bytes)).filter(|rating| *rating > 0);
                filter.ranges.admit_ratings(known([a, b]), known([c, d]))
            })?;
        }
        if codes.is_some() {
            self.retain(&mut selection, self.lists.codes, |code| {
                let code = Some(u16::from_le_bytes(code)).filter(|code| *code != NO_CODE);
                filter.ranges.admit_code(code)
            })?;
        }
        for player in &filter.players {
            let may_be_in = |name: &[u8]| player.may_be_in_name(name);
            let finds = |name: &str| player.finds(name);
            let mut named = Selection::none(games);
            self.add_named(&mut named, WHITE, may_be_in, finds)?;
            self.add_named(&mut named, BLACK, may_be_in, finds)?;
            selection.keep(&named);
        }
        for event in &filter.events {
            let may_be_in = |name: &[u8]| event.may_be_in_name(name);
            let mut named = Selection::none(games);
            self.add_named(&mut named, EVENT, may_be_in, |name| event.is_in(name))?;
            selection.keep(&named);
        }
        Ok(selection.counted())
    }

    /// Reads all tables and finds damage.
    pub(super) fn verify_lists(&self, every_game: &mut Selection) -> io::Result<()> {
        self.retain(every_game, self.lists.ratings, |_: [u8; 4]| true)?;
        self.retain(every_game, self.lists.codes, |_: [u8; 2]| true)?;
        for column in 0..COLUMNS {
            let mut texts = self.ordered(column)?;
            while texts.advance()? {
                texts.visit(|_| ())?;
            }
        }
        Ok(())
    }

    /// The selected games whose rows pass the test.
    pub(super) fn select_rows(
        &self,
        selection: &Selection,
        admits: &(dyn Fn(&PgnGameRow) -> bool + Sync),
    ) -> io::Result<Selection> {
        let mut admitted = Selection::none(selection.games);
        let visit = |numbers: &mut Vec<u64>, row: &PgnGameRow| {
            if admits(row) {
                numbers.push(row.number);
            }
        };
        self.visit_rows(selection, &visit, &mut |numbers| {
            for number in numbers {
                if let Ok(game) = usize::try_from(number - 1 - self.before.games) {
                    admitted.insert(game);
                }
            }
        })?;
        Ok(admitted.counted())
    }

    /// The selected games with this stored code of a result.
    pub(super) fn select_result(&self, selection: &Selection, code: u8) -> io::Result<Selection> {
        let mut with_result =
            Selection::of(self.years()?, |packed| packed >> 14 == u16::from(code));
        with_result.keep(selection);
        Ok(with_result.counted())
    }

    /// Keeps the games whose bytes in a table pass the test.
    fn retain<const N: usize>(
        &self,
        selection: &mut Selection,
        offset: u64,
        admits: impl Fn([u8; N]) -> bool + Sync,
    ) -> io::Result<()> {
        // Starting a thread takes time, so each has several groups to read.
        const GROUPS: usize = 16;
        const WORDS: usize = GROUPS * GROUP_WORDS;
        let games = selection.games;
        let earlier = std::mem::take(&mut selection.words);
        in_order(
            earlier.len().div_ceil(WORDS),
            |job| {
                let first = job * WORDS;
                let mut words = earlier[first..earlier.len().min(first + WORDS)].to_vec();
                for (index, words) in words.chunks_mut(GROUP_WORDS).enumerate() {
                    if words.iter().all(|word| *word == 0) {
                        continue;
                    }
                    let group = job * GROUPS + index;
                    let length = GROUP_GAMES.min(games - group * GROUP_GAMES) * N;
                    let place = (group * (GROUP_GAMES * N + 4)) as u64;
                    let bytes = self.bytes(offset.saturating_add(place), length + 4)?;
                    let (rows, _) = unseal(&bytes)?.as_chunks();
                    for (word, rows) in words.iter_mut().zip(rows.chunks(64)) {
                        *word &= rows
                            .iter()
                            .enumerate()
                            .fold(0, |word, (bit, row)| word | u64::from(admits(*row)) << bit);
                    }
                }
                Ok(words)
            },
            |mut words| {
                selection.words.append(&mut words);
                Ok(())
            },
        )
    }

    /// Adds the games whose name in a column passes both tests. The first saves most names the
    /// work of the second.
    fn add_named(
        &self,
        selection: &mut Selection,
        column: usize,
        may_match: impl Fn(&[u8]) -> bool,
        matches: impl Fn(&str) -> bool,
    ) -> io::Result<()> {
        let mut texts = self.ordered(column)?;
        while texts.advance()? {
            if may_match(&texts.text)
                && matches(str::from_utf8(&texts.text).map_err(|_| damaged())?)
            {
                texts.visit(|game| selection.insert(game))?;
            }
        }
        Ok(())
    }

    /// Reads the texts of a column in ascending order.
    fn ordered(&self, column: usize) -> io::Result<OrderedTexts<'_>> {
        let Column {
            offsets: [texts, order, groups],
            checksums: [texts_checksum, groups_checksum],
        } = self.lists.columns[column];
        let read = |offset: u64, length: Option<u64>, checksum| {
            let length = length.and_then(|length| usize::try_from(length).ok());
            let bytes = self.bytes(offset, length.ok_or_else(damaged)?)?;
            if crc32fast::hash(&bytes) == checksum {
                Ok(bytes)
            } else {
                Err(damaged())
            }
        };
        let count = self.games().div_ceil(GROUP_RANKS as u64) + 1;
        let groups = read(groups, Some(count * 8), groups_checksum)?;
        let (groups, _) = groups.as_chunks();
        Ok(OrderedTexts {
            piece: self,
            bytes: read(texts, order.checked_sub(texts), texts_checksum)?,
            next: 0,
            groups: groups
                .iter()
                .map(|group| u64::from_le_bytes(*group))
                .collect(),
            loaded: None,
            order: Vec::new(),
            text: Vec::new(),
            ranks: 0..0,
        })
    }

    /// Reads a group of an order that starts and ends at these offsets.
    fn read_order(
        &self,
        place: Range<u64>,
        count: usize,
        order: &mut Vec<usize>,
    ) -> io::Result<()> {
        let length = place.end.checked_sub(place.start).ok_or_else(damaged)?;
        let length = usize::try_from(length).map_err(|_| damaged())?;
        let bytes = self.bytes(place.start, length)?;
        let mut bytes = unseal(&bytes)?;
        order.clear();
        let mut game = 0_u64;
        for _ in 0..count {
            let stored = read_number(&mut bytes)?;
            // An odd number is a negative distance.
            game = game.wrapping_add(stored >> 1 ^ (stored & 1).wrapping_neg());
            if game >= self.games() {
                return Err(damaged());
            }
            order.push(usize::try_from(game).map_err(|_| damaged())?);
        }
        if bytes.is_empty() {
            Ok(())
        } else {
            Err(damaged())
        }
    }
}

/// The distinct texts of a column one after the other, with the games of each.
struct OrderedTexts<'a> {
    piece: &'a IndexPiece,
    /// All stored texts, and where the one after the current text starts.
    bytes: Vec<u8>,
    next: usize,
    groups: Vec<u64>,
    /// The group of the order that was read last, and its games.
    loaded: Option<usize>,
    order: Vec<usize>,
    text: Vec<u8>,
    /// Which games of the order have the current text.
    ranks: Range<usize>,
}

impl OrderedTexts<'_> {
    /// Goes to the next text. After the last one it returns false.
    fn advance(&mut self) -> io::Result<bool> {
        let mut input = &self.bytes[self.next..];
        let games = usize::try_from(self.piece.games()).map_err(|_| damaged())?;
        if input.is_empty() {
            let is_whole = self.ranks.end == games;
            self.ranks = games..games;
            return if is_whole { Ok(false) } else { Err(damaged()) };
        }
        let mut number =
            || read_number(&mut input).and_then(|n| usize::try_from(n).map_err(|_| damaged()));
        let [count, shared, length] = [number()?, number()?, number()?];
        let (rest, after) = input.split_at_checked(length).ok_or_else(damaged)?;
        if shared > self.text.len() || count == 0 || count > games - self.ranks.end {
            return Err(damaged());
        }
        self.text.truncate(shared);
        self.text.extend_from_slice(rest);
        self.next = self.bytes.len() - after.len();
        self.ranks = self.ranks.end..self.ranks.end + count;
        Ok(true)
    }

    /// Visits the games with the current text in ascending order.
    fn visit(&mut self, mut visit: impl FnMut(usize)) -> io::Result<()> {
        let mut ranks = self.ranks.clone();
        while !ranks.is_empty() {
            let group = ranks.start / GROUP_RANKS;
            let first = group * GROUP_RANKS;
            if self.loaded != Some(group) {
                let [start, end] = self.groups[group..]
                    .first_chunk()
                    .copied()
                    .ok_or_else(damaged)?;
                let games = usize::try_from(self.piece.games()).map_err(|_| damaged())?;
                let count = GROUP_RANKS.min(games - first);
                self.loaded = None;
                self.piece.read_order(start..end, count, &mut self.order)?;
                self.loaded = Some(group);
            }
            let end = ranks.end.min(first + self.order.len());
            self.order[ranks.start - first..end - first]
                .iter()
                .for_each(|game| visit(*game));
            ranks.start = end;
        }
        Ok(())
    }
}

/// Finds the games of one page in the order of a column. Its texts can lie in several indexes, and
/// in later games without one.
pub(super) struct PageSearch<'a> {
    pub column: usize,
    pub descending: bool,
    /// The ranks of the wanted games among all selected ones.
    pub page: Range<usize>,
    pub total: usize,
    /// The selected games of each index.
    pub pieces: &'a [(&'a IndexPiece, Selection)],
    /// The texts and zero-based numbers of selected games without an index, in ascending order.
    pub later: &'a [(&'a [u8], u64)],
}

impl PageSearch<'_> {
    /// Returns the zero-based numbers of the games on the page, in no particular order.
    pub(super) fn games(&self) -> io::Result<Vec<u64>> {
        let mut sources = Vec::with_capacity(self.pieces.len());
        for (piece, selection) in self.pieces {
            let mut texts = piece.ordered(self.column)?;
            if texts.advance()? {
                sources.push((texts, piece.before.games, selection));
            }
        }
        let mut later = self.later;
        // The page as ranks in ascending order of the texts.
        let wanted = if self.descending {
            self.total - self.page.end..self.total - self.page.start
        } else {
            self.page.clone()
        };
        let mut found = Vec::with_capacity(wanted.len());
        let mut before = 0;
        let mut text = Vec::new();
        let mut games = Vec::new();
        while before < wanted.end {
            let texts = sources.iter().map(|(texts, ..)| texts.text.as_slice());
            let first = texts.chain(later.first().map(|(text, _)| *text)).min();
            text.clear();
            text.extend_from_slice(first.ok_or_else(damaged)?);

            let of_text = later.partition_point(|(other, _)| *other <= text.as_slice());
            let with_text = sources.iter().filter(|(texts, ..)| texts.text == text);
            let most = with_text
                .map(|(texts, ..)| texts.ranks.len())
                .sum::<usize>()
                + of_text;
            let is_before = before + most <= wanted.start;
            games.clear();
            let mut count = 0;
            for (texts, first, selection) in &mut sources {
                if texts.text != text {
                    continue;
                }
                if is_before && selection.is_every_game() {
                    count += texts.ranks.len();
                    continue;
                }
                let known = games.len();
                texts.visit(|game| {
                    if selection.contains(game) {
                        games.push(*first + game as u64);
                    }
                })?;
                count += games.len() - known;
            }
            games.extend(later[..of_text].iter().map(|(_, number)| *number));
            count += of_text;
            later = &later[of_text..];
            let end = before + count;
            if end > wanted.start {
                // Equal texts keep the order of the games also if the texts descend.
                let ranks = if self.descending {
                    end.saturating_sub(wanted.end)..end - wanted.start.max(before)
                } else {
                    wanted.start.saturating_sub(before)..wanted.end.min(end) - before
                };
                found.extend_from_slice(&games[ranks]);
            }
            before = end;
            let mut advanced = Ok(());
            sources.retain_mut(|(texts, ..)| {
                texts.text != text
                    || texts.advance().unwrap_or_else(|error| {
                        advanced = Err(error);
                        false
                    })
            });
            advanced?;
        }
        Ok(found)
    }
}
