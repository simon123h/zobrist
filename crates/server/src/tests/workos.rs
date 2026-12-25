use std::collections::HashSet;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode, header};
use axum::response::Response;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use url::Url;

use super::{Preview, arguments, router};
use crate::origin::Origin;
use crate::reports::Reports;
use crate::storage::{Limits, SignUp, Storage};
use crate::workos::{Failure, WorkOs, account_id, now};

const HOST: &str = "127.0.0.1:8134";
const ORIGIN: &str = "http://127.0.0.1:8134";
const NONCE: &str = "X-Zobrist-Session";

pub(super) fn exchange(request: &Value) -> Result<Vec<u8>, Failure> {
    let (challenge, account) = request["code"].as_str().unwrap().split_once('.').unwrap();
    let verifier = request["code_verifier"].as_str().unwrap();
    if !(43..=128).contains(&verifier.len())
        || URL_SAFE_NO_PAD.encode(Sha256::digest(verifier)) != challenge
        || request["grant_type"] != "authorization_code"
        || request["client_id"] != "client_preview"
        || request.as_object().unwrap().len() != 4
    {
        return Err(Failure::Denied);
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let mut claims = json!({"client_id":"client_preview","sub":format!("user_{account}"),
        "sid":"session_Example", "exp":now+300});
    let mut response = json!({
        "user":{"id":claims["sub"],"first_name":"Alice","last_name":null,"email":"same@example.test",
            "email_verified":true},
        "authentication_method":"GoogleOAuth",
        "refresh_token":"unused",
    });
    match account {
        "Offline" => return Err(Failure::Failed),
        "Broken" => return Ok(b"{}".to_vec()),
        "Other" => claims["sub"] = json!("user_OtherAccount"),
        "Client" => claims["client_id"] = json!("client_wrong"),
        "Expired" => claims["exp"] = json!(now - 1),
        "Session" => claims["sid"] = json!("session_a&return_to=elsewhere"),
        "Impersonation" => response["impersonator"] = json!({"email":"someone@example.test"}),
        "Password" => response["authentication_method"] = json!("Password"),
        "Code" => {
            response["authentication_method"] = json!("MagicAuth");
            response["user"]["first_name"] = json!(null);
        }
        "Unverified" => {
            response["authentication_method"] = json!("Password");
            response["user"]["email_verified"] = json!(false);
        }
        "Unconfirmed" => response["user"]["email_verified"] = json!(false),
        "Passkey" => response["authentication_method"] = json!("Passkey"),
        "Missing" => {
            response
                .as_object_mut()
                .unwrap()
                .remove("authentication_method");
        }
        "One" | "Two" | "Malformed" => (),
        member
            if member.strip_prefix("Member").is_some_and(|number| {
                !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
            }) => {}
        _ => return Err(Failure::Denied),
    }
    let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
    response["access_token"] = match account {
        "Malformed" => json!(format!("header.{payload}")),
        _ => json!(format!("header.{payload}.signature")),
    };
    Ok(response.to_string().into_bytes())
}

fn get(path: &str, cookie: &str) -> Request<Body> {
    Request::get(path)
        .header(header::HOST, HOST)
        .header(header::COOKIE, cookie)
        .body(Body::empty())
        .unwrap()
}

fn form(path: &str, cookie: &str, origin: &str, body: String) -> Request<Body> {
    Request::post(path)
        .header(header::HOST, HOST)
        .header(header::ORIGIN, origin)
        .header(header::COOKIE, cookie)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from(body))
        .unwrap()
}

fn cookie(response: &Response, secure: bool) -> String {
    let value = response.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(value.contains("HttpOnly"));
    assert!(value.contains("SameSite=Lax"));
    assert!(value.contains("Path=/"));
    assert!(!value.contains("Domain="));
    assert_eq!(value.split("; ").any(|part| part == "Secure"), secure);
    value.split_once(';').unwrap().0.to_owned()
}

pub(super) struct Attempt {
    cookie: String,
    state: String,
    challenge: String,
}

