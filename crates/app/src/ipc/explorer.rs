//! Lichess opening statistics for a single revision of an open board.

use std::path::Path;

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, EnPassantMode, Position, fen::Fen, san::SanPlus, uci::UciMove};
use ts_rs::TS;
use zobrist_core::game::{Game, Move};
use zobrist_online::{
    ExplorerFilters, ExplorerGameId, ExplorerResult, ExplorerSource, ExplorerStats, FetchError,
};

use super::{
    GameEditor, GameSource, Games, OpenGame, OpenGameLinkAnswer, Place, SharedGames,
    accounts::explorer_token, database_games::Continuation,
};

#[derive(Clone, Copy, Deserialize, TS)]
enum ExplorerDatabase {
    Masters,
    Online,
}

#[derive(Deserialize, TS)]
struct ExplorerBoard {
    game: usize,
    revision: usize,
    source: ExplorerDatabase,
}

/// A lookup always takes its position from the named board.
#[derive(Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(rename = "ExplorerQuery")]
pub(super) struct ExplorerFields {
    #[serde(flatten)]
    board: ExplorerBoard,
    #[ts(optional)]
    since: Option<u16>,
    #[ts(optional)]
    until: Option<u16>,
    #[ts(optional)]
    #[serde(rename = "sinceMonth")]
    since_month: Option<u8>,
    #[ts(optional)]
    #[serde(rename = "untilMonth")]
    until_month: Option<u8>,
    #[ts(
        optional,
        type = "Array<'ultraBullet' | 'bullet' | 'blitz' | 'rapid' | 'classical' | 'correspondence'>"
    )]
    speeds: Option<Vec<String>>,
    #[ts(
        optional,
        type = "Array<0 | 1000 | 1200 | 1400 | 1600 | 1800 | 2000 | 2200 | 2500>"
    )]
    ratings: Option<Vec<u16>>,
}

/// A board and the provider filters valid for its source.
#[derive(Deserialize)]
#[serde(try_from = "ExplorerFields")]
pub struct ExplorerQuery {
    board: ExplorerBoard,
    filters: ExplorerFilters,
}

impl TryFrom<ExplorerFields> for ExplorerQuery {
    type Error = &'static str;

    fn try_from(fields: ExplorerFields) -> Result<Self, Self::Error> {
        let filters = ExplorerFilters::new(
            fields.board.source(),
            fields.since,
            fields.until,
            fields.speeds.as_deref(),
            fields.ratings.as_deref(),
        )
        .and_then(|filters| filters.with_months(fields.since_month, fields.until_month))
        .ok_or("Invalid filters for this Lichess database.")?;
        Ok(Self {
            board: fields.board,
            filters,
        })
    }
}

struct SelectedId(ExplorerGameId);

impl<'de> Deserialize<'de> for SelectedId {
    fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        String::deserialize(input)?
            .parse()
            .map(Self)
            .map_err(serde::de::Error::custom)
    }
}

struct FrozenPosition(Chess);

impl<'de> Deserialize<'de> for FrozenPosition {
    fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        super::database_games::parse_position(&String::deserialize(input)?)
            .map(Self)
            .ok_or_else(|| serde::de::Error::custom("Invalid replay position."))
    }
}

/// A single selected example at a specific board revision.
#[derive(Deserialize, TS)]
pub struct ExplorerTarget {
    #[serde(flatten)]
    board: ExplorerBoard,
    #[ts(type = "string")]
    id: SelectedId,
    /// Previous and Next replay locally at the first example's position.
    #[ts(optional, type = "string")]
    #[serde(rename = "positionFen")]
    position_fen: Option<FrozenPosition>,
}

/// Metadata for a sampled game with a verified continuation.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct ExplorerExample {
    id: String,
    san: String,
    white: String,
    black: String,
    result: String,
    date: String,
    event: String,
    recent: bool,
}

