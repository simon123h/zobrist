//! Reads and writes PGN at the boundary of the game model.
//!
//! No game is dropped. A game that cannot be read completely keeps every move before its first
//! problem, and the [`Problem`] travels next to it in an [`Entry::Game`].

use std::cell::RefCell;
use std::collections::VecDeque;
use std::fmt;
use std::io::{self, Read, Write};
use std::mem;
use std::num::NonZeroU32;
use std::ops::{ControlFlow, Range};
use std::str;

use pgn_reader::{Nag as RawNag, RawComment, RawTag, Reader, SanPlus, Skip, Visitor};
use shakmaty::fen::Fen;
use shakmaty::san::San;
use shakmaty::uci::UciMove;
use shakmaty::{
    CastlingMode, Chess, Color, EnPassantMode, Outcome, Position, PositionError, Role, Setup,
    Square,
};

use crate::game::{
    AnnotationSymbol, Game, GameBuilder, MAX_GAME_SIZE, MAX_VARIATION_DEPTH, MainLine, MoveError,
    Steps, Tag, VariationError,
};

mod words;

use words::{LOOKAHEAD, Replacement, Scanner, Step, UNREAD, UNREAD_MOVE};

/// pgn-reader's default of 255 bytes fails or not depending on where a longer tag line falls in
/// its buffer, and real `Annotator` and `Event` tags can be longer.
const SUPPORTED_TAG_LINE_LENGTH: usize = 1 << 16;

const MAX_COMMENT_LENGTH: usize = 1 << 20;

/// The buffer of pgn-reader is twice the supported tag line length, and the reader keeps twice
/// that buffer.
const KEPT_BYTES: usize = 4 * SUPPORTED_TAG_LINE_LENGTH;

/// Reads every game of a PGN byte source in file order and hands each entry to `each`.
/// Streams, memory stays flat.
///
/// Each entry comes with its range in the source, counted in the bytes of the source as they
/// are on disk. The range starts at the first byte of the entry and ends behind its last byte
/// that is not white space, so text that the reader skips at the end of a game belongs to that
/// game. White space and byte order marks around an entry belong to no entry.
///
/// Returns `Err` when the source fails, after every entry that was finished before the failure
/// has been handed out. Damage inside the PGN text never ends the reading. The reader buffers
/// on its own, so pass a `File` directly.
pub fn read_games<R: Read>(source: R, each: impl FnMut(Entry)) -> io::Result<()> {
    read_entries(source, each, Input::File, usize::MAX)
}

/// Reads entries like [`read_games`], but requires a final main-line result marker
/// and stops on malformed tag or comment syntax. Check each entry for move errors.
pub fn read_complete_games(source: impl Read, each: impl FnMut(Entry)) -> io::Result<()> {
    read_entries(source, each, Input::Complete, usize::MAX)
}

/// Reads a framed PGN export. A damaged tag or comment returns an error even when an
/// earlier unsupported variant move already supplied the entry's first problem.
pub fn read_export_record(source: &[u8], each: impl FnMut(Entry)) -> io::Result<()> {
    read_entries(source, each, Input::Export, usize::MAX)
}

/// The most plies, counting every variation, that one saved analysis may hold.
const MAX_ANALYSIS_PLIES: usize = 50_000;

/// Whether [`read_single_game`] accepts the source.
#[must_use]
pub fn is_single_game(source: &[u8]) -> bool {
    read_single_game(source).is_some()
}

/// Reads one analysis. Refuses two games, a partial game, and a game with more than 50,000
/// plies across its main line and variations, which it stops building at that point.
#[must_use]
pub fn read_single_game(source: &[u8]) -> Option<Game> {
    read_single_game_within(source, MAX_ANALYSIS_PLIES)
}

fn read_single_game_within(source: &[u8], max_plies: usize) -> Option<Game> {
    let mut single = None;
    let mut clean = true;
    read_entries(
        source,
        |entry| match entry {
            Entry::Game {
                game,
                problem: None,
                ..
            } if single.is_none() => single = Some(*game),
            Entry::Game { .. } | Entry::StrayText { .. } => clean = false,
        },
        Input::Complete,
        max_plies,
    )
    .ok()?;
    single.filter(|_| clean)
}

#[derive(Clone, Copy)]
enum Input {
    File,
    Export,
    Complete,
}

