//! Read-only position search in the player's Zobrist Cloud collections.
//!
//! The origin, the preview code and the account stay in this module. The view gets collection
//! names, counts, game rows and one fixed refusal per failure. No lock on the session or on the
//! open games is held while a request is on the network.

use std::collections::BTreeMap;
use std::fmt;
use std::io::{BufRead as _, BufReader, Read};
use std::num::{NonZeroU32, NonZeroU64};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use shakmaty::san::SanPlus;
use shakmaty::{Chess, EnPassantMode, Position as _, fen::Fen};
use ts_rs::TS;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use url::{Host, Url};
use zobrist_core::editor::{GameEditor, Place};
use zobrist_core::game::{Game, Move};
use zobrist_core::pgn::{self, Entry};

use super::database_games::Continuation;
use super::explorer::{ExplorerCounts, ExplorerMove};
use super::workos::ZobristAccount;
use super::{GamePicture, GameSource, Games, OpenGame, Response, SharedGames};

/// How long a prepared game waits for the view to accept it, counted from the request.
const TICKET_LIFETIME: Duration = Duration::from_secs(30);
/// The fixed number of games on one page of matches.
const PAGE_SIZE: usize = 100;
/// The longest code with its line ending.
const CODE_LINE_LIMIT: u64 = 513;
const CONNECT_WAIT: Duration = Duration::from_secs(10);
const SCAN_WAIT: Duration = Duration::from_secs(120);
const REPLY_WAIT: Duration = Duration::from_secs(30);
const ACCOUNT_LIMIT: u64 = 64 * 1024;
const MATCHES_LIMIT: u64 = 1024 * 1024;
const GAME_LIMIT: u64 = 8 * 1024 * 1024;
const REFUSAL_LIMIT: u64 = 1024;
/// The fixed text that tells a missing game from a missing collection in a 404.
const GAME_MISSING: &[u8] = b"Game not found.";
const NULL_MOVE: &str = "--";

mod copies;
pub use copies::{
    CloudCopy, CloudCopyDownload, CloudCopyRequest, CloudCopyStage, CloudFile, CloudOffer,
    CloudOffers,
};

/// Where Zobrist Cloud is and the code or session token that opens it. Neither is shown.
#[derive(Clone)]
pub struct CloudAccess {
    origin: Url,
    code: String,
    agent: ureq::Agent,
}

impl fmt::Debug for CloudAccess {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CloudAccess")
            .finish_non_exhaustive()
    }
}

/// An origin that may see a secret: `https`, or `http` on a literal loopback address, with no
/// user, path, query or fragment.
pub(super) fn secure_origin(origin: &str) -> Option<Url> {
    let origin = Url::parse(origin).ok()?;
    let loopback = match origin.host()? {
        Host::Ipv4(address) => address.is_loopback(),
        Host::Ipv6(address) => address.is_loopback(),
        // Dots alone name no server.
        Host::Domain(name) if name.bytes().all(|byte| byte == b'.') => return None,
        Host::Domain(_) => false,
    };
    let secure = match origin.scheme() {
        "https" => true,
        "http" => loopback,
        _ => false,
    };
    let bare = origin.username().is_empty()
        && origin.password().is_none()
        && origin.path() == "/"
        && origin.query().is_none()
        && origin.fragment().is_none();
    (secure && bare).then_some(origin)
}

pub(super) fn is_code(code: &[u8]) -> bool {
    (32..=512).contains(&code.len()) && code.iter().all(u8::is_ascii_graphic)
}

pub(super) fn agent(origin: &Url) -> ureq::Agent {
    let mut settings = ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_connect(Some(CONNECT_WAIT))
        .timeout_global(Some(CONNECT_WAIT));
    // A proxy from the environment would see the code on a plain loopback request.
    if origin.scheme() == "http" {
        settings = settings.proxy(None);
    }
    settings.build().new_agent()
}

