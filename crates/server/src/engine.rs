//! Analysis by an engine that runs beside this server, for the accounts that an administrator
//! gave time for it. One player uses the engine at a time.

mod hours;
mod program;

use std::collections::HashMap;
use std::path::PathBuf;
use std::pin::pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as RoutePath, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Extension, Json, Router};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Semaphore, oneshot, watch};
use tokio::task::spawn_blocking;
use tokio::time::{Instant, interval_at, sleep_until, timeout};
use zobrist_engine::remote::{Answer, Follow, Program, Progress, Reason, Request};

use crate::accounts::Accounts;
use crate::administration::authorize;
use crate::origin::single;
use crate::storage::{Standing, Storage};
use crate::{ApiError, User, no_store};
use hours::{Book, Hours, Meter, WRITING};
use program::{Ears, Mouth};

/// The version of the messages. A page that is older than the server can so be refused.
const PROTOCOL: &str = "zobrist-engine-1";
const TICKET: &str = "ticket.";
const TICKET_LIFETIME: Duration = Duration::from_secs(30);
/// A game of more than a thousand moves fits. Nothing else in a message can be long.
const MESSAGE_BYTES: usize = 64 * 1024;
/// How long a player may take to accept a message.
const SENDING: Duration = Duration::from_secs(10);
/// A proxy ends a connection that stays silent, and a player can vanish without a word.
const BEAT: Duration = Duration::from_secs(30);
const UNANSWERED_BEATS: u8 = 2;
const LONGEST: Duration = Duration::from_hours(1);
/// Without a sign of the player for this long, the server asks.
const IDLE: Duration = Duration::from_mins(15);
const ANSWER: Duration = Duration::from_mins(3);
/// Reading a long game takes time that all players share, so there is a pause between two.
const PAUSE: Duration = Duration::from_millis(200);

const NOT_ALLOWED: ApiError = ApiError(
    StatusCode::FORBIDDEN,
    "This account does not have the engine on the server.",
);
const NO_TICKET: ApiError = ApiError(StatusCode::UNAUTHORIZED, "Invalid or used ticket.");
const INVALID: &str = "Expected a number of seconds.";
const CHANGED: ApiError = ApiError(
    StatusCode::CONFLICT,
    "The engine time has changed. Load it again.",
);
const NO_BOOK: ApiError = ApiError(
    StatusCode::SERVICE_UNAVAILABLE,
    "Cannot read or change the hours of the engine.",
);

/// How a request proved who sent it, to be checked again while an analysis runs.
#[derive(Clone)]
pub(super) struct SignIn {
    accounts: Arc<Accounts>,
    headers: HeaderMap,
}

impl SignIn {
    pub(super) fn new(accounts: Arc<Accounts>, headers: HeaderMap) -> Self {
        Self { accounts, headers }
    }

    /// The account, as long as it is signed in and active.
    fn account(&self) -> Option<String> {
        let user = self.accounts.identify(&self.headers)?;
        let account = self.accounts.storage.account(&user.id)?;
        matches!(account.standing(), Standing::Active { .. }).then_some(user.id)
    }
}

/// The balance of an account.
#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TimeLeft {
    seconds_left: u64,
}

#[derive(Clone)]
pub(super) struct Remote(Arc<Shared>);

struct Shared {
    hours: Hours,
    /// Where the program listens that runs the engine.
    socket: PathBuf,
    desk: Mutex<Desk>,
    /// For the one analysis that runs.
    place: Arc<Semaphore>,
}

#[derive(Default)]
struct Desk {
    /// By the hash of the ticket. An account has at most one.
    tickets: HashMap<[u8; 32], Ticket>,
    holder: Option<Holder>,
    /// How many analyses have begun, which tells them apart.
    begun: u64,
}

struct Ticket {
    account: String,
    sign_in: SignIn,
    expires: Instant,
}

/// Whose analysis has the engine. Dropping it ends the analysis.
struct Holder {
    account: String,
    number: u64,
    _end: oneshot::Sender<()>,
}

/// The right to the engine, until it is dropped or the same account begins another analysis.
struct Seat {
    remote: Remote,
    number: u64,
    replaced: oneshot::Receiver<()>,
}

