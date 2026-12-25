use std::borrow::Cow;
use std::collections::HashMap;
use std::io::{self, BufRead, Read};
use std::mem;
use std::ops::RangeInclusive;
use std::sync::PoisonError;

use shakmaty::fen::Fen;
use shakmaty::uci::UciMove;
use shakmaty::{
    CastlingMode, Chess, Color, EnPassantMode, KnownOutcome, Outcome, Position, PositionError,
    Role, Setup, Square,
};
use zobrist_core::comment::without_marker;
use zobrist_core::game::{
    AnnotationSymbol, Game, GameBuilder, Line, MAX_GAME_SIZE, MainLine, Move, Tag,
};

use crate::index_file::Card;
use crate::storage::{ANNOTATIONS, GAMES, MOVES, NAMES, PARTS, PartReader, VALUES};
use crate::{Database, PgnGameRow, pgn_year, read_bytes};

pub(super) const RESULT: u8 = 3;
pub(super) const START: u8 = 4;
pub(super) const CHESS_960: u8 = 8;
pub(super) const ANNOTATED: u8 = 16;

/// Room beyond the limit of the PGN reader. It keeps the part that reached the limit, and a player
/// can add to such a game before it is stored.
const MAX_STORED_GAME_SIZE: usize = 2 * MAX_GAME_SIZE;

const END_GAME: u8 = 0;
const MAIN_MOVE: u8 = 1;
pub(super) const VARIATION_MOVE: u8 = 2;
const BEGIN_VARIATION: u8 = 3;
const END_VARIATION: u8 = 4;
pub(super) const COMMENT: u8 = 5;
pub(super) const SYMBOL: u8 = 6;

/// Writes games into the five parts of a segment.
#[derive(Default)]
pub(super) struct Encoder {
    names: Texts,
    values: Texts,
}

/// The texts of a part by their index in it.
#[derive(Default)]
struct Texts {
    known: HashMap<Box<str>, u64>,
    count: u64,
}

impl Texts {
    fn index(&mut self, part: &mut Vec<u8>, text: &str) -> u64 {
        if let Some(&index) = self.known.get(text) {
            return index;
        }
        let index = self.count;
        write_string(part, text);
        self.known.insert(text.into(), index);
        self.count += 1;
        index
    }
}

impl Encoder {
    /// Continues after the games of a collection. A large one has millions of tag values, so only
    /// those behind its index are read, and the added games store theirs again.
    pub(super) fn after(earlier: &Database) -> io::Result<Self> {
        let covered = earlier.index.as_ref().map(|index| index.covered);
        let covered = covered.unwrap_or_default();
        let later = read_dictionary(earlier.reader(VALUES, covered.values_length)?)?;
        // The added games name their values by the numbers that follow this one.
        if covered.values + later.len() as u64 != earlier.state.values {
            return Err(damaged());
        }
        let names = read_dictionary(earlier.reader(NAMES, 0)?)?;
        Ok(Self::new(names, earlier.state.values))
    }

    /// Continues after these tag names and this many tag values.
    pub(super) fn new(names: Vec<Box<str>>, values: u64) -> Self {
        Self {
            names: Texts {
                count: names.len() as u64,
                known: names.into_iter().zip(0..).collect(),
            },
            values: Texts {
                known: HashMap::new(),
                count: values,
            },
        }
    }

    /// The number of tag values so far, with those of the earlier games.
    pub(super) fn values(&self) -> u64 {
        self.values.count
    }

    /// Adds a game to the parts. A refused game can leave some of its bytes there.
    pub(super) fn push(&mut self, game: &Game, parts: &mut [Vec<u8>; PARTS]) -> io::Result<()> {
        let [games, moves, annotations, names, values] = parts;
        let line = game.main_line();
        let (count, annotated) = match line {
            MainLine::Empty { comments } => (0, !comments.is_empty()),
            MainLine::Moves(line) => {
                let annotated = line.nodes().any(|node| {
                    !node.comments_before().is_empty()
                        || !node.comments_after().is_empty()
                        || !node.annotation_symbols().is_empty()
                        || !node.variations().is_empty()
                });
                (line.nodes().count(), annotated)
            }
        };
        let start = game.start_position();
        let chess_960 = start.castles().mode().is_chess960();
        let fen = Fen::from_position(start, EnPassantMode::Always);
        let set_up = chess_960 || *fen.as_setup() != Setup::initial();
        games.push(
            result_code(game.result())
                | if set_up { START } else { 0 }
                | if chess_960 { CHESS_960 } else { 0 }
                | if annotated { ANNOTATED } else { 0 },
        );
        write_number(games, count as u64);
        if set_up {
            write_string(games, &fen.to_string());
        }
        write_number(games, game.tags().len() as u64);
        for tag in game.tags() {
            write_number(games, self.names.index(names, &tag.name));
            write_number(games, self.values.index(values, &tag.value));
        }
        match line {
            MainLine::Empty { comments } => write_comments(annotations, comments, false),
            MainLine::Moves(line) => {
                for node in line.nodes() {
                    write_move(moves, node.played())?;
                }
                if annotated {
                    write_line(annotations, line, true)?;
                }
            }
        }
        if annotated {
            annotations.push(END_GAME);
        }
        Ok(())
    }
}

