//! Fetch games, opening statistics and endgame tablebase results from Lichess,
//! public games from Chess.com, and stored evaluations from Lichess and `ChessDB`. Hold a
//! conversation with a language model of the player's choice.

mod account;
mod assistant;
mod broadcasts;
mod chess_com;
mod cloud;
mod explorer;
mod player;
mod studies;
mod tablebase;

pub use account::{
    LichessGrant, LichessSignIn, SignInControl, SignInError, SignInOutcome, WITHDRAW_MANUALLY,
    revoke_grant,
};
pub use assistant::{
    AnsweredQuestion, ApiKey, AssistantError, AssistantInput, AssistantLookup, AssistantModel,
    AssistantProvider, AssistantQuestion, AssistantTool, AssistantUsage, ask_assistant,
    list_assistant_models,
};
pub use broadcasts::{
    BroadcastEvent, BroadcastRound, broadcast_events, broadcast_games, broadcast_rounds,
};
pub use chess_com::{CHESS_COM_GAME, chess_com_games_for_import, chess_com_username};
pub use cloud::{CloudEvaluation, CloudProvider, CloudScore, lookup_cloud};
pub use explorer::{
    ExplorerFilters, ExplorerGame, ExplorerGameId, ExplorerMove, ExplorerResult, ExplorerSource,
    ExplorerStats, fetch_explorer_game, lookup_explorer,
};
pub use player::{
    LICHESS_GAME, PlayerExportError, download_player_games, download_player_games_for_task,
    download_player_games_with_history, player_games_for_import,
};
pub use studies::{RECONNECT_STUDIES, Study, chapter_study, download_study, list_studies};
pub use tablebase::{
    TablebaseDistance, TablebaseError, TablebaseMove, TablebaseOutcome, TablebaseResult,
    fetch_table, lookup_tablebase,
};

use std::fmt;
use std::io::Read as _;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use reqwest::blocking::{Client, Response};
use reqwest::header::{ACCEPT, HeaderValue, RETRY_AFTER};
use reqwest::{StatusCode, Url};
use zobrist_core::game::Game;
use zobrist_core::pgn::{self, Entry};

const MAX_RESPONSE_BYTES: u64 = 1 << 20;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MIN_COOLDOWN: Duration = Duration::from_secs(60);

// Hold the lock through the response body so all tabs share one request at a time.
static COOLDOWN: Mutex<Option<(Instant, Duration)>> = Mutex::new(None);
// ChessDB and Chess.com are other sites. A pause at one site must not stop requests to another.
static CHESSDB_COOLDOWN: Mutex<Option<(Instant, Duration)>> = Mutex::new(None);
static CHESS_COM_COOLDOWN: Mutex<Option<(Instant, Duration)>> = Mutex::new(None);
// A table takes long to arrive, and a lookup must not wait for it.
static TABLES_COOLDOWN: Mutex<Option<(Instant, Duration)>> = Mutex::new(None);

/// Why a public game could not be opened.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FetchError {
    /// The submitted link does not identify a public Lichess game.
    InvalidLink,
    /// The site rejected the saved grant.
    Unauthorized,
    /// The site returned HTTP 404.
    NotFound,
    /// The site asked this process to pause requests.
    RateLimited,
    /// The site refused the request or the connection failed.
    Unavailable,
    /// The export exceeded the maximum response size.
    TooLarge,
    /// The export did not contain exactly one complete game.
    InvalidGame,
    /// The game uses a chess variant.
    UnsupportedVariant,
    /// The move text has no final result.
    Unfinished,
}

impl fmt::Display for FetchError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidLink => "Enter a public Lichess game link.",
            Self::Unauthorized => "Reconnect Lichess in User to use the opening explorer.",
            Self::NotFound => "Game not found.",
            Self::RateLimited => "Too many requests. Try again later.",
            Self::Unavailable => "Could not download the game.",
            Self::TooLarge => "The game export is too large.",
            Self::InvalidGame => "The export does not contain one complete game.",
            Self::UnsupportedVariant => "Only standard chess games can be opened.",
            Self::Unfinished => "This game has no final result.",
        })
    }
}

impl std::error::Error for FetchError {}

impl From<FetchError> for std::io::Error {
    fn from(error: FetchError) -> Self {
        Self::other(error)
    }
}

