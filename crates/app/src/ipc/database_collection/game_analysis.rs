//! The engine's way through the games selected in one collection.

use std::collections::BTreeMap;
use std::io;
use std::num::{NonZeroU32, NonZeroU64};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use zobrist_board::Evaluated;
use zobrist_core::editor::GameEditor;
use zobrist_core::game::Game;
use zobrist_engine::GameAnalyser;
use zobrist_store::{DatabaseWriter, Novelty, PendingWrite, PgnGameRow};

use super::{RunningWrite, database_error, open_database, selection};
use crate::ipc::{
    Response,
    engines::{program_to_start, this_computer},
};

/// The games the player selected, and what to find out about them.
#[derive(Deserialize, TS)]
pub struct GamesToAnalyse {
    /// Collection or PGN file containing the games. It stays unchanged.
    path: PathBuf,
    /// Present for a PGN file: the version its list was read from.
    #[ts(optional)]
    pgn_version: Option<String>,
    /// Distinct original game numbers, in the order the player sees them.
    #[ts(type = "Array<number>")]
    numbers: Vec<NonZeroU64>,
    /// The new collection for the analysed games.
    destination: PathBuf,
    /// The part of the default engine. Without it no engine is needed.
    engine: Option<EngineTask>,
    /// The collection whose earlier games tell which move was new, if the player asks for it.
    reference: Option<PathBuf>,
}

/// What the default engine does with each game.
#[derive(Clone, Copy, Deserialize, TS)]
struct EngineTask {
    /// Thinking time for each position in milliseconds.
    #[ts(type = "number")]
    thinking_time: NonZeroU32,
    /// Whether mistakes get a symbol and the better line.
    mark_mistakes: bool,
}

/// The latest analysis of this session, while it runs and after its end.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
pub struct GameAnalysis {
    source: PathBuf,
    destination: PathBuf,
    /// Number of games the player chose.
    games: usize,
    /// Whether the games are being compared with the reference, which comes first.
    comparing: bool,
    /// Positions of all games, and those that the engine has seen.
    positions: usize,
    done: usize,
    /// Thinking time for the remaining positions.
    #[ts(type = "number")]
    seconds_left: u64,
    finished: Vec<AnalysedRow>,
    /// Absent while the engine works.
    end: Option<AnalysisEnd>,
}

