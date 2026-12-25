//! The grade of every move of the shown position, for the piece in the player's hand.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Position as _};
use tauri::async_runtime::spawn_blocking;
use ts_rs::TS;
use zobrist_engine::{Engine, LineCount, MoveGrade, Position as EnginePosition, grade_moves};

use crate::ipc::engines::{has_default, program_to_start, this_computer};
use crate::ipc::{MoveSquares, Response, SharedGames};

/// The colors settle within this time, and the engine then rests until the next position.
const THINKING_TIME: Duration = Duration::from_secs(2);

/// A request of the board of one open game to its live analysis.
#[derive(Deserialize, TS)]
pub struct LiveQuery {
    game: usize,
    action: LiveAction,
}

/// What the board wants from the live analysis of its game.
#[derive(Deserialize, TS)]
enum LiveAction {
    /// Read the grades at the current position. The default engine starts if none runs.
    Look,
    /// Release the program.
    Stop,
}

/// The grades of the moves at one position of an open game.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum LiveAnalysis {
    /// No engine runs for this board.
    Stopped,
    /// What the engine has found so far.
    Graded {
        /// The position that the moves belong to.
        revision: usize,
        /// Each pair of squares once.
        moves: Vec<GradedMove>,
        /// Whether these grades are the last ones of this position.
        finished: bool,
    },
    /// The engine could not start or gave up.
    Failed {
        /// The reason to show the player.
        message: String,
    },
}

/// The squares of a move and what it is worth.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct GradedMove {
    #[serde(flatten)]
    squares: MoveSquares,
    grade: Grade,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
enum Grade {
    Best,
    Good,
    Dubious,
    Mistake,
    Blunder,
}

impl From<MoveGrade> for Grade {
    fn from(grade: MoveGrade) -> Self {
        match grade {
            MoveGrade::Best => Self::Best,
            MoveGrade::Good => Self::Good,
            MoveGrade::Dubious => Self::Dubious,
            MoveGrade::Mistake => Self::Mistake,
            MoveGrade::Blunder => Self::Blunder,
        }
    }
}

/// The engine of one board, if it runs.
#[derive(Default)]
pub(super) struct LiveSlot(Mutex<Slot>);

#[derive(Default)]
enum Slot {
    #[default]
    Empty,
    Running(Run),
    /// The board is closed, and a late look must not leave an engine behind.
    Closed,
}

struct Run {
    engine: Engine,
    program: (PathBuf, BTreeMap<String, String>),
    revision: usize,
}

struct Shown {
    revision: usize,
    search: EnginePosition,
    position: Chess,
}

impl LiveQuery {
    /// Copies the position before process work on a blocking thread.
    pub(super) async fn answer(
        self,
        games: &SharedGames,
        directory: PathBuf,
    ) -> tauri::Result<Response> {
        let games = games.games.lock().await;
        let target = games.open_games.get(&self.game).map(|open| {
            (
                open.analysis.clone(),
                Shown {
                    revision: open.position.revision,
                    search: open.position.search.clone(),
                    position: open.editor.position().clone(),
                },
            )
        });
        drop(games);
        let Some((board, shown)) = target else {
            return Ok(Response::LiveAnalysis {
                analysis: LiveAnalysis::Stopped,
            });
        };
        let analysis = spawn_blocking(move || match self.action {
            LiveAction::Look => board.live.look(&shown, &directory),
            LiveAction::Stop => board.live.stop(),
        })
        .await?;
        Ok(Response::LiveAnalysis { analysis })
    }
}

