use std::collections::{HashSet, VecDeque};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, PoisonError};

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Color, EnPassantMode, Position, fen::Fen};
use ts_rs::TS;
use zobrist_core::comment::MoveReadings;
use zobrist_core::editor::{GameEditor, Place};
use zobrist_core::game::{Game, Move, move_number};
use zobrist_online::FetchError;
use zobrist_store::{AddedGames, GameKey, PgnBatch};

use super::database_collection::{check_destination, library, open_database, open_source, paths};
use super::file_collection::lock_collection;
use super::{
    GameSource, MoveSquares, OpenGame, OpenedGame, Response, RunningWrite, SharedGames, Side,
};

/// Public broadcasts can be watched without linking an account.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum BroadcastRequest {
    /// Live and recently finished tournaments.
    ListBroadcasts,
    /// Started rounds of one tournament.
    ListBroadcastRounds {
        /// Lichess tournament ID.
        #[serde(rename = "eventId")]
        event_id: String,
    },
    /// Fetch current games and check them against the local repertoire.
    LoadBroadcastRound {
        /// Lichess round ID.
        #[serde(rename = "roundId")]
        round_id: String,
    },
    /// Open a copy of the exact game the player saw.
    OpenBroadcastGame {
        /// Round edition from the load response.
        snapshot: String,
        /// Zero-based index before filtering.
        index: usize,
        /// Start at the matched position instead of the latest move.
        repertoire: bool,
    },
    /// Append a game or the entire round to a registered collection.
    SaveBroadcastGames {
        /// Round edition from the load response.
        snapshot: String,
        /// Zero-based index before filtering, or null for the whole round.
        #[ts(inline)]
        index: BroadcastSelection,
        /// Personal collection chosen in Files.
        path: PathBuf,
    },
}

/// Saving the entire round requires an explicit null, never a missing index.
#[derive(Clone, Copy, Deserialize, TS)]
#[serde(untagged)]
pub enum BroadcastSelection {
    /// One board at its index in the snapshot.
    Game(usize),
    /// The full snapshot.
    Round,
}

/// A tournament and its latest broadcast round.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastEvent {
    id: String,
    name: String,
    location: String,
    time_control: String,
    round: BroadcastRound,
}

/// A started round and its scheduled UTC start in milliseconds.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastRound {
    id: String,
    name: String,
    live: bool,
    #[ts(type = "number | null")]
    starts_at: Option<i64>,
}

/// A single board in the displayed round.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastGame {
    white: String,
    black: String,
    white_elo: String,
    black_elo: String,
    white_clock: String,
    black_clock: String,
    fen: String,
    turn: Side,
    last_move: Option<MoveSquares>,
    result: String,
    opening: String,
    eco: String,
    repertoire: Option<String>,
    /// Whether Lichess marks a player as an engine, with the title BOT.
    engine: bool,
}

impl From<zobrist_online::BroadcastRound> for BroadcastRound {
    fn from(round: zobrist_online::BroadcastRound) -> Self {
        Self {
            id: round.id,
            name: round.name,
            live: round.live,
            starts_at: round.starts_at,
        }
    }
}

fn unavailable(error: FetchError) -> String {
    match error {
        FetchError::InvalidGame | FetchError::UnsupportedVariant | FetchError::Unfinished => {
            "This round has no readable standard games."
        }
        FetchError::RateLimited => "Lichess is busy. Wait a minute before trying again.",
        FetchError::NotFound | FetchError::InvalidLink => "This broadcast is no longer available.",
        FetchError::TooLarge => "This broadcast is too large to load.",
        FetchError::Unavailable | FetchError::Unauthorized => {
            "Could not load broadcasts from Lichess."
        }
    }
    .to_owned()
}

fn reply<T: Default>(result: Result<T, impl std::fmt::Display>) -> (T, Option<String>) {
    match result {
        Ok(value) => (value, None),
        Err(error) => (T::default(), Some(error.to_string())),
    }
}

