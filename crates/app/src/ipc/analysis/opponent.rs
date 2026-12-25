//! A game of the player against an engine, on a board of its own.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use shakmaty::{Color, KnownOutcome, Outcome, Position as _};
use tauri::async_runtime::spawn_blocking;
use ts_rs::TS;
use zobrist_core::editor::{EditableTag, GameEditor, Place};
use zobrist_core::ending::Ending;
use zobrist_core::game::{Game, Tag};
use zobrist_engine::{Candidate, GameAnalyser, set_rating};

use super::BoardAnalysis;
use crate::ipc::engines::{program_to_start, this_computer};
use crate::ipc::{GamePicture, GameSource, OpenGame, OpenedGame, Response, SharedGames, Side};

/// The name of the person at the board in the game.
const PLAYER: &str = "Player";

const NOT_COPIED: &str = "The moves on the board could not be copied.";
/// The engine takes this long for a move.
const THINKING_TIME: Duration = Duration::from_secs(1);

/// A game that the player wants to begin.
#[derive(Deserialize, TS)]
pub struct NewEngineGame {
    /// The open game with the first position on its board. It stays as it is.
    game: usize,
    /// The registered program.
    engine: PathBuf,
    /// One of the ratings that the program offers, or none for its full strength.
    rating: Option<i32>,
    /// The side of the player.
    side: Side,
    /// The day of the game as in PGN, like `2026.12.24`.
    date: String,
}

/// What the player does in a game against an engine.
#[derive(Clone, Copy, Deserialize, TS)]
#[serde(tag = "type")]
pub enum EngineGameAction {
    /// Let the engine move, or tell that the game is over.
    Reply {
        /// The position on the board. The engine leaves another one alone.
        revision: usize,
    },
    /// Remove the last move of the player and everything after it.
    TakeBack,
    /// Give the game up.
    Resign,
    /// Release the engine. The board keeps the game.
    End,
}

/// The game after an action.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum EngineGameAnswer {
    /// The game goes on.
    Playing {
        /// The game with its new move, or without the moves taken back.
        picture: Box<GamePicture>,
    },
    /// The game is over.
    Over {
        /// The game with its result. A variation leaves the result of the game alone.
        picture: Box<GamePicture>,
        /// How it ended, like `Checkmate. White wins.`
        reason: String,
    },
    /// Nothing changed, because the board shows another position or the game has ended.
    Unchanged,
}

/// The program that plays on one board. It starts with its first move.
pub(super) struct Opponent {
    player: Color,
    /// Moves on the board before the game began. The player cannot take them back.
    earlier_moves: usize,
    program: PathBuf,
    options: BTreeMap<String, String>,
    released: AtomicBool,
    analyser: Mutex<Option<GameAnalyser>>,
}

/// The strengths of a registered program.
pub(super) async fn strengths(engine: PathBuf, directory: PathBuf) -> tauri::Result<Response> {
    let candidate = spawn_blocking(move || {
        let (program, _) = program_to_start(&directory, Some(&engine))?;
        Candidate::ask(&program)
    })
    .await??;
    Ok(Response::EngineStrengths {
        ratings: candidate.ratings,
    })
}

impl NewEngineGame {
    /// Copies the moves on the board before process work on a blocking thread.
    pub(super) async fn answer(
        self,
        games: &SharedGames,
        directory: PathBuf,
    ) -> tauri::Result<Response> {
        let rating = self.rating.map(|rating| Tag {
            name: if self.side == Side::White {
                "BlackElo".to_owned()
            } else {
                "WhiteElo".to_owned()
            },
            value: rating.to_string(),
        });
        let first = games
            .games
            .lock()
            .await
            .open_games
            .get(&self.game)
            .map(|open| {
                let game = open.editor.branch_off(rating.into_iter().collect());
                (game, open.editor.place().0.len())
            });
        let Some((game, earlier_moves)) = first else {
            return Ok(Response::PlayEngine { opened: None });
        };
        let game = game.map_err(|_| io::Error::other(NOT_COPIED))?;
        let open = spawn_blocking(move || self.open(game, earlier_moves, &directory)).await??;
        let picture = open.picture();
        let game = games.games.lock().await.insert(open);
        Ok(Response::PlayEngine {
            opened: Some(OpenedGame {
                game,
                picture,
                problem: None,
            }),
        })
    }

