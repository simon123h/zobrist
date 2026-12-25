//! Optional, process-local `AuthKit` sign-in through the system browser.

use std::io::{self, Read as _, Write as _};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;
use ureq::Body;
use ureq::http::Response;
use url::Url;

use super::cloud::{CloudAccess, CloudRefusal, agent, is_code, secure_origin};

const ZOBRIST_APP: &str = "https://zobrist.app";
const FAILED: &str = "Could not sign in to Zobrist. Try again.";
const DENIED: &str = "Google sign-in was refused. Try again.";
const CANCELLED: &str = "Sign-in cancelled.";
const UNREACHABLE: &str =
    "Zobrist Cloud could not be reached. Check your connection and try again.";
const NOT_OFFERED: &str = "Zobrist Cloud does not offer this sign-in yet. Try again later.";
const EXPIRED: &str = "Your session expired. Sign in again.";
const NOT_ENDED: &str = "Signed out on this device. Zobrist Cloud could not be reached, so your session there ends later by itself.";
const LOCAL_ONLY: &str =
    "Signed out on this device. WorkOS sign-out could not be confirmed in the browser.";
const TIMEOUT: &str = "Sign-in timed out. Try again.";

/// Actions available on the Zobrist row.
#[derive(Clone, Copy, Deserialize, TS)]
pub enum ZobristAction {
    /// Read the current session.
    State,
    /// Ask Google to identify the player through `WorkOS`.
    SignIn,
    /// Stop waiting for the browser.
    Cancel,
    /// Forget the local session before visiting `WorkOS`.
    SignOut,
}

/// Only presentation data crosses IPC.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "state")]
pub enum ZobristRow {
    /// No public client was configured.
    Disabled,
    /// The player may start a new sign-in.
    SignedOut {
        /// An optional reason the last session or attempt ended.
        message: Option<String>,
    },
    /// The player can cancel the browser request.
    Waiting,
    /// The callback has been accepted.
    Finishing,
    /// This device has already forgotten the session.
    SigningOut,
    /// A valid session in this process only.
    SignedIn {
        /// Display only, never used for identity.
        name: String,
        /// Ask Rust to check the session again after this many seconds.
        #[serde(rename = "checkAfter")]
        check_after: u32,
    },
}

/// The optional Zobrist account for this app instance. Clones share one session.
#[derive(Clone)]
pub struct ZobristAccount {
    provider: Option<Provider>,
    directory: Option<PathBuf>,
    status: Arc<Mutex<Status>>,
}

#[derive(Clone)]
struct Provider {
    /// The server that knows the account.
    origin: Url,
    /// Where the browser signs in and out.
    workos: String,
    agent: ureq::Agent,
}

/// The session of an account on one server. The token never goes to the view.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    token: String,
    name: String,
    sid: String,
    expires: u64,
}

/// A session as accounts.json keeps it. It opens no other server than its own.
#[derive(Serialize, Deserialize)]
pub(super) struct StoredSession {
    origin: Url,
    #[serde(flatten)]
    session: Session,
}

enum Status {
    SignedOut(Option<&'static str>),
    Waiting { _ticket: Arc<()>, signing_out: bool },
    Finishing,
    SignedIn(Session),
}

impl Status {
    fn expire(&mut self, now: u64) {
        if matches!(self, Self::SignedIn(session) if session.expires <= now) {
            *self = Self::SignedOut(Some(EXPIRED));
        }
    }

    fn row(&self, now: u64) -> ZobristRow {
        match self {
            Self::SignedOut(message) => ZobristRow::SignedOut {
                message: message.map(str::to_owned),
            },
            Self::Waiting {
                signing_out: false, ..
            } => ZobristRow::Waiting,
            Self::Waiting {
                signing_out: true, ..
            } => ZobristRow::SigningOut,
            Self::Finishing => ZobristRow::Finishing,
            Self::SignedIn(session) => ZobristRow::SignedIn {
                name: session.name.clone(),
                check_after: u32::try_from(session.expires.saturating_sub(now))
                    .unwrap_or(60)
                    .min(60),
            },
        }
    }
}

impl ZobristAccount {
    /// Opens the account with the session that `directory` keeps from the last sign-in.
    ///
    /// `ZOBRIST_CLOUD_ORIGIN` names another server than zobrist.app, for example a local one.
    #[must_use]
    pub fn open(directory: PathBuf) -> Self {
        #[cfg(not(feature = "webdriver"))]
        let provider = {
            let origin = std::env::var("ZOBRIST_CLOUD_ORIGIN");
            secure_origin(origin.as_deref().unwrap_or(ZOBRIST_APP)).map(|origin| Provider {
                agent: agent(&origin),
                origin,
                workos: "https://api.workos.com".to_owned(),
            })
        };
        // A driver build must never record a real browser address or contact a real server.
        #[cfg(feature = "webdriver")]
        let provider = std::env::var("ZOBRIST_TEST_ACCOUNT_PORT")
            .ok()
            .and_then(|port| secure_origin(&format!("http://127.0.0.1:{port}")))
            .map(|origin| Provider {
                agent: agent(&origin),
                workos: origin.origin().ascii_serialization(),
                origin,
            });
        Self::with(provider, Some(directory))
    }