impl CloudAccess {
    /// Reads preview access from an origin and the first line of `code`.
    ///
    /// The origin must use `https`, or `http` with a literal loopback address, and carry no
    /// user, path, query or fragment. The code must be 32 to 512 visible ASCII characters.
    /// At most 513 bytes are read. Anything else gives no access.
    #[must_use]
    pub fn preview(origin: &str, code: impl Read) -> Option<Self> {
        // The line is taken before the origin is judged, so a refused origin leaves no code
        // waiting on the input for a child process.
        let mut read = Vec::new();
        BufReader::new(code.take(CODE_LINE_LIMIT))
            .read_until(b'\n', &mut read)
            .ok()?;
        let line = read.strip_suffix(b"\n").unwrap_or(&read);
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let origin = secure_origin(origin)?;
        if !is_code(line) {
            return None;
        }
        let code = String::from_utf8(line.to_vec()).ok()?;
        Some(Self::new(origin.clone(), code, agent(&origin)))
    }

    pub(super) fn new(origin: Url, code: String, agent: ureq::Agent) -> Self {
        Self {
            origin,
            code,
            agent,
        }
    }

    fn address(&self, segments: &[&str]) -> Url {
        let mut address = self.origin.clone();
        if let Ok(mut path) = address.path_segments_mut() {
            path.pop_if_empty().extend(segments);
        }
        address
    }

    /// Sends one authorized request. A good body must fit `limit`, and of any other body only
    /// the first bytes are kept.
    fn fetch(
        &self,
        address: &Url,
        wait: Duration,
        limit: u64,
    ) -> Result<(u16, Vec<u8>), CloudRefusal> {
        let response = self
            .agent
            .get(address.as_str())
            .header("Authorization", format!("Bearer {}", self.code))
            .config()
            .timeout_global(Some(wait))
            .build()
            .call()
            .map_err(|_| CloudRefusal::Offline)?;
        let status = response.status().as_u16();
        let kept = if status == 200 {
            limit + 1
        } else {
            REFUSAL_LIMIT
        };
        let mut reader = response.into_body().into_reader().take(kept);
        let mut body = Vec::new();
        reader
            .read_to_end(&mut body)
            .map_err(|_| CloudRefusal::Offline)?;
        if status == 200 && reader.limit() == 0 {
            return Err(CloudRefusal::Failed);
        }
        Ok((status, body))
    }
}

/// What the view can ask of Zobrist Cloud.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
#[ts(export)]
pub enum CloudRequest {
    /// Read the collections of the account. Requests made at the same time share one answer.
    ConnectCloud,
    /// Search one collection for the position on a board.
    SearchCloudPosition(CloudSearchQuery),
    /// Fetch one game and check that it reaches the position on a board.
    PrepareCloudGame(CloudGameTarget),
    /// Open the game that a ticket stands for.
    AcceptCloudGame {
        /// The ticket from the latest prepared game of the board.
        #[ts(type = "number")]
        ticket: u64,
    },
    /// Open one page of the archive credit in the browser of the system.
    OpenCloudCredit {
        /// Which of the fixed pages to open.
        link: CloudCreditLink,
    },
}

/// A page the archive credit links to. Rust holds the addresses, so the view never sends one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum CloudCreditLink {
    /// The archive the games come from.
    Source,
    /// The license of that archive.
    License,
}

impl CloudCreditLink {
    const fn address(self) -> &'static str {
        match self {
            Self::Source => "https://lumbrasgigabase.com/",
            Self::License => "https://creativecommons.org/licenses/by-nc/4.0/",
        }
    }
}

/// One page of matches for the position on a board.
#[derive(Deserialize, TS)]
pub struct CloudSearchQuery {
    /// The board's number for this run of the app.
    game: usize,
    /// The revision of the board's position that the view shows.
    revision: usize,
    /// A collection listed by the current connection.
    collection: String,
    /// The page of games, counted from one.
    page: NonZeroU32,
}