pub(super) fn result_code(result: Outcome) -> u8 {
    match result {
        Outcome::Unknown => 0,
        Outcome::Known(KnownOutcome::Decisive {
            winner: Color::White,
        }) => 1,
        Outcome::Known(KnownOutcome::Decisive {
            winner: Color::Black,
        }) => 2,
        Outcome::Known(KnownOutcome::Draw) => 3,
    }
}

pub(super) fn result_from_code(code: u8) -> io::Result<Outcome> {
    Ok(match code {
        0 => Outcome::Unknown,
        1 => KnownOutcome::Decisive {
            winner: Color::White,
        }
        .into(),
        2 => KnownOutcome::Decisive {
            winner: Color::Black,
        }
        .into(),
        3 => KnownOutcome::Draw.into(),
        _ => return Err(damaged()),
    })
}

fn write_line(output: &mut Vec<u8>, line: &Line, main: bool) -> io::Result<()> {
    let mut uninterrupted = false;
    for node in line.nodes() {
        write_comments(output, node.comments_before(), uninterrupted);
        uninterrupted = node.variations().is_empty();
        if main {
            output.push(MAIN_MOVE);
        } else {
            output.push(VARIATION_MOVE);
            write_move(output, node.played())?;
        }
        for symbol in node.annotation_symbols() {
            output.extend_from_slice(&[SYMBOL, symbol.0]);
        }
        write_comments(output, node.comments_after(), false);
        for variation in node.variations() {
            output.push(BEGIN_VARIATION);
            write_line(output, variation, false)?;
            output.push(END_VARIATION);
        }
    }
    Ok(())
}

fn write_comments(output: &mut Vec<u8>, comments: &[String], needs_before_marker: bool) {
    for comment in comments {
        output.push(COMMENT);
        write_string(
            output,
            &zobrist_core::comment::movetext(comment, needs_before_marker),
        );
    }
}

fn write_string(output: &mut Vec<u8>, text: &str) {
    write_number(output, text.len() as u64);
    output.extend_from_slice(text.as_bytes());
}

/// Writes seven bits per byte, lowest first. All bytes but the last have their high bit set.
pub(super) fn write_number(output: &mut Vec<u8>, mut value: u64) {
    loop {
        let [low, ..] = value.to_le_bytes();
        value >>= 7;
        if value == 0 {
            output.push(low & 0x7f);
            return;
        }
        output.push(low | 0x80);
    }
}

pub(super) fn read_number(input: &mut impl BufRead) -> io::Result<u64> {
    let mut value = 0;
    let mut shift = 0;
    loop {
        let bytes = input.fill_buf()?;
        if bytes.is_empty() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let mut read = 0;
        for byte in bytes {
            if shift >= u64::BITS {
                return Err(damaged());
            }
            value |= u64::from(byte & 0x7f) << shift;
            shift += 7;
            read += 1;
            if byte & 0x80 == 0 {
                input.consume(read);
                return Ok(value);
            }
        }
        input.consume(read);
    }
}

fn write_move(output: &mut Vec<u8>, played: Move) -> io::Result<()> {
    let word = match played {
        Move::Null => u16::MAX,
        Move::Legal(chess_move) => {
            let from = chess_move.from().ok_or_else(damaged)?;
            let promotion = chess_move.promotion().map_or(0, u16::from);
            u16::from(from) | (u16::from(chess_move.to()) << 6) | (promotion << 12)
        }
    };
    output.extend_from_slice(&word.to_le_bytes());
    Ok(())
}

#[derive(Debug)]
pub(super) struct Dictionary {
    names: Vec<Box<str>>,
    values: Values,
}

#[derive(Debug)]
enum Values {
    Loaded(Vec<Box<str>>),
    // The index finds the first of these values one by one. Later games added the others.
    Indexed { listed: usize, added: Vec<Box<str>> },
}

impl Dictionary {
    pub(super) fn loaded(database: &Database) -> io::Result<&Self> {
        let dictionary = &database.indexes.dictionary;
        if let Some(loaded) = dictionary.get() {
            return Ok(loaded);
        }
        // A large collection has gigabytes of values, so threads wait for one copy.
        let _loading = database
            .indexes
            .loading_dictionary
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(loaded) = dictionary.get() {
            return Ok(loaded);
        }
        let loaded = Self {
            names: read_dictionary(database.reader(NAMES, 0)?)?,
            values: Values::Loaded(read_dictionary(database.reader(VALUES, 0)?)?),
        };
        Ok(dictionary.get_or_init(|| loaded))
    }