    /// An app without a way to sign in, with no listener or network request.
    #[must_use]
    pub fn disabled() -> Self {
        Self::with(None, None)
    }

    fn with(provider: Option<Provider>, directory: Option<PathBuf>) -> Self {
        // A damaged account file is reported where the player opens the accounts.
        let stored =
            provider
                .as_ref()
                .zip(directory.as_deref())
                .and_then(|(provider, directory)| {
                    super::accounts::stored_session(directory)
                        .ok()
                        .flatten()
                        .filter(|stored| stored.origin == provider.origin)
                });
        let mut status = stored.map_or(Status::SignedOut(None), |stored| {
            Status::SignedIn(stored.session)
        });
        status.expire(now());
        Self {
            provider,
            directory,
            status: Arc::new(Mutex::new(status)),
        }
    }

    fn status(&self) -> MutexGuard<'_, Status> {
        let mut status = self.status.lock().unwrap_or_else(PoisonError::into_inner);
        status.expire(now());
        status
    }

    /// Whether the player is signed in, or nothing when this copy cannot sign in.
    pub(super) fn signed_in(&self) -> Option<bool> {
        self.provider.as_ref()?;
        Some(matches!(*self.status(), Status::SignedIn(_)))
    }

    /// How the session opens the Cloud databases, or why it does not.
    pub(super) fn cloud_access(&self) -> Result<CloudAccess, CloudRefusal> {
        let provider = self.provider.as_ref().ok_or(CloudRefusal::Unavailable)?;
        match &*self.status() {
            Status::SignedIn(session) => Ok(CloudAccess::new(
                provider.origin.clone(),
                session.token.clone(),
                provider.agent.clone(),
            )),
            Status::SignedOut(_) | Status::Waiting { .. } | Status::Finishing => {
                Err(CloudRefusal::SignedOut)
            }
        }
    }

    /// Signs out after the server has refused this token. A newer session stays.
    pub(super) fn refused(&self, token: &str) {
        let mut status = self.status();
        if matches!(&*status, Status::SignedIn(session) if session.token == token) {
            *status = Status::SignedOut(Some(EXPIRED));
            self.keep(None);
        }
    }

    /// Takes the end of the session from the server, which can move it with each visit. A newer
    /// session keeps its own.
    pub(super) fn ends(&self, token: &str, expires: u64) {
        let mut status = self.status();
        if let Status::SignedIn(session) = &mut *status
            && session.token == token
            && session.expires != expires
        {
            session.expires = expires;
            self.keep(Some(session));
        }
    }

    /// Remembers the session for the next start. Without a writable folder it lasts until the
    /// app exits.
    fn keep(&self, session: Option<&Session>) {
        if let (Some(provider), Some(directory)) = (&self.provider, &self.directory) {
            let stored = session.map(|session| StoredSession {
                origin: provider.origin.clone(),
                session: session.clone(),
            });
            drop(super::accounts::store_session(directory, stored));
        }
    }