/// One listed game and the board whose position it should reach.
#[derive(Deserialize, TS)]
pub struct CloudGameTarget {
    /// The board's number for this run of the app.
    game: usize,
    /// The revision of the board's position that the view shows.
    revision: usize,
    /// A collection listed by the current connection.
    collection: String,
    /// The game's number in the collection.
    #[ts(type = "number")]
    number: NonZeroU64,
    /// The half-move at which the game reaches the position.
    ply: u32,
}

/// Why Zobrist Cloud gave no answer. The view chooses the words, so no detail leaves Rust.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
pub enum CloudRefusal {
    /// This copy of the app has neither preview access nor a way to sign in.
    Unavailable,
    /// The player can sign in first.
    SignedOut,
    /// An administrator has not approved the account yet.
    Waiting,
    /// An administrator has blocked the account.
    Blocked,
    /// The request did not reach Zobrist Cloud or timed out.
    Offline,
    /// The code was refused or no session is open. Connect again.
    Expired,
    /// The collection is hidden, gone or not listed by this session.
    CollectionMissing,
    /// The collection no longer has this game.
    GameMissing,
    /// The page lies beyond the last page of matches.
    PageMissing,
    /// The game does not reach the board position at the listed half-move.
    Mismatch,
    /// The board, its position or the session changed while the answer was on its way.
    Changed,
    /// Zobrist Cloud answered with something unexpected.
    Failed,
}

/// A collection the account may search.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
pub struct CloudCollection {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    description: Option<String>,
}

/// The collections of the account or the reason there are none.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum CloudConnection {
    /// A session is open.
    Connected {
        /// Exactly the collections the account lists.
        collections: Vec<CloudCollection>,
    },
    /// No collections can be shown.
    Refused {
        /// The reason, without detail.
        refusal: CloudRefusal,
    },
}

/// One game that reaches the searched position.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
pub struct CloudGameRow {
    #[ts(type = "number")]
    number: u64,
    white: String,
    black: String,
    result: String,
    event: String,
    year: Option<u16>,
    ply: u32,
}

/// The moves and one page of games at a position, or the reason there are none.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum CloudSearchAnswer {
    /// The collection was searched.
    Found {
        /// Games that reach the position, on all pages.
        #[ts(type = "number")]
        total: u64,
        /// The page shown.
        page: u32,
        /// The number of pages, at least one.
        pages: u32,
        /// The legal continuations with their game counts.
        moves: Vec<ExplorerMove>,
        /// At most 100 games of this page.
        games: Vec<CloudGameRow>,
    },
    /// Nothing can be shown.
    Refused {
        /// The reason, without detail.
        refusal: CloudRefusal,
    },
}

/// A game held for opening or the reason it cannot be opened.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum CloudPrepareAnswer {
    /// The game reaches the board position and waits for half a minute.
    Ready {
        /// The number to accept. A newer request for the same board replaces it.
        #[ts(type = "number")]
        ticket: u64,
    },
    /// Nothing was prepared.
    Refused {
        /// The reason, without detail.
        refusal: CloudRefusal,
    },
}

/// The result of accepting a prepared game.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum CloudOpenAnswer {
    /// The game is on a new board with no save target.
    Opened {
        /// The game's number for this run of the app.
        game: usize,
        /// The picture at the matching position.
        picture: Box<GamePicture>,
    },
    /// No board was opened.
    Refused {
        /// The reason, without detail.
        refusal: CloudRefusal,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    id: String,
    #[serde(default)]
    state: Standing,
    /// The end of the session in seconds since 1970, from a server that moves it with each visit.
    expires_at: Option<u64>,
    collections: Vec<CloudCollection>,
}

/// Whether the account may read collections at all.
#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Standing {
    #[default]
    Active,
    Waiting,
    Blocked,
}

impl Account {
    fn plain(&self) -> bool {
        plain_account(&self.id)
            && self
                .collections
                .iter()
                .all(|collection| plain_id(&collection.id))
    }
}

fn plain_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// An account from a sign-in service names the service first, as in `workos:0123abcd`.
fn plain_account(id: &str) -> bool {
    match id.split_once(':') {
        Some((service, id)) => plain_id(service) && plain_id(id),
        None => plain_id(id),
    }
}

