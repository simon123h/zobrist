//! Analysis of the position at the player's place in an open game.

mod cloud;
use cloud::CloudEngine;
pub use cloud::{CloudAnswer, CloudLookup, CloudVariation};
mod guess;
use guess::GuessEngine;
pub use guess::{
    GuessAction, GuessAnswer, GuessPlace, GuessRefusal, GuessRequest, GuessStep, GuessVerdict,
};
mod live;
use live::LiveSlot;
pub use live::{LiveAnalysis, LiveQuery};
mod opponent;
use opponent::OpponentSlot;
pub use opponent::{EngineGameAction, EngineGameAnswer, NewEngineGame};
mod review;
use review::ReviewSlot;
pub use review::{GameReview, ReviewAction};

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Position, uci::UciMove};
use tauri::async_runtime::spawn_blocking;
use ts_rs::TS;
use zobrist_board::{AnalysisLine, AnalysisState};
use zobrist_core::editor::{GameEditor, Place};
use zobrist_engine::{Engine, LineCount, Position as EnginePosition, numbered_moves};

use super::{
    GamePicture, Response, SharedGames,
    engines::{program_to_start, this_computer},
};

/// A request about a board's engine, answered through the desktop command.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum AnalysisRequest {
    /// Control the search or read its current lines.
    Analysis {
        /// The open game that owns the analysis.
        game: usize,
        /// One-based engine tile number. The original tile defaults to one.
        #[ts(optional)]
        tile: Option<u8>,
        /// Identifies the run even when a stop overtakes its start.
        generation: usize,
        /// The registered program that Start runs. Without it, the default runs.
        #[ts(optional)]
        engine: Option<PathBuf>,
        /// Number of principal variations requested by the player.
        #[serde(with = "line_count")]
        #[ts(as = "u8")]
        line_count: LineCount,
        /// Used by Start only. The revision at which the player asked what the opponent
        /// threatens. The run follows the game as usual once the position changes.
        #[ts(optional)]
        threat: Option<usize>,
        /// The operation for this run.
        action: AnalysisAction,
    },
    /// Keep the exact continuation selected in the engine panel.
    AddEngineVariation(EngineVariation),
    /// Send the default engine through the main line of an open game.
    ReviewGame {
        /// The open game's number.
        game: usize,
        /// The operation for its run.
        action: ReviewAction,
    },
    /// Let the player guess the moves of an open game, which stays as it is.
    GuessMove(GuessRequest),
    /// Ask a registered engine at which strengths it can play.
    EngineStrengths {
        /// The registered program.
        engine: PathBuf,
    },
    /// Begin a game against an engine on a new board.
    PlayEngine(NewEngineGame),
    /// Go on with the game against an engine on this board.
    EngineGame {
        /// The open game's number.
        game: usize,
        /// What the player does.
        action: EngineGameAction,
    },
    /// Grade the moves of the current position for a piece in the player's hand.
    LiveAnalysis(LiveQuery),
}

mod line_count {
    use super::{Deserialize, LineCount};

    pub(super) fn deserialize<'de, D: serde::Deserializer<'de>>(
        input: D,
    ) -> Result<LineCount, D::Error> {
        LineCount::try_from(u8::deserialize(input)?).map_err(serde::de::Error::custom)
    }
}

/// A clicked row and the board position and search that produced it.
#[derive(Deserialize, TS)]
pub struct EngineVariation {
    game: usize,
    #[ts(optional)]
    tile: Option<u8>,
    revision: usize,
    generation: usize,
    place: Vec<usize>,
    moves: Vec<String>,
}

/// What inserting one displayed engine line did to the current game.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum VariationAnswer {
    /// All new moves became one undoable edit.
    Added {
        /// The game with the new moves and the cursor still at the origin.
        picture: Box<GamePicture>,
    },
    /// Every selected move was already present at the origin.
    Present,
    /// The search is obsolete or the continuation could not be applied in full.
    Refused,
}

/// An action for one run of the default engine.
#[derive(Deserialize, TS)]
pub enum AnalysisAction {
    /// Launch the default program.
    Start,
    /// Release the program and clear its lines.
    Stop,
    /// Read this run at the current position.
    Status,
}

/// The complete analysis answer for one board position and one run.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct AnalysisSnapshot {
    game: usize,
    place: Vec<usize>,
    revision: usize,
    generation: usize,
    state: AnalysisState,
}

pub(super) struct BoardPosition {
    place: Place,
    pub(super) revision: usize,
    search: EnginePosition,
    cloud_lines: Vec<(CloudEngine, Vec<String>)>,
}

impl BoardPosition {
    pub(super) fn new(editor: &GameEditor) -> Self {
        Self {
            revision: 0,
            place: editor.place().clone(),
            search: search_position(editor),
            cloud_lines: Vec::new(),
        }
    }