    /// Waits on the network for a sign-in or a sign-out, so call it from a thread that may block.
    pub(super) fn apply(
        &self,
        action: ZobristAction,
        open: impl FnOnce(&str) -> io::Result<()>,
        focus: impl FnOnce() + Send + 'static,
    ) -> ZobristRow {
        let Some(provider) = &self.provider else {
            return ZobristRow::Disabled;
        };
        match action {
            ZobristAction::State => {}
            ZobristAction::Cancel => {
                let mut status = self.status();
                if let Status::Waiting { signing_out, .. } = &*status {
                    *status = Status::SignedOut(signing_out.then_some(LOCAL_ONLY));
                }
            }
            ZobristAction::SignIn => {
                if matches!(*self.status(), Status::SignedOut(_)) {
                    let client = provider.client_id();
                    let mut status = self.status();
                    if matches!(*status, Status::SignedOut(_)) {
                        *status = match client {
                            Ok(client) => {
                                self.start(provider, &Visit::SignIn(&client), open, focus)
                            }
                            Err(message) => Status::SignedOut(Some(message)),
                        };
                    }
                }
            }
            ZobristAction::SignOut => {
                let mut status = self.status();
                if let Status::SignedIn(session) = &*status {
                    let session = session.clone();
                    *status = Status::SignedOut(None);
                    self.keep(None);
                    drop(status);
                    let ended = provider.end(&session.token);
                    let mut status = self.status();
                    if matches!(*status, Status::SignedOut(_)) {
                        *status = if ended {
                            self.start(provider, &Visit::SignOut(&session.sid), open, focus)
                        } else {
                            Status::SignedOut(Some(NOT_ENDED))
                        };
                    }
                }
            }
        }
        self.status().row(now())
    }

