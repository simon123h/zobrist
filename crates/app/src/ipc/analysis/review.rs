//! The engine's way through the main line of an open game.

use std::io;
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::async_runtime::spawn_blocking;
use ts_rs::TS;
use zobrist_board::Evaluated;
use zobrist_core::game::Game;
use zobrist_engine::{AnalysedGame, GameAnalyser};

use crate::ipc::engines::{program_to_start, this_computer};
use crate::ipc::{GamePicture, Games, OpenGame, Response, SharedGames};

/// What the player does with the analysis of an open game.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum ReviewAction {
    /// Send the default engine through the main line. An earlier run of this game ends.
    Start {
        /// Thinking time for each position in milliseconds.
        #[ts(type = "number")]
        thinking_time: NonZeroU32,
    },
    /// End the run and leave the game as it is.
    Stop,
    /// Read the progress. The first look after the end puts the result into the game.
    Status,
}

/// The state of the analysis of an open game.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum GameReview {
    /// Nothing runs.
    Idle,
    /// The engine works.
    Running {
        /// Positions that the engine has seen.
        done: usize,
        /// Positions of the main line.
        positions: usize,
        /// Thinking time for the remaining positions.
        #[ts(type = "number")]
        seconds_left: u64,
    },
    /// This answer put the result into the game.
    Added {
        /// The game with its evaluations, marks and better lines.
        picture: Box<GamePicture>,
        /// The loss and the mistakes of each side.
        evaluated: Evaluated,
    },
    /// The game stays as it was.
    Failed {
        /// The reason to show the player.
        message: String,
    },
}

/// The run of one open game, if there is one.
#[derive(Default)]
pub(super) struct ReviewSlot(Mutex<Slot>);

#[derive(Default)]
enum Slot {
    #[default]
    Empty,
    Running(Run),
    /// The board is closed, and a late start must not leave an engine behind.
    Closed,
}

struct Run {
    progress: Arc<Progress>,
    positions: usize,
    thinking_time: Duration,
    worker: JoinHandle<io::Result<Option<AnalysedGame>>>,
}

#[derive(Default)]
struct Progress {
    stop: AtomicBool,
    done: AtomicUsize,
}

impl Run {
    fn start(game: Game, thinking_time: Duration, directory: PathBuf) -> Self {
        let progress = Arc::<Progress>::default();
        let seen = progress.clone();
        // The engine sees the position before each move and the one after the last.
        let positions = game.counts().main_line_moves + 1;
        let worker = thread::spawn(move || {
            let (program, options) = program_to_start(&directory, None)?;
            GameAnalyser::start(
                &program,
                options,
                Some(this_computer().share),
                thinking_time,
            )?
            .analyse(game, &seen.stop, || {
                seen.done.fetch_add(1, Ordering::Release);
            })
        });
        Self {
            progress,
            positions,
            thinking_time,
            worker,
        }
    }

    fn picture(&self) -> GameReview {
        let done = self.progress.done.load(Ordering::Acquire);
        let left = u32::try_from(self.positions.saturating_sub(done)).unwrap_or(u32::MAX);
        GameReview::Running {
            done,
            positions: self.positions,
            seconds_left: self.thinking_time.saturating_mul(left).as_secs(),
        }
    }

    fn result(self) -> io::Result<Option<AnalysedGame>> {
        self.worker
            .join()
            .map_err(|_| io::Error::other("The analysis ended unexpectedly."))?
    }

    /// Waits until the engine process has ended.
    fn stop(self) {
        self.progress.stop.store(true, Ordering::Release);
        let _unwanted = self.result();
    }
}

/// Copies the game before process work on a blocking thread.
pub(super) async fn answer(
    action: ReviewAction,
    game: usize,
    games: &SharedGames,
    directory: PathBuf,
) -> tauri::Result<Response> {
    let target = games
        .games
        .lock()
        .await
        .open_games
        .get(&game)
        .map(|open| (open.analysis.clone(), open.editor.game().clone()));
    let Some((board, snapshot)) = target else {
        return Ok(Response::ReviewGame {
            review: GameReview::Idle,
        });
    };
    let games = games.games.clone();
    let review = spawn_blocking(move || {
        board
            .review
            .answer(&action, game, snapshot, directory, &games)
    })
    .await?;
    Ok(Response::ReviewGame { review })
}