    /// Reads values on demand if an index allows it. A large collection has gigabytes of them.
    fn on_demand(database: &Database) -> io::Result<&Self> {
        let Some(index) = &database.index else {
            return Self::loaded(database);
        };
        if let Some(loaded) = database
            .indexes
            .dictionary
            .get()
            .or(database.indexes.on_demand.get())
        {
            return Ok(loaded);
        }
        let dictionary = Self {
            names: read_dictionary(database.reader(NAMES, 0)?)?,
            values: Values::Indexed {
                listed: usize::try_from(index.covered.values).map_err(|_| damaged())?,
                added: read_dictionary(database.reader(VALUES, index.covered.values_length)?)?,
            },
        };
        Ok(database.indexes.on_demand.get_or_init(|| dictionary))
    }

    /// Knows only the values that follow the first `listed` ones, for games that use no others.
    pub(super) fn of_added(database: &Database, listed: u64, length: u64) -> io::Result<Self> {
        Ok(Self {
            names: read_dictionary(database.reader(NAMES, 0)?)?,
            values: Values::Indexed {
                listed: usize::try_from(listed).map_err(|_| damaged())?,
                added: read_dictionary(database.reader(VALUES, length)?)?,
            },
        })
    }

    pub(super) fn values(&self) -> usize {
        match &self.values {
            Values::Loaded(values) => values.len(),
            Values::Indexed { listed, added } => listed + added.len(),
        }
    }

    fn value<'a>(&'a self, database: &'a Database, index: usize) -> io::Result<Cow<'a, str>> {
        match &self.values {
            // An index can claim more values than the collection has.
            Values::Loaded(values) => {
                let value = values.get(index).ok_or_else(damaged)?;
                Ok(Cow::Borrowed(value))
            }
            Values::Indexed { listed, added } => {
                if let Some(later) = index.checked_sub(*listed) {
                    let value = added.get(later).ok_or_else(damaged)?;
                    return Ok(Cow::Borrowed(value));
                }
                let near = database.index.as_ref().ok_or_else(damaged)?;
                if let Ok(value) = near.value(database, index as u64) {
                    return Ok(Cow::Owned(value));
                }
                // The index is damaged here.
                Self::loaded(database)?.value(database, index)
            }
        }
    }
}

/// Where a game starts in the parts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Location {
    pub games: u64,
    pub move_index: u64,
    pub annotations: u64,
}

impl Location {
    /// Where the first game added to parts of these lengths starts.
    pub(super) fn after(lengths: [u64; PARTS]) -> Self {
        Self {
            games: lengths[GAMES],
            move_index: lengths[MOVES] / 2,
            annotations: lengths[ANNOTATIONS],
        }
    }
}

pub(super) struct Decoder<'file> {
    games: PartReader<'file>,
    moves: PartReader<'file>,
    annotations: PartReader<'file>,
    dictionary: &'file Dictionary,
    pending_tags: Vec<(&'file str, usize)>,
    database: &'file Database,
    remaining: u64,
}

/// The fields of a game before its start position.
struct Header {
    result: Outcome,
    flags: u8,
    moves: u64,
}

impl Header {
    fn read(games: &mut impl BufRead) -> io::Result<Self> {
        let [flags] = read_bytes(games)?;
        if flags >= 2 * ANNOTATED || flags & (START | CHESS_960) == CHESS_960 {
            return Err(damaged());
        }
        Ok(Self {
            result: result_from_code(flags & RESULT)?,
            flags,
            moves: read_number(games)?,
        })
    }

    fn start(&self, games: &mut impl BufRead) -> io::Result<Chess> {
        if self.flags & START == 0 {
            return Ok(Chess::new());
        }
        let mode = CastlingMode::from_chess960(self.flags & CHESS_960 != 0);
        let fen: Fen = read_string(games, usize::MAX)?
            .parse()
            .map_err(|_| damaged())?;
        // These two conditions can be present in a Chess that a caller supplies.
        fen.into_position(mode)
            .or_else(PositionError::ignore_too_much_material)
            .or_else(PositionError::ignore_impossible_check)
            .map_err(|_| damaged())
    }

    fn skip_start(&self, games: &mut impl BufRead) -> io::Result<()> {
        if self.flags & START != 0 {
            let length = read_number(games)?;
            skip(games, length)?;
        }
        Ok(())
    }

    fn annotated(&self) -> bool {
        self.flags & ANNOTATED != 0
    }
}

pub(super) struct PositionRecord {
    pub start: Chess,
    pub result: Outcome,
    pub tags: Vec<Tag>,
    pub found: Option<Occurrence>,
}

pub(super) struct IndexedGame {
    pub row: PgnGameRow,
    pub result: Outcome,
    pub moves: u64,
    /// Where the game starts in its part, unless it has the standard opening position.
    pub set_up: Option<u64>,
}

pub(super) struct Occurrence {
    pub ply: usize,
    pub next: Option<Move>,
}

/// Something that an annotator added to the moves.
pub(super) enum Annotation<'a> {
    Comment(&'a str),
    Symbol(AnnotationSymbol),
    Variation,
}

