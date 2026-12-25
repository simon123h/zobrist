//! Applies one editor action to the supplied PGN. Nothing is stored between requests.

use std::borrow::Cow;
use std::thread;

use axum::extract::DefaultBodyLimit;
use axum::extract::rejection::JsonRejection;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use shakmaty::{
    Color, EnPassantMode, KnownOutcome, Outcome, Position, Role, fen::Fen, uci::UciMove,
};
use tokio::task::spawn_blocking;
use zobrist_core::comment::MoveReadings;
use zobrist_core::editor::{
    GameEditor, MoveSymbol, NoSuchPlace, Place, PlacedStep, PositionSymbol, board_target,
};
use zobrist_core::game::{AnnotationSymbol, Game, MainLine, Move};
use zobrist_core::openings;
use zobrist_core::pgn;
use zobrist_core::shapes::{self, Shapes};

use crate::ApiError;
use crate::analyses::{ANALYSIS_BYTES, GAMES, TITLE_CHARS};

const INVALID_GAME: ApiError = ApiError(
    StatusCode::UNPROCESSABLE_ENTITY,
    "Enter one valid PGN game.",
);
const REFUSED: ApiError = ApiError(
    StatusCode::UNPROCESSABLE_ENTITY,
    "This edit cannot be applied to the game.",
);
const COMMENT_WITH_BRACE: ApiError = ApiError(
    StatusCode::UNPROCESSABLE_ENTITY,
    "Your comment contains }, which PGN cannot store. Remove it to go on.",
);
const UNWRITABLE_COMMENT: ApiError = ApiError(
    StatusCode::UNPROCESSABLE_ENTITY,
    "Your comment is too long or contains text that PGN cannot store. Change it to go on.",
);
const TOO_LARGE: ApiError = ApiError(StatusCode::PAYLOAD_TOO_LARGE, "Analysis too large.");
const FAILED: ApiError = ApiError(StatusCode::INTERNAL_SERVER_ERROR, "Cannot edit the game.");

// Edits must fit with any valid title. A non-control character needs at most four
// JSON bytes. The title quotes, comma and array brackets need five more.
const EDITED_PGN_BYTES: usize = ANALYSIS_BYTES - (4 * TITLE_CHARS + 5);
// Leaves room for the longest PGN comment next to a full game.
const REQUEST_BYTES: usize = ANALYSIS_BYTES + 1024 * 1024;
const NOTATION_BYTES: usize = 8 * 1024 * 1024;
const MOVE_BYTES: usize = 240;
const PLACE_CHOICE_BYTES: usize = 2;
// Variations nest up to 255 deep, and reading, writing and serializing them all recurse.
const STACK_BYTES: usize = 16 * 1024 * 1024;