/// Stops building games and returns an error once the source holds more than `max_plies`
/// moves, counting every variation.
fn read_entries(
    source: impl Read,
    each: impl FnMut(Entry),
    input: Input,
    max_plies: usize,
) -> io::Result<()> {
    let trail = RefCell::new(Trail::default());
    let mut reader = Reader::build(PreparedText::new(source, &trail))
        .set_supported_tag_line_length(SUPPORTED_TAG_LINE_LENGTH)
        .finish();
    let mut collector = Collector::new(each, &trail, max_plies);
    // pgn-reader tells its place only between two calls, as the bytes it holds unread.
    let place = |reader: &Reader<_>| trail.borrow().handed() - reader.buffer().len() as u64;
    loop {
        // `read_game` skips a byte order mark and then white space, and another mark can stand
        // behind that white space. The entry starts where asking again no longer moves the place.
        let mut start = place(&reader);
        loop {
            reader.has_more()?;
            let settled = place(&reader);
            if settled == start {
                break;
            }
            start = settled;
        }
        let start_in_source = {
            let mut trail = trail.borrow_mut();
            trail.forget_unread_words_before(start);
            trail.take_skipped_before(start);
            trail.start_at(start)?
        };
        collector.begin(start_in_source);
        let end = |reader| -> io::Result<EntryEnd> {
            let place = place(reader);
            let mut trail = trail.borrow_mut();
            Ok(EntryEnd {
                source_offset: trail.end_before(place)?,
                skips_text: trail.take_skipped_before(place),
            })
        };
        match reader.read_game(&mut collector) {
            Ok(Some(())) => {
                if collector.plies_left.is_none() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "more moves than the ply budget allows",
                    ));
                }
                if matches!(input, Input::Complete)
                    && (collector.result.is_none() || collector.invalid_ending)
                {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "expected one complete game with a final result on the main line",
                    ));
                }
                collector.finish(Some(end(&reader)?));
            }
            Ok(None) => {
                collector.finish_game_left_open(end(&reader)?);
                return Ok(());
            }
            Err(error) if matches!(input, Input::File) && is_damage(&error) => {
                collector.recover(end(&reader)?);
            }
            Err(error) => return Err(error),
        }
    }
}

/// Writes a single game as UTF-8 PGN, including a final newline.
/// The caller separates consecutive games with a blank line. Returns an error if the tags
/// cannot reproduce the starting position, or the reader cannot retain the tags or comments.
pub fn write_game(game: &Game, mut output: impl Write) -> io::Result<()> {
    let actual = game.start_position();
    // A game whose FEN tag was refused is stored without moves and with the standard position.
    // Earlier versions also refused the tags that `start_position` corrects now.
    let refused_fen = matches!(game.main_line(), MainLine::Empty { comments } if comments.is_empty())
        && actual.to_setup(EnPassantMode::Always) == Setup::initial()
        && !matches!(written_position(game.tags()), Some(Ok(_)));
    if !refused_fen {
        let start = start_position(game.tags()).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid FEN would discard the move text",
            )
        })?;
        if start.to_setup(EnPassantMode::Always) != actual.to_setup(EnPassantMode::Always)
            || start.castles().mode() != actual.castles().mode()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "PGN tags do not give the game's starting position",
            ));
        }
    }

    for (index, tag) in game.tags().iter().enumerate() {
        if index > 0 && game.tags()[0].name == tag.name {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "repeated first PGN tag would start a new game",
            ));
        }
        if tag.name.trim_ascii() != tag.name
            || tag.name.contains(['"', ']', '\n'])
            || tag.name.contains(MARKED_TAG_LINE)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "PGN tag cannot be read back unchanged",
            ));
        }
        let value = escaped_tag_value(&tag.name, &tag.value)?;
        writeln!(output, "[{} \"{value}\"]", tag.name)?;
    }
    if !game.tags().is_empty() {
        writeln!(output)?;
    }

    match game.main_line() {
        MainLine::Empty { comments } => {
            write_comments(comments, &mut output, "", " ", false)?;
        }
        MainLine::Moves(_) => {
            write_line(game.steps(), &mut output)?;
            output.write_all(b" ")?;
        }
    }
    writeln!(output, "{}", game.result())
}

pub(super) fn escaped_tag_value(name: &str, value: &str) -> io::Result<String> {
    if value.contains(MARKED_TAG_LINE) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "PGN tag cannot be read back unchanged",
        ));
    }
    if value.contains('\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("PGN tag {name} contains a line break"),
        ));
    }
    let value = value.replace('\\', "\\\\").replace('"', "\\\"");
    // The reader needs the bytes from '[' through the closing quote in one buffer.
    if name.len() + value.len() + 4 > SUPPORTED_TAG_LINE_LENGTH {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("PGN tag {name} exceeds the supported UTF-8 tag length"),
        ));
    }
    Ok(value)
}

fn write_line(steps: Steps<'_>, output: &mut impl Write) -> io::Result<()> {
    let mut number_black = true;
    let mut uninterrupted = false;
    for (index, step) in steps.enumerate() {
        if index > 0 {
            output.write_all(b" ")?;
        }
        let node = step.node();
        write_comments(node.comments_before(), output, "", " ", uninterrupted)?;
        let position = step.position_before();
        if position.turn() == Color::White {
            write!(output, "{}. ", position.fullmoves())?;
        } else if number_black || !node.comments_before().is_empty() {
            write!(output, "{}... ", position.fullmoves())?;
        }
        write!(output, "{}", step.notation())?;
        for AnnotationSymbol(number) in node.annotation_symbols() {
            write!(output, " ${number}")?;
        }
        write_comments(node.comments_after(), output, " ", "", false)?;
        for variation in step.variations() {
            output.write_all(b" (")?;
            write_line(variation, output)?;
            output.write_all(b")")?;
        }
        uninterrupted = node.variations().is_empty();
        number_black = !uninterrupted
            || !node.comments_after().is_empty()
            || !node.annotation_symbols().is_empty();
    }
    Ok(())
}

fn write_comments(
    comments: &[String],
    output: &mut impl Write,
    before: &str,
    after: &str,
    needs_before_marker: bool,
) -> io::Result<()> {
    for comment in comments {
        let comment = crate::comment::movetext(comment, needs_before_marker);
        validate_comment(&comment)
            .map_err(|reason| io::Error::new(io::ErrorKind::InvalidData, reason))?;
        write!(output, "{before}{{{comment}}}{after}")?;
    }
    Ok(())
}