impl ReviewSlot {
    fn lock(&self) -> MutexGuard<'_, Slot> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn close(&self) {
        if let Slot::Running(run) = std::mem::replace(&mut *self.lock(), Slot::Closed) {
            run.stop();
        }
    }

    /// Takes the time of the engine's end or of an engine's answer at most, never of a run.
    fn answer(
        &self,
        action: &ReviewAction,
        game: usize,
        snapshot: Game,
        directory: PathBuf,
        games: &tauri::async_runtime::Mutex<Games>,
    ) -> GameReview {
        let mut slot = self.lock();
        if matches!(*slot, Slot::Closed) {
            return GameReview::Idle;
        }
        let run = match (action, std::mem::take(&mut *slot)) {
            (ReviewAction::Status, Slot::Running(run)) => run,
            (ReviewAction::Status, _) => return GameReview::Idle,
            (ReviewAction::Start { thinking_time }, earlier) => {
                if let Slot::Running(earlier) = earlier {
                    earlier.stop();
                }
                let thinking_time = Duration::from_millis(thinking_time.get().into());
                Run::start(snapshot, thinking_time, directory)
            }
            (ReviewAction::Stop, earlier) => {
                if let Slot::Running(earlier) = earlier {
                    earlier.stop();
                }
                return GameReview::Idle;
            }
        };
        if !run.worker.is_finished() {
            let picture = run.picture();
            *slot = Slot::Running(run);
            return picture;
        }
        match run.result() {
            Ok(Some(analysed)) => games
                .blocking_lock()
                .open_games
                .get_mut(&game)
                .map_or(GameReview::Idle, |open| GameReview::add(open, &analysed)),
            Ok(None) => GameReview::Idle,
            Err(error) => GameReview::Failed {
                message: error.to_string(),
            },
        }
    }
}

