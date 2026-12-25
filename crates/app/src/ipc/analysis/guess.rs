//! A line of an open game that hides its moves, so that the player can guess them.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Color, Position as _, Role};
use tauri::async_runtime::spawn_blocking;
use ts_rs::TS;
use zobrist_core::comment::{Evaluation, MoveReadings};
use zobrist_core::editor::{GameEditor, Place};
use zobrist_core::game::{Game, Move};
use zobrist_engine::{Comparison, GameAnalyser, Score, Standing, numbered_moves};

use crate::ipc::database_collection::numbered_move;
use crate::ipc::engines::{program_to_start, this_computer};
use crate::ipc::{ExerciseMove, ExercisePosition, MoveSquares, Response, SharedGames, Side};

/// The engine looks this long at the guess and as long at the move from the game.
const THINKING_TIME: Duration = Duration::from_millis(500);

/// A place in the line that the player guesses.
#[derive(Deserialize, TS)]
pub struct GuessPlace {
    /// The choices that lead to the position before the move, as in the notation.
    place: Vec<usize>,
    /// The side whose moves the player guesses, or none for both sides.
    side: Option<Side>,
}

/// One action of the player in the guessing of one open game.
#[derive(Deserialize, TS)]
pub struct GuessRequest {
    /// The open game's number.
    game: usize,
    /// What the player does.
    action: GuessAction,
}

/// What the player does while the game hides its moves.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum GuessAction {
    /// Ask for the first move of the side from this place on.
    Start(GuessPlace),
    /// Judge a guess.
    Play {
        /// The place of the question.
        at: GuessPlace,
        /// The move on the board.
        played: ExerciseMove,
    },
    /// Tell which piece moves.
    Hint(GuessPlace),
    /// Give up and see the move.
    Show(GuessPlace),
    /// Release the engine.
    End,
}

/// What comes next in the line.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum GuessStep {
    /// The player has to find a move. The question does not tell it.
    Question {
        /// Names the question in the next action.
        place: Vec<usize>,
        /// The moves still to guess, with this one.
        left: usize,
        /// The move that led here with its number, unless the line starts here.
        before: Option<String>,
        /// What the board shows.
        position: ExercisePosition,
    },
    /// The side has no further move in the line.
    Done,
}

/// The answer to one action.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum GuessAnswer {
    /// The first question.
    Started {
        /// The question, or the end if there is nothing to guess.
        next: GuessStep,
    },
    /// Which piece moves.
    Hint {
        /// The name of the piece, like `knight`.
        piece: String,
        /// Its square, like `g1`.
        square: String,
    },
    /// The guess counts, or the player gave up. The game goes on with its own move.
    Found {
        /// How the player got here.
        verdict: GuessVerdict,
        /// The move from the game with its number.
        notation: String,
        /// What the game says about its move, or nothing.
        comment: String,
        /// The position after the move from the game.
        position: ExercisePosition,
        /// The question after it.
        next: Box<GuessStep>,
    },
    /// The guess does not count. This does not tell the move from the game.
    Refused {
        /// The guess with its number.
        notation: String,
        /// Why it does not count.
        reason: GuessRefusal,
    },
    /// The engine is released, or the board is closed.
    Ended,
}

/// Why the game goes on.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum GuessVerdict {
    /// The guess is the move from the game.
    Same,
    /// Another move that is at least as good.
    Other {
        /// The guess with its number.
        notation: String,
        /// Whether it is clearly better than the move from the game.
        better: bool,
        /// The evaluation after the guess. A checkmate has none.
        evaluation: Option<String>,
        /// The evaluation after the move from the game. A checkmate has none.
        game_evaluation: Option<String>,
    },
    /// The player gave up.
    Shown,
}

/// Why a guess does not count.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum GuessRefusal {
    /// It is clearly worse than the move from the game.
    Worse {
        /// The evaluation after the guess.
        evaluation: Option<String>,
        /// The guess and the reply of the engine, like `2. g4 Qh4#`.
        line: String,
    },
    /// It is not the move from the game, and no engine could compare them.
    Unjudged {
        /// Why there is no judgement.
        message: String,
    },
}

/// The engine that compares the guesses on one board. It starts with the first comparison.
#[derive(Default)]
pub(super) struct GuessEngine {
    closed: AtomicBool,
    analyser: Mutex<Option<GameAnalyser>>,
}

