//! The picture of an open game, which holds everything that a view draws for it.

use std::io;

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Color, EnPassantMode, KnownOutcome, Outcome, Position, Role, fen::Fen};
use ts_rs::TS;
use zobrist_core::comment::{Evaluation, MoveReadings};
use zobrist_core::editor::{self, GameEditor, Place, PlacedStep, board_target};
use zobrist_core::game::{self, AnnotationSymbol, Game, MainLine, Move};
use zobrist_core::openings::Opening;
use zobrist_core::pgn::{self, Entry};
use zobrist_core::puzzle;

use crate::drawing::BoardShapes;

/// The recorded outcome of the game.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum GameResult {
    /// White won.
    WhiteWin,
    /// Black won.
    BlackWin,
    /// The game was drawn.
    Draw,
    /// The outcome is unknown.
    Unknown,
}

impl From<GameResult> for Outcome {
    fn from(result: GameResult) -> Self {
        match result {
            GameResult::WhiteWin => Self::Known(KnownOutcome::Decisive {
                winner: Color::White,
            }),
            GameResult::BlackWin => Self::Known(KnownOutcome::Decisive {
                winner: Color::Black,
            }),
            GameResult::Draw => Self::Known(KnownOutcome::Draw),
            GameResult::Unknown => Self::Unknown,
        }
    }
}

impl From<Outcome> for GameResult {
    fn from(result: Outcome) -> Self {
        match result {
            Outcome::Known(KnownOutcome::Decisive {
                winner: Color::White,
            }) => Self::WhiteWin,
            Outcome::Known(KnownOutcome::Decisive {
                winner: Color::Black,
            }) => Self::BlackWin,
            Outcome::Known(KnownOutcome::Draw) => Self::Draw,
            Outcome::Unknown => Self::Unknown,
        }
    }
}

// The same spelling crosses the wire in a request, the current selection, and the notation.
macro_rules! wire_symbols {
    ($(#[$doc:meta])* $name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        $(#[$doc])*
        #[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
        pub enum $name {
            $(
                #[doc = $text]
                #[serde(rename = $text)]
                $variant,
            )+
        }

        impl $name {
            fn text(self) -> &'static str {
                match self { $(Self::$variant => $text,)+ }
            }
        }

        impl From<editor::$name> for $name {
            fn from(symbol: editor::$name) -> Self {
                match symbol { $(editor::$name::$variant => Self::$variant,)+ }
            }
        }

        impl From<$name> for editor::$name {
            fn from(symbol: $name) -> Self {
                match symbol { $($name::$variant => Self::$variant,)+ }
            }
        }
    };
}

wire_symbols! {
    /// The player's assessment of a move.
    MoveSymbol {
        Good => "!", Mistake => "?", Brilliant => "!!", Blunder => "??",
        Interesting => "!?", Dubious => "?!",
    }
}

wire_symbols! {
    /// The player's assessment of a position.
    PositionSymbol {
        Equal => "=", Unclear => "∞", WhiteSlight => "⩲", BlackSlight => "⩱",
        WhiteClear => "±", BlackClear => "∓", WhiteDecisive => "+-", BlackDecisive => "-+",
    }
}

/// The first game of a text that the player pasted.
pub struct PastedGame {
    /// The game with the moves before its first problem.
    pub game: Game,
    /// What was kept of a game that ends in damaged text.
    pub problem: Option<String>,
    /// How many games the text holds after this one.
    pub further: usize,
}

/// Reads the first game of a text that the player pasted and counts the games after it.
#[must_use]
pub fn first_game(text: &str) -> Option<PastedGame> {
    let mut first = None;
    let mut further = 0;
    pgn::read_games(text.as_bytes(), |entry| {
        if let Entry::Game { game, problem, .. } = entry {
            if first.is_none() {
                first = Some((game, problem));
            } else {
                further += 1;
            }
        }
    })
    .ok()?;
    let (game, problem) = first?;
    let problem = problem.map(|problem| {
        let moves = game.counts().main_line_moves;
        let noun = if moves == 1 { "move" } else { "moves" };
        format!("{}, {moves} {noun} kept", problem.reason)
    });
    Some(PastedGame {
        game: *game,
        problem,
        further,
    })
}