/// Exact outcome counts for a position or one continuation.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct ExplorerCounts {
    #[ts(type = "number")]
    pub(super) games: u64,
    #[ts(type = "number")]
    pub(super) white: u64,
    #[ts(type = "number")]
    pub(super) draws: u64,
    #[ts(type = "number")]
    pub(super) black: u64,
}

impl From<ExplorerStats> for ExplorerCounts {
    fn from(
        ExplorerStats {
            white,
            draws,
            black,
        }: ExplorerStats,
    ) -> Self {
        Self {
            games: white + draws + black,
            white,
            draws,
            black,
        }
    }
}

/// A verified move and its game counts.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct ExplorerMove {
    pub(super) san: String,
    pub(super) play: Continuation,
    pub(super) counts: ExplorerCounts,
}

/// The ranked continuations or a message for the requesting tile.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum ExplorerAnswer {
    /// Position totals include games outside the displayed moves.
    Found {
        /// Wins and draws for the whole position.
        counts: ExplorerCounts,
        /// The most frequently played moves.
        moves: Vec<ExplorerMove>,
        /// Selected examples, never a full result set.
        games: Vec<ExplorerExample>,
    },
    /// Only the player can go on, by signing in to Lichess.
    SignInNeeded {
        /// Lichess no longer accepts the connection saved on this device.
        expired: bool,
    },
    /// The account, position or service is unavailable.
    Refused {
        /// A message without any credentials.
        reason: String,
    },
}

const CHANGED: &str = "The board position has changed.";
const CONNECT: &str = "Connect Lichess in User to use the opening explorer.";
const UNAVAILABLE: &str =
    "The Lichess opening explorer is busy or unavailable. Check your connection and try again.";

impl ExplorerBoard {
    fn source(&self) -> ExplorerSource {
        match self.source {
            ExplorerDatabase::Masters => ExplorerSource::Masters,
            ExplorerDatabase::Online => ExplorerSource::Online,
        }
    }

    fn position(&self, games: &Games) -> Option<Chess> {
        games
            .open_games
            .get(&self.game)
            .filter(|open| open.position.revision == self.revision)
            .map(|open| open.editor.position().clone())
    }

    fn start(
        &self,
        games: &SharedGames,
        directory: &Path,
        frozen: Option<FrozenPosition>,
    ) -> Result<(Chess, Option<String>), &'static str> {
        let position = match frozen {
            Some(FrozenPosition(position)) => position,
            None => self.position(&games.games.blocking_lock()).ok_or(CHANGED)?,
        };
        let token = explorer_token(directory)
            .map_err(|_| "Could not read the Lichess account. Check User.")?;
        Ok((position, token))
    }
}

const ACCOUNT_CHANGED: &str = "The connected Lichess account changed. Check User.";

impl ExplorerTarget {
    pub(super) fn open(
        self,
        games: &SharedGames,
        directory: &Path,
        fetch: impl FnOnce(ExplorerSource, &ExplorerGameId, &str) -> Result<Game, FetchError>,
    ) -> OpenGameLinkAnswer {
        let refused = |reason: &str| OpenGameLinkAnswer::Refused {
            reason: reason.to_owned(),
        };
        let frozen = self.position_fen.is_some();
        let (position, token) = match self.board.start(games, directory, self.position_fen) {
            Ok((position, Some(token))) => (position, token),
            Ok((_, None)) => return refused(CONNECT),
            Err(reason) => return refused(reason),
        };
        let game = match fetch(self.board.source(), &self.id.0, &token) {
            Ok(game) => game,
            Err(error) => return refused(&error.to_string()),
        };
        let Some(ply) = game
            .steps()
            .position(|step| step.position_before() == &position)
        else {
            return refused("The game does not continue from this position.");
        };
        let source = GameSource::copy_of(&game);
        let mut editor = GameEditor::new(game);
        if editor.go_to(Place(vec![0; ply])).is_err() {
            return refused(UNAVAILABLE);
        }
        let open = OpenGame::new(editor, source);
        let picture = Box::new(open.picture());
        if explorer_token(directory).ok().flatten().as_ref() != Some(&token) {
            return refused(ACCOUNT_CHANGED);
        }
        let mut current = games.games.blocking_lock();
        if !frozen && self.board.position(&current).is_none() {
            return refused(CHANGED);
        }
        OpenGameLinkAnswer::Opened {
            game: current.insert(open),
            picture,
        }
    }
}