#[derive(Deserialize)]
struct Matches {
    fen: String,
    total: u64,
    moves: Vec<MatchingMove>,
    games: Vec<CloudGameRow>,
}

#[derive(Deserialize)]
struct MatchingMove {
    san: String,
    games: u64,
    white: u64,
    draws: u64,
    black: u64,
}

#[derive(Deserialize)]
struct GameDetails {
    pgn: String,
}

struct Session {
    account: String,
    /// The secret it was opened with. Another one can belong to another account.
    code: String,
    collections: Vec<CloudCollection>,
}

/// What makes two searches the same request.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Scan {
    epoch: u64,
    collection: String,
    fen: String,
    page: NonZeroU32,
}

/// The answer of one scan, filled by the first waiter that still needs it.
type SharedScan = Mutex<Option<Result<Arc<Matches>, CloudRefusal>>>;

#[derive(Clone, Copy)]
struct BoardRevision {
    game: usize,
    revision: usize,
}

impl BoardRevision {
    /// The position on the board, unless the board has closed or moved on.
    fn position(self, games: &Games) -> Option<Chess> {
        games
            .open_games
            .get(&self.game)
            .filter(|open| open.position.revision == self.revision)
            .map(|open| open.editor.position().clone())
    }
}

struct Ticket {
    number: u64,
    issued: Instant,
    epoch: u64,
    collection: String,
    board: BoardRevision,
    position: Chess,
    /// Absent while the game is still being fetched and checked.
    open: Option<OpenGame>,
}

impl Ticket {
    fn fresh(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.issued) < TICKET_LIFETIME
    }
}

/// A connection on its way, shared by those who ask with the same secret.
struct Connecting {
    code: String,
    answer: OnceLock<CloudConnection>,
}

/// Everything that changes, behind one short lock.
#[derive(Default)]
struct Desk {
    /// Raised when the session ends or changes account, so late answers can be told apart.
    epoch: u64,
    session: Option<Session>,
    connecting: Weak<Connecting>,
    searches: BTreeMap<Scan, Weak<SharedScan>>,
    /// The newest ticket of each board, by the board's number.
    tickets: BTreeMap<usize, Ticket>,
    issued: u64,
}

impl Desk {
    /// The epoch under which `collection` may be read, or the reason it may not. With `begun`
    /// this also refuses work that started under an earlier session.
    fn granted(&self, collection: &str, begun: Option<u64>) -> Result<u64, CloudRefusal> {
        let session = self.session.as_ref().ok_or(CloudRefusal::Expired)?;
        if begun.is_some_and(|epoch| epoch != self.epoch) {
            return Err(CloudRefusal::Changed);
        }
        if session
            .collections
            .iter()
            .any(|listed| listed.id == collection)
        {
            Ok(self.epoch)
        } else {
            Err(CloudRefusal::CollectionMissing)
        }
    }

    /// Ends the session that a 401 was sent under, with its tickets. A 401 from an earlier
    /// session changes nothing.
    fn expire(&mut self, epoch: u64) -> CloudRefusal {
        if self.epoch == epoch {
            self.epoch = epoch.wrapping_add(1);
            self.session = None;
            self.tickets.clear();
        }
        CloudRefusal::Expired
    }
}

/// The Zobrist Cloud session of this process and the requests in flight for it.
pub struct CloudState {
    preview: Option<CloudAccess>,
    account: ZobristAccount,
    desk: Mutex<Desk>,
    /// One slow scan at a time keeps a burst of position changes from piling up on the server.
    lane: Mutex<()>,
    copies: copies::Copies,
}

impl CloudState {
    /// Starts without a session. Without access every request is refused and nothing is sent.
    #[must_use]
    pub fn new(preview: Option<CloudAccess>, account: ZobristAccount) -> Self {
        Self {
            preview,
            account,
            desk: Mutex::default(),
            lane: Mutex::default(),
            copies: copies::Copies::default(),
        }
    }

