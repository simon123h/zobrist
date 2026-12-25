use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::{Preview, router};

const SYNC: &str = "/api/sync";
const TRAINING: &str = "/api/sync/training";

fn request(method: &str, code: &str, data: &Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(TRAINING)
        .header(header::AUTHORIZATION, format!("Bearer {code}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(data.to_string()))
        .unwrap()
}

fn result(number: u32) -> Value {
    json!({"id":format!("result-{number:09}"), "body":{"version":1,"puzzle":number}})
}

fn results(numbers: impl IntoIterator<Item = u32>) -> Value {
    numbers.into_iter().map(result).collect()
}

/// Its line in the file is `bytes` bytes long and one device made it alone.
fn long_result(number: u32, bytes: usize) -> Value {
    let mut result = result(number);
    result["body"] = json!({"moves":""});
    let rest = json!({"id":result["id"],"stamp":"00000000","body":result["body"]});
    result["body"]["moves"] = "x".repeat(bytes - rest.to_string().len() - 1).into();
    result
}

impl Preview {
    async fn exchange(&self, code: &str, marker: &Value, entries: Value) -> Value {
        let data = json!({"marker":marker,"entries":entries});
        let response = self
            .app
            .clone()
            .oneshot(request("POST", code, &data))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    /// Signs a new device in, which gets everything and has nothing to add.
    async fn device(&self, code: &str) -> Value {
        let answer = self.exchange(code, &Value::Null, json!([])).await;
        assert_eq!(answer["restart"], "merge");
        answer
    }

    async fn delete_everything(&self, code: &str) -> Value {
        let answer = self
            .api(request("DELETE", code, &Value::Null), StatusCode::OK)
            .await;
        assert_eq!(answer.as_object().unwrap().len(), 1);
        answer["marker"].clone()
    }

    async fn switch(&self, code: &str, saving: bool) -> Value {
        let change = request("PUT", code, &json!({"saving":saving}));
        self.api(change, StatusCode::OK).await
    }

    fn alice_training(&self) -> PathBuf {
        self.alice_analysis("training.jsonl")
    }
}

#[tokio::test]
async fn every_device_gets_the_results_of_the_others_in_one_order() {
    let preview = Preview::new();
    let first = preview.device(&preview.alice).await;
    let marker = &first["marker"];
    assert_eq!(
        first,
        json!({"saving":true,"restart":"merge","entries":[],"marker":marker,"more":false,"refused":[]})
    );
    let second = preview.device(&preview.alice).await;

    let sent = preview
        .exchange(&preview.alice, marker, results([2, 1]))
        .await;
    let marker = &sent["marker"];
    // Whoever sent a result has it already.
    assert_eq!(
        sent,
        json!({"saving":true,"entries":[],"marker":marker,"more":false,"refused":[]})
    );
    let answer = preview
        .exchange(&preview.alice, &second["marker"], results([3]))
        .await;
    assert_eq!(answer["entries"], results([2, 1]));
    let answer = preview.exchange(&preview.alice, marker, json!([])).await;
    assert_eq!(answer["entries"], results([3]));
    let answer = preview
        .exchange(&preview.alice, &answer["marker"], json!([]))
        .await;
    assert_eq!(answer["entries"], json!([]));

    let new = preview.device(&preview.alice).await;
    assert_eq!(new["entries"], results([2, 1, 3]));
    let other = preview.device(&preview.bob).await;
    assert_eq!(other["entries"], json!([]));
}

#[tokio::test]
async fn a_request_that_is_sent_again_saves_each_result_once() {
    let preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    for _ in 0..2 {
        let answer = preview
            .exchange(&preview.alice, &marker, results([1, 2, 1]))
            .await;
        assert_eq!(answer["entries"], json!([]));
        assert_eq!(answer["refused"], json!([]));
    }
    let mut changed = result(1);
    changed["body"] = json!({"version":2});
    let answer = preview
        .exchange(&preview.alice, &marker, json!([changed, result(3)]))
        .await;
    assert_eq!(answer["entries"], results([2]));
    let all = preview.device(&preview.alice).await;
    assert_eq!(all["entries"], results([1, 2, 3]));
}

#[tokio::test]
async fn a_new_device_gets_the_list_before_it_may_add_to_it() {
    let preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    for unknown in [Value::Null, json!(""), json!("a.b.c.d"), json!("1.2.3.4.5")] {
        let answer = preview
            .exchange(&preview.alice, &unknown, results([2]))
            .await;
        assert_eq!(answer["restart"], "merge");
        assert_eq!(answer["entries"], results([1]));
    }
    let all = preview.device(&preview.alice).await;
    assert_eq!(all["entries"], results([1]));
}

#[tokio::test]
async fn results_and_markers_survive_a_restart_of_the_server() {
    let mut preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let sent = preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    let later = preview
        .exchange(&preview.alice, &sent["marker"], results([2]))
        .await;
    preview.app = router(&preview.directory.path().join("config.json"), None).unwrap();
    for (marker, missing) in [
        (&marker, results([1, 2])),
        (&sent["marker"], results([2])),
        (&later["marker"], json!([])),
    ] {
        let answer = preview.exchange(&preview.alice, marker, json!([])).await;
        assert_eq!(answer.get("restart"), None);
        assert_eq!(answer["entries"], missing);
    }
}

#[tokio::test]
async fn a_body_comes_back_as_the_app_wrote_it() {
    let preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let body = r#"{"z":1.10,"a":123456789012345678901234567890,"text":"a\nb é \u00e9","z":[]}"#;
    let data = format!(
        "{{\"marker\":{marker},\"entries\":[{{\"id\":\"-_AZaz0123456789\",\"body\":\r\n {}\r\n}}]}}",
        body.replace(",\"a\"", ",\r\n\"a\"")
    );
    let mut sent = request("POST", &preview.alice, &Value::Null);
    *sent.body_mut() = Body::from(data);
    let response = preview.app.clone().oneshot(sent).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);

    let everything = json!({"marker":null,"entries":[]});
    let response = preview
        .app
        .clone()
        .oneshot(request("POST", &preview.alice, &everything))
        .await
        .unwrap();
    let answer = to_bytes(response.into_body(), 10_000).await.unwrap();
    let answer = String::from_utf8(answer.to_vec()).unwrap();
    let expected = body.replace(",\"a\"", ",  \"a\"");
    assert!(answer.contains(&expected), "{answer}");
}

#[tokio::test]
async fn devices_that_send_at_the_same_time_lose_nothing() {
    let preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let devices: Vec<_> = (0..20)
        .map(|device| {
            let entries = results([1000, device, device + 100]);
            let data = json!({"marker":marker,"entries":entries});
            let answer = preview
                .app
                .clone()
                .oneshot(request("POST", &preview.alice, &data));
            tokio::spawn(answer)
        })
        .collect();
    for device in devices {
        let response = device.await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    let all = preview.device(&preview.alice).await;
    let entries = all["entries"].as_array().unwrap();
    let different: HashSet<_> = entries.iter().map(|entry| entry["id"].as_str()).collect();
    assert_eq!((entries.len(), different.len()), (41, 41));
}

#[tokio::test]
async fn saving_can_be_turned_off_for_the_whole_account() {
    let mut preview = Preview::new();
    assert_eq!(
        preview.get(SYNC, &preview.alice, StatusCode::OK).await,
        json!({"training":{"saving":true,"bytes":0}})
    );
    // It also works before the first result.
    assert_eq!(
        preview.switch(&preview.alice, false).await,
        json!({"training":{"saving":false,"bytes":0}})
    );
    preview.switch(&preview.alice, true).await;
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let sent = preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    // {"id":"result-000000001","stamp":"01234567","body":{"version":1,"puzzle":1}} and a line end
    let one = json!({"training":{"saving":false,"bytes":77}});
    assert_eq!(preview.switch(&preview.alice, false).await, one);

    preview.app = router(&preview.directory.path().join("config.json"), None).unwrap();
    let off = preview
        .exchange(&preview.alice, &sent["marker"], results([2]))
        .await;
    assert_eq!(
        off,
        json!({"saving":false,"entries":[],"marker":sent["marker"],"more":false,"refused":[]})
    );
    // Other devices still get what was saved before.
    let other = preview.exchange(&preview.alice, &marker, json!([])).await;
    assert_eq!(other["entries"], results([1]));
    assert_eq!(preview.get(SYNC, &preview.alice, StatusCode::OK).await, one);
    let bob = preview.get(SYNC, &preview.bob, StatusCode::OK).await;
    assert_eq!(bob["training"]["saving"], true);

    preview.switch(&preview.alice, true).await;
    let on = preview
        .exchange(&preview.alice, &off["marker"], results([2]))
        .await;
    assert_eq!(on["saving"], true);
    let all = preview.device(&preview.alice).await;
    assert_eq!(all["entries"], results([1, 2]));
}

#[tokio::test]
async fn delete_everything_reaches_every_device() {
    let preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let sent = preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    let sent = &sent["marker"];
    let mut deleted = Vec::new();
    for _ in 0..2 {
        deleted.push(preview.delete_everything(&preview.alice).await);
        let left = fs::read_to_string(preview.alice_training()).unwrap();
        assert!(!left.contains("result-"), "{left}");
        // What another device has not sent yet goes too.
        for old in [&marker, sent, &deleted[0]] {
            if old == deleted.last().unwrap() {
                continue;
            }
            let answer = preview.exchange(&preview.alice, old, results([2])).await;
            assert_eq!(answer["restart"], "forget");
            assert_eq!(answer["entries"], json!([]));
            assert_eq!(answer["marker"], *deleted.last().unwrap());
        }
    }
    let answer = preview
        .exchange(&preview.alice, &deleted[1], results([3]))
        .await;
    assert_eq!(answer.get("restart"), None);
    let old = preview.exchange(&preview.alice, sent, json!([])).await;
    assert_eq!(old["restart"], "forget");
    assert_eq!(old["entries"], results([3]));

    // A clock that was set back makes no deletion look older than the one before it.
    let file = preview.alice_training();
    let list = fs::read_to_string(&file).unwrap();
    let (_, rest) = list.split_once(',').unwrap();
    fs::write(&file, format!("{{\"round\":4102444800000,{rest}")).unwrap();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    preview.delete_everything(&preview.alice).await;
    let answer = preview.exchange(&preview.alice, &marker, json!([])).await;
    assert_eq!(answer["restart"], "forget");

    // The switch belongs to the account and not to its results.
    preview.switch(&preview.alice, false).await;
    let marker = preview.delete_everything(&preview.alice).await;
    let answer = preview
        .exchange(&preview.alice, &marker, results([4]))
        .await;
    assert_eq!(answer["saving"], false);
    assert_eq!(answer["entries"], json!([]));
}

#[tokio::test]
async fn an_older_copy_of_the_file_loses_and_revives_nothing() {
    let preview = Preview::new();
    let file = preview.alice_training();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let first = preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    let copy = fs::read(&file).unwrap();
    let second = preview
        .exchange(&preview.alice, &first["marker"], results([2]))
        .await;

    // The next result takes the place that the lost one had.
    fs::write(&file, &copy).unwrap();
    let other = preview
        .exchange(&preview.alice, &first["marker"], results([3]))
        .await;
    assert_eq!(other.get("restart"), None);
    let answer = preview
        .exchange(&preview.alice, &second["marker"], results([4]))
        .await;
    assert_eq!(answer["restart"], "merge");
    assert_eq!(answer["entries"], results([1, 3]));

    let deleted = preview.delete_everything(&preview.alice).await;
    fs::write(&file, &copy).unwrap();
    let answer = preview
        .exchange(&preview.alice, &deleted, results([5]))
        .await;
    assert_eq!(answer["restart"], "merge");
    assert_eq!(answer["entries"], json!([]));
    let left = fs::read_to_string(&file).unwrap();
    assert!(!left.contains("result-"), "{left}");
    let answer = preview
        .exchange(&preview.alice, &second["marker"], json!([]))
        .await;
    assert_eq!(answer["restart"], "forget");

    // A device can delete everything before the server learns of the deletion after the copy.
    let sent = preview
        .exchange(&preview.alice, &answer["marker"], results([6]))
        .await;
    fs::write(&file, &copy).unwrap();
    preview.delete_everything(&preview.alice).await;
    let answer = preview
        .exchange(&preview.alice, &sent["marker"], json!([]))
        .await;
    assert_eq!(answer["restart"], "forget");

    // A copy from before the first result has no file.
    fs::remove_file(&file).unwrap();
    let answer = preview
        .exchange(&preview.alice, &second["marker"], json!([]))
        .await;
    assert_eq!(answer["restart"], "merge");
    let sent = preview
        .exchange(&preview.alice, &answer["marker"], results([1, 2]))
        .await;
    assert_eq!(sent.get("restart"), None);
}

#[tokio::test]
async fn the_marker_of_another_account_deletes_and_reveals_nothing() {
    let preview = Preview::new();
    let marker = preview.device(&preview.bob).await["marker"].clone();
    preview.exchange(&preview.bob, &marker, results([1])).await;
    let marker = preview.delete_everything(&preview.alice).await;
    let sent = preview
        .exchange(&preview.alice, &marker, results([2]))
        .await;
    for foreign in [&marker, &sent["marker"]] {
        let answer = preview.exchange(&preview.bob, foreign, results([3])).await;
        assert_eq!(answer["restart"], "merge");
        assert_eq!(answer["entries"], results([1]));
    }
}

#[tokio::test]
async fn a_deletion_stays_known_after_the_clock_was_set_back() {
    let preview = Preview::new();
    let file = preview.alice_training();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    let copy = fs::read(&file).unwrap();
    // Everything was deleted in the year 2100, as far as the server knew.
    fs::write(&file, "{\"round\":4102444800000,\"saving\":true }\n").unwrap();
    let deleted = preview.device(&preview.alice).await["marker"].clone();

    fs::write(&file, &copy).unwrap();
    let answer = preview.exchange(&preview.alice, &deleted, json!([])).await;
    assert_eq!(answer["restart"], "merge");
    assert_eq!(answer["entries"], json!([]));
    assert_eq!(answer["marker"], deleted);
    let answer = preview
        .exchange(&preview.alice, &marker, results([2]))
        .await;
    assert_eq!(answer["restart"], "forget");
}

#[tokio::test]
async fn a_long_list_comes_in_parts() {
    let preview = Preview::new();
    let mut marker = preview.device(&preview.alice).await["marker"].clone();
    // Eight entries of 262,144 bytes are exactly the 2 MB that one answer holds.
    for number in 1..=9 {
        let sent = json!([long_result(number, 262_144)]);
        marker = preview.exchange(&preview.alice, &marker, sent).await["marker"].clone();
    }
    let first = preview.device(&preview.alice).await;
    assert_eq!(first["entries"].as_array().unwrap().len(), 8);
    assert_eq!(first["more"], true);
    let second = preview
        .exchange(&preview.alice, &first["marker"], results([10]))
        .await;
    assert_eq!(second["entries"], json!([long_result(9, 262_144)]));
    assert_eq!(second["more"], false);
    let third = preview
        .exchange(&preview.alice, &second["marker"], json!([]))
        .await;
    assert_eq!(third["entries"], json!([]));
}

#[tokio::test]
async fn results_count_towards_the_storage_of_the_account() {
    let small = json!({"storage":{"totalBytes":16384,"accountBytes":8192}});
    let mut preview = Preview::administered(&small);
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let used = async |preview: &Preview| {
        preview.get("/api/me", &preview.alice, StatusCode::OK).await["usedBytes"].clone()
    };
    assert_eq!(used(&preview).await, 0);
    let entries = json!([long_result(1, 5000), long_result(2, 5000), result(3)]);
    let answer = preview.exchange(&preview.alice, &marker, entries).await;
    assert_eq!(
        answer["refused"],
        json!([{"id":"result-000000002","reason":"storageFull"}])
    );
    let all = preview.device(&preview.alice).await;
    assert_eq!(all["entries"], json!([long_result(1, 5000), result(3)]));
    assert_eq!(used(&preview).await, 8192);
    preview.configure(&json!({}));
    assert_eq!(used(&preview).await, 8192);

    // The player can still turn saving off and make room.
    preview.switch(&preview.alice, false).await;
    preview.delete_everything(&preview.alice).await;
    assert_eq!(used(&preview).await, 4096);
    preview.configure(&json!({}));
    assert_eq!(used(&preview).await, 4096);
}

#[tokio::test]
async fn a_full_account_can_still_turn_saving_off_and_delete() {
    let none = json!({"storage":{"totalBytes":0,"accountBytes":0}});
    let preview = Preview::administered(&none);
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let answer = preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    assert_eq!(answer["refused"][0]["reason"], "storageFull");
    assert!(!preview.alice_training().exists());
    assert_eq!(
        preview.switch(&preview.alice, false).await["training"]["saving"],
        false
    );
    preview.delete_everything(&preview.alice).await;
    let answer = preview.exchange(&preview.alice, &marker, json!([])).await;
    assert_eq!(answer["restart"], "forget");
}

#[tokio::test]
async fn all_results_of_an_account_stay_below_one_hundred_megabytes() {
    let preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    let file = preview.alice_training();
    let mut list = fs::read_to_string(&file).unwrap();
    let header = list.lines().next().unwrap().len() + 1;
    // Room for one entry of 1,000 bytes is left.
    let filler = 104_857_600 - (list.len() - header) - 1000;
    let mut long = long_result(2, filler);
    long["stamp"] = json!("00000000");
    list.push_str(&long.to_string());
    list.push('\n');
    fs::write(&file, list).unwrap();

    let marker = preview.exchange(&preview.alice, &marker, json!([])).await["marker"].clone();
    let entries = json!([long_result(3, 1001), long_result(4, 1000), result(5)]);
    let answer = preview.exchange(&preview.alice, &marker, entries).await;
    assert_eq!(
        answer["refused"],
        json!([
            {"id":"result-000000003","reason":"kindFull"},
            {"id":"result-000000005","reason":"kindFull"}
        ])
    );
    assert_eq!(
        preview.get(SYNC, &preview.alice, StatusCode::OK).await,
        json!({"training":{"saving":true,"bytes":104_857_600}})
    );
}

#[tokio::test]
async fn an_interrupted_write_leaves_the_results_before_it() {
    let mut preview = Preview::administered(&json!({}));
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let sent = preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    let file = preview.alice_training();
    let whole = fs::read_to_string(&file).unwrap();
    let rest = format!("{}{}", r#"{"id":"result-000000002","#, " ".repeat(5000));
    fs::write(&file, format!("{whole}{rest}")).unwrap();
    preview.configure(&json!({}));

    let answer = preview.exchange(&preview.alice, &marker, json!([])).await;
    assert_eq!(answer["entries"], results([1]));
    assert_eq!(answer["more"], false);
    let answer = preview
        .exchange(&preview.alice, &sent["marker"], results([2]))
        .await;
    assert_eq!(answer["refused"], json!([]));
    let all = preview.device(&preview.alice).await;
    assert_eq!(all["entries"], results([1, 2]));
    let alice = preview.get("/api/me", &preview.alice, StatusCode::OK).await;
    assert_eq!(alice["usedBytes"], 4096);
}

#[tokio::test]
async fn a_damaged_file_is_never_taken_for_an_empty_one() {
    let preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    preview
        .exchange(&preview.alice, &marker, results([1]))
        .await;
    let whole = fs::read_to_string(preview.alice_training()).unwrap();
    for damaged in [
        String::new(),
        whole.replace("round", "sound"),
        whole.replace("\"id\"", "id"),
    ] {
        fs::write(preview.alice_training(), &damaged).unwrap();
        for entries in [json!([]), results([2])] {
            let data = json!({"marker":marker,"entries":entries});
            assert_eq!(
                preview
                    .api(
                        request("POST", &preview.alice, &data),
                        StatusCode::INTERNAL_SERVER_ERROR
                    )
                    .await,
                json!({"error":"Cannot access the training results."})
            );
        }
        assert_eq!(
            fs::read_to_string(preview.alice_training()).unwrap(),
            damaged
        );
    }
}

#[tokio::test]
async fn invalid_requests_save_nothing() {
    let preview = Preview::new();
    let marker = preview.device(&preview.alice).await["marker"].clone();
    let entry = |id: &str, body: Value| json!({"marker":marker,"entries":[result(1), {"id":id,"body":body}]});
    let id = "result-000000002";
    let long = |bytes: usize| json!({"moves":"x".repeat(bytes - r#"{"moves":""}"#.len())});
    let many: Vec<_> = (0..9).map(|_| result(1)).collect();
    let mut much = json!({"marker":marker,"entries":many});
    for entry in much["entries"].as_array_mut().unwrap() {
        entry["body"] = long(250_000);
    }
    for (data, status) in [
        (entry("result-00000002", json!({})), StatusCode::BAD_REQUEST),
        (
            entry("result-0000000002", json!({})),
            StatusCode::BAD_REQUEST,
        ),
        (
            entry("result.000000002", json!({})),
            StatusCode::BAD_REQUEST,
        ),
        (entry("résult-00000002", json!({})), StatusCode::BAD_REQUEST),
        (entry(id, json!([])), StatusCode::BAD_REQUEST),
        (entry(id, json!("{}")), StatusCode::BAD_REQUEST),
        (entry(id, json!(null)), StatusCode::BAD_REQUEST),
        (entry(id, long(262_145)), StatusCode::PAYLOAD_TOO_LARGE),
        (much, StatusCode::PAYLOAD_TOO_LARGE),
        (json!({"marker":marker}), StatusCode::UNPROCESSABLE_ENTITY),
        (
            json!({"marker":1,"entries":[]}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            json!({"marker":marker,"entries":[{"id":id}]}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            json!({"marker":marker,"entries":[{"id":id,"body":{},"deleted":id}]}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
    ] {
        preview
            .api(request("POST", &preview.alice, &data), status)
            .await;
    }
    for change in [
        json!({}),
        json!({"saving":"no"}),
        json!({"saving":false,"x":1}),
    ] {
        preview
            .api(
                request("PUT", &preview.alice, &change),
                StatusCode::UNPROCESSABLE_ENTITY,
            )
            .await;
    }
    assert!(!preview.alice_training().exists());
    let answer = preview
        .exchange(
            &preview.alice,
            &marker,
            json!([{"id":id,"body":long(262_144)}]),
        )
        .await;
    assert_eq!(answer["refused"], json!([]));
}

#[tokio::test]
async fn only_an_active_account_can_use_its_results() {
    let preview = Preview::administered(&json!({}));
    let marker = preview.device(&preview.bob).await["marker"].clone();
    preview.exchange(&preview.bob, &marker, results([1])).await;
    let blocked = json!({"state":"blocked","storageBytes":8192});
    preview
        .api(
            Request::put("/api/admin/accounts/bob")
                .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(blocked.to_string()))
                .unwrap(),
            StatusCode::OK,
        )
        .await;
    let sync = json!({"marker":marker,"entries":[]});
    for (code, status) in [
        (preview.bob.as_str(), StatusCode::FORBIDDEN),
        ("unknown", StatusCode::UNAUTHORIZED),
    ] {
        preview.get(SYNC, code, status).await;
        for (method, data) in [
            ("POST", &sync),
            ("PUT", &json!({"saving":false})),
            ("DELETE", &Value::Null),
        ] {
            preview.api(request(method, code, data), status).await;
        }
    }
    // An app that knows more than the server has to be able to tell.
    for unknown in ["/api/sync/conversations", "/api/sync/training/"] {
        preview
            .get(unknown, &preview.alice, StatusCode::NOT_FOUND)
            .await;
    }
}