impl BroadcastRequest {
    /// Runs on the desktop's blocking worker with no board locked during network or disk access.
    pub fn answer(
        self,
        session: &SharedGames,
        directory: &Path,
        write: Option<&RunningWrite>,
    ) -> Response {
        match self {
            Self::ListBroadcasts => {
                let (events, error) =
                    reply(zobrist_online::broadcast_events().map_err(unavailable));
                Response::ListBroadcasts {
                    events: events
                        .into_iter()
                        .map(|event| BroadcastEvent {
                            id: event.id,
                            name: event.name,
                            location: event.location,
                            time_control: event.time_control,
                            round: event.round.into(),
                        })
                        .collect(),
                    error,
                }
            }
            Self::ListBroadcastRounds { event_id } => {
                let (rounds, error) =
                    reply(zobrist_online::broadcast_rounds(&event_id).map_err(unavailable));
                Response::ListBroadcastRounds {
                    rounds: rounds.into_iter().map(Into::into).collect(),
                    error,
                }
            }
            Self::LoadBroadcastRound { round_id } => {
                match zobrist_online::broadcast_games(&round_id) {
                    Ok(games) => session.broadcast_round(directory, round_id, games),
                    Err(error) => Response::LoadBroadcastRound {
                        snapshot: String::new(),
                        games: Vec::new(),
                        error: Some(unavailable(error)),
                    },
                }
            }
            Self::OpenBroadcastGame {
                snapshot,
                index,
                repertoire,
            } => {
                let (opened, error) = reply(
                    session
                        .open_broadcast(&snapshot, index, repertoire)
                        .map(Some),
                );
                Response::OpenBroadcastGame { opened, error }
            }
            Self::SaveBroadcastGames {
                snapshot,
                index,
                path,
            } => {
                let (report, error) =
                    reply(session.save_broadcast(directory, &snapshot, index, &path, write));
                Response::SaveBroadcastGames {
                    saved: report.added,
                    skipped: report.skipped,
                    error,
                }
            }
        }
    }
}

#[derive(PartialEq, Eq)]
struct Board {
    game: Game,
    matched: Option<usize>,
}

struct Snapshot {
    key: String,
    boards: Arc<[Board]>,
}

struct Round {
    id: String,
    latest: Snapshot,
    previous: Option<Snapshot>,
}

#[derive(Default)]
pub(super) struct Broadcasts {
    revision: usize,
    rounds: VecDeque<Round>,
}

impl Broadcasts {
    fn remember(&mut self, id: String, boards: Vec<Board>) -> String {
        let last = self
            .rounds
            .iter()
            .position(|round| round.id == id)
            .and_then(|index| self.rounds.remove(index));
        if let Some(round) = last.as_ref()
            && round.latest.boards.as_ref() == boards
        {
            let key = round.latest.key.clone();
            self.rounds.extend(last);
            return key;
        }
        self.revision = self.revision.strict_add(1);
        let key = self.revision.to_string();
        self.rounds.push_back(Round {
            id,
            latest: Snapshot {
                key: key.clone(),
                boards: boards.into(),
            },
            previous: last.map(|round| round.latest),
        });
        if self.rounds.len() > 12 {
            self.rounds.pop_front();
        }
        key
    }
}

const EXPIRED: &str = "This round has changed. Reload it and try again.";

impl SharedGames {
    fn broadcast_round(&self, directory: &Path, id: String, games: Vec<Game>) -> Response {
        let known = known_positions(directory, &games).unwrap_or_default();
        let (boards, games) = games
            .into_iter()
            .map(|game| Board::preview(game, &known))
            .unzip();
        let snapshot = self
            .broadcasts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remember(id, boards);
        Response::LoadBroadcastRound {
            snapshot,
            games,
            error: None,
        }
    }

    fn broadcast_boards(&self, key: &str) -> io::Result<Arc<[Board]>> {
        self.broadcasts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .rounds
            .iter()
            .flat_map(|round| std::iter::once(&round.latest).chain(&round.previous))
            .find(|snapshot| snapshot.key == key)
            .map(|snapshot| Arc::clone(&snapshot.boards))
            .ok_or_else(|| io::Error::other(EXPIRED))
    }

    fn open_broadcast(&self, key: &str, index: usize, repertoire: bool) -> io::Result<OpenedGame> {
        let boards = self.broadcast_boards(key)?;
        let board = boards.get(index).ok_or_else(|| io::Error::other(EXPIRED))?;
        let ply = if repertoire {
            board
                .matched
                .ok_or_else(|| io::Error::other("This game has no repertoire match."))?
        } else {
            board.game.counts().main_line_moves
        };
        let mut editor = GameEditor::new(board.game.clone());
        editor
            .go_to(Place(vec![0; ply]))
            .map_err(|_| io::Error::other(EXPIRED))?;
        let open = OpenGame::new(editor, GameSource::copy_of(&board.game));
        let picture = open.picture();
        let game = self.games.blocking_lock().insert(open);
        Ok(OpenedGame {
            game,
            picture,
            problem: None,
        })
    }