pub(super) fn validate_comment(comment: &str) -> Result<(), &'static str> {
    if comment.contains('}') || comment.trim() != comment || comment.contains(MARKED_TAG_LINE) {
        return Err("PGN comment cannot be read back unchanged");
    }
    if comment.len() > MAX_COMMENT_LENGTH {
        return Err("PGN comment exceeds 1 MiB in UTF-8");
    }
    Ok(())
}

/// One thing found in a PGN source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Entry {
    /// A game.
    Game {
        /// Every tag, and every move before the first problem.
        game: Box<Game>,
        /// The first problem, when the game could not be read completely.
        problem: Option<Problem>,
        /// Where the game stands in the source, as [`read_games`] counts it. `None` for a game
        /// with only tags that another game follows, and for that other game, because
        /// pgn-reader reads the two as one and gives no place between them.
        range: Option<Range<u64>>,
        /// Whether the range holds text that the reader skipped without a problem: a comment
        /// behind `;`, a line that starts with `%`, a tag line without quotes, or a word in the
        /// moves that is not a move. Always `false` for a game without a range.
        skips_text: bool,
    },
    /// Text between two games that holds no tag, no move, no comment, and no result marker. It
    /// is not a game.
    StrayText {
        /// The number of games before it.
        after_game: u64,
        /// Where the text stands in the source, as [`read_games`] counts it.
        range: Range<u64>,
    },
}

/// Why a game could not be read completely. Not part of the game.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Problem {
    /// The number of the game in the source, counting from 1.
    pub game_number: u64,
    /// What went wrong, and where.
    pub reason: Reason,
}

/// What went wrong in a game. `Display` gives the text that `zobrist pgn check` prints.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reason {
    /// A move is not legal in its position. A null move is illegal in check.
    IllegalMove(MoveText),
    /// A move matches more than one legal move.
    AmbiguousMove(MoveText),
    /// A word that names a square or looks like castling is in no notation that the reader knows.
    UnreadableMove(MoveText),
    /// An annotation symbol came before the first move of a line.
    AnnotationWithoutMove(AnnotationSymbol),
    /// A variation came before the first move of a line, so it replaces nothing.
    VariationWithoutMove,
    /// A variation is nested inside more than [`MAX_VARIATION_DEPTH`] others.
    VariationTooDeep,
    /// The `FEN` tag cannot be read or is not a legal position. Castling rights and an en passant
    /// square that the board rules out are left out instead. The game starts from the
    /// standard position and keeps no moves. The tag stays in the tag list as written.
    InvalidFen,
    /// A tag line is longer than the reader accepts, or the source ends inside it. The game
    /// keeps its other tags.
    UnreadableTagLine,
    /// A comment is still open at the end of the source.
    UnclosedComment,
    /// A comment holds more than a mebibyte. It is not kept.
    CommentTooLong,
    /// The game takes more memory than [`MAX_GAME_SIZE`]. It keeps what came before that.
    GameTooLong,
}

/// A move that failed, with its place in the game.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MoveText {
    /// The move as shakmaty writes it, like `Ke3`. `0-0` in a file shows as `O-O`. An unreadable
    /// move is the word in the file.
    pub text: String,
    /// The fullmove number, like 2 in `2. Ke3`.
    pub number: NonZeroU32,
    /// The side that tried the move.
    pub side: Color,
}

impl fmt::Display for Reason {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Reason::IllegalMove(move_text) => write!(formatter, "illegal move {move_text}"),
            Reason::AmbiguousMove(move_text) => write!(formatter, "ambiguous move {move_text}"),
            Reason::UnreadableMove(move_text) => write!(formatter, "cannot read move {move_text}"),
            Reason::AnnotationWithoutMove(AnnotationSymbol(number)) => write!(
                formatter,
                "annotation symbol ${number} before the first move of a line"
            ),
            Reason::VariationWithoutMove => {
                formatter.write_str("variation before the first move of a line")
            }
            Reason::VariationTooDeep => write!(
                formatter,
                "variation is nested more than {MAX_VARIATION_DEPTH} deep"
            ),
            Reason::InvalidFen => formatter.write_str("FEN tag is not a legal position"),
            Reason::UnreadableTagLine => formatter.write_str("tag line is too long or not closed"),
            Reason::UnclosedComment => formatter
                .write_str("comment is not closed, the rest of the file was read as its text"),
            Reason::CommentTooLong => formatter.write_str("comment is too long to read"),
            Reason::GameTooLong => formatter.write_str("game is too long to read whole"),
        }
    }
}

impl fmt::Display for MoveText {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let side = match self.side {
            Color::White => "White's",
            Color::Black => "Black's",
        };
        write!(
            formatter,
            "\"{}\" at {side} move {}",
            self.text, self.number
        )
    }
}

/// The visitor behind [`read_games`]. All state lives here and not in pgn-reader's per-game
/// values, because pgn-reader drops those when `read_game` returns an error, and the game read
/// so far must survive that error. It hands each entry to `each` the moment the entry is
/// finished, because one `read_game` call can finish many games.
///
/// It never returns `ControlFlow::Break`, because a break makes pgn-reader skip the result
/// marker.
struct Collector<'trail, F> {
    each: F,
    trail: &'trail RefCell<Trail>,
    games: u64,
    phase: Phase,
    problem: Option<Problem>,
    result: Option<Outcome>,
    invalid_ending: bool,
    /// Whether the entry holds more than words that cannot be read, so that it is a game and not
    /// stray text.
    holds_more_than_words: bool,
    comment: Vec<u8>,
    start: Start,
    /// How many more moves the source may hold. `None` once it held one too many, and from
    /// then on no game grows.
    plies_left: Option<usize>,
}

