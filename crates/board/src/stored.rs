//! A stored game as a page shows it without opening it.

use std::num::NonZeroU64;

use serde::Serialize;
use shakmaty::{Chess, EnPassantMode, Position as _, fen::Fen};
use ts_rs::TS;
use zobrist_core::comment::MoveReadings;
use zobrist_core::editor::{GameEditor, Place, PlacedStep, split_comments};
use zobrist_core::game::{Game, MainLine, Move};

use crate::{BoardShapes, CurrentPlace, GameResult, MoveSquares, NotationMove, Tag, comment_texts};

/// The annotation glyph and the text in a comment that both ask for a diagram.
const DIAGRAM_SYMBOL: &str = "$220";
const DIAGRAM_COMMENT: &str = "[#]";

/// A stored game with its whole notation. It is no open game and cannot be edited.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseGame {
    #[ts(type = "number")]
    number: NonZeroU64,
    tags: Vec<Tag>,
    result: GameResult,
    /// Whether the game starts from a position of its own.
    set_up: bool,
    /// The position before the first move.
    fen: String,
    /// The comments of a game without moves.
    start_comments: Vec<String>,
    notation: Vec<NotationMove>,
    /// The positions that the annotator marked, in the order of the notation.
    diagrams: Vec<Diagram>,
}

/// A marked position beside a move. The notation no longer contains the mark.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct Diagram {
    /// The move, or nothing in a game without moves.
    place: Vec<usize>,
    /// Whether the mark stands before the move and shows the position there.
    before: bool,
    fen: String,
}

/// The board at one place of a previewed game.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPosition {
    /// The place in the notation. The start position has the empty place.
    place: Vec<usize>,
    fen: String,
    /// The move that led here, unless it is the start position or a null move.
    last_move: Option<MoveSquares>,
    /// The squares and arrows that the annotator drew here.
    #[serde(flatten)]
    shapes: BoardShapes,
}

impl DatabaseGame {
    /// Reads the game with its notation, for a page that draws no board.
    #[must_use]
    pub fn read(number: NonZeroU64, game: Game) -> Self {
        let start = game.start_position().clone();
        let mut start_comments = match game.main_line() {
            MainLine::Empty { comments } => comment_texts(comments, &mut MoveReadings::default()),
            MainLine::Moves(_) => Vec::new(),
        };
        let editor = GameEditor::new(game);
        let mut notation = NotationMove::line(
            editor.walk(),
            false,
            &Place::default(),
            &mut CurrentPlace::default(),
        );
        let mut diagrams = Vec::new();
        if take_comment_marks(&mut start_comments) {
            diagrams.push(Diagram::new(&[], false, &start));
        }
        take_diagrams(editor.walk(), &mut notation, &mut diagrams);
        let game = editor.game();
        Self {
            number,
            tags: game.tags().iter().map(Tag::from).collect(),
            result: game.result().into(),
            set_up: start != Chess::default(),
            fen: fen(&start),
            start_comments,
            notation,
            diagrams,
        }
    }

    /// Reads the game as a preview shows it, with the board at each place of its notation.
    #[must_use]
    pub fn with_positions(number: NonZeroU64, game: Game) -> (Self, Vec<PreviewPosition>) {
        let editor = GameEditor::new(game);
        let (_, shapes) = editor.comment();
        let mut positions = vec![PreviewPosition {
            place: Vec::new(),
            fen: Fen::from_position(editor.position(), EnPassantMode::Legal).to_string(),
            last_move: None,
            shapes: BoardShapes::from(&shapes),
        }];
        collect_positions(editor.walk(), &mut positions);
        (Self::read(number, editor.game().clone()), positions)
    }
}

impl Diagram {
    fn new(place: &[usize], before: bool, position: &Chess) -> Self {
        Self {
            place: place.to_vec(),
            before,
            fen: fen(position),
        }
    }
}

fn fen(position: &Chess) -> String {
    Fen::from_position(position, EnPassantMode::Legal).to_string()
}

