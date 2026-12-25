//! The games that a player has open in the browser. The page keeps the PGN of each game itself,
//! so nothing is lost if this program stops.

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Square};
use wasm_bindgen::prelude::wasm_bindgen;
use zobrist_board::{
    EditableTag, EditorPicture, Evaluated, GameResult, MoveEdit, MoveSymbol, PastedGame,
    PositionInput, PositionSymbol, Promotion, ShapeEdit, first_game, pgn_text, square,
    start_position,
};
use zobrist_core::editor::{GameEditor, Place};
use zobrist_core::game::{Game, MainLine};
use zobrist_core::pgn;
use zobrist_engine::Position;

use crate::engine::json;
use crate::review::BrowserReview;

const UNREADABLE: &str = "This text is not one complete PGN game.";
pub(crate) const TOO_LARGE: &str = "This game is too large for Zobrist in the browser.";
const TAKEN_BACK: &str = "Your last change would make this game too large to save. It was undone.";
const COMMENT_WITH_BRACE: &str =
    "Your comment contains }, which PGN cannot store. Remove it to go on.";
const UNWRITABLE_COMMENT: &str =
    "Your comment is too long or contains text that PGN cannot store. Change it to go on.";

/// The server takes 2 MB for the PGN and the title as JSON, and the title gets 805 bytes of it.
const PGN_BYTES: usize = 2 * 1024 * 1024 - 805;
/// Every move carries its whole path, so a long line grows the picture quadratically.
const PICTURE_BYTES: usize = 8 * 1024 * 1024;
const MOVE_BYTES: usize = 240;
const CHOICE_BYTES: usize = 2;

/// One open game with its undo history.
#[wasm_bindgen]
pub struct BrowserGame {
    editor: GameEditor,
    /// The PGN after the edit with this revision.
    pgn: String,
    edit_revision: usize,
    place: Place,
    search: Position,
    revision: usize,
    problem: Option<String>,
    further: usize,
}

/// The edits and walks of `DesktopRequest` that need nothing but the game.
#[derive(Deserialize)]
#[serde(tag = "type")]
enum Asked {
    SetTag {
        tag: EditableTag,
        text: String,
    },
    SetResult {
        result: GameResult,
    },
    PlayMove {
        revision: Option<usize>,
        #[serde(with = "square")]
        from: Square,
        #[serde(with = "square")]
        to: Square,
        promotion: Option<Promotion>,
    },
    GoTo {
        place: Vec<usize>,
    },
    EditMove(MoveEdit),
    SetComment {
        text: String,
    },
    SetShapes(ShapeEdit),
    SetMoveSymbol {
        symbol: Option<MoveSymbol>,
    },
    SetPositionSymbol {
        symbol: Option<PositionSymbol>,
    },
    SetStartPosition {
        #[serde(with = "start_position")]
        fen: Option<Chess>,
    },
    Undo,
    Redo,
    PromoteVariation,
    DeleteVariation,
    DeleteRest,
}

#[derive(Serialize)]
#[serde(tag = "type")]
enum AddedReview {
    Added { evaluated: Evaluated },
    Failed { message: &'static str },
}

#[derive(Serialize)]
struct Picture {
    revision: usize,
    #[serde(flatten)]
    editor: EditorPicture,
}

#[wasm_bindgen]
impl BrowserGame {
    /// Opens one complete game at this place.
    #[wasm_bindgen(constructor)]
    pub fn new(pgn: &str, place: Vec<usize>) -> Result<Self, String> {
        Self::reopen(pgn, place, 0, 0)
    }

    /// Opens the text of a game that a crash broke. The view keeps what it knows by the two
    /// revisions, so they go on from the last picture.
    pub fn reopen(
        pgn: &str,
        place: Vec<usize>,
        revision: usize,
        edit_revision: usize,
    ) -> Result<Self, String> {
        let mut game = Self::open(read_game(pgn)?, None, edit_revision)?;
        game.editor
            .go_to(Place(place))
            .map_err(|_| "This move is not in the game.")?;
        game.place.clone_from(game.editor.place());
        game.search = search(&game.editor);
        game.revision = revision;
        Ok(game)
    }