impl LiveSlot {
    pub(super) fn close(&self) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Slot::Closed;
    }

    fn stop(&self) -> LiveAnalysis {
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Slot::Running(_) = *slot {
            *slot = Slot::Empty;
        }
        LiveAnalysis::Stopped
    }

    fn look(&self, shown: &Shown, directory: &Path) -> LiveAnalysis {
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let revision = shown.revision;
        if shown.position.legal_moves().is_empty() {
            return LiveAnalysis::Graded {
                revision,
                moves: Vec::new(),
                finished: true,
            };
        }
        let previous = match std::mem::take(&mut *slot) {
            Slot::Empty => None,
            Slot::Running(run) => Some(run),
            Slot::Closed => {
                *slot = Slot::Closed;
                return LiveAnalysis::Stopped;
            }
        };
        let answer = has_default(directory).and_then(|found| {
            if !found {
                return Ok(None);
            }
            let run = Run::at(shown, previous, directory)?;
            let snapshot = run.engine.snapshot().map_err(io::Error::other)?;
            Ok(Some((run, snapshot)))
        });
        match answer {
            // The grades are on from the start, so a player without an engine never asked for one.
            Ok(None) => LiveAnalysis::Stopped,
            Ok(Some((run, snapshot))) => {
                *slot = Slot::Running(run);
                if snapshot.revision != revision {
                    // A newer look has already taken the engine to another position.
                    return LiveAnalysis::Stopped;
                }
                let grades = grade_moves(&snapshot.lines, &shown.position);
                LiveAnalysis::Graded {
                    revision,
                    moves: GradedMove::all(grades, &shown.position),
                    finished: snapshot.finished,
                }
            }
            Err(error) => LiveAnalysis::Failed {
                message: error.to_string(),
            },
        }
    }
}

impl Run {
    /// Takes the running engine to this position. A new position also takes up a new default
    /// engine or its new settings.
    fn at(shown: &Shown, previous: Option<Self>, directory: &Path) -> io::Result<Self> {
        let every_move = LineCount::for_every_move(&shown.position);
        let previous = match previous {
            Some(run) if run.revision >= shown.revision => return Ok(run),
            older => older,
        };
        let program = program_to_start(directory, None)?;
        if let Some(mut run) = previous
            && run.program == program
        {
            run.engine
                .set_search(shown.revision, shown.search.clone(), every_move);
            run.revision = shown.revision;
            return Ok(run);
        }
        let (path, values) = program.clone();
        let engine = Engine::start_with_limit(
            &path,
            shown.revision,
            shown.search.clone(),
            every_move,
            values,
            Some(this_computer().share),
            THINKING_TIME,
        )?;
        Ok(Self {
            engine,
            program,
            revision: shown.revision,
        })
    }
}

impl GradedMove {
    /// Four promotions share their squares, and the best of them counts.
    fn all(grades: Vec<(shakmaty::Move, MoveGrade)>, position: &Chess) -> Vec<Self> {
        let mut moves = Vec::<Self>::new();
        for (chess_move, grade) in grades {
            if let Some(squares) = MoveSquares::from_move(chess_move, position.turn())
                && moves.iter().all(|graded| graded.squares != squares)
            {
                moves.push(Self {
                    squares,
                    grade: grade.into(),
                });
            }
        }
        moves
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt as _;
    use std::process::Command;
    use std::sync::LockResult;
    use std::sync::MutexGuard;
    use std::thread;
    use std::time::Instant;

    use serde_json::{Value, json};
    use tauri::async_runtime::block_on;

    use super::super::AnalysisRequest;
    use super::*;
    use crate::ipc::{EngineAction, Request, engines::ENGINE_START};

    /// Knows the start position, the one after 1. e4 and a pawn before its promotion.
    const ENGINE: &str = r#"#!/bin/sh
echo $$ > "$0.pid"
while read -r command; do
    echo "$command" >> "$0.commands"
    case "$command" in
      uci) echo 'option name MultiPV type spin default 1 min 1 max 256'; echo uciok ;;
      isready) echo readyok ;;
      position*) position=$command ;;
      go*)
        case "$position" in
          'position startpos')
            echo 'info depth 9 multipv 1 score cp 30 pv e2e4 e7e5'
            echo 'info depth 9 multipv 2 score cp -250 pv g2g4 d7d5' ;;
          'position startpos moves e2e4')
            echo 'info depth 9 multipv 1 score cp -20 pv e7e5' ;;
          *)
            echo 'info depth 9 multipv 1 score cp 900 pv a7a8q'
            echo 'info depth 9 multipv 2 score cp 0 pv a7a8n' ;;
        esac
        echo 'bestmove e2e4' ;;
      quit) exit ;;
    esac