impl GuessRequest {
    /// Copies the game before process work on a blocking thread.
    pub(super) async fn answer(
        self,
        games: &SharedGames,
        directory: PathBuf,
    ) -> tauri::Result<Response> {
        let Self { game, action } = self;
        let target = games
            .games
            .lock()
            .await
            .open_games
            .get(&game)
            .map(|open| (open.analysis.clone(), open.editor.game().clone()));
        let answer = match target {
            Some((board, snapshot)) => {
                spawn_blocking(move || board.guesses.answer(action, snapshot, &directory)).await??
            }
            None => GuessAnswer::Ended,
        };
        Ok(Response::GuessMove { answer })
    }
}

impl GuessEngine {
    fn lock(&self) -> MutexGuard<'_, Option<GameAnalyser>> {
        self.analyser.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ends a comparison that runs and waits for the end of the engine process.
    pub(super) fn close(&self) {
        self.closed.store(true, Ordering::Release);
        *self.lock() = None;
    }

    fn answer(&self, action: GuessAction, game: Game, directory: &Path) -> io::Result<GuessAnswer> {
        let (at, played) = match action {
            GuessAction::Start(at) => {
                let mut line = Line::open(game, at)?;
                return Ok(GuessAnswer::Started { next: line.next() });
            }
            GuessAction::Hint(at) => return Line::open(game, at)?.hint(),
            GuessAction::End => {
                *self.lock() = None;
                return Ok(GuessAnswer::Ended);
            }
            GuessAction::Show(at) => (at, None),
            GuessAction::Play { at, played } => (at, Some(played)),
        };
        let mut line = Line::open(game, at)?;
        let Some(played) = played else {
            return line.found(GuessVerdict::Shown);
        };
        let before = line.editor.position().clone();
        let expected = line.expected()?;
        let guess = played.find(&before).ok_or_else(gone)?;
        if guess == expected {
            return line.found(GuessVerdict::Same);
        }
        let notation = numbered_move(&before, guess);
        let comparison = match self.compare(directory, &line.editor, guess, expected) {
            Ok(Some(comparison)) => comparison,
            Ok(None) => return Ok(GuessAnswer::Ended),
            Err(error) => {
                return Ok(GuessAnswer::Refused {
                    notation,
                    reason: GuessRefusal::Unjudged {
                        message: error.to_string(),
                    },
                });
            }
        };
        let evaluation = comparison.evaluation.map(shown);
        if comparison.standing == Standing::Worse {
            let coordinates = guess.to_uci(before.castles().mode());
            let moves: Vec<_> = std::iter::once(coordinates)
                .chain(comparison.reply)
                .map(|coordinates| coordinates.to_string())
                .collect();
            return Ok(GuessAnswer::Refused {
                reason: GuessRefusal::Worse {
                    evaluation,
                    line: numbered_moves(&moves, &before).unwrap_or_else(|| notation.clone()),
                },
                notation,
            });
        }
        line.found(GuessVerdict::Other {
            notation,
            better: comparison.standing == Standing::Better,
            evaluation,
            game_evaluation: comparison.other.map(shown),
        })
    }

    /// Answers nothing if the board closed in the meantime.
    fn compare(
        &self,
        directory: &Path,
        editor: &GameEditor,
        guess: shakmaty::Move,
        expected: shakmaty::Move,
    ) -> io::Result<Option<Comparison>> {
        let mut slot = self.lock();
        let mut analyser = if let Some(running) = slot.take() {
            running
        } else {
            let (program, options) = program_to_start(directory, None)?;
            GameAnalyser::start(
                &program,
                options,
                Some(this_computer().share),
                THINKING_TIME,
            )?
        };
        let comparison = analyser.compare(editor, guess, expected, &self.closed)?;
        // After a failure or a stop the program is of no more use.
        if comparison.is_some() {
            *slot = Some(analyser);
        }
        Ok(comparison)
    }
}

/// The line through a place of the game, with the editor at that place.
struct Line {
    editor: GameEditor,
    side: Option<Side>,
}

impl Line {
    fn open(game: Game, at: GuessPlace) -> io::Result<Self> {
        let mut editor = GameEditor::new(game);
        editor.go_to(Place(at.place)).map_err(|_| gone())?;
        Ok(Self {
            editor,
            side: at.side,
        })
    }

