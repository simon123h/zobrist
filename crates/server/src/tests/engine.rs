//! The engine beside the server, with a stand-in for the program that runs it. The clock jumps to
//! the next event whenever nothing else is left to do, so an hour takes no time here. The players
//! come over Unix sockets too, because a message between two of them is never on its way, where
//! the clock could overtake it.

use std::fs;
use std::os::unix::fs::PermissionsExt as _;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::ws::{Message as Report, WebSocket, WebSocketUpgrade};
use axum::http::{Method, Request, StatusCode, header};
use axum::routing::any;
use futures_util::{SinkExt as _, StreamExt as _};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt as _;
use tokio::net::{UnixListener, UnixStream};
use tokio::runtime::Builder;
use tokio::task::spawn_blocking;
use tokio::time::{Instant, advance, sleep};
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::{WebSocketStream, client_async};
use tower::ServiceExt as _;

use super::{Preview, arguments, workos};
use crate::reports::Reports;

const HOURS: &str = "/api/admin/engine";
/// The stand-in ends its connection when it is asked for this search.
const CRASH: u64 = 1000;
/// The stand-in says and hears nothing any more after this search.
const HANG: u64 = 1001;

/// What the stand-in heard, with `begin` and `end` around each connection.
#[derive(Clone, Default)]
struct Heard(Arc<Mutex<Vec<Value>>>);

impl Heard {
    fn note(&self, value: Value) {
        self.0.lock().unwrap().push(value);
    }

    fn take(&self) -> Vec<Value> {
        std::mem::take(&mut self.0.lock().unwrap())
    }

    fn program(self) -> Router {
        Router::new().route(
            "/",
            any(async move |upgrade: WebSocketUpgrade| {
                upgrade.on_upgrade(async move |server| self.run_an_engine(server).await)
            }),
        )
    }

    async fn run_an_engine(self, mut server: WebSocket) {
        self.note(json!("begin"));
        let started = json!({
            "type":"started", "name":"Stand-in", "threads":2, "hash":64, "maximumLines":5,
        });
        server
            .send(Report::text(started.to_string()))
            .await
            .unwrap();
        while let Some(Ok(message)) = server.recv().await {
            let Report::Text(text) = message else {
                continue;
            };
            let request: Value = serde_json::from_str(&text).unwrap();
            let search = request["search"].clone();
            self.note(request);
            if search == CRASH {
                break;
            }
            if search == HANG {
                std::future::pending::<()>().await;
            }
            server
                .send(Report::text(snapshot(&search).to_string()))
                .await
                .unwrap();
        }
        self.note(json!("end"));
    }
}

fn snapshot(search: &Value) -> Value {
    json!({
        "type":"snapshot", "search":search, "depth":12, "nodes":900, "nodesPerSecond":null,
        "finished":false,
        "lines":[{"score":{"centipawns":31}, "chances":null, "moves":["e2e4"]}],
    })
}

fn position(search: u64) -> Value {
    json!({"type":"follow", "search":search, "moves":[], "lines":1})
}

fn ended(reason: &str) -> Value {
    json!({"type":"ended", "reason":reason})
}

/// A server that listens, with a program that runs an engine beside it.
struct Site {
    preview: Preview,
    starts: u8,
    heard: Heard,
}

impl Site {
    /// Alice administers. Both she and Bob have an hour of the two that all accounts share.
    async fn new() -> Self {
        let site = Self::without_hours(Preview::administered(&json!({})));
        site.share(7200).await;
        site.credit("alice", 3600).await;
        site.credit("bob", 3600).await;
        site
    }

    fn without_hours(preview: Preview) -> Self {
        let heard = Heard::default();
        let program = heard.clone().program();
        let listener = UnixListener::bind(preview.directory.path().join("engine")).unwrap();
        tokio::spawn(async { axum::serve(listener, program).await });
        let mut site = Self {
            preview,
            starts: 0,
            heard,
        };
        site.restart();
        site
    }

    /// Where the newest start of the server listens.
    fn door(&self) -> PathBuf {
        let name = format!("server-{}", self.starts);
        self.preview.directory.path().join(name)
    }

    /// Starts the server again with the same files.
    fn restart(&mut self) {
        let directory = self.preview.directory.path();
        let socket = directory.join("engine");
        let settings = arguments(
            &directory.join("config.json"),
            &[
                "--port",
                "8134",
                "--engine-socket",
                socket.to_str().unwrap(),
            ],
        );
        let app = crate::router(&settings, Reports::default(), workos::exchange).unwrap();
        self.preview.app = app.clone();
        self.starts += 1;
        let listener = UnixListener::bind(self.door()).unwrap();
        tokio::spawn(async { axum::serve(listener, app).await });
    }

    /// Puts a program in place of the stand-in that takes connections and says nothing.
    fn replace_program(&self) -> UnixListener {
        let socket = self.preview.directory.path().join("engine");
        fs::remove_file(&socket).unwrap();
        UnixListener::bind(socket).unwrap()
    }

    fn book(&self) -> PathBuf {
        let folder = self.preview.directory.path();
        folder.join("config.json.analyses/engine.json")
    }