pub(super) fn routes() -> Router {
    Router::new()
        .route("/analysis-editor", post(edit))
        .layer(DefaultBodyLimit::max(REQUEST_BYTES))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditorRequest {
    pgn: String,
    place: Vec<usize>,
    action: Action,
}

// Serde ignores extra fields on a unit variant, so the actions without fields have braces.
#[derive(Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
enum Action {
    Select {},
    Play {
        uci: String,
    },
    SetComment {
        text: String,
    },
    SetShapes {
        arrows: Vec<Arrow>,
        squares: Vec<ColoredSquare>,
    },
    PromoteVariation {},
    DeleteVariation {},
    DeleteRest {},
}

#[derive(Deserialize, Serialize)]
#[serde(remote = "shapes::Color", rename_all = "lowercase")]
enum ShapeColor {
    Green,
    Red,
    Yellow,
    Blue,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Arrow {
    #[serde(with = "ShapeColor")]
    color: shapes::Color,
    from: String,
    to: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ColoredSquare {
    #[serde(with = "ShapeColor")]
    color: shapes::Color,
    square: String,
}

#[derive(Serialize)]
struct Answer {
    pgn: String,
    picture: GamePicture,
}

/// The chess fields of the desktop `GamePicture`, with the same names and spellings.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GamePicture {
    tags: Vec<Tag>,
    result: &'static str,
    fen: String,
    turn: &'static str,
    in_check: bool,
    legal_moves: Vec<LegalMove>,
    #[serde(skip_serializing_if = "Option::is_none")]
    opening: Option<Opening>,
    comment: String,
    start_comments: Vec<String>,
    place: Vec<usize>,
    notation: Vec<NotationMove>,
    in_variation: bool,
    has_next_move: bool,
    #[serde(flatten)]
    current: CurrentMove,
    squares: Vec<ColoredSquare>,
    arrows: Vec<Arrow>,
}

#[derive(Serialize)]
struct Tag {
    name: String,
    value: String,
}

#[derive(Serialize)]
struct Opening {
    code: &'static str,
    name: &'static str,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct CurrentMove {
    last_move: Option<MoveSquares>,
    move_symbol: Option<&'static str>,
    position_symbol: Option<&'static str>,
}

#[derive(Serialize)]
struct MoveSquares {
    from: String,
    to: String,
}

#[derive(Serialize)]
struct LegalMove {
    #[serde(flatten)]
    squares: MoveSquares,
    promotion: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NotationMove {
    place: Vec<usize>,
    in_variation: bool,
    has_next_move: bool,
    move_symbol: Option<&'static str>,
    position_symbol: Option<&'static str>,
    number: u32,
    side: &'static str,
    text: String,
    comments_before: Vec<String>,
    comments_after: Vec<String>,
    symbols: Vec<Cow<'static, str>>,
    variations: Vec<Vec<Self>>,
}

async fn edit(body: Result<Json<EditorRequest>, JsonRejection>) -> Result<Response, ApiError> {
    let Json(request) =
        body.map_err(|error| ApiError(error.status(), "Invalid editor request."))?;
    let place = GAMES.acquire().await.map_err(|_| FAILED)?;
    spawn_blocking(move || {
        let _place = place;
        thread::Builder::new()
            .stack_size(STACK_BYTES)
            .spawn(move || answer(request).map(|answer| Json(answer).into_response()))
            .map_err(|_| FAILED)?
            .join()
            .map_err(|_| FAILED)?
    })
    .await
    .map_err(|_| FAILED)?
}

fn answer(request: EditorRequest) -> Result<Answer, ApiError> {
    let EditorRequest {
        mut pgn,
        place,
        action,
    } = request;
    if !fits(&pgn, ANALYSIS_BYTES) {
        return Err(TOO_LARGE);
    }
    let mut editor = GameEditor::new(pgn::read_single_game(pgn.as_bytes()).ok_or(INVALID_GAME)?);
    editor.go_to(Place(place)).map_err(|NoSuchPlace| REFUSED)?;
    let refusal = action.refusal();
    action.apply(&mut editor).ok_or(refusal)?;
    // Selecting or replaying a move keeps the player's bytes. Only an edit rewrites them.
    if editor.edit_revision() > 0 {
        pgn = write_game(editor.game()).ok_or(REFUSED)?;
        if !fits(&pgn, EDITED_PGN_BYTES) {
            return Err(TOO_LARGE);
        }
    }
    if !notation_fits(editor.game()) {
        return Err(TOO_LARGE);
    }
    Ok(Answer {
        picture: GamePicture::from_editor(&editor),
        pgn,
    })
}

fn fits(pgn: &str, limit: usize) -> bool {
    serde_json::to_vec(pgn).is_ok_and(|encoded| encoded.len() <= limit)
}

fn write_game(game: &Game) -> Option<String> {
    let mut bytes = Vec::new();
    pgn::write_game(game, &mut bytes).ok()?;
    String::from_utf8(bytes).ok()
}

/// Every move carries its whole path, so a long line grows the answer quadratically. This
/// estimates the size before any of it is built.
fn notation_fits(game: &Game) -> bool {
    let MainLine::Moves(main_line) = game.main_line() else {
        return true;
    };
    let mut bytes = 0;
    let mut pending = vec![(main_line, 0)];
    while let Some((line, plies_before)) = pending.pop() {
        for (plies_before, node) in (plies_before..).zip(line.nodes()) {
            bytes += MOVE_BYTES + PLACE_CHOICE_BYTES * (plies_before + 1);
            if bytes > NOTATION_BYTES {
                return false;
            }
            pending.extend(node.variations().iter().map(|line| (line, plies_before)));
        }
    }
    true
}

impl Action {
    /// What the player reads when the editor refuses the action.
    fn refusal(&self) -> ApiError {
        let Self::SetComment { text } = self else {
            return REFUSED;
        };
        if text.contains('}') {
            COMMENT_WITH_BRACE
        } else {
            UNWRITABLE_COMMENT
        }
    }

    /// Returns nothing when the editor refuses the action.
    fn apply(self, editor: &mut GameEditor) -> Option<()> {
        match self {
            Self::Select {} => Some(()),
            Self::Play { uci } => {
                let parsed = uci
                    .parse::<UciMove>()
                    .ok()
                    .filter(|parsed| parsed.to_string() == uci)?;
                let UciMove::Normal {
                    from,
                    to,
                    promotion,
                } = parsed
                else {
                    return None;
                };
                editor.play(from, to, promotion).ok()
            }
            Self::SetComment { text } => editor.set_comment(&text).ok(),
            Self::SetShapes { arrows, squares } => {
                editor.set_shapes(&read_shapes(&arrows, &squares)?).ok()
            }
            Self::PromoteVariation {} => editor.promote().ok(),
            Self::DeleteVariation {} => editor.delete_variation().ok(),
            Self::DeleteRest {} => {
                editor.delete_rest();
                Some(())
            }
        }
    }
}

fn read_shapes(arrows: &[Arrow], squares: &[ColoredSquare]) -> Option<Shapes> {
    let mut shapes = Shapes::default();
    for mark in squares {
        shapes.add_square(shapes::ColoredSquare {
            color: mark.color,
            square: mark.square.parse().ok()?,
        });
    }
    for arrow in arrows {
        shapes.add_arrow(shapes::Arrow::new(
            arrow.color,
            arrow.from.parse().ok()?,
            arrow.to.parse().ok()?,
        )?);
    }
    Some(shapes)
}

fn side(color: Color) -> &'static str {
    match color {
        Color::White => "white",
        Color::Black => "black",
    }
}

fn result(outcome: Outcome) -> &'static str {
    match outcome {
        Outcome::Known(KnownOutcome::Decisive {
            winner: Color::White,
        }) => "whiteWin",
        Outcome::Known(KnownOutcome::Decisive {
            winner: Color::Black,
        }) => "blackWin",
        Outcome::Known(KnownOutcome::Draw) => "draw",
        Outcome::Unknown => "unknown",
    }
}

fn move_symbol_text(symbol: MoveSymbol) -> &'static str {
    match symbol {
        MoveSymbol::Good => "!",
        MoveSymbol::Mistake => "?",
        MoveSymbol::Brilliant => "!!",
        MoveSymbol::Blunder => "??",
        MoveSymbol::Interesting => "!?",
        MoveSymbol::Dubious => "?!",
    }
}