impl Attempt {
    fn from_redirect(response: &Response, provider: &str, callback: &str, secure: bool) -> Self {
        let url = Url::parse(response.headers()[header::LOCATION].to_str().unwrap()).unwrap();
        assert_eq!(url.origin().ascii_serialization(), "https://api.workos.com");
        assert_eq!(url.path(), "/user_management/authorize");
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(params["provider"], provider);
        assert_eq!(params["redirect_uri"], callback);
        assert_eq!(params["response_type"], "code");
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(params["client_id"], "client_preview");
        assert_eq!(params.len(), 7);
        let cookie = cookie(response, secure);
        assert!(!cookie.contains(&*params["state"]));
        Self {
            cookie,
            state: params["state"].to_string(),
            challenge: params["code_challenge"].to_string(),
        }
    }

    pub(super) fn callback(&self, account: &str) -> Request<Body> {
        get(
            &format!(
                "/auth/callback?state={}&code={}.{account}",
                self.state, self.challenge
            ),
            &self.cookie,
        )
    }
}

pub(super) struct Browser {
    cookie: String,
    nonce: String,
}

impl Browser {
    pub(super) fn get(&self, path: &str) -> Request<Body> {
        let mut request = get(path, &self.cookie);
        request
            .headers_mut()
            .insert(NONCE, self.nonce.parse().unwrap());
        request
    }

    pub(super) fn save(&self, title: &str) -> Request<Body> {
        self.change(
            Method::POST,
            "/api/analyses",
            &json!({"title":title,"pgn":"1. c4 *"}),
        )
    }

    pub(super) fn change(&self, method: Method, path: &str, data: &Value) -> Request<Body> {
        Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, HOST)
            .header(header::COOKIE, &self.cookie)
            .header(NONCE, &self.nonce)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(data.to_string()))
            .unwrap()
    }

    pub(super) fn logout(&self) -> Request<Body> {
        form(
            "/auth/logout",
            &self.cookie,
            ORIGIN,
            format!("nonce={}", self.nonce),
        )
    }
}

impl Preview {
    /// Both test accounts administer, so that they need no approval.
    pub(super) fn google(mut settings: Value) -> Self {
        settings["administrators"] = json!(["user_One", "user_Two"]);
        let mut preview = Self::new();
        let path = preview.directory.path().join("config.json");
        let mut config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        config["workos"] = settings;
        fs::write(&path, config.to_string()).unwrap();
        preview.app = router(&path, None).unwrap();
        preview
    }

    pub(super) async fn auth(&self, request: Request<Body>, status: StatusCode) -> Response {
        let response = self.app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        assert!(
            !response
                .headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        );
        response
    }

    async fn metadata(&self, cookie: &str) -> Value {
        let response = self
            .auth(get("/auth/session", cookie), StatusCode::OK)
            .await;
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap()
    }

    pub(super) async fn start(&self) -> Attempt {
        self.start_with("/auth/google", "GoogleOAuth").await
    }

    async fn start_with(&self, path: &str, provider: &str) -> Attempt {
        let response = self
            .auth(form(path, "", ORIGIN, String::new()), StatusCode::SEE_OTHER)
            .await;
        Attempt::from_redirect(
            &response,
            provider,
            "http://127.0.0.1:8134/auth/callback",
            false,
        )
    }

    pub(super) async fn login(&self, account: &str) -> Browser {
        self.finish(self.start().await, account).await
    }

    async fn finish(&self, attempt: Attempt, account: &str) -> Browser {
        let response = self
            .auth(attempt.callback(account), StatusCode::SEE_OTHER)
            .await;
        assert_eq!(response.headers()[header::LOCATION], "/");
        let cookie = cookie(&response, false);
        assert_ne!(cookie, attempt.cookie);
        let data = self.metadata(&cookie).await;
        let nonce = data["nonce"].as_str().unwrap().to_owned();
        assert_ne!(nonce, "");
        let expires = data["expiresAt"].as_u64().unwrap();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert!(expires > now && expires <= now + 300);
        assert_eq!(
            data,
            json!({"google":true,"nonce":nonce,"expiresAt":expires})
        );
        Browser { cookie, nonce }
    }