impl<'file> Decoder<'file> {
    pub(super) fn new(
        database: &'file Database,
        index: u64,
        location: Location,
    ) -> io::Result<Self> {
        Self::with_dictionary(database, Dictionary::loaded(database)?, index, location)
    }

    /// For the tags of a few games, which need not wait for those of all games.
    pub(super) fn for_few_games(
        database: &'file Database,
        index: u64,
        location: Location,
    ) -> io::Result<Self> {
        Self::with_dictionary(database, Dictionary::on_demand(database)?, index, location)
    }

    pub(super) fn with_dictionary(
        database: &'file Database,
        dictionary: &'file Dictionary,
        index: u64,
        location: Location,
    ) -> io::Result<Self> {
        let remaining = database
            .game_count()
            .checked_sub(index)
            .ok_or_else(damaged)?;
        Ok(Self {
            games: database.reader(GAMES, location.games)?,
            moves: database.reader(
                MOVES,
                location.move_index.checked_mul(2).ok_or_else(damaged)?,
            )?,
            annotations: database.reader(ANNOTATIONS, location.annotations)?,
            dictionary,
            pending_tags: Vec::new(),
            database,
            remaining,
        })
    }

    pub(super) fn location(&self) -> Location {
        Location {
            games: self.games.position,
            move_index: self.moves.position / 2,
            annotations: self.annotations.position,
        }
    }

    /// Reads the fields before the start position of the next game.
    fn header(&mut self) -> io::Result<Header> {
        self.remaining = self.remaining.checked_sub(1).ok_or_else(damaged)?;
        Header::read(&mut self.games)
    }

    pub(super) fn skip_row(&mut self) -> io::Result<()> {
        self.header()?.skip_start(&mut self.games)?;
        self.skip_tags()
    }

    pub(super) fn next_row(&mut self, number: u64) -> io::Result<Option<PgnGameRow>> {
        if self.remaining == 0 {
            self.check_row_end()?;
            return Ok(None);
        }
        let header = self.header()?;
        header.skip_start(&mut self.games)?;
        let tags = self.read_tags()?;
        Ok(Some(PgnGameRow::from_tags(number, &tags, header.result)))
    }

    pub(super) fn check_row_end(&mut self) -> io::Result<()> {
        check_ends([&mut self.games])
    }

    fn read_tags(&mut self) -> io::Result<Vec<Tag>> {
        let mut tags = Vec::new();
        self.collect_tags(Some(&mut tags), None)?;
        Ok(tags)
    }

    fn skip_tags(&mut self) -> io::Result<()> {
        self.collect_tags(None, None)?;
        Ok(())
    }

    fn read_tag(&mut self) -> io::Result<(&'file str, usize)> {
        let name = read_reference(&mut self.games, &self.dictionary.names)?;
        let index = usize::try_from(read_number(&mut self.games)?).map_err(|_| damaged())?;
        if index >= self.dictionary.values() {
            return Err(damaged());
        }
        Ok((name, index))
    }