impl ExplorerQuery {
    pub(super) fn lookup(
        self,
        games: &SharedGames,
        directory: &Path,
        fetch: impl FnOnce(ExplorerFilters, &str, &str) -> Result<ExplorerResult, FetchError>,
    ) -> ExplorerAnswer {
        let refused = |reason: &str| ExplorerAnswer::Refused {
            reason: reason.to_owned(),
        };
        let (position, token) = match self.board.start(games, directory, None) {
            Ok((position, Some(token))) => (position, token),
            Ok((_, None)) => return ExplorerAnswer::SignInNeeded { expired: false },
            Err(reason) => return refused(reason),
        };
        let fen = Fen::from_position(&position, EnPassantMode::Legal).to_string();
        let result = fetch(self.filters, &fen, &token);
        if self.board.position(&games.games.blocking_lock()).is_none() {
            return refused(CHANGED);
        }
        if explorer_token(directory).ok().flatten().as_ref() != Some(&token) {
            return refused(ACCOUNT_CHANGED);
        }
        match result {
            Ok(result) => continuations(&position, result).unwrap_or_else(|| refused(UNAVAILABLE)),
            Err(FetchError::Unauthorized) => ExplorerAnswer::SignInNeeded { expired: true },
            Err(error @ FetchError::RateLimited) => refused(&error.to_string()),
            Err(_) => refused(UNAVAILABLE),
        }
    }
}