    pub(super) async fn reject(&self, request: Request<Body>, location: &str) {
        let response = self.auth(request, StatusCode::SEE_OTHER).await;
        assert_eq!(response.headers()[header::LOCATION], location);
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        assert!(
            to_bytes(response.into_body(), 1024)
                .await
                .unwrap()
                .is_empty()
        );
    }
}

#[tokio::test]
async fn the_preview_requires_explicit_settings_and_valid_grants() {
    let preview = Preview::new();
    assert_eq!(
        preview.metadata("").await,
        json!({"google":false,"nonce":null,"expiresAt":null})
    );
    let start = form("/auth/google", "", ORIGIN, String::new());
    assert_eq!(
        preview.app.oneshot(start).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let path = preview.directory.path().join("config.json");
    let mut config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    for settings in [
        json!({"clientId":"client_preview","collections":["unknown"]}),
        json!({"clientId":"invalid"}),
        json!({"clientId":"client_preview","secret":"unsupported"}),
    ] {
        config["workos"] = settings;
        fs::write(&path, config.to_string()).unwrap();
        assert!(router(&path, None).is_err());
    }
    config["workos"] = json!({"clientId":"client_preview"});
    fs::write(&path, config.to_string()).unwrap();
    let wrong_port = arguments(&path, &["--port", "8135"]);
    assert!(crate::router(&wrong_port, Reports::default(), exchange).is_err());
}

#[tokio::test]
async fn sign_in_never_uses_a_matching_name_or_email_to_select_a_profile() {
    let mut preview =
        Preview::google(json!({"clientId":"client_preview","collections":["archive"]}));
    let code_id = preview.create_analysis().await;
    let first = preview.login("One").await;
    let profile = preview.api(first.get("/api/me"), StatusCode::OK).await;
    assert_eq!(
        profile,
        json!({"id":"workos:f3e11feade7a88e6c0532ad312001651c6c341d383c09a752761815fd8f79ba2",
        "name":"Alice", "email":"same@example.test", "state":"active",
        "storageBytes":1_073_741_824, "usedBytes":0, "administrator":true,"tier":"free", "collections":[{"id":"archive","name":"Archive"}]})
    );
    preview
        .api(
            first.get("/api/collections/club/games/1"),
            StatusCode::NOT_FOUND,
        )
        .await;
    preview
        .api(
            first.get("/api/collections/archive/games/1"),
            StatusCode::OK,
        )
        .await;
    preview
        .api(
            first.get(&format!("/api/analyses/{code_id}")),
            StatusCode::NOT_FOUND,
        )
        .await;
    let saved = preview.api(first.save("English"), StatusCode::OK).await;
    let path = format!("/api/analyses/{}/versions/1", saved["id"].as_str().unwrap());
    preview
        .get(&path, &preview.alice, StatusCode::NOT_FOUND)
        .await;
    let second = preview.login("Two").await;
    preview.api(second.get(&path), StatusCode::NOT_FOUND).await;
    assert_eq!(
        preview
            .api(second.get("/api/analyses"), StatusCode::OK)
            .await,
        json!({"items":[]})
    );
    preview.app = router(&preview.directory.path().join("config.json"), None).unwrap();
    preview
        .api(first.get("/api/me"), StatusCode::UNAUTHORIZED)
        .await;
    let same = preview.login("One").await;
    assert_eq!(preview.api(same.get(&path), StatusCode::OK).await, saved);
}

#[tokio::test]
async fn a_stale_tab_can_neither_use_nor_end_a_new_session() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let first = preview.login("One").await;
    assert_eq!(preview.metadata(&first.cookie).await["nonce"], first.nonce);
    assert_eq!(
        preview.api(first.get("/api/me"), StatusCode::OK).await["collections"],
        json!([])
    );
    preview
        .api(get("/api/me", &first.cookie), StatusCode::UNAUTHORIZED)
        .await;
    let response = preview.auth(first.logout(), StatusCode::SEE_OTHER).await;
    assert_eq!(cookie(&response, false), "zobrist_session=");
    assert_eq!(
        response.headers()[header::LOCATION],
        "https://api.workos.com/user_management/sessions/logout?session_id=session_Example"
    );
    assert!(
        response.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    assert_eq!(
        preview.metadata(&first.cookie).await,
        json!({"google":true,"nonce":null,"expiresAt":null})
    );
    preview
        .api(first.get("/api/me"), StatusCode::UNAUTHORIZED)
        .await;
    let current = preview.login("Two").await;
    let stale = Browser {
        cookie: current.cookie.clone(),
        nonce: first.nonce,
    };
    preview
        .api(stale.get("/api/analyses"), StatusCode::UNAUTHORIZED)
        .await;
    preview
        .api(stale.save("Old draft"), StatusCode::UNAUTHORIZED)
        .await;
    preview.reject(stale.logout(), "/?login=failed").await;
    assert_eq!(
        preview
            .api(current.get("/api/analyses"), StatusCode::OK)
            .await,
        json!({"items":[]})
    );
}

#[tokio::test]
async fn callbacks_are_bound_to_one_browser_and_one_attempt() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let attempt = preview.start().await;
    let mut wrong = attempt.callback("One");
    wrong.headers_mut().remove(header::COOKIE);
    preview.reject(wrong, "/?login=failed").await;
    let response = preview
        .auth(attempt.callback("One"), StatusCode::SEE_OTHER)
        .await;
    assert_eq!(response.headers()[header::LOCATION], "/");
    assert!(response.headers().contains_key(header::SET_COOKIE));
    preview
        .reject(attempt.callback("One"), "/?login=failed")
        .await;
    for (query, expected) in [
        (
            "error=access_denied&error_description=private",
            "/?login=cancelled",
        ),
        ("error=other", "/?login=denied"),
        ("code=invalid&error=access_denied", "/?login=failed"),
        ("code=a&code=b", "/?login=failed"),
    ] {
        let attempt = preview.start().await;
        let path = format!("/auth/callback?state={}&{query}", attempt.state);
        preview.reject(get(&path, &attempt.cookie), expected).await;
        preview
            .reject(attempt.callback("One"), "/?login=failed")
            .await;
    }
    let mut wrong = preview.start().await;
    wrong.state.push('a');
    preview
        .reject(wrong.callback("One"), "/?login=failed")
        .await;
}