    fn save_broadcast(
        &self,
        directory: &Path,
        key: &str,
        index: BroadcastSelection,
        path: &Path,
        write: Option<&RunningWrite>,
    ) -> io::Result<AddedGames> {
        let boards = self.broadcast_boards(key)?;
        let selected = match index {
            BroadcastSelection::Game(number) => std::slice::from_ref(
                boards
                    .get(number)
                    .ok_or_else(|| io::Error::other(EXPIRED))?,
            ),
            BroadcastSelection::Round => boards.as_ref(),
        };
        let task = write.ok_or(io::ErrorKind::Interrupted)?.permission();
        let mut batch = PgnBatch::for_task(task)?;
        for board in selected {
            batch.push_game(&board.game)?;
        }
        let _save = self.one_save.blocking_lock();
        let _registration = lock_collection(directory, "databases.lock")?;
        check_destination(directory, path)?;
        let identity = open_database(path)?.file_identity()?;
        batch.add_new_to_database(path, Some(identity), EVENT_GAME, |_| Ok(()))
    }
}

const EVENT_GAME: GameKey = GameKey(&[("GameURL", |address| Some(address.into()))]);

const FIRST_REPERTOIRE_PLY: usize = 10;

fn known_positions(directory: &Path, games: &[Game]) -> io::Result<HashSet<Chess>> {
    let cards = library::read(directory)?;
    let mut known = HashSet::new();
    if cards.is_empty() {
        return Ok(known);
    }
    let registered = paths(&directory.join("databases.json"))?;
    let sources = cards
        .iter()
        .filter(|(path, _)| registered.contains(*path))
        .map(|(path, card)| (path, card.repertoire_sides()))
        .filter(|(_, sides)| !sides.is_empty());
    let targets = std::cell::LazyCell::new(|| {
        games
            .iter()
            .flat_map(|game| {
                game.steps()
                    .skip(FIRST_REPERTOIRE_PLY - 1)
                    .map(|step| step.position_after())
            })
            .collect::<HashSet<_>>()
    });
    for (rank, (path, sides)) in sources.enumerate() {
        let Ok(source) = open_source(path, rank) else {
            continue;
        };
        let positions = targets
            .iter()
            .filter(|position| sides.contains(&position.turn()));
        if let Ok(matches) = source.repertoire_positions(positions) {
            known.extend(matches.cloned());
        }
    }
    Ok(known)
}

impl Board {
    fn preview(game: Game, known: &HashSet<Chess>) -> (Self, BroadcastGame) {
        let tag = |name| game.tag(name).unwrap_or_default().to_owned();
        let mut white_clock = String::new();
        let mut black_clock = String::new();
        let mut position = game.start_position().clone();
        let mut last_move = None;
        let mut matched = None;
        for (index, step) in game.steps().enumerate() {
            let before = step.position_before();
            let side = before.turn();
            last_move = match step.node().played() {
                Move::Legal(played) => MoveSquares::from_move(played, side),
                Move::Null => None,
            };
            let mut readings = MoveReadings::default();
            for comment in step.node().comments_after() {
                let _text = readings.read_comment(comment);
            }
            if let Some(clock) = readings.clock {
                match side {
                    Color::White => white_clock = clock,
                    Color::Black => black_clock = clock,
                }
            }
            position = step.position_after();
            if index + 1 >= FIRST_REPERTOIRE_PLY && known.contains(&position) {
                matched = Some((
                    index + 1,
                    format!("{}{}", move_number(before), step.notation()),
                ));
            }
        }
        let (matched, repertoire) = matched.unzip();
        let preview = BroadcastGame {
            white: tag("White"),
            black: tag("Black"),
            white_elo: tag("WhiteElo"),
            black_elo: tag("BlackElo"),
            white_clock,
            black_clock,
            turn: position.turn().into(),
            last_move,
            fen: Fen::from_position(&position, EnPassantMode::Legal).to_string(),
            result: game.result().to_string(),
            opening: tag("Opening"),
            eco: tag("ECO"),
            repertoire,
            engine: tag("WhiteTitle") == "BOT" || tag("BlackTitle") == "BOT",
        };
        (Self { game, matched }, preview)
    }
}

#[cfg(test)]
mod tests;
