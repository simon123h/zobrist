use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::join;
use tower::ServiceExt;

use super::Preview;

const LOG: &str = "/api/activity";
const SETTINGS: &str = "/api/activity/settings";
const BATCH: &str = "5b0c7a52-3f5e-4c1b-9a53-0f6f0f3f8f11";
const DAY: u64 = 24 * 60 * 60;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn yes(topics: bool) -> Value {
    json!({"log":"yes","topics":topics,"text":1})
}

fn no() -> Value {
    json!({"log":"no","text":1})
}

fn batch(entries: &Value) -> Value {
    json!({"batch":BATCH,"app":"web","sent":1000,"entries":entries})
}

fn click(time: u64) -> Value {
    json!({"time":time,"kind":"clicked","button":"flip-board","count":1})
}

fn question() -> Value {
    json!({"time":1000,"kind":"asked","topic":"chess"})
}

impl Preview {
    fn logging() -> Self {
        let mut preview = Self::new();
        preview.configure(&json!({"activity":true}));
        preview
    }

    async fn activity(
        &self,
        method: Method,
        path: &str,
        code: &str,
        body: &Value,
        status: StatusCode,
    ) -> Value {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        self.api(request, status).await
    }

    async fn answer(&self, code: &str, answer: &Value) {
        assert_eq!(
            self.activity(Method::PUT, SETTINGS, code, answer, StatusCode::OK)
                .await,
            *answer
        );
    }

    async fn send(&self, code: &str, batch: &Value, status: StatusCode) -> Value {
        self.activity(Method::POST, LOG, code, batch, status).await
    }