#[tokio::test]
async fn failed_and_inconsistent_exchanges_never_open_a_session() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    for account in [
        "Denied",
        "Other",
        "Client",
        "Expired",
        "Session",
        "Impersonation",
        "Password",
        "Missing",
        "Offline",
        "Broken",
        "Malformed",
    ] {
        let attempt = preview.start().await;
        let expected = if matches!(account, "Broken" | "Offline" | "Malformed") {
            "/?login=failed"
        } else {
            "/?login=denied"
        };
        preview.reject(attempt.callback(account), expected).await;
        assert_eq!(
            preview.metadata(&attempt.cookie).await,
            json!({"google":true,"nonce":null,"expiresAt":null})
        );
        preview
            .api(get("/api/me", &attempt.cookie), StatusCode::UNAUTHORIZED)
            .await;
    }
}

#[tokio::test]
async fn an_email_account_waits_like_a_google_account() {
    let preview = Preview::google(json!({"clientId":"client_preview","collections":["archive"]}));
    for (account, name) in [("Password", "Alice"), ("Code", "same@example.test")] {
        let attempt = preview.start_with("/auth/email", "authkit").await;
        let browser = preview.finish(attempt, account).await;
        let profile = preview.api(browser.get("/api/me"), StatusCode::OK).await;
        assert_eq!(profile["name"], name);
        assert_eq!(profile["email"], "same@example.test");
        assert_eq!(profile["state"], "waiting");
        assert_eq!(profile["administrator"], false);
        assert_eq!(profile["collections"], json!([]));
        preview
            .api(browser.save("English"), StatusCode::FORBIDDEN)
            .await;
    }
}