/// Writes one game as PGN, including its final newline.
pub fn pgn_text(game: &Game) -> io::Result<String> {
    let mut bytes = Vec::new();
    pgn::write_game(game, &mut bytes)?;
    String::from_utf8(bytes).map_err(io::Error::other)
}

/// Everything that a view draws of one game, taken from the same editor position.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EditorPicture {
    edit_revision: usize,
    tags: Vec<Tag>,
    result: GameResult,
    fen: String,
    turn: Side,
    in_check: bool,
    legal_moves: Vec<LegalMove>,
    /// The opening on the board, or the last one before the moves left the known names.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    opening: Option<OpeningName>,
    #[serde(flatten)]
    current: CurrentPlace,
    #[serde(flatten)]
    shapes: BoardShapes,
    /// The comment at the place, without the values that the view shows on their own.
    comment: String,
    /// Whether an edit can be taken back.
    pub can_undo: bool,
    /// Whether an edit that was taken back can return.
    pub can_redo: bool,
    /// The texts of a game without moves.
    pub start_comments: Vec<String>,
    place: Vec<usize>,
    notation: Vec<NotationMove>,
}

/// One tag of the PGN.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct Tag {
    name: String,
    value: String,
}

impl From<&game::Tag> for Tag {
    fn from(tag: &game::Tag) -> Self {
        Self {
            name: tag.name.clone(),
            value: tag.value.clone(),
        }
    }
}

/// An opening by its ECO code and its name.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct OpeningName {
    code: &'static str,
    name: &'static str,
}

impl From<Opening> for OpeningName {
    fn from(Opening { code, name }: Opening) -> Self {
        Self { code, name }
    }
}

/// What the view shows about the selected move.
#[derive(Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CurrentPlace {
    in_variation: bool,
    has_next_move: bool,
    last_move: Option<MoveSquares>,
    move_symbol: Option<MoveSymbol>,
    position_symbol: Option<PositionSymbol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    evaluation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    clock: Option<RecordedClock>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    elapsed: Option<RecordedClock>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    previous_clock: Option<RecordedClock>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    previous_elapsed: Option<RecordedClock>,
}

/// A time that the game records for one side.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct RecordedClock {
    side: Side,
    time: String,
}

/// The player of the white or the black pieces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    /// The player of the white pieces.
    White,
    /// The player of the black pieces.
    Black,
}

impl From<Side> for Color {
    fn from(side: Side) -> Self {
        match side {
            Side::White => Self::White,
            Side::Black => Self::Black,
        }
    }
}

impl From<Color> for Side {
    fn from(color: Color) -> Self {
        match color {
            Color::White => Self::White,
            Color::Black => Self::Black,
        }
    }
}

/// Where a piece starts and lands on the board.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct MoveSquares {
    /// The square that the piece leaves.
    pub from: String,
    /// The square that the board draws it on.
    pub to: String,
}

impl MoveSquares {
    /// Reads the squares of a move of this side. A null move has none.
    #[must_use]
    pub fn from_move(chess_move: shakmaty::Move, turn: Color) -> Option<Self> {
        Some(Self {
            from: chess_move.from()?.to_string(),
            to: board_target(chess_move, turn).to_string(),
        })
    }
}

/// A move that the player can make on the board.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct LegalMove {
    /// Where the piece starts and lands.
    #[serde(flatten)]
    pub squares: MoveSquares,
    /// Whether the player has to choose a piece.
    pub promotion: bool,
}