    /// Goes one move on and answers the position before it with the move. A null move, with
    /// which an annotator passes, is nothing to guess.
    fn advance(&mut self) -> Option<(Chess, Option<shakmaty::Move>)> {
        let before = self.editor.position().clone();
        if !self.editor.forward() {
            return None;
        }
        let played = match self.editor.moves_to_place().last() {
            Some(Move::Legal(played)) => Some(*played),
            Some(Move::Null) | None => None,
        };
        Some((before, played))
    }

    /// The move that the question at this place asks for.
    fn expected(&mut self) -> io::Result<shakmaty::Move> {
        let place = self.editor.place().clone();
        let (_, played) = self.advance().ok_or_else(gone)?;
        self.editor.go_to(place).map_err(|_| gone())?;
        played.ok_or_else(gone)
    }

    fn hint(mut self) -> io::Result<GuessAnswer> {
        let expected = self.expected()?;
        let piece = match expected.role() {
            Role::Pawn => "pawn",
            Role::Knight => "knight",
            Role::Bishop => "bishop",
            Role::Rook => "rook",
            Role::Queen => "queen",
            Role::King => "king",
        };
        Ok(GuessAnswer::Hint {
            piece: piece.to_owned(),
            square: expected.from().ok_or_else(gone)?.to_string(),
        })
    }

    /// Plays the move from the game and looks for the next question.
    fn found(mut self, verdict: GuessVerdict) -> io::Result<GuessAnswer> {
        let (before, played) = self.advance().ok_or_else(gone)?;
        let played = played.ok_or_else(gone)?;
        let (text, _) = self.editor.comment();
        Ok(GuessAnswer::Found {
            verdict,
            notation: numbered_move(&before, played),
            comment: MoveReadings::default().read_comment(&text),
            position: ExercisePosition::new(
                self.editor.position(),
                MoveSquares::from_move(played, before.turn()),
            ),
            next: Box::new(self.next()),
        })
    }

    /// The first question from this place on.
    fn next(&mut self) -> GuessStep {
        let mut last = self.arrival();
        let mut first = None;
        let mut left = 0;
        loop {
            let place = self.editor.place().clone();
            let Some((before, played)) = self.advance() else {
                break;
            };
            let asks =
                played.is_some() && self.side.is_none_or(|side| side == before.turn().into());
            if asks {
                left += 1;
                if first.is_none() {
                    first = Some((place, before.clone(), last));
                }
            }
            last = played.map(|played| (before, played));
        }
        let Some((Place(place), position, last)) = first else {
            return GuessStep::Done;
        };
        GuessStep::Question {
            place,
            left,
            before: last
                .as_ref()
                .map(|(before, played)| numbered_move(before, *played)),
            position: ExercisePosition::new(
                &position,
                last.and_then(|(before, played)| MoveSquares::from_move(played, before.turn())),
            ),
        }
    }

    /// The move that led to this place, with the position before it.
    fn arrival(&mut self) -> Option<(Chess, shakmaty::Move)> {
        let place = self.editor.place().clone();
        let played = self.editor.moves_to_place().last().copied();
        if !self.editor.back() {
            return None;
        }
        let before = self.editor.position().clone();
        self.editor.go_to(place).ok()?;
        match played? {
            Move::Legal(played) => Some((before, played)),
            Move::Null => None,
        }
    }
}

fn shown(evaluation: Evaluation) -> String {
    let score = match evaluation {
        Evaluation::Centipawns(value) => Score::Centipawns(value),
        Evaluation::Mate(moves) => Score::Mate(moves),
    };
    score.for_white(Color::White)
}

fn gone() -> io::Error {
    io::Error::other("This move is no longer in the game. Go back and start again.")
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt as _;
    use std::process::Command;
    use std::sync::LockResult;

    use serde_json::{Value, json};
    use tauri::async_runtime::block_on;

    use super::super::AnalysisRequest;
    use super::*;
    use crate::ipc::{EngineAction, Request, engines::ENGINE_START};

    /// 2. g4 loses a piece's worth and 2. Nc3 is as good as 2. Nf3. White's 3. a3 is a mistake.
    const ENGINE: &str = r#"#!/bin/sh
echo $$ > "${0%/*}/pid"
while read -r command; do
    case "$command" in
      uci) echo uciok ;;
      isready) echo readyok ;;
      *g2g4) score=300; line='d7d5 f1g2' ;;
      *a2a3) score=200; line='d7d5' ;;
      position*) score=-20; line='b8c6' ;;
      go*) echo "info depth 5 score cp $score pv $line"; echo 'bestmove e2e4' ;;
      quit) exit ;;
    esac