#[tokio::test]
async fn one_person_keeps_one_account_with_google_and_email() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let google = preview.login("One").await;
    let saved = preview.api(google.save("English"), StatusCode::OK).await;
    let attempt = preview.start_with("/auth/email", "authkit").await;
    let email = preview.finish(attempt, "One").await;
    let path = format!("/api/analyses/{}/versions/1", saved["id"].as_str().unwrap());
    assert_eq!(preview.api(email.get(&path), StatusCode::OK).await, saved);
}

#[tokio::test]
async fn an_email_sign_in_needs_a_confirmed_address_and_a_known_method() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    for account in ["Unverified", "Passkey", "Missing", "Impersonation", "Other"] {
        let attempt = preview.start_with("/auth/email", "authkit").await;
        preview
            .reject(attempt.callback(account), "/?login=denied")
            .await;
    }
}

#[tokio::test]
async fn cookie_routes_reject_other_hosts_and_cross_origin_forms() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let browser = preview.login("One").await;
    let other = "http://127.0.0.1:8135";
    for request in [
        form("/auth/google", "", other, String::new()),
        form(
            "/auth/logout",
            &browser.cookie,
            other,
            format!("nonce={}", browser.nonce),
        ),
    ] {
        preview.auth(request, StatusCode::FORBIDDEN).await;
    }
    for path in ["/auth/session", "/auth/callback"] {
        let mut request = get(path, &browser.cookie);
        request
            .headers_mut()
            .insert(header::HOST, "localhost:8134".parse().unwrap());
        preview.auth(request, StatusCode::FORBIDDEN).await;
    }
    let mut request = browser.get("/api/me");
    request
        .headers_mut()
        .insert(header::HOST, "127.0.0.1:8135".parse().unwrap());
    preview.api(request, StatusCode::UNAUTHORIZED).await;
    let mut ambiguous = browser.get("/api/me");
    ambiguous
        .headers_mut()
        .append(header::COOKIE, browser.cookie.parse().unwrap());
    preview.api(ambiguous, StatusCode::UNAUTHORIZED).await;
    let mut mixed = browser.get("/api/me");
    mixed.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {}", preview.alice).parse().unwrap(),
    );
    preview.api(mixed, StatusCode::UNAUTHORIZED).await;
    preview.api(browser.get("/api/me"), StatusCode::OK).await;
}

const PUBLIC_ORIGIN: &str = "https://chess.example:8443";

fn proxied(mut request: Request<Body>) -> Request<Body> {
    let headers = request.headers_mut();
    headers.insert(header::HOST, "chess.example:8443".parse().unwrap());
    headers.insert(
        "forwarded",
        "host=other.example;proto=http".parse().unwrap(),
    );
    headers.insert("x-forwarded-host", "other.example".parse().unwrap());
    headers.insert("x-forwarded-proto", "http".parse().unwrap());
    request
}