/// Where in the source the entry that is being read starts.
enum Start {
    /// No entry is open, so the next call of pgn-reader opens one at its place.
    Unset,
    At(u64),
    /// The entry follows a game with only tags. pgn-reader read both in one call.
    Unknown,
}

/// Where the entry that was read ends in the source, and whether pgn-reader skipped text in it.
struct EntryEnd {
    source_offset: u64,
    skips_text: bool,
}

enum Phase {
    /// The tags so far and their size.
    Tags(Vec<Tag>, usize),
    Moves(Box<GameBuilder>),
}

impl Default for Phase {
    fn default() -> Phase {
        Phase::Tags(Vec::new(), 0)
    }
}

impl<'trail, F: FnMut(Entry)> Collector<'trail, F> {
    fn new(each: F, trail: &'trail RefCell<Trail>, max_plies: usize) -> Collector<'trail, F> {
        Collector {
            each,
            trail,
            games: 0,
            phase: Phase::default(),
            problem: None,
            result: None,
            invalid_ending: false,
            holds_more_than_words: false,
            comment: Vec::new(),
            start: Start::Unset,
            plies_left: Some(max_plies),
        }
    }

    fn begin(&mut self, start: u64) {
        if matches!(self.start, Start::Unset) {
            self.start = Start::At(start);
        }
    }

    fn unfrozen_builder(&mut self) -> Option<&mut GameBuilder> {
        match &mut self.phase {
            Phase::Moves(builder) if self.problem.is_none() && self.plies_left.is_some() => {
                Some(builder)
            }
            Phase::Moves(_) | Phase::Tags(..) => None,
        }
    }

    fn record_first_problem(&mut self, reason: Reason) {
        if self.problem.is_none() {
            self.problem = Some(Problem {
                game_number: self.games + 1,
                reason,
            });
        }
    }

    /// Freezes a game that takes too much memory with what it holds.
    fn limit_size(&mut self) {
        if self
            .unfrozen_builder()
            .is_some_and(|builder| builder.size() > MAX_GAME_SIZE)
        {
            self.record_first_problem(Reason::GameTooLong);
        }
    }

    fn start_moves(&mut self, tags: Vec<Tag>) -> GameBuilder {
        let start = start_position(&tags).unwrap_or_else(|| {
            self.record_first_problem(Reason::InvalidFen);
            Chess::default()
        });
        GameBuilder::new(tags, start)
    }

    /// Sorts damage by phase. pgn-reader reports a tag line longer than its buffer, which happens
    /// only in the tags, and a comment open at the end of the source, which happens only in the
    /// move text. After a skipped tag line the next `read_game` continues the same game.
    fn recover(&mut self, end: EntryEnd) {
        match &mut self.phase {
            Phase::Tags(..) => self.record_first_problem(Reason::UnreadableTagLine),
            Phase::Moves(_) => {
                let text = decode_utf8_or_latin1(&self.comment).trim().to_owned();
                if let Some(builder) = self.unfrozen_builder() {
                    builder.comment(text);
                }
                self.record_first_problem(Reason::UnclosedComment);
                self.finish(Some(end));
            }
        }
    }

    fn collect_comment(&mut self, bytes: &[u8]) {
        self.holds_more_than_words = true;
        if self.unfrozen_builder().is_none() {
            return;
        }
        if self.comment.len() + bytes.len() > MAX_COMMENT_LENGTH {
            self.comment.clear();
            self.record_first_problem(Reason::CommentTooLong);
            return;
        }
        self.comment.extend_from_slice(bytes);
    }

    fn finish_game_left_open(&mut self, end: EntryEnd) {
        if self.problem.is_some() {
            self.finish(Some(end));
        }
    }

    fn finish(&mut self, end: Option<EntryEnd>) {
        let (range, skips_text) = match (mem::replace(&mut self.start, Start::Unset), end) {
            (Start::At(start), Some(end)) => (Some(start..end.source_offset), end.skips_text),
            _ => (None, false),
        };
        let builder = match mem::take(&mut self.phase) {
            Phase::Moves(builder) => *builder,
            Phase::Tags(tags, _) => self.start_moves(tags),
        };
        let marker = self.result.take();
        let result = marker
            .or_else(|| result_tag(&builder.tags))
            .unwrap_or(Outcome::Unknown);
        let game = builder.finish(result);
        let problem = self.problem.take();
        self.comment.clear();
        let holds_more_than_words = mem::take(&mut self.holds_more_than_words);
        let holds_nothing = marker.is_none()
            && problem.as_ref().is_none_or(|problem| {
                matches!(problem.reason, Reason::UnreadableMove(_)) && !holds_more_than_words
            })
            && game.tags().is_empty()
            && matches!(game.main_line(), MainLine::Empty { comments } if comments.is_empty());
        let entry = match range {
            // An entry without a range has a tag, so it is never stray text.
            Some(range) if holds_nothing => Entry::StrayText {
                after_game: self.games,
                range,
            },
            range => {
                self.games += 1;
                Entry::Game {
                    game: Box::new(game),
                    problem,
                    range,
                    skips_text,
                }
            }
        };
        (self.each)(entry);
    }
}

impl<F: FnMut(Entry)> Visitor for Collector<'_, F> {
    type Tags = ();
    type Movetext = ();
    type Output = ();