impl GameAnalysis {
    /// Counts the positions that the engine has seen and the time for those it has not.
    fn reach(&mut self, done: usize, thinking_time: Duration) {
        self.done = done;
        let left = u32::try_from(self.positions.saturating_sub(done)).unwrap_or(u32::MAX);
        self.seconds_left = thinking_time.saturating_mul(left).as_secs();
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
struct AnalysedRow {
    #[ts(type = "number")]
    number: NonZeroU64,
    white: String,
    black: String,
    /// Absent if no engine evaluated the game.
    evaluated: Option<Evaluated>,
    /// Absent if there was no reference.
    opening: Option<Opening>,
}

/// Where a game left the earlier games of the reference.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
enum Opening {
    /// The game has a new move.
    New {
        /// The move with its number.
        notation: String,
        /// Tells which earlier games had the position before it.
        evidence: String,
    },
    /// An earlier game had even the final position.
    Known,
    /// No earlier game had any position of this game.
    NoEarlierGame,
    /// The game has no year, so no other game is known to be earlier.
    Undated,
}

/// A game with its answer from the reference, if there is one.
type ComparedGame = (Option<Opening>, Game);

impl Opening {
    /// Marks a new move in its game too.
    fn record(novelty: Novelty, game: Game) -> io::Result<(Self, Game)> {
        let opening = match novelty {
            Novelty::Move {
                ply,
                notation,
                earlier,
                latest,
            } => {
                let known_date = latest.date.split(".?").next().unwrap_or_default();
                let latest = format!("{} – {}, {known_date}", latest.white, latest.black);
                let evidence = if earlier == 1 {
                    format!("New. One earlier game had the position before this move: {latest}.")
                } else {
                    format!(
                        "New. {earlier} earlier games had the position before this move, the latest {latest}."
                    )
                };
                // A comment cannot hold this brace, but a name can.
                let evidence = evidence.replace('}', ")");
                let mut editor = GameEditor::new(game);
                editor
                    .mark_novelty(ply, &evidence)
                    .map_err(|_| io::Error::other("The new move could not be marked."))?;
                let new = Self::New { notation, evidence };
                return Ok((new, editor.into_game()));
            }
            Novelty::Known => Self::Known,
            Novelty::NoEarlierGame => Self::NoEarlierGame,
            Novelty::Undated => Self::Undated,
        };
        Ok((opening, game))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
enum AnalysisEnd {
    /// The finished games are in the new collection.
    Saved {
        /// Why the engine did not reach the other games.
        failure: Option<String>,
    },
    /// The finished games could not be written. They wait for another destination.
    Unsaved {
        message: String,
        /// Why the engine did not reach the other games.
        failure: Option<String>,
    },
    /// The player stopped before a game was finished. There is no new collection.
    Stopped,
    /// There is no new collection.
    Failed { message: String },
}

/// Shared by the worker, the window that shows it and the close of the app.
#[derive(Default)]
pub(in crate::ipc) struct GameAnalysisTask {
    stop: AtomicBool,
    state: Mutex<GameAnalysis>,
    /// The finished games after a failed save.
    unsaved: Mutex<Vec<Game>>,
    worker: Mutex<()>,
}

impl GameAnalysisTask {
    pub(in crate::ipc) fn new(games: &GamesToAnalyse) -> Self {
        Self {
            state: Mutex::new(GameAnalysis {
                source: games.path.clone(),
                destination: games.destination.clone(),
                games: games.numbers.len(),
                ..GameAnalysis::default()
            }),
            ..Self::default()
        }
    }

    fn state(&self) -> MutexGuard<'_, GameAnalysis> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(in crate::ipc) fn picture(&self) -> GameAnalysis {
        self.state().clone()
    }

    /// Whether only this task holds the finished games.
    pub(in crate::ipc) fn holds_unsaved_games(&self) -> bool {
        matches!(self.state().end, Some(AnalysisEnd::Unsaved { .. }))
    }

    pub(in crate::ipc) fn stop(&self) {
        self.stop.store(true, Ordering::Release);
    }

    fn finish(
        &self,
        number: NonZeroU64,
        game: &Game,
        evaluated: Option<Evaluated>,
        opening: Option<Opening>,
    ) {
        let row = PgnGameRow::new(number.get(), game);
        self.state().finished.push(AnalysedRow {
            number,
            white: row.white,
            black: row.black,
            evaluated,
            opening,
        });
    }

    /// Writes the games to a new collection, or keeps them if that fails.
    fn save(
        &self,
        directory: &Path,
        games: Vec<Game>,
        destination: &Path,
        failure: Option<String>,
        write: &PendingWrite,
    ) -> AnalysisEnd {
        match selection::save_new(directory, &games, destination, None, write) {
            Ok(()) => AnalysisEnd::Saved { failure },
            Err(error) => {
                *self.unsaved.lock().unwrap_or_else(PoisonError::into_inner) = games;
                AnalysisEnd::Unsaved {
                    message: error.to_string(),
                    failure,
                }
            }
        }
    }

    /// Waits until the worker has ended its engine process.
    pub(in crate::ipc) fn wait(&self) {
        drop(self.worker.lock().unwrap_or_else(PoisonError::into_inner));
    }
}

/// The engine may work for hours. A destination that cannot be used must show before that.
pub(in crate::ipc) fn check_analysis_destination(destination: &Path) -> io::Result<()> {
    selection::check_new_collection(destination)?;
    // Starts the same write as the save. Dropping it removes what it has staged.
    DatabaseWriter::create(destination)
        .map(drop)
        .map_err(|error| selection::refusal(&error, destination))
}

/// Saves the finished games after their own destination failed.
pub(super) fn save_elsewhere(
    directory: &Path,
    destination: PathBuf,
    write: Option<&RunningWrite>,
) -> io::Result<Response> {
    let nothing_left = || io::Error::other("There are no analysed games left to save.");
    let write = write.ok_or_else(nothing_left)?;
    let task = write.game_analysis().ok_or_else(nothing_left)?;
    let Some(AnalysisEnd::Unsaved { failure, .. }) = task.picture().end else {
        return Err(nothing_left());
    };
    let games = std::mem::take(&mut *task.unsaved.lock().unwrap_or_else(PoisonError::into_inner));
    let end = task.save(directory, games, &destination, failure, write.permission());
    let mut state = task.state();
    state.destination = destination;
    state.end = Some(end);
    Ok(Response::SaveAnalysedGames {
        analysis: state.clone(),
    })
}

impl GamesToAnalyse {
    pub(in crate::ipc) fn destination(&self) -> &Path {
        &self.destination
    }

    pub(super) fn answer(
        &self,
        directory: &Path,
        write: Option<&RunningWrite>,
    ) -> io::Result<Response> {
        let not_started = || io::Error::other("The analysis was not started.");
        let write = write.ok_or_else(not_started)?;
        let task = write.game_analysis().ok_or_else(not_started)?;
        let worker = task.worker.lock().unwrap_or_else(PoisonError::into_inner);
        let end = self
            .run(directory, write, task)
            .unwrap_or_else(|error| AnalysisEnd::Failed {
                message: error.to_string(),
            });
        drop(worker);
        let mut state = task.state();
        state.end = Some(end);
        Ok(Response::AnalyseDatabaseGames {
            analysis: state.clone(),
        })
    }

    fn run(
        &self,
        directory: &Path,
        write: &RunningWrite,
        task: &GameAnalysisTask,
    ) -> io::Result<AnalysisEnd> {
        // The app may have closed while this worker waited for its turn.
        if task.stop.load(Ordering::Acquire) {
            return Ok(AnalysisEnd::Stopped);
        }
        let games = selection::chosen(&self.path, self.pgn_version.as_deref(), &self.numbers)?;
        let engine = match self.engine {
            Some(work) => Some((program_to_start(directory, None)?, work)),
            None if self.reference.is_some() => None,
            None => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Choose what to find out about the games.",
                ));
            }
        };
        let Some(games) = self.compare(games, task)? else {
            return Ok(AnalysisEnd::Stopped);
        };
        let mut finished = Vec::new();
        let failure = if let Some(((program, options), work)) = engine {
            self.evaluate(&program, options, work, games, task, &mut finished)
                .err()
        } else {
            for (number, (opening, game)) in self.numbers.iter().zip(games) {
                task.finish(*number, &game, None, opening);
                finished.push(game);
            }
            None
        };
        if finished.is_empty() {
            return failure.map_or(Ok(AnalysisEnd::Stopped), Err);
        }
        // When the app closes, nobody is left to choose another destination.
        write.permission().check()?;
        let failure = failure.map(|error| error.to_string());
        let destination = &self.destination;
        Ok(task.save(
            directory,
            finished,
            destination,
            failure,
            write.permission(),
        ))
    }