    fn open(self, game: Game, earlier_moves: usize, directory: &Path) -> io::Result<OpenGame> {
        let (program, mut options) = program_to_start(directory, Some(&self.engine))?;
        let candidate = Candidate::ask(&program)?;
        if self
            .rating
            .is_some_and(|rating| !candidate.ratings.contains(&rating))
        {
            return Err(io::Error::other(
                "The engine does not offer this strength any more. Choose another one.",
            ));
        }
        set_rating(&mut options, self.rating);
        let engine = candidate
            .name
            .or_else(|| Some(program.file_stem()?.to_string_lossy().into_owned()))
            .unwrap_or_default();
        let (white, black) = match self.side {
            Side::White => (PLAYER, engine.as_str()),
            Side::Black => (engine.as_str(), PLAYER),
        };
        let mut tagged = GameEditor::new(game);
        for (tag, value) in [
            (EditableTag::Date, self.date.as_str()),
            (EditableTag::White, white),
            (EditableTag::Black, black),
        ] {
            tagged.set_tag(tag, value).map_err(|error| {
                io::Error::other(format!("The game cannot name “{value}”. {error:?}"))
            })?;
        }
        // Undo must not take the names away.
        let mut editor = GameEditor::new(tagged.into_game());
        editor
            .go_to(Place(vec![0; earlier_moves]))
            .map_err(|_| io::Error::other(NOT_COPIED))?;
        let mut open = OpenGame::new(editor, GameSource::New);
        open.analysis = Arc::new(BoardAnalysis {
            opponent: OpponentSlot(Mutex::new(Some(Arc::new(Opponent {
                player: self.side.into(),
                earlier_moves,
                program,
                options,
                released: AtomicBool::new(false),
                analyser: Mutex::new(None),
            })))),
            ..BoardAnalysis::default()
        });
        Ok(open)
    }
}

/// The opponent of one board, if a game is played there.
#[derive(Default)]
pub(super) struct OpponentSlot(Mutex<Option<Arc<Opponent>>>);

impl OpponentSlot {
    fn lock(&self) -> MutexGuard<'_, Option<Arc<Opponent>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ends the game and waits for the end of the engine process.
    pub(super) fn close(&self) {
        let opponent = self.lock().take();
        if let Some(opponent) = opponent {
            opponent.released.store(true, Ordering::Release);
            opponent.rest();
        }
    }
}

impl Opponent {
    fn analyser(&self) -> MutexGuard<'_, Option<GameAnalyser>> {
        self.analyser.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ends the process. The next move starts another one.
    fn rest(&self) {
        *self.analyser() = None;
    }

    /// Answers nothing if the game ended in the meantime.
    fn choose_move(&self, editor: &GameEditor) -> io::Result<Option<shakmaty::Move>> {
        let mut slot = self.analyser();
        if self.released.load(Ordering::Acquire) {
            return Ok(None);
        }
        let mut analyser = if let Some(running) = slot.take() {
            running
        } else {
            GameAnalyser::start(
                &self.program,
                self.options.clone(),
                Some(this_computer().share),
                THINKING_TIME,
            )?
        };
        let chosen = analyser.choose_move(editor, &self.released)?;
        // After a failure or a stop the program is of no more use.
        if chosen.is_some() {
            *slot = Some(analyser);
        }
        Ok(chosen)
    }
}