    fn begin_tags(&mut self) -> ControlFlow<()> {
        ControlFlow::Continue(())
    }

    fn tag(&mut self, _tags: &mut (), name: &[u8], value: RawTag<'_>) -> ControlFlow<()> {
        let tag = Tag {
            name: decode_utf8_or_latin1(name.trim_ascii()),
            value: decode_utf8_or_latin1(&value.decode()),
        };
        // pgn-reader skips empty lines between tag lines, so after a game without move text the
        // next game arrives in the same tag section. Every game of a file starts with the same
        // tag, so the name of the first tag coming back marks the next game.
        if let Phase::Tags(tags, _) = &self.phase
            && tags.first().is_some_and(|first| first.name == tag.name)
        {
            self.finish(None);
            self.start = Start::Unknown;
        }
        if let Phase::Tags(tags, size) = &mut self.phase {
            *size += tag.size();
            if *size <= MAX_GAME_SIZE {
                tags.push(tag);
            } else {
                self.record_first_problem(Reason::GameTooLong);
            }
        }
        ControlFlow::Continue(())
    }

    fn begin_movetext(&mut self, _tags: ()) -> ControlFlow<()> {
        self.phase = match mem::take(&mut self.phase) {
            Phase::Tags(tags, _) => Phase::Moves(Box::new(self.start_moves(tags))),
            moves @ Phase::Moves(_) => moves,
        };
        ControlFlow::Continue(())
    }

    fn san(&mut self, _movetext: &mut (), san_plus: SanPlus) -> ControlFlow<()> {
        self.invalid_ending |= self.result.is_some();
        self.plies_left = self.plies_left.and_then(|left| left.checked_sub(1));
        let is_unread = san_plus.san == UNREAD_MOVE;
        self.holds_more_than_words |= !is_unread;
        let Some(builder) = self.unfrozen_builder() else {
            return ControlFlow::Continue(());
        };
        if is_unread {
            let position = builder.position();
            let (number, side) = (position.fullmoves(), position.turn());
            let text = self.trail.borrow_mut().next_unread_word();
            self.record_first_problem(Reason::UnreadableMove(MoveText { text, number, side }));
            return ControlFlow::Continue(());
        }
        let played = match builder.play(san_plus.san) {
            Err(MoveError::IllegalMove) => builder.play(as_meant(san_plus.san, builder.position())),
            played => played,
        };
        if let Err(error) = played {
            let position = builder.position();
            let move_text = MoveText {
                text: san_plus.to_string(),
                number: position.fullmoves(),
                side: position.turn(),
            };
            self.record_first_problem(match error {
                MoveError::IllegalMove => Reason::IllegalMove(move_text),
                MoveError::AmbiguousMove => Reason::AmbiguousMove(move_text),
            });
        }
        self.limit_size();
        ControlFlow::Continue(())
    }

    fn nag(&mut self, _movetext: &mut (), nag: RawNag) -> ControlFlow<()> {
        self.holds_more_than_words = true;
        let symbol = AnnotationSymbol(nag.0);
        if let Some(builder) = self.unfrozen_builder()
            && builder.annotate(symbol).is_err()
        {
            self.record_first_problem(Reason::AnnotationWithoutMove(symbol));
        }
        self.limit_size();
        ControlFlow::Continue(())
    }

    fn partial_comment(&mut self, _movetext: &mut (), comment: RawComment<'_>) -> ControlFlow<()> {
        self.collect_comment(comment.as_bytes());
        ControlFlow::Continue(())
    }

    fn comment(&mut self, _movetext: &mut (), comment: RawComment<'_>) -> ControlFlow<()> {
        self.collect_comment(comment.as_bytes());
        let text = decode_utf8_or_latin1(&self.comment).trim().to_owned();
        self.comment.clear();
        if let Some(builder) = self.unfrozen_builder() {
            builder.movetext_comment(text);
        }
        self.limit_size();
        ControlFlow::Continue(())
    }

    fn begin_variation(&mut self, _movetext: &mut ()) -> ControlFlow<(), Skip> {
        self.holds_more_than_words = true;
        self.invalid_ending |= self.result.is_some();
        let Some(builder) = self.unfrozen_builder() else {
            return ControlFlow::Continue(Skip(true));
        };
        let reason = match builder.begin_variation() {
            Ok(()) => return ControlFlow::Continue(Skip(false)),
            Err(VariationError::NoMove) => Reason::VariationWithoutMove,
            Err(VariationError::TooDeep) => Reason::VariationTooDeep,
        };
        // pgn-reader still delivers the closing `)` of a skipped variation. The game is frozen
        // from here, so that `)` cannot close a variation of the builder.
        self.record_first_problem(reason);
        ControlFlow::Continue(Skip(true))
    }

    fn end_variation(&mut self, _movetext: &mut ()) -> ControlFlow<()> {
        if let Phase::Moves(builder) = &mut self.phase {
            self.invalid_ending |= !builder.in_variation();
            if self.problem.is_none() && self.plies_left.is_some() {
                builder.end_variation();
            }
        }
        ControlFlow::Continue(())
    }