    fn value(&self, index: usize) -> io::Result<Cow<'_, str>> {
        self.dictionary.value(self.database, index)
    }

    /// Copies a tag into its game and adds it to the size of the game.
    fn copy_tag(&self, name: &str, index: usize, size: &mut usize) -> io::Result<Tag> {
        let value = self.value(index)?;
        *size += mem::size_of::<Tag>() + name.len() + value.len();
        if *size > MAX_STORED_GAME_SIZE {
            return Err(damaged());
        }
        Ok(Tag {
            name: name.to_owned(),
            value: value.into_owned(),
        })
    }

    fn collect_tags(
        &mut self,
        tags: Option<&mut Vec<Tag>>,
        years: Option<&RangeInclusive<u16>>,
    ) -> io::Result<bool> {
        let count = read_number(&mut self.games)?;
        let mut tags = tags;
        let Some(years) = years else {
            let mut size = 0;
            for _ in 0..count {
                let (name, index) = self.read_tag()?;
                if let Some(output) = &mut tags {
                    output.push(self.copy_tag(name, index, &mut size)?);
                }
            }
            return Ok(true);
        };
        self.pending_tags.clear();
        // Date can appear last. Validate every reference but defer reading values.
        let mut in_range = None;
        for _ in 0..count {
            let (name, index) = self.read_tag()?;
            if in_range.is_none() && name == "Date" {
                in_range =
                    Some(pgn_year(&self.value(index)?).is_some_and(|year| years.contains(&year)));
            }
            if tags.is_some() && in_range != Some(false) {
                self.pending_tags.push((name, index));
            }
        }
        if in_range != Some(true) {
            return Ok(false);
        }
        if let Some(output) = tags {
            let mut size = 0;
            for &(name, index) in &self.pending_tags {
                output.push(self.copy_tag(name, index, &mut size)?);
            }
        }
        Ok(true)
    }

    pub(super) fn check_main_lines_end(&mut self) -> io::Result<()> {
        check_ends([&mut self.games, &mut self.moves])
    }

    pub(super) fn inspect_main_line(
        &mut self,
        mut inspect: impl FnMut(&Chess, Option<shakmaty::Move>),
    ) -> io::Result<()> {
        let header = self.header()?;
        let mut position = header.start(&mut self.games)?;
        self.skip_tags()?;
        for _ in 0..header.moves {
            let played = read_main_move(&mut self.moves, &position)?;
            inspect(&position, played);
            advance(&mut position, played)?;
        }
        inspect(&position, None);
        Ok(())
    }

    /// Reads one game of a validated collection up to the first occurrence of the target.
    pub(super) fn next_position(
        &mut self,
        target: &Chess,
        line: &mut Vec<u8>,
        keep_tags: bool,
        years: Option<&RangeInclusive<u16>>,
    ) -> io::Result<Option<PositionRecord>> {
        if self.remaining == 0 {
            self.check_main_lines_end()?;
            return Ok(None);
        }
        let mut record = self.read_line(line)?;
        let mut position = record.start.clone();
        let mut moves = line.as_slice();
        let required = crate::positions::home_pawns(target);
        for ply in 0..line.len() / 2 {
            if required & !crate::positions::home_pawns(&position) != 0 {
                break;
            }
            let legal = read_main_move(&mut moves, &position)?;
            if position == *target {
                record.found = Some(Occurrence {
                    ply,
                    next: Some(legal.map_or(Move::Null, Move::Legal)),
                });
                break;
            }
            advance(&mut position, legal)?;
        }
        if record.found.is_none() && position == *target {
            record.found = Some(Occurrence {
                ply: line.len() / 2,
                next: None,
            });
        }
        if record.found.is_some() {
            if !self.collect_tags(keep_tags.then_some(&mut record.tags), years)? {
                record.found = None;
            }
        } else {
            self.skip_tags()?;
        }
        Ok(Some(record))
    }

    /// Reads the next game and shows the positions of its main line until one decides the answer,
    /// which is no if none does.
    pub(super) fn any_position(
        &mut self,
        line: &mut Vec<u8>,
        mut decide: impl FnMut(&Chess) -> Option<bool>,
    ) -> io::Result<bool> {
        let mut position = self.read_line(line)?.start;
        self.skip_tags()?;
        let mut moves = line.as_slice();
        loop {
            if let Some(answer) = decide(&position) {
                return Ok(answer);
            }
            if moves.is_empty() {
                return Ok(false);
            }
            let played = read_main_move(&mut moves, &position)?;
            advance(&mut position, played)?;
        }
    }

    /// Reads the main line and the tags of the next game without replaying it.
    pub(super) fn next_main_line(&mut self, line: &mut Vec<u8>) -> io::Result<PositionRecord> {
        let mut record = self.read_line(line)?;
        record.tags = self.read_tags()?;
        Ok(record)
    }

    /// Keeps the compact main line, which also identifies copies in other collections.
    fn read_line(&mut self, line: &mut Vec<u8>) -> io::Result<PositionRecord> {
        let header = self.header()?;
        let record = PositionRecord {
            start: header.start(&mut self.games)?,
            result: header.result,
            tags: Vec::new(),
            found: None,
        };
        let bytes = header.moves.checked_mul(2).ok_or_else(damaged)?;
        line.clear();
        if self.moves.by_ref().take(bytes).read_to_end(line)? as u64 != bytes {
            return Err(damaged());
        }
        Ok(record)
    }

    /// Skips the row and the main line, for a reader that needs no annotations.
    pub(super) fn skip_position(&mut self) -> io::Result<()> {
        let header = self.header()?;
        header.skip_start(&mut self.games)?;
        self.skip_tags()?;
        self.skip_moves(header.moves)
    }

    fn skip_moves(&mut self, count: u64) -> io::Result<()> {
        skip(&mut self.moves, count.checked_mul(2).ok_or_else(damaged)?)
    }

    /// Skips one whole game, so that [`Self::location`] also names the next annotations.
    pub(super) fn skip_stored_game(&mut self) -> io::Result<()> {
        let header = self.header()?;
        header.skip_start(&mut self.games)?;
        self.skip_tags()?;
        self.skip_moves(header.moves)?;
        if header.annotated() {
            skip_annotations(&mut self.annotations)?;
        }
        Ok(())
    }

    /// Reads the annotations of the next game without replaying its moves.
    pub(super) fn visit_annotations(
        &mut self,
        mut visit: impl FnMut(Annotation<'_>),
    ) -> io::Result<()> {
        let header = self.header()?;
        header.skip_start(&mut self.games)?;
        self.skip_tags()?;
        self.skip_moves(header.moves)?;
        if !header.annotated() {
            return Ok(());
        }
        let annotations = &mut self.annotations;
        loop {
            match read_bytes(annotations)? {
                [END_GAME] => return Ok(()),
                [MAIN_MOVE | END_VARIATION] => {}
                [VARIATION_MOVE] => skip(annotations, 2)?,
                [BEGIN_VARIATION] => visit(Annotation::Variation),
                [COMMENT] => {
                    let text = read_string(annotations, MAX_STORED_GAME_SIZE)?;
                    visit(Annotation::Comment(without_marker(&text)));
                }
                [SYMBOL] => {
                    let [glyph] = read_bytes(annotations)?;
                    visit(Annotation::Symbol(AnnotationSymbol(glyph)));
                }
                _ => return Err(damaged()),
            }
        }
    }

    /// Validates one main line and visits each position with its ply and the stored next move.
    pub(super) fn index_game(
        &mut self,
        number: u64,
        mut visit: impl FnMut(&Chess, u64, Option<u16>),
    ) -> io::Result<IndexedGame> {
        let place = self.games.position;
        let header = self.header()?;
        let mut position = header.start(&mut self.games)?;
        let row = PgnGameRow::from_tags(number, &self.read_tags()?, header.result);
        for ply in 0..header.moves {
            let word = u16::from_le_bytes(read_bytes(&mut self.moves)?);
            let played = legal_move(word, &position)?;
            visit(&position, ply, Some(word));
            advance(&mut position, played)?;
        }
        visit(&position, header.moves, None);
        Ok(IndexedGame {
            row,
            result: header.result,
            moves: header.moves,
            set_up: (header.flags & START != 0).then_some(place),
        })
    }

    pub(super) fn next_game(&mut self) -> io::Result<Option<Game>> {
        if self.remaining == 0 {
            self.check_end()?;
            return Ok(None);
        }
        let header = self.header()?;
        let start = header.start(&mut self.games)?;
        let mut builder = GameBuilder::new(self.read_tags()?, start);
        if header.annotated() {
            read_annotations(
                &mut self.annotations,
                &mut self.moves,
                &mut builder,
                header.moves,
            )?;
        } else {
            for _ in 0..header.moves {
                read_move(&mut self.moves, &mut builder)?;
            }
        }
        if self.remaining == 0 {
            self.check_end()?;
        }
        Ok(Some(builder.finish(header.result)))
    }

    pub(super) fn check_end(&mut self) -> io::Result<()> {
        check_ends([&mut self.games, &mut self.moves, &mut self.annotations])
    }
}

