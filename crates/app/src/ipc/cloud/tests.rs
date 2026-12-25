//! Cloud requests answered by a synthetic loopback server; nothing here leaves this machine.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use shakmaty::{EnPassantMode, fen::Fen};

use super::super::{DesktopRequest, Request, SharedGames};
use super::*;

const CODE: &str = "synthetic-preview-code-0123456789abcdef";
const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const PUSHED: &str = "rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 5";
const ME: &str = r#"{"id":"user_synthetic-1","name":"Synthetic Player","plan":"ignored","collections":[{"id":"alpha","name":"Alpha Games","games":2},{"id":"beta_2","name":"Beta Games"}]}"#;
const TRANSPOSING: &str = "1. Nf3 Nf6 2. Ng1 Ng8 3. e4 e5";
const ROOKS_MOVED: &str = "1. Nf3 Nf6 2. Rg1 Rg8 3. Rh1 Rh8 4. Ng1 Ng8 5. e4 e5";
const CAPTURABLE: &str = "1. Nf3 Nf6 2. Ng1 d5 3. Nf3 d4 4. Ng1 Ng8 5. e4 dxe3";
const UNCAPTURABLE: &str = "1. e3 Nf6 2. Be2 d5 3. Bd3 d4 4. Bf1 Ng8 5. e4 e5";

struct Reply {
    status: u16,
    body: String,
    location: Option<String>,
}

struct Seen {
    target: String,
    authorization: Option<String>,
}

struct Fixture {
    origin: String,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Fixture {
    fn serve(route: impl Fn(&str) -> Reply + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (record, route) = (Arc::clone(&seen), Arc::new(route));
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (record, route) = (Arc::clone(&record), Arc::clone(&route));
                thread::spawn(move || exchange(stream, &record, route.as_ref()));
            }
        });
        Self { origin, seen }
    }

    fn cloud(&self) -> CloudState {
        CloudState::new(
            CloudAccess::preview(&self.origin, CODE.as_bytes()),
            ZobristAccount::disabled(),
        )
    }

    fn targets(&self) -> Vec<String> {
        let seen = self.seen.lock().unwrap();
        seen.iter().map(|request| request.target.clone()).collect()
    }

    fn count(&self, part: &str) -> usize {
        let targets = self.targets();
        targets
            .iter()
            .filter(|target| target.contains(part))
            .count()
    }

    fn wait_for(&self, part: &str, count: usize) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.count(part) < count {
            assert!(
                Instant::now() < deadline,
                "the fixture saw too few requests"
            );
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn every_request_is_authorized(&self) -> bool {
        let expected = format!("Bearer {CODE}");
        let seen = self.seen.lock().unwrap();
        seen.iter()
            .all(|request| request.authorization.as_deref() == Some(expected.as_str()))
    }
}

fn exchange(mut stream: TcpStream, record: &Mutex<Vec<Seen>>, route: &dyn Fn(&str) -> Reply) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let Some(target) = line.split(' ').nth(1).map(str::to_owned) else {
        return;
    };
    let mut authorization = None;
    loop {
        line.clear();
        reader.read_line(&mut line).unwrap();
        let Some((name, value)) = line.trim_end().split_once(':') else {
            break;
        };
        if name.eq_ignore_ascii_case("authorization") {
            authorization = Some(value.trim().to_owned());
        }
    }
    record.lock().unwrap().push(Seen {
        target: target.clone(),
        authorization,
    });
    let reply = route(&target);
    // Status zero stands for a server that hangs up without answering.
    if reply.status == 0 {
        return;
    }
    let location = reply
        .location
        .map_or_default(|to| format!("Location: {to}\r\n"));
    let _sent = write!(
        stream,
        "HTTP/1.1 {} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{location}\r\n{}",
        reply.status,
        reply.body.len(),
        reply.body
    );
}

fn reply(status: u16, body: &str) -> Reply {
    Reply {
        status,
        body: body.to_owned(),
        location: None,
    }
}

fn matches(fen: &str, total: u64, moves: &Value, games: &Value) -> Reply {
    let body = json!({"fen": fen, "total": total, "moves": moves, "games": games, "elapsed": 41});
    reply(200, &body.to_string())
}

fn rows() -> Value {
    json!([
        {"number": 7, "white": "Synthetic White", "black": "Synthetic Black", "result": "1-0",
         "event": "Fixture Open", "year": 2001, "ply": 4},
        {"number": 8, "white": "Second White", "black": "Second Black", "result": "*",
         "event": "", "year": null, "ply": 8},
    ])
}

fn game(moves: &str) -> Reply {
    let pgn = format!(
        "[Event \"Fixture Open\"]\n[Site \"?\"]\n[Date \"2001.01.01\"]\n[Round \"1\"]\n[White \"Synthetic White\"]\n[Black \"Synthetic Black\"]\n[Result \"*\"]\n\n{moves} *\n"
    );
    let body = json!({"white": "Synthetic White", "black": "Synthetic Black", "result": "*",
        "event": "Fixture Open", "pgn": pgn, "positions": []});
    reply(200, &body.to_string())
}

fn asked(target: &str) -> Vec<(String, String)> {
    url::Url::parse(&format!("http://fixture.invalid{target}"))
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect()
}