    fn outcome(&mut self, _movetext: &mut (), outcome: Outcome) -> ControlFlow<()> {
        self.invalid_ending |= self.result.is_some()
            || matches!(&self.phase, Phase::Moves(builder) if builder.in_variation());
        self.result = Some(outcome);
        ControlFlow::Continue(())
    }

    // `read_games` finishes the entry behind this call, where it knows the place of pgn-reader.
    fn end_game(&mut self, _movetext: ()) {}
}

/// Whether a `read_game` error is one of pgn-reader's two errors for damage in the text. Every
/// other error comes from the source, and a source can fail with `InvalidData` as well.
fn is_damage(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::InvalidData
        && matches!(
            error.to_string().as_str(),
            "unterminated tag" | "unterminated comment"
        )
}

fn result_tag(tags: &[Tag]) -> Option<Outcome> {
    let tag = tags.iter().find(|tag| tag.name == "Result")?;
    tag.value.parse().ok()
}

fn start_position(tags: &[Tag]) -> Option<Chess> {
    written_position(tags)?
        .or_else(PositionError::ignore_invalid_castling_rights)
        .or_else(PositionError::ignore_invalid_ep_square)
        .ok()
}

/// The start position exactly as the tags give it. `None` when the `FEN` tag cannot be read.
fn written_position(tags: &[Tag]) -> Option<Result<Chess, PositionError<Chess>>> {
    let Some(fen_tag) = tags.iter().find(|tag| tag.name == "FEN") else {
        return Some(Ok(Chess::default()));
    };
    let fen = Fen::from_ascii(fen_tag.value.as_bytes()).ok()?;
    let mode = CastlingMode::detect(fen.as_setup());
    Some(fen.into_position(mode))
}

/// The notation of a move that some programs write without the letter of its piece, as in
/// `g1f3`, or with a missing or extra capture mark. A pawn move without a file stays as written,
/// because `d5` names no capture.
fn as_meant(san: San, position: &Chess) -> San {
    match san {
        San::Normal {
            role: Role::Pawn,
            file: Some(file),
            rank: Some(rank),
            to,
            promotion,
            ..
        } => UciMove::Normal {
            from: Square::from_coords(file, rank),
            to,
            promotion,
        }
        .to_move(position)
        .map_or(san, |named| San::from_move(position, named)),
        San::Normal {
            role,
            file,
            rank,
            capture,
            to,
            promotion,
        } if role != Role::Pawn || file.is_some() => San::Normal {
            role,
            file,
            rank,
            capture: !capture,
            to,
            promotion,
        },
        San::Normal { .. } | San::Castle(_) | San::Put { .. } | San::Null => san,
    }
}

fn decode_utf8_or_latin1(bytes: &[u8]) -> String {
    match str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => bytes.iter().copied().map(char::from).collect(),
    }
}

/// The newest bytes that pgn-reader was handed. pgn-reader tells only how many bytes it holds
/// unread, so the reader keeps the bytes itself to turn that place into an offset of the source
/// and to step back from it over white space.
#[derive(Default)]
struct Trail {
    kept: Vec<u8>,
    /// How many bytes pgn-reader was handed before `kept`.
    kept_start: u64,
    /// The source offset behind the last byte that left `kept` and is not white space.
    end_before_kept: u64,
    /// Where the bytes that pgn-reader was handed leave the source: from which of those bytes on,
    /// and the source offset of that byte.
    turns: Vec<(u64, u64)>,
    /// The words that [`UNREAD`] stands for, each with its place in the bytes handed out.
    unread_words: VecDeque<(u64, String)>,
    /// Where pgn-reader skips text, as places in the bytes handed out.
    skipped: VecDeque<u64>,
}

impl Trail {
    fn handed(&self) -> u64 {
        self.kept_start + self.kept.len() as u64
    }

    fn hand(&mut self, bytes: &[u8]) {
        if self.kept.len() >= 2 * KEPT_BYTES {
            let dropped = self.kept.len() - KEPT_BYTES;
            if let Some(end) = self.end_in(&self.kept[..dropped]) {
                self.end_before_kept = end;
            }
            self.kept.drain(..dropped);
            self.kept_start += dropped as u64;
            let passed = self.turns_up_to(self.kept_start);
            self.turns.drain(..passed.saturating_sub(1));
        }
        self.kept.extend_from_slice(bytes);
    }

    /// Whether the last line ends with an annotation symbol like `$1`. A tag line has none.
    fn ends_with_symbol(&self) -> bool {
        let line = self.kept.rsplit(|byte| *byte == b'\n').next();
        line.is_some_and(|line| {
            !line.starts_with(b"[")
                && line.iter().rfind(|byte| !byte.is_ascii_digit()) == Some(&b'$')
        })
    }

    fn turns_up_to(&self, handed: u64) -> usize {
        self.turns.partition_point(|(from, _)| *from <= handed)
    }

    /// The next byte handed out stands at this offset of the source.
    fn turn_to(&mut self, source_offset: u64) {
        self.turns.push((self.handed(), source_offset));
    }

    fn in_source(&self, handed: u64) -> u64 {
        let turn = self.turns[..self.turns_up_to(handed)].last();
        turn.map_or(handed, |(from, source_offset)| {
            source_offset + (handed - from)
        })
    }

