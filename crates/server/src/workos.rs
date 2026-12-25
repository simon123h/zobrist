use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::rejection::{FormRejection, QueryRejection};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Extension, Form, Json, Router};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use constant_time_eq::constant_time_eq;
use hmac::{Hmac, KeyInit as _, Mac as _};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::task::spawn_blocking;
use url::Url;

use crate::accounts::{Collection, User};
use crate::https_agent;
use crate::origin::{Origin, single};
use crate::storage::{SignUpMethod, SignedUp, Storage};

const COOKIE: &str = "zobrist_session";
pub(super) const NONCE: &str = "x-zobrist-session";

const ATTEMPT_SECONDS: u64 = 600;
const USED_ATTEMPT_LIMIT: usize = 1024;
const ACTIVE_SESSION_LIMIT: usize = 128;
const ACCOUNT_SESSION_LIMIT: usize = 4;

pub(super) struct WorkOs {
    client_id: String,
    collections: Vec<Collection>,
    origin: Origin,
    storage: Storage,
    attempts: Hmac<Sha256>,
    browsers: Mutex<Browsers>,
    opened: AtomicU64,
}

#[derive(Default)]
struct Browsers {
    /// The states of the attempts that came back last, so that each works once.
    used_attempts: VecDeque<String>,
    sessions: HashMap<String, Session>,
}

#[derive(Clone, Copy)]
pub(super) enum Method {
    Google,
    /// The page of `WorkOS` that asks for an email address. It can offer Google too.
    Email,
}

impl Method {
    fn provider(self) -> &'static str {
        match self {
            Self::Google => "GoogleOAuth",
            Self::Email => "authkit",
        }
    }

    fn accepts(self, method: &str, profile: &Profile) -> bool {
        profile.email_verified
            && match self {
                Self::Google => method == "GoogleOAuth",
                Self::Email => matches!(method, "Password" | "MagicAuth" | "GoogleOAuth"),
            }
    }
}

impl Browsers {
    fn count(&self, matches: impl Fn(&Session) -> bool) -> usize {
        self.sessions
            .values()
            .filter(|session| matches(session))
            .count()
    }

    fn end_oldest(&mut self, matches: impl Fn(&Session) -> bool) {
        let oldest = self
            .sessions
            .iter()
            .filter(|(_, session)| matches(session))
            .min_by_key(|(_, session)| session.opened)
            .map(|(id, _)| id.clone());
        if let Some(oldest) = oldest {
            self.sessions.remove(&oldest);
        }
    }
}

struct Session {
    user: User,
    nonce: String,
    sid: String,
    expires: u64,
    opened: u64,
}

impl WorkOs {
    pub(super) fn new(
        client_id: String,
        collections: Vec<Collection>,
        origin: Origin,
        storage: Storage,
    ) -> Option<Self> {
        let mut key = [0; 32];
        getrandom::fill(&mut key).ok()?;
        Some(Self {
            client_id,
            collections,
            origin,
            storage,
            attempts: Hmac::new_from_slice(&key).ok()?,
            browsers: Mutex::default(),
            opened: AtomicU64::new(0),
        })
    }