impl LegalMove {
    /// Every legal move once for each pair of squares.
    #[must_use]
    pub fn all(position: &Chess) -> Vec<Self> {
        position
            .legal_moves()
            .into_iter()
            // All four promotions have the same squares. Offer that pair once on the board.
            .filter(|chess_move| {
                chess_move
                    .promotion()
                    .is_none_or(|role| role == Role::Queen)
            })
            .filter_map(|chess_move| {
                Some(Self {
                    squares: MoveSquares::from_move(chess_move, position.turn())?,
                    promotion: chess_move.is_promotion(),
                })
            })
            .collect()
    }
}

impl From<puzzle::LegalMove> for LegalMove {
    fn from(legal: puzzle::LegalMove) -> Self {
        Self {
            squares: MoveSquares {
                from: legal.from,
                to: legal.to,
            },
            promotion: legal.promotion,
        }
    }
}

/// A move of the notation with everything that stands beside it.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NotationMove {
    /// One choice per ply up to this move.
    pub place: Vec<usize>,
    in_variation: bool,
    has_next_move: bool,
    move_symbol: Option<MoveSymbol>,
    position_symbol: Option<PositionSymbol>,
    /// Absent unless the game records one for the position after the move.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    evaluation: Option<MoveEvaluation>,
    number: u32,
    side: Side,
    text: String,
    /// The texts before the move.
    pub comments_before: Vec<String>,
    /// The texts after the move.
    pub comments_after: Vec<String>,
    /// All signs behind the move, those of the move first.
    pub symbols: Vec<String>,
    /// The other lines at this place.
    pub variations: Vec<Vec<Self>>,
}

/// The evaluation that a game records after a move.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct MoveEvaluation {
    /// For White, in pawns or as the moves to mate.
    text: String,
    /// White's winning chances in thousandths, from -1000 to 1000.
    chances: i16,
}

impl MoveEvaluation {
    fn new(text: String, evaluation: Evaluation) -> Self {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "The chances lie between -1 and 1."
        )]
        let chances = (evaluation.winning_chances() * 1000.0).round() as i16;
        Self { text, chances }
    }

    fn read(text: &str) -> Option<Self> {
        Some(Self::new(text.to_owned(), Evaluation::from_reading(text)?))
    }

    /// A game cannot record the value of a checkmate. The last move of an evaluated game shows it.
    fn of_checkmate(position: &Chess) -> Option<Self> {
        let winner = !position.turn();
        position.is_checkmate().then(|| {
            Self::new(
                "Checkmate".to_owned(),
                Evaluation::Mate(winner.fold_wb(1, -1)),
            )
        })
    }
}

/// The comments without the values that the view shows on their own.
pub fn comment_texts(comments: &[String], readings: &mut MoveReadings) -> Vec<String> {
    readings
        .visible_comments(comments)
        .map(|(_, text)| text)
        .collect()
}