    /// Replaces the file with the hours and starts the server again.
    fn rewrite(&mut self, text: &str) {
        fs::create_dir_all(self.book().parent().unwrap()).unwrap();
        fs::write(self.book(), text).unwrap();
        self.restart();
    }

    async fn share(&self, seconds: u64) -> Value {
        let share = json!({"sharedSeconds":seconds});
        self.preview
            .change_hours("", &self.preview.alice, &share, StatusCode::OK)
            .await
    }

    async fn credit(&self, account: &str, seconds: i64) -> Value {
        let path = format!("/accounts/{account}");
        let revision = self.hours().await["revision"].take();
        let credit = json!({"seconds":seconds, "revision":revision});
        self.preview
            .change_hours(&path, &self.preview.alice, &credit, StatusCode::OK)
            .await
    }

    async fn hours(&self) -> Value {
        self.preview
            .get(HOURS, &self.preview.alice, StatusCode::OK)
            .await
    }

    async fn left(&self, account: &str) -> Value {
        self.hours().await["accounts"][account]["secondsLeft"].take()
    }

    async fn ticket(&self, code: &str) -> String {
        let answer = self.preview.api(ask(code), StatusCode::OK).await;
        answer["ticket"].as_str().unwrap().to_owned()
    }

    async fn open(&self, protocols: Option<&str>) -> Result<Player, Error> {
        let stream = UnixStream::connect(self.door()).await?;
        let mut request = "ws://zobrist/api/engine/socket".into_client_request()?;
        if let Some(protocols) = protocols {
            request
                .headers_mut()
                .insert(header::SEC_WEBSOCKET_PROTOCOL, protocols.parse().unwrap());
        }
        let (player, response) = client_async(request, stream).await?;
        assert_eq!(
            response.headers()[header::SEC_WEBSOCKET_PROTOCOL],
            "zobrist-engine-1"
        );
        Ok(Player(player))
    }

    /// The status with which the server turns a connection away.
    async fn refusal(&self, protocols: Option<&str>) -> StatusCode {
        let Err(Error::Http(response)) = self.open(protocols).await else {
            unreachable!("{protocols:?} got in")
        };
        response.status()
    }

    async fn redeem(&self, ticket: &str) -> Player {
        let protocols = format!("zobrist-engine-1, ticket.{ticket}");
        self.open(Some(&protocols)).await.unwrap()
    }

    /// The first message for a player who opens the engine.
    async fn begin(&self, code: &str) -> (Player, Value) {
        let mut player = self.redeem(&self.ticket(code).await).await;
        let message = player.next().await.unwrap();
        (player, message)
    }

    async fn play(&self, code: &str) -> Player {
        let (player, message) = self.begin(code).await;
        assert_eq!(message["type"], "started", "{message}");
        player
    }
}

impl Preview {
    /// Sets what all accounts share, or changes the balance of the account that the path names.
    async fn change_hours(
        &self,
        path: &str,
        code: &str,
        body: &Value,
        status: StatusCode,
    ) -> Value {
        let method = if path.is_empty() {
            Method::PUT
        } else {
            Method::POST
        };
        let request = Request::builder()
            .method(method)
            .uri(format!("{HOURS}{path}"))
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        self.api(request, status).await
    }
}

fn ask(code: &str) -> Request<Body> {
    Request::post("/api/engine")
        .header(header::AUTHORIZATION, format!("Bearer {code}"))
        .body(Body::empty())
        .unwrap()
}

/// Lets the clock run by hand until something is done, and tells how long that took.
async fn seconds_until(done: impl Future<Output = ()>) -> u64 {
    let start = Instant::now();
    tokio::pin!(done);
    while start.elapsed() < Duration::from_hours(2) {
        tokio::select! {
            biased;
            () = &mut done => break,
            () = advance(Duration::from_millis(100)) => {}
        }
    }
    start.elapsed().as_secs()
}

struct Player(WebSocketStream<UnixStream>);

impl Player {
    async fn send(&mut self, message: &Value) {
        let text = Message::text(message.to_string());
        self.0.send(text).await.unwrap();
    }

    /// The next message, or nothing after the end. Reading also answers a ping.
    async fn next(&mut self) -> Option<Value> {
        loop {
            let message = self.0.next().await?.ok()?;
            if let Message::Text(text) = &message {
                return Some(serde_json::from_str(text).unwrap());
            }
            if message.is_close() {
                return None;
            }
            assert!(message.is_ping(), "{message:?}");
        }
    }

    async fn ends_with(&mut self, reason: &str) {
        assert_eq!(self.next().await, Some(ended(reason)));
        assert_eq!(self.next().await, None);
    }
}