    fn start(
        &self,
        provider: &Provider,
        visit: &Visit<'_>,
        open: impl FnOnce(&str) -> io::Result<()>,
        focus: impl FnOnce() + Send + 'static,
    ) -> Status {
        let signing_out = matches!(visit, Visit::SignOut(_));
        let failure = if signing_out { LOCAL_ONLY } else { FAILED };
        let Ok(attempt) = Attempt::listen(provider, visit) else {
            return Status::SignedOut(Some(failure));
        };
        if open(attempt.address.as_str()).is_err() {
            return Status::SignedOut(Some(if signing_out {
                LOCAL_ONLY
            } else {
                "Could not open your browser. Try again."
            }));
        }
        // Only this waiting state owns the ticket. Cancelling also invalidates late callbacks
        // that are already inside accept or read when a new attempt starts.
        let ticket = Arc::new(());
        let pending = Arc::downgrade(&ticket);
        let account = self.clone();
        let provider = provider.clone();
        let worker = std::thread::Builder::new().spawn(move || {
            attempt.finish(&provider, &account, &pending, focus);
        });
        if worker.is_err() {
            return Status::SignedOut(Some(failure));
        }
        Status::Waiting {
            _ticket: ticket,
            signing_out,
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn random() -> io::Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other(FAILED))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// Why the player visits the browser.
enum Visit<'a> {
    /// To sign in to this `WorkOS` application.
    SignIn(&'a str),
    /// To end this session of `WorkOS`.
    SignOut(&'a str),
}

struct Attempt {
    listener: TcpListener,
    host: String,
    /// The only path of this app that the browser may return to.
    path: String,
    address: Url,
    proof: Option<Proof>,
    deadline: Instant,
}

struct Proof {
    state: String,
    verifier: String,
}

#[derive(Deserialize)]
struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

enum Return {
    SignIn(String),
    Refused(&'static str),
    SignOut,
}

impl Attempt {
    fn listen(provider: &Provider, visit: &Visit<'_>) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let host = listener.local_addr()?.to_string();
        let path = provider.return_path(visit);
        let back = format!("http://{host}{path}");
        let mut address = Url::parse(&provider.workos).map_err(io::Error::other)?;
        let proof = match visit {
            Visit::SignOut(sid) => {
                address.set_path("/user_management/sessions/logout");
                address
                    .query_pairs_mut()
                    .extend_pairs([("session_id", *sid), ("return_to", &back)]);
                None
            }
            Visit::SignIn(client) => {
                let state = random()?;
                let verifier = random()?;
                let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
                address.set_path("/user_management/authorize");
                address.query_pairs_mut().extend_pairs([
                    ("client_id", *client),
                    ("redirect_uri", &back),
                    ("provider", "GoogleOAuth"),
                    ("response_type", "code"),
                    ("state", &state),
                    ("code_challenge", &challenge),
                    ("code_challenge_method", "S256"),
                ]);
                Some(Proof { state, verifier })
            }
        };
        let seconds = if proof.is_some() { 300 } else { 60 };
        Ok(Self {
            listener,
            host,
            path,
            address,
            proof,
            deadline: Instant::now() + Duration::from_secs(seconds),
        })
    }

    fn callback(&self, bytes: &[u8]) -> Option<Return> {
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut request = httparse::Request::new(&mut headers);
        if !request.parse(bytes).ok()?.is_complete() || request.method != Some("GET") {
            return None;
        }
        let mut hosts = request
            .headers
            .iter()
            .filter(|h| h.name.eq_ignore_ascii_case("host"));
        if hosts.next()?.value != self.host.as_bytes() || hosts.next().is_some() {
            return None;
        }
        let target = request.path?;
        let Some(proof) = &self.proof else {
            return (target == self.path).then_some(Return::SignOut);
        };
        let (path, query) = target.split_once('?')?;
        if path != self.path {
            return None;
        }
        let callback: Callback = serde_urlencoded::from_str(query).ok()?;
        if callback.state != proof.state {
            return None;
        }
        match (callback.code, callback.error.as_deref()) {
            (Some(code), None) if !code.is_empty() => Some(Return::SignIn(code)),
            (None, Some("access_denied")) => Some(Return::Refused(CANCELLED)),
            (None, Some(_)) => Some(Return::Refused(DENIED)),
            _ => None,
        }
    }

    fn receive(&self, pending: &Weak<()>) -> Result<(TcpStream, Return), &'static str> {
        while pending.strong_count() > 0 && Instant::now() < self.deadline {
            match self.listener.accept() {
                Ok((mut stream, _)) => {
                    let mut bytes = [0; 16 * 1024];
                    if let Ok(length) = read_request(&mut stream, &mut bytes)
                        && let Some(result) = self.callback(&bytes[..length])
                        && Instant::now() < self.deadline
                    {
                        return Ok((stream, result));
                    }
                    reply(
                        &mut stream,
                        "400 Bad Request",
                        "Invalid callback. Return to Zobrist.",
                    );
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(40));
                }
                Err(_) => return Err(FAILED),
            }
        }
        Err(TIMEOUT)
    }

    fn finish(
        self,
        provider: &Provider,
        account: &ZobristAccount,
        pending: &Weak<()>,
        focus: impl FnOnce(),
    ) {
        let result = self.receive(pending);
        drop(self.listener);
        {
            let mut current = account.status();
            if pending.strong_count() == 0 {
                return;
            }
            *current = Status::Finishing;
        }
        let (mut stream, outcome) = match result {
            Ok((stream, callback)) => {
                let outcome = match (callback, self.proof) {
                    (Return::SignIn(code), Some(proof)) => provider
                        .redeem(&code, &proof.verifier)
                        .map(Status::SignedIn),
                    (Return::SignOut, None) => Ok(Status::SignedOut(None)),
                    (Return::Refused(message), _) => Err(message),
                    _ => Err(FAILED),
                };
                (Some(stream), outcome)
            }
            Err(message) => (
                None,
                Err(if self.proof.is_some() {
                    message
                } else {
                    LOCAL_ONLY
                }),
            ),
        };
        let message = match &outcome {
            Ok(Status::SignedIn(_)) => "Signed in. You can close this tab and return to Zobrist.",
            Ok(_) => "Signed out. You can close this tab and return to Zobrist.",
            Err(message) => message,
        };
        let outcome = outcome.unwrap_or_else(|reason| Status::SignedOut(Some(reason)));
        if let Status::SignedIn(session) = &outcome {
            account.keep(Some(session));
        }
        *account.status() = outcome;
        if let Some(stream) = &mut stream {
            reply(stream, "200 OK", message);
            focus();
        }
    }
}

fn read_request(stream: &mut TcpStream, buffer: &mut [u8]) -> io::Result<usize> {
    // Windows inherits the listener's nonblocking mode, which bypasses read timeouts.
    stream.set_nonblocking(false)?;
    let deadline = Instant::now() + Duration::from_secs(1);
    let mut length = 0;
    while length < buffer.len() && Instant::now() < deadline {
        stream.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
        let read = stream.read(&mut buffer[length..])?;
        if read == 0 {
            break;
        }
        let start = length.saturating_sub(3);
        length += read;
        if buffer[start..length]
            .windows(4)
            .any(|bytes| bytes == b"\r\n\r\n")
        {
            return Ok(length);
        }
    }
    Err(io::Error::other(FAILED))
}

fn reply(stream: &mut TcpStream, status: &str, message: &str) {
    if stream
        .set_write_timeout(Some(Duration::from_secs(1)))
        .is_ok()
    {
        drop(write!(
            stream,
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\
             Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
             Content-Security-Policy: default-src 'none'\r\nContent-Length: {}\r\n\r\n{message}",
            message.len()
        ));
    }
}

/// What the server answers to a sign-in from the app.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Opened {
    token: String,
    name: String,
    session_id: String,
    expires_at: u64,
}

fn valid_id(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix).is_some_and(|tail| {
        !tail.is_empty() && tail.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}

impl Session {
    fn new(opened: Opened) -> Option<Self> {
        let Opened {
            token,
            name,
            session_id: sid,
            expires_at: expires,
        } = opened;
        (is_code(token.as_bytes()) && valid_id(&sid, "session_") && expires > now()).then_some(
            Self {
                token,
                name,
                sid,
                expires,
            },
        )
    }
}

impl Provider {
    /// Where the browser returns to in this app. Each server has a return address of its own,
    /// which comes from the origin that this app was started with.
    fn return_path(&self, visit: &Visit<'_>) -> String {
        let end = match visit {
            Visit::SignIn(_) => "callback",
            Visit::SignOut(_) => "signed-out",
        };
        let origin = self.origin.origin().ascii_serialization();
        if origin == ZOBRIST_APP {
            return format!("/desktop/{end}");
        }
        let (_, server) = origin.split_once("://").unwrap_or(("", &origin));
        format!("/desktop/{server}/{end}")
    }

    /// Sends one request to the server and reads at most 64 KiB of a good answer.
    fn ask(
        &self,
        path: &str,
        request: impl FnOnce(&ureq::Agent, &str) -> Result<Response<Body>, ureq::Error>,
    ) -> Result<(u16, Vec<u8>), &'static str> {
        let address = format!("{}{path}", self.origin.origin().ascii_serialization());
        let mut response = request(&self.agent, &address).map_err(|_| UNREACHABLE)?;
        let status = response.status().as_u16();
        let body = if status == 200 {
            response
                .body_mut()
                .with_config()
                .limit(64 * 1024)
                .read_to_vec()
                .map_err(|_| UNREACHABLE)?
        } else {
            Vec::new()
        };
        Ok((status, body))
    }

    /// The server can move to another `WorkOS` application, so every sign-in asks again.
    fn client_id(&self) -> Result<String, &'static str> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Client {
            client_id: String,
        }
        match self.ask("/auth/desktop", |agent, address| agent.get(address).call())? {
            (200, body) => serde_json::from_slice::<Client>(&body)
                .ok()
                .map(|client| client.client_id)
                .filter(|id| valid_id(id, "client_"))
                .ok_or(FAILED),
            (404, _) => Err(NOT_OFFERED),
            _ => Err(UNREACHABLE),
        }
    }

    /// Lets the server turn the code of the browser into a session of the same account as on
    /// the web.
    fn redeem(&self, code: &str, verifier: &str) -> Result<Session, &'static str> {
        let request = serde_json::json!({ "code": code, "verifier": verifier }).to_string();
        let answer = self.ask("/auth/desktop", |agent, address| {
            agent
                .post(address)
                .header("Content-Type", "application/json")
                .header("Origin", self.origin.origin().ascii_serialization())
                .send(request.as_bytes())
        })?;
        match answer {
            (200, body) => serde_json::from_slice(&body)
                .ok()
                .and_then(Session::new)
                .ok_or(FAILED),
            (403, _) => Err(DENIED),
            (404, _) => Err(NOT_OFFERED),
            _ => Err(UNREACHABLE),
        }
    }

    /// Whether the server no longer knows the session.
    fn end(&self, token: &str) -> bool {
        let answer = self.ask("/auth/desktop/logout", |agent, address| {
            agent
                .post(address)
                .header("Authorization", format!("Bearer {token}"))
                .header("Origin", self.origin.origin().ascii_serialization())
                .send_empty()
        });
        matches!(answer, Ok((204 | 401, _)))
    }
}