fn check_ends<const N: usize>(parts: [&mut PartReader<'_>; N]) -> io::Result<()> {
    for part in parts {
        if !part.fill_buf()?.is_empty() {
            return Err(damaged());
        }
    }
    Ok(())
}

pub(super) fn skip(input: &mut impl BufRead, mut bytes: u64) -> io::Result<()> {
    while bytes > 0 {
        let available = input.fill_buf()?.len();
        let count = usize::try_from(bytes).map_or(available, |bytes| available.min(bytes));
        if count == 0 {
            return Err(damaged());
        }
        input.consume(count);
        bytes -= count as u64;
    }
    Ok(())
}

fn read_annotations(
    annotations: &mut impl BufRead,
    moves: &mut impl Read,
    builder: &mut GameBuilder,
    mut main_moves: u64,
) -> io::Result<()> {
    let mut depth = 0_u32;
    let mut has_move = false;
    loop {
        match read_bytes(annotations)? {
            [END_GAME] if depth == 0 && main_moves == 0 => return Ok(()),
            [MAIN_MOVE] if depth == 0 && main_moves > 0 => {
                read_move(moves, builder)?;
                main_moves -= 1;
                has_move = true;
            }
            [VARIATION_MOVE] if depth > 0 => {
                read_move(annotations, builder)?;
                has_move = true;
            }
            [BEGIN_VARIATION] => {
                builder.begin_variation().map_err(|_| damaged())?;
                depth += 1;
                has_move = false;
            }
            [END_VARIATION] if depth > 0 && has_move => {
                builder.end_variation();
                depth -= 1;
            }
            [COMMENT] => {
                let room = MAX_STORED_GAME_SIZE.saturating_sub(builder.size());
                builder.movetext_comment(read_string(annotations, room)?);
                check_size(builder)?;
            }
            [SYMBOL] => {
                builder
                    .annotate(AnnotationSymbol(read_bytes::<1>(annotations)?[0]))
                    .map_err(|_| damaged())?;
                check_size(builder)?;
            }
            _ => return Err(damaged()),
        }
    }
}

fn read_move(input: &mut impl Read, builder: &mut GameBuilder) -> io::Result<()> {
    builder
        .play_uci(coordinates(u16::from_le_bytes(read_bytes(input)?))?)
        .map_err(|_| damaged())?;
    check_size(builder)
}

fn check_size(builder: &GameBuilder) -> io::Result<()> {
    if builder.size() > MAX_STORED_GAME_SIZE {
        return Err(damaged());
    }
    Ok(())
}

/// Steps over the instructions of one game. Reading the game checks what they mean.
fn skip_annotations(annotations: &mut impl BufRead) -> io::Result<()> {
    loop {
        let operand = match read_bytes(annotations)? {
            [END_GAME] => return Ok(()),
            [MAIN_MOVE | BEGIN_VARIATION | END_VARIATION] => 0,
            [VARIATION_MOVE] => 2,
            [COMMENT] => read_number(annotations)?,
            [SYMBOL] => 1,
            _ => return Err(damaged()),
        };
        skip(annotations, operand)?;
    }
}

/// Replays one main line of an indexed collection up to the first occurrence of the target.
pub(super) fn find_position(
    database: &Database,
    card: &Card,
    target: &Chess,
) -> io::Result<Option<Occurrence>> {
    let mut position = if let Some(place) = card.set_up {
        let mut games = database.reader(GAMES, place)?;
        Header::read(&mut games)?.start(&mut games)?
    } else {
        Chess::new()
    };
    let bytes = card.moves.checked_mul(2).ok_or_else(damaged)?;
    let first = card.move_index.checked_mul(2).ok_or_else(damaged)?;
    let line = database.reader(MOVES, first)?.read_vec(bytes)?;
    let mut line = line.as_slice();
    let required = crate::positions::home_pawns(target);
    for ply in 0.. {
        let found = position == *target;
        if line.is_empty() {
            return Ok(found.then_some(Occurrence { ply, next: None }));
        }
        if required & !crate::positions::home_pawns(&position) != 0 {
            break;
        }
        let legal = read_main_move(&mut line, &position)?;
        if found {
            return Ok(Some(Occurrence {
                ply,
                next: Some(legal.map_or(Move::Null, Move::Legal)),
            }));
        }
        advance(&mut position, legal)?;
    }
    Ok(None)
}

fn read_main_move(input: &mut impl Read, position: &Chess) -> io::Result<Option<shakmaty::Move>> {
    legal_move(u16::from_le_bytes(read_bytes(input)?), position)
}

/// The stored move in this position, or none for a null move.
pub(super) fn legal_move(word: u16, position: &Chess) -> io::Result<Option<shakmaty::Move>> {
    let coordinates = coordinates(word)?;
    if coordinates == UciMove::Null {
        Ok(None)
    } else {
        coordinates
            .to_move(position)
            .map(Some)
            .map_err(|_| damaged())
    }
}

pub(super) fn advance(position: &mut Chess, played: Option<shakmaty::Move>) -> io::Result<()> {
    match played {
        Some(legal) => position.play_unchecked(legal),
        None => *position = position.clone().swap_turn().map_err(|_| damaged())?,
    }
    Ok(())
}

fn coordinates(word: u16) -> io::Result<UciMove> {
    Ok(if word == u16::MAX {
        UciMove::Null
    } else {
        let promotion = match word >> 12 {
            0 => None,
            2 => Some(Role::Knight),
            3 => Some(Role::Bishop),
            4 => Some(Role::Rook),
            5 => Some(Role::Queen),
            _ => return Err(damaged()),
        };
        UciMove::Normal {
            from: Square::new(u32::from(word & 63)),
            to: Square::new(u32::from((word >> 6) & 63)),
            promotion,
        }
    })
}

/// Passes on the tag values with their numbers. One of them is in memory at a time.
pub(super) fn visit_values(
    database: &Database,
    mut visit: impl FnMut(u64, &str) -> io::Result<()>,
) -> io::Result<()> {
    let mut part = database.reader(VALUES, 0)?;
    let mut index = 0;
    while !part.fill_buf()?.is_empty() {
        visit(index, &read_string(&mut part, usize::MAX)?)?;
        index += 1;
    }
    if index != database.state.values {
        return Err(damaged());
    }
    Ok(())
}

/// Passes on the tag names and the numbers of the tag values of each game.
pub(super) fn visit_tags(
    database: &Database,
    mut visit: impl FnMut(&[(&str, u64)]) -> io::Result<()>,
) -> io::Result<()> {
    let names = read_dictionary(database.reader(NAMES, 0)?)?;
    let mut games = database.reader(GAMES, 0)?;
    let mut tags = Vec::new();
    for _ in 0..database.game_count() {
        Header::read(&mut games)?.skip_start(&mut games)?;
        tags.clear();
        for _ in 0..read_number(&mut games)? {
            let name = read_reference(&mut games, &names)?;
            let value = read_number(&mut games)?;
            if value >= database.state.values {
                return Err(damaged());
            }
            tags.push((name, value));
        }
        visit(&tags)?;
    }
    check_ends([&mut games])
}

fn read_dictionary(mut part: impl BufRead) -> io::Result<Vec<Box<str>>> {
    let mut entries = Vec::new();
    while !part.fill_buf()?.is_empty() {
        entries.push(read_string(&mut part, usize::MAX)?.into_boxed_str());
    }
    Ok(entries)
}

fn read_reference<'a>(part: &mut impl BufRead, dictionary: &'a [Box<str>]) -> io::Result<&'a str> {
    let index = usize::try_from(read_number(part)?).map_err(|_| damaged())?;
    dictionary.get(index).map(AsRef::as_ref).ok_or_else(damaged)
}