impl GameReview {
    fn add(open: &mut OpenGame, analysed: &AnalysedGame) -> Self {
        match open.edit(|editor| analysed.add_to(editor)) {
            Ok(()) => Self::Added {
                picture: Box::new(open.picture()),
                evaluated: Evaluated::of(analysed, true),
            },
            Err(message) => Self::Failed {
                message: message.to_owned(),
            },
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt as _;
    use std::process::Command;
    use std::sync::LockResult;
    use std::time::Instant;

    use serde_json::{Value, json};
    use tauri::async_runtime::block_on;

    use super::super::AnalysisRequest;
    use super::*;
    use crate::ipc::{EngineAction, Request, engines::ENGINE_START};

    /// Black throws away three pawns with 1... e5, and White gives them back with 2. a3. The
    /// engine waits before 2. a3 while there is a file `hold`.
    const ENGINE: &str = r#"#!/bin/sh
echo $$ > "${0%/*}/pid"
while read -r command; do
    case "$command" in
      uci) echo uciok ;;
      isready) echo readyok ;;
      'position startpos moves e2e4 e7e5')
        score=300; line='g1f3 b8c6'
        while [ -e "${0%/*}/hold" ]; do sleep 0.02; done ;;
      position*) score=0; line='c7c5 g1f3' ;;
      go*) echo "info depth 5 score cp $score pv $line"; echo 'bestmove e2e4' ;;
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

        fn with_engine(self) -> io::Result<Self> {
            let path = self.file("engine");
            fs::write(&path, ENGINE)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
            EngineAction::Register { path }.apply(self.directory.path())?;
            Ok(self)
        }

        fn file(&self, name: &str) -> PathBuf {
            self.directory.path().join(name)
        }

        fn ask(&self, request: Value) -> io::Result<Value> {
            let request: Request = serde_json::from_value(request)?;
            let answer = block_on(self.games.answer(request)).map_err(io::Error::other)?;
            Ok(serde_json::to_value(answer)?)
        }

        fn review(&self, action: &Value) -> io::Result<Value> {
            let request: AnalysisRequest = serde_json::from_value(
                json!({"type":"ReviewGame","game":self.game,"action":action}),
            )?;
            let directory = self.directory.path().to_owned();
            let answer =
                block_on(request.answer(&self.games, directory)).map_err(io::Error::other)?;
            Ok(json!(answer)["review"].clone())
        }

        fn start(&self) -> io::Result<Value> {
            self.review(&json!({"type":"Start","thinking_time":20}))
        }

        /// The first answer that `wanted` accepts.
        fn wait(&self, wanted: impl Fn(&Value) -> bool) -> io::Result<Value> {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let review = self.review(&json!({"type":"Status"}))?;
                if wanted(&review) {
                    return Ok(review);
                }
                if Instant::now() > deadline {
                    return Err(io::Error::other(format!("still {review}")));
                }
                thread::sleep(Duration::from_millis(5));
            }
        }

        fn end(&self) -> io::Result<Value> {
            self.wait(|review| review["type"] != "Running")
        }

        /// Starts and returns once the engine waits at the third of the positions.
        fn start_and_hold(&self) -> io::Result<()> {
            fs::write(self.file("hold"), "")?;
            self.start()?;
            self.wait(|review| review["done"] == 2).map(drop)
        }

        fn release(&self) -> io::Result<()> {
            fs::remove_file(self.file("hold"))
        }

        fn pgn(&self) -> io::Result<String> {
            let answer = self.ask(json!({"type":"GamePgn","game":self.game}))?;
            Ok(answer["text"]
                .as_str()
                .unwrap_or_default()
                .replace('\n', " "))
        }

        fn engine_runs(&self) -> io::Result<bool> {
            let pid = fs::read_to_string(self.file("pid"))?;
            let found = Command::new("kill").args(["-0", pid.trim()]).output()?;
            Ok(found.status.success())
        }
    }

    const PLAYED: &str = "1. e4 e5 2. a3 * ";
    const MARKED: &str = "1. e4 {[%eval 0.00]} 1... e5 $4 {[%eval 3.00]} (1... c5 {[%eval 0.00]} 2. Nf3) \
                          2. a3 $4 {[%eval 0.00]} (2. Nf3 {[%eval 3.00]} 2... Nc6) * ";

    #[test]
    fn marks_the_open_game_in_one_undo_step() -> io::Result<()> {
        let board = Board::new(PLAYED)?.with_engine()?;
        assert_eq!(
            board.review(&json!({"type":"Status"}))?,
            json!({"type":"Idle"})
        );
        assert_eq!(board.start()?["positions"], 4);
        let added = board.end()?;
        assert_eq!(added["type"], "Added");
        assert_eq!(
            added["evaluated"],
            json!({"white_loss":150,"black_loss":300,"mistakes":{
                "white":{"blunders":1,"mistakes":0,"dubious":0},
                "black":{"blunders":1,"mistakes":0,"dubious":0}
            }})
        );
        assert_eq!(
            added["picture"]["notation"][1]["evaluation"],
            json!({"text":"+3.00","chances":502})
        );
        assert_eq!(board.pgn()?, MARKED);
        assert_eq!(
            board.review(&json!({"type":"Status"}))?,
            json!({"type":"Idle"})
        );
        let undone = board.ask(json!({"type":"Undo","game":board.game}))?;
        assert_eq!(undone["picture"]["canUndo"], false);
        assert_eq!(board.pgn()?, PLAYED);
        Ok(())
    }

    #[test]
    fn keeps_what_the_player_adds_while_the_engine_works() -> io::Result<()> {
        let board = Board::new(PLAYED)?.with_engine()?;
        board.start_and_hold()?;
        assert_eq!(
            board.review(&json!({"type":"Status"}))?,
            json!({"type":"Running","done":2,"positions":4,"seconds_left":0})
        );
        board.ask(json!({"type":"GoTo","game":board.game,"place":[0,0,0]}))?;
        board.ask(json!({"type":"SetComment","game":board.game,"text":"Slow."}))?;
        board.ask(json!({
            "type":"PlayMove","game":board.game,"from":"d7","to":"d5","promotion":null
        }))?;
        board.release()?;
        let added = board.end()?;
        assert_eq!(added["picture"]["place"], json!([0, 0, 0, 0]));
        assert_eq!(
            board.pgn()?,
            MARKED
                .replace("2. a3 $4 {", "2. a3 $4 {Slow.} {")
                .replace("Nc6) *", "Nc6) 2... d5 *")
        );
        Ok(())
    }

    #[test]
    fn a_second_analysis_replaces_the_first() -> io::Result<()> {
        let board = Board::new(PLAYED)?.with_engine()?;
        board.start()?;
        board.end()?;
        // The comment makes the better line for White the player's own.
        board.ask(json!({"type":"GoTo","game":board.game,"place":[0,0,1]}))?;
        board.ask(json!({"type":"SetComment","game":board.game,"text":"Natural."}))?;
        let first = board.pgn()?;
        // Now 1... e5 costs less, and the engine prefers another reply to it.
        let engine = ENGINE
            .replace("score=300; line='g1f3 b8c6'", "score=60; line='f1c4 g8f6'")
            .replace("line='c7c5 g1f3'", "line='e7e6 d2d4'");
        fs::write(board.file("engine"), engine)?;
        board.start()?;
        let added = board.end()?;
        assert_eq!(
            added["evaluated"]["mistakes"],
            json!({
                "white":{"blunders":0,"mistakes":0,"dubious":1},
                "black":{"blunders":0,"mistakes":0,"dubious":1}
            })
        );
        assert_eq!(
            board.pgn()?,
            "1. e4 {[%eval 0.00]} 1... e5 $6 {[%eval 0.60]} (1... e6 {[%eval 0.00]} 2. d4) \
             2. a3 $6 {[%eval 0.00]} (2. Nf3 {Natural.}) \
             (2. Bc4 {[%eval 0.60]} 2... Nf6) * "
        );
        board.ask(json!({"type":"Undo","game":board.game}))?;
        assert_eq!(board.pgn()?, first);
        Ok(())
    }

    #[test]
    fn refuses_a_game_whose_moves_changed() -> io::Result<()> {
        let board = Board::new(PLAYED)?.with_engine()?;
        board.start_and_hold()?;
        board.ask(json!({"type":"GoTo","game":board.game,"place":[0]}))?;
        board.ask(json!({"type":"DeleteRest","game":board.game}))?;
        board.release()?;
        assert_eq!(
            board.end()?,
            json!({"type":"Failed","message":
                "The moves changed while the engine worked. Analyse the game again."})
        );
        assert_eq!(board.pgn()?, "1. e4 * ");
        Ok(())
    }

    #[test]
    fn a_stop_and_a_closed_board_end_the_engine() -> io::Result<()> {
        let board = Board::new(PLAYED)?.with_engine()?;
        board.start_and_hold()?;
        assert_eq!(
            board.review(&json!({"type":"Stop"}))?,
            json!({"type":"Idle"})
        );
        assert!(!board.engine_runs()?);
        assert_eq!(board.pgn()?, PLAYED);
        board.start()?;
        board.wait(|review| review["done"] == 2)?;
        assert!(board.engine_runs()?);
        board.ask(json!({"type":"CloseGame","game":board.game}))?;
        assert!(!board.engine_runs()?);
        assert_eq!(board.start()?, json!({"type":"Idle"}));
        Ok(())
    }

    #[test]
    fn says_why_nothing_was_analysed() -> io::Result<()> {
        let board = Board::new(PLAYED)?;
        board.start()?;
        assert_eq!(
            board.end()?,
            json!({"type":"Failed","message":
                "Open Engines to add or install a local UCI engine."})
        );
        Ok(())
    }
}