    /// Answers a request. It waits on the network, so call it from a thread that may block.
    #[must_use]
    pub fn answer(&self, request: CloudRequest, games: &SharedGames) -> Response {
        match request {
            CloudRequest::ConnectCloud => Response::ConnectCloud {
                answer: self.connect(),
            },
            CloudRequest::SearchCloudPosition(query) => Response::SearchCloudPosition {
                answer: self.search(&query, games),
            },
            CloudRequest::PrepareCloudGame(target) => Response::PrepareCloudGame {
                answer: self.prepare(&target, games, Instant::now()),
            },
            CloudRequest::AcceptCloudGame { ticket } => Response::AcceptCloudGame {
                answer: self.accept(ticket, games, Instant::now()),
            },
            CloudRequest::OpenCloudCredit { link } => Response::OpenCloudCredit {
                opened: super::accounts::open_browser(link.address()).is_ok(),
            },
        }
    }

    fn desk(&self) -> MutexGuard<'_, Desk> {
        self.desk.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ends the session that a 401 was sent under, with its tickets.
    fn expire(&self, access: &CloudAccess, epoch: u64) -> CloudRefusal {
        self.desk().expire(epoch);
        self.locked_out(access)
    }

    /// What a 401 means: a preview code can work again later, while a sign-in has ended.
    fn locked_out(&self, access: &CloudAccess) -> CloudRefusal {
        if self.preview.is_some() {
            return CloudRefusal::Expired;
        }
        self.account.refused(&access.code);
        CloudRefusal::SignedOut
    }

    /// The preview access of this run, or else the session of the player who is signed in now.
    /// Collections that another sign-in listed are forgotten.
    fn access(&self) -> Result<CloudAccess, CloudRefusal> {
        let access = match &self.preview {
            Some(access) => Ok(access.clone()),
            None => self.account.cloud_access(),
        };
        let mut desk = self.desk();
        let code = access.as_ref().ok().map(|access| &access.code);
        if desk
            .session
            .as_ref()
            .is_some_and(|session| Some(&session.code) != code)
        {
            let epoch = desk.epoch;
            desk.expire(epoch);
        }
        access
    }

    /// Whether requests still go out with this access.
    fn is_current(&self, access: &CloudAccess) -> bool {
        self.preview.is_some()
            || self
                .account
                .cloud_access()
                .is_ok_and(|current| current.code == access.code)
    }

    /// Stops listing a collection that answered 404, until the next connection, and drops the
    /// tickets for its games.
    fn unlist(&self, epoch: u64, collection: &str) -> CloudRefusal {
        let mut desk = self.desk();
        if desk.epoch == epoch
            && let Some(session) = &mut desk.session
        {
            session.collections.retain(|listed| listed.id != collection);
            desk.tickets.retain(|_, held| held.collection != collection);
        }
        CloudRefusal::CollectionMissing
    }

    fn connect(&self) -> CloudConnection {
        let access = match self.access() {
            Ok(access) => access,
            Err(refusal) => return CloudConnection::Refused { refusal },
        };
        let shared = {
            let mut desk = self.desk();
            desk.connecting
                .upgrade()
                .filter(|connecting| connecting.code == access.code)
                .unwrap_or_else(|| {
                    let connecting = Arc::new(Connecting {
                        code: access.code.clone(),
                        answer: OnceLock::new(),
                    });
                    desk.connecting = Arc::downgrade(&connecting);
                    connecting
                })
        };
        shared
            .answer
            .get_or_init(|| {
                self.enter(&access)
                    .unwrap_or_else(|refusal| CloudConnection::Refused { refusal })
            })
            .clone()
    }

