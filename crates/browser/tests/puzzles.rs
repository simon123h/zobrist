//! Packages of ready-made puzzles in the browser.

use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use serde_json::{Value, json};
use zobrist_browser::{BrowserPuzzles, BrowserResults};

const NOON: u32 = 1_800_000_000;
const HOUR: u32 = 60 * 60;

/// White takes the back rank in two moves, after a move of Black.
fn puzzle(id: &str, rating: u16) -> String {
    format!(
        "[Event \"Lichess puzzle\"]\n[Site \"https://lichess.org/training/{id}\"]\n\
         [Result \"*\"]\n[SetUp \"1\"]\n[FEN \"6k1/3r1ppp/8/8/8/8/r4PPP/1R4K1 b - - 0 29\"]\n\
         [PuzzleRating \"{rating}\"]\n[PuzzleDeviation \"76\"]\n[PuzzleThemes \"backRankMate\"]\n\n\
         29... Raa7 30. Rb8+ Rd8 31. Rxd8# *\n\n"
    )
}

/// A package with one frame for each list of ratings. The puzzles are called `p1`, `p2` and so on.
fn package(frames: &[&[u16]]) -> Vec<u8> {
    let mut number = 0;
    let mut bytes = Vec::new();
    for ratings in frames {
        let mut text = String::new();
        for rating in *ratings {
            number += 1;
            text += &puzzle(&format!("p{number}"), *rating);
        }
        bytes.extend(compress_to_vec(text.as_bytes(), CompressionLevel::Fastest));
    }
    bytes
}

fn read(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_default()
}

fn move_to(from: &str, to: &str) -> Value {
    json!({"from":from,"to":to,"promotion":null})
}

fn question(number: u32, found: &[Value], played: &Value, missed: bool) -> String {
    json!({"id":"package","number":number,"found":found,"played":played,"missed":missed})
        .to_string()
}

/// The numbers of the listed puzzles with their last results, those that are known, when the first
/// comes back, and where the list goes on.
fn short(list: &str) -> Value {
    let list = read(list);
    let puzzles = list["puzzles"].as_array().into_iter().flatten();
    let puzzles: Value = puzzles
        .map(|puzzle| json!([puzzle["number"], puzzle["last"]]))
        .collect();
    json!([puzzles, list["known"], list["due"], list["next"]])
}

#[test]
fn a_puzzle_starts_after_the_move_of_the_opponent() {
    let mut puzzles = BrowserPuzzles::new(package(&[&[1866]])).unwrap();
    let list = puzzles.list(&BrowserResults::new(), 1, false, NOON);
    let mut list = read(&list.unwrap());
    let moves = list["puzzles"][0]["position"]["legalMoves"].take();
    assert_eq!(moves.as_array().unwrap().len(), 20);
    assert_eq!(
        list,
        json!({
            "puzzles":[{
                "number":1,"rating":1866,
                "position":{
                    "fen":"6k1/r2r1ppp/8/8/8/8/5PPP/1R4K1 w - - 1 30","turn":"white",
                    "inCheck":false,"legalMoves":null,"lastMove":{"from":"a2","to":"a7"}
                },
                "last":null
            }],
            "known":0,"due":null,"next":null
        })
    );
}

#[test]
fn the_player_can_start_at_round_ratings() {
    let puzzles = BrowserPuzzles::new(package(&[&[1403, 1449], &[1449, 1452, 1510]])).unwrap();
    assert_eq!(
        read(&puzzles.starts().unwrap()),
        json!([
            {"rating":1403,"number":1},{"rating":1450,"number":4},{"rating":1500,"number":5}
        ])
    );
}

#[test]
fn a_list_ends_with_its_frame_and_after_fifty_puzzles() {
    let mut puzzles = BrowserPuzzles::new(package(&[&[1400; 51], &[1401]])).unwrap();
    let results = BrowserResults::new();
    let mut next = |from| read(&puzzles.list(&results, from, false, NOON).unwrap())["next"].take();
    assert_eq!(
        [next(1), next(51), next(52)],
        [json!(51), json!(52), json!(null)]
    );
}

#[test]
fn no_puzzle_follows_the_last_one() {
    let mut puzzles = BrowserPuzzles::new(package(&[&[1400], &[1401]])).unwrap();
    let list = puzzles.list(&BrowserResults::new(), 3, false, NOON);
    assert_eq!(short(&list.unwrap()), json!([[], 0, null, null]));
}

#[test]
fn the_first_try_becomes_an_entry_for_the_account() {
    let mut puzzles = BrowserPuzzles::new(package(&[&[1866]])).unwrap();
    let check = move_to("b1", "b8");
    let right = puzzles
        .answer(&question(1, &[], &check, false), NOON)
        .unwrap();
    assert_eq!(read(&right.answer)["notation"], "30. Rb8+");
    assert_eq!(right.entry, None);

    let mate = move_to("b8", "d8");
    let solved = question(1, std::slice::from_ref(&check), &mate, false);
    let solved = puzzles.answer(&solved, NOON).unwrap();
    assert_eq!(read(&solved.answer)["solution"], "30. Rb8+ Rd8 31. Rxd8#");
    assert_eq!(
        read(&solved.entry.unwrap()),
        json!({
            "type":"puzzle","version":1,"position":"6k1/r2r1ppp/8/8/8/8/5PPP/1R4K1 w - -",
            "at":NOON,"solved":true,"lichess":{"id":"p1","rating":1866,"deviation":76}
        })
    );

    let given_up = puzzles.answer(&question(1, &[], &Value::Null, false), NOON);
    assert_eq!(read(&given_up.unwrap().entry.unwrap())["solved"], false);
    let wrong = move_to("g1", "f1");
    let wrong_again = puzzles.answer(&question(1, &[], &wrong, true), NOON);
    assert_eq!(wrong_again.unwrap().entry, None);
}

#[test]
fn a_solved_puzzle_stays_away_until_its_day() {
    let mut puzzles = BrowserPuzzles::new(package(&[&[1400, 1400]])).unwrap();
    let mut results = BrowserResults::new();
    let solved = question(2, &[move_to("b1", "b8")], &move_to("b8", "d8"), false);
    let entry = puzzles.answer(&solved, NOON).unwrap().entry.unwrap();
    results.add("a".into(), &entry);
    results.add("b".into(), r#"{"type":"opening","version":1}"#);
    let due = NOON + 20 * HOUR;
    let mut list = |all, now| short(&puzzles.list(&results, 1, all, now).unwrap());
    // Both puzzles have the same position, but only the second was solved.
    assert_eq!(list(false, due - 1), json!([[[1, null]], 1, due, null]));
    let all = json!([[[1, null], [2, "Solved"]], 0, null, null]);
    assert_eq!(list(false, due), all);
    assert_eq!(list(true, NOON), all);
}

#[test]
fn a_damaged_package_is_refused() {
    let damaged = Err("This package of puzzles is damaged.".to_owned());
    let whole = package(&[&[1400, 1400], &[1401]]);
    let refusal = |bytes: &[u8]| BrowserPuzzles::new(bytes.to_vec()).map(drop);
    assert_eq!(refusal(&whole[..whole.len() - 4]), damaged);
    assert_eq!(refusal(b"no package"), damaged);
    assert_eq!(refusal(b""), damaged);
}

#[test]
fn a_puzzle_opens_as_a_game() {
    let mut puzzles = BrowserPuzzles::new(package(&[&[1400], &[1401]])).unwrap();
    assert_eq!(puzzles.pgn(2).unwrap(), puzzle("p2", 1401));
}