fn position_symbol_text(symbol: PositionSymbol) -> &'static str {
    match symbol {
        PositionSymbol::Equal => "=",
        PositionSymbol::Unclear => "∞",
        PositionSymbol::WhiteSlight => "⩲",
        PositionSymbol::BlackSlight => "⩱",
        PositionSymbol::WhiteClear => "±",
        PositionSymbol::BlackClear => "∓",
        PositionSymbol::WhiteDecisive => "+-",
        PositionSymbol::BlackDecisive => "-+",
    }
}

fn comment_texts(comments: &[String]) -> Vec<String> {
    let mut readings = MoveReadings::default();
    readings
        .visible_comments(comments)
        .map(|(_, text)| text)
        .collect()
}

impl MoveSquares {
    fn from_move(chess_move: shakmaty::Move, turn: Color) -> Option<Self> {
        Some(Self {
            from: chess_move.from()?.to_string(),
            to: board_target(chess_move, turn).to_string(),
        })
    }
}

impl NotationMove {
    fn line<'game>(
        steps: impl Iterator<Item = PlacedStep<'game>>,
        in_variation: bool,
        current_place: &Place,
        current: &mut CurrentMove,
    ) -> Vec<Self> {
        let mut steps = steps.peekable();
        let mut moves = Vec::new();
        while let Some(step) = steps.next() {
            moves.push(Self::from_step(
                &step,
                in_variation,
                steps.peek().is_some(),
                current_place,
                current,
            ));
        }
        moves
    }

    fn from_step(
        placed: &PlacedStep<'_>,
        in_variation: bool,
        has_next_move: bool,
        current_place: &Place,
        current: &mut CurrentMove,
    ) -> Self {
        let place = placed.place();
        let before = placed.step().position_before();
        let node = placed.step().node();
        let mut symbols = Vec::new();
        let mut position_symbols = Vec::new();
        let mut other_symbols = Vec::new();
        for &glyph in node.annotation_symbols() {
            if let Some(symbol) = MoveSymbol::from_glyph(glyph) {
                symbols.push(move_symbol_text(symbol));
            } else if let Some(symbol) = PositionSymbol::from_glyph(glyph) {
                position_symbols.push(position_symbol_text(symbol));
            } else if glyph == AnnotationSymbol::NOVELTY {
                other_symbols.push(Cow::Borrowed("N"));
            } else {
                other_symbols.push(Cow::Owned(format!("${}", glyph.0)));
            }
        }
        let move_symbol = symbols.first().copied();
        let position_symbol = position_symbols.first().copied();
        if &place == current_place {
            *current = CurrentMove {
                last_move: match node.played() {
                    Move::Legal(chess_move) => MoveSquares::from_move(chess_move, before.turn()),
                    Move::Null => None,
                },
                move_symbol,
                position_symbol,
            };
        }
        Self {
            place: place.0,
            in_variation,
            has_next_move,
            move_symbol,
            position_symbol,
            number: before.fullmoves().get(),
            side: side(before.turn()),
            text: placed.step().notation().to_string(),
            comments_before: comment_texts(node.comments_before()),
            comments_after: comment_texts(node.comments_after()),
            symbols: symbols
                .into_iter()
                .chain(position_symbols)
                .map(Cow::Borrowed)
                .chain(other_symbols)
                .collect(),
            variations: placed
                .variations()
                .map(|line| Self::line(line, true, current_place, current))
                .collect(),
        }
    }
}