impl Drop for Seat {
    fn drop(&mut self) {
        let mut desk = self.remote.desk();
        if desk
            .holder
            .as_ref()
            .is_some_and(|holder| holder.number == self.number)
        {
            desk.holder = None;
        }
    }
}

impl Remote {
    pub(super) fn open(storage: Storage, socket: PathBuf) -> Self {
        Self(Arc::new(Shared {
            hours: Hours::open(storage),
            socket,
            desk: Mutex::default(),
            place: Arc::new(Semaphore::new(1)),
        }))
    }

    fn desk(&self) -> MutexGuard<'_, Desk> {
        // Every change is one assignment, so a panic elsewhere leaves nothing half done.
        self.0.desk.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// What an account has left, if it has the engine.
    pub(super) fn time_left(&self, account: &str) -> Option<TimeLeft> {
        self.0.hours.left(account)
    }

    fn issue(&self, account: String, sign_in: SignIn) -> Option<String> {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).ok()?;
        let ticket = URL_SAFE_NO_PAD.encode(bytes);
        let now = Instant::now();
        let tickets = &mut self.desk().tickets;
        tickets.retain(|_, other| other.expires > now && other.account != account);
        tickets.insert(
            Sha256::digest(&ticket).into(),
            Ticket {
                account,
                sign_in,
                expires: now + TICKET_LIFETIME,
            },
        );
        Some(ticket)
    }

    fn redeem(&self, ticket: &str) -> Option<SignIn> {
        let hash: [u8; 32] = Sha256::digest(ticket).into();
        let ticket = self.desk().tickets.remove(&hash)?;
        (ticket.expires > Instant::now()).then_some(ticket.sign_in)
    }

    /// Takes the engine, also from another analysis of the same account.
    fn sit(&self, account: &str) -> Option<Seat> {
        let mut desk = self.desk();
        if desk
            .holder
            .as_ref()
            .is_some_and(|holder| holder.account != account)
        {
            return None;
        }
        let (end, replaced) = oneshot::channel();
        desk.begun += 1;
        let number = desk.begun;
        desk.holder = Some(Holder {
            account: account.to_owned(),
            number,
            _end: end,
        });
        Some(Seat {
            remote: self.clone(),
            number,
            replaced,
        })
    }

    async fn serve(&self, mut socket: WebSocket, sign_in: SignIn) {
        if let Some(reason) = self.analyse(&mut socket, &sign_in).await {
            // A connection that closes on unread messages can take the last one with it.
            let farewell = async {
                send(&mut socket, &Answer::Ended { reason }).await?;
                socket.send(Message::Close(None)).await.ok()?;
                while socket.recv().await?.is_ok() {}
                Some(())
            };
            // A player who does not answer is gone, and the engine is free already.
            drop(timeout(SENDING, farewell).await);
        }
    }

    /// Runs one analysis. Without a reason it was the player who ended it.
    async fn analyse(&self, socket: &mut WebSocket, sign_in: &SignIn) -> Option<Reason> {
        let Some(account) = sign_in.account() else {
            return Some(Reason::SignedOut);
        };
        let Some(mut seat) = self.sit(&account) else {
            return Some(Reason::Busy);
        };
        let place = tokio::select! {
            place = timeout(WRITING, Arc::clone(&self.0.place).acquire_owned()) => place,
            _ = &mut seat.replaced => return Some(Reason::Replaced),
        };
        let Ok(Ok(place)) = place else {
            return Some(Reason::Unavailable);
        };
        let mut meter = match Meter::start(self.0.hours.clone(), account.clone(), place).await {
            Ok(meter) => meter,
            Err(reason) => return Some(reason),
        };
        let mut watch = pin!(self.watch(&account, sign_in));
        // The start may outlast the time that is left, because only its end shows whether it counts.
        let start = tokio::select! {
            engine = program::call(&self.0.socket) => Ok(engine),
            reason = &mut watch => Err(reason),
            _ = &mut seat.replaced => Err(Reason::Replaced),
        };
        let engine = match start {
            Ok(Some(engine)) => engine,
            // Nothing that a player does can make a start fail, so nobody gets time for free here.
            Ok(None) => {
                meter.cancel();
                return Some(Reason::Unavailable);
            }
            Err(reason) => {
                meter.stop();
                return Some(reason);
            }
        };
        let seconds = meter.seconds();
        // The limits run beside the conversation and beside each other, so neither a player who
        // accepts nothing nor a slow disk can hold them up.
        let reason = tokio::select! {
            reason = meter.run() => Some(reason),
            reason = &mut watch => Some(reason),
            _ = &mut seat.replaced => Some(Reason::Replaced),
            reason = converse(socket, engine, seconds) => reason,
        };
        meter.stop();
        reason
    }

    /// Waits until the analysis has lasted too long or the account may no longer have it.
    async fn watch(&self, account: &str, sign_in: &SignIn) -> Reason {
        let start = Instant::now();
        let mut beat = interval_at(start + BEAT, BEAT);
        loop {
            tokio::select! {
                () = sleep_until(start + LONGEST) => return Reason::TimeLimit,
                _ = beat.tick() => {
                    if sign_in.account().is_none() {
                        return Reason::SignedOut;
                    }
                    if self.0.hours.left(account).is_none() {
                        return Reason::Hours;
                    }
                }
            }
        }
    }
}