    /// Opens the first game of a pasted text, or nothing if the text holds none.
    pub fn paste(text: &str) -> Result<Option<Self>, String> {
        let Some(PastedGame {
            game,
            problem,
            further,
        }) = first_game(text)
        else {
            return Ok(None);
        };
        let opened = Self::open(game, problem, 0)?;
        Ok(Some(Self { further, ..opened }))
    }

    /// What the reader of a pasted text left out.
    #[must_use]
    #[wasm_bindgen(getter)]
    pub fn problem(&self) -> Option<String> {
        self.problem.clone()
    }

    /// How many games a pasted text holds after this one.
    #[must_use]
    #[wasm_bindgen(getter)]
    pub fn further(&self) -> usize {
        self.further
    }

    /// The game as the server would store it.
    #[must_use]
    #[wasm_bindgen(getter)]
    pub fn pgn(&self) -> String {
        self.pgn.clone()
    }

    /// The selected move, one choice per ply.
    #[must_use]
    #[wasm_bindgen(getter)]
    pub fn place(&self) -> Vec<usize> {
        self.place.0.clone()
    }

    /// Applies one request of the view, given as JSON. Tells whether the game took it. A refusal
    /// that the player can do something about comes as an error with the sentence for it.
    pub fn edit(&mut self, request: &str) -> Result<bool, String> {
        let asked: Asked = serde_json::from_str(request).map_err(|error| error.to_string())?;
        let refusal = asked.refusal();
        let taken = asked.apply(&mut self.editor, self.revision).is_some();
        self.settle()?;
        match refusal {
            Some(refusal) if !taken => Err(refusal.to_owned()),
            Some(_) | None => Ok(taken),
        }
    }

    /// Adds UCI moves at the current place. Tells whether the game got new moves, or nothing if
    /// one of them is illegal.
    #[expect(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen hands over a list of texts only by value."
    )]
    #[wasm_bindgen(js_name = addVariation)]
    pub fn add_variation(&mut self, moves: Vec<String>) -> Result<Option<bool>, String> {
        let Ok(moves) = moves
            .iter()
            .map(|text| text.parse())
            .collect::<Result<Vec<_>, _>>()
        else {
            return Ok(None);
        };
        let added = self.editor.add_variation(&moves).ok();
        self.settle()?;
        Ok(added)
    }

    /// Puts the result of an analysis into the game in one undo step, or tells the player why it
    /// does not fit any more. Answers with the JSON of `GameReview` without its picture.
    #[wasm_bindgen(js_name = addReview)]
    pub fn add_review(&mut self, review: &BrowserReview) -> Result<String, String> {
        let analysed = review
            .analysed()
            .ok_or("The engine has not seen the whole game.")?;
        let added = match analysed.add_to(&mut self.editor) {
            Ok(()) => AddedReview::Added {
                evaluated: Evaluated::of(&analysed, true),
            },
            Err(message) => AddedReview::Failed { message },
        };
        self.settle()?;
        json(&added)
    }

    /// Everything the view draws for the game, as the JSON of `GamePicture` without its file.
    pub fn picture(&self) -> Result<String, String> {
        serde_json::to_string(&Picture {
            revision: self.revision,
            editor: EditorPicture::from(&self.editor),
        })
        .map_err(|error| error.to_string())
    }
}

/// Completes the position that the player sets up, from and to the JSON of `DesktopRequest`.
#[wasm_bindgen(js_name = describePosition)]
pub fn describe_position(input: &str) -> Result<String, String> {
    let input: PositionInput = serde_json::from_str(input).map_err(|error| error.to_string())?;
    serde_json::to_string(&input.describe()).map_err(|error| error.to_string())
}

/// Reads one complete game, within the limits of a saved analysis.
pub(crate) fn read_game(pgn: &str) -> Result<Game, String> {
    pgn::read_single_game(pgn.as_bytes()).ok_or_else(|| UNREADABLE.to_owned())
}

fn search(editor: &GameEditor) -> Position {
    Position::after(
        editor.game().start_position(),
        &editor.moves_to_place(),
        editor.position(),
    )
}