    /// A refused batch, with the seconds after which the app may try again.
    async fn refused(&self, code: &str, batch: &Value) -> (StatusCode, String, Value) {
        let request = Request::post(LOG)
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(batch.to_string()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let wait = response.headers()[header::RETRY_AFTER].to_str().unwrap();
        let wait = wait.to_owned();
        let body = to_bytes(response.into_body(), 1000).await.unwrap();
        (status, wait, serde_json::from_slice(&body).unwrap())
    }

    fn accounts(&self) -> PathBuf {
        self.directory.path().join("config.json.analyses")
    }

    fn day(&self, day: u64) -> PathBuf {
        self.accounts().join("activity").join(day.to_string())
    }

    /// The batches of one account in the files of all days, oldest first.
    fn stored(&self, account: &str) -> Vec<Value> {
        let name = format!("{}.jsonl", hex::encode(Sha256::digest(account)));
        let mut days: Vec<_> = fs::read_dir(self.accounts().join("activity"))
            .into_iter()
            .flatten()
            .map(|day| day.unwrap().path())
            .collect();
        days.sort();
        days.iter()
            .filter_map(|day| fs::read_to_string(day.join(&name)).ok())
            .flat_map(|file| {
                file.lines()
                    .filter(|line| !line.is_empty())
                    .map(|line| serde_json::from_str(line).unwrap())
                    .collect::<Vec<_>>()
            })
            .collect()
    }
}

#[tokio::test]
async fn nothing_is_stored_before_a_yes_and_everything_goes_after_a_no() {
    let mut preview = Preview::logging();
    let refusal = json!({"error":"This account does not share what it uses."});
    let sent = batch(&json!([click(1000)]));
    assert_eq!(
        preview.get(SETTINGS, &preview.bob, StatusCode::OK).await,
        Value::Null
    );
    assert_eq!(
        preview
            .send(&preview.bob, &sent, StatusCode::FORBIDDEN)
            .await,
        refusal
    );
    assert!(!preview.accounts().join("activity").exists());

    preview.answer(&preview.bob, &yes(false)).await;
    preview.answer(&preview.alice, &yes(false)).await;
    for code in [&preview.bob, &preview.alice] {
        assert_eq!(
            preview.send(code, &sent, StatusCode::OK).await,
            json!({"skipped":0})
        );
    }
    preview.configure(&json!({}));
    assert_eq!(
        preview.get(SETTINGS, &preview.bob, StatusCode::OK).await,
        yes(false)
    );
    assert_eq!(preview.stored("bob").len(), 1);

    preview.answer(&preview.bob, &no()).await;
    assert_eq!(preview.stored("bob"), Vec::<Value>::new());
    assert_eq!(preview.stored("alice").len(), 1);
    assert_eq!(
        preview
            .send(&preview.bob, &sent, StatusCode::FORBIDDEN)
            .await,
        refusal
    );
    assert_eq!(
        preview.get(SETTINGS, &preview.bob, StatusCode::OK).await,
        no()
    );
}

#[tokio::test]
async fn the_last_100_answers_stay_with_their_times() {
    let preview = Preview::logging();
    let start = now();
    for answer in [yes(true), yes(true), yes(false), no()] {
        preview.answer(&preview.bob, &answer).await;
    }
    let file = preview
        .accounts()
        .join(hex::encode(Sha256::digest("bob")))
        .join("activity.json");
    let stored = || serde_json::from_slice::<Vec<Value>>(&fs::read(&file).unwrap()).unwrap();
    let answers: Vec<_> = stored().iter().map(|one| one["answer"].clone()).collect();
    assert_eq!(answers, [yes(true), yes(false), no()]);
    for answer in stored() {
        assert!((start..=now()).contains(&answer["time"].as_u64().unwrap()));
    }

    let many: Vec<_> = (0..100)
        .map(|time| json!({"time":time,"answer":no()}))
        .collect();
    fs::write(&file, json!(many).to_string()).unwrap();
    preview.answer(&preview.bob, &yes(false)).await;
    assert_eq!(stored().len(), 100);
    assert_eq!(stored()[0]["time"], 1);
    assert_eq!(stored()[99]["answer"], yes(false));
}

#[tokio::test]
async fn a_batch_keeps_only_known_names_and_no_text() {
    let preview = Preview::logging();
    preview.answer(&preview.bob, &yes(true)).await;
    let before = now();
    let answer = preview
        .send(
            &preview.bob,
            &json!({"batch":BATCH,"app":"desktop","version":"0.9.1","sent":1000,"entries":[
                {"time":940,"kind":"opened","page":"my-games"},
                {"time":950,"kind":"clicked","button":"flip-board","count":3,"note":"Ada"},
                {"time":960,"kind":"did","action":"import-pgn","result":"failed",
                    "reason":"unreadable-file"},
                {"time":970,"kind":"did","action":"import-lichess","result":"finished"},
                {"time":980,"kind":"searched","place":"games","found":false,"query":"Ada"},
                {"time":990,"kind":"asked","topic":"using-zobrist","feature":"import-pgn"},
                {"time":990,"kind":"asked","topic":"other"},
                {"time":990,"kind":"opened","page":"Ada"},
                {"time":990,"kind":"clicked","button":"flip-board","count":0},
                {"time":990,"kind":"did","action":"import-pgn","result":"failed"},
                {"time":990,"kind":"asked","topic":"using-zobrist","feature":"Ada"},
                {"time":990,"kind":"feedback"},
                "Ada"
            ]}),
            StatusCode::OK,
        )
        .await;
    assert_eq!(answer, json!({"skipped":6}));
    let mut stored = preview.stored("bob");
    let first = stored[0]["entries"][0]["time"].as_u64().unwrap();
    assert!((before - 60..=now() - 60).contains(&first));
    for entry in stored[0]["entries"].as_array_mut().unwrap() {
        entry["time"] = json!(entry["time"].as_u64().unwrap() - first);
    }
    assert_eq!(
        stored,
        [
            json!({"batch":BATCH,"app":"desktop","version":"0.9.1","entries":[
                {"time":0,"kind":"opened","page":"my-games"},
                {"time":10,"kind":"clicked","button":"flip-board","count":3},
                {"time":20,"kind":"did","action":"import-pgn","result":"failed",
                    "reason":"unreadable-file"},
                {"time":30,"kind":"did","action":"import-lichess","result":"finished"},
                {"time":40,"kind":"searched","place":"games","found":false},
                {"time":50,"kind":"asked","topic":"using-zobrist","feature":"import-pgn"},
                {"time":50,"kind":"asked","topic":"other"}
            ]})
        ]
    );
}

#[tokio::test]
async fn topics_need_a_yes_of_their_own_and_go_without_the_rest() {
    let preview = Preview::logging();
    let sent = batch(&json!([question(), click(1000)]));
    preview.answer(&preview.bob, &yes(true)).await;
    assert_eq!(
        preview.send(&preview.bob, &sent, StatusCode::OK).await,
        json!({"skipped":0})
    );
    preview.answer(&preview.bob, &yes(false)).await;
    let mut next = sent.clone();
    next["batch"] = json!("5b0c7a52-3f5e-4c1b-9a53-0f6f0f3f8f12");
    assert_eq!(
        preview.send(&preview.bob, &next, StatusCode::OK).await,
        json!({"skipped":1})
    );
    let stored = preview.stored("bob");
    assert_eq!(stored.len(), 2);
    for batch in stored {
        assert_eq!(batch["entries"].as_array().unwrap().len(), 1);
        assert_eq!(batch["entries"][0]["kind"], "clicked");
    }
    for invalid in [
        json!({"log":"no","topics":true,"text":1}),
        json!({"log":"yes","text":1}),
        json!({"log":"yes","topics":true}),
    ] {
        let status = StatusCode::UNPROCESSABLE_ENTITY;
        preview
            .activity(Method::PUT, SETTINGS, &preview.bob, &invalid, status)
            .await;
    }
    let long = json!({"log":"no","text":1,"note":"a".repeat(1024)});
    let status = StatusCode::PAYLOAD_TOO_LARGE;
    preview
        .activity(Method::PUT, SETTINGS, &preview.bob, &long, status)
        .await;
}

#[tokio::test]
async fn days_without_topics_are_not_written_again() {
    let preview = Preview::logging();
    preview.answer(&preview.bob, &yes(false)).await;
    let sent = batch(&json!([click(1000)]));
    preview.send(&preview.bob, &sent, StatusCode::OK).await;
    let file = preview
        .day(now() / DAY)
        .join(format!("{}.jsonl", hex::encode(Sha256::digest("bob"))));
    let cut_off = format!("{}\n{{", fs::read_to_string(&file).unwrap());
    fs::write(&file, &cut_off).unwrap();
    let newer = json!({"log":"yes","topics":false,"text":2});
    preview.answer(&preview.bob, &newer).await;
    assert_eq!(fs::read_to_string(&file).unwrap(), cut_off);
}

#[tokio::test]
async fn a_batch_that_arrives_again_is_stored_once() {
    let mut preview = Preview::logging();
    preview.answer(&preview.bob, &yes(false)).await;
    let sent = batch(&json!([click(1000)]));
    preview.send(&preview.bob, &sent, StatusCode::OK).await;
    let today = now() / DAY;
    fs::rename(preview.day(today), preview.day(today - 6)).unwrap();
    preview.configure(&json!({}));
    assert_eq!(
        preview.send(&preview.bob, &sent, StatusCode::OK).await,
        json!({"skipped":0})
    );
    assert_eq!(preview.stored("bob").len(), 1);
}

#[tokio::test]
async fn an_entry_that_waited_longer_than_7_days_is_skipped() {
    let preview = Preview::logging();
    preview.answer(&preview.bob, &yes(false)).await;
    let sent = 7 * DAY + 1;
    assert_eq!(
        preview
            .send(
                &preview.bob,
                &json!({"batch":BATCH,"app":"web","sent":sent,"entries":[
                    click(0), click(1), click(sent + 5)
                ]}),
                StatusCode::OK
            )
            .await,
        json!({"skipped":1})
    );
    let stored = preview.stored("bob");
    let time = |entry: usize| stored[0]["entries"][entry]["time"].as_u64().unwrap();
    assert_eq!(time(1) - time(0), 7 * DAY);
    assert!(time(1) <= now());
}

#[tokio::test]
async fn entries_go_after_90_days_and_when_the_player_asks() {
    let mut preview = Preview::logging();
    preview.answer(&preview.bob, &yes(false)).await;
    let sent = batch(&json!([click(1000)]));
    preview.send(&preview.bob, &sent, StatusCode::OK).await;
    let today = now() / DAY;
    fs::rename(preview.day(today), preview.day(today - 90)).unwrap();
    preview.send(&preview.bob, &sent, StatusCode::OK).await;
    fs::rename(preview.day(today), preview.day(today - 89)).unwrap();
    preview.send(&preview.bob, &sent, StatusCode::OK).await;
    assert_eq!(preview.stored("bob").len(), 3);

    preview.configure(&json!({}));
    assert!(!preview.day(today - 90).exists());
    assert_eq!(preview.stored("bob").len(), 2);
    assert_eq!(
        preview
            .activity(
                Method::DELETE,
                LOG,
                &preview.bob,
                &Value::Null,
                StatusCode::OK
            )
            .await,
        Value::Null
    );
    assert_eq!(preview.stored("bob"), Vec::<Value>::new());
    assert_eq!(
        preview.get(SETTINGS, &preview.bob, StatusCode::OK).await,
        yes(false)
    );
}

#[tokio::test]
async fn too_large_and_malformed_batches_are_refused() {
    let preview = Preview::logging();
    preview.answer(&preview.bob, &yes(false)).await;
    let mut unnamed = batch(&json!([click(1000)]));
    unnamed["batch"] = json!("Ada");
    let mut version = batch(&json!([click(1000)]));
    version["version"] = json!("1".repeat(41));
    let mut account = batch(&json!([click(1000)]));
    account["account"] = json!("alice");
    let long = json!([{"time":1000,"kind":"opened","page":"a".repeat(64 * 1024)}]);
    for (sent, status) in [
        (unnamed, StatusCode::BAD_REQUEST),
        (version, StatusCode::BAD_REQUEST),
        (account, StatusCode::UNPROCESSABLE_ENTITY),
        (batch(&json!(vec![0; 501])), StatusCode::PAYLOAD_TOO_LARGE),
        (batch(&long), StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        preview.send(&preview.bob, &sent, status).await;
    }
    assert_eq!(preview.stored("bob"), Vec::<Value>::new());
}

#[tokio::test]
async fn an_account_stores_at_most_1_mebibyte_a_day_beside_its_storage() {
    let preview = Preview::logging();
    preview.answer(&preview.bob, &yes(false)).await;
    preview
        .send(&preview.bob, &batch(&json!([click(1000)])), StatusCode::OK)
        .await;
    let file = preview
        .day(now() / DAY)
        .join(format!("{}.jsonl", hex::encode(Sha256::digest("bob"))));
    let full = format!(
        "{}\n{}",
        fs::read_to_string(&file).unwrap(),
        "x".repeat(1024 * 1024)
    );
    fs::write(&file, &full).unwrap();
    let mut next = batch(&json!([click(1000)]));
    next["batch"] = json!("5b0c7a52-3f5e-4c1b-9a53-0f6f0f3f8f12");
    assert_eq!(
        preview.refused(&preview.bob, &next).await,
        (
            StatusCode::TOO_MANY_REQUESTS,
            "3600".into(),
            json!({"error":"This account sent too much today."})
        )
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), full);
    let restarted = super::router(&preview.directory.path().join("config.json"), None).unwrap();
    let preview = Preview {
        app: restarted,
        ..preview
    };
    assert_eq!(
        preview.get("/api/me", &preview.bob, StatusCode::OK).await["usedBytes"],
        0
    );
}

#[tokio::test]
async fn an_account_stores_one_batch_at_a_time_and_a_no_waits_for_it() {
    let preview = Preview::logging();
    preview.answer(&preview.bob, &yes(false)).await;
    preview.answer(&preview.alice, &yes(false)).await;
    let sent = batch(&json!([click(1000)]));
    preview.send(&preview.bob, &sent, StatusCode::OK).await;
    let name = format!("{}.jsonl", hex::encode(Sha256::digest("bob")));
    let today = now() / DAY;
    let full = fs::read_to_string(preview.day(today).join(&name)).unwrap();
    let full = full.repeat(1024 * 1024 / full.len());
    for day in today - 7..today {
        fs::create_dir(preview.day(day)).unwrap();
        fs::write(preview.day(day).join(&name), &full).unwrap();
    }
    let mut next = sent.clone();
    next["batch"] = json!("5b0c7a52-3f5e-4c1b-9a53-0f6f0f3f8f12");
    let no = no();
    let (_, refused, other, ()) = join!(
        preview.send(&preview.bob, &next, StatusCode::OK),
        preview.refused(&preview.bob, &sent),
        preview.send(&preview.alice, &sent, StatusCode::OK),
        preview.answer(&preview.bob, &no),
    );
    assert_eq!(
        refused,
        (
            StatusCode::TOO_MANY_REQUESTS,
            "60".into(),
            json!({"error":"Another batch of this account is still being stored."})
        )
    );
    assert_eq!(other, json!({"skipped":0}));
    assert_eq!(preview.stored("bob"), Vec::<Value>::new());
    assert_eq!(preview.stored("alice").len(), 1);
}

#[tokio::test]
async fn a_blocked_account_loses_its_entries_and_is_asked_again() {
    let mut preview = Preview::logging();
    let sent = batch(&json!([click(1000)]));
    for code in [&preview.bob, &preview.alice] {
        preview.answer(code, &yes(false)).await;
        preview.send(code, &sent, StatusCode::OK).await;
    }
    let blocked = json!({"state":"blocked","storageBytes":0});
    preview.decide("bob", &blocked, StatusCode::OK).await;
    preview.configure(&json!({}));
    assert_eq!(preview.stored("bob"), Vec::<Value>::new());
    assert_eq!(preview.stored("alice").len(), 1);
    let active = json!({"state":"active","storageBytes":0});
    preview.decide("bob", &active, StatusCode::OK).await;
    for (code, answer) in [(&preview.bob, Value::Null), (&preview.alice, yes(false))] {
        assert_eq!(preview.get(SETTINGS, code, StatusCode::OK).await, answer);
    }
}

#[tokio::test]
async fn the_oldest_days_go_when_all_accounts_together_exceed_1_gibibyte() {
    let mut preview = Preview::logging();
    preview.answer(&preview.bob, &yes(false)).await;
    let sent = batch(&json!([click(1000)]));
    preview.send(&preview.bob, &sent, StatusCode::OK).await;
    let today = now() / DAY;
    for (day, bytes) in [(today - 3, 1), (today - 2, 1 << 29), (today - 1, 1 << 29)] {
        fs::create_dir(preview.day(day)).unwrap();
        let file = fs::File::create(preview.day(day).join("others.jsonl")).unwrap();
        file.set_len(bytes).unwrap();
    }
    preview.configure(&json!({}));
    assert!(!preview.day(today - 3).exists());
    assert!(!preview.day(today - 2).exists());
    assert!(preview.day(today - 1).exists());
    assert_eq!(preview.stored("bob").len(), 1);
}

#[tokio::test]
async fn a_batch_that_was_cut_off_hides_only_itself() {
    let preview = Preview::logging();
    preview.answer(&preview.bob, &yes(true)).await;
    let sent = batch(&json!([question(), click(1000)]));
    preview.send(&preview.bob, &sent, StatusCode::OK).await;
    let file = preview
        .day(now() / DAY)
        .join(format!("{}.jsonl", hex::encode(Sha256::digest("bob"))));
    let mut cut = fs::read(&file).unwrap();
    cut.extend(b"\n{\"batch\":\"5b0c7a52-3f5e-4c1b-9a53-0f6f0f3f8f12\",\"version\":\"\xc3");
    fs::write(&file, cut).unwrap();
    assert_eq!(
        preview.send(&preview.bob, &sent, StatusCode::OK).await,
        json!({"skipped":0})
    );
    preview.answer(&preview.bob, &yes(false)).await;
    let stored = preview.stored("bob");
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0]["entries"].as_array().unwrap().len(), 1);
    assert_eq!(stored[0]["entries"][0]["kind"], "clicked");
}