#[tokio::test]
async fn https_sign_in_and_sign_out_use_the_configured_origin_only() {
    let mut preview =
        Preview::google(json!({"clientId":"client_preview","collections":["archive"]}));
    let options = arguments(
        &preview.directory.path().join("config.json"),
        &[
            "--bind",
            "0.0.0.0",
            "--port",
            "8135",
            "--public-origin",
            "https://chess.example:8443/",
        ],
    );
    preview.app = crate::router(&options, Reports::default(), exchange).unwrap();
    let start = || proxied(form("/auth/google", "", PUBLIC_ORIGIN, String::new()));
    let mut missing = start();
    missing.headers_mut().remove(header::ORIGIN);
    let mut duplicate = start();
    duplicate
        .headers_mut()
        .append(header::ORIGIN, PUBLIC_ORIGIN.parse().unwrap());
    for request in [
        missing,
        duplicate,
        proxied(form("/auth/google", "", ORIGIN, String::new())),
    ] {
        let denied = preview.auth(request, StatusCode::FORBIDDEN).await;
        assert!(!denied.headers().contains_key(header::LOCATION));
        assert!(!denied.headers().contains_key(header::SET_COOKIE));
    }
    let response = preview.auth(start(), StatusCode::SEE_OTHER).await;
    let attempt = Attempt::from_redirect(
        &response,
        "GoogleOAuth",
        "https://chess.example:8443/auth/callback",
        true,
    );
    preview
        .auth(attempt.callback("One"), StatusCode::FORBIDDEN)
        .await;
    let response = preview
        .auth(proxied(attempt.callback("One")), StatusCode::SEE_OTHER)
        .await;
    assert_eq!(response.headers()[header::LOCATION], "/");
    let session = cookie(&response, true);
    assert_ne!(session, attempt.cookie);
    let response = preview
        .auth(proxied(get("/auth/session", &session)), StatusCode::OK)
        .await;
    let metadata: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 1024).await.unwrap()).unwrap();
    let browser = Browser {
        cookie: session,
        nonce: metadata["nonce"].as_str().unwrap().to_owned(),
    };
    let profile = || proxied(browser.get("/api/me"));
    preview
        .api(
            proxied(get("/api/me", &browser.cookie)),
            StatusCode::UNAUTHORIZED,
        )
        .await;
    preview
        .api(
            proxied(browser.get("/api/collections/club/games/1")),
            StatusCode::NOT_FOUND,
        )
        .await;
    let logout = |origin| {
        proxied(form(
            "/auth/logout",
            &browser.cookie,
            origin,
            format!("nonce={}", browser.nonce),
        ))
    };
    preview
        .auth(logout("https://chess.example"), StatusCode::FORBIDDEN)
        .await;
    assert_eq!(
        preview.api(profile(), StatusCode::OK).await["collections"],
        json!([{"id":"archive","name":"Archive"}])
    );
    let response = preview
        .auth(logout(PUBLIC_ORIGIN), StatusCode::SEE_OTHER)
        .await;
    assert_eq!(
        response.headers()[header::LOCATION],
        "https://api.workos.com/user_management/sessions/logout?session_id=session_Example&return_to=https%3A%2F%2Fchess.example%3A8443%2F"
    );
    assert_eq!(cookie(&response, true), "zobrist_session=");
    assert!(
        response.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    preview.api(profile(), StatusCode::UNAUTHORIZED).await;
}

#[tokio::test]
async fn a_fifth_sign_in_replaces_only_the_oldest_session_of_the_same_account() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let other = preview.login("Two").await;
    let mut browsers = Vec::new();
    for _ in 0..4 {
        browsers.push(preview.login("One").await);
    }
    for browser in &browsers {
        preview.api(browser.get("/api/me"), StatusCode::OK).await;
    }
    let fifth = preview.login("One").await;
    preview
        .api(browsers[0].get("/api/me"), StatusCode::UNAUTHORIZED)
        .await;
    assert_eq!(
        preview.metadata(&browsers[0].cookie).await,
        json!({"google":true,"nonce":null,"expiresAt":null})
    );
    for browser in browsers[1..].iter().chain([&fifth, &other]) {
        preview.api(browser.get("/api/me"), StatusCode::OK).await;
    }
}

#[tokio::test]
async fn waiting_accounts_count_apart_from_active_ones() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let mut waiting = Vec::new();
    for member in 0..65 {
        for _ in 0..2 {
            waiting.push(preview.login(&format!("Member{member}")).await);
        }
    }
    let active = preview.login("One").await;
    let profile = preview.api(active.get("/api/me"), StatusCode::OK).await;
    assert_eq!(profile["state"], "active");
    for browser in &waiting {
        let profile = preview.api(browser.get("/api/me"), StatusCode::OK).await;
        assert_eq!(profile["state"], "waiting");
    }
}