fn continuations(position: &Chess, result: ExplorerResult) -> Option<ExplorerAnswer> {
    let mut moves = Vec::new();
    for row in result.moves {
        let legal = row.uci.parse::<UciMove>().ok()?.to_move(position).ok()?;
        let play = Continuation::from_move(Move::Legal(legal), position.turn())?;
        if moves.iter().any(|entry: &ExplorerMove| entry.play == play) {
            return None;
        }
        moves.push(ExplorerMove {
            san: SanPlus::from_move(position.clone(), legal).to_string(),
            play,
            counts: row.stats.into(),
        });
    }
    let games = result
        .games
        .into_iter()
        .filter_map(|row| {
            let legal = row.uci.parse::<UciMove>().ok()?.to_move(position).ok()?;
            Some(ExplorerExample {
                id: row.id,
                san: SanPlus::from_move(position.clone(), legal).to_string(),
                white: row.white,
                black: row.black,
                result: row.result.to_owned(),
                event: row.event,
                date: row.date,
                recent: row.recent,
            })
        })
        .collect();
    Some(ExplorerAnswer::Found {
        games,
        counts: result.stats.into(),
        moves,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::{AccountRequest, DesktopRequest, Request, Response};
    use serde_json::json;
    use std::{fs, io};

    fn fixture(uci: &str) -> ExplorerResult {
        ExplorerResult {
            games: vec![zobrist_online::ExplorerGame {
                id: "Ab12Cd34".to_owned(),
                uci: uci.to_owned(),
                white: "Ada".to_owned(),
                black: "Ben".to_owned(),
                result: "1-0",
                date: "2020".to_owned(),
                event: "rapid".to_owned(),
                recent: true,
            }],
            stats: ExplorerStats {
                white: 7,
                draws: 2,
                black: 4,
            },
            moves: vec![zobrist_online::ExplorerMove {
                uci: uci.to_owned(),
                stats: ExplorerStats {
                    white: 3,
                    draws: 1,
                    black: 2,
                },
            }],
        }
    }

    #[test]
    fn explorer_rejects_bad_filters_and_ids_before_account_or_network_access() {
        for fields in [
            json!({"source":"Online","speed":"fast"}),
            json!({"source":"Online","rating":2300}),
            json!({"source":"Masters","speed":"rapid"}),
            json!({"source":"Masters","rating":0}),
            json!({"source":"Masters","since":2024,"until":2023}),
            json!({"source":"Online","since":0}),
            json!({"source":"Online","until":10000}),
            json!({"source":"Online","speeds":["rapid","fast"]}),
            json!({"source":"Online","ratings":[0,2300]}),
            json!({"source":"Online","ratings":[]}),
            json!({"source":"Online","speeds":[]}),
            json!({"source":"Online","speeds":["rapid","rapid"]}),
            json!({"source":"Online","ratings":[1000,1000]}),
            json!({"source":"Masters","speeds":["rapid"]}),
            json!({"source":"Masters","ratings":[0]}),
            json!({"source":"Masters","since":2022,"sinceMonth":3}),
            json!({"source":"Online","sinceMonth":10}),
            json!({"source":"Online","until":2022,"untilMonth":13}),
            json!({"source":"Online","since":2022,"sinceMonth":0}),
            json!({"source":"Online","since":2022,"sinceMonth":8,"until":2022,"untilMonth":7}),
        ] {
            let mut query = fields;
            query["game"] = json!(1);
            query["revision"] = json!(0);
            query["type"] = json!("LookupExplorer");
            assert!(
                serde_json::from_value::<DesktopRequest>(query.clone()).is_err(),
                "{query}"
            );
        }
        let target = json!({"type":"OpenExplorerGame","game":1,"revision":0,"id":"../other","source":"Masters"});
        assert!(serde_json::from_value::<DesktopRequest>(target).is_err());
    }

    #[test]
    fn explorer_accepts_months_and_multiple_online_groups_together() {
        let query = json!({
            "type":"LookupExplorer", "game":1, "revision":0, "source":"Online",
            "since":2022, "sinceMonth":6, "until":2022, "untilMonth":6,
            "speeds":["blitz","rapid"], "ratings":[0,2200,2500]
        });
        assert!(serde_json::from_value::<DesktopRequest>(query).is_ok());
    }

    #[test]
    fn explorer_rejects_invalid_replay_positions_at_the_ipc_boundary() {
        for fen in ["garbage", "8/8/8/8/8/8/8/8 w - - 0 1"] {
            let target = json!({
                "type":"OpenExplorerGame","game":1,"revision":0,"source":"Masters",
                "id":"Master01","positionFen":fen
            });
            assert!(
                serde_json::from_value::<DesktopRequest>(target).is_err(),
                "{fen}"
            );
        }
    }

    #[test]
    fn explorer_lookup_reads_only_the_connected_grant_and_plays_a_verified_move() -> io::Result<()>
    {
        let directory =
            std::env::temp_dir().join(format!("zobrist-explorer-{}", std::process::id()));
        fs::create_dir(&directory)?;
        let accounts = directory.join("accounts.json");
        let games = SharedGames::default();
        let _opened = games.games.blocking_lock().answer(Request::NewGame);
        let query = || {
            let request: DesktopRequest = serde_json::from_value(json!({
                "type":"LookupExplorer", "game":1, "revision":0, "source":"Online"
            }))
            .unwrap();
            let DesktopRequest::Account(AccountRequest::LookupExplorer(query)) = request else {
                unreachable!()
            };
            query
        };
        let refused = |reason: &str| ExplorerAnswer::Refused {
            reason: reason.to_owned(),
        };
        assert_eq!(
            query().lookup(&games, &directory, |_, _, _| unreachable!()),
            ExplorerAnswer::SignInNeeded { expired: false }
        );
        let grant = br#"{"lichess":{"id":"rook","username":"Rook","token":"fixture-only"}}"#;
        fs::write(&accounts, grant)?;
        for (error, answer) in [
            (
                FetchError::RateLimited,
                refused("Too many requests. Try again later."),
            ),
            (
                FetchError::Unauthorized,
                ExplorerAnswer::SignInNeeded { expired: true },
            ),
        ] {
            assert_eq!(
                query().lookup(&games, &directory, |_, _, _| Err(error)),
                answer
            );
        }
        let answer = query().lookup(&games, &directory, |filters, fen, token| {
            assert_eq!(
                filters,
                ExplorerFilters::new(ExplorerSource::Online, None, None, None, None).unwrap()
            );
            assert_eq!(
                fen,
                "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
            );
            assert_eq!(token, "fixture-only");
            Ok(fixture("e2e4"))
        });
        let result = serde_json::to_value(Response::LookupExplorer { answer })?;
        assert_eq!(
            result,
            json!({
                "type":"LookupExplorer",
                "answer":{"type":"Found","counts":{"games":13,"white":7,"draws":2,"black":4},
                "games":[{"id":"Ab12Cd34","san":"e4","white":"Ada","black":"Ben","result":"1-0","date":"2020","event":"rapid","recent":true}],
                "moves":[{"san":"e4","play":{"from":"e2","to":"e4","promotion":null},
                "counts":{"games":6,"white":3,"draws":1,"black":2}}]}
            })
        );
        let disconnected = query().lookup(&games, &directory, |_, _, _| {
            fs::write(&accounts, b"{}").unwrap();
            Ok(fixture("d2d4"))
        });
        assert_eq!(
            disconnected,
            refused("The connected Lichess account changed. Check User.")
        );
        fs::write(&accounts, grant)?;
        let mut play = result["answer"]["moves"][0]["play"].clone();
        play["type"] = json!("PlayMove");
        play["game"] = json!(1);
        let play = serde_json::from_value(play)?;
        let stale = query().lookup(&games, &directory, |_, _, _| {
            let moved = games.games.blocking_lock().answer(play);
            assert_eq!(
                serde_json::to_value(moved).unwrap()["picture"]["place"],
                json!([0])
            );
            Ok(fixture("d2d4"))
        });
        assert_eq!(stale, refused("The board position has changed."));
        assert_eq!(
            query().lookup(&games, &directory, |_, _, _| unreachable!()),
            refused("The board position has changed.")
        );
        fs::remove_dir_all(directory)
    }

    #[test]
    fn explorer_opens_the_first_matching_position_and_rejects_stale_or_missing_games()
    -> io::Result<()> {
        let directory =
            std::env::temp_dir().join(format!("zobrist-examples-{}", std::process::id()));
        fs::create_dir(&directory)?;
        fs::write(
            directory.join("accounts.json"),
            br#"{"lichess":{"id":"rook","username":"Rook","token":"fixture-only"}}"#,
        )?;
        let games = SharedGames::default();
        let start = games
            .games
            .blocking_lock()
            .open_pgn("1. e4 e5 *")
            .0
            .unwrap();
        let navigate = |place| {
            games.games.blocking_lock().answer(Request::GoTo {
                game: start.game,
                place,
            })
        };
        let board = serde_json::to_value(navigate(vec![0]))?;
        let target = || {
            let request: DesktopRequest = serde_json::from_value(json!({
                "type":"OpenExplorerGame","game":start.game,
                "revision":board["picture"]["revision"],"source":"Masters","id":"Master01"
            }))
            .unwrap();
            let DesktopRequest::Account(AccountRequest::OpenExplorerGame(target)) = request else {
                unreachable!()
            };
            target
        };
        let fetch = |text: &str| {
            let mut reader = Games::default();
            let opened = reader.open_pgn(text).0.unwrap();
            Ok(reader.open_games[&opened.game].editor.game().clone())
        };
        let missing = target().open(&games, &directory, |_, _, _| fetch("1. d4 d5 1-0"));
        assert_eq!(
            serde_json::to_value(missing)?,
            json!({"type":"Refused","reason":"The game does not continue from this position."})
        );
        let answer = target().open(&games, &directory, |source, id, token| {
            assert_eq!(source, ExplorerSource::Masters);
            assert_eq!(id.as_ref(), "Master01");
            assert_eq!(token, "fixture-only");
            fetch("1. e4 Nf6 2. Nf3 Ng8 3. Ng1 e5 1-0")
        });
        let result = serde_json::to_value(answer)?;
        assert_eq!(result["type"], "Opened");
        assert_eq!(result["picture"]["place"], json!([0]));
        assert_eq!(result["picture"]["fen"], board["picture"]["fen"]);
        let stale = target().open(&games, &directory, |_, _, _| {
            drop(navigate(vec![0, 0]));
            fetch("1. e4 e5 1-0")
        });
        assert_eq!(
            serde_json::to_value(stale)?,
            json!({"type":"Refused","reason":"The board position has changed."})
        );
        assert_eq!(games.games.blocking_lock().open_games.len(), 2);
        let frozen: ExplorerTarget = serde_json::from_value(json!({
            "game":start.game, "revision":board["picture"]["revision"],
            "source":"Online","id":"OnLine01","positionFen":board["picture"]["fen"]
        }))?;
        let next = frozen.open(&games, &directory, |_, _, _| fetch("1. e4 c5 0-1"));
        assert_eq!(serde_json::to_value(next)?["picture"]["place"], json!([0]));
        fs::remove_dir_all(directory)
    }

    #[test]
    fn explorer_click_cannot_play_a_still_legal_move_after_navigation() {
        let mut games = crate::ipc::Games::default();
        let opened = games.open_pgn("1. e4 e5 *").0.unwrap();
        let result =
            serde_json::to_value(continuations(&Chess::default(), fixture("d2d4"))).unwrap();
        let mut click = result["moves"][0]["play"].clone();
        click["type"] = json!("PlayMove");
        click["game"] = json!(opened.game);
        click["revision"] = json!(opened.picture.revision);

        // Rust has navigated, but the view still shows the initial position's d4.
        let pending = games.answer(Request::GoTo {
            game: opened.game,
            place: vec![0, 0],
        });
        let after_e5 = serde_json::to_value(pending).unwrap();
        assert_eq!(after_e5["picture"]["place"], json!([0, 0]));
        let answer = games.answer(serde_json::from_value(click.clone()).unwrap());
        let refused = serde_json::to_value(answer).unwrap();
        assert_eq!(refused["picture"]["place"], json!([0, 0]));
        assert_eq!(refused["picture"], after_e5["picture"]);

        click["revision"] = after_e5["picture"]["revision"].clone();
        let accepted = games.answer(serde_json::from_value(click).unwrap());
        assert_eq!(
            serde_json::to_value(accepted).unwrap()["picture"]["place"],
            json!([0, 0, 0])
        );
    }

    #[test]
    fn explorer_uses_board_coordinates_for_castles_and_underpromotions() {
        let position = "4k3/P7/8/8/8/8/8/4K2R w K - 0 1"
            .parse::<Fen>()
            .unwrap()
            .into_position(shakmaty::CastlingMode::Standard)
            .unwrap();
        for (uci, san, play) in [
            (
                "e1h1",
                "O-O",
                json!({"from":"e1","to":"g1","promotion":null}),
            ),
            (
                "a7a8n",
                "a8=N",
                json!({"from":"a7","to":"a8","promotion":"knight"}),
            ),
        ] {
            let result = serde_json::to_value(continuations(&position, fixture(uci))).unwrap();
            assert_eq!(result["moves"][0]["san"], san);
            assert_eq!(result["moves"][0]["play"], play);
        }
    }

    #[test]
    fn explorer_rejects_illegal_and_duplicate_moves() {
        let position = Chess::default();
        assert_eq!(continuations(&position, fixture("e2e5")), None);
        let mut reply = fixture("e2e4");
        reply.moves.extend(fixture("e2e4").moves);
        assert_eq!(continuations(&position, reply), None);
    }
}