    /// Finds and marks the new moves if there is a reference. Answers nothing after a stop.
    fn compare(
        &self,
        games: Vec<Game>,
        task: &GameAnalysisTask,
    ) -> io::Result<Option<Vec<ComparedGame>>> {
        let Some(reference) = &self.reference else {
            return Ok(Some(games.into_iter().map(|game| (None, game)).collect()));
        };
        task.state().comparing = true;
        let novelties = open_database(reference)?
            .novelties(&games, &task.stop)
            .map_err(database_error)?;
        task.state().comparing = false;
        let Some(novelties) = novelties else {
            return Ok(None);
        };
        novelties
            .into_iter()
            .zip(games)
            .map(|(novelty, game)| {
                let (opening, game) = Opening::record(novelty, game)?;
                Ok((Some(opening), game))
            })
            .collect::<io::Result<_>>()
            .map(Some)
    }

    /// Leaves the games finished before a stop or an error in `finished`.
    fn evaluate(
        &self,
        program: &Path,
        options: BTreeMap<String, String>,
        work: EngineTask,
        games: Vec<ComparedGame>,
        task: &GameAnalysisTask,
        finished: &mut Vec<Game>,
    ) -> io::Result<()> {
        let thinking_time = Duration::from_millis(work.thinking_time.get().into());
        // The engine sees the position before each move and the one after the last.
        let positions = |(_, game): &ComparedGame| match game.counts().main_line_moves {
            0 => 0,
            moves => moves + 1,
        };
        {
            let mut state = task.state();
            state.positions = games.iter().map(positions).sum();
            state.reach(0, thinking_time);
        }
        let mut engine =
            GameAnalyser::start(program, options, Some(this_computer().share), thinking_time)?;
        for (number, (opening, game)) in self.numbers.iter().zip(games) {
            let analysed = engine.analyse(game, &task.stop, || {
                let mut state = task.state();
                let done = state.done + 1;
                state.reach(done, thinking_time);
            })?;
            let Some(analysed) = analysed else { break };
            let evaluated = Evaluated::of(&analysed, work.mark_mistakes);
            let mut editor = GameEditor::new(analysed.game.clone());
            if work.mark_mistakes {
                analysed
                    .mark_mistakes(&mut editor)
                    .map_err(|_| io::Error::other("A mistake could not be marked."))?;
            }
            let game = editor.into_game();
            task.finish(*number, &game, Some(evaluated), opening);
            finished.push(game);
        }
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt as _;
    use std::sync::{Arc, LockResult, MutexGuard};
    use std::thread;
    use std::time::Instant;

    use serde_json::{Value, json};
    use zobrist_store::Database;

    use super::*;
    use crate::ipc::{
        DatabaseRequest, DesktopRequest, EngineAction, SharedGames, engines::ENGINE_START,
    };

    /// Each position is level, except that White stands two pawns better after 1. e4. The
    /// engine waits before a game that starts with 1. d4 and fails in one with 1. c4.
    const ENGINE: &str = r#"#!/bin/sh
while read -r command; do
    case "$command" in
      uci) echo uciok ;;
      isready) echo readyok ;;
      'position startpos moves e2e4') score=-200 ;;
      'position startpos moves d2d4') score=0; while [ -e "${0%/*}/hold" ]; do sleep 0.02; done ;;
      'position startpos moves c2c4') exit ;;
      position*) score=0 ;;
      go*) echo "info depth 5 score cp $score pv e2e4"; echo 'bestmove e2e4' ;;
      quit) exit ;;
    esac