    /// Notes the word that the next bytes handed out stand for.
    fn add_unread_word(&mut self, word: String) {
        // pgn-reader does not hand on the words of a skipped variation. It never falls further
        // behind than this, so the words before were skipped and memory stays flat.
        let passed = self.handed().saturating_sub(KEPT_BYTES as u64);
        self.forget_unread_words_before(passed);
        self.unread_words.push_back((self.handed(), word));
    }

    fn forget_unread_words_before(&mut self, handed: u64) {
        while (self.unread_words.front()).is_some_and(|(place, _)| *place < handed) {
            self.unread_words.pop_front();
        }
    }

    fn next_unread_word(&mut self) -> String {
        let word = self.unread_words.pop_front();
        word.map_or_else(|| UNREAD.to_owned(), |(_, word)| word)
    }

    /// Notes that pgn-reader will skip text this many bytes behind those handed out so far.
    fn add_skipped(&mut self, ahead: usize) {
        // pgn-reader never falls further behind than this. The places before belong to the entry
        // that it reads now, so one of them is enough and memory stays flat.
        let passed = self.handed().saturating_sub(KEPT_BYTES as u64);
        while self.skipped.get(1).is_some_and(|place| *place < passed) {
            self.skipped.pop_front();
        }
        self.skipped.push_back(self.handed() + ahead as u64);
    }

    /// Forgets the skipped text before a place, and returns whether there was any.
    fn take_skipped_before(&mut self, handed: u64) -> bool {
        let count = self.skipped.partition_point(|place| *place < handed);
        self.skipped.drain(..count);
        count > 0
    }

    /// The source offset behind the last of the first kept bytes that is not white space.
    fn end_in(&self, kept: &[u8]) -> Option<u64> {
        let last = kept
            .iter()
            .rposition(|byte| !matches!(byte, b' ' | b'\t' | b'\r' | b'\n'))?;
        Some(self.in_source(self.kept_start + last as u64) + 1)
    }

    /// pgn-reader does not say how many bytes it buffers. If it ever holds more unread bytes
    /// than `KEPT_BYTES`, fail here and do not report a wrong range.
    fn kept_before(&self, place: u64) -> io::Result<&[u8]> {
        place
            .checked_sub(self.kept_start)
            .and_then(|length| self.kept.get(..usize::try_from(length).ok()?))
            .ok_or_else(|| io::Error::other("pgn-reader fell behind the bytes kept for it"))
    }

    fn start_at(&self, place: u64) -> io::Result<u64> {
        self.kept_before(place)?;
        Ok(self.in_source(place))
    }

    fn end_before(&self, place: u64) -> io::Result<u64> {
        let kept = self.kept_before(place)?;
        Ok(self.end_in(kept).unwrap_or(self.end_before_kept))
    }
}

const MARKED_TAG_LINE: &str = "\u{feff}[";

/// The text of the source as pgn-reader can read it.
///
/// Removes a UTF-8 byte order mark directly in front of `[`. At the start of a line, or of the
/// source, the mark is dropped. Anywhere else it becomes a line break.
///
/// Files joined from several files carry such marks. pgn-reader skips a mark only at the very
/// start of a game, before it skips whitespace, so a mark after an empty line would hide the
/// tag line behind it. A file joined without a final line break puts the mark at the end of the
/// last line of move text, and the line break makes the tag line behind it start a line.
///
/// Rewrites moves in other notations, and puts [`UNREAD`] in place of a move that cannot be
/// read, because pgn-reader skips both without a report.
///
/// Also ends the source with a line break behind an annotation symbol like `$1`, because
/// pgn-reader drops a symbol that no other byte follows.
struct PreparedText<'trail, R> {
    source: R,
    trail: &'trail RefCell<Trail>,
    buffer: Box<[u8]>,
    start: usize,
    end: usize,
    /// No marked tag line starts before this place in the buffer.
    unmarked_end: usize,
    /// The source offset of `start`.
    source_offset: u64,
    at_line_start: bool,
    source_done: bool,
    scanner: Scanner,
    /// How many bytes from `start` on go to pgn-reader as they are.
    kept: usize,
    /// What pgn-reader gets behind the kept bytes in place of the next bytes.
    replacement: Option<Replacement>,
}