fn healthy(target: &str) -> Reply {
    match target.split('?').next().unwrap_or_default() {
        "/api/me" => reply(200, ME),
        "/api/collections/alpha/position" | "/api/collections/beta_2/position" => {
            let fen = asked(target)
                .into_iter()
                .find(|(name, _)| name == "fen")
                .map_or_default(|(_, fen)| fen);
            matches(&fen, 2, &json!([]), &rows())
        }
        "/api/collections/alpha/games/7" => game(TRANSPOSING),
        "/api/collections/alpha/games/8" => game(ROOKS_MOVED),
        "/api/collections/alpha/games/9" => game(CAPTURABLE),
        "/api/collections/alpha/games/10" => game(UNCAPTURABLE),
        "/api/collections/alpha/games/11" => reply(200, r#"{"pgn":42,"positions":[]}"#),
        "/api/collections/alpha/games/404" => reply(404, r#"{"error":"Game not found."}"#),
        _ => reply(404, r#"{"error":"Collection not found."}"#),
    }
}

/// Holds a fixture reply until the test drops the sender.
fn gate() -> (mpsc::Sender<()>, impl Fn() + Send + Sync + 'static) {
    let (release, held) = mpsc::channel::<()>();
    let held = Mutex::new(held);
    (release, move || {
        let _released = held.lock().unwrap().recv_timeout(Duration::from_secs(10));
    })
}

/// What the view would send for each board, read without naming the private id types.
fn boards(games: &SharedGames) -> Vec<Value> {
    let current = games.games.blocking_lock();
    current
        .open_games
        .iter()
        .map(|(game, open)| {
            let position = open.editor.position();
            json!({
                "game": game,
                "revision": open.position.revision,
                "fen": Fen::from_position(position, EnPassantMode::Always).to_string(),
            })
        })
        .collect()
}

fn new_board(games: &SharedGames) -> Value {
    let before = boards(games);
    let _opened = games.games.blocking_lock().answer(Request::NewGame);
    let after = boards(games);
    after
        .into_iter()
        .find(|board| !before.contains(board))
        .unwrap()
}

fn board_of(games: &SharedGames, game: &Value) -> Value {
    let all = boards(games);
    all.into_iter()
        .find(|board| board["game"] == *game)
        .unwrap()
}

fn close(games: &SharedGames, board: &Value) {
    let mut current = games.games.blocking_lock();
    current
        .open_games
        .retain(|game, _| json!(game) != board["game"]);
}

fn advance(games: &SharedGames, board: &Value, ply: usize) {
    let mut current = games.games.blocking_lock();
    for (game, open) in &mut current.open_games {
        if json!(game) == board["game"] {
            assert!(open.editor.go_to(Place(vec![0; ply])).is_ok());
        }
    }
}

fn cloud_request(value: Value) -> CloudRequest {
    let Ok(DesktopRequest::Cloud(request)) = serde_json::from_value(value) else {
        unreachable!()
    };
    request
}

fn search(
    cloud: &CloudState,
    games: &SharedGames,
    board: &Value,
    collection: &str,
    page: u32,
) -> CloudSearchAnswer {
    let request = json!({"type": "SearchCloudPosition", "game": board["game"],
        "revision": board["revision"], "collection": collection, "page": page});
    let CloudRequest::SearchCloudPosition(query) = cloud_request(request) else {
        unreachable!()
    };
    cloud.search(&query, games)
}

fn prepare(
    cloud: &CloudState,
    games: &SharedGames,
    board: &Value,
    game: (&str, u64, u32),
    now: Instant,
) -> CloudPrepareAnswer {
    let request = json!({"type": "PrepareCloudGame", "game": board["game"],
        "revision": board["revision"], "collection": game.0, "number": game.1, "ply": game.2});
    let CloudRequest::PrepareCloudGame(target) = cloud_request(request) else {
        unreachable!()
    };
    cloud.prepare(&target, games, now)
}

fn ticket(answer: &CloudPrepareAnswer) -> u64 {
    let CloudPrepareAnswer::Ready { ticket } = answer else {
        unreachable!()
    };
    *ticket
}

fn accept(cloud: &CloudState, games: &SharedGames, ticket: u64, now: Instant) -> CloudOpenAnswer {
    let request = json!({"type": "AcceptCloudGame", "ticket": ticket});
    let CloudRequest::AcceptCloudGame { ticket } = cloud_request(request) else {
        unreachable!()
    };
    cloud.accept(ticket, games, now)
}

fn refusal(answer: &CloudOpenAnswer) -> Option<CloudRefusal> {
    match answer {
        CloudOpenAnswer::Refused { refusal } => Some(*refusal),
        CloudOpenAnswer::Opened { .. } => None,
    }
}

fn no_connection(refusal: CloudRefusal) -> CloudConnection {
    CloudConnection::Refused { refusal }
}

fn no_search(refusal: CloudRefusal) -> CloudSearchAnswer {
    CloudSearchAnswer::Refused { refusal }
}

fn no_ticket(refusal: CloudRefusal) -> CloudPrepareAnswer {
    CloudPrepareAnswer::Refused { refusal }
}

fn assert_private(fixture: &Fixture, shown: &impl serde::Serialize) {
    let text = serde_json::to_string(shown).unwrap();
    let address = fixture.origin.trim_start_matches("http://");
    for private in [
        CODE,
        address,
        "127.0.0.1",
        "Synthetic Player",
        "user_synthetic-1",
    ] {
        assert!(!text.contains(private), "private text reached the view");
    }
}

#[test]
fn preview_access_needs_a_safe_origin_and_a_long_single_line_code() {
    for origin in [
        "https://cloud.example.test",
        "https://cloud.example.test/",
        "http://127.0.0.1:4000",
        "http://[::1]:4000",
    ] {
        assert!(
            CloudAccess::preview(origin, CODE.as_bytes()).is_some(),
            "{origin}"
        );
    }
    for origin in [
        "",
        "cloud.example.test",
        "http://cloud.example.test",
        "http://localhost:4000",
        "ftp://127.0.0.1",
        "https://player@cloud.example.test",
        "https://cloud.example.test/api",
        "https://cloud.example.test?next=1",
        "https://cloud.example.test#top",
        "https://.",
        "https://..",
        "https://...:8443",
    ] {
        assert!(
            CloudAccess::preview(origin, CODE.as_bytes()).is_none(),
            "{origin}"
        );
    }
    let long = "x".repeat(600);
    for code in [
        "",
        "short-code",
        &CODE[..31],
        "synthetic preview code 0123456789abcdef",
        long.as_str(),
    ] {
        assert!(CloudAccess::preview("http://127.0.0.1:4000", code.as_bytes()).is_none());
    }
    let piped = format!("{CODE}\r\n");
    let access = CloudAccess::preview("http://127.0.0.1:4000", piped.as_bytes()).unwrap();
    assert!(!format!("{access:?}").contains(CODE));
}

#[test]
fn malformed_requests_never_reach_the_cloud() {
    for request in [
        json!({"type": "SearchCloudPosition", "game": 1, "revision": 0, "collection": "alpha", "page": 0}),
        json!({"type": "SearchCloudPosition", "game": 1, "revision": 0, "page": 1}),
        json!({"type": "PrepareCloudGame", "game": 1, "revision": 0, "collection": "alpha", "number": 0, "ply": 0}),
        json!({"type": "PrepareCloudGame", "game": 1, "revision": 0, "collection": "alpha", "number": 7, "ply": -1}),
        json!({"type": "AcceptCloudGame", "ticket": "7"}),
    ] {
        assert!(serde_json::from_value::<DesktopRequest>(request).is_err());
    }
}

#[test]
fn a_credit_link_is_one_of_two_names_and_rust_holds_both_addresses() {
    let address = |name: &str| {
        let request = json!({"type": "OpenCloudCredit", "link": name,
            "address": "https://elsewhere.invalid/", "url": "https://elsewhere.invalid/"});
        let CloudRequest::OpenCloudCredit { link } = cloud_request(request) else {
            unreachable!()
        };
        link.address()
    };
    assert_eq!(address("source"), "https://lumbrasgigabase.com/");
    assert_eq!(
        address("license"),
        "https://creativecommons.org/licenses/by-nc/4.0/"
    );
    for link in [
        json!("https://elsewhere.invalid/"),
        json!("https://lumbrasgigabase.com/"),
        json!("Source"),
        json!("licence"),
        json!(""),
        json!(0),
        json!(null),
        json!(["source"]),
        json!({"source": "https://elsewhere.invalid/"}),
    ] {
        let request = json!({"type": "OpenCloudCredit", "link": link});
        assert!(
            serde_json::from_value::<DesktopRequest>(request).is_err(),
            "{link}"
        );
    }
    let missing = json!({"type": "OpenCloudCredit"});
    assert!(serde_json::from_value::<DesktopRequest>(missing).is_err());
    assert_eq!(
        serde_json::to_value(Response::OpenCloudCredit { opened: true }).unwrap(),
        json!({"type": "OpenCloudCredit", "opened": true})
    );
}

#[test]
fn nothing_is_sent_without_access_or_before_an_explicit_connection() {
    let games = SharedGames::default();
    let board = new_board(&games);
    let now = Instant::now();
    let absent = CloudState::new(None, ZobristAccount::disabled());
    assert_eq!(absent.connect(), no_connection(CloudRefusal::Unavailable));
    assert_eq!(
        search(&absent, &games, &board, "alpha", 1),
        no_search(CloudRefusal::Unavailable)
    );
    assert_eq!(
        prepare(&absent, &games, &board, ("alpha", 7, 4), now),
        no_ticket(CloudRefusal::Unavailable)
    );

    let fixture = Fixture::serve(healthy);
    let cloud = fixture.cloud();
    let _second = new_board(&games);
    assert_eq!(
        search(&cloud, &games, &board, "alpha", 1),
        no_search(CloudRefusal::Expired)
    );
    assert_eq!(
        prepare(&cloud, &games, &board, ("alpha", 7, 4), now),
        no_ticket(CloudRefusal::Expired)
    );
    assert_eq!(
        refusal(&accept(&cloud, &games, 1, now)),
        Some(CloudRefusal::Changed)
    );
    assert_eq!(fixture.targets(), Vec::<String>::new());
}

#[test]
fn connecting_lists_exactly_the_confirmed_collections() {
    let fixture = Fixture::serve(healthy);
    let connection = fixture.cloud().connect();
    assert_eq!(
        serde_json::to_value(&connection).unwrap(),
        json!({"type": "Connected", "collections": [
            {"id": "alpha", "name": "Alpha Games"},
            {"id": "beta_2", "name": "Beta Games"},
        ]})
    );
    assert_eq!(fixture.targets(), ["/api/me"]);
    assert!(fixture.every_request_is_authorized());
    assert_private(&fixture, &connection);
}

#[test]
fn connecting_keeps_each_optional_description_in_the_listed_order() {
    const DESCRIBED: &str = r#"{"id":"user_synthetic-1","name":"Synthetic Player","collections":[{"id":"archive","name":"Zobrist Complete","description":"Every game of the archive."},{"id":"alpha","name":"Alpha Games"},{"id":"gamma","name":"Gamma Games (Planned)","description":null},{"id":"beta_2","name":"Beta Games","description":"Second <b>shelf</b>."}]}"#;
    const MISTYPED: &str = r#"{"id":"user_synthetic-1","name":"Synthetic Player","collections":[{"id":"alpha","name":"Alpha Games","description":7}]}"#;
    let fixture = Fixture::serve(|_| reply(200, DESCRIBED));
    let cloud = fixture.cloud();
    let connection = cloud.connect();
    assert_eq!(
        serde_json::to_value(&connection).unwrap(),
        json!({"type": "Connected", "collections": [
            {"id": "archive", "name": "Zobrist Complete",
             "description": "Every game of the archive."},
            {"id": "alpha", "name": "Alpha Games"},
            {"id": "gamma", "name": "Gamma Games (Planned)"},
            {"id": "beta_2", "name": "Beta Games", "description": "Second <b>shelf</b>."},
        ]})
    );
    assert_eq!(cloud.connect(), connection);
    assert_private(&fixture, &connection);

    let fixture = Fixture::serve(|_| reply(200, MISTYPED));
    assert_eq!(
        fixture.cloud().connect(),
        no_connection(CloudRefusal::Failed)
    );
}

#[test]
fn simultaneous_connections_share_one_request() {
    let (release, hold) = gate();
    let fixture = Fixture::serve(move |target| {
        hold();
        healthy(target)
    });
    let cloud = fixture.cloud();
    let (first, second) = thread::scope(|scope| {
        let first = scope.spawn(|| cloud.connect());
        let second = scope.spawn(|| cloud.connect());
        fixture.wait_for("/api/me", 1);
        thread::sleep(Duration::from_millis(300));
        drop(release);
        (first.join().unwrap(), second.join().unwrap())
    });
    assert!(matches!(first, CloudConnection::Connected { .. }));
    assert_eq!(first, second);
    assert_eq!(fixture.targets(), ["/api/me"]);
}

#[test]
fn a_refused_or_malformed_account_connects_nothing() {
    for (status, refused) in [
        (401, CloudRefusal::Expired),
        (404, CloudRefusal::Failed),
        (500, CloudRefusal::Failed),
    ] {
        let fixture = Fixture::serve(move |_| reply(status, ME));
        assert_eq!(fixture.cloud().connect(), no_connection(refused));
    }
    for body in [
        r#"{"id":"user one","name":"Synthetic Player","collections":[]}"#,
        r#"{"id":"user_synthetic-1","name":"Synthetic Player","collections":[{"id":"alpha/../beta","name":"Alpha Games"}]}"#,
        r#"{"id":"user_synthetic-1","name":"Synthetic Player"}"#,
        "not json",
    ] {
        let fixture = Fixture::serve(move |_| reply(200, body));
        assert_eq!(
            fixture.cloud().connect(),
            no_connection(CloudRefusal::Failed)
        );
    }
}

#[test]
fn an_account_from_a_sign_in_service_connects() {
    let account = json!({
        "id": format!("workos:{}", "0a".repeat(32)),
        "state": "active",
        "collections": [{"id": "alpha", "name": "Alpha Games"}],
    });
    let fixture = Fixture::serve(move |_| reply(200, &account.to_string()));
    assert_eq!(
        serde_json::to_value(fixture.cloud().connect()).unwrap(),
        json!({"type": "Connected", "collections": [{"id": "alpha", "name": "Alpha Games"}]})
    );
}

#[test]
fn an_account_that_waits_or_is_blocked_says_so_and_ends_its_session() {
    for (state, refused) in [
        ("waiting", CloudRefusal::Waiting),
        ("blocked", CloudRefusal::Blocked),
    ] {
        let decided = AtomicUsize::new(0);
        let fixture = Fixture::serve(move |target| {
            if target == "/api/me" && decided.fetch_add(1, Ordering::SeqCst) == 1 {
                let account = json!({"id": "user_synthetic-1", "state": state, "collections": []});
                return reply(200, &account.to_string());
            }
            healthy(target)
        });
        let (cloud, games) = (fixture.cloud(), SharedGames::default());
        let board = new_board(&games);
        assert!(matches!(cloud.connect(), CloudConnection::Connected { .. }));
        assert_eq!(cloud.connect(), no_connection(refused));
        assert_eq!(
            search(&cloud, &games, &board, "alpha", 1),
            no_search(CloudRefusal::Expired)
        );
        assert_eq!(fixture.count("/position"), 0);
    }
}

const TOKEN: &str = "synthetic-session-token-0123456789abcdefghi";

#[test]
fn a_sign_in_opens_the_collections_of_its_own_account_only() {
    let fixture = Fixture::serve(healthy);
    let account = ZobristAccount::sample(&fixture.origin, None);
    let (cloud, games) = (
        CloudState::new(None, account.clone()),
        SharedGames::default(),
    );
    let board = new_board(&games);
    assert_eq!(cloud.connect(), no_connection(CloudRefusal::SignedOut));
    assert_eq!(fixture.targets(), Vec::<String>::new());

    account.sign_in_with(TOKEN);
    assert!(matches!(cloud.connect(), CloudConnection::Connected { .. }));
    assert!(matches!(
        search(&cloud, &games, &board, "alpha", 1),
        CloudSearchAnswer::Found { .. }
    ));
    let bearer = format!("Bearer {TOKEN}");
    let seen = fixture.seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert!(
        seen.iter()
            .all(|request| request.authorization.as_deref() == Some(bearer.as_str()))
    );
    drop(seen);

    account.sign_in_with("another-session-token-0123456789abcdefghijk");
    assert_eq!(
        search(&cloud, &games, &board, "alpha", 1),
        no_search(CloudRefusal::Expired)
    );
    assert_eq!(fixture.targets().len(), 2);
}

#[test]
fn a_connection_begun_by_an_earlier_sign_in_opens_nothing() {
    let (release, hold) = gate();
    let asked = AtomicUsize::new(0);
    let fixture = Fixture::serve(move |target| {
        if asked.fetch_add(1, Ordering::SeqCst) == 0 {
            hold();
            return healthy(target);
        }
        reply(200, r#"{"id":"user_other","collections":[]}"#)
    });
    let account = ZobristAccount::sample(&fixture.origin, Some(TOKEN));
    let (cloud, games) = (
        CloudState::new(None, account.clone()),
        SharedGames::default(),
    );
    let board = new_board(&games);
    let own = CloudConnection::Connected {
        collections: Vec::new(),
    };
    let late = thread::scope(|scope| {
        let late = scope.spawn(|| cloud.connect());
        fixture.wait_for("/api/me", 1);
        account.sign_in_with("another-session-token-0123456789abcdefghijk");
        assert_eq!(cloud.connect(), own);
        drop(release);
        late.join().unwrap()
    });
    assert_eq!(late, no_connection(CloudRefusal::Expired));
    assert_eq!(
        search(&cloud, &games, &board, "alpha", 1),
        no_search(CloudRefusal::CollectionMissing)
    );
    assert_eq!(fixture.targets(), ["/api/me", "/api/me"]);
}

#[test]
fn a_refused_session_signs_the_player_out() {
    let connected = AtomicUsize::new(0);
    let fixture = Fixture::serve(move |target| {
        if target == "/api/me" && connected.fetch_add(1, Ordering::SeqCst) == 0 {
            healthy(target)
        } else {
            reply(401, r#"{"error":"Invalid access code."}"#)
        }
    });
    let account = ZobristAccount::sample(&fixture.origin, Some(TOKEN));
    let (cloud, games) = (
        CloudState::new(None, account.clone()),
        SharedGames::default(),
    );
    let board = new_board(&games);
    assert!(matches!(cloud.connect(), CloudConnection::Connected { .. }));
    assert_eq!(
        search(&cloud, &games, &board, "alpha", 1),
        no_search(CloudRefusal::SignedOut)
    );
    assert_eq!(cloud.connect(), no_connection(CloudRefusal::SignedOut));
    assert_eq!(fixture.targets().len(), 2);

    account.sign_in_with(TOKEN);
    assert_eq!(cloud.connect(), no_connection(CloudRefusal::SignedOut));
    assert_eq!(fixture.targets().len(), 3);
}

#[test]
fn a_redirect_is_an_error_and_its_target_hears_nothing() {
    let elsewhere = Fixture::serve(healthy);
    let location = format!("{}/api/me", elsewhere.origin);
    let fixture = Fixture::serve(move |_| Reply {
        status: 302,
        body: String::new(),
        location: Some(location.clone()),
    });
    assert_eq!(
        fixture.cloud().connect(),
        no_connection(CloudRefusal::Failed)
    );
    assert_eq!(fixture.targets(), ["/api/me"]);
    assert_eq!(elsewhere.targets(), Vec::<String>::new());
}

#[test]
fn an_unreachable_origin_is_offline() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let cloud = CloudState::new(
        CloudAccess::preview(&origin, CODE.as_bytes()),
        ZobristAccount::disabled(),
    );
    assert_eq!(cloud.connect(), no_connection(CloudRefusal::Offline));
}

#[test]
fn a_search_sends_the_canonical_position_and_lists_moves_and_games() {
    let moves = json!([
        {"san": "e4", "fen": "ignored", "games": 2, "white": 1, "draws": 1, "black": 0},
        {"san": "--", "fen": "ignored", "games": 1, "white": 0, "draws": 0, "black": 1},
    ]);
    let fixture = Fixture::serve(move |target| {
        if target.contains("/position") {
            matches(START, 2, &moves, &rows())
        } else {
            healthy(target)
        }
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    let _connection = cloud.connect();
    let answer = search(&cloud, &games, &board, "alpha", 1);
    let shown = serde_json::to_value(&answer).unwrap();

    let target = fixture.targets().pop().unwrap();
    assert!(target.starts_with("/api/collections/alpha/position?"));
    assert_eq!(
        asked(&target),
        [
            ("fen".to_owned(), START.to_owned()),
            ("page".to_owned(), "1".to_owned())
        ]
    );
    assert!(fixture.every_request_is_authorized());
    assert_eq!(shown["type"], "Found");
    assert_eq!(shown["total"], 2);
    assert_eq!(shown["page"], 1);
    assert_eq!(shown["pages"], 1);
    assert_eq!(shown["moves"].as_array().map(Vec::len), Some(1));
    let played = &shown["moves"][0];
    assert_eq!(played["san"], "e4");
    assert_eq!(played["play"]["from"], "e2");
    assert_eq!(played["play"]["to"], "e4");
    for (name, count) in [("games", 2), ("white", 1), ("draws", 1), ("black", 0)] {
        assert_eq!(played["counts"][name], count, "{name}");
    }
    assert_eq!(shown["games"], rows());
    assert_private(&fixture, &answer);
}

#[test]
fn pages_follow_the_fixed_server_page_size() {
    let fixture = Fixture::serve(|target| {
        let page = asked(target)
            .into_iter()
            .find(|(name, _)| name == "page")
            .map(|(_, page)| page);
        match (target.contains("/alpha/position"), page.as_deref()) {
            (true, Some("1" | "3")) => matches(START, 250, &json!([]), &rows()),
            (true, _) | (false, Some(_)) => reply(400, r#"{"error":"Page out of range."}"#),
            (false, None) => healthy(target),
        }
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    let _connection = cloud.connect();

    let first = serde_json::to_value(search(&cloud, &games, &board, "alpha", 1)).unwrap();
    assert_eq!((&first["page"], &first["pages"]), (&json!(1), &json!(3)));
    let third = serde_json::to_value(search(&cloud, &games, &board, "alpha", 3)).unwrap();
    assert_eq!((&third["page"], &third["pages"]), (&json!(3), &json!(3)));
    let target = fixture.targets().pop().unwrap();
    assert_eq!(asked(&target)[1], ("page".to_owned(), "3".to_owned()));
    assert_eq!(
        search(&cloud, &games, &board, "alpha", 4),
        no_search(CloudRefusal::PageMissing)
    );
    assert_eq!(
        search(&cloud, &games, &board, "beta_2", 1),
        no_search(CloudRefusal::Failed)
    );
}

#[test]
fn search_failures_become_typed_refusals_and_keep_the_session() {
    let cases: [(fn() -> Reply, CloudRefusal); 6] = [
        (
            || reply(500, r#"{"error":"Cannot read collection."}"#),
            CloudRefusal::Failed,
        ),
        (|| reply(200, "{"), CloudRefusal::Failed),
        (
            || reply(400, r#"{"error":"Invalid FEN."}"#),
            CloudRefusal::Failed,
        ),
        (
            || matches(PUSHED, 1, &json!([]), &rows()),
            CloudRefusal::Failed,
        ),
        (
            || {
                let illegal = json!([{"san": "e5", "fen": "ignored", "games": 1, "white": 1, "draws": 0, "black": 0}]);
                matches(START, 1, &illegal, &rows())
            },
            CloudRefusal::Failed,
        ),
        (|| reply(0, ""), CloudRefusal::Offline),
    ];
    for (answer, refused) in cases {
        let fixture = Fixture::serve(move |target| {
            if target.contains("/alpha/position") {
                answer()
            } else if target.contains("/beta_2/position") {
                matches(START, 0, &json!([]), &json!([]))
            } else {
                healthy(target)
            }
        });
        let (cloud, games) = (fixture.cloud(), SharedGames::default());
        let board = new_board(&games);
        let _connection = cloud.connect();
        assert_eq!(
            search(&cloud, &games, &board, "alpha", 1),
            no_search(refused)
        );
        let empty = search(&cloud, &games, &board, "beta_2", 1);
        assert_eq!(
            serde_json::to_value(&empty).unwrap(),
            json!({"type": "Found", "total": 0, "page": 1, "pages": 1, "moves": [], "games": []})
        );
        assert_eq!(fixture.count("/api/me"), 1);
    }
}

#[test]
fn a_hidden_collection_is_forgotten_until_the_next_connection() {
    let fixture = Fixture::serve(|target| {
        if target.contains("/alpha/position") {
            reply(404, r#"{"error":"Collection not found."}"#)
        } else {
            healthy(target)
        }
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    let _connection = cloud.connect();
    for unlisted in ["gamma", "../me", "alpha/../beta_2", "", "ALPHA"] {
        assert_eq!(
            search(&cloud, &games, &board, unlisted, 1),
            no_search(CloudRefusal::CollectionMissing)
        );
        assert_eq!(
            prepare(&cloud, &games, &board, (unlisted, 7, 4), Instant::now()),
            no_ticket(CloudRefusal::CollectionMissing)
        );
    }
    assert_eq!(fixture.targets(), ["/api/me"]);

    for _repeat in 0..2 {
        assert_eq!(
            search(&cloud, &games, &board, "alpha", 1),
            no_search(CloudRefusal::CollectionMissing)
        );
    }
    assert_eq!(
        prepare(&cloud, &games, &board, ("alpha", 7, 4), Instant::now()),
        no_ticket(CloudRefusal::CollectionMissing)
    );
    assert_eq!(fixture.count("/position"), 1);
    assert_eq!(fixture.count("/games/"), 0);

    assert!(matches!(cloud.connect(), CloudConnection::Connected { .. }));
    let _again = search(&cloud, &games, &board, "alpha", 1);
    assert_eq!(fixture.count("/position"), 2);
}

#[test]
fn a_connection_begun_before_expiry_does_not_revive_the_session() {
    let (release, hold) = gate();
    let profiles = AtomicUsize::new(0);
    let fixture = Fixture::serve(move |target| {
        if target.contains("/position") {
            return reply(401, r#"{"error":"Unauthorized."}"#);
        }
        if target.starts_with("/api/me") && profiles.fetch_add(1, Ordering::SeqCst) > 0 {
            hold();
        }
        healthy(target)
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    assert!(matches!(cloud.connect(), CloudConnection::Connected { .. }));

    let late = thread::scope(|scope| {
        let connecting = scope.spawn(|| cloud.connect());
        fixture.wait_for("/api/me", 2);
        assert_eq!(
            search(&cloud, &games, &board, "alpha", 1),
            no_search(CloudRefusal::Expired)
        );
        drop(release);
        connecting.join().unwrap()
    });
    assert_eq!(late, no_connection(CloudRefusal::Expired));
    assert_eq!(
        search(&cloud, &games, &board, "alpha", 1),
        no_search(CloudRefusal::Expired)
    );
    assert_eq!(fixture.count("/position"), 1);
}

#[test]
fn an_expired_session_silences_every_tile_until_reconnection() {
    let (release, hold) = gate();
    let fixture = Fixture::serve(move |target| {
        if target.contains("/alpha/position") {
            hold();
            reply(401, r#"{"error":"Unauthorized."}"#)
        } else {
            healthy(target)
        }
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let (one, two) = (new_board(&games), new_board(&games));
    let _connection = cloud.connect();
    let now = Instant::now();
    let pending = ticket(&prepare(&cloud, &games, &one, ("alpha", 7, 4), now));

    let (first, second) = thread::scope(|scope| {
        let first = scope.spawn(|| search(&cloud, &games, &one, "alpha", 1));
        fixture.wait_for("/position", 1);
        let second = scope.spawn(|| search(&cloud, &games, &two, "beta_2", 1));
        thread::sleep(Duration::from_millis(200));
        drop(release);
        (first.join().unwrap(), second.join().unwrap())
    });
    assert_eq!(first, no_search(CloudRefusal::Expired));
    assert_eq!(second, no_search(CloudRefusal::Expired));
    assert_eq!(
        search(&cloud, &games, &two, "beta_2", 1),
        no_search(CloudRefusal::Expired)
    );
    assert_eq!(
        refusal(&accept(&cloud, &games, pending, now)),
        Some(CloudRefusal::Changed)
    );
    assert_eq!(fixture.count("/position"), 1);
    assert_eq!(fixture.count("/api/me"), 1);
    assert_eq!(boards(&games).len(), 2);

    assert!(matches!(cloud.connect(), CloudConnection::Connected { .. }));
    assert!(matches!(
        search(&cloud, &games, &two, "beta_2", 1),
        CloudSearchAnswer::Found { .. }
    ));
}

#[test]
fn identical_simultaneous_searches_share_one_scan_without_a_cache() {
    let (release, hold) = gate();
    let fixture = Fixture::serve(move |target| {
        if target.contains("/position") {
            hold();
        }
        healthy(target)
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let (one, two) = (new_board(&games), new_board(&games));
    let _connection = cloud.connect();
    let (first, second) = thread::scope(|scope| {
        let first = scope.spawn(|| search(&cloud, &games, &one, "alpha", 1));
        let second = scope.spawn(|| search(&cloud, &games, &two, "alpha", 1));
        fixture.wait_for("/position", 1);
        thread::sleep(Duration::from_millis(300));
        drop(release);
        (first.join().unwrap(), second.join().unwrap())
    });
    assert!(matches!(first, CloudSearchAnswer::Found { .. }));
    assert_eq!(first, second);
    assert_eq!(fixture.count("/position"), 1);

    let _fresh = search(&cloud, &games, &one, "alpha", 1);
    assert_eq!(fixture.count("/position"), 2);
}

#[test]
fn different_searches_take_turns_on_one_scan_lane() {
    let (inside, peak) = (AtomicUsize::new(0), Arc::new(AtomicUsize::new(0)));
    let highest = Arc::clone(&peak);
    let fixture = Fixture::serve(move |target| {
        if target.contains("/position") {
            highest.fetch_max(inside.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
            thread::sleep(Duration::from_millis(150));
            inside.fetch_sub(1, Ordering::SeqCst);
        }
        healthy(target)
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let (one, two) = (new_board(&games), new_board(&games));
    let _connection = cloud.connect();
    let (first, second) = thread::scope(|scope| {
        let first = scope.spawn(|| search(&cloud, &games, &one, "alpha", 1));
        let second = scope.spawn(|| search(&cloud, &games, &two, "beta_2", 1));
        (first.join().unwrap(), second.join().unwrap())
    });
    assert!(matches!(first, CloudSearchAnswer::Found { .. }));
    assert!(matches!(second, CloudSearchAnswer::Found { .. }));
    assert_eq!(fixture.count("/position"), 2);
    assert_eq!(peak.load(Ordering::SeqCst), 1);
}

#[test]
fn a_changed_board_is_never_searched_and_never_shown_a_late_result() {
    let (release, hold) = gate();
    let fixture = Fixture::serve(move |target| {
        if target.contains("/position") {
            hold();
        }
        healthy(target)
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    let _connection = cloud.connect();
    let mut moved = board.clone();
    moved["revision"] = json!(41);
    assert_eq!(
        search(&cloud, &games, &moved, "alpha", 1),
        no_search(CloudRefusal::Changed)
    );
    assert_eq!(
        prepare(&cloud, &games, &moved, ("alpha", 7, 4), Instant::now()),
        no_ticket(CloudRefusal::Changed)
    );
    assert_eq!(fixture.targets(), ["/api/me"]);

    let late = thread::scope(|scope| {
        let late = scope.spawn(|| search(&cloud, &games, &board, "alpha", 1));
        fixture.wait_for("/position", 1);
        close(&games, &board);
        drop(release);
        late.join().unwrap()
    });
    assert_eq!(late, no_search(CloudRefusal::Changed));
}

#[test]
fn a_game_opens_once_at_the_matching_ply_through_a_ticket() {
    let fixture = Fixture::serve(healthy);
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    let _connection = cloud.connect();
    let now = Instant::now();

    let prepared = prepare(&cloud, &games, &board, ("alpha", 7, 4), now);
    assert_eq!(
        serde_json::to_value(&prepared).unwrap(),
        json!({"type": "Ready", "ticket": ticket(&prepared)})
    );
    assert_eq!(
        fixture.targets().pop().unwrap(),
        "/api/collections/alpha/games/7"
    );
    assert!(fixture.every_request_is_authorized());
    assert_eq!(boards(&games).len(), 1);

    let CloudOpenAnswer::Opened { game, .. } = accept(&cloud, &games, ticket(&prepared), now)
    else {
        unreachable!()
    };
    let opened = board_of(&games, &json!(game));
    assert_eq!(
        opened["fen"],
        "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 4 3"
    );
    assert_eq!(
        refusal(&accept(&cloud, &games, ticket(&prepared), now)),
        Some(CloudRefusal::Changed)
    );
    assert_eq!(boards(&games).len(), 2);
    assert_eq!(fixture.targets().len(), 2);
}

#[test]
fn a_wrong_ply_position_or_game_is_an_error_and_opens_nothing() {
    let fixture = Fixture::serve(healthy);
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    let _connection = cloud.connect();
    for (game, refused) in [
        (("alpha", 7, 1), CloudRefusal::Mismatch),
        (("alpha", 7, 6), CloudRefusal::Mismatch),
        (("alpha", 7, 99), CloudRefusal::Mismatch),
        (("alpha", 8, 8), CloudRefusal::Mismatch),
        (("alpha", 11, 0), CloudRefusal::Failed),
        (("alpha", 404, 0), CloudRefusal::GameMissing),
        (("beta_2", 7, 4), CloudRefusal::CollectionMissing),
    ] {
        assert_eq!(
            prepare(&cloud, &games, &board, game, Instant::now()),
            no_ticket(refused),
            "{game:?}"
        );
    }
    assert_eq!(boards(&games).len(), 1);
    assert_eq!(fixture.count("/games/"), 7);
}

#[test]
fn en_passant_rights_are_sent_to_the_server_and_compared_as_legal_captures() {
    let fixture = Fixture::serve(healthy);
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    let _connection = cloud.connect();
    let now = Instant::now();
    let start = ticket(&prepare(&cloud, &games, &board, ("alpha", 9, 0), now));
    let CloudOpenAnswer::Opened { game, .. } = accept(&cloud, &games, start, now) else {
        unreachable!()
    };
    let game = json!(game);
    advance(&games, &board_of(&games, &game), 9);
    let pushed = board_of(&games, &game);
    assert_eq!(pushed["fen"], PUSHED);

    assert!(matches!(
        search(&cloud, &games, &pushed, "alpha", 1),
        CloudSearchAnswer::Found { .. }
    ));
    let target = fixture.targets().pop().unwrap();
    assert_eq!(asked(&target)[0], ("fen".to_owned(), PUSHED.to_owned()));
    assert_eq!(
        prepare(&cloud, &games, &pushed, ("alpha", 10, 9), now),
        no_ticket(CloudRefusal::Mismatch)
    );
    assert!(matches!(
        prepare(&cloud, &games, &pushed, ("alpha", 9, 9), now),
        CloudPrepareAnswer::Ready { .. }
    ));
}

#[test]
fn a_ticket_dies_with_its_time_its_successor_its_account_or_its_board() {
    let calls = AtomicUsize::new(0);
    let fixture = Fixture::serve(move |target| {
        if target == "/api/me" {
            let id = if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                "first-account"
            } else {
                "second-account"
            };
            let body = json!({"id": id, "name": "Synthetic Player",
                "collections": [{"id": "alpha", "name": "Alpha Games"}]});
            reply(200, &body.to_string())
        } else {
            healthy(target)
        }
    });
    let (cloud, games) = (fixture.cloud(), SharedGames::default());
    let board = new_board(&games);
    let _connection = cloud.connect();
    let now = Instant::now();
    let ready = || ticket(&prepare(&cloud, &games, &board, ("alpha", 7, 4), now));
    let refused = |ticket, at| refusal(&accept(&cloud, &games, ticket, at));

    assert_eq!(
        refused(ready(), now + TICKET_LIFETIME),
        Some(CloudRefusal::Changed)
    );
    let (older, newer) = (ready(), ready());
    assert_ne!(older, newer);
    assert_eq!(refused(older, now), Some(CloudRefusal::Changed));
    let almost = (now + TICKET_LIFETIME)
        .checked_sub(Duration::from_millis(1))
        .unwrap();
    assert_eq!(refused(newer, almost), None);

    let orphan = ready();
    assert!(matches!(cloud.connect(), CloudConnection::Connected { .. }));
    assert_eq!(refused(orphan, now), Some(CloudRefusal::Changed));

    let closed = ready();
    close(&games, &board);
    assert_eq!(refused(closed, now), Some(CloudRefusal::Changed));
    assert_eq!(boards(&games).len(), 1);
}