impl NotationMove {
    /// Reads one line of the game and notes what belongs to the selected move.
    pub fn line<'game>(
        steps: impl Iterator<Item = PlacedStep<'game>>,
        in_variation: bool,
        current_place: &Place,
        current: &mut CurrentPlace,
    ) -> Vec<Self> {
        let mut steps = steps.peekable();
        let mut moves = Vec::new();
        let mut evaluated = false;
        while let Some(step) = steps.next() {
            let has_next_move = steps.peek().is_some();
            let mut next =
                Self::from_step(&step, in_variation, has_next_move, current_place, current);
            if evaluated && !has_next_move && next.evaluation.is_none() {
                next.evaluation = MoveEvaluation::of_checkmate(&step.step().position_after());
            }
            evaluated = next.evaluation.is_some();
            moves.push(next);
        }
        moves
    }

    fn from_step(
        placed: &PlacedStep<'_>,
        in_variation: bool,
        has_next_move: bool,
        current_place: &Place,
        current: &mut CurrentPlace,
    ) -> Self {
        let place = placed.place();
        let before = placed.step().position_before();
        let node = placed.step().node();
        let is_current = &place == current_place;
        if is_current && let Move::Legal(chess_move) = node.played() {
            current.last_move = MoveSquares::from_move(chess_move, before.turn());
        }
        let mut symbols = Vec::new();
        let mut move_symbol = None;
        let mut position_symbol = None;
        let mut position_symbols = Vec::new();
        let mut other_symbols = Vec::new();
        for &glyph in node.annotation_symbols() {
            if let Some(symbol) = editor::MoveSymbol::from_glyph(glyph).map(MoveSymbol::from) {
                symbols.push(symbol.text().to_owned());
                move_symbol.get_or_insert(symbol);
            } else if let Some(symbol) =
                editor::PositionSymbol::from_glyph(glyph).map(PositionSymbol::from)
            {
                position_symbols.push(symbol.text().to_owned());
                position_symbol.get_or_insert(symbol);
            } else if glyph == AnnotationSymbol::NOVELTY {
                other_symbols.push("N".to_owned());
            } else {
                other_symbols.push(format!("${}", glyph.0));
            }
        }
        symbols.extend(position_symbols);
        symbols.extend(other_symbols);
        let comments_before = comment_texts(node.comments_before(), &mut MoveReadings::default());
        let mut readings = MoveReadings::default();
        let comments_after = comment_texts(node.comments_after(), &mut readings);
        let recorded = |time| RecordedClock {
            side: before.turn().into(),
            time,
        };
        let is_previous = current_place
            .0
            .split_last()
            .is_some_and(|(_, previous)| place.0 == previous);
        let evaluation = readings
            .evaluation
            .as_deref()
            .and_then(MoveEvaluation::read);
        if is_current {
            current.move_symbol = move_symbol;
            current.position_symbol = position_symbol;
            current.evaluation = readings.evaluation;
            current.clock = readings.clock.map(recorded);
            current.elapsed = readings.elapsed.map(recorded);
        } else if is_previous {
            current.previous_clock = readings.clock.map(recorded);
            current.previous_elapsed = readings.elapsed.map(recorded);
        }
        Self {
            place: place.0,
            in_variation,
            has_next_move,
            move_symbol,
            position_symbol,
            evaluation,
            number: before.fullmoves().get(),
            side: before.turn().into(),
            text: placed.step().notation().to_string(),
            comments_before,
            comments_after,
            symbols,
            variations: placed
                .variations()
                .map(|line| Self::line(line, true, current_place, current))
                .collect(),
        }
    }
}