    pub(super) fn follow(&mut self, editor: &GameEditor) {
        let search = search_position(editor);
        if self.search != search || self.place != *editor.place() {
            self.place.clone_from(editor.place());
            self.revision = self.revision.strict_add(1);
            self.search = search;
            self.cloud_lines.clear();
        }
    }
}

fn search_position(editor: &GameEditor) -> EnginePosition {
    EnginePosition::after(
        editor.game().start_position(),
        &editor.moves_to_place(),
        editor.position(),
    )
}

#[derive(Default)]
pub(super) struct BoardAnalysis {
    // Match the page's ten-tile limit. A slow handshake must not block a neighbouring search.
    tiles: [Mutex<TileAnalysis>; 10],
    review: ReviewSlot,
    guesses: GuessEngine,
    live: LiveSlot,
    opponent: OpponentSlot,
}

impl BoardAnalysis {
    fn tile(&self, number: Option<u8>) -> Option<MutexGuard<'_, TileAnalysis>> {
        let index = usize::from(number.unwrap_or(1).checked_sub(1)?);
        Some(
            self.tiles
                .get(index)?
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        )
    }

    /// What the engines beside the board have found for this position, for the Assistant.
    pub(super) fn running_lines(&self, revision: usize, position: &Chess) -> Vec<EngineLines> {
        self.tiles
            .iter()
            // A tile whose engine is just starting holds its lock and has no lines yet.
            .filter_map(|tile| tile.try_lock().ok())
            // The lines of a threat begin with a move of the other side.
            .filter(|tile| tile.threat != Some(revision))
            .filter_map(|tile| tile.run.as_ref()?.as_ref().ok()?.snapshot().ok())
            .filter(|snapshot| snapshot.revision == revision && !snapshot.lines.is_empty())
            .map(|snapshot| EngineLines {
                engine: snapshot.name,
                depth: snapshot.depth,
                lines: snapshot
                    .lines
                    .iter()
                    .filter_map(|line| {
                        let moves = numbered_moves(&line.moves, position)?;
                        Some(format!("{} {moves}", line.score.for_white(position.turn())))
                    })
                    .collect(),
            })
            .collect()
    }
}

/// The lines of one engine tile, best first, each with its evaluation from White's side.
#[derive(Serialize)]
pub(super) struct EngineLines {
    engine: String,
    depth: Option<u32>,
    lines: Vec<String>,
}

#[derive(Default)]
struct TileAnalysis {
    generation: usize,
    /// The revision whose position is searched with the other side to move.
    threat: Option<usize>,
    run: Option<Result<Engine, String>>,
}

impl TileAnalysis {
    fn stop(&mut self, generation: usize) {
        self.generation = generation;
        self.threat = None;
        self.run = None;
    }

    /// What to search at this revision and the position that its lines start from. Without a
    /// threat to look for, the search stays with the game.
    fn follow(
        &self,
        revision: usize,
        command: EnginePosition,
        position: &Chess,
    ) -> (EnginePosition, Chess) {
        if self.threat == Some(revision)
            && let Some(threat) = EnginePosition::threat(position)
        {
            threat
        } else {
            (command, position.clone())
        }
    }
}

pub(super) fn close(board: &BoardAnalysis) {
    for tile in &board.tiles {
        let mut analysis = tile
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // An already dispatched Start can still hold a reference to this closed board.
        analysis.stop(usize::MAX);
    }
    board.review.close();
    board.guesses.close();
    board.live.close();
    board.opponent.close();
}