done
"#;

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

        fn register(&self, name: &str) -> io::Result<PathBuf> {
            let path = self.directory.path().canonicalize()?.join(name);
            fs::write(&path, ENGINE)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
            EngineAction::Register { path: path.clone() }.apply(self.directory.path())?;
            Ok(path)
        }

        fn ask(&self, request: Value) -> io::Result<Value> {
            let request: Request = serde_json::from_value(request)?;
            let answer = block_on(self.games.answer(request)).map_err(io::Error::other)?;
            Ok(serde_json::to_value(answer)?)
        }

        fn live(&self, action: &str) -> io::Result<Value> {
            let request: AnalysisRequest = serde_json::from_value(
                json!({"type":"LiveAnalysis","game":self.game,"action":action}),
            )?;
            let directory = self.directory.path().to_owned();
            let answer =
                block_on(request.answer(&self.games, directory)).map_err(io::Error::other)?;
            Ok(json!(answer)["analysis"].clone())
        }

        /// The last grades of the current position.
        fn grades(&self) -> io::Result<Value> {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let analysis = self.live("Look")?;
                if analysis["finished"] != false {
                    return Ok(analysis);
                }
                assert!(Instant::now() < deadline, "still {analysis}");
                thread::sleep(Duration::from_millis(5));
            }
        }
    }

    fn runs(engine: &Path) -> io::Result<bool> {
        let pid = fs::read_to_string(engine.with_extension("pid"))?;
        let found = Command::new("kill").args(["-0", pid.trim()]).output()?;
        Ok(found.status.success())
    }

    #[test]
    fn grades_every_move_of_each_position_until_it_is_stopped() -> io::Result<()> {
        let board = Board::new("1. e4 *")?;
        let engine = board.register("engine")?;
        assert_eq!(
            board.grades()?,
            json!({"type":"Graded","revision":0,"finished":true,"moves":[
                {"from":"e2","to":"e4","grade":"Best"},
                {"from":"g2","to":"g4","grade":"Blunder"}
            ]})
        );
        let commands = fs::read_to_string(engine.with_extension("commands"))?;
        assert!(commands.contains("setoption name MultiPV value 20\n"));
        assert!(commands.contains("go movetime 2000\n"));

        board.ask(json!({"type":"GoTo","game":board.game,"place":[0]}))?;
        assert_eq!(
            board.grades()?,
            json!({"type":"Graded","revision":1,"finished":true,"moves":[
                {"from":"e7","to":"e5","grade":"Best"}
            ]})
        );
        let commands = fs::read_to_string(engine.with_extension("commands"))?;
        assert_eq!(commands.lines().filter(|line| *line == "uci").count(), 1);

        assert!(runs(&engine)?);
        assert_eq!(board.live("Stop")?, json!({"type":"Stopped"}));
        assert!(!runs(&engine)?);
        Ok(())
    }

    #[test]
    fn squares_of_a_promotion_take_the_grade_of_its_best_piece() -> io::Result<()> {
        let board = Board::new("[FEN \"8/P6k/8/8/8/8/8/K7 w - - 0 1\"]\n\n*")?;
        board.register("engine")?;
        assert_eq!(
            board.grades()?["moves"],
            json!([{"from":"a7","to":"a8","grade":"Best"}])
        );
        Ok(())
    }

    #[test]
    fn a_new_default_engine_takes_over_at_the_next_position() -> io::Result<()> {
        let board = Board::new("1. e4 *")?;
        let first = board.register("first")?;
        board.grades()?;
        let second = board.register("second")?;
        EngineAction::SetDefault {
            path: second.clone(),
        }
        .apply(board.directory.path())?;
        board.ask(json!({"type":"GoTo","game":board.game,"place":[0]}))?;
        board.grades()?;
        assert!(!runs(&first)?);
        assert!(runs(&second)?);
        board.ask(json!({"type":"CloseGame","game":board.game}))?;
        assert!(!runs(&second)?);
        assert_eq!(board.live("Look")?, json!({"type":"Stopped"}));
        Ok(())
    }

    #[test]
    fn stays_quiet_without_an_engine_and_needs_none_after_mate() -> io::Result<()> {
        let board = Board::new("1. f3 e5 2. g4 Qh4# *")?;
        assert_eq!(board.live("Look")?, json!({"type":"Stopped"}));
        board.ask(json!({"type":"GoTo","game":board.game,"place":[0,0,0,0]}))?;
        assert_eq!(
            board.live("Look")?,
            json!({"type":"Graded","revision":1,"moves":[],"finished":true})
        );
        Ok(())
    }
}