    /// Asks for the account and replaces the session with what it lists.
    fn enter(&self, access: &CloudAccess) -> Result<CloudConnection, CloudRefusal> {
        let epoch = self.desk().epoch;
        let answer = access
            .fetch(&access.address(&["api", "me"]), REPLY_WAIT, ACCOUNT_LIMIT)
            .and_then(|reply| match reply {
                (200, body) => serde_json::from_slice::<Account>(&body)
                    .ok()
                    .filter(Account::plain)
                    .map(Some)
                    .ok_or(CloudRefusal::Failed),
                (401, _) => Ok(None),
                _ => Err(CloudRefusal::Failed),
            });
        if let Ok(Some(account)) = &answer
            && let Some(expires) = account.expires_at
        {
            self.account.ends(&access.code, expires);
        }
        // Only connects that were already waiting share this answer. Later ones ask again, and
        // the desk stays locked until the session is settled, so they cannot overtake this one.
        let mut desk = self.desk();
        // The account can change on the way. A newer sign-in has a connection of its own then.
        if !self.is_current(access) {
            return Err(CloudRefusal::Expired);
        }
        desk.connecting = Weak::new();
        let Some(account) = answer? else {
            desk.expire(epoch);
            drop(desk);
            return Err(self.locked_out(access));
        };
        // A 401 on another request ended the session while this answer was on its way, and
        // an answer older than that refusal must not open the session again.
        if desk.epoch != epoch {
            return Err(CloudRefusal::Expired);
        }
        let refusal = match account.state {
            Standing::Active => None,
            Standing::Waiting => Some(CloudRefusal::Waiting),
            Standing::Blocked => Some(CloudRefusal::Blocked),
        };
        if let Some(refusal) = refusal {
            desk.expire(epoch);
            return Err(refusal);
        }
        let collections = account.collections.clone();
        if desk
            .session
            .as_ref()
            .is_some_and(|session| session.account != account.id)
        {
            desk.epoch = desk.epoch.wrapping_add(1);
            desk.tickets.clear();
        }
        desk.session = Some(Session {
            account: account.id,
            code: access.code.clone(),
            collections: account.collections,
        });
        Ok(CloudConnection::Connected { collections })
    }

    fn search(&self, query: &CloudSearchQuery, games: &SharedGames) -> CloudSearchAnswer {
        self.found(query, games)
            .unwrap_or_else(|refusal| CloudSearchAnswer::Refused { refusal })
    }