#[cfg(test)]
impl ZobristAccount {
    /// An account for tests, signed out or signed in with this token at a server.
    pub(super) fn sample(origin: &str, token: Option<&str>) -> Self {
        let origin = Url::parse(origin).unwrap();
        let account = Self::with(
            Some(Provider {
                agent: agent(&origin),
                workos: "https://api.workos.com".to_owned(),
                origin,
            }),
            None,
        );
        if let Some(token) = token {
            account.sign_in_with(token);
        }
        account
    }

    pub(super) fn sign_in_with(&self, token: &str) {
        *self.status() = Status::SignedIn(Session {
            token: token.to_owned(),
            name: "Alice".to_owned(),
            sid: "session_Example".to_owned(),
            expires: u64::MAX,
        });
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::super::SharedGames;
    use super::super::cloud::{CloudRequest, CloudState};
    use super::*;

    const TOKEN: &str = "synthetic-session-token-0123456789abcdefghi";
    /// Nothing listens here, and the tests that name it send nothing.
    const UNUSED: &str = "http://127.0.0.1:9";

    fn provider(origin: &str) -> Provider {
        let origin = Url::parse(origin).unwrap();
        Provider {
            agent: agent(&origin),
            workos: "https://api.workos.com".to_owned(),
            origin,
        }
    }

    /// Gives these answers in turn, and hands over the requests they were for.
    fn server(answers: Vec<(u16, Value)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let requests = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, answer) in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut bytes = [0; 4096];
                loop {
                    let read = stream.read(&mut bytes).unwrap();
                    request.extend_from_slice(&bytes[..read]);
                    let text = String::from_utf8_lossy(&request).to_lowercase();
                    let length = text
                        .split_once("content-length: ")
                        .and_then(|(_, rest)| rest.lines().next()?.parse().ok())
                        .unwrap_or(0);
                    if let Some((_, body)) = text.split_once("\r\n\r\n")
                        && body.len() >= length
                    {
                        break;
                    }
                }
                requests.push(String::from_utf8(request).unwrap());
                let answer = answer.to_string();
                write!(
                    stream,
                    "HTTP/1.1 {status} Fixture\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{answer}",
                    answer.len()
                )
                .unwrap();
            }
            requests
        });
        (origin, requests)
    }

    fn opened() -> Value {
        json!({"token": TOKEN, "name": "Alice", "sessionId": "session_Example", "expiresAt": now() + 300})
    }

    #[test]
    fn the_server_turns_the_browser_code_into_a_session_until_expiry() {
        let (origin, requests) = server(vec![(200, opened())]);
        let session = provider(&origin).redeem("example", "verifier").unwrap();
        let request = requests.join().unwrap().remove(0);
        assert!(request.starts_with("POST /auth/desktop HTTP/1.1\r\n"));
        assert!(
            request
                .to_lowercase()
                .contains(&format!("\r\norigin: {origin}\r\n"))
        );
        assert!(request.ends_with(r#"{"code":"example","verifier":"verifier"}"#));
        assert_eq!(session.token, TOKEN);

        let expires = session.expires;
        let mut status = Status::SignedIn(session);
        assert_eq!(
            serde_json::to_value(status.row(expires - 2)).unwrap(),
            json!({"state":"SignedIn", "name":"Alice", "checkAfter":2})
        );
        status.expire(expires);
        assert_eq!(
            serde_json::to_value(status.row(expires)).unwrap(),
            json!({"state":"SignedOut", "message":"Your session expired. Sign in again."})
        );
    }

    #[test]
    fn a_failed_sign_in_says_why() {
        for (status, message) in [
            (403, "Google sign-in was refused. Try again."),
            (
                404,
                "Zobrist Cloud does not offer this sign-in yet. Try again later.",
            ),
            (
                502,
                "Zobrist Cloud could not be reached. Check your connection and try again.",
            ),
        ] {
            let (origin, _requests) = server(vec![(status, json!({"error": "private"}))]);
            assert_eq!(
                provider(&origin).redeem("example", "verifier").err(),
                Some(message)
            );
        }
        for (field, value) in [
            ("token", json!("short")),
            ("token", json!("synthetic session token 0123456789abcdef")),
            ("sessionId", json!("session_a&return_to=elsewhere")),
            ("expiresAt", json!(now())),
        ] {
            let mut answer = opened();
            answer[field] = value;
            let (origin, _requests) = server(vec![(200, answer)]);
            assert_eq!(
                provider(&origin).redeem("example", "verifier").err(),
                Some("Could not sign in to Zobrist. Try again.")
            );
        }
    }

    #[test]
    fn a_server_without_the_sign_in_opens_no_browser() {
        let (origin, _requests) = server(vec![(404, json!({}))]);
        let account = ZobristAccount::with(Some(provider(&origin)), None);
        let row = account.apply(
            ZobristAction::SignIn,
            |_| Err(io::Error::other("a browser opened")),
            || {},
        );
        assert_eq!(
            row,
            ZobristRow::SignedOut {
                message: Some(
                    "Zobrist Cloud does not offer this sign-in yet. Try again later.".to_owned()
                )
            }
        );
    }

    #[test]
    fn a_session_outlives_the_app_only_at_its_own_server() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let open =
            |origin| ZobristAccount::with(Some(provider(origin)), Some(directory.path().into()));
        let account = open(UNUSED);
        account.sign_in_with(TOKEN);
        if let Status::SignedIn(session) = &*account.status() {
            account.keep(Some(session));
        }
        assert!(open(UNUSED).cloud_access().is_ok());
        assert_eq!(
            open("http://127.0.0.1:10").cloud_access().err(),
            Some(CloudRefusal::SignedOut)
        );
        account.refused("another-token");
        assert!(open(UNUSED).cloud_access().is_ok());
        account.refused(TOKEN);
        assert_eq!(
            account.status().row(now()),
            ZobristRow::SignedOut {
                message: Some("Your session expired. Sign in again.".to_owned())
            }
        );
        assert_eq!(
            open(UNUSED).cloud_access().err(),
            Some(CloudRefusal::SignedOut)
        );
        Ok(())
    }

    #[test]
    fn a_visit_moves_the_end_of_the_session_only_if_the_server_names_it() {
        let (first, later) = (now() + 300, now() + 2_592_000);
        let profile = json!({"id": "workos:0123abcd", "collections": []});
        let mut extended = profile.clone();
        extended["expiresAt"] = json!(later);
        let (origin, _requests) = server(vec![(200, profile), (200, extended)]);
        let directory = tempfile::tempdir().unwrap();
        let open = || ZobristAccount::with(Some(provider(&origin)), Some(directory.path().into()));
        let session = Session {
            token: TOKEN.to_owned(),
            name: "Alice".to_owned(),
            sid: "session_Example".to_owned(),
            expires: first,
        };
        let account = open();
        account.keep(Some(&session));
        *account.status() = Status::SignedIn(session);
        let cloud = CloudState::new(None, account.clone());

        for end in [first, later] {
            let answer = cloud.answer(CloudRequest::ConnectCloud, &SharedGames::default());
            assert_eq!(
                serde_json::to_value(answer).unwrap()["answer"],
                json!({"type": "Connected", "collections": []})
            );
            for account in [&account, &open()] {
                assert!(matches!(
                    &*account.status(),
                    Status::SignedIn(session) if session.expires == end
                ));
            }
        }
    }

    #[test]
    fn browser_failure_does_not_restore_a_signed_out_session() {
        let (origin, requests) = server(vec![
            (204, json!({})),
            (200, json!({"clientId": "client_preview"})),
        ]);
        let account = ZobristAccount::with(Some(provider(&origin)), None);
        account.sign_in_with(TOKEN);
        for (action, message) in [
            (
                ZobristAction::SignOut,
                "Signed out on this device. WorkOS sign-out could not be confirmed in the browser.",
            ),
            (
                ZobristAction::SignIn,
                "Could not open your browser. Try again.",
            ),
        ] {
            let row = account.apply(action, |_| Err(io::Error::other("private")), || {});
            assert_eq!(
                row,
                ZobristRow::SignedOut {
                    message: Some(message.to_owned())
                }
            );
        }
        let sign_out = requests.join().unwrap().remove(0);
        assert!(sign_out.starts_with("POST /auth/desktop/logout HTTP/1.1\r\n"));
        assert!(
            sign_out
                .to_lowercase()
                .contains(&format!("\r\nauthorization: bearer {TOKEN}\r\n"))
        );
    }

    #[test]
    fn a_sign_out_that_the_server_missed_says_so() {
        let (origin, _requests) = server(vec![(500, json!({}))]);
        let account = ZobristAccount::sample(&origin, Some(TOKEN));
        let row = account.apply(
            ZobristAction::SignOut,
            |_| Err(io::Error::other("a browser opened")),
            || {},
        );
        assert_eq!(
            row,
            ZobristRow::SignedOut {
                message: Some("Signed out on this device. Zobrist Cloud could not be reached, so your session there ends later by itself.".to_owned())
            }
        );
    }

    #[test]
    fn only_a_single_matching_browser_return_is_accepted() {
        let attempt = Attempt::listen(&provider(UNUSED), &Visit::SignIn("client_preview")).unwrap();
        let state = &attempt.proof.as_ref().unwrap().state;
        let host = &attempt.host;
        let callback = |path: &str, host: &str| {
            attempt.callback(format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes())
        };
        let path = format!("/desktop/127.0.0.1:9/callback?state={state}&code=example");
        assert!(callback(&path, "localhost").is_none());
        assert!(callback(&path, &format!("{host}\r\nHost: {host}")).is_none());
        assert!(callback(&path.replace(state.as_str(), "wrong"), host).is_none());
        assert!(callback(&path.replace("desktop", "auth"), host).is_none());
        assert!(callback(&format!("{path}&state={state}"), host).is_none());
        assert!(callback(&format!("{path}&code=again"), host).is_none());
        assert!(callback(&format!("{path}&error=denied"), host).is_none());
        assert!(matches!(callback(&path, host), Some(Return::SignIn(code)) if code == "example"));
    }

    #[test]
    fn each_server_gets_its_own_return_address() {
        for (origin, folder) in [
            ("https://zobrist.app", "/desktop"),
            ("https://zobrist.app:443/", "/desktop"),
            ("https://zobrist.app:8443", "/desktop/zobrist.app:8443"),
            ("https://zobrist.app.", "/desktop/zobrist.app."),
            ("https://www.zobrist.app", "/desktop/www.zobrist.app"),
            (
                "https://zobrist.app.example.org",
                "/desktop/zobrist.app.example.org",
            ),
            ("http://127.0.0.1:4000", "/desktop/127.0.0.1:4000"),
            ("http://[::1]:4000", "/desktop/[::1]:4000"),
        ] {
            let provider = provider(origin);
            for (visit, name, end) in [
                (Visit::SignIn("client_preview"), "redirect_uri", "callback"),
                (Visit::SignOut("session_Example"), "return_to", "signed-out"),
            ] {
                let attempt = Attempt::listen(&provider, &visit).unwrap();
                let path = format!("{folder}/{end}");
                let (_, sent) = attempt
                    .address
                    .query_pairs()
                    .find(|(key, _)| key == name)
                    .unwrap();
                assert_eq!(sent, format!("http://{}{path}", attempt.host));
                let query = attempt
                    .proof
                    .as_ref()
                    .map_or_default(|proof| format!("?state={}&code=example", proof.state));
                let accepted = |path: &str| {
                    let host = &attempt.host;
                    let request = format!("GET {path}{query} HTTP/1.1\r\nHost: {host}\r\n\r\n");
                    attempt.callback(request.as_bytes()).is_some()
                };
                assert!(accepted(&path), "{origin}");
                for other in [
                    format!("/desktop/{end}"),
                    format!("/desktop/./{end}"),
                    format!("/desktop/example.org/{end}"),
                ] {
                    assert_eq!(accepted(&other), other == path, "{origin} {other}");
                }
            }
        }
    }

    #[test]
    fn accepts_a_browser_request_split_across_writes() {
        let mut attempt =
            Attempt::listen(&provider(UNUSED), &Visit::SignIn("client_preview")).unwrap();
        let state = &attempt.proof.as_ref().unwrap().state;
        let mut browser = TcpStream::connect(&attempt.host).unwrap();
        write!(
            browser,
            "GET /desktop/127.0.0.1:9/callback?state={state}&code=example HTTP/1.1\r\n"
        )
        .unwrap();
        let host = attempt.host.clone();
        let rest = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            write!(browser, "Host: {host}\r\n\r\n")
        });
        let ticket = Arc::new(());
        attempt.deadline = Instant::now() + Duration::from_secs(2);
        let result = attempt.receive(&Arc::downgrade(&ticket));
        rest.join().unwrap().unwrap();
        assert!(matches!(result, Ok((_, Return::SignIn(code))) if code == "example"));
    }

    #[test]
    fn deadline_ends_an_attempt_without_opening_a_browser() {
        let mut attempt =
            Attempt::listen(&provider(UNUSED), &Visit::SignIn("client_preview")).unwrap();
        attempt.deadline = Instant::now();
        let ticket = Arc::new(());
        let pending = Arc::downgrade(&ticket);
        let account = ZobristAccount::with(Some(provider(UNUSED)), None);
        *account.status() = Status::Waiting {
            _ticket: ticket,
            signing_out: false,
        };
        attempt.finish(&provider(UNUSED), &account, &pending, || {});
        assert_eq!(
            account.status().row(now()),
            ZobristRow::SignedOut {
                message: Some("Sign-in timed out. Try again.".to_owned()),
            }
        );
    }
}