async fn converse(
    socket: &mut WebSocket,
    (program, mut ears, mouth): (Program, Ears, Mouth),
    seconds_left: u64,
) -> Option<Reason> {
    let started = Answer::Started {
        program,
        seconds_left,
    };
    send(socket, &started).await?;
    // Only the newest lines count, however slowly a player takes them.
    let (newest, lines) = watch::channel(None);
    tokio::select! {
        () = ears.listen(&newest) => Some(Reason::Unavailable),
        reason = talk(socket, mouth, lines) => reason,
    }
}

/// Passes positions to the engine and lines to the player. Without a reason the player is gone.
async fn talk(
    socket: &mut WebSocket,
    mut engine: Mouth,
    mut lines: watch::Receiver<Option<Progress>>,
) -> Option<Reason> {
    let mut beat = interval_at(Instant::now() + BEAT, BEAT);
    let mut unanswered = 0;
    let mut sign = Instant::now();
    let mut asked = false;
    let mut waiting: Option<Follow> = None;
    let mut next = Instant::now();
    loop {
        let patience = if asked { IDLE + ANSWER } else { IDLE };
        tokio::select! {
            message = socket.recv() => {
                let message = message?.ok()?;
                unanswered = 0;
                if let Message::Text(text) = message {
                    match serde_json::from_str(&text).ok()? {
                        Request::Follow(follow) => waiting = Some(follow),
                        Request::Continue => {}
                    }
                    sign = Instant::now();
                    asked = false;
                }
            }
            () = sleep_until(next), if waiting.is_some() => {
                next = Instant::now() + PAUSE;
                let follow = waiting.take()?;
                if follow.position().is_none() {
                    send(socket, &Answer::Refused { search: follow.search }).await?;
                } else if engine.say(&Request::Follow(follow)).await.is_none() {
                    return Some(Reason::Unavailable);
                }
            }
            Ok(()) = lines.changed() => {
                let progress = lines.borrow_and_update().clone();
                if let Some(progress) = progress {
                    send(socket, &Answer::Snapshot(progress)).await?;
                }
            }
            _ = beat.tick() => {
                if unanswered == UNANSWERED_BEATS {
                    return None;
                }
                unanswered += 1;
                timeout(SENDING, socket.send(Message::Ping(Vec::new().into()))).await.ok()?.ok()?;
                if engine.ping().await.is_none() {
                    return Some(Reason::Unavailable);
                }
            }
            () = sleep_until(sign + patience) => {
                if asked {
                    return Some(Reason::Idle);
                }
                asked = true;
                send(socket, &Answer::Asking { seconds: ANSWER.as_secs() }).await?;
            }
        }
    }
}

/// Hands over a message, or nothing if the player no longer takes any.
async fn send(socket: &mut WebSocket, answer: &Answer) -> Option<()> {
    let text = serde_json::to_string(answer).ok()?;
    timeout(SENDING, socket.send(Message::text(text)))
        .await
        .ok()?
        .ok()
}