    fn browsers(&self) -> Result<MutexGuard<'_, Browsers>, Failure> {
        let mut browsers = self.browsers.lock().map_err(|_| Failure::Failed)?;
        let now = now();
        browsers.sessions.retain(|_, session| session.expires > now);
        Ok(browsers)
    }

    pub(super) fn identify(&self, headers: &HeaderMap) -> Option<User> {
        if !self.origin.matches_host(headers) {
            return None;
        }
        let browsers = self.browsers().ok()?;
        let session = browsers.sessions.get(cookie(headers)?)?;
        (single(headers, NONCE)? == session.nonce).then(|| session.user.clone())
    }

    /// The browser alone carries a sign-in under way, as a random number, the time it ends
    /// and its provider. Everything secret about it derives from those and a key that only this
    /// process knows.
    fn attempt_secret(&self, purpose: &str, attempt: &str) -> String {
        let mut code = self.attempts.clone();
        code.update(format!("{purpose}.{attempt}").as_bytes());
        URL_SAFE_NO_PAD.encode(code.finalize().into_bytes())
    }

    /// Accepts each attempt once. The state that comes back proves that it began here.
    pub(super) fn use_attempt(&self, attempt: &str, now: u64) -> Result<(Method, String), Failure> {
        let mut parts = attempt.split('.');
        let (Some(_), Some(expires), Some(provider), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(Failure::Failed);
        };
        let method = [Method::Google, Method::Email]
            .into_iter()
            .find(|method| method.provider() == provider)
            .ok_or(Failure::Failed)?;
        if expires.parse::<u64>().map_err(|_| Failure::Failed)? <= now {
            return Err(Failure::Failed);
        }
        let state = self.attempt_secret("state", attempt);
        let mut browsers = self.browsers()?;
        if browsers.used_attempts.contains(&state) {
            return Err(Failure::Failed);
        }
        if browsers.used_attempts.len() >= USED_ATTEMPT_LIMIT {
            browsers.used_attempts.pop_front();
        }
        browsers.used_attempts.push_back(state.clone());
        Ok((method, state))
    }

    fn next_opened(&self) -> u64 {
        self.opened.fetch_add(1, Ordering::Relaxed)
    }
}

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn cookie(headers: &HeaderMap) -> Option<&str> {
    let mut cookies = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .filter_map(|(name, value)| (name == COOKIE).then_some(value));
    let value = cookies.next()?;
    cookies.next().is_none().then_some(value)
}

fn random() -> Result<String, Failure> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| Failure::Failed)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(super) enum Failure {
    Cancelled,
    Denied,
    Failed,
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        Redirect::to(match self {
            Self::Cancelled => "/?login=cancelled",
            Self::Denied => "/?login=denied",
            Self::Failed => "/?login=failed",
        })
        .into_response()
    }
}

pub(super) type Exchange = fn(&Value) -> Result<Vec<u8>, Failure>;

pub(super) fn routes(
    workos: Option<Arc<WorkOs>>,
    port: u16,
    exchange: Exchange,
) -> Result<Router, &'static str> {
    let routes = if let Some(workos) = workos {
        let routes = Router::new()
            .route("/auth/session", get(session))
            .route("/auth/google", post(start).layer(Extension(Method::Google)))
            .route("/auth/email", post(start).layer(Extension(Method::Email)))
            .route("/auth/callback", get(callback).layer(Extension(exchange)))
            .route("/auth/logout", post(logout))
            .with_state(workos.clone());
        if matches!(workos.origin, Origin::Local) {
            if port != 8134 {
                return Err("WorkOS sign-in requires port 8134.");
            }
            workos.origin.protect(routes)
        } else {
            routes
        }
    } else {
        Router::new().route(
            "/auth/session",
            get(|| async { Json(json!({"google":false, "nonce":null, "expiresAt":null})) }),
        )
    };
    Ok(
        routes.layer(middleware::map_response(|mut response: Response| async {
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response.headers_mut().insert(
                header::REFERRER_POLICY,
                HeaderValue::from_static("no-referrer"),
            );
            response
        })),
    )
}

async fn session(
    State(workos): State<Arc<WorkOs>>,
    headers: HeaderMap,
) -> Result<Json<Value>, Failure> {
    let browsers = workos.browsers()?;
    let active = cookie(&headers).and_then(|id| browsers.sessions.get(id));
    Ok(Json(json!({
        "google": true,
        "nonce": active.map(|session| &session.nonce),
        "expiresAt": active.map(|session| session.expires),
    })))
}

impl WorkOs {
    fn redirect(&self, url: &str, id: &str, lifetime: u64) -> Response {
        let mut cookie =
            format!("{COOKIE}={id}; Path=/; HttpOnly; SameSite=Lax; Max-Age={lifetime}");
        if matches!(self.origin, Origin::Https(_)) {
            cookie.push_str("; Secure");
        }
        ([(header::SET_COOKIE, cookie)], Redirect::to(url)).into_response()
    }
}