done
"#;

    struct Club {
        directory: tempfile::TempDir,
        games: Arc<SharedGames>,
        // A poisoned lock still holds its guard.
        _starting: LockResult<MutexGuard<'static, ()>>,
    }

    impl Club {
        /// Game 1 starts with 1. e4, game 2 with 1. d4 and game 3 with 1. c4.
        fn new() -> io::Result<Self> {
            let club = Self {
                directory: tempfile::tempdir()?,
                games: Arc::default(),
                _starting: ENGINE_START.lock(),
            };
            let pgn = club.file("Club.pgn");
            fs::write(
                &pgn,
                "[White \"Ada\"]\n[Black \"Ben\"]\n\n1. e4 e5 *\n\n\
                 [White \"Cora\"]\n[Black \"Dan\"]\n\n1. d4 *\n\n\
                 [White \"Eve\"]\n[Black \"Finn\"]\n\n1. c4 *\n",
            )?;
            let import: DatabaseRequest = serde_json::from_value(json!({
                "type":"ImportDatabase","source":pgn,"destination":club.file("Club.zobrist")
            }))?;
            import.apply(club.directory.path(), None)?;
            Ok(club)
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

        fn analyse(&self, numbers: &[u64], destination: &str) -> io::Result<Value> {
            self.analyse_after(numbers, destination, || ())
        }

        /// Does `work` between the request and the start of its worker.
        fn analyse_after(
            &self,
            numbers: &[u64],
            destination: &str,
            work: impl FnOnce(),
        ) -> io::Result<Value> {
            let request = json!({
                "type":"AnalyseDatabaseGames","path":self.file("Club.zobrist"),"numbers":numbers,
                "destination":self.file(destination),"reference":null,
                "engine":{"thinking_time":20,"mark_mistakes":false}
            });
            self.run_after(&request, work)
        }

        fn run_after(&self, request: &Value, work: impl FnOnce()) -> io::Result<Value> {
            let write =
                self.games
                    .start_write(&DesktopRequest::Databases(serde_json::from_value(
                        request.clone(),
                    )?))?;
            work();
            let request: DatabaseRequest = serde_json::from_value(request.clone())?;
            let answer = json!(request.apply(self.directory.path(), write.as_ref())?);
            Ok(answer["analysis"].clone())
        }

        fn picture(&self) -> Value {
            json!(self.games.game_analysis().map(|task| task.picture()))
        }

        /// Holds the engine in game 2 and returns once game 1 is finished.
        fn during_second_game<T>(
            &self,
            numbers: &[u64],
            work: impl FnOnce() -> T,
        ) -> io::Result<(Value, T)> {
            fs::write(self.file("hold"), "")?;
            thread::scope(|scope| {
                let analysis = scope.spawn(|| self.analyse(numbers, "Analysed.zobrist"));
                let deadline = Instant::now() + Duration::from_secs(5);
                // The start position of the second game counts too.
                let before = if numbers[0] == 1 { 4 } else { 1 };
                while self.picture()["done"] != before {
                    if Instant::now() > deadline {
                        return Err(io::Error::other("the engine did not reach the game"));
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                let result = work();
                let answer = analysis.join().map_err(|_| io::Error::other("panic"))??;
                Ok((answer, result))
            })
        }
    }

    #[test]
    fn the_time_left_counts_from_the_start() {
        let mut analysis = GameAnalysis {
            positions: 85,
            ..GameAnalysis::default()
        };
        let five_seconds = Duration::from_secs(5);
        analysis.reach(0, five_seconds);
        assert_eq!((analysis.done, analysis.seconds_left), (0, 425));
        analysis.reach(84, five_seconds);
        assert_eq!((analysis.done, analysis.seconds_left), (84, 5));
    }

    #[test]
    fn saves_the_evaluated_games_and_lists_their_new_collection() -> io::Result<()> {
        let club = Club::new()?.with_engine()?;
        assert_eq!(club.picture(), Value::Null);
        let source = fs::read(club.file("Club.zobrist"))?;
        let analysis = club.analyse(&[2, 1], "Analysed.zobrist")?;
        assert_eq!(
            analysis,
            json!({
                "source":club.file("Club.zobrist"),"destination":club.file("Analysed.zobrist"),
                "games":2,"comparing":false,"positions":5,"done":5,"seconds_left":0,
                "finished":[
                    {"number":2,"white":"Cora","black":"Dan","opening":null,
                        "evaluated":{"white_loss":0,"black_loss":null,"mistakes":null}},
                    {"number":1,"white":"Ada","black":"Ben","opening":null,
                        "evaluated":{"white_loss":0,"black_loss":0,"mistakes":null}},
                ],
                "end":{"type":"Saved","failure":null}
            })
        );
        assert_eq!(club.picture(), analysis);
        let database = Database::open(&club.file("Analysed.zobrist")).map_err(io::Error::other)?;
        assert_eq!(database.game_count(), 2);
        let list: DatabaseRequest = serde_json::from_value(json!({"type":"ListDatabases"}))?;
        assert_eq!(
            json!(list.apply(club.directory.path(), None)?)["entries"][0]["name"],
            "Analysed.zobrist"
        );
        assert_eq!(fs::read(club.file("Club.zobrist"))?, source);
        Ok(())
    }

    #[test]
    fn analyses_games_of_a_pgn_file_until_the_file_changes() -> io::Result<()> {
        let club = Club::new()?.with_engine()?;
        let pgn = club.file("Club.pgn");
        let (_, _, version) = zobrist_store::list_pgn_games(&pgn)?;
        let analyse = |destination: &str| {
            let request = json!({
                "type":"AnalyseDatabaseGames","path":pgn,"pgn_version":version,"numbers":[2, 1],
                "destination":club.file(destination),"reference":null,
                "engine":{"thinking_time":20,"mark_mistakes":false}
            });
            club.run_after(&request, || ())
        };
        let source = fs::read(&pgn)?;
        let analysis = analyse("Analysed.zobrist")?;
        assert_eq!(analysis["end"], json!({"type":"Saved","failure":null}));
        assert_eq!(analysis["finished"][0]["white"], "Cora");
        assert_eq!(analysis["finished"][1]["white"], "Ada");
        assert_eq!(fs::read(&pgn)?, source);

        fs::write(&pgn, "1. b4 *\n")?;
        assert_eq!(
            analyse("Late.zobrist")?["end"],
            json!({
                "type":"Failed",
                "message":"This file changed since the list was read. Reopen the file and choose the game again."
            })
        );
        assert!(!club.file("Late.zobrist").exists());
        Ok(())
    }

    #[test]
    fn marks_mistakes_and_counts_them_for_each_side() -> io::Result<()> {
        let club = Club::new()?;
        let club = club.with_engine()?;
        // Black throws away three pawns, and White gives them back.
        let engine = ENGINE.replace(
            "position*) score=0 ;;",
            "'position startpos moves e2e4 e7e5') score=300; line='g1f3 b8c6' ;;
      position*) score=0; line='c7c5 g1f3' ;;",
        );
        let engine = engine
            .replace(
                "moves e2e4') score=-200 ;;",
                "moves e2e4') score=0; line='c7c5 g1f3' ;;",
            )
            .replace("pv e2e4\"", "pv $line\"");
        fs::write(club.file("engine"), engine)?;
        let games = club.file("Games.pgn");
        fs::write(
            &games,
            "[White \"Ada\"]\n[Black \"Ben\"]\n\n1. e4 e5 2. a3 *\n",
        )?;
        let import: DatabaseRequest = serde_json::from_value(json!({
            "type":"ImportDatabase","source":games,"destination":club.file("Games.zobrist")
        }))?;
        import.apply(club.directory.path(), None)?;
        let request = json!({
            "type":"AnalyseDatabaseGames","path":club.file("Games.zobrist"),"numbers":[1],
            "destination":club.file("Marked.zobrist"),"reference":null,
            "engine":{"thinking_time":20,"mark_mistakes":true}
        });
        let analysis = club.run_after(&request, || ())?;
        assert_eq!(
            analysis["finished"][0]["evaluated"],
            json!({"white_loss":150,"black_loss":300,"mistakes":{
                "white":{"blunders":1,"mistakes":0,"dubious":0},
                "black":{"blunders":1,"mistakes":0,"dubious":0}
            }})
        );
        let mut database =
            Database::open(&club.file("Marked.zobrist")).map_err(io::Error::other)?;
        let game = database.game(NonZeroU64::MIN).unwrap().unwrap();
        let mut text = Vec::new();
        zobrist_core::pgn::write_game(&game, &mut text)?;
        let text = String::from_utf8(text).unwrap().replace('\n', " ");
        assert!(
            text.contains(
                "1... e5 $4 {[%eval 3.00]} (1... c5 {[%eval 0.00]} 2. Nf3) \
                 2. a3 $4 {[%eval 0.00]} (2. Nf3 {[%eval 3.00]} 2... Nc6) *"
            ),
            "{text}"
        );
        Ok(())
    }

    #[test]
    fn marks_new_moves_without_an_engine() -> io::Result<()> {
        let club = Club::new()?;
        let old = club.file("Old.pgn");
        let game = |white: &str, date: &str, moves: &str| {
            format!("[White \"{white}\"]\n[Black \"Hal\"]\n[Date \"{date}\"]\n\n{moves} *\n\n")
        };
        fs::write(
            &old,
            [
                game("Gus", "1980.??.??", "1. e4 e5"),
                game("Ida", "1970.01.01", "1. e4 c5"),
                game("Joe", "1990.01.01", "1. e4 c5 2. Nf3"),
                game("Kim}", "1960.01.01", "1. e4"),
                game("Leo", "????.??.??", "1. e4"),
            ]
            .concat(),
        )?;
        let import: DatabaseRequest = serde_json::from_value(json!({
            "type":"ImportDatabase","source":old,"destination":club.file("Old.zobrist")
        }))?;
        import.apply(club.directory.path(), None)?;
        let request = json!({
            "type":"AnalyseDatabaseGames","path":club.file("Old.zobrist"),"numbers":[3, 1, 2, 4, 5],
            "destination":club.file("New.zobrist"),"engine":null,
            "reference":club.file("Old.zobrist")
        });
        let analysis = club.run_after(&request, || ())?;
        let openings: Vec<_> = analysis["finished"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["opening"].clone())
            .collect();
        let latest = "New. 2 earlier games had the position before this move, the latest Ida – Hal, 1970.01.01.";
        assert_eq!(
            openings,
            [
                json!({"type":"New","notation":"2. Nf3","evidence":
                    "New. One earlier game had the position before this move: Ida – Hal, 1970.01.01."}),
                json!({"type":"New","notation":"1... e5","evidence":latest}),
                json!({"type":"New","notation":"1... c5","evidence":
                    "New. One earlier game had the position before this move: Kim) – Hal, 1960.01.01."}),
                json!({"type":"NoEarlierGame"}),
                json!({"type":"Undated"}),
            ]
        );
        assert_eq!(analysis["finished"][0]["evaluated"], Value::Null);
        assert_eq!(analysis["end"], json!({"type":"Saved","failure":null}));
        let mut database = Database::open(&club.file("New.zobrist")).map_err(io::Error::other)?;
        let marked = database.game(NonZeroU64::new(2).unwrap()).unwrap().unwrap();
        let mut text = Vec::new();
        zobrist_core::pgn::write_game(&marked, &mut text)?;
        let text = String::from_utf8(text).unwrap().replace('\n', " ");
        assert!(
            text.contains(&format!("1. e4 e5 $146 {{{latest}}} *")),
            "{text}"
        );
        Ok(())
    }

    #[test]
    fn a_stop_during_the_comparison_leaves_no_games_to_save() -> io::Result<()> {
        let club = Club::new()?;
        let path = club.file("Club.zobrist");
        let request = GamesToAnalyse {
            path: path.clone(),
            pgn_version: None,
            numbers: vec![NonZeroU64::MIN],
            destination: club.file("New.zobrist"),
            engine: None,
            reference: Some(path),
        };
        let games = selection::selected(&request.path, &request.numbers)?;
        let task = GameAnalysisTask::new(&request);
        task.stop();
        assert!(request.compare(games, &task)?.is_none());
        assert!(!task.picture().comparing);
        Ok(())
    }

    #[test]
    fn a_stop_keeps_the_finished_games_and_creates_nothing_without_one() -> io::Result<()> {
        let club = Club::new()?.with_engine()?;
        let (refusal, analysis) = {
            let (analysis, refusal) = club.during_second_game(&[1, 2], || {
                let refusal = club.analyse(&[1], "Other.zobrist").unwrap_err().to_string();
                assert_eq!(club.picture()["end"], Value::Null);
                club.games.game_analysis().unwrap().stop();
                refusal
            })?;
            (refusal, analysis)
        };
        assert_eq!(
            refusal,
            "Another analysis is running. Wait for it or stop it first."
        );
        assert_eq!(analysis["end"], json!({"type":"Saved","failure":null}));
        assert_eq!(analysis["finished"].as_array().map(Vec::len), Some(1));
        let saved = club.file("Analysed.zobrist");
        assert_eq!(
            Database::open(&saved)
                .map_err(io::Error::other)?
                .game_count(),
            1
        );
        fs::remove_file(&saved)?;

        let (analysis, ()) = club.during_second_game(&[2], || {
            club.games.game_analysis().unwrap().stop();
        })?;
        assert_eq!(analysis["end"], json!({"type":"Stopped"}));
        assert!(!saved.exists());
        Ok(())
    }

    #[test]
    fn a_stop_before_the_worker_starts_never_looks_for_an_engine() -> io::Result<()> {
        // Without a registered engine the analysis would fail instead.
        let club = Club::new()?;
        let analysis = club.analyse_after(&[1], "Analysed.zobrist", || {
            club.games.game_analysis().unwrap().stop();
        })?;
        assert_eq!(analysis["end"], json!({"type":"Stopped"}));
        assert!(!club.file("Analysed.zobrist").exists());
        Ok(())
    }

    #[test]
    fn an_engine_that_fails_midway_leaves_the_games_before_it() -> io::Result<()> {
        let club = Club::new()?.with_engine()?;
        assert_eq!(
            club.analyse(&[1, 3], "Analysed.zobrist")?["end"],
            json!({"type":"Saved","failure":"The engine disconnected."})
        );
        assert_eq!(
            club.analyse(&[3], "None.zobrist")?["end"],
            json!({"type":"Failed","message":"The engine disconnected."})
        );
        assert!(!club.file("None.zobrist").exists());
        Ok(())
    }

    #[test]
    fn refuses_a_used_name_and_a_missing_engine_before_the_first_position() -> io::Result<()> {
        let club = Club::new()?;
        assert_eq!(
            club.analyse(&[1], "Analysed.zobrist")?["end"],
            json!({
                "type":"Failed",
                "message":"Open Engines to add or install a local UCI engine."
            })
        );
        let club = club.with_engine()?;
        let earlier = club.analyse(&[1], "Analysed.zobrist")?;
        let used = club.file("Club.zobrist");
        assert_eq!(
            club.analyse(&[1], "Club.zobrist").unwrap_err().to_string(),
            format!(
                "A file already exists at {}. Choose a new file.",
                used.display()
            )
        );
        // The refused analysis never started, so the earlier result is still there.
        assert_eq!(club.picture(), earlier);
        Ok(())
    }

    #[test]
    fn refuses_a_folder_that_cannot_take_the_new_collection() -> io::Result<()> {
        let club = Club::new()?.with_engine()?;
        assert_eq!(
            club.analyse(&[1], "Gone/Analysed.zobrist")
                .unwrap_err()
                .to_string(),
            format!(
                "Could not create {}: No such file or directory (os error 2)",
                club.file("Gone/Analysed.zobrist").display()
            )
        );
        assert_eq!(club.picture(), Value::Null);

        let folder = club.file("Drive");
        fs::create_dir(&folder)?;
        club.analyse_after(&[1], "Drive/Analysed.zobrist", || {
            assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
        })?;
        Ok(())
    }

    #[test]
    fn games_that_could_not_be_saved_can_be_saved_elsewhere() -> io::Result<()> {
        let club = Club::new()?.with_engine()?;
        let folder = club.file("Drive");
        fs::create_dir(&folder)?;
        // The engine fails in game 3, after the drive has gone.
        let analysis = club.analyse_after(&[1, 3], "Drive/Analysed.zobrist", || {
            fs::remove_dir(&folder).unwrap();
        })?;
        let refusal = |name: &str| {
            format!(
                "Could not create {}: No such file or directory (os error 2)",
                club.file(name).display()
            )
        };
        assert_eq!(
            analysis["end"],
            json!({
                "type":"Unsaved","message":refusal("Drive/Analysed.zobrist"),
                "failure":"The engine disconnected."
            })
        );
        assert_eq!(analysis["finished"].as_array().map(Vec::len), Some(1));

        let save = |name: &str| {
            club.run_after(
                &json!({"type":"SaveAnalysedGames","destination":club.file(name)}),
                || (),
            )
        };
        assert_eq!(
            save("Gone/Analysed.zobrist").unwrap_err().to_string(),
            refusal("Gone/Analysed.zobrist")
        );
        assert_eq!(club.picture(), analysis);

        let saved = save("Elsewhere.zobrist")?;
        assert_eq!(
            saved["end"],
            json!({"type":"Saved","failure":"The engine disconnected."})
        );
        assert_eq!(saved["destination"], json!(club.file("Elsewhere.zobrist")));
        assert_eq!(saved["finished"], analysis["finished"]);
        assert_eq!(club.picture(), saved);
        let database = Database::open(&club.file("Elsewhere.zobrist")).map_err(io::Error::other)?;
        assert_eq!(database.game_count(), 1);
        assert_eq!(
            save("Again.zobrist").unwrap_err().to_string(),
            "There are no analysed games left to save."
        );
        assert!(!club.file("Again.zobrist").exists());
        Ok(())
    }

    #[test]
    fn unsaved_games_stay_until_the_player_discards_them() -> io::Result<()> {
        let club = Club::new()?.with_engine()?;
        let folder = club.file("Drive");
        fs::create_dir(&folder)?;
        let unsaved = club.analyse_after(&[1], "Drive/Analysed.zobrist", || {
            fs::remove_dir(&folder).unwrap();
        })?;
        assert_eq!(unsaved["end"]["type"], "Unsaved");
        assert_eq!(
            club.analyse(&[2], "Other.zobrist").unwrap_err().to_string(),
            "The games of the last analysis are not saved yet. Save or discard them first."
        );
        assert_eq!(club.picture(), unsaved);

        club.games.discard_analysed_games();
        assert_eq!(club.picture(), Value::Null);
        let analysis = club.analyse(&[2], "Other.zobrist")?;
        club.games.discard_analysed_games();
        assert_eq!(club.picture(), analysis);
        Ok(())
    }

    #[test]
    fn closing_the_app_warns_and_then_ends_the_engine_without_a_file() -> io::Result<()> {
        let club = Club::new()?.with_engine()?;
        let (analysis, ()) = club.during_second_game(&[1, 2], || {
            assert_eq!(
                json!(club.games.prepare_to_close(false))["message"],
                "An analysis is still running. Zobrist closes when it finishes. Close again to stop it and quit."
            );
            club.games.prepare_to_close(true);
        })?;
        assert_eq!(analysis["end"]["type"], "Failed");
        assert!(!club.file("Analysed.zobrist").exists());
        Ok(())
    }
}