impl AnalysisRequest {
    /// Snapshot the editor before doing file or process work on a blocking thread.
    pub async fn answer(self, games: &SharedGames, directory: PathBuf) -> tauri::Result<Response> {
        let (game, tile, generation, engine, threat, action, line_count) = match self {
            Self::Analysis {
                game,
                tile,
                generation,
                engine,
                threat,
                action,
                line_count,
            } => (game, tile, generation, engine, threat, action, line_count),
            Self::AddEngineVariation(row) => return row.answer(games).await,
            Self::ReviewGame { game, action } => {
                return review::answer(action, game, games, directory).await;
            }
            Self::GuessMove(request) => return request.answer(games, directory).await,
            Self::EngineStrengths { engine } => {
                return opponent::strengths(engine, directory).await;
            }
            Self::PlayEngine(new) => return new.answer(games, directory).await,
            Self::EngineGame { game, action } => return action.answer(game, games).await,
            Self::LiveAnalysis(query) => return query.answer(games, directory).await,
        };
        let target = games.games.lock().await.open_games.get(&game).map(|open| {
            (
                open.analysis.clone(),
                open.position.revision,
                open.position.place.0.clone(),
                open.position.search.clone(),
                open.editor.position().clone(),
            )
        });
        let response = |revision, place, state| {
            Ok(Response::Analysis {
                snapshot: AnalysisSnapshot {
                    game,
                    place,
                    revision,
                    generation,
                    state,
                },
            })
        };
        let Some((owner, revision, place, command, position)) = target else {
            return response(0, Vec::new(), AnalysisState::Stopped);
        };
        let state = spawn_blocking(move || {
            let Some(mut analysis) = owner.tile(tile) else {
                return AnalysisState::Stopped;
            };
            match action {
                AnalysisAction::Start if generation > analysis.generation => {
                    analysis.stop(generation);
                    analysis.threat = threat;
                    let (command, _) = analysis.follow(revision, command.clone(), &position);
                    analysis.run = Some(
                        program_to_start(&directory, engine.as_deref())
                            .and_then(|(path, values)| {
                                Engine::start_with_options(
                                    &path,
                                    revision,
                                    command,
                                    line_count,
                                    values,
                                    Some(this_computer().share),
                                )
                            })
                            .map_err(|error| error.to_string()),
                    );
                }
                AnalysisAction::Stop if generation >= analysis.generation => {
                    analysis.stop(generation);
                }
                AnalysisAction::Start | AnalysisAction::Stop | AnalysisAction::Status => {}
            }
            if generation != analysis.generation {
                return AnalysisState::Stopped;
            }
            let (command, position) = analysis.follow(revision, command, &position);
            match &mut analysis.run {
                None => AnalysisState::Stopped,
                Some(Err(message)) => AnalysisState::Failed {
                    message: message.clone(),
                },
                Some(Ok(engine)) => {
                    engine.set_search(revision, command, line_count);
                    match engine.snapshot() {
                        Ok(snapshot) if snapshot.revision != revision => AnalysisState::Stopped,
                        Ok(snapshot) => AnalysisState::searching(snapshot, &position),
                        Err(message) => {
                            analysis.run = Some(Err(message.clone()));
                            AnalysisState::Failed { message }
                        }
                    }
                }
            }
        })
        .await?;
        response(revision, place, state)
    }
}

impl EngineVariation {
    async fn answer(self, games: &SharedGames) -> tauri::Result<Response> {
        let games = games.games.clone();
        let answer = spawn_blocking(move || self.insert(&games)).await?;
        Ok(Response::AddEngineVariation { answer })
    }

    fn insert(self, games: &tauri::async_runtime::Mutex<super::Games>) -> VariationAnswer {
        let Ok(moves) = self
            .moves
            .iter()
            .map(|text| text.parse::<UciMove>())
            .collect::<Result<Vec<_>, _>>()
        else {
            return VariationAnswer::Refused;
        };
        let owner = games
            .blocking_lock()
            .open_games
            .get(&self.game)
            .map(|open| open.analysis.clone());
        let Some(owner) = owner else {
            return VariationAnswer::Refused;
        };
        // Wait for start or stop outside the game lock. Keep both locks through the edit
        // so a restart or a move cannot invalidate this check before the new branch is in.
        let Some(analysis) = owner.tile(self.tile) else {
            return VariationAnswer::Refused;
        };
        let Some(Ok(engine)) = &analysis.run else {
            return VariationAnswer::Refused;
        };
        if moves.is_empty()
            || analysis.generation != self.generation
            // The lines of a threat begin with a move of the other side.
            || analysis.threat == Some(self.revision)
            || !engine
                .snapshot()
                .is_ok_and(|snapshot| snapshot.revision == self.revision)
        {
            return VariationAnswer::Refused;
        }
        let mut games = games.blocking_lock();
        let Some(open) = games.open_games.get_mut(&self.game) else {
            return VariationAnswer::Refused;
        };
        if open.position.revision != self.revision || open.editor.place().0 != self.place {
            return VariationAnswer::Refused;
        }
        VariationAnswer::insert(open, &moves)
    }
}

impl VariationAnswer {
    pub(super) fn insert(open: &mut super::OpenGame, moves: &[UciMove]) -> Self {
        match open.edit(|editor| editor.add_variation(moves)) {
            Ok(true) => VariationAnswer::Added {
                picture: Box::new(open.picture()),
            },
            Ok(false) => VariationAnswer::Present,
            Err(_) => VariationAnswer::Refused,
        }
    }
}