    fn found(
        &self,
        query: &CloudSearchQuery,
        games: &SharedGames,
    ) -> Result<CloudSearchAnswer, CloudRefusal> {
        let access = self.access()?;
        let epoch = self.desk().granted(&query.collection, None)?;
        let board = BoardRevision {
            game: query.game,
            revision: query.revision,
        };
        let position = board
            .position(&games.games.blocking_lock())
            .ok_or(CloudRefusal::Changed)?;
        let scan = Scan {
            epoch,
            collection: query.collection.clone(),
            fen: Fen::from_position(&position, EnPassantMode::Always).to_string(),
            page: query.page,
        };
        let shared = {
            let mut desk = self.desk();
            desk.searches
                .retain(|_, waiting| waiting.strong_count() > 0);
            desk.searches
                .get(&scan)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| {
                    let shared = Arc::default();
                    desk.searches.insert(scan.clone(), Arc::downgrade(&shared));
                    shared
                })
        };
        let result = {
            let mut slot = shared.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(result) = slot.clone() {
                result
            } else {
                let _lane = self.lane.lock().unwrap_or_else(PoisonError::into_inner);
                // The wait may have been long. A search nobody needs any more is not sent,
                // and the next waiter for the same scan takes over.
                self.current(&scan, board, &position, games)?;
                let result = self.scan(&access, &scan);
                // Only searches that were already waiting share this answer.
                self.desk().searches.remove(&scan);
                *slot = Some(result.clone());
                result
            }
        };
        // The refusal has ended the session, which says more than that the session moved on.
        if matches!(result, Err(CloudRefusal::SignedOut)) {
            return Err(CloudRefusal::SignedOut);
        }
        self.current(&scan, board, &position, games)?;
        shown(&*result?, &position, query.page).ok_or(CloudRefusal::Failed)
    }

    /// Refuses a search whose session or board has moved on since it began.
    fn current(
        &self,
        scan: &Scan,
        board: BoardRevision,
        position: &Chess,
        games: &SharedGames,
    ) -> Result<(), CloudRefusal> {
        self.desk().granted(&scan.collection, Some(scan.epoch))?;
        if board.position(&games.games.blocking_lock()).as_ref() == Some(position) {
            Ok(())
        } else {
            Err(CloudRefusal::Changed)
        }
    }

    fn scan(&self, access: &CloudAccess, scan: &Scan) -> Result<Arc<Matches>, CloudRefusal> {
        let mut address =
            access.address(&["api", "collections", scan.collection.as_str(), "position"]);
        address
            .query_pairs_mut()
            .append_pair("fen", &scan.fen)
            .append_pair("page", &scan.page.to_string());
        match access.fetch(&address, SCAN_WAIT, MATCHES_LIMIT)? {
            (200, body) => serde_json::from_slice::<Matches>(&body)
                .ok()
                .filter(|matches| matches.fen == scan.fen && matches.games.len() <= PAGE_SIZE)
                .map(Arc::new)
                .ok_or(CloudRefusal::Failed),
            (400, _) if scan.page.get() > 1 => Err(CloudRefusal::PageMissing),
            (401, _) => Err(self.expire(access, scan.epoch)),
            (404, _) => Err(self.unlist(scan.epoch, &scan.collection)),
            _ => Err(CloudRefusal::Failed),
        }
    }

    fn prepare(
        &self,
        target: &CloudGameTarget,
        games: &SharedGames,
        now: Instant,
    ) -> CloudPrepareAnswer {
        match self.ready(target, games, now) {
            Ok(ticket) => CloudPrepareAnswer::Ready { ticket },
            Err(refusal) => CloudPrepareAnswer::Refused { refusal },
        }
    }

    fn ready(
        &self,
        target: &CloudGameTarget,
        games: &SharedGames,
        now: Instant,
    ) -> Result<u64, CloudRefusal> {
        let access = self.access()?;
        let epoch = self.desk().granted(&target.collection, None)?;
        let board = BoardRevision {
            game: target.game,
            revision: target.revision,
        };
        let position = board
            .position(&games.games.blocking_lock())
            .ok_or(CloudRefusal::Changed)?;
        let number = {
            let mut desk = self.desk();
            // The wait for the board may have been long. A game is not fetched for a session
            // that has ended or changed since.
            desk.granted(&target.collection, Some(epoch))?;
            let number = desk.issued.wrapping_add(1);
            desk.issued = number;
            desk.tickets.retain(|_, held| held.fresh(now));
            // The newest request of a board takes its ticket at once, so an earlier game
            // cannot open after it.
            desk.tickets.insert(
                board.game,
                Ticket {
                    number,
                    issued: now,
                    epoch,
                    collection: target.collection.clone(),
                    board,
                    position: position.clone(),
                    open: None,
                },
            );
            number
        };
        let game = self.game(&access, epoch, target)?;
        let ply = usize::try_from(target.ply).map_err(|_| CloudRefusal::Mismatch)?;
        if !reaches(&game, ply, &position) {
            return Err(CloudRefusal::Mismatch);
        }
        let source = GameSource::copy_of(&game);
        let mut editor = GameEditor::new(game);
        editor
            .go_to(Place(vec![0; ply]))
            .map_err(|_| CloudRefusal::Failed)?;
        let open = OpenGame::new(editor, source);
        if board.position(&games.games.blocking_lock()).as_ref() != Some(&position) {
            return Err(CloudRefusal::Changed);
        }
        let mut desk = self.desk();
        desk.granted(&target.collection, Some(epoch))?;
        match desk.tickets.get_mut(&board.game) {
            Some(held) if held.number == number => {
                held.open = Some(open);
                Ok(number)
            }
            _ => Err(CloudRefusal::Changed),
        }
    }

    fn game(
        &self,
        access: &CloudAccess,
        epoch: u64,
        target: &CloudGameTarget,
    ) -> Result<Game, CloudRefusal> {
        let number = target.number.to_string();
        let address = access.address(&[
            "api",
            "collections",
            target.collection.as_str(),
            "games",
            number.as_str(),
        ]);
        match access.fetch(&address, REPLY_WAIT, GAME_LIMIT)? {
            (200, body) => first_game(&body).ok_or(CloudRefusal::Failed),
            (401, _) => Err(self.expire(access, epoch)),
            (404, body)
                if body
                    .windows(GAME_MISSING.len())
                    .any(|window| window == GAME_MISSING) =>
            {
                Err(CloudRefusal::GameMissing)
            }
            (404, _) => Err(self.unlist(epoch, &target.collection)),
            _ => Err(CloudRefusal::Failed),
        }
    }

    fn accept(&self, ticket: u64, games: &SharedGames, now: Instant) -> CloudOpenAnswer {
        let refused = CloudOpenAnswer::Refused {
            refusal: CloudRefusal::Changed,
        };
        // The boards are locked before the desk, so the desk is never held while waiting for
        // them. Both stay locked until the game is on its board, so the session cannot end and
        // a newer request for the board cannot take over between the check and the opening.
        let mut current = games.games.blocking_lock();
        let mut desk = self.desk();
        let ready = desk.tickets.iter().find_map(|(game, held)| {
            (held.number == ticket && held.open.is_some()).then_some(*game)
        });
        let held = ready
            .and_then(|game| desk.tickets.remove(&game))
            .filter(|held| {
                held.fresh(now) && desk.granted(&held.collection, Some(held.epoch)).is_ok()
            });
        let Some(Ticket {
            board,
            position,
            open: Some(open),
            ..
        }) = held
        else {
            return refused;
        };
        if board.position(&current).as_ref() != Some(&position) {
            return refused;
        }
        let picture = Box::new(open.picture());
        CloudOpenAnswer::Opened {
            game: current.insert(open),
            picture,
        }
    }
}