/// Moves the marks of a line and its variations from the notation to the list of diagrams.
fn take_diagrams<'game>(
    steps: impl Iterator<Item = PlacedStep<'game>>,
    moves: &mut [NotationMove],
    diagrams: &mut Vec<Diagram>,
) {
    for (placed, notation) in steps.zip(moves) {
        let step = placed.step();
        if take_comment_marks(&mut notation.comments_before) {
            diagrams.push(Diagram::new(&notation.place, true, step.position_before()));
        }
        let symbols = notation.symbols.len();
        notation.symbols.retain(|symbol| symbol != DIAGRAM_SYMBOL);
        let in_comment = take_comment_marks(&mut notation.comments_after);
        if in_comment || notation.symbols.len() < symbols {
            diagrams.push(Diagram::new(&notation.place, false, &step.position_after()));
        }
        for (line, variation) in placed.variations().zip(&mut notation.variations) {
            take_diagrams(line, variation, diagrams);
        }
    }
}

/// Removes the marks and the comments that held nothing else. Returns whether there was a mark.
fn take_comment_marks(comments: &mut Vec<String>) -> bool {
    let mut marked = false;
    comments.retain_mut(|comment| {
        if !comment.contains(DIAGRAM_COMMENT) {
            return true;
        }
        marked = true;
        *comment = comment
            .split(DIAGRAM_COMMENT)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        !comment.is_empty()
    });
    marked
}

fn collect_positions<'game>(
    steps: impl Iterator<Item = PlacedStep<'game>>,
    positions: &mut Vec<PreviewPosition>,
) {
    for placed in steps {
        let step = placed.step();
        let position = step.position_after();
        let last_move = match step.node().played() {
            Move::Legal(played) => MoveSquares::from_move(played, step.position_before().turn()),
            Move::Null => None,
        };
        let (_, shapes) = split_comments(step.node().comments_after());
        positions.push(PreviewPosition {
            place: placed.place().0,
            fen: Fen::from_position(&position, EnPassantMode::Legal).to_string(),
            last_move,
            shapes: BoardShapes::from(&shapes),
        });
        for line in placed.variations() {
            collect_positions(line, positions);
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};
    use zobrist_core::pgn::{self, Entry};

    use super::*;

    fn read(text: &str) -> Value {
        let mut games = Vec::new();
        pgn::read_games(text.as_bytes(), |entry| {
            if let Entry::Game { game, .. } = entry {
                games.push(*game);
            }
        })
        .unwrap();
        json!(DatabaseGame::read(
            NonZeroU64::new(7).unwrap(),
            games.remove(0)
        ))
    }

    #[test]
    fn a_marked_position_becomes_a_diagram_and_the_mark_leaves_the_text() {
        let game = read(
            "[White \"Ada\"]\n\n{[#] Before all.} 1. e4 $1 $220 {Sharp. [#] Look.} \
             (1. d4 {[#]} d5) 1... e5 {Quiet.} 1-0",
        );
        assert_eq!(game["number"], 7);
        assert_eq!(game["tags"], json!([{"name":"White","value":"Ada"}]));
        assert_eq!(game["result"], "whiteWin");
        assert_eq!(game["setUp"], false);
        assert_eq!(
            game["diagrams"],
            json!([
                {
                    "place": [0], "before": true,
                    "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
                },
                {
                    "place": [0], "before": false,
                    "fen": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"
                },
                {
                    "place": [1], "before": false,
                    "fen": "rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1"
                }
            ])
        );
        let first = &game["notation"][0];
        assert_eq!(first["commentsBefore"], json!(["Before all."]));
        assert_eq!(first["symbols"], json!(["!"]));
        assert_eq!(first["commentsAfter"], json!(["Sharp. Look."]));
        assert_eq!(first["variations"][0][0]["commentsAfter"], json!([]));
        assert_eq!(game["notation"][1]["commentsAfter"], json!(["Quiet."]));
    }

    #[test]
    fn a_set_up_position_is_kept_for_a_game_without_moves() {
        let game =
            read("[SetUp \"1\"]\n[FEN \"8/8/8/4k3/8/4K3/4P3/8 w - - 0 1\"]\n\n{Who wins? [#]} *");
        assert_eq!(game["setUp"], true);
        assert_eq!(game["fen"], "8/8/8/4k3/8/4K3/4P3/8 w - - 0 1");
        assert_eq!(game["startComments"], json!(["Who wins?"]));
        assert_eq!(game["notation"], json!([]));
        assert_eq!(
            game["diagrams"],
            json!([
                {"place": [], "before": false, "fen": "8/8/8/4k3/8/4K3/4P3/8 w - - 0 1"}
            ])
        );
    }
}