impl EngineGameAction {
    /// Holds the lock on the games only to read and to change the game, never while the engine
    /// thinks.
    pub(super) async fn answer(self, game: usize, games: &SharedGames) -> tauri::Result<Response> {
        let answer = self.act(game, games).await?;
        Ok(Response::EngineGame { answer })
    }

    async fn act(self, game: usize, games: &SharedGames) -> tauri::Result<EngineGameAnswer> {
        let mut open_games = games.games.lock().await;
        let Some(open) = open_games.open_games.get_mut(&game) else {
            return Ok(EngineGameAnswer::Unchanged);
        };
        let board = open.analysis.clone();
        let Some(opponent) = board.opponent.lock().clone() else {
            return Ok(EngineGameAnswer::Unchanged);
        };
        let revision = match self {
            Self::Reply { revision } => revision,
            Self::TakeBack => return Ok(EngineGameAnswer::take_back(open, &opponent)),
            Self::Resign => {
                opponent.released.store(true, Ordering::Release);
                let winner = !opponent.player;
                let answer = EngineGameAnswer::over(
                    open,
                    KnownOutcome::Decisive { winner },
                    format!("You resigned. {}", wins(winner)),
                );
                drop(open_games);
                spawn_blocking(move || board.opponent.close()).await?;
                return Ok(answer);
            }
            Self::End => {
                opponent.released.store(true, Ordering::Release);
                drop(open_games);
                spawn_blocking(move || board.opponent.close()).await?;
                return Ok(EngineGameAnswer::Unchanged);
            }
        };
        if open.position.revision != revision {
            return Ok(EngineGameAnswer::Unchanged);
        }
        if let Some(ending) = open.editor.ending() {
            let answer = EngineGameAnswer::over(open, ending.outcome(), told(ending));
            drop(open_games);
            spawn_blocking(move || opponent.rest()).await?;
            return Ok(answer);
        }
        if open.editor.position().turn() == opponent.player {
            return Ok(EngineGameAnswer::Unchanged);
        }
        let mut editor = GameEditor::new(open.editor.game().clone());
        let place = open.editor.place().clone();
        drop(open_games);
        let thinking = opponent.clone();
        let chosen = spawn_blocking(move || {
            editor
                .go_to(place)
                .map_err(|_| io::Error::other("The position is no longer in the game."))?;
            thinking.choose_move(&editor)
        })
        .await??;
        let mut open_games = games.games.lock().await;
        let Some((chosen, open)) = chosen.zip(open_games.open_games.get_mut(&game)) else {
            return Ok(EngineGameAnswer::Unchanged);
        };
        // Giving up leaves the revision alone.
        if open.position.revision != revision || opponent.released.load(Ordering::Acquire) {
            return Ok(EngineGameAnswer::Unchanged);
        }
        let from = chosen.from().unwrap_or_else(|| chosen.to());
        open.edit(|editor| editor.play(from, chosen.to(), chosen.promotion()))
            .map_err(|error| io::Error::other(format!("The move does not fit. {error:?}")))?;
        let Some(ending) = open.editor.ending() else {
            return Ok(EngineGameAnswer::playing(open));
        };
        let answer = EngineGameAnswer::over(open, ending.outcome(), told(ending));
        drop(open_games);
        spawn_blocking(move || opponent.rest()).await?;
        Ok(answer)
    }
}

impl EngineGameAnswer {
    fn playing(open: &OpenGame) -> Self {
        Self::Playing {
            picture: Box::new(open.picture()),
        }
    }

    fn over(open: &mut OpenGame, outcome: KnownOutcome, reason: String) -> Self {
        // The result belongs to the main line.
        if !open.editor.in_variation() {
            open.edit(|editor| editor.set_result(Outcome::Known(outcome)));
        }
        Self::Over {
            picture: Box::new(open.picture()),
            reason,
        }
    }