impl From<&GameEditor> for EditorPicture {
    fn from(editor: &GameEditor) -> Self {
        let position = editor.position();
        let (comment, shapes) = editor.comment();
        let mut current = CurrentPlace {
            in_variation: editor.in_variation(),
            has_next_move: editor.has_next_move(),
            ..CurrentPlace::default()
        };
        let notation = NotationMove::line(editor.walk(), false, editor.place(), &mut current);
        Self {
            edit_revision: editor.edit_revision(),
            tags: editor.game().tags().iter().map(Tag::from).collect(),
            result: editor.game().result().into(),
            fen: Fen::from_position(position, EnPassantMode::Legal).to_string(),
            turn: position.turn().into(),
            in_check: position.is_check(),
            legal_moves: LegalMove::all(position),
            opening: editor.opening().map(OpeningName::from),
            current,
            shapes: BoardShapes::from(&shapes),
            comment,
            can_undo: editor.can_undo(),
            can_redo: editor.can_redo(),
            start_comments: match editor.game().main_line() {
                MainLine::Empty { comments } => {
                    comment_texts(comments, &mut MoveReadings::default())
                }
                MainLine::Moves(_) => Vec::new(),
            },
            place: editor.place().0.clone(),
            notation,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use serde_json::json;

    use super::*;

    fn import(source: &[u8]) -> io::Result<GameEditor> {
        let mut imported = None;
        pgn::read_games(source, |entry| {
            if let Entry::Game { game, problem, .. } = entry {
                assert_eq!(problem, None);
                imported = Some(GameEditor::new(*game));
            }
        })?;
        Ok(imported.unwrap())
    }

    #[test]
    fn recorded_values_follow_the_selected_move_and_leave_its_comment_editable() -> io::Result<()> {
        let mut editor = import(b"1. e4 {Centre. [%eval 0.34,18] [%clk 0:04:59]} e5 {[%clk 0:04:56]} (1... c5 {[%eval -0.25]}) 2. Nf3 *")?;
        for (place, evaluation, clock, comment) in [
            (
                vec![0],
                Some("+0.34"),
                json!({"side":"white","time":"0:04:59"}),
                "Centre. [%eval 0.34,18] [%clk 0:04:59]",
            ),
            (
                vec![0, 0],
                None,
                json!({"side":"black","time":"0:04:56"}),
                "[%clk 0:04:56]",
            ),
            (vec![0, 1], Some("-0.25"), json!(null), "[%eval -0.25]"),
            (vec![0, 0, 0], None, json!(null), ""),
            (vec![], None, json!(null), ""),
        ] {
            editor.go_to(Place(place)).unwrap();
            let picture = serde_json::to_value(EditorPicture::from(&editor))?;
            assert_eq!(picture["evaluation"], json!(evaluation));
            assert_eq!(picture["clock"], clock);
            assert_eq!(picture["comment"], comment);
            assert_eq!(picture["notation"][0]["commentsAfter"], json!(["Centre."]));
            assert_eq!(
                picture["notation"][0]["evaluation"],
                json!({"text":"+0.34","chances":63})
            );
            assert_eq!(picture["notation"][1]["evaluation"], json!(null));
        }
        Ok(())
    }

    #[test]
    fn a_checkmate_shows_its_value_only_in_an_evaluated_game() -> io::Result<()> {
        for (moves, evaluation) in [
            (
                "1. f3 e5 2. g4 {[%eval #-1]} Qh4#",
                json!({"text":"Checkmate","chances":-951}),
            ),
            ("1. f3 e5 2. g4 Qh4#", json!(null)),
            ("1. f3 e5 2. g4 {[%eval #-1]} d5", json!(null)),
        ] {
            let editor = import(format!("{moves} *").as_bytes())?;
            let picture = serde_json::to_value(EditorPicture::from(&editor))?;
            assert_eq!(picture["notation"][3]["evaluation"], evaluation, "{moves}");
        }
        Ok(())
    }

    #[test]
    fn the_editable_comment_follows_the_move_or_the_starting_position() -> io::Result<()> {
        let mut editor =
            import(b"{A short game} 1. e4 {Best} {by test} e5 (1... c5 {Sicilian}) *")?;
        for (place, comment) in [
            (vec![], "A short game"),
            (vec![0], "Best by test"),
            (vec![0, 1], "Sicilian"),
            (vec![0, 0], ""),
        ] {
            editor.go_to(Place(place)).unwrap();
            assert_eq!(EditorPicture::from(&editor).comment, comment);
        }
        let empty = import(b"{Not} {played} *")?;
        assert_eq!(EditorPicture::from(&empty).comment, "Not played");
        Ok(())
    }

    #[test]
    fn imported_shapes_follow_their_place_and_leave_midgame_prefaces_intact() -> io::Result<()> {
        let mut editor = import(b"{Start [%cal Rd1h5]} 1. e4 {Plan [%csl Gd4]} {more} {[%cal Ge2e4]} (1. d4 {[%csl Ba1]}) {Before [%csl Yb2]} e5 *")?;
        let picture = serde_json::to_value(EditorPicture::from(&editor))?;
        assert_eq!(
            picture["arrows"],
            json!([{ "color": "red", "from": "d1", "to": "h5" }])
        );
        assert_eq!(picture["squares"], json!([]));
        let notation = &picture["notation"];
        assert_eq!(notation[0]["commentsBefore"], json!(["Start"]));
        assert_eq!(notation[0]["commentsAfter"], json!(["Plan", "more"]));
        assert_eq!(notation[0]["variations"][0][0]["commentsAfter"], json!([]));
        assert_eq!(notation[1]["commentsBefore"], json!(["Before"]));
        let reopened = import(pgn_text(editor.game())?.as_bytes())?;
        assert_eq!(
            reopened
                .game()
                .steps()
                .nth(1)
                .unwrap()
                .node()
                .comments_before(),
            ["Before [%csl Yb2]"]
        );
        editor
            .set_comment_before_at(&Place(vec![0, 0]), "Reply")
            .unwrap();
        let edited = import(pgn_text(editor.game())?.as_bytes())?;
        assert_eq!(
            edited
                .game()
                .steps()
                .nth(1)
                .unwrap()
                .node()
                .comments_before(),
            ["Reply [%csl Yb2]"]
        );

        editor.go_to(Place(vec![1])).unwrap();
        let picture = serde_json::to_value(EditorPicture::from(&editor))?;
        assert_eq!(
            picture["squares"],
            json!([{ "color": "blue", "square": "a1" }])
        );
        assert_eq!(picture["arrows"], json!([]));
        Ok(())
    }

    #[test]
    fn the_empty_game_shows_only_text_in_its_start_comments() -> io::Result<()> {
        let editor = import(b"{[%csl Gd4]} {Plan [%cal Ge2e4]} {[%clk 0:15]} *")?;
        let picture = serde_json::to_value(EditorPicture::from(&editor))?;
        assert_eq!(picture["startComments"], json!(["Plan", "[%clk 0:15]"]));
        assert_eq!(
            picture["squares"],
            json!([{ "color": "green", "square": "d4" }])
        );
        assert_eq!(
            picture["arrows"],
            json!([{ "color": "green", "from": "e2", "to": "e4" }])
        );
        Ok(())
    }

    #[test]
    fn pictures_keep_imported_tag_order_and_read_the_result_from_the_marker() -> io::Result<()> {
        let source = b"[Annotator \"N\"]\n[BlackElo \"2100\"]\n[Result \"*\"]\n\n1. e4 0-1";
        let mut imported = None;
        pgn::read_games(source.as_slice(), |entry| {
            if let Entry::Game { game, .. } = entry {
                imported = Some(GameEditor::new(*game));
            }
        })?;
        let picture = serde_json::to_value(EditorPicture::from(&imported.unwrap()))?;
        assert_eq!(
            picture["tags"],
            json!([
                { "name": "Annotator", "value": "N" },
                { "name": "BlackElo", "value": "2100" },
                { "name": "Result", "value": "*" }
            ])
        );
        assert_eq!(picture["result"], "blackWin");
        Ok(())
    }

    #[test]
    fn pictures_group_imported_glyphs_and_select_the_first_of_each_kind() -> io::Result<()> {
        let source =
            b"{Start} 1. e4 $7 $10 $1 $16 $3 $13 $2 $14 $4 $15 $5 $17 $6 $18 $19 $36 $146 {one} {two} *";
        let mut imported = None;
        pgn::read_games(source.as_slice(), |entry| {
            if let Entry::Game { game, problem, .. } = entry {
                assert_eq!(problem, None);
                imported = Some(*game);
            }
        })?;
        let mut editor = GameEditor::new(imported.unwrap());
        editor.go_to(Place(vec![0])).unwrap();
        let picture = serde_json::to_value(EditorPicture::from(&editor))?;
        assert_eq!(picture["moveSymbol"], "!");
        assert_eq!(picture["positionSymbol"], "=");
        assert_eq!(picture["startComments"], json!([]));
        assert_eq!(
            picture["notation"],
            json!([{
                "place": [0], "number": 1, "side": "white", "text": "e4",
                "inVariation": false, "hasNextMove": false, "moveSymbol": "!", "positionSymbol": "=",
                "commentsBefore": ["Start"], "commentsAfter": ["one", "two"],
                "symbols": ["!", "!!", "?", "??", "!?", "?!", "=", "±", "∞", "⩲", "⩱", "∓", "+-", "-+", "$7", "$36", "N"],
                "variations": []
            }])
        );
        Ok(())
    }
}