fn read_string(input: &mut impl BufRead, most: usize) -> io::Result<String> {
    let mut remaining = usize::try_from(read_number(input)?).map_err(|_| damaged())?;
    if remaining > most {
        return Err(damaged());
    }
    let mut bytes = Vec::new();
    while remaining > 0 {
        let buffer = input.fill_buf()?;
        let count = buffer.len().min(remaining);
        if count == 0 {
            return Err(damaged());
        }
        bytes.extend_from_slice(&buffer[..count]);
        input.consume(count);
        remaining -= count;
    }
    String::from_utf8(bytes).map_err(|_| damaged())
}

pub(super) fn damaged() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "damaged game data")
}

#[cfg(test)]
mod tests {
    use std::io;
    use std::mem;
    use std::path::Path;
    use std::sync::Barrier;
    use std::sync::atomic::Ordering;
    use std::thread;

    use shakmaty::Chess;
    use zobrist_core::game::GameBuilder;

    use super::{
        COMMENT, Decoder, END_GAME, Location, MAX_STORED_GAME_SIZE, SYMBOL, read_annotations,
        write_number,
    };
    use crate::Database;

    #[test]
    fn a_rejected_year_leaves_the_row_unallocated_for_the_next_match() {
        let database = Database::open(Path::new("tests/fixtures/clean.zobrist")).unwrap();
        let mut decoder = Decoder::new(&database, 0, Location::default()).unwrap();
        let mut line = Vec::new();
        let first = decoder
            .next_position(&Chess::new(), &mut line, true, Some(&(2025..=2025)))
            .unwrap()
            .unwrap();
        assert!(first.found.is_none());
        assert_eq!(first.tags.capacity(), 0);
        let second = decoder
            .next_position(&Chess::new(), &mut line, true, Some(&(2024..=2024)))
            .unwrap()
            .unwrap();
        assert_eq!(second.found.unwrap().ply, 0);
        assert_eq!(second.tags.len(), 7);
        assert_eq!(second.tags[4].name, "White");
        assert_eq!(second.tags[4].value, "Gamma");
    }