    fn take_back(open: &mut OpenGame, opponent: &Opponent) -> Self {
        let mut place = open.editor.place().0.clone();
        let answered = open.editor.position().turn() == opponent.player;
        let kept = place.len().checked_sub(if answered { 2 } else { 1 });
        let Some(kept) = kept.filter(|kept| *kept >= opponent.earlier_moves) else {
            return Self::Unchanged;
        };
        place.truncate(kept + 1);
        let taken_back = open.edit(|editor| {
            editor.in_one_step(|editor| {
                if place.pop_if(|choice| *choice == 0).is_some() {
                    editor.delete_rest_at(&Place(place)).map_err(drop)?;
                } else {
                    editor.delete_variation_at(&Place(place)).map_err(drop)?;
                }
                if editor.game().result() != Outcome::Unknown {
                    editor.set_result(Outcome::Unknown);
                }
                Ok(())
            })
        });
        match taken_back {
            Ok(()) => Self::playing(open),
            Err(()) => Self::Unchanged,
        }
    }
}

fn wins(winner: Color) -> &'static str {
    winner.fold_wb("White wins.", "Black wins.")
}

fn told(ending: Ending) -> String {
    match ending {
        Ending::Checkmate { winner } => return format!("Checkmate. {}", wins(winner)),
        Ending::Stalemate => "Stalemate. The game is drawn.",
        Ending::InsufficientMaterial => "Neither side can give mate. The game is drawn.",
        Ending::Repetition => "The position stood on the board three times. The game is drawn.",
        Ending::FiftyMoves => "Fifty moves without a capture or a pawn move. The game is drawn.",
    }
    .to_owned()
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt as _;
    use std::process::Command;
    use std::sync::LockResult;
    use std::thread;

    use serde_json::{Value, json};
    use tauri::async_runtime::block_on;

    use super::super::AnalysisRequest;
    use super::*;
    use crate::ipc::{EngineAction, Request, engines::ENGINE_START};

    /// Plays the move from the file `move` as soon as there is one, and keeps the commands.
    const ENGINE: &str = r#"#!/bin/sh
folder=${0%/*}
echo $$ > "$folder/pid"
while read -r command; do
    echo "$command" >> "$folder/commands"
    case "$command" in
      uci) echo 'id name Scripted 1'; cat "$folder/options"; echo uciok ;;
      isready) echo readyok ;;
      go*) if [ -e "$folder/broken" ]; then exit 1; fi
           while [ ! -e "$folder/move" ]; do sleep 0.01; done
           echo "bestmove $(cat "$folder/move")" ;;
      quit) exit ;;
    esac
done
"#;
    const STRENGTHS: &str = "option name UCI_LimitStrength type check default false\n\
                             option name UCI_Elo type spin default 1320 min 1320 max 1700\n";

    struct Board {
        directory: tempfile::TempDir,
        games: SharedGames,
        game: usize,
        /// Its path as the list of engines names it.
        engine: PathBuf,
        // A poisoned lock still holds its guard.
        _starting: LockResult<MutexGuard<'static, ()>>,
    }

    impl Board {
        /// A board with this game and a registered engine with these options.
        fn new(pgn: &str, options: &str) -> io::Result<Self> {
            let mut board = Self {
                directory: tempfile::tempdir()?,
                games: SharedGames::default(),
                game: 0,
                engine: PathBuf::new(),
                _starting: ENGINE_START.lock(),
            };
            let engine = board.file("engine");
            fs::write(board.file("options"), options)?;
            fs::write(&engine, ENGINE)?;
            fs::set_permissions(&engine, fs::Permissions::from_mode(0o700))?;
            let entries = EngineAction::Register { path: engine }.apply(board.directory.path())?;
            board.engine.clone_from(&entries[0].path);
            let opened = board.ask(json!({"type":"OpenPgnText","text":pgn}))?;
            board.game = serde_json::from_value(opened["opened"]["game"].clone())?;
            Ok(board)
        }

        /// The board of a game from the start against the engine at 1400.
        fn against_engine(side: &str) -> io::Result<Self> {
            let mut board = Self::new("*", STRENGTHS)?;
            let opened = board.begin(side, &json!(1400))?;
            board.game = serde_json::from_value(opened["game"].clone())?;
            Ok(board)
        }

        fn file(&self, name: &str) -> PathBuf {
            self.directory.path().join(name)
        }

        fn ask(&self, request: Value) -> io::Result<Value> {
            let request: Request = serde_json::from_value(request)?;
            let answer = block_on(self.games.answer(request)).map_err(io::Error::other)?;
            Ok(serde_json::to_value(answer)?)
        }

        fn analysis(&self, request: Value) -> io::Result<Value> {
            let request: AnalysisRequest = serde_json::from_value(request)?;
            let directory = self.directory.path().to_owned();
            let answer =
                block_on(request.answer(&self.games, directory)).map_err(io::Error::other)?;
            Ok(json!(answer))
        }

        fn begin(&self, side: &str, rating: &Value) -> io::Result<Value> {
            let answer = self.analysis(json!({
                "type":"PlayEngine","game":self.game,"engine":self.engine,
                "rating":rating,"side":side,"date":"2026.12.24"
            }))?;
            Ok(answer["opened"].clone())
        }

        fn play(&self, from: &str, to: &str) -> io::Result<()> {
            let answer = self.ask(json!({
                "type":"PlayMove","game":self.game,"from":from,"to":to,"promotion":null
            }))?;
            assert_ne!(answer["picture"], Value::Null);
            Ok(())
        }

        fn act(&self, action: &Value) -> io::Result<Value> {
            let answer = self.analysis(json!({
                "type":"EngineGame","game":self.game,"action":action
            }))?;
            Ok(answer["answer"].clone())
        }

        /// Asks the engine to answer the position on the board with this move.
        fn reply(&self, chosen: &str) -> io::Result<Value> {
            fs::write(self.file("move"), chosen)?;
            self.act(&json!({"type":"Reply","revision":self.revision()}))
        }

        fn revision(&self) -> usize {
            let games = block_on(self.games.games.lock());
            games.open_games[&self.game].position.revision
        }

        fn pgn(&self) -> io::Result<String> {
            let games = block_on(self.games.games.lock());
            let mut text = Vec::new();
            zobrist_core::pgn::write_game(games.open_games[&self.game].editor.game(), &mut text)?;
            String::from_utf8(text).map_err(io::Error::other)
        }

        fn engine_runs(&self) -> io::Result<bool> {
            let pid = fs::read_to_string(self.file("pid"))?;
            let found = Command::new("kill").args(["-0", pid.trim()]).output()?;
            Ok(found.status.success())
        }
    }

    const TAGS: &str = "[Date \"2026.12.24\"]\n[White \"Player\"]\n[Black \"Scripted 1\"]\n";

    #[test]
    fn a_game_begins_on_a_new_board_with_the_moves_so_far_and_the_names() -> io::Result<()> {
        let mut board = Board::new(
            "[White \"Alpha\"]\n\n1. e4 {Best.} (1. d4) 1... e5 *",
            STRENGTHS,
        )?;
        board.ask(json!({"type":"GoTo","game":board.game,"place":[0]}))?;
        let opened = board.begin("white", &json!(1400))?;
        assert_ne!(opened["game"], json!(board.game));
        assert!(board.pgn()?.contains("Alpha"));
        board.game = serde_json::from_value(opened["game"].clone())?;
        assert_eq!(
            board.pgn()?,
            format!("{TAGS}[BlackElo \"1400\"]\n\n1. e4 *\n")
        );
        let answer = board.reply("c7c5")?;
        assert_eq!(answer["type"], "Playing");
        assert!(board.pgn()?.ends_with("\n1. e4 c5 *\n"));
        let commands = fs::read_to_string(board.file("commands"))?;
        for command in [
            "setoption name UCI_LimitStrength value true",
            "setoption name UCI_Elo value 1400",
            "position startpos moves e2e4",
        ] {
            assert!(commands.lines().any(|line| line == command), "{command}");
        }
        Ok(())
    }

    #[test]
    fn an_engine_offers_its_ratings_and_plays_at_no_other_one() -> io::Result<()> {
        let board = Board::new("*", STRENGTHS)?;
        let ask = json!({"type":"EngineStrengths","engine":board.engine});
        assert_eq!(
            board.analysis(ask.clone())?["ratings"],
            json!([1320, 1400, 1600])
        );
        assert_eq!(
            board.begin("white", &json!(1500)).unwrap_err().to_string(),
            "The engine does not offer this strength any more. Choose another one."
        );
        fs::write(board.file("options"), "")?;
        assert_eq!(board.analysis(ask)?["ratings"], json!([]));
        assert_ne!(board.begin("white", &Value::Null)?, Value::Null);
        Ok(())
    }

    #[test]
    fn the_engine_moves_only_on_its_turn_and_only_in_the_position_on_the_board() -> io::Result<()> {
        let board = Board::against_engine("white")?;
        let unchanged = json!({"type":"Unchanged"});
        assert_eq!(board.reply("e2e4")?, unchanged);
        let before = board.revision();
        board.play("e2", "e4")?;
        assert_eq!(
            board.act(&json!({"type":"Reply","revision":before}))?,
            unchanged
        );
        assert_eq!(board.reply("e7e5")?["type"], "Playing");
        assert!(board.pgn()?.ends_with("\n1. e4 e5 *\n"));
        Ok(())
    }

    #[test]
    fn takes_back_the_last_move_of_the_player_with_the_reply() -> io::Result<()> {
        let board = Board::against_engine("white")?;
        let take_back = json!({"type":"TakeBack"});
        assert_eq!(board.act(&take_back)?, json!({"type":"Unchanged"}));
        board.play("e2", "e4")?;
        board.reply("e7e5")?;
        board.play("g1", "f3")?;
        // The engine has not answered yet.
        assert_eq!(board.act(&take_back)?["type"], "Playing");
        assert!(board.pgn()?.ends_with("\n1. e4 e5 *\n"));
        assert_eq!(board.act(&take_back)?["type"], "Playing");
        assert!(board.pgn()?.ends_with("\n*\n"));
        Ok(())
    }

    #[test]
    fn a_variation_is_taken_back_without_the_main_line() -> io::Result<()> {
        let board = Board::against_engine("white")?;
        board.play("e2", "e4")?;
        board.reply("e7e5")?;
        board.ask(json!({"type":"GoTo","game":board.game,"place":[]}))?;
        board.play("d2", "d4")?;
        board.reply("d7d5")?;
        assert!(board.pgn()?.ends_with("\n1. e4 (1. d4 d5) 1... e5 *\n"));
        board.act(&json!({"type":"TakeBack"}))?;
        assert!(board.pgn()?.ends_with("\n1. e4 e5 *\n"));
        Ok(())
    }

    #[test]
    fn a_checkmate_ends_the_game_until_it_is_taken_back() -> io::Result<()> {
        let board = Board::against_engine("white")?;
        board.play("f2", "f3")?;
        board.reply("e7e5")?;
        board.play("g2", "g4")?;
        let mated = board.reply("d8h4")?;
        assert_eq!(mated["type"], "Over");
        assert_eq!(mated["reason"], "Checkmate. Black wins.");
        assert!(board.pgn()?.ends_with("\n1. f3 e5 2. g4 Qh4# 0-1\n"));
        assert!(!board.engine_runs()?);
        assert_eq!(board.act(&json!({"type":"TakeBack"}))?["type"], "Playing");
        assert!(board.pgn()?.ends_with("\n1. f3 e5 *\n"));
        Ok(())
    }

    #[test]
    fn the_player_can_give_the_mate_or_give_up() -> io::Result<()> {
        let board = Board::against_engine("black")?;
        board.reply("f2f3")?;
        board.play("e7", "e5")?;
        board.reply("g2g4")?;
        let resigned = board.act(&json!({"type":"Resign"}))?;
        assert_eq!(resigned["reason"], "You resigned. White wins.");
        assert!(board.pgn()?.ends_with("\n1. f3 e5 2. g4 1-0\n"));
        assert!(!board.engine_runs()?);
        assert_eq!(board.reply("a2a3")?, json!({"type":"Unchanged"}));
        drop(board);

        let board = Board::against_engine("black")?;
        board.reply("f2f3")?;
        board.play("e7", "e5")?;
        board.reply("g2g4")?;
        board.play("d8", "h4")?;
        let mate = board.reply("a2a3")?;
        assert_eq!(mate["reason"], "Checkmate. Black wins.");
        assert!(board.pgn()?.ends_with("\n1. f3 e5 2. g4 Qh4# 0-1\n"));
        Ok(())
    }

    #[test]
    fn a_move_that_the_engine_found_too_late_stays_out_of_the_game() -> io::Result<()> {
        for (action, expected) in [("Resign", "\n1-0\n"), ("End", "\n*\n")] {
            let board = Board::against_engine("black")?;
            thread::scope(|scope| {
                let reply = scope.spawn(|| board.act(&json!({"type":"Reply","revision":0})));
                while !fs::read_to_string(board.file("commands"))?.contains("go movetime") {
                    thread::sleep(Duration::from_millis(10));
                }
                // The action waits for the games before the engine has its move, so it comes first.
                let games = block_on(board.games.games.lock());
                let action = scope.spawn(|| board.act(&json!({"type":action})));
                thread::sleep(Duration::from_millis(200));
                fs::write(board.file("move"), "e2e4")?;
                thread::sleep(Duration::from_millis(200));
                drop(games);
                action.join().unwrap()?;
                assert_eq!(reply.join().unwrap()?, json!({"type":"Unchanged"}));
                io::Result::Ok(())
            })?;
            assert!(board.pgn()?.ends_with(expected), "{}", board.pgn()?);
        }
        Ok(())
    }

    #[test]
    fn a_game_can_be_over_before_the_first_move_of_the_player() -> io::Result<()> {
        let mut board = Board::new(
            "[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/4P3/4K3 w - - 100 80\"]\n\n*",
            STRENGTHS,
        )?;
        let opened = board.begin("white", &json!(1400))?;
        board.game = serde_json::from_value(opened["game"].clone())?;
        assert_eq!(
            board.reply("e2e4")?["reason"],
            "Fifty moves without a capture or a pawn move. The game is drawn."
        );
        Ok(())
    }

    #[test]
    fn a_failed_engine_can_try_again() -> io::Result<()> {
        let board = Board::against_engine("black")?;
        fs::write(board.file("broken"), "")?;
        assert!(board.reply("e2e4").is_err());
        fs::remove_file(board.file("broken"))?;
        assert_eq!(board.reply("e2e4")?["type"], "Playing");
        Ok(())
    }

    #[test]
    fn the_engine_ends_with_the_game_and_with_the_board() -> io::Result<()> {
        let board = Board::against_engine("black")?;
        board.reply("e2e4")?;
        assert!(board.engine_runs()?);
        board.act(&json!({"type":"End"}))?;
        assert!(!board.engine_runs()?);
        assert!(board.pgn()?.ends_with("\n1. e4 *\n"));
        drop(board);

        let board = Board::against_engine("black")?;
        board.reply("e2e4")?;
        assert!(board.engine_runs()?);
        board.ask(json!({"type":"CloseGame","game":board.game}))?;
        assert!(!board.engine_runs()?);
        Ok(())
    }
}