impl SharedGames {
    /// What the engine tiles of the open boards say about engines that failed.
    pub(super) fn engine_failures(&self) -> Vec<String> {
        let searches: Vec<_> = self
            .games
            .blocking_lock()
            .open_games
            .values()
            .map(|open| open.analysis.clone())
            .collect();
        let mut failures: Vec<_> = searches
            .iter()
            .flat_map(|search| &search.tiles)
            // A tile whose engine is just starting holds its lock and has not failed.
            .filter_map(|tile| tile.try_lock().ok())
            .filter_map(|tile| tile.run.as_ref()?.as_ref().err().cloned())
            .collect();
        failures.sort();
        failures.dedup();
        failures
    }

    /// Stop and reap any active engines before the desktop event loop exits the process.
    pub fn stop_engines(&self) {
        let searches: Vec<_> = self
            .games
            .blocking_lock()
            .open_games
            .values()
            .map(|open| open.analysis.clone())
            .collect();
        for search in searches {
            close(&search);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        env, fs, io,
        path::Path,
        process, thread,
        time::{Duration, Instant},
    };

    use serde_json::json;
    use shakmaty::fen::Fen;
    use tauri::async_runtime::block_on;

    use super::*;
    use crate::ipc::{EngineAction, Games, PgnExport, Request, engines::ENGINE_START};

    #[test]
    fn closing_an_engine_tile_preserves_its_neighbour_and_rejects_late_starts() -> io::Result<()> {
        let _starting = ENGINE_START
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let directory = tempfile::tempdir()?;
        let program = register_engine(directory.path())?;
        let commands = program.with_file_name(format!(
            "{}.commands",
            program.file_name().unwrap().to_string_lossy()
        ));
        let games = SharedGames::default();
        let Response::NewGame { game, .. } =
            block_on(games.answer(Request::NewGame)).map_err(io::Error::other)?
        else {
            unreachable!()
        };
        let request = |tile: u8, generation: usize, action: &str| -> io::Result<AnalysisState> {
            let request: AnalysisRequest = serde_json::from_value(
                json!({"type":"Analysis", "game":game, "tile":tile, "generation":generation, "action":action,"line_count":2}),
            )?;
            let Response::Analysis { snapshot } =
                block_on(request.answer(&games, directory.path().to_owned()))
                    .map_err(io::Error::other)?
            else {
                unreachable!()
            };
            Ok(snapshot.state)
        };
        for tile in [1, 2] {
            let generation = usize::from(tile);
            assert!(matches!(
                request(tile, generation, "Start")?,
                AnalysisState::Searching { .. }
            ));
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let AnalysisState::Searching { lines, .. } = request(tile, generation, "Status")?
                else {
                    unreachable!()
                };
                if !lines.is_empty() {
                    assert_eq!(lines[0].notation, "1. e4 e5");
                    break;
                }
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(10));
            }
        }
        let count = |command: &str| -> io::Result<usize> {
            Ok(fs::read_to_string(&commands)?
                .lines()
                .filter(|line| *line == command)
                .count())
        };
        assert_eq!(count("uci")?, 2);
        assert_eq!(count("quit")?, 0);
        assert_eq!(request(2, 2, "Stop")?, AnalysisState::Stopped);
        assert_eq!(count("quit")?, 1);
        let row: AnalysisRequest = serde_json::from_value(json!({
            "type":"AddEngineVariation","game":game,"revision":0,"tile":2,
            "generation":1,"place":[],"moves":["e2e4"]
        }))?;
        assert_eq!(
            block_on(row.answer(&games, directory.path().to_owned())).map_err(io::Error::other)?,
            Response::AddEngineVariation {
                answer: VariationAnswer::Refused
            }
        );
        assert_eq!(request(2, 3, "Stop")?, AnalysisState::Stopped);
        assert_eq!(request(2, 3, "Start")?, AnalysisState::Stopped);
        assert!(matches!(
            request(1, 1, "Status")?,
            AnalysisState::Searching { .. }
        ));
        assert_eq!(request(1, 1, "Stop")?, AnalysisState::Stopped);
        assert_eq!(count("uci")?, 2);
        assert_eq!(count("quit")?, 2);
        Ok(())
    }

    #[test]
    fn a_threat_passes_the_move_only_at_its_revision_and_never_in_check() {
        let position = |fen: &str| {
            fen.parse::<Fen>()
                .unwrap()
                .into_position::<Chess>(shakmaty::CastlingMode::Standard)
                .unwrap()
        };
        let game = || EnginePosition {
            command: "position startpos moves e2e4".into(),
            chess960: false,
        };
        let tile = TileAnalysis {
            threat: Some(3),
            ..TileAnalysis::default()
        };
        let after_e4 = position("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1");
        let (search, root) = tile.follow(3, game(), &after_e4);
        assert_eq!(
            search.command,
            "position fen rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 1"
        );
        assert_eq!(root.turn(), shakmaty::Color::White);
        let (search, root) = tile.follow(4, game(), &after_e4);
        assert_eq!(search.command, "position startpos moves e2e4");
        assert_eq!(root, after_e4);
        let in_check = position("4k3/8/8/8/8/8/4R3/4K3 b - - 0 1");
        assert_eq!(tile.follow(3, game(), &in_check).1, in_check);
    }

    #[test]
    fn a_start_runs_the_chosen_program_and_leaves_the_default_alone() -> io::Result<()> {
        let _starting = ENGINE_START
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let directory = tempfile::tempdir()?;
        let default = register_engine(directory.path())?.canonicalize()?;
        let other = register_engine(&directory.path().join("other"))?.canonicalize()?;
        EngineAction::Register {
            path: other.clone(),
        }
        .apply(directory.path())?;
        let games = SharedGames::default();
        let Response::NewGame { game, .. } =
            block_on(games.answer(Request::NewGame)).map_err(io::Error::other)?
        else {
            unreachable!()
        };
        let start = |generation: usize, engine: &Path| -> io::Result<AnalysisState> {
            let request: AnalysisRequest = serde_json::from_value(
                json!({"type":"Analysis", "game":game, "generation":generation, "action":"Start",
                    "line_count":2, "engine":engine}),
            )?;
            let Response::Analysis { snapshot } =
                block_on(request.answer(&games, directory.path().to_owned()))
                    .map_err(io::Error::other)?
            else {
                unreachable!()
            };
            Ok(snapshot.state)
        };
        let started = |program: &Path| {
            program
                .with_file_name(format!(
                    "{}.commands",
                    program.file_name().unwrap().to_string_lossy()
                ))
                .exists()
        };
        assert!(matches!(start(1, &other)?, AnalysisState::Searching { .. }));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !started(&other) {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        assert!(!started(&default));
        assert_eq!(program_to_start(directory.path(), None)?.0, default);
        assert_eq!(
            start(2, &directory.path().join("unknown"))?,
            AnalysisState::Failed {
                message: "This engine is no longer registered.".to_owned()
            }
        );
        Ok(())
    }

    #[test]
    fn analysis_requests_refuse_counts_outside_one_to_five() {
        for count in [0, 6] {
            let request = serde_json::json!({"type":"Analysis","game":1,"generation":1,
                "action":"Start","line_count":count});
            assert!(serde_json::from_value::<AnalysisRequest>(request).is_err());
        }
    }

    fn register_engine(directory: &Path) -> io::Result<PathBuf> {
        fs::create_dir_all(directory)?;
        #[cfg(unix)]
        let program = {
            use std::os::unix::fs::PermissionsExt as _;
            let program = directory.join("test-uci");
            fs::write(
                &program,
                include_str!("../../view/e2e/analysis-engine.sh").replace(
                    "echo uciok",
                    "echo 'option name Threads type spin default 1 min 1 max 8'; echo uciok",
                ),
            )?;
            fs::set_permissions(&program, fs::Permissions::from_mode(0o700))?;
            program
        };
        #[cfg(windows)]
        let program = {
            let program = directory.join("test-uci.cmd");
            // PowerShell can take longer to start than an engine has to answer, so this program
            // plays the engine itself.
            fs::write(
                &program,
                format!(
                    "@set \"STAND_IN_ENGINE=%~f0\"\r\n@\"{}\" ipc::analysis::tests::plays_the_engine --exact --ignored --quiet\r\n",
                    env::current_exe()?.display()
                ),
            )?;
            program
        };
        EngineAction::Register {
            path: program.clone(),
        }
        .apply(directory)?;
        Ok(program)
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "it is the engine that register_engine writes, not a check"]
    fn plays_the_engine() -> io::Result<()> {
        use std::io::Write as _;
        let Some(program) = env::var_os("STAND_IN_ENGINE") else {
            return Ok(());
        };
        let log = Path::new(&program).with_added_extension("commands");
        for command in io::stdin().lines() {
            let command = command?;
            let mut commands = fs::File::options().create(true).append(true).open(&log)?;
            writeln!(commands, "{command}")?;
            let answer = match command.as_str() {
                "uci" => {
                    "id name Engine A\nid author A Team\n\
                     option name MultiPV type spin default 1 min 1 max 5\n\
                     option name Threads type spin default 1 min 1 max 8\nuciok"
                }
                "isready" => "readyok",
                "go infinite" => {
                    "info depth 30 multipv 1 score cp 34 nps 7555000 pv e2e4 e7e5\n\
                     info multipv 2 score cp 12 pv d2d4 d7d5\n\
                     info multipv 3 score cp 10 pv g1f3"
                }
                "quit" => break,
                _ => continue,
            };
            writeln!(io::stdout(), "{answer}")?;
        }
        Ok(())
    }

    #[test]
    fn an_installed_engine_runs_only_the_requested_uci_check_after_the_source_is_gone()
    -> io::Result<()> {
        let _starting = ENGINE_START
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let work =
            std::env::temp_dir().join(format!("zobrist-engine-install-{}", std::process::id()));
        let source = work.join("source");
        let data = work.join("data");
        let program = register_engine(&source)?;
        let original = fs::read(&program)?;
        assert_eq!(
            program_to_start(&source, None)?,
            (program.canonicalize()?, std::collections::BTreeMap::new())
        );
        let entries = EngineAction::Install {
            path: program.clone(),
        }
        .apply(&data)?;
        let (copy, values) = program_to_start(&data, None)?;
        assert_eq!(values.len(), 0);
        assert_eq!(
            copy,
            data.join("engines")
                .canonicalize()?
                .join(program.file_name().unwrap())
        );
        assert_eq!(fs::read(&program)?, original);
        assert_eq!(fs::read(&copy)?, original);
        assert_eq!(serde_json::to_value(&entries)?[0]["installed"], true);
        assert_eq!(EngineAction::List.apply(&data)?, entries);
        let log = copy.with_file_name(format!(
            "{}.commands",
            copy.file_name().unwrap().to_string_lossy()
        ));
        assert!(!log.exists());
        fs::remove_file(program)?;
        let tested = EngineAction::Test { path: copy.clone() }.apply(&data)?;
        assert_eq!(
            serde_json::to_value(tested)?[0]["test"],
            json!({
                "type":"Ready", "name":"Engine A", "author":"A Team"
            })
        );
        assert_eq!(
            fs::read_to_string(log)?.lines().collect::<Vec<_>>(),
            ["uci", "isready", "quit"]
        );
        assert_eq!(EngineAction::List.apply(&data)?, entries);
        EngineAction::Remove { path: copy.clone() }.apply(&data)?;
        assert_eq!(fs::read(copy)?, original);
        fs::remove_dir_all(work)
    }

    #[test]
    fn settings_are_validated_and_reset_for_each_registered_path() -> io::Result<()> {
        // A poisoned lock still holds its guard.
        let _starting = ENGINE_START.lock();
        let work = env::temp_dir().join(format!("zobrist-engine-options-{}", process::id()));
        let first = register_engine(&work)?.canonicalize()?;
        let second = register_engine(&work.join("other"))?.canonicalize()?;
        EngineAction::Register {
            path: second.clone(),
        }
        .apply(&work)?;
        let inventory = fs::read(work.join("engines.json"))?;
        let catalog = work.join("engine-settings.json");
        let apply = |request| -> io::Result<serde_json::Value> {
            let action: EngineAction = serde_json::from_value(request)?;
            Ok(serde_json::to_value(action.apply(&work)?)?)
        };
        let settings = || apply(json!({"type":"Settings", "path":first}));
        let save = |path: &Path, values| {
            apply(json!({"type":"SaveSettings", "path":path, "values":values}))
        };
        let initial = settings()?;
        assert_eq!(
            initial[0]["settings"][0],
            json!({
                "name":"Threads", "kind":"spin", "initial":"2", "value":"2",
                "min":1, "max":8, "comfortable":4, "managed":null, "choices":[]
            })
        );
        assert!(initial[0]["settings"][1]["managed"].is_string());
        assert!(initial[1].get("settings").is_none());
        assert!(!catalog.exists());
        let updated = save(&first, json!({"threads":"3"}))?;
        assert_eq!(updated[0]["settings"][0]["value"], "3");
        save(&second, json!({"Threads":"4"}))?;
        assert_eq!(settings()?, updated);
        let saved = fs::read(&catalog)?;
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&saved)?,
            json!({
                first.to_str().unwrap(): {"Threads":"3"}, second.to_str().unwrap(): {"Threads":"4"}
            })
        );
        for invalid in [json!({"Threads":"9"}), json!({"MultiPV":"2"})] {
            assert!(save(&first, invalid).is_err());
            assert_eq!(fs::read(&catalog)?, saved);
        }
        let blocked = catalog.with_extension("tmp");
        fs::create_dir(&blocked)?;
        assert!(save(&first, json!({"Threads":"5"})).is_err());
        assert_eq!(fs::read(&catalog)?, saved);
        fs::remove_dir(&blocked)?;
        assert_eq!(save(&first, json!({}))?, initial);
        EngineAction::SetDefault {
            path: second.clone(),
        }
        .apply(&work)?;
        assert_eq!(program_to_start(&work, None)?.1["Threads"], "4");
        save(&second, json!({"Threads":"1"}))?;
        assert_eq!(program_to_start(&work, None)?.1["Threads"], "1");
        save(&second, json!({"Threads":"2"}))?;
        assert_eq!(fs::read(&catalog)?, b"{}");
        fs::remove_file(&second)?;
        assert!(save(&second, json!({"Threads":"5"})).is_err());
        assert_eq!(fs::read(&catalog)?, b"{}");
        EngineAction::SetDefault { path: first }.apply(&work)?;
        assert_eq!(fs::read(work.join("engines.json"))?, inventory);
        fs::remove_dir_all(work)
    }

    fn expect_lines_for_the_assistant(games: &SharedGames, game: usize) {
        let analysis = games.games.blocking_lock().open_games[&game]
            .analysis
            .clone();
        assert_eq!(
            json!(analysis.running_lines(0, &Chess::default())),
            json!([{
                "engine": "Engine A", "depth": 30,
                "lines": ["+0.34 1. e4 e5", "+0.12 1. d4 d5", "+0.10 1. Nf3"]
            }])
        );
        assert_eq!(
            json!(analysis.running_lines(1, &Chess::default())),
            json!([])
        );
    }

    #[test]
    fn the_registered_engine_reports_its_search_and_adds_the_displayed_branch() -> io::Result<()> {
        let _starting = ENGINE_START.lock();
        let directory = env::temp_dir().join(format!("zobrist-engine-report-{}", process::id()));
        let first = register_engine(&directory)?.canonicalize()?;
        let program = register_engine(&directory.join("second"))?.canonicalize()?;
        for request in [
            json!({"type":"Register", "path":program}),
            json!({"type":"SetDefault", "path":program}),
            json!({"type":"SaveSettings", "path":program, "values":{"Threads":"2"}}),
        ] {
            let action: EngineAction = serde_json::from_value(request)?;
            let entries = action.apply(&directory)?;
            assert_eq!(entries[0].path, first);
            assert_eq!(entries[1].path, program);
        }
        let log = program.with_file_name(format!(
            "{}.commands",
            program.file_name().unwrap().to_string_lossy()
        ));
        fs::remove_file(&log)?;
        let games = SharedGames::default();
        let edit = |request| block_on(games.answer(request)).map_err(io::Error::other);
        let opened = games.games.blocking_lock().open_pgn("1. e4 e5 *").0;
        let game = opened.unwrap().game;
        let ask = |value| -> io::Result<Response> {
            let request: AnalysisRequest = serde_json::from_value(value)?;
            block_on(request.answer(&games, directory.clone())).map_err(io::Error::other)
        };
        let poll = |action: &str| {
            ask(json!({"type":"Analysis", "game":game,
            "generation":1, "action":action, "line_count":3}))
        };
        poll("Start")?;
        let deadline = Instant::now() + Duration::from_secs(5);
        let moves = loop {
            let Response::Analysis { snapshot } = poll("Status")? else {
                unreachable!()
            };
            let AnalysisState::Searching {
                name,
                depth,
                nodes_per_second,
                lines,
                ..
            } = snapshot.state
            else {
                unreachable!("Unexpected analysis state: {:?}", snapshot.state);
            };
            if lines.len() == 3 {
                assert_eq!(name, "Engine A");
                assert_eq!(depth, Some(30));
                assert_eq!(nodes_per_second, Some(7_555_000));
                assert_eq!(lines[1].evaluation, "+0.12");
                assert_eq!(lines[1].notation, "1. d4 d5");
                break lines[1].moves.clone();
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        };
        expect_lines_for_the_assistant(&games, game);
        let add = json!({"type":"AddEngineVariation", "game":game, "revision":0,
            "generation":1, "place":[], "moves":moves});
        let commands = fs::read_to_string(log)?;
        let before_ready = commands.split_once("isready").unwrap().0;
        assert!(
            before_ready
                .lines()
                .any(|line| line == "setoption name Threads value 2")
        );
        assert!(
            commands
                .lines()
                .any(|line| line == "setoption name MultiPV value 3")
        );
        assert!(matches!(
            ask(add.clone())?,
            Response::AddEngineVariation {
                answer: VariationAnswer::Added { .. }
            }
        ));
        assert_eq!(
            edit(Request::GamePgn { game })?,
            Response::GamePgn(PgnExport::Text {
                text: Some("1. e4 (1. d4 d5) 1... e5 *\n".into())
            })
        );
        poll("Stop")?;
        assert_eq!(
            ask(add)?,
            Response::AddEngineVariation {
                answer: VariationAnswer::Refused
            }
        );
        edit(Request::CloseGame { game })?;
        fs::remove_dir_all(directory)
    }

    #[test]
    fn a_board_without_legal_moves_names_its_ending() -> io::Result<()> {
        let _starting = ENGINE_START
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let directory = tempfile::tempdir()?;
        register_engine(directory.path())?;
        let games = SharedGames::default();
        for (pgn, last, before, expected) in [
            (
                "1. e4 f6 2. d4 g5 3. Qh5# 1-0",
                vec![0; 5],
                vec![0; 4],
                "Checkmate",
            ),
            (
                "[SetUp \"1\"]\n[FEN \"7k/8/8/8/8/8/8/4KQ2 w - - 0 1\"]\n\n1. Qf7 1/2-1/2",
                vec![0],
                vec![],
                "Stalemate",
            ),
        ] {
            let edit = |request| block_on(games.answer(request)).map_err(io::Error::other);
            let Response::OpenPgnText {
                opened: Some(opened),
                ..
            } = edit(Request::OpenPgnText { text: pgn.into() })?
            else {
                unreachable!()
            };
            let game = opened.game;
            let ending_at = |place: Vec<usize>, action: &str| -> io::Result<_> {
                edit(Request::GoTo { game, place })?;
                let request: AnalysisRequest = serde_json::from_value(
                    json!({"type":"Analysis", "game":game, "generation":1, "action":action, "line_count":1}),
                )?;
                let Response::Analysis { snapshot } =
                    block_on(request.answer(&games, directory.path().to_owned()))
                        .map_err(io::Error::other)?
                else {
                    unreachable!()
                };
                let AnalysisState::Searching { ending, .. } = snapshot.state else {
                    unreachable!("Unexpected analysis state: {:?}", snapshot.state);
                };
                Ok(ending)
            };
            assert_eq!(ending_at(last, "Start")?, Some(expected));
            assert_eq!(ending_at(before, "Status")?, None);
            edit(Request::CloseGame { game })?;
        }
        Ok(())
    }

    #[test]
    fn a_late_illegal_move_in_a_current_search_preserves_the_game_and_its_history()
    -> std::io::Result<()> {
        let _starting = ENGINE_START
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let directory =
            std::env::temp_dir().join(format!("zobrist-engine-variation-{}", std::process::id()));
        register_engine(&directory)?;

        let games = SharedGames::default();
        let ask = |value| -> io::Result<Response> {
            let request: AnalysisRequest = serde_json::from_value(value)?;
            block_on(request.answer(&games, directory.clone())).map_err(io::Error::other)
        };
        let edit = |request| block_on(games.answer(request)).map_err(io::Error::other);
        let Response::NewGame { game, .. } = edit(Request::NewGame)? else {
            unreachable!()
        };
        edit(Request::SetComment {
            game,
            text: "Keep me".into(),
        })?;
        edit(Request::SetComment {
            game,
            text: "Redo me".into(),
        })?;
        let Response::Undo {
            picture: Some(before),
        } = edit(Request::Undo { game })?
        else {
            unreachable!()
        };
        assert!(before.editor.can_undo && before.editor.can_redo);
        let start = ask(
            json!({"type":"Analysis","game":game,"generation":1,"action":"Start","line_count":2}),
        )?;
        assert!(matches!(
            start,
            Response::Analysis {
                snapshot: AnalysisSnapshot {
                    state: AnalysisState::Searching { .. },
                    ..
                }
            }
        ));
        assert_eq!(
            ask(
                json!({"type":"AddEngineVariation", "game":game, "revision":0, "generation":1, "place":[], "moves":["e2e4","c7c5","e2e5"]})
            )?,
            Response::AddEngineVariation {
                answer: VariationAnswer::Refused
            }
        );
        assert_eq!(
            games.games.blocking_lock().open_games[&game].picture(),
            before
        );
        let Response::Redo {
            picture: Some(redone),
        } = edit(Request::Redo { game })?
        else {
            unreachable!()
        };
        assert_eq!(redone.editor.start_comments, ["Redo me"]);
        edit(Request::CloseGame { game })?;
        fs::remove_dir_all(directory)
    }

    #[test]
    fn a_variation_supplies_its_own_history_and_a_revisit_gets_a_new_revision() {
        let mut games = Games::default();
        let opened = games.open_pgn("1. e4 (1. d4 d5) e5 *").0.unwrap();
        let game = opened.game;
        assert_eq!(opened.picture.revision, 0);
        for (place, revision, command) in [
            (vec![1, 0], 1, "position startpos moves d2d4 d7d5"),
            (vec![0, 0], 2, "position startpos moves e2e4 e7e5"),
            (vec![1, 0], 3, "position startpos moves d2d4 d7d5"),
            (vec![1, 0], 3, "position startpos moves d2d4 d7d5"),
        ] {
            let Response::GoTo {
                picture: Some(picture),
            } = games.answer(Request::GoTo { game, place })
            else {
                unreachable!("The registered game is open");
            };
            assert_eq!(picture.revision, revision);
            assert_eq!(games.open_games[&game].position.search.command, command);
        }
    }
}