/// One page for the view, or nothing when a move row is not a distinct legal move.
fn shown(matches: &Matches, position: &Chess, page: NonZeroU32) -> Option<CloudSearchAnswer> {
    let mut moves = Vec::new();
    for row in &matches.moves {
        if row.san == NULL_MOVE {
            continue;
        }
        let legal = row
            .san
            .parse::<SanPlus>()
            .ok()?
            .san
            .to_move(position)
            .ok()?;
        let play = Continuation::from_move(Move::Legal(legal), position.turn())?;
        if moves.iter().any(|entry: &ExplorerMove| entry.play == play) {
            return None;
        }
        moves.push(ExplorerMove {
            san: row.san.clone(),
            play,
            counts: ExplorerCounts {
                games: row.games,
                white: row.white,
                draws: row.draws,
                black: row.black,
            },
        });
    }
    let pages = matches
        .total
        .div_ceil(u64::try_from(PAGE_SIZE).ok()?)
        .max(1);
    Some(CloudSearchAnswer::Found {
        total: matches.total,
        page: page.get(),
        pages: u32::try_from(pages).ok()?,
        moves,
        games: matches.games.clone(),
    })
}

/// The game of a game reply, when its PGN reads without a problem.
fn first_game(body: &[u8]) -> Option<Game> {
    let details = serde_json::from_slice::<GameDetails>(body).ok()?;
    let mut first = None;
    pgn::read_games(details.pgn.as_bytes(), |entry| {
        if first.is_none()
            && let Entry::Game { game, problem, .. } = entry
        {
            first = Some((game, problem));
        }
    })
    .ok()?;
    let (game, None) = first? else {
        return None;
    };
    Some(*game)
}

/// Whether the main line stands at `position` after `ply` half-moves. Positions are equal by
/// placement, turn, castling rights and legal en passant, so move counters may differ.
fn reaches(game: &Game, ply: usize, position: &Chess) -> bool {
    match ply.checked_sub(1) {
        None => game.start_position() == position,
        Some(last) => game
            .steps()
            .nth(last)
            .is_some_and(|step| step.position_after() == *position),
    }
}

#[cfg(test)]
mod tests;