/// The routes under `/api`, behind the sign-in.
pub(super) fn routes(remote: Remote, storage: Storage) -> Router {
    Router::new()
        .route("/admin/engine", get(overview).put(share))
        .route("/admin/engine/accounts/{id}", post(credit))
        .route_layer(middleware::from_fn_with_state(storage.clone(), authorize))
        .route("/engine", post(ticket))
        .with_state(remote)
        .layer(Extension(storage))
}

/// The connection itself. A browser cannot prove a session when it opens a WebSocket, so this
/// route lies outside the sign-in and takes nothing but a ticket.
pub(super) fn connection(remote: Remote) -> Router {
    Router::new()
        .route("/api/engine/socket", any(connect))
        .with_state(remote)
}

async fn ticket(
    State(remote): State<Remote>,
    Extension(user): Extension<User>,
    Extension(sign_in): Extension<SignIn>,
) -> Result<Json<Value>, ApiError> {
    if remote.0.hours.left(&user.id).is_none() {
        return Err(NOT_ALLOWED);
    }
    let ticket = remote.issue(user.id, sign_in).ok_or(ApiError(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Cannot create a ticket.",
    ))?;
    Ok(Json(json!({ "ticket": ticket })))
}

async fn connect(
    State(remote): State<Remote>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let ticket = single(&headers, header::SEC_WEBSOCKET_PROTOCOL.as_str()).and_then(|offered| {
        let mut offered = offered.split(',').map(str::trim);
        (offered.next()? == PROTOCOL).then(|| offered.next()?.strip_prefix(TICKET))?
    });
    let Some(sign_in) = ticket.and_then(|ticket| remote.redeem(ticket)) else {
        return no_store(NO_TICKET.into_response());
    };
    upgrade
        .protocols([PROTOCOL])
        .max_message_size(MESSAGE_BYTES)
        .max_frame_size(MESSAGE_BYTES)
        .on_upgrade(async move |socket| remote.serve(socket, sign_in).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Share {
    shared_seconds: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credit {
    /// Below zero to take time back.
    seconds: i64,
    /// The state that the administrator saw, so that a request that arrives twice counts once.
    revision: u64,
}

async fn overview(State(remote): State<Remote>) -> Result<Json<Book>, ApiError> {
    remote.0.hours.book().map(Json).ok_or(NO_BOOK)
}

async fn share(
    State(remote): State<Remote>,
    Extension(user): Extension<User>,
    share: Result<Json<Share>, JsonRejection>,
) -> Result<Json<Book>, ApiError> {
    let Json(share) = share.map_err(|error| ApiError(error.status(), INVALID))?;
    remote
        .change(move |hours| {
            let shared = hours.share(&user.id, share.shared_seconds);
            shared.map_err(|_| NO_BOOK)
        })
        .await
}

async fn credit(
    State(remote): State<Remote>,
    Extension(storage): Extension<Storage>,
    Extension(user): Extension<User>,
    id: Result<RoutePath<String>, PathRejection>,
    credit: Result<Json<Credit>, JsonRejection>,
) -> Result<Json<Book>, ApiError> {
    let account = id
        .ok()
        .and_then(|RoutePath(id)| storage.account(&id).map(|_| id))
        .ok_or(ApiError(StatusCode::NOT_FOUND, "Account not found."))?;
    let Json(credit) = credit.map_err(|error| ApiError(error.status(), INVALID))?;
    remote
        .change(move |hours| {
            match hours.credit(&user.id, account, credit.revision, credit.seconds) {
                Ok(true) => Ok(()),
                Ok(false) => Err(CHANGED),
                Err(_) => Err(NO_BOOK),
            }
        })
        .await
}

impl Remote {
    async fn change(
        self,
        change: impl FnOnce(&Hours) -> Result<(), ApiError> + Send + 'static,
    ) -> Result<Json<Book>, ApiError> {
        spawn_blocking(move || {
            change(&self.0.hours)?;
            self.0.hours.book().map(Json).ok_or(NO_BOOK)
        })
        .await
        .map_err(|_| NO_BOOK)?
    }
}