impl GamePicture {
    fn from_editor(editor: &GameEditor) -> Self {
        let game = editor.game();
        let position = editor.position();
        let (comment, shapes) = editor.comment();
        let mut current = CurrentMove::default();
        let notation = NotationMove::line(editor.walk(), false, editor.place(), &mut current);
        let legal_moves = position
            .legal_moves()
            .into_iter()
            // All four promotions have the same squares. Offer that pair once on the board.
            .filter(|chess_move| {
                chess_move
                    .promotion()
                    .is_none_or(|role| role == Role::Queen)
            })
            .filter_map(|chess_move| {
                Some(LegalMove {
                    squares: MoveSquares::from_move(chess_move, position.turn())?,
                    promotion: chess_move.is_promotion(),
                })
            })
            .collect();
        Self {
            tags: game
                .tags()
                .iter()
                .map(|tag| Tag {
                    name: tag.name.clone(),
                    value: tag.value.clone(),
                })
                .collect(),
            result: result(game.result()),
            fen: Fen::from_position(position, EnPassantMode::Legal).to_string(),
            turn: side(position.turn()),
            in_check: position.is_check(),
            legal_moves,
            opening: editor
                .opening()
                .map(|openings::Opening { code, name }| Opening { code, name }),
            comment,
            start_comments: match game.main_line() {
                MainLine::Empty { comments } => comment_texts(comments),
                MainLine::Moves(_) => Vec::new(),
            },
            place: editor.place().0.clone(),
            notation,
            in_variation: editor.in_variation(),
            has_next_move: editor.has_next_move(),
            current,
            squares: shapes
                .squares()
                .iter()
                .map(|mark| ColoredSquare {
                    color: mark.color,
                    square: mark.square.to_string(),
                })
                .collect(),
            arrows: shapes
                .arrows()
                .iter()
                .map(|arrow| Arrow {
                    color: arrow.color,
                    from: arrow.start().to_string(),
                    to: arrow.end().to_string(),
                })
                .collect(),
        }
    }
}