done
"#;
    const GAME: &str = "1. e4 e5 {[%clk 0:01:00]} 2. Nf3 {Attacks e5. [%eval 0.20]} \
                        (2. f4 exf4 (2... d5 3. exd5)) 2... Nc6 3. a3 *";

    struct Board {
        directory: tempfile::TempDir,
        games: SharedGames,
        game: usize,
        // A poisoned lock still holds its guard.
        _starting: LockResult<MutexGuard<'static, ()>>,
    }

    impl Board {
        fn new(pgn: &str) -> io::Result<Self> {
            let mut board = Self {
                directory: tempfile::tempdir()?,
                games: SharedGames::default(),
                game: 0,
                _starting: ENGINE_START.lock(),
            };
            let opened = board.ask(json!({"type":"OpenPgnText","text":pgn}))?;
            board.game = serde_json::from_value(opened["opened"]["game"].clone())?;
            Ok(board)
        }

        fn with_engine(self) -> io::Result<Self> {
            let path = self.directory.path().join("engine");
            fs::write(&path, ENGINE)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
            EngineAction::Register { path }.apply(self.directory.path())?;
            Ok(self)
        }

        fn ask(&self, request: Value) -> io::Result<Value> {
            let request: Request = serde_json::from_value(request)?;
            let answer = block_on(self.games.answer(request)).map_err(io::Error::other)?;
            Ok(serde_json::to_value(answer)?)
        }

        fn act(&self, action: &Value) -> io::Result<Value> {
            let request: AnalysisRequest = serde_json::from_value(
                json!({"type":"GuessMove","game":self.game,"action":action}),
            )?;
            let directory = self.directory.path().to_owned();
            let answer =
                block_on(request.answer(&self.games, directory)).map_err(io::Error::other)?;
            Ok(json!(answer)["answer"].clone())
        }

        fn start(&self, place: &[usize], side: Option<&str>) -> io::Result<Value> {
            let answer = self.act(&json!({"type":"Start","place":place,"side":side}))?;
            assert_eq!(answer["type"], "Started");
            Ok(answer["next"].clone())
        }

        fn play(&self, place: &[usize], from: &str, to: &str) -> io::Result<Value> {
            self.act(&json!({
                "type":"Play","at":{"place":place,"side":"white"},
                "played":{"from":from,"to":to,"promotion":null}
            }))
        }

        fn engine_runs(&self) -> io::Result<bool> {
            let pid = fs::read_to_string(self.directory.path().join("pid"))?;
            let found = Command::new("kill").args(["-0", pid.trim()]).output()?;
            Ok(found.status.success())
        }
    }

    /// The place of a question, its moves left and the move before it.
    fn summary(step: &Value) -> Value {
        json!([step["place"], step["left"], step["before"]])
    }

    #[test]
    fn asks_for_the_moves_of_one_side_or_of_both_along_the_line_on_the_board() -> io::Result<()> {
        let board = Board::new(GAME)?;
        assert_eq!(
            summary(&board.start(&[], Some("white"))?),
            json!([[], 3, null])
        );
        assert_eq!(
            summary(&board.start(&[], Some("black"))?),
            json!([[0], 2, "1. e4"])
        );
        assert_eq!(summary(&board.start(&[], None)?), json!([[], 5, null]));
        // From the variation 2. f4 d5 the line goes on with 3. exd5.
        assert_eq!(
            summary(&board.start(&[0, 0, 1, 1], None)?),
            json!([[0, 0, 1, 1], 1, "2... d5"])
        );
        let end = board.start(&[0, 0, 0, 0, 0], Some("white"))?;
        assert_eq!(end, json!({"type":"Done"}));
        assert_eq!(
            board.start(&[0, 0, 5], None).unwrap_err().to_string(),
            "This move is no longer in the game. Go back and start again."
        );
        Ok(())
    }

    #[test]
    fn a_question_shows_the_position_and_not_the_move() -> io::Result<()> {
        let mut question = Board::new(GAME)?.start(&[0], Some("white"))?;
        question["position"]["legalMoves"].take();
        assert_eq!(
            question,
            json!({
                "type":"Question","place":[0,0],"left":2,"before":"1... e5",
                "position":{
                    "fen":"rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
                    "turn":"white","inCheck":false,"legalMoves":null,
                    "lastMove":{"from":"e7","to":"e5"}
                }
            })
        );
        Ok(())
    }

    #[test]
    fn the_move_of_the_game_needs_no_engine_and_brings_its_comment() -> io::Result<()> {
        let found = Board::new(GAME)?.play(&[0, 0], "g1", "f3")?;
        assert_eq!(found["verdict"], json!({"type":"Same"}));
        assert_eq!(found["notation"], "2. Nf3");
        assert_eq!(found["comment"], "Attacks e5.");
        assert_eq!(
            found["position"]["lastMove"],
            json!({"from":"g1","to":"f3"})
        );
        assert_eq!(
            summary(&found["next"]),
            json!([[0, 0, 0, 0], 1, "2... Nc6"])
        );
        Ok(())
    }

    #[test]
    fn a_worse_move_is_refused_with_the_reply_and_an_equal_one_counts() -> io::Result<()> {
        let board = Board::new(GAME)?.with_engine()?;
        assert_eq!(
            board.play(&[0, 0], "g2", "g4")?,
            json!({
                "type":"Refused","notation":"2. g4",
                "reason":{"type":"Worse","evaluation":"−3.00","line":"2. g4 d5 3. Bg2"}
            })
        );
        let equal = board.play(&[0, 0], "b1", "c3")?;
        assert_eq!(equal["type"], "Found");
        assert_eq!(equal["notation"], "2. Nf3");
        assert_eq!(
            equal["verdict"],
            json!({
                "type":"Other","notation":"2. Nc3","better":false,
                "evaluation":"+0.20","game_evaluation":"+0.20"
            })
        );
        let better = board.play(&[0, 0, 0, 0], "f1", "b5")?;
        assert_eq!(better["verdict"]["better"], true);
        assert_eq!(better["next"], json!({"type":"Done"}));
        Ok(())
    }

    #[test]
    fn without_an_engine_another_move_is_not_judged() -> io::Result<()> {
        assert_eq!(
            Board::new(GAME)?.play(&[0, 0], "g2", "g4")?,
            json!({
                "type":"Refused","notation":"2. g4",
                "reason":{"type":"Unjudged","message":
                    "Open Engines to add or install a local UCI engine."}
            })
        );
        Ok(())
    }

    #[test]
    fn helps_with_the_piece_and_then_with_the_move() -> io::Result<()> {
        let board = Board::new(GAME)?;
        assert_eq!(
            board.act(&json!({"type":"Hint","place":[0,0],"side":"white"}))?,
            json!({"type":"Hint","piece":"knight","square":"g1"})
        );
        let shown = board.act(&json!({"type":"Show","place":[0,0],"side":"white"}))?;
        assert_eq!(shown["verdict"], json!({"type":"Shown"}));
        assert_eq!(shown["notation"], "2. Nf3");
        Ok(())
    }

    #[test]
    fn a_null_move_is_nothing_to_guess() -> io::Result<()> {
        let board = Board::new("1. e4 -- 2. d4 *")?;
        assert_eq!(
            summary(&board.start(&[], Some("black"))?),
            json!([null, null, null])
        );
        assert_eq!(summary(&board.start(&[0], None)?), json!([[0, 0], 1, null]));
        Ok(())
    }

    #[test]
    fn the_engine_ends_with_the_training_and_with_the_board() -> io::Result<()> {
        let board = Board::new(GAME)?.with_engine()?;
        let end = json!({"type":"End"});
        board.play(&[0, 0], "g2", "g4")?;
        assert!(board.engine_runs()?);
        assert_eq!(board.act(&end)?, json!({"type":"Ended"}));
        assert!(!board.engine_runs()?);
        board.play(&[0, 0], "g2", "g4")?;
        assert!(board.engine_runs()?);
        board.ask(json!({"type":"CloseGame","game":board.game}))?;
        assert!(!board.engine_runs()?);
        Ok(())
    }
}