/// The game as PGN, if the server can save it and the page can draw it.
fn storable(game: &Game) -> Option<String> {
    let pgn = pgn_text(game).ok()?;
    let bytes = serde_json::to_string(&pgn).ok()?.len();
    (bytes <= PGN_BYTES && picture_fits(game) && read_game(&pgn).is_ok()).then_some(pgn)
}

/// Estimates the size of the picture before any of it is built.
pub(crate) fn picture_fits(game: &Game) -> bool {
    let MainLine::Moves(main_line) = game.main_line() else {
        return true;
    };
    let mut bytes = 0;
    let mut pending = vec![(main_line, 0)];
    while let Some((line, plies_before)) = pending.pop() {
        for (plies_before, node) in (plies_before..).zip(line.nodes()) {
            bytes += MOVE_BYTES + CHOICE_BYTES * (plies_before + 1);
            if bytes > PICTURE_BYTES {
                return false;
            }
            pending.extend(node.variations().iter().map(|line| (line, plies_before)));
        }
    }
    true
}

impl BrowserGame {
    fn open(game: Game, problem: Option<String>, edit_revision: usize) -> Result<Self, String> {
        let pgn = storable(&game).ok_or(TOO_LARGE)?;
        let editor = GameEditor::counting_from(game, edit_revision);
        Ok(Self {
            pgn,
            edit_revision,
            place: editor.place().clone(),
            search: search(&editor),
            revision: 0,
            problem,
            further: 0,
            editor,
        })
    }

    /// Follows the editor after a request. An edit that nobody could save is taken back.
    fn settle(&mut self) -> Result<(), String> {
        let mut taken_back = false;
        if self.edit_revision != self.editor.edit_revision() {
            match storable(self.editor.game()) {
                Some(pgn) => self.pgn = pgn,
                None => taken_back = self.editor.forget_last_change(),
            }
            self.edit_revision = self.editor.edit_revision();
        }
        let search = search(&self.editor);
        if self.search != search || self.place != *self.editor.place() {
            self.place.clone_from(self.editor.place());
            self.search = search;
            self.revision = self.revision.strict_add(1);
        }
        if taken_back {
            return Err(TAKEN_BACK.to_owned());
        }
        Ok(())
    }
}