#[tokio::test]
async fn the_log_exists_only_when_the_configuration_turns_it_on() {
    let preview = Preview::new();
    assert_eq!(
        preview
            .get(SETTINGS, &preview.bob, StatusCode::NOT_FOUND)
            .await,
        json!({"error":"Unknown endpoint."})
    );
    for (method, path) in [
        (Method::PUT, SETTINGS),
        (Method::POST, LOG),
        (Method::DELETE, LOG),
    ] {
        preview
            .activity(
                method,
                path,
                &preview.bob,
                &yes(false),
                StatusCode::NOT_FOUND,
            )
            .await;
    }
}

#[tokio::test]
async fn an_administrator_sees_what_a_player_used_and_leaves_an_entry() {
    let mut preview = Preview::logging();
    preview.configure(&json!({}));
    let path = "/api/admin/accounts/bob/activity?reason=support";
    let nothing = json!({"answer":null,"entries":[],"more":false});
    assert_eq!(
        preview.get(path, &preview.alice, StatusCode::OK).await,
        nothing
    );
    preview.answer(&preview.bob, &yes(false)).await;
    let first = batch(&json!([click(990), click(1000)]));
    let late = json!({"batch":"5b0c7a52-3f5e-4c1b-9a53-0f6f0f3f8f12","app":"desktop",
        "version":"0.9.1","sent":1000,"entries":[{"time":995,"kind":"opened","page":"files"}]});
    let before = now();
    for sent in [first, late] {
        preview.send(&preview.bob, &sent, StatusCode::OK).await;
    }
    let mut used = preview.get(path, &preview.alice, StatusCode::OK).await;
    let slack = now() - before;
    let mut ago = Vec::new();
    for entry in used["entries"].as_array_mut().unwrap() {
        let time = entry.as_object_mut().unwrap().remove("time").unwrap();
        ago.push(before + slack - time.as_u64().unwrap());
    }
    for (ago, expected) in ago.into_iter().zip([0, 5, 10]) {
        assert!((expected..=expected + slack).contains(&ago));
    }
    let clicked = json!({"app":"web","kind":"clicked","button":"flip-board","count":1});
    let opened = json!({"app":"desktop","version":"0.9.1","kind":"opened","page":"files"});
    assert_eq!(
        used,
        json!({"answer":yes(false),"entries":[clicked, opened, clicked],"more":false})
    );

    for (path, code, status, error) in [
        (
            "/api/admin/accounts/bob/activity",
            &preview.alice,
            StatusCode::BAD_REQUEST,
            "Give a reason: support, error or abuse.",
        ),
        (
            "/api/admin/accounts/bob/activity?reason=boredom",
            &preview.alice,
            StatusCode::BAD_REQUEST,
            "Give a reason: support, error or abuse.",
        ),
        (
            "/api/admin/accounts/nobody/activity?reason=error",
            &preview.alice,
            StatusCode::NOT_FOUND,
            "Account not found.",
        ),
        (
            path,
            &preview.bob,
            StatusCode::FORBIDDEN,
            "Only for administrators.",
        ),
    ] {
        assert_eq!(
            preview.get(path, code, status).await,
            json!({"error":error})
        );
    }
    let log = preview
        .get("/api/admin/log", &preview.alice, StatusCode::OK)
        .await;
    let looks = log["entries"].as_array().unwrap();
    assert_eq!(looks.len(), 2);
    for look in looks {
        assert_eq!(look["by"], "alice");
        assert_eq!(look["kind"], "looked");
        assert_eq!(look["account"], "bob");
        assert_eq!(look["reason"], "support");
    }
    assert_eq!(log["people"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn an_administrator_sees_the_thousand_newest_entries_of_a_player() {
    let mut preview = Preview::logging();
    preview.configure(&json!({}));
    let file = format!("{}.jsonl", hex::encode(Sha256::digest("bob")));
    let today = now() / DAY;
    for (day, entries) in [(today - 1, vec![click(1)]), (today, vec![click(2); 1000])] {
        fs::create_dir_all(preview.day(day)).unwrap();
        let line = json!({"batch":BATCH,"app":"web","entries":entries});
        fs::write(preview.day(day).join(&file), format!("\n{line}")).unwrap();
    }
    let path = "/api/admin/accounts/bob/activity?reason=abuse";
    for more in [true, false] {
        let used = preview.get(path, &preview.alice, StatusCode::OK).await;
        assert_eq!(used["more"], more);
        let entries = used["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1000);
        assert!(entries.iter().all(|entry| entry["time"] == 2));
        fs::remove_dir_all(preview.day(today - 1)).unwrap_or_default();
    }
}

#[tokio::test]
async fn a_batch_that_waited_does_not_hide_newer_entries_from_an_administrator() {
    let mut preview = Preview::logging();
    preview.configure(&json!({}));
    let file = format!("{}.jsonl", hex::encode(Sha256::digest("bob")));
    let today = now() / DAY;
    let newest = (today - 1) * DAY;
    let waited = vec![click(newest - 1); 1001];
    for (day, entries) in [(today - 1, vec![click(newest)]), (today, waited)] {
        fs::create_dir_all(preview.day(day)).unwrap();
        let line = json!({"batch":BATCH,"app":"web","entries":entries});
        fs::write(preview.day(day).join(&file), format!("\n{line}")).unwrap();
    }
    let path = "/api/admin/accounts/bob/activity?reason=support";
    let used = preview.get(path, &preview.alice, StatusCode::OK).await;
    assert_eq!(used["entries"][0]["time"], newest);
    assert_eq!(used["entries"][1]["time"], newest - 1);
    assert_eq!(used["entries"].as_array().unwrap().len(), 1000);
    assert_eq!(used["more"], true);
}