fn game_id(link: &str) -> Result<&str, FetchError> {
    let path = link
        .strip_prefix("https://lichess.org/")
        .ok_or(FetchError::InvalidLink)?;
    let path = match path.split_once('#') {
        Some((path, fragment))
            if !fragment.is_empty() && fragment.bytes().all(|b| b.is_ascii_digit()) =>
        {
            path
        }
        Some(_) => return Err(FetchError::InvalidLink),
        None => path,
    };
    let id = path
        .strip_suffix("/white")
        .or_else(|| path.strip_suffix("/black"))
        .unwrap_or(path);
    if valid_id(id) {
        Ok(id)
    } else {
        Err(FetchError::InvalidLink)
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

/// Download the PGN export and return its single finished standard game.
pub fn fetch_game(link: &str) -> Result<Game, FetchError> {
    let id = game_id(link)?;
    let bytes = request(
        Endpoint::Export(&format!("/game/export/{id}")),
        "application/x-chess-pgn",
        Some(REQUEST_TIMEOUT),
        read_response,
    )?;
    parse_export(&bytes)
}

fn read_response(response: Response) -> Result<Vec<u8>, FetchError> {
    read_bounded(response, MAX_RESPONSE_BYTES)
}

fn read_bounded(response: impl std::io::Read, limit: u64) -> Result<Vec<u8>, FetchError> {
    let mut bytes = Vec::new();
    let length = response
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| FetchError::Unavailable)?;
    if length as u64 > limit {
        return Err(FetchError::TooLarge);
    }
    Ok(bytes)
}

#[derive(Clone, Copy)]
enum Endpoint<'a> {
    Export(&'a str),
    Tablebase(&'a str),
    Table(&'a str),
    Cloud(&'a str),
    ChessDb(&'a str, &'a str),
    ChessCom(&'a str),
    Explorer(ExplorerFilters, &'a str, &'a str),
    MasterGame(&'a str, &'a str),
    Studies(&'a str, &'a str),
    Exchange(&'a [(&'a str, &'a str)]),
    Account(&'a str),
    Withdraw(&'a str),
}

const LICHESS: &str = "https://lichess.org";

#[cfg(not(feature = "fixture"))]
fn origin(site: &str) -> Result<String, FetchError> {
    Ok(site.to_owned())
}

#[cfg(feature = "fixture")]
fn origin(_site: &str) -> Result<String, FetchError> {
    let port = std::env::var("ZOBRIST_TEST_EXPORT_PORT")
        .ok()
        .and_then(|value| value.parse::<std::num::NonZeroU16>().ok())
        .ok_or(FetchError::Unavailable)?;
    Ok(format!("http://127.0.0.1:{port}"))
}

// A player export may run longer than a single lookup while reads keep succeeding.
fn request<T, E: From<FetchError>>(
    endpoint: Endpoint<'_>,
    accept: &str,
    deadline: Option<Duration>,
    consume: impl FnOnce(Response) -> Result<T, E>,
) -> Result<T, E> {
    // Position lookups must not queue old positions or grants behind a long download.
    let site = if matches!(endpoint, Endpoint::ChessDb(..)) {
        &CHESSDB_COOLDOWN
    } else if matches!(endpoint, Endpoint::ChessCom(_)) {
        &CHESS_COM_COOLDOWN
    } else if matches!(endpoint, Endpoint::Table(_)) {
        &TABLES_COOLDOWN
    } else {
        &COOLDOWN
    };
    let mut cooldown = if matches!(
        endpoint,
        Endpoint::Explorer(..) | Endpoint::Cloud(_) | Endpoint::ChessDb(..)
    ) {
        site.try_lock().map_err(|_| FetchError::Unavailable)?
    } else {
        site.lock().map_err(|_| FetchError::Unavailable)?
    };
    if cooldown.is_some_and(|(since, duration)| since.elapsed() < duration) {
        return Err(FetchError::RateLimited.into());
    }

    let client = Client::builder()
        .user_agent("zobrist")
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never());
    #[cfg(feature = "fixture")]
    let client = client.no_proxy();
    let client = client.build().map_err(|_| FetchError::Unavailable)?;
    let host = origin(match endpoint {
        Endpoint::Tablebase(_) => "https://tablebase.lichess.org",
        Endpoint::Table(_) => "https://tablebase.lichess.ovh",
        Endpoint::Explorer(..) | Endpoint::MasterGame(..) => "https://explorer.lichess.org",
        Endpoint::ChessDb(..) => "https://www.chessdb.cn",
        Endpoint::ChessCom(_) => "https://api.chess.com",
        Endpoint::Account(_)
        | Endpoint::Studies(..)
        | Endpoint::Exchange(_)
        | Endpoint::Withdraw(_)
        | Endpoint::Cloud(_)
        | Endpoint::Export(_) => LICHESS,
    })?;
    let request = match endpoint {
        Endpoint::Export(path) | Endpoint::ChessCom(path) | Endpoint::Table(path) => {
            client.get(format!("{host}{path}"))
        }
        Endpoint::Studies(path, token) => client
            .get(format!("{host}/api/study/{path}"))
            .bearer_auth(token),
        Endpoint::Cloud(fen) => client.get(
            Url::parse_with_params(
                &format!("{host}/api/cloud-eval"),
                [("fen", fen), ("multiPv", "5")],
            )
            .map_err(|_| FetchError::Unavailable)?,
        ),
        // A lookup only reads. It never asks ChessDB to learn from or queue the position.
        Endpoint::ChessDb(action, fen) => client.get(
            Url::parse_with_params(
                &format!("{host}/cdb.php"),
                [("action", action), ("board", fen), ("learn", "0")],
            )
            .map_err(|_| FetchError::Unavailable)?,
        ),
        Endpoint::Tablebase(fen) => client.get(
            Url::parse_with_params(&format!("{host}/standard"), [("fen", fen)])
                .map_err(|_| FetchError::Unavailable)?,
        ),
        Endpoint::Explorer(filters, fen, token) => filters.request(&client, &host, fen, token)?,
        Endpoint::MasterGame(id, token) => client
            .get(format!("{host}/masters/pgn/{id}"))
            .bearer_auth(token),
        Endpoint::Exchange(fields) => client.post(format!("{host}/api/token")).form(fields),
        Endpoint::Account(token) => client.get(format!("{host}/api/account")).bearer_auth(token),
        Endpoint::Withdraw(token) => client
            .delete(format!("{host}/api/token"))
            .bearer_auth(token),
    }
    .header(ACCEPT, accept);
    let request = match deadline {
        Some(timeout) => request.timeout(timeout),
        None => request,
    };
    let response = request.send().map_err(|_| FetchError::Unavailable)?;
    check_status(
        endpoint,
        response.status(),
        response.headers().get(RETRY_AFTER),
        &mut cooldown,
    )?;
    consume(response)
}

fn check_status(
    endpoint: Endpoint<'_>,
    status: StatusCode,
    retry_after: Option<&HeaderValue>,
    cooldown: &mut Option<(Instant, Duration)>,
) -> Result<(), FetchError> {
    match status {
        StatusCode::NO_CONTENT if matches!(endpoint, Endpoint::Withdraw(_)) => Ok(()),
        StatusCode::OK if !matches!(endpoint, Endpoint::Withdraw(_)) => Ok(()),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            if matches!(
                endpoint,
                Endpoint::Explorer(..) | Endpoint::MasterGame(..) | Endpoint::Studies(..)
            ) =>
        {
            Err(FetchError::Unauthorized)
        }
        StatusCode::NOT_FOUND => Err(FetchError::NotFound),
        StatusCode::TOO_MANY_REQUESTS => {
            *cooldown = Some((Instant::now(), retry_delay(retry_after)));
            Err(FetchError::RateLimited)
        }
        _ => Err(FetchError::Unavailable),
    }
}

fn retry_delay(value: Option<&HeaderValue>) -> Duration {
    let seconds = value
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    MIN_COOLDOWN.max(Duration::from_secs(seconds))
}

fn parse_export(bytes: &[u8]) -> Result<Game, FetchError> {
    let mut found = None;
    pgn::read_games(bytes, |entry| {
        found = Some(match (found.is_none(), entry) {
            (
                true,
                Entry::Game {
                    game,
                    problem: None,
                    ..
                },
            ) => Ok(game),
            _ => Err(FetchError::InvalidGame),
        });
    })
    .map_err(|_| FetchError::InvalidGame)?;
    let game = found.ok_or(FetchError::InvalidGame)??;
    if game
        .tag("Variant")
        .is_some_and(|variant| variant != "Standard")
    {
        return Err(FetchError::UnsupportedVariant);
    }
    let marker = game.result().to_string();
    if !ends_with_result(bytes, &marker) {
        return Err(FetchError::InvalidGame);
    }
    if game.result().is_unknown() {
        return Err(FetchError::Unfinished);
    }
    if game.tag("Result").is_some_and(|result| result != marker) {
        return Err(FetchError::InvalidGame);
    }
    Ok(*game)
}

// The file reader recovers games even when their move text is cut off or trails the marker.
fn ends_with_result(bytes: &[u8], marker: &str) -> bool {
    bytes
        .trim_ascii_end()
        .rsplit(u8::is_ascii_whitespace)
        .next()
        == Some(marker.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_select_only_the_public_id() {
        for suffix in ["", "#0", "/white", "/white#123", "/black", "/black#4"] {
            assert_eq!(
                game_id(&format!("https://lichess.org/Ab12Cd34{suffix}")),
                Ok("Ab12Cd34")
            );
        }
        for link in [
            "https://example.invalid/Ab12Cd34",
            "http://lichess.org/Ab12Cd34",
            "https://lichess.org@other.invalid/Ab12Cd34",
            "https://lichess.org/Ab12Cd345678",
            "https://lichess.org/Ab12Cd3",
            "https://lichess.org/Ab12Cdé",
            "https://lichess.org/Ab12Cd34/black/white",
            "https://lichess.org/Ab12Cd34?moves=0",
            "https://lichess.org/Ab12Cd34#",
            "https://lichess.org/Ab12Cd34#1/black",
        ] {
            assert_eq!(game_id(link), Err(FetchError::InvalidLink), "{link}");
        }
    }

    #[test]
    fn explorer_rejects_redirects_and_uses_the_shared_cooldown() {
        let endpoint = Endpoint::Explorer(
            ExplorerFilters::new(ExplorerSource::Masters, None, None, None, None).unwrap(),
            "test fen",
            "fixture",
        );
        let mut cooldown = None;
        for (status, error) in [
            (StatusCode::FOUND, FetchError::Unavailable),
            (StatusCode::UNAUTHORIZED, FetchError::Unauthorized),
            (StatusCode::FORBIDDEN, FetchError::Unauthorized),
        ] {
            assert_eq!(
                check_status(endpoint, status, None, &mut cooldown),
                Err(error)
            );
            assert_eq!(cooldown, None);
        }
        assert_eq!(
            check_status(
                endpoint,
                StatusCode::TOO_MANY_REQUESTS,
                Some(&HeaderValue::from_static("90")),
                &mut cooldown
            ),
            Err(FetchError::RateLimited)
        );
        assert_eq!(cooldown.unwrap().1, Duration::from_secs(90));
    }

    #[test]
    fn wait_at_least_a_minute_and_honor_a_longer_delay() {
        assert_eq!(retry_delay(None), Duration::from_secs(60));
        assert_eq!(
            retry_delay(Some(&HeaderValue::from_static("2"))),
            Duration::from_secs(60)
        );
        assert_eq!(
            retry_delay(Some(&HeaderValue::from_static("120"))),
            Duration::from_secs(120)
        );
    }

    #[test]
    fn export_requires_one_finished_standard_game() {
        for result in ["0-1", "1-0", "1/2-1/2"] {
            let bytes =
                format!("[Variant \"Standard\"]\n[Result \"{result}\"]\n\n1. e4 e5 {result}\n");
            assert_eq!(
                parse_export(bytes.as_bytes()).unwrap().result().to_string(),
                result
            );
        }
        for (pgn, error) in [
            ("", FetchError::InvalidGame),
            ("[Result \"*\"]\n\n1. e4 *\n", FetchError::Unfinished),
            ("[Result \"1-0\"]\n\n1. e4\n", FetchError::InvalidGame),
            ("1. e4 1-0 e5", FetchError::InvalidGame),
            ("[Result \"0-1\"]\n\n1. e4 1-0\n", FetchError::InvalidGame),
            (
                "[Variant \"Atomic\"]\n\n1. e4 1-0\n",
                FetchError::UnsupportedVariant,
            ),
            (
                "[White \"Aster\"]\n\n1. e4 e5 2. Ke8 1-0\n",
                FetchError::InvalidGame,
            ),
            ("1. e4 1-0\n\n1. d4 0-1\n", FetchError::InvalidGame),
        ] {
            assert_eq!(parse_export(pgn.as_bytes()), Err(error), "{pgn}");
        }
    }
}