impl Asked {
    /// What the player reads when the game refuses this request, if there is something to do.
    fn refusal(&self) -> Option<&'static str> {
        let Self::SetComment { text } = self else {
            return None;
        };
        Some(if text.contains('}') {
            COMMENT_WITH_BRACE
        } else {
            UNWRITABLE_COMMENT
        })
    }

    /// Returns nothing if the game refuses the edit.
    fn apply(self, editor: &mut GameEditor, revision: usize) -> Option<()> {
        match self {
            Self::SetTag { tag, text } => editor.set_tag(tag.into(), &text).ok(),
            Self::SetResult { result } => {
                editor.set_result(result.into());
                Some(())
            }
            Self::PlayMove {
                revision: Some(expected),
                ..
            } if expected != revision => None,
            Self::PlayMove {
                from,
                to,
                promotion,
                ..
            } => editor.play(from, to, promotion.map(Into::into)).ok(),
            Self::GoTo { place } => editor.go_to(Place(place)).ok(),
            Self::EditMove(edit) => edit.apply(editor, revision),
            Self::SetComment { text } => editor.set_comment(&text).ok(),
            Self::SetShapes(edit) => editor.set_shapes(&edit.shapes).ok(),
            Self::SetMoveSymbol { symbol } => editor.set_move_symbol(symbol.map(Into::into)).ok(),
            Self::SetPositionSymbol { symbol } => {
                editor.set_position_symbol(symbol.map(Into::into)).ok()
            }
            Self::SetStartPosition { fen } => editor.set_start_position(fen?).ok(),
            Self::Undo => editor.undo().then_some(()),
            Self::Redo => editor.redo().then_some(()),
            Self::PromoteVariation => editor.promote().ok(),
            Self::DeleteVariation => editor.delete_variation().ok(),
            Self::DeleteRest => {
                editor.delete_rest();
                Some(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    const NOTES: &str = "1. e4 e5 2. Nf3 Nc6 (2... Nf6 {Petrov}) *\n";

    fn ask(game: &mut BrowserGame, request: &Value) -> Result<bool, String> {
        game.edit(&request.to_string())
    }

    fn picture(game: &BrowserGame) -> Value {
        serde_json::from_str(&game.picture().unwrap()).unwrap()
    }

    #[test]
    fn a_game_opens_at_its_place_and_follows_the_requests_of_the_desktop_view() {
        let mut game = BrowserGame::new(NOTES, vec![0, 0, 0, 1]).unwrap();
        assert_eq!(game.pgn(), NOTES);
        let opened = picture(&game);
        assert_eq!(opened["revision"], 0);
        assert_eq!(opened["editRevision"], 0);
        assert_eq!(opened["comment"], "Petrov");
        assert_eq!(opened["inVariation"], true);
        assert_eq!(opened["canUndo"], false);

        let good = json!({"type":"SetMoveSymbol","game":7,"symbol":"!"});
        assert_eq!(ask(&mut game, &good), Ok(true));
        assert_eq!(game.pgn(), "1. e4 e5 2. Nf3 Nc6 (2... Nf6 $1 {Petrov}) *\n");
        assert_eq!(picture(&game)["moveSymbol"], "!");
        assert_eq!(picture(&game)["revision"], 0);

        let promote = json!({"type":"EditMove","game":7,"revision":0,"editRevision":1,
            "place":[0,0,0,1],"action":{"type":"PromoteVariation"}});
        assert_eq!(ask(&mut game, &promote.clone()), Ok(true));
        assert_eq!(game.pgn(), "1. e4 e5 2. Nf3 Nf6 $1 {Petrov} (2... Nc6) *\n");
        assert_eq!(game.place(), [0, 0, 0, 0]);
        assert_eq!(ask(&mut game, &promote), Ok(false));

        assert_eq!(ask(&mut game, &json!({"type":"Undo","game":7})), Ok(true));
        assert_eq!(ask(&mut game, &json!({"type":"Undo","game":7})), Ok(true));
        assert_eq!(game.pgn(), NOTES);
        assert_eq!(picture(&game)["canRedo"], true);
    }

    #[test]
    fn a_move_belongs_to_the_position_that_the_player_saw() {
        let mut game = BrowserGame::new("*", Vec::new()).unwrap();
        let play = |revision: usize, from: &str, to: &str| json!({"type":"PlayMove","game":1,"revision":revision,"from":from,"to":to,"promotion":null});
        assert_eq!(ask(&mut game, &play(0, "e2", "e4")), Ok(true));
        assert_eq!(ask(&mut game, &play(0, "e7", "e5")), Ok(false));
        assert_eq!(ask(&mut game, &play(1, "e7", "e6")), Ok(true));
        assert_eq!(game.pgn(), "1. e4 e6 *\n");
        assert_eq!(picture(&game)["revision"], 2);
        assert_eq!(
            ask(&mut game, &json!({"type":"GoTo","game":1,"place":[0]})),
            Ok(true)
        );
        assert_eq!(picture(&game)["revision"], 3);
        assert_eq!(game.pgn(), "1. e4 e6 *\n");
    }

    #[test]
    fn a_refused_comment_says_what_to_change() {
        let mut game = BrowserGame::new(NOTES, vec![0]).unwrap();
        let comment = |text: &str| json!({"type":"SetComment","game":1,"text":text});
        assert_eq!(
            ask(&mut game, &comment("Better is {5. d4}")),
            Err("Your comment contains }, which PGN cannot store. Remove it to go on.".to_owned())
        );
        assert_eq!(game.pgn(), NOTES);
        assert_eq!(ask(&mut game, &comment("Best by test")), Ok(true));
        assert_eq!(picture(&game)["comment"], "Best by test");
    }

    #[test]
    fn an_edit_that_the_server_could_not_save_is_taken_back() {
        let long = "x".repeat(1_048_000);
        let full = format!("1. e4 {{{long}}} 1... e5 {{{long}}} *\n");
        let mut game = BrowserGame::new(&full, vec![0, 0]).unwrap();
        let event = json!({"type":"SetTag","game":1,"tag":"Event","text":"y".repeat(2_000)});
        assert_eq!(
            ask(&mut game, &event),
            Err(
                "Your last change would make this game too large to save. It was undone."
                    .to_owned()
            )
        );
        assert!(game.pgn() == full, "the game changed");
        assert_eq!(picture(&game)["tags"], json!([]));
    }

    #[test]
    fn a_review_that_the_server_could_not_save_is_taken_back() {
        // The few bytes below the limit have no room for two evaluations.
        let long = "x".repeat(1_048_150);
        let full = format!("1. e4 {{{long}}} 1... e5 {{{long}}} *\n");
        let mut game = BrowserGame::new(&full, Vec::new()).unwrap();
        let mut review = BrowserReview::new(&full, 200, "{}").unwrap();
        for line in ["uciok", "readyok"] {
            review.receive(line).unwrap();
        }
        while !review.finished() {
            review.receive("info depth 5 score cp 20 pv e7e5").unwrap();
            review.receive("bestmove e7e5").unwrap();
        }
        assert_eq!(
            game.add_review(&review),
            Err(
                "Your last change would make this game too large to save. It was undone."
                    .to_owned()
            )
        );
        assert!(game.pgn() == full, "the game changed");
    }

    #[test]
    fn a_game_beyond_the_limits_does_not_open() {
        // Fifty thousand moves in one line need more room for their places than for the PGN.
        let line = format!("{}*", "-- ".repeat(50_000));
        assert_eq!(
            BrowserGame::new(&line, Vec::new()).err().as_deref(),
            Some("This game is too large for Zobrist in the browser.")
        );
        for text in ["1. e5 *", "1. e4 *\n\n1. d4 *", ""] {
            assert_eq!(
                BrowserGame::new(text, Vec::new()).err().as_deref(),
                Some("This text is not one complete PGN game."),
                "{text}"
            );
        }
    }

    #[test]
    fn a_pasted_text_opens_its_first_game_and_names_what_is_missing() {
        let pasted = BrowserGame::paste("1. e4 e5 2. Ke3 *\n\n1. d4 *")
            .unwrap()
            .unwrap();
        assert_eq!(pasted.pgn(), "1. e4 e5 *\n");
        assert!(pasted.problem().unwrap().ends_with(", 2 moves kept"));
        assert_eq!(pasted.further(), 1);
        let whole = BrowserGame::paste(NOTES).unwrap().unwrap();
        assert_eq!(whole.problem(), None);
        assert_eq!(whole.further(), 0);
        assert!(BrowserGame::paste("no game here").unwrap().is_none());
    }

    #[test]
    fn an_engine_line_joins_the_notation_once() {
        let mut game = BrowserGame::new("1. e4 *", vec![0]).unwrap();
        let line = |moves: &[&str]| {
            moves
                .iter()
                .map(|&text| text.to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(game.add_variation(line(&["e7e5", "g1f3"])), Ok(Some(true)));
        assert_eq!(game.pgn(), "1. e4 e5 2. Nf3 *\n");
        assert_eq!(game.place(), [0]);
        assert_eq!(game.add_variation(line(&["e7e5"])), Ok(Some(false)));
        assert_eq!(game.add_variation(line(&["e7e4"])), Ok(None));
        assert_eq!(game.add_variation(line(&["knight"])), Ok(None));
    }

    #[test]
    fn a_new_start_position_needs_a_legal_fen() {
        let mut game = BrowserGame::new("*", Vec::new()).unwrap();
        let start = |fen: &str| json!({"type":"SetStartPosition","game":1,"fen":fen});
        assert_eq!(
            ask(&mut game, &start("8/8/8/8/8/8/8/8 w - - 0 1")),
            Ok(false)
        );
        assert_eq!(
            ask(&mut game, &start("4k3/8/8/8/8/8/4P3/4K3 w - - 0 1")),
            Ok(true)
        );
        assert_eq!(picture(&game)["fen"], "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1");
        let described: Value = serde_json::from_str(
            &describe_position(r#"{"type":"Fen","fen":"4k3/8/8/8/8/8/4P3/4K3 b - - 0 1"}"#)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(described["fields"]["turn"], "black");
        assert_eq!(
            describe_position(r#"{"type":"Fen","fen":"?"}"#).as_deref(),
            Ok("null")
        );
    }
}