impl<'trail, R: Read> PreparedText<'trail, R> {
    fn new(source: R, trail: &'trail RefCell<Trail>) -> PreparedText<'trail, R> {
        PreparedText {
            source,
            trail,
            buffer: vec![0; 1 << 16].into_boxed_slice(),
            start: 0,
            end: 0,
            unmarked_end: 0,
            source_offset: 0,
            at_line_start: true,
            source_done: false,
            scanner: Scanner::new(),
            kept: 0,
            replacement: None,
        }
    }

    fn refill(&mut self) -> io::Result<()> {
        self.buffer.copy_within(self.start..self.end, 0);
        self.end -= self.start;
        self.start = 0;
        // Set before the read, because the source can fail.
        self.unmarked_end = 0;
        let read = self.source.read(&mut self.buffer[self.end..])?;
        if read == 0 {
            self.source_done = true;
        }
        self.end += read;
        self.find_mark();
        Ok(())
    }

    fn find_mark(&mut self) {
        let mark = MARKED_TAG_LINE.as_bytes();
        let window = &self.buffer[self.start..self.end];
        let mut searched = 0;
        while let Some(found) = window[searched..].iter().position(|byte| *byte == mark[0]) {
            let rest = &window[searched + found..];
            if rest.starts_with(mark) || (rest.len() < mark.len() && !self.source_done) {
                self.unmarked_end = self.start + searched + found;
                return;
            }
            searched += found + 1;
        }
        self.unmarked_end = self.end;
    }

    fn at_mark(&self) -> bool {
        self.buffer[self.unmarked_end..self.end].starts_with(MARKED_TAG_LINE.as_bytes())
    }

    fn consume(&mut self, bytes: usize) {
        self.start += bytes;
        self.source_offset += bytes as u64;
    }

    /// Passes the bytes that stay as they are, up to the next replacement.
    fn scan(&mut self, text_ends: bool) {
        while self.replacement.is_none() {
            let text = &self.buffer[self.start + self.kept..self.unmarked_end];
            if text.is_empty() || (text.len() < LOOKAHEAD && !text_ends) {
                return;
            }
            match self.scanner.step(text) {
                Step::Keep(length) => self.kept += length,
                Step::KeepSkipped(length) => {
                    self.trail.borrow_mut().add_skipped(self.kept);
                    self.kept += length;
                }
                Step::Replace(replacement) => self.replacement = Some(replacement),
            }
        }
    }

    fn hand_kept(&mut self, out: &mut [u8]) -> usize {
        let count = self.kept.min(out.len());
        let bytes = &self.buffer[self.start..self.start + count];
        out[..count].copy_from_slice(bytes);
        self.trail.borrow_mut().hand(bytes);
        self.at_line_start = bytes[count - 1] == b'\n';
        self.kept -= count;
        self.consume(count);
        count
    }

    /// Hands out the last byte on its own, because it stands for the last byte of the source
    /// text: an entry that ends here ends behind that byte.
    fn hand_replacement(&mut self, mut replacement: Replacement, out: &mut [u8]) -> usize {
        let mut trail = self.trail.borrow_mut();
        if let Some(word) = replacement.unread_word.take() {
            trail.add_unread_word(word);
        }
        let count = (replacement.by.len() - 1).clamp(1, out.len());
        let is_last = count == replacement.by.len();
        if is_last {
            trail.turn_to(self.source_offset + replacement.length as u64 - 1);
        }
        out[..count].copy_from_slice(&replacement.by[..count]);
        trail.hand(&replacement.by[..count]);
        drop(trail);
        if is_last {
            self.consume(replacement.length);
        } else {
            replacement.by.drain(..count);
            self.replacement = Some(replacement);
        }
        self.at_line_start = false;
        count
    }
}

impl<R: Read> Read for PreparedText<'_, R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        loop {
            if self.kept > 0 {
                return Ok(self.hand_kept(out));
            }
            if let Some(replacement) = self.replacement.take() {
                return Ok(self.hand_replacement(replacement, out));
            }
            let at_mark = self.at_mark();
            let text_ends = at_mark || self.source_done;
            if !text_ends && self.unmarked_end - self.start < LOOKAHEAD {
                self.refill()?;
                continue;
            }
            if self.start < self.unmarked_end {
                self.scan(text_ends);
                continue;
            }
            if at_mark {
                self.scanner.pass_mark(!self.at_line_start);
                self.consume(3);
                self.find_mark();
                let mut trail = self.trail.borrow_mut();
                if self.at_line_start {
                    trail.turn_to(self.source_offset);
                    continue;
                }
                // The line break stands for the last byte of the mark.
                trail.turn_to(self.source_offset - 1);
                out[0] = b'\n';
                trail.hand(b"\n");
                self.at_line_start = true;
                return Ok(1);
            }
            let mut trail = self.trail.borrow_mut();
            if !trail.ends_with_symbol() {
                return Ok(0);
            }
            out[0] = b'\n';
            trail.hand(b"\n");
            return Ok(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::read_single_game_within;

    #[test]
    fn accepts_a_main_line_of_exactly_the_ply_budget_and_rejects_one_ply_more() {
        let source = b"1. e4 e5 2. Nf3 *";
        assert!(read_single_game_within(source, 3).is_some());
        assert!(read_single_game_within(source, 2).is_none());
    }

    #[test]
    fn counts_the_plies_of_variations_and_nested_variations_against_the_budget() {
        let source = b"1. e4 (1. d4 d5 (1... Nf6)) e5 *";
        assert!(read_single_game_within(source, 5).is_some());
        assert!(read_single_game_within(source, 4).is_none());
    }

    #[test]
    fn counts_no_comment_or_annotation_symbol_against_the_budget() {
        let source = b"{before} 1. e4 $1 {after} e5 {end} 1-0";
        assert!(read_single_game_within(source, 2).is_some());
        assert!(read_single_game_within(source, 1).is_none());
    }

    #[test]
    fn rejects_invalid_input_that_fits_the_budget() {
        assert!(read_single_game_within(b"1. e4 Ke3 *", 100).is_none());
        assert!(read_single_game_within(b"1. e4 e5", 100).is_none());
        assert!(read_single_game_within(b"1. e4 * 1. d4 *", 100).is_none());
        assert!(read_single_game_within(b"1. e4 {open", 100).is_none());
        assert!(read_single_game_within(b"", 100).is_none());
    }
}