#[tokio::test(start_paused = true)]
async fn an_administrator_gives_time_and_only_then_an_account_has_the_engine() {
    let site = Site::without_hours(Preview::administered(&json!({})));
    let (alice, bob) = (&site.preview.alice, &site.preview.bob);
    let mut hours = site.hours().await;
    let month = hours["month"].take();
    assert_eq!(month.as_str().unwrap().len(), 7);
    assert_eq!(
        hours,
        json!({
            "sharedSeconds":0, "usedSeconds":0, "month":null, "revision":0, "accounts":{},
        })
    );
    let me = site.preview.get("/api/me", bob, StatusCode::OK).await;
    assert_eq!(me.get("engine"), None);
    assert_eq!(
        site.preview.api(ask(bob), StatusCode::FORBIDDEN).await,
        json!({"error":"This account does not have the engine on the server."})
    );

    site.share(5000).await;
    assert_eq!(
        site.credit("bob", 3600).await,
        json!({
            "sharedSeconds":5000, "usedSeconds":0, "month":month, "revision":2,
            "accounts":{"bob":{"secondsLeft":3600}},
        })
    );
    let me = site.preview.get("/api/me", bob, StatusCode::OK).await;
    assert_eq!(me["engine"], json!({"secondsLeft":3600}));
    // The balance is the player's own, whatever all accounts together have left.
    site.credit("bob", 5400).await;
    let me = site.preview.get("/api/me", bob, StatusCode::OK).await;
    assert_eq!(me["engine"], json!({"secondsLeft":9000}));
    site.credit("bob", -8000).await;
    assert_eq!(site.left("bob").await, 1000);

    for (path, code, body, status) in [
        ("", bob, json!({"sharedSeconds":1}), StatusCode::FORBIDDEN),
        (
            "/accounts/bob",
            bob,
            json!({"seconds":1, "revision":4}),
            StatusCode::FORBIDDEN,
        ),
        (
            "/accounts/nobody",
            alice,
            json!({"seconds":1, "revision":4}),
            StatusCode::NOT_FOUND,
        ),
        (
            "/accounts/bob",
            alice,
            json!({"seconds":0.5, "revision":4}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "/accounts/bob",
            alice,
            json!({"seconds":1}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "",
            alice,
            json!({"sharedSeconds":-1}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
    ] {
        site.preview.change_hours(path, code, &body, status).await;
    }
    site.preview.get(HOURS, bob, StatusCode::FORBIDDEN).await;

    let blocked = json!({"state":"blocked", "storageBytes":0});
    site.preview.decide("bob", &blocked, StatusCode::OK).await;
    let me = site.preview.get("/api/me", bob, StatusCode::OK).await;
    assert_eq!(me.get("engine"), None);
    site.preview.api(ask(bob), StatusCode::FORBIDDEN).await;
}

#[tokio::test(start_paused = true)]
async fn time_that_is_sent_twice_is_added_once_even_after_it_is_used_up() {
    let site = Site::without_hours(Preview::administered(&json!({})));
    let (path, alice, bob) = ("/accounts/bob", &site.preview.alice, &site.preview.bob);
    site.share(7200).await;
    let credit = json!({"seconds":60, "revision":1});
    let hours = site
        .preview
        .change_hours(path, alice, &credit, StatusCode::OK)
        .await;
    assert_eq!(hours["accounts"]["bob"]["secondsLeft"], 60);
    let mut player = site.play(bob).await;
    let changed = json!({"error":"The engine time has changed. Load it again."});
    let twice = site
        .preview
        .change_hours(path, alice, &credit, StatusCode::CONFLICT);
    assert_eq!(twice.await, changed);
    player.ends_with("hours").await;
    let twice = site
        .preview
        .change_hours(path, alice, &credit, StatusCode::CONFLICT);
    assert_eq!(twice.await, changed);
    assert_eq!(site.left("bob").await, 0);
    assert_eq!(site.preview.logged().await.len(), 2);
}

#[tokio::test(start_paused = true)]
async fn an_administrator_can_add_time_while_an_analysis_uses_some() {
    let site = Site::new().await;
    let read = site.hours().await;
    let _player = site.play(&site.preview.bob).await;
    assert_eq!(site.left("bob").await, 3540);
    let credit = json!({"seconds":600, "revision":read["revision"]});
    let hours = site
        .preview
        .change_hours(
            "/accounts/bob",
            &site.preview.alice,
            &credit,
            StatusCode::OK,
        )
        .await;
    assert_eq!(hours["accounts"]["bob"]["secondsLeft"], 4140);
}

#[tokio::test(start_paused = true)]
async fn the_log_names_each_change_of_time_and_a_change_without_its_entry_is_refused() {
    let site = Site::without_hours(Preview::administered(&json!({})));
    site.share(7200).await;
    site.share(7200).await;
    site.credit("bob", 3600).await;
    site.credit("bob", 0).await;
    site.credit("bob", -5000).await;
    assert_eq!(site.hours().await["accounts"], json!({}));
    let expected = [
        json!({"by":"alice", "kind":"engineTimeChanged", "account":"bob", "from":3600, "to":0}),
        json!({"by":"alice", "kind":"engineTimeChanged", "account":"bob", "from":0, "to":3600}),
        json!({"by":"alice", "kind":"engineLimitChanged", "seconds":7200}),
    ];
    assert_eq!(site.preview.logged().await, expected);

    // A file in the place of the folder, because an administrator may write everywhere.
    let folder = site.preview.log_folder();
    fs::remove_dir_all(&folder).unwrap();
    fs::write(&folder, "").unwrap();
    let (alice, status) = (&site.preview.alice, StatusCode::SERVICE_UNAVAILABLE);
    let credit = json!({"seconds":60, "revision":3});
    site.preview
        .change_hours("/accounts/bob", alice, &credit, status)
        .await;
    assert_eq!(site.hours().await["accounts"], json!({}));
}

#[tokio::test(start_paused = true)]
async fn a_ticket_opens_one_connection_within_30_seconds() {
    let site = Site::new().await;
    let bob = &site.preview.bob;
    let ticket = site.ticket(bob).await;
    assert_eq!(ticket.len(), 43);
    let in_time = format!("zobrist-engine-1, ticket.{ticket}");
    for protocols in [
        None,
        Some("zobrist-engine-1".to_owned()),
        Some("zobrist-engine-1, ticket.".to_owned()),
        Some(format!("ticket.{ticket}")),
        Some(format!("zobrist-engine-2, ticket.{ticket}")),
        Some(format!("zobrist-engine-1, {ticket}")),
    ] {
        assert_eq!(site.refusal(protocols.as_deref()).await, 401);
    }
    sleep(Duration::from_secs(29)).await;
    drop(site.open(Some(&in_time)).await.unwrap());

    let late = site.ticket(bob).await;
    let replaced = site.ticket(bob).await;
    let newest = site.ticket(bob).await;
    drop(site.redeem(&newest).await);
    sleep(Duration::from_secs(31)).await;
    for used in [ticket, late, replaced, newest] {
        let protocols = format!("zobrist-engine-1, ticket.{used}");
        assert_eq!(site.refusal(Some(&protocols)).await, 401);
    }
    let late = site.ticket(bob).await;
    sleep(Duration::from_secs(30)).await;
    let protocols = format!("zobrist-engine-1, ticket.{late}");
    assert_eq!(site.refusal(Some(&protocols)).await, 401);
}

#[tokio::test(start_paused = true)]
async fn positions_reach_the_engine_and_its_lines_come_back() {
    let site = Site::new().await;
    let (mut player, started) = site.begin(&site.preview.bob).await;
    assert_eq!(
        started,
        json!({
            "type":"started", "name":"Stand-in", "threads":2, "hash":64, "maximumLines":5,
            "secondsLeft":3600,
        })
    );
    let request = json!({
        "type":"follow", "search":1, "start":"4k3/8/8/8/8/8/8/1R2K1R1 w GB - 0 1",
        "moves":["e1g1"], "lines":2, "chess960":true,
    });
    player.send(&request).await;
    assert_eq!(player.next().await, Some(snapshot(&json!(1))));

    let illegal = json!({"type":"follow", "search":2, "moves":["e2e5"], "lines":1});
    player.send(&illegal).await;
    assert_eq!(
        player.next().await,
        Some(json!({"type":"refused", "search":2}))
    );
    player.0.close(None).await.unwrap();
    while player.next().await.is_some() {}
    sleep(Duration::from_secs(1)).await;
    assert_eq!(site.heard.take(), [json!("begin"), request, json!("end")]);
}

#[tokio::test(start_paused = true)]
async fn at_most_five_positions_a_second_reach_the_engine_and_the_newest_always_does() {
    let site = Site::new().await;
    let mut player = site.play(&site.preview.bob).await;
    for search in 1..=100 {
        player.send(&position(search)).await;
        sleep(Duration::from_millis(10)).await;
    }
    let mut shown = Vec::new();
    while shown.last() != Some(&json!(100)) {
        shown.push(player.next().await.unwrap()["search"].take());
    }
    assert!((5..=7).contains(&shown.len()), "{shown:?}");
}

#[tokio::test(start_paused = true)]
async fn another_player_waits_and_a_second_device_takes_over() {
    let site = Site::new().await;
    let (alice, bob) = (&site.preview.alice, &site.preview.bob);
    // A ticket alone keeps nobody out.
    site.ticket(alice).await;
    let mut first = site.play(bob).await;
    let (mut other, message) = site.begin(alice).await;
    assert_eq!(message, ended("busy"));
    assert_eq!(other.next().await, None);

    let mut second = site.play(bob).await;
    first.ends_with("replaced").await;
    second.send(&position(1)).await;
    assert_eq!(second.next().await, Some(snapshot(&json!(1))));
    assert_eq!(
        site.heard.take(),
        [json!("begin"), json!("end"), json!("begin"), position(1)].map(|mut heard| {
            if heard.is_object() {
                heard["chess960"] = json!(false);
            }
            heard
        })
    );
    drop(second);
    sleep(Duration::from_secs(1)).await;
    site.play(alice).await;
}

#[tokio::test(start_paused = true)]
async fn an_analysis_ends_when_the_balance_of_the_account_is_used_up() {
    let mut site = Site::new().await;
    site.credit("bob", 65 - 3600).await;
    let (mut player, started) = site.begin(&site.preview.bob).await;
    let start = Instant::now();
    assert_eq!(started["secondsLeft"], 65);
    player.ends_with("hours").await;
    assert_eq!(start.elapsed().as_secs(), 65);

    // The account still has the engine, so the player learns that the balance is empty.
    let me = "/api/me";
    let me = site
        .preview
        .get(me, &site.preview.bob, StatusCode::OK)
        .await;
    assert_eq!(me["engine"], json!({"secondsLeft":0}));
    assert_eq!(site.begin(&site.preview.bob).await.1, ended("hours"));
    site.restart();
    assert_eq!(site.begin(&site.preview.bob).await.1, ended("hours"));
    site.credit("bob", 1).await;
    let (mut player, started) = site.begin(&site.preview.bob).await;
    assert_eq!(started["secondsLeft"], 1);
    player.ends_with("hours").await;

    // Taking the engine away is a change too, although no time is left.
    site.credit("bob", -1).await;
    assert_eq!(site.left("bob").await, json!(null));
    let taken = json!({
        "by":"alice", "kind":"engineTimeChanged", "account":"bob", "from":0, "to":0,
    });
    assert_eq!(site.preview.logged().await[0], taken);
}

#[tokio::test(start_paused = true)]
async fn an_analysis_ends_when_all_accounts_together_have_no_time_left() {
    let site = Site::new().await;
    site.share(10).await;
    let mut player = site.play(&site.preview.bob).await;
    player.ends_with("sharedHours").await;
    assert_eq!(site.left("bob").await, 3590);
    let (_, message) = site.begin(&site.preview.alice).await;
    assert_eq!(message, ended("sharedHours"));
}

#[tokio::test(start_paused = true)]
async fn time_is_written_down_a_minute_ahead_and_the_rest_is_given_back() {
    let mut site = Site::new().await;
    let mut player = site.play(&site.preview.bob).await;
    assert_eq!(site.left("bob").await, 3540);
    sleep(Duration::from_millis(60_500)).await;
    assert_eq!(site.left("bob").await, 3480);
    player.0.close(None).await.unwrap();
    while player.next().await.is_some() {}
    sleep(Duration::from_secs(1)).await;
    assert_eq!(site.left("bob").await, 3539);
    assert_eq!(site.hours().await["usedSeconds"], 61);

    // A server that stops without a word has already counted the minute it was in.
    let _player = site.play(&site.preview.bob).await;
    site.restart();
    assert_eq!(site.left("bob").await, 3479);
}

#[tokio::test(start_paused = true)]
async fn time_from_a_balance_that_was_taken_back_is_not_added_to_the_next_one() {
    let site = Site::new().await;
    // Both analyses take their first minute from the old balance, and the longer one also takes its
    // second minute from the new one.
    for (seconds, used) in [(5, 5), (55, 60)] {
        let mut player = site.play(&site.preview.bob).await;
        site.credit("bob", -3600).await;
        site.credit("bob", 600).await;
        sleep(Duration::from_secs(seconds)).await;
        player.0.close(None).await.unwrap();
        while player.next().await.is_some() {}
        sleep(Duration::from_secs(1)).await;
        assert_eq!(site.left("bob").await, 600);
        assert_eq!(site.hours().await["usedSeconds"], used);
    }
}

#[tokio::test(start_paused = true)]
async fn a_new_month_begins_only_the_shared_hours_again_and_never_in_a_clock_that_goes_back() {
    let mut site = Site::new().await;
    let bob = site.preview.bob.clone();
    let book = |month| {
        json!({
            "version":1, "sharedSeconds":100, "usedSeconds":100, "month":month, "revision":0,
            "accounts":{"bob":{"secondsLeft":50}},
        })
    };
    let later = book("2999-01");
    site.rewrite(&later.to_string());
    assert_eq!(site.begin(&bob).await.1, ended("sharedHours"));
    let mut hours = site.hours().await;
    hours["version"] = json!(1);
    assert_eq!(hours, later);

    site.rewrite(&book("2026-01").to_string());
    let hours = site.hours().await;
    assert_eq!(hours["usedSeconds"], 0);
    assert_eq!(hours["accounts"], json!({"bob":{"secondsLeft":50}}));
    site.play(&bob).await;
}

#[tokio::test(start_paused = true)]
async fn a_deleted_account_leaves_the_file_but_its_time_still_counts_for_all() {
    let mut site = Site::new().await;
    site.share(100).await;
    let mut player = site.play(&site.preview.bob).await;
    sleep(Duration::from_millis(89_500)).await;
    player.0.close(None).await.unwrap();
    while player.next().await.is_some() {}
    sleep(Duration::from_secs(1)).await;

    let stored = fs::read_to_string(site.book()).unwrap();
    assert!(stored.contains("\"bob\""), "{stored}");
    // The server starts with the balance of an account that it does not know.
    site.rewrite(&stored.replace("\"bob\"", "\"deleted\""));
    let stored = fs::read_to_string(site.book()).unwrap();
    assert!(!stored.contains("deleted"), "{stored}");
    let hours = site.hours().await;
    assert_eq!(hours["accounts"], json!({"alice":{"secondsLeft":3600}}));
    assert_eq!(hours["usedSeconds"], 90);
    site.play(&site.preview.alice)
        .await
        .ends_with("sharedHours")
        .await;
    assert_eq!(site.left("alice").await, 3590);
}

#[tokio::test(start_paused = true)]
async fn a_file_that_cannot_be_read_blocks_only_the_engine_and_stays_as_it_is() {
    let mut site = Site::new().await;
    let good = fs::read_to_string(site.book()).unwrap();
    let (alice, bob) = (site.preview.alice.clone(), site.preview.bob.clone());
    for damaged in [
        good[..good.len() / 2].to_owned(),
        good.replace("\"version\":1", "\"version\":2"),
        good.replace("\"month\":\"2", "\"month\":\""),
        String::new(),
    ] {
        site.rewrite(&damaged);
        let me = site.preview.get("/api/me", &bob, StatusCode::OK).await;
        assert_eq!(me.get("engine"), None);
        site.preview.api(ask(&bob), StatusCode::FORBIDDEN).await;
        let refusal = json!({"error":"Cannot read or change the hours of the engine."});
        let status = StatusCode::SERVICE_UNAVAILABLE;
        assert_eq!(site.preview.get(HOURS, &alice, status).await, refusal);
        for (path, body) in [
            ("", json!({"sharedSeconds":7200})),
            ("/accounts/bob", json!({"seconds":3600, "revision":2})),
        ] {
            let answer = site.preview.change_hours(path, &alice, &body, status).await;
            assert_eq!(answer, refusal);
        }
        assert_eq!(fs::read_to_string(site.book()).unwrap(), damaged);
    }
    site.rewrite(&good);
    site.play(&bob).await;
}

#[tokio::test(start_paused = true)]
async fn only_an_administrator_replaces_a_file_that_is_missing() {
    let mut site = Site::new().await;
    let bob = site.preview.bob.clone();
    fs::remove_file(site.book()).unwrap();
    site.restart();
    site.preview.api(ask(&bob), StatusCode::FORBIDDEN).await;
    assert_eq!(site.hours().await["accounts"], json!({}));
    assert!(!site.book().exists());
    site.share(7200).await;
    site.preview.api(ask(&bob), StatusCode::FORBIDDEN).await;
    site.credit("bob", 3600).await;
    site.play(&bob).await;

    let mode = fs::metadata(site.book()).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[tokio::test(start_paused = true)]
async fn an_analysis_ends_when_its_time_cannot_be_written_down() {
    let site = Site::new().await;
    let mut player = site.play(&site.preview.bob).await;
    // A folder in the place of the file, because an administrator may write everywhere.
    fs::remove_file(site.book()).unwrap();
    fs::create_dir(site.book()).unwrap();
    let start = Instant::now();
    player.ends_with("unavailable").await;
    assert_eq!(start.elapsed().as_secs(), 60);
    assert_eq!(site.begin(&site.preview.bob).await.1, ended("unavailable"));
}

/// The only thread for files is busy, so nothing can be written down until it is free again.
#[test]
fn an_analysis_ends_with_its_paid_time_while_the_next_minute_waits_for_the_disk() {
    let runtime = Builder::new_current_thread()
        .enable_all()
        .start_paused(true)
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let site = Site::new().await;
        let bob = &site.preview.bob;
        let mut player = site.play(bob).await;
        let (free, busy) = mpsc::channel::<()>();
        drop(spawn_blocking(move || busy.recv()));
        // The clock no longer jumps by itself while a file is in use.
        assert_eq!(seconds_until(player.ends_with("unavailable")).await, 60);
        let (mut player, waiting) = (site.redeem(&site.ticket(bob).await).await, Instant::now());
        assert_eq!(seconds_until(player.ends_with("unavailable")).await, 10);
        assert_eq!(waiting.elapsed().as_secs(), 10);

        drop(free);
        site.play(bob).await;
        // A second that had begun, and the first minute of this analysis.
        assert_eq!(site.left("bob").await, 3600 - 61 - 60);
    });
}

#[tokio::test(start_paused = true)]
async fn time_counts_even_if_the_server_stood_still_meanwhile() {
    let site = Site::new().await;
    let _player = site.play(&site.preview.bob).await;
    advance(Duration::from_secs(200)).await;
    sleep(Duration::from_secs(1)).await;
    assert_eq!(site.left("bob").await, 3400);
}

#[tokio::test(start_paused = true)]
async fn an_account_that_is_blocked_or_loses_its_time_loses_the_engine_within_30_seconds() {
    let site = Site::new().await;
    for reason in ["hours", "signedOut"] {
        let mut player = site.play(&site.preview.bob).await;
        sleep(Duration::from_secs(5)).await;
        let start = Instant::now();
        if reason == "hours" {
            site.credit("bob", -3600).await;
        } else {
            let blocked = json!({"state":"blocked", "storageBytes":0});
            site.preview.decide("bob", &blocked, StatusCode::OK).await;
        }
        player.ends_with(reason).await;
        assert_eq!(start.elapsed().as_secs(), 25);
        sleep(Duration::from_secs(1)).await;
        if reason == "hours" {
            // The rest of the minute that was written down does not bring the engine back.
            assert_eq!(site.left("bob").await, json!(null));
            assert_eq!(site.hours().await["usedSeconds"], 30);
            site.credit("bob", 3600).await;
        }
    }
}

#[tokio::test(start_paused = true)]
async fn signing_out_in_the_browser_ends_the_analysis() {
    let preview = Preview::google(json!({"clientId":"client_preview"}));
    let site = Site::without_hours(preview);
    let browser = site.preview.login("One").await;
    let me = site
        .preview
        .api(browser.get("/api/me"), StatusCode::OK)
        .await;
    let account = me["id"].as_str().unwrap();
    for (method, path, body) in [
        (Method::PUT, String::new(), json!({"sharedSeconds":7200})),
        (
            Method::POST,
            format!("/accounts/{account}"),
            json!({"seconds":3600, "revision":1}),
        ),
    ] {
        let request = browser.change(method, &format!("{HOURS}{path}"), &body);
        site.preview.api(request, StatusCode::OK).await;
    }
    let request = browser.change(Method::POST, "/api/engine", &json!(null));
    let ticket = site.preview.api(request, StatusCode::OK).await;
    let mut player = site.redeem(ticket["ticket"].as_str().unwrap()).await;
    assert_eq!(player.next().await.unwrap()["type"], "started");

    let unused = browser.change(Method::POST, "/api/engine", &json!(null));
    let unused = site.preview.api(unused, StatusCode::OK).await;
    site.preview
        .auth(browser.logout(), StatusCode::SEE_OTHER)
        .await;
    let mut late = site.redeem(unused["ticket"].as_str().unwrap()).await;
    late.ends_with("signedOut").await;
    player.ends_with("signedOut").await;
}

#[tokio::test(start_paused = true)]
async fn the_server_asks_after_15_minutes_and_ends_three_minutes_later() {
    let site = Site::new().await;
    let asking = json!({"type":"asking", "seconds":180});
    let mut player = site.play(&site.preview.bob).await;
    let start = Instant::now();
    assert_eq!(player.next().await, Some(asking.clone()));
    assert_eq!(start.elapsed().as_secs(), 15 * 60);
    player.send(&json!({"type":"continue"})).await;
    assert_eq!(player.next().await, Some(asking.clone()));
    assert_eq!(start.elapsed().as_secs(), 30 * 60);
    player.send(&position(1)).await;
    assert_eq!(player.next().await, Some(snapshot(&json!(1))));
    assert_eq!(player.next().await, Some(asking));
    player.ends_with("idle").await;
    assert_eq!(start.elapsed().as_secs(), 48 * 60);
}

#[tokio::test(start_paused = true)]
async fn one_analysis_lasts_an_hour_at_most() {
    let site = Site::new().await;
    site.share(u64::MAX).await;
    site.credit("bob", i64::MAX).await;
    let mut player = site.play(&site.preview.bob).await;
    let start = Instant::now();
    for asked in 1..=3 {
        assert_eq!(player.next().await.unwrap()["type"], "asking");
        assert_eq!(start.elapsed().as_secs(), asked * 15 * 60);
        player.send(&json!({"type":"continue"})).await;
    }
    let mut last = player.next().await.unwrap();
    if last["type"] == "asking" {
        last = player.next().await.unwrap();
    }
    assert_eq!(last, ended("timeLimit"));
    assert_eq!(start.elapsed().as_secs(), 60 * 60);
}

#[tokio::test(start_paused = true)]
async fn an_engine_that_fails_or_falls_silent_ends_only_the_analysis() {
    let site = Site::new().await;
    let bob = &site.preview.bob;
    for (search, seconds) in [(CRASH, 0), (HANG, 75)] {
        let mut player = site.play(bob).await;
        let start = Instant::now();
        player.send(&position(search)).await;
        player.ends_with("unavailable").await;
        assert_eq!(start.elapsed().as_secs(), seconds);
    }
    fs::remove_file(site.preview.directory.path().join("engine")).unwrap();
    assert_eq!(site.begin(bob).await.1, ended("unavailable"));
    site.preview.get("/api/me", bob, StatusCode::OK).await;
}

#[tokio::test(start_paused = true)]
async fn a_start_that_fails_costs_nothing_and_others_hear_at_once_that_the_engine_is_busy() {
    let site = Site::new().await;
    let _silent = site.replace_program();
    let ticket = site.ticket(&site.preview.bob).await;
    let mut player = site.redeem(&ticket).await;
    let start = Instant::now();
    sleep(Duration::from_secs(30)).await;
    assert_eq!(site.left("bob").await, 3540);
    assert_eq!(site.begin(&site.preview.alice).await.1, ended("busy"));
    assert_eq!(start.elapsed().as_secs(), 30);
    player.ends_with("unavailable").await;
    assert_eq!(start.elapsed().as_secs(), 60);
    sleep(Duration::from_secs(1)).await;
    let hours = site.hours().await;
    assert_eq!(hours["accounts"]["bob"]["secondsLeft"], 3600);
    assert_eq!(hours["usedSeconds"], 0);
}

#[tokio::test(start_paused = true)]
async fn a_silent_engine_costs_nothing_even_if_less_than_a_minute_is_left() {
    let site = Site::new().await;
    let bob = &site.preview.bob;
    site.credit("bob", -3560).await;
    let _silent = site.replace_program();
    let start = Instant::now();
    assert_eq!(site.begin(bob).await.1, ended("unavailable"));
    assert_eq!(start.elapsed().as_secs(), 60);
    sleep(Duration::from_secs(1)).await;
    let hours = site.hours().await;
    assert_eq!(hours["accounts"]["bob"]["secondsLeft"], 40);
    assert_eq!(hours["usedSeconds"], 0);
}

#[tokio::test(start_paused = true)]
async fn a_start_that_outlasts_the_time_left_still_counts() {
    let site = Site::new().await;
    let bob = &site.preview.bob;
    site.credit("bob", -3560).await;
    let slow = site.replace_program();
    let mut player = site.redeem(&site.ticket(bob).await).await;
    sleep(Duration::from_secs(50)).await;
    let program = site.heard.clone().program();
    tokio::spawn(async { axum::serve(slow, program).await });
    let mut last = Value::Null;
    while let Some(message) = player.next().await {
        last = message;
    }
    assert_eq!(last, ended("hours"));
    sleep(Duration::from_secs(1)).await;
    let hours = site.hours().await;
    assert_eq!(hours["accounts"]["bob"]["secondsLeft"], 0);
    assert_eq!(hours["usedSeconds"], 50);
}

#[tokio::test(start_paused = true)]
async fn the_next_start_waits_a_second_after_one_that_failed() {
    let site = Site::new().await;
    let bob = &site.preview.bob;
    fs::remove_file(site.preview.directory.path().join("engine")).unwrap();
    let start = Instant::now();
    for seconds in 0..3 {
        assert_eq!(site.begin(bob).await.1, ended("unavailable"));
        assert_eq!(start.elapsed().as_secs(), seconds);
    }
}

#[tokio::test(start_paused = true)]
async fn a_player_who_breaks_off_a_start_pays_for_it() {
    let site = Site::new().await;
    let silent = site.replace_program();
    let bob = &site.preview.bob;
    let first = site.redeem(&site.ticket(bob).await).await;
    sleep(Duration::from_secs(20)).await;
    let mut second = site.redeem(&site.ticket(bob).await).await;
    drop(first);
    sleep(Duration::from_secs(1)).await;
    // Twenty seconds of the first start, and the minute that the second one is in.
    assert_eq!(site.left("bob").await, 3520);
    second.0.close(None).await.unwrap();
    sleep(Duration::from_secs(29)).await;
    let program = site.heard.clone().program();
    tokio::spawn(async { axum::serve(silent, program).await });
    sleep(Duration::from_secs(1)).await;
    assert_eq!(site.left("bob").await, 3550);
}

#[tokio::test(start_paused = true)]
async fn a_player_who_vanishes_gives_the_engine_free() {
    let site = Site::new().await;
    // The connection stays open, but nobody reads it or answers a ping.
    let _vanished = site.play(&site.preview.bob).await;
    sleep(Duration::from_secs(89)).await;
    assert_eq!(site.begin(&site.preview.alice).await.1, ended("busy"));
    sleep(Duration::from_secs(2)).await;
    site.play(&site.preview.alice).await;
    assert_eq!(site.left("bob").await, 3510);
}

#[tokio::test(start_paused = true)]
async fn a_message_outside_the_format_ends_the_connection() {
    let site = Site::new().await;
    let long = json!({"type":"follow", "search":1, "moves":vec!["e2e4"; 10_000], "lines":1});
    for message in [
        json!({"type":"follow", "search":1, "moves":[], "lines":6}).to_string(),
        "position startpos".to_owned(),
        long.to_string(),
    ] {
        let mut player = site.play(&site.preview.bob).await;
        // The connection can already be gone while a long message is on its way.
        drop(player.0.send(Message::text(message)).await);
        assert_eq!(player.next().await, None);
    }
}

#[tokio::test(start_paused = true)]
async fn a_message_that_announces_too_much_ends_the_connection_at_once() {
    let site = Site::new().await;
    let mut player = site.play(&site.preview.bob).await;
    let start = Instant::now();
    // The head of a text of a mebibyte, of which nothing follows.
    let head = [0x81, 0xff, 0, 0, 0, 0, 0, 0x10, 0, 0, 1, 2, 3, 4];
    player.0.get_mut().write_all(&head).await.unwrap();
    assert_eq!(player.next().await, None);
    assert_eq!(start.elapsed().as_secs(), 0);
}

#[tokio::test]
async fn another_website_cannot_open_the_connection() {
    let preview = Preview::new();
    let settings = arguments(
        &preview.directory.path().join("config.json"),
        &["--port", "8134", "--public-origin", "https://chess.example"],
    );
    let app = crate::router(&settings, Reports::default(), workos::exchange).unwrap();
    for (origin, status) in [
        ("https://other.example", StatusCode::FORBIDDEN),
        // Only a request over a real connection can become a WebSocket.
        ("https://chess.example", StatusCode::UPGRADE_REQUIRED),
    ] {
        let request = Request::get("/api/engine/socket")
            .header(header::HOST, "chess.example")
            .header(header::ORIGIN, origin)
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header(header::SEC_WEBSOCKET_KEY, "dGhlIHNhbXBsZSBub25jZQ==")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status, "{origin}");
    }
}