async fn start(
    State(workos): State<Arc<WorkOs>>,
    Extension(method): Extension<Method>,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    if let Some(previous) = cookie(&headers)
        && workos.browsers()?.sessions.contains_key(previous)
    {
        return Err(Failure::Failed);
    }
    let attempt = format!(
        "{}.{}.{}",
        random()?,
        now() + ATTEMPT_SECONDS,
        method.provider()
    );
    let state = workos.attempt_secret("state", &attempt);
    let verifier = workos.attempt_secret("verifier", &attempt);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = Url::parse("https://api.workos.com/user_management/authorize")
        .map_err(|_| Failure::Failed)?;
    url.query_pairs_mut().extend_pairs([
        ("client_id", workos.client_id.as_str()),
        (
            "redirect_uri",
            &format!("{}/auth/callback", workos.origin.as_str()),
        ),
        ("response_type", "code"),
        ("provider", method.provider()),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);
    Ok(workos.redirect(url.as_str(), &attempt, ATTEMPT_SECONDS))
}

#[derive(Deserialize)]
struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

async fn callback(
    State(workos): State<Arc<WorkOs>>,
    Extension(exchange): Extension<Exchange>,
    headers: HeaderMap,
    query: Result<Query<Callback>, QueryRejection>,
) -> Result<Response, Failure> {
    let attempt = cookie(&headers).ok_or(Failure::Failed)?;
    let (method, state) = workos.use_attempt(attempt, now())?;
    let Query(query) = query.map_err(|_| Failure::Failed)?;
    if !constant_time_eq(query.state.as_bytes(), state.as_bytes()) {
        return Err(Failure::Failed);
    }
    let code = match (query.code, query.error.as_deref()) {
        (Some(code), None) if !code.is_empty() => code,
        (None, Some("access_denied")) => return Err(Failure::Cancelled),
        (None, Some(_)) => return Err(Failure::Denied),
        _ => return Err(Failure::Failed),
    };
    let request = json!({
        "client_id":workos.client_id,
        "grant_type":"authorization_code",
        "code":code,
        "code_verifier":workos.attempt_secret("verifier", attempt),
    });
    let service = workos.clone();
    let session =
        spawn_blocking(move || service.session_from_exchange(method, &exchange(&request)?))
            .await
            .map_err(|_| Failure::Failed)??;
    let lifetime = session.expires.saturating_sub(now());
    let id = random()?;
    let mut browsers = workos.browsers()?;
    if lifetime == 0 {
        return Err(Failure::Failed);
    }
    let own = |open: &Session| open.user.id == session.user.id;
    if browsers.count(own) >= ACCOUNT_SESSION_LIMIT {
        browsers.end_oldest(own);
    }
    let active = |open: &Session| workos.storage.is_active(&open.user.id);
    // The number of accounts that may wait limits the sessions of waiting accounts.
    if active(&session) && browsers.count(active) >= ACTIVE_SESSION_LIMIT {
        return Err(Failure::Failed);
    }
    browsers.sessions.insert(id.clone(), session);
    Ok(workos.redirect("/", &id, lifetime))
}

pub(super) fn exchange(request: &Value) -> Result<Vec<u8>, Failure> {
    let mut response = https_agent()
        .post("https://api.workos.com/user_management/authenticate")
        .header("Content-Type", "application/json")
        .send(request.to_string().as_bytes())
        .map_err(|_| Failure::Failed)?;
    if response.status().is_client_error() {
        return Err(Failure::Denied);
    }
    if response.status() != StatusCode::OK {
        return Err(Failure::Failed);
    }
    response
        .body_mut()
        .with_config()
        .limit(256 * 1024)
        .read_to_vec()
        .map_err(|_| Failure::Failed)
}

#[derive(Deserialize)]
struct AuthenticationResponse {
    user: Profile,
    access_token: String,
    authentication_method: Option<String>,
    impersonator: Option<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
struct Profile {
    id: String,
    email: String,
    #[serde(default)]
    email_verified: bool,
    first_name: Option<String>,
    last_name: Option<String>,
}

#[derive(Deserialize)]
struct Claims {
    client_id: String,
    sub: String,
    sid: String,
    exp: u64,
}

impl WorkOs {
    fn session_from_exchange(&self, method: Method, bytes: &[u8]) -> Result<Session, Failure> {
        let response: AuthenticationResponse =
            serde_json::from_slice(bytes).map_err(|_| Failure::Failed)?;
        let mut parts = response.access_token.split('.');
        let (Some(header), Some(payload), Some(signature), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(Failure::Failed);
        };
        let payload = URL_SAFE_NO_PAD
            .decode(payload)
            .map_err(|_| Failure::Failed)?;
        let claims: Claims = serde_json::from_slice(&payload).map_err(|_| Failure::Failed)?;
        let profile = response.user;
        if header.is_empty()
            || signature.is_empty()
            || response.impersonator.is_some()
            || !response
                .authentication_method
                .as_deref()
                .is_some_and(|used| method.accepts(used, &profile))
            || claims.client_id != self.client_id
            || claims.sub != profile.id
            || !provider_id(&claims.sub, "user_")
            || !provider_id(&claims.sid, "session_")
            || claims.exp <= now()
        {
            return Err(Failure::Denied);
        }
        let signed_in = SignedUp {
            time: now(),
            method: if response.authentication_method.as_deref() == Some("GoogleOAuth") {
                SignUpMethod::Google
            } else {
                SignUpMethod::Email
            },
        };
        let name = format!(
            "{} {}",
            profile.first_name.unwrap_or_default(),
            profile.last_name.unwrap_or_default()
        );
        let name = name.trim();
        let user = User {
            id: account_id(&self.client_id, &profile.id),
            name: if name.is_empty() {
                &profile.email
            } else {
                name
            }
            .to_owned(),
            collections: self.collections.clone(),
        };
        self.storage
            .sign_in(&user.id, &user.name, &profile.email, signed_in)
            .map_err(|_| Failure::Failed)?;
        Ok(Session {
            user,
            nonce: random()?,
            sid: claims.sid,
            expires: claims.exp,
            opened: self.next_opened(),
        })
    }
}

/// Depends on nothing that a person can change, such as an email address or a way to sign in.
pub(super) fn account_id(client_id: &str, user: &str) -> String {
    let key = Sha256::digest(format!("{client_id}\0{user}"));
    format!("workos:{}", hex::encode(key))
}

pub(super) fn provider_id(value: &str, prefix: &str) -> bool {
    value
        .strip_prefix(prefix)
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

#[derive(Deserialize)]
struct Logout {
    nonce: String,
}

async fn logout(
    State(workos): State<Arc<WorkOs>>,
    headers: HeaderMap,
    form: Result<Form<Logout>, FormRejection>,
) -> Result<Response, Failure> {
    let Form(form) = form.map_err(|_| Failure::Failed)?;
    let id = cookie(&headers).ok_or(Failure::Failed)?;
    let mut browsers = workos.browsers()?;
    let session = browsers.sessions.get(id).ok_or(Failure::Failed)?;
    if session.nonce != form.nonce {
        return Err(Failure::Failed);
    }
    let mut url = Url::parse("https://api.workos.com/user_management/sessions/logout")
        .map_err(|_| Failure::Failed)?;
    url.query_pairs_mut()
        .append_pair("session_id", &session.sid);
    if let Origin::Https(origin) = &workos.origin {
        url.query_pairs_mut()
            .append_pair("return_to", origin.as_str());
    }
    browsers.sessions.remove(id);
    Ok(workos.redirect(url.as_str(), "", 0))
}