    #[test]
    fn threads_that_start_together_load_the_tag_values_once() {
        const THREADS: usize = 8;
        let open = || Database::open(Path::new("tests/fixtures/clean.zobrist")).unwrap();
        let bytes_read = |database: &Database| database.source.bytes_read.load(Ordering::Relaxed);
        let alone = open();
        super::Dictionary::loaded(&alone).unwrap();

        // Threads overlap by chance, so one round could miss a second load.
        for _ in 0..200 {
            let shared = open();
            let start = Barrier::new(THREADS);
            thread::scope(|scope| {
                for _ in 0..THREADS {
                    scope.spawn(|| {
                        start.wait();
                        super::Dictionary::loaded(&shared).unwrap();
                    });
                }
            });
            assert_eq!(bytes_read(&shared), bytes_read(&alone));
        }
    }

    #[test]
    fn a_value_that_the_collection_lacks_is_damage() {
        let database = Database::open(Path::new("tests/fixtures/clean.zobrist")).unwrap();
        let dictionary = super::Dictionary::loaded(&database).unwrap();
        let last = dictionary.values() - 1;
        assert!(dictionary.value(&database, last).is_ok());
        let added = super::Dictionary::of_added(&database, 0, 0).unwrap();
        assert!(added.value(&database, last).is_ok());
        for dictionary in [dictionary, &added] {
            let missing = dictionary.value(&database, last + 1).unwrap_err();
            assert_eq!(missing.kind(), std::io::ErrorKind::InvalidData);
        }
    }

    #[test]
    fn an_annotation_symbol_beyond_the_size_limit_is_refused() {
        let mut builder = GameBuilder::new(Vec::new(), Chess::new());
        builder
            .play_uci(shakmaty::uci::UciMove::from_ascii(b"e2e4").unwrap())
            .unwrap();
        let room = MAX_STORED_GAME_SIZE - builder.size() - mem::size_of::<String>();
        builder.comment(String::from_utf8(vec![0; room]).unwrap());
        assert_eq!(builder.size(), MAX_STORED_GAME_SIZE);

        let mut annotations = &[SYMBOL, 1, END_GAME][..];
        let result = read_annotations(&mut annotations, &mut io::empty(), &mut builder, 0);

        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn a_comment_beyond_the_size_limit_is_refused_before_it_is_read() {
        let mut builder = GameBuilder::new(Vec::new(), Chess::new());
        let mut bytes = vec![COMMENT];
        write_number(&mut bytes, MAX_STORED_GAME_SIZE as u64 + 1);
        bytes.extend_from_slice(b"the text");
        let mut annotations = bytes.as_slice();

        let result = read_annotations(&mut annotations, &mut io::empty(), &mut builder, 0);

        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(annotations, b"the text");
    }
}