#[tokio::test]
async fn a_sign_in_finishes_however_many_begin_after_it() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let active = preview.login("One").await;
    let first = preview.start().await;
    for _ in 0..200 {
        preview.start().await;
    }
    let last = preview.start().await;
    for attempt in [&first, &last] {
        let response = preview
            .auth(attempt.callback("Two"), StatusCode::SEE_OTHER)
            .await;
        assert_eq!(response.headers()[header::LOCATION], "/");
        assert!(response.headers().contains_key(header::SET_COOKIE));
    }
    preview.api(active.get("/api/me"), StatusCode::OK).await;
}

#[tokio::test]
async fn an_attempt_ends_on_time_and_cannot_be_changed() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let mut extended = preview.start().await;
    let parts: Vec<_> = extended.cookie.split('.').collect();
    let expires: u64 = parts[1].parse().unwrap();
    extended.cookie = format!("{}.{}.{}", parts[0], expires + 1, parts[2]);
    // An attempt with the email page has rules of its own for who may sign in.
    let mut switched = preview.start_with("/auth/email", "authkit").await;
    switched.cookie = switched.cookie.replace("authkit", "GoogleOAuth");
    for attempt in [extended, switched] {
        preview
            .reject(attempt.callback("One"), "/?login=failed")
            .await;
    }

    let workos = WorkOs::new(
        "client_preview".to_owned(),
        Vec::new(),
        Origin::Local,
        Storage::open(
            preview.directory.path().join("unused"),
            Limits::default(),
            SignUp::default(),
            HashSet::new(),
        )
        .unwrap(),
    )
    .unwrap();
    assert!(workos.use_attempt("number.600.authkit", 600).is_err());
    assert!(workos.use_attempt("number.600.authkit", 599).is_ok());
    assert!(workos.use_attempt("number.600.authkit", 599).is_err());
}

#[tokio::test]
async fn only_administrators_see_when_and_how_an_account_signed_up() {
    let mut preview =
        Preview::administered(&json!({"workos":{"clientId":"client_preview"},"signUp":"approval"}));
    let start = now();
    // The page for email addresses offers Google too, and only the way in the end counts.
    for account in ["Password", "Code", "One"] {
        let attempt = preview.start_with("/auth/email", "authkit").await;
        let browser = preview.finish(attempt, account).await;
        let profile = preview.api(browser.get("/api/me"), StatusCode::OK).await;
        assert_eq!(profile["state"], "waiting");
        assert_eq!(profile.get("signedUp"), None);
    }
    let sign_up = |register: &Value, account: &str| {
        let id = account_id("client_preview", &format!("user_{account}"));
        let accounts = register["accounts"].as_array().unwrap();
        let account = accounts.iter().find(|account| account["id"] == id).unwrap();
        account["signedUp"].clone()
    };
    let register = preview
        .get("/api/admin/accounts", &preview.alice, StatusCode::OK)
        .await;
    for (account, method) in [("Password", "email"), ("Code", "email"), ("One", "google")] {
        let signed_up = sign_up(&register, account);
        assert_eq!(signed_up["method"], method);
        let time = signed_up["time"].as_u64().unwrap();
        assert!((start..=now()).contains(&time));
    }
    assert_eq!(register["accounts"][0]["id"], "alice");
    assert_eq!(register["accounts"][0].get("signedUp"), None);

    // A later sign-in in another way is no sign-up.
    let first = json!({"time":1_798_000_000,"method":"email"});
    let id = account_id("client_preview", "user_One");
    let record = preview
        .directory
        .path()
        .join("config.json.analyses")
        .join(hex::encode(Sha256::digest(id)))
        .join("account.json");
    let mut stored: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
    stored["signedUp"] = first.clone();
    fs::write(&record, stored.to_string()).unwrap();
    preview.configure(&json!({}));
    preview.login("One").await;
    let register = preview
        .get("/api/admin/accounts", &preview.alice, StatusCode::OK)
        .await;
    assert_eq!(sign_up(&register, "One"), first);
}
