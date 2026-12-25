//! Opening a game of a PGN file and saving it back, as the view sends and receives it.

use std::path::{Path, PathBuf};
use std::{env, fs, io, process};

use serde_json::{Value, json};
use tauri::async_runtime::block_on;
use zobrist_app::ipc::{Request, SharedGames};

fn ask(games: &SharedGames, request: Value) -> io::Result<Value> {
    let request: Request = serde_json::from_value(request)?;
    let response = block_on(games.answer(request)).map_err(io::Error::other)?;
    Ok(serde_json::to_value(response)?)
}

/// A new folder with copies of the two fixtures. Its path has every symbolic link followed, as
/// the path in an answer has.
fn folder(test: &str) -> io::Result<PathBuf> {
    let folder = env::temp_dir().join(format!("zobrist-app-games-{test}-{}", process::id()));
    fs::create_dir(&folder)?;
    for name in ["clean.pgn", "damaged.pgn"] {
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../cli/tests/fixtures");
        fs::copy(fixture.join(name), folder.join(name))?;
    }
    folder.canonicalize()
}

fn open(games: &SharedGames, path: &Path, number: u64) -> io::Result<Value> {
    ask(
        games,
        json!({"type": "OpenGame", "path": path.to_string_lossy(), "number": number}),
    )
}

fn start_moves() -> Vec<Value> {
    "a2a3 a2a4 b1a3 b1c3 b2b3 b2b4 c2c3 c2c4 d2d3 d2d4 \
     e2e3 e2e4 f2f3 f2f4 g1f3 g1h3 g2g3 g2g4 h2h3 h2h4"
        .split_whitespace()
        .map(|entry| {
            let (from, to) = entry.split_at(2);
            json!({"from": from, "to": to, "promotion": false})
        })
        .collect()
}

#[test]
fn a_deleted_game_without_moves_can_still_be_saved_as_a_new_game() -> io::Result<()> {
    let directory = folder("delete-empty-game")?;
    let path = directory.join("only.pgn");
    fs::write(&path, b"*\n")?;
    let games = SharedGames::with_history(Ok(directory.join("data")));
    let listed = ask(&games, json!({"type":"OpenPgnFile", "path": path}))?;
    assert_eq!(open(&games, &path, 1)?["answer"]["game"], json!(1));
    let deleted = ask(
        &games,
        json!({
            "type":"DeletePgnGame", "path": path, "number": 1,
            "version": listed["answer"]["version"]
        }),
    )?;
    let tab = &deleted["answer"]["tabs"][0];
    assert_eq!(tab["previous"], json!({"path": path, "number": 1}));
    assert_eq!(tab["file"], json!(null));
    assert_eq!(tab["unsaved"], true);
    assert_eq!(fs::read(&path)?, b"");
    assert_eq!(save_as(&games, 1, &path)?["answer"]["type"], "Saved");
    assert_eq!(fs::read(path)?, b"*\n");
    fs::remove_dir_all(directory)
}

fn notation_move(ply: usize, text: &str, has_next_move: bool, comments_after: &[&str]) -> Value {
    let side = if ply.is_multiple_of(2) {
        "white"
    } else {
        "black"
    };
    json!({"place": vec![0; ply + 1], "number": ply / 2 + 1, "side": side, "text": text,
           "inVariation": false, "hasNextMove": has_next_move, "moveSymbol": null, "positionSymbol": null,
           "commentsBefore": [], "commentsAfter": comments_after, "symbols": [],
           "variations": []})
}

/// The picture of game 2 of `clean.pgn` at its start, as it comes from the file at `path`.
fn second_game_at_its_start(path: &Path, number: u64) -> Value {
    let mut legal_moves = start_moves();
    legal_moves.sort_by_key(Value::to_string);
    json!({
        "revision": 0, "editRevision": 0, "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (32 on the board).",
        "turn": "white", "inCheck": false,
        "legalMoves": legal_moves,
        "canUndo": false, "canRedo": false, "inVariation": false, "hasNextMove": true,
        "tags": [
            {"name": "Event", "value": "Example"}, {"name": "Site", "value": "?"},
            {"name": "Date", "value": "2024.01.01"}, {"name": "Round", "value": "2"},
            {"name": "White", "value": "Gamma"}, {"name": "Black", "value": "Delta"},
            {"name": "Result", "value": "0-1"},
        ],
        "result": "blackWin", "squares": [], "arrows": [],
        "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
        "lastMove": null, "place": [],
        "notation": [
            notation_move(0, "f3", true, &[]), notation_move(1, "e5", true, &[]),
            notation_move(2, "g4", true, &[]), notation_move(3, "Qh4#", false, &[]),
        ],
        "file": {"path": path.to_string_lossy(), "number": number},
        "unsaved": false,
    })
}

/// The board offers its moves as a set, so the order of the answer does not count.
fn with_sorted_moves(mut answer: Value) -> Value {
    for path in ["/picture/legalMoves", "/answer/picture/legalMoves"] {
        if let Some(moves) = answer.pointer_mut(path).and_then(Value::as_array_mut) {
            moves.sort_by_key(Value::to_string);
        }
    }
    answer
}

#[test]
fn opens_a_game_of_a_file_at_its_start_with_its_file_and_without_changes() -> io::Result<()> {
    let clean = folder("open")?.join("clean.pgn");
    let games = SharedGames::default();
    assert_eq!(
        with_sorted_moves(open(&games, &clean, 2)?),
        json!({"type": "OpenGame", "answer": {
            "type": "Game", "game": 1, "picture": second_game_at_its_start(&clean, 2),
        }})
    );
    Ok(())
}

#[test]
fn opening_a_game_again_answers_with_the_game_that_is_open() -> io::Result<()> {
    let folder = folder("open-again")?;
    let clean = folder.join("clean.pgn");
    let games = SharedGames::default();
    let first = open(&games, &clean, 2)?;
    assert_eq!(first["answer"]["game"], json!(1));

    assert_eq!(open(&games, &clean, 2)?, first);
    let other_spelling = folder.join(".").join("clean.pgn");
    assert_eq!(open(&games, &other_spelling, 2)?, first);

    assert_eq!(open(&games, &clean, 1)?["answer"]["game"], json!(2));
    assert_eq!(ask(&games, json!({"type": "NewGame"}))?["game"], json!(3));
    Ok(())
}

#[test]
fn repertoire_moves_include_variations_and_survive_a_missing_source() -> io::Result<()> {
    let directory = folder("repertoire")?;
    let source = directory.join("Lines.pgn");
    let first = directory.join("First.zobrist");
    let second = directory.join("Second.zobrist");
    fs::write(&source, "1. e4 e5 (1... c5 2. Nf3 (2. c3)) *\n")?;
    zobrist_store::import_pgn(&source, &first, |_| Ok(())).unwrap();
    fs::write(&source, "1. e4 c5 *\n\n1. d4 d5 *\n")?;
    zobrist_store::import_pgn(&source, &second, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    ask(&games, json!({"type":"NewGame"}))?;
    let lookup = |revision, paths: &[&Path]| {
        ask(
            &games,
            json!({"type":"RepertoireMoves","game":1,"revision":revision,"paths":paths}),
        )
    };
    assert_eq!(
        lookup(0, &[&first, &second])?,
        json!({"type":"RepertoireMoves","unavailable":false,
            "moves":[{"from":"e2","to":"e4"},{"from":"d2","to":"d4"}]})
    );
    ask(
        &games,
        json!({"type":"PlayMove","game":1,"from":"e2","to":"e4","promotion":null}),
    )?;
    assert_eq!(lookup(0, &[&first])?["moves"], json!([]));
    assert_eq!(
        lookup(1, &[&directory.join("missing.zobrist"), &first, &second])?,
        json!({"type":"RepertoireMoves","unavailable":true,
            "moves":[{"from":"e7","to":"e5"},{"from":"c7","to":"c5"}]})
    );
    ask(
        &games,
        json!({"type":"PlayMove","game":1,"from":"c7","to":"c5","promotion":null}),
    )?;
    assert_eq!(
        lookup(2, &[&first])?["moves"],
        json!([{"from":"g1","to":"f3"},{"from":"c2","to":"c3"}])
    );
    assert_eq!(lookup(2, &[&second])?["moves"], json!([]));
    fs::remove_dir_all(directory)
}

#[test]
fn searches_the_current_board_in_a_native_collection_and_opens_a_matching_game() -> io::Result<()> {
    let directory = folder("native-position")?;
    let source = directory.join("Examples.pgn");
    let path = directory.join("Examples.zobrist");
    fs::write(
        &source,
        concat!(
            "[White \"Alpha\"]\n\n1. e4 e5 1-0\n\n",
            "[White \"Beta\"]\n\n1. d4 d5 0-1\n\n",
            "[White \"Gamma\"]\n\n1. e4 e5 1/2-1/2\n\n",
            "[White \"Delta\"]\n\n1. c4 *\n\n",
            "[White \"Epsilon\"]\n\n1. Nf3 Nf6 2. Ng1 Ng8 3. e4 e5 *\n",
        ),
    )?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    let search = |revision, san: Option<&str>| {
        ask(
            &games,
            json!({
                "type": "SearchDatabasePosition", "path": path, "game": 1,
                "revision": revision, "san": san, "page": 1
            }),
        )
    };
    ask(&games, json!({"type": "NewGame"}))?;
    let selected = search(0, Some("e4"))?;
    assert_eq!(
        selected,
        json!({"type":"SearchDatabasePosition","answer":{
            "type":"Matches",
            "moves":[
                {"san":"e4","games":2,"whiteScore":"75%","draws":"50%",
                 "play":{"from":"e2","to":"e4","promotion":null}},
                {"san":"Nf3","games":1,"whiteScore":null,"draws":null,
                 "play":{"from":"g1","to":"f3","promotion":null}},
                {"san":"c4","games":1,"whiteScore":null,"draws":null,
                 "play":{"from":"c2","to":"c4","promotion":null}},
                {"san":"d4","games":1,"whiteScore":"0%","draws":"0%",
                 "play":{"from":"d2","to":"d4","promotion":null}}
            ],
            "total":2, "rows":[
                {"number":1,"white":"Alpha","black":"?","result":"1-0","date":"?","event":"?","ply":0},
                {"number":3,"white":"Gamma","black":"?","result":"1/2-1/2","date":"?","event":"?","ply":0}
            ]
        }})
    );
    let number = &selected["answer"]["rows"][1]["number"];
    let opened = ask(
        &games,
        json!({"type":"OpenDatabaseGame","path":path,"number":number}),
    )?;
    assert_eq!(opened["answer"]["picture"]["tags"][0]["value"], "Gamma");
    let board = ask(
        &games,
        json!({"type":"PlayMove","game":1,"from":"e2","to":"e4","promotion":null}),
    )?;
    assert_eq!(
        search(1, None)?["answer"]["moves"],
        json!([
            {"san":"e5","games":3,"whiteScore":"75%","draws":"50%",
             "play":{"from":"e7","to":"e5","promotion":null}}
        ])
    );
    let filtered = search(1, Some("e5"))?;
    let rows = &filtered["answer"]["rows"];
    assert_eq!(rows[0]["ply"], 1);
    assert_eq!(rows[2]["ply"], 5);
    let opened = ask(
        &games,
        json!({
            "type":"OpenDatabaseGame","path":path,"number":rows[2]["number"],
            "ply":rows[2]["ply"],"expectedFen":board["picture"]["fen"]
        }),
    )?;
    assert_eq!(opened["answer"]["picture"]["place"], json!([0, 0, 0, 0, 0]));
    let changed = json!({"type":"Refused","reason":"The board position has changed."});
    assert_eq!(search(0, None)?["answer"], changed);
    ask(&games, json!({"type":"GoTo","game":1,"place":[]}))?;
    assert_eq!(search(1, None)?["answer"], changed);
    assert_eq!(search(2, None)?["answer"]["total"], 5);
    fs::rename(&path, directory.join("Moved.zobrist"))?;
    assert_eq!(
        search(2, None)?["answer"],
        json!({"type":"Refused","reason":"File unavailable"})
    );
    ask(&games, json!({"type":"CloseGame","game":1}))?;
    assert_eq!(search(2, None)?["answer"], changed);
    fs::remove_dir_all(directory)
}

#[test]
fn frozen_position_pages_survive_moving_or_closing_the_board() -> io::Result<()> {
    let directory = folder("frozen-position")?;
    let source = directory.join("Examples.pgn");
    let path = directory.join("Examples.zobrist");
    let games_in_range = "[Date \"2020.??.??\"]\n\n1. e4 e5 *\n\n".repeat(101);
    fs::write(
        &source,
        format!("1. e4 e5 *\n\n[Date \"2020.??.??\"]\n\n1. e4 c5 *\n\n{games_in_range}"),
    )?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    ask(&games, json!({"type":"NewGame"}))?;
    let board = ask(
        &games,
        json!({"type":"PlayMove","game":1,"from":"e2","to":"e4","promotion":null}),
    )?;
    let single = json!({
        "type":"SearchDatabasePosition","path":path,"game":1,"revision":1,
        "since":2020,"san":"e5","page":1,
    });
    let comparison = json!({
        "type":"CompareDatabasePosition","paths":[path],"source":path,"game":1,
        "revision":1,"since":2020,"san":"e5","page":1,
    });
    for query in [&single, &comparison] {
        assert_eq!(ask(&games, query.clone())?["answer"]["total"], 101);
    }
    for action in [
        json!({"type":"GoTo","game":1,"place":[]}),
        json!({"type":"CloseGame","game":1}),
    ] {
        ask(&games, action)?;
        for mut query in [single.clone(), comparison.clone()] {
            query["page"] = json!(2);
            assert_eq!(
                ask(&games, query.clone())?["answer"],
                json!({"type":"Refused","reason":"The board position has changed."})
            );
            query["positionFen"] = board["picture"]["fen"].clone();
            let result = ask(&games, query.clone())?;
            let matches = &result["answer"];
            assert_eq!(matches["type"], "Matches");
            assert_eq!(matches["total"], 101);
            let row = &matches["rows"][0];
            assert_eq!(row["ply"], 1);
            if query["type"] == "SearchDatabasePosition" {
                assert_eq!(row["number"], 103);
            } else {
                assert_eq!(row["origins"], json!([{"path":path,"number":103}]));
            }
            query["positionFen"] = json!("invalid");
            assert_eq!(
                ask(&games, query)?["answer"],
                json!({"type":"Refused","reason":"Invalid search position."})
            );
        }
    }
    fs::remove_dir_all(directory)
}

#[test]
fn position_years_filter_games_and_continuations_before_counting_copies() -> io::Result<()> {
    let directory = folder("native-years")?;
    let source = directory.join("Examples.pgn");
    let first = directory.join("First.zobrist");
    let second = directory.join("Second.zobrist");
    let repeated = "[White \"Alpha\"]\n[Black \"Beta\"]\n[Date \"2020.??.??\"]\n\n1. e4 e5 1-0\n";
    fs::write(
        &source,
        format!(
            "{repeated}\n[Date \"2019.11.27\"]\n\n1. e4 e5 0-1\n\n\
             [Date \"2021.01.01\"]\n\n1. e4 c5 1/2-1/2\n\n1. e4 d5 *\n"
        ),
    )?;
    zobrist_store::import_pgn(&source, &first, |_| Ok(())).unwrap();
    fs::write(
        &source,
        format!(
            "{repeated}\n[Date \"2022.??.??\"]\n\n1. e4 c5 *\n\n[Date \"202?.??.??\"]\n\n1. e4 *\n"
        ),
    )?;
    zobrist_store::import_pgn(&source, &second, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    ask(&games, json!({"type":"NewGame"}))?;
    ask(
        &games,
        json!({"type":"PlayMove","game":1,"from":"e2","to":"e4","promotion":null}),
    )?;
    let single = json!({
        "type":"SearchDatabasePosition","path":first,"game":1,"revision":1,
        "since":2020,"until":2021,"san":"e5","page":1,
    });
    let mut comparison = json!({
        "type":"CompareDatabasePosition","paths":[first,second],"game":1,"revision":1,
        "since":2020,"until":2021,"source":null,"san":null,"page":1,
    });
    let result = ask(&games, single.clone())?;
    let matches = &result["answer"];
    assert_eq!(matches["total"], 1);
    assert_eq!(matches["rows"][0]["number"], 1);
    assert_eq!(matches["rows"][0]["ply"], 1);
    assert_eq!(
        matches["moves"],
        json!([
            {"san":"c5","games":1,"whiteScore":"50%","draws":"100%",
             "play":{"from":"c7","to":"c5","promotion":null}},
            {"san":"e5","games":1,"whiteScore":"100%","draws":"0%",
             "play":{"from":"e7","to":"e5","promotion":null}}
        ])
    );
    let compared = ask(&games, comparison.clone())?;
    let matches = &compared["answer"];
    assert_eq!(matches["total"], 2);
    assert_eq!(
        matches["rows"][0]["origins"],
        json!([{"path":first,"number":1},{"path":second,"number":1}])
    );
    assert_eq!(matches["rows"][1]["row"]["number"], 3);
    assert_eq!(
        matches["moves"][0]["cells"],
        json!([
            {"san":"e5","games":1,"whiteScore":"100%","draws":"0%"},
            {"san":"e5","games":1,"whiteScore":"100%","draws":"0%"}
        ])
    );
    assert_eq!(matches["moves"][1]["cells"][1], Value::Null);
    comparison["source"] = json!(second);
    comparison["until"] = Value::Null;
    assert_eq!(ask(&games, comparison.clone())?["answer"]["total"], 2);
    comparison["since"] = Value::Null;
    comparison["until"] = json!(2020);
    assert_eq!(ask(&games, comparison.clone())?["answer"]["total"], 1);
    for mut request in [single, comparison] {
        request["since"] = json!(2022);
        assert_eq!(
            ask(&games, request)?["answer"],
            json!({"type":"Refused","reason":"The first year must not be later than the last year."})
        );
    }
    fs::remove_dir_all(directory)
}

#[test]
fn comparison_filters_each_source_before_counting_grouping_and_paging() -> io::Result<()> {
    let directory = folder("comparison-years")?;
    let source = directory.join("Examples.pgn");
    let first = directory.join("Mega.zobrist");
    let second = directory.join("Corr.zobrist");
    let copies = concat!(
        "[White \"Ada\"]\n[Black \"Ben\"]\n[Date \"2020.??.??\"]\n\n1. e4 e5 1-0\n\n",
        "[White \"Cora\"]\n[Black \"Dan\"]\n[Date \"2021.01.01\"]\n\n1. e4 c5 0-1\n\n",
    );
    fs::write(&source, format!("{copies}1. e4 c5 1-0\n"))?;
    zobrist_store::import_pgn(&source, &first, |_| Ok(())).unwrap();
    let recent = "[Date \"2025.12.31\"]\n\n1. e4 d5 *\n\n".repeat(101);
    fs::write(
        &source,
        format!("{copies}1. e4 c5 *\n\n[Date \"2026.01.01\"]\n\n1. e4 c6 *\n\n{recent}"),
    )?;
    zobrist_store::import_pgn(&source, &second, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    ask(&games, json!({"type":"NewGame"}))?;
    ask(
        &games,
        json!({"type":"PlayMove","game":1,"from":"e2","to":"e4","promotion":null}),
    )?;
    let mut query = json!({
        "type":"CompareDatabasePosition","paths":[first,second],"game":1,"revision":1,"page":1,
        "sourceYears":{(second.to_string_lossy()):{"since":2021,"until":2025}},
    });
    let result = ask(&games, query.clone())?;
    let matches = &result["answer"];
    assert_eq!(matches["total"], 104);
    assert_eq!(
        matches["rows"][0]["origins"],
        json!([{"path":first,"number":1}])
    );
    assert_eq!(
        matches["rows"][1]["origins"],
        json!([{"path":first,"number":2},{"path":second,"number":2}])
    );
    assert_eq!(matches["moves"].as_array().unwrap().len(), 3);
    assert_eq!(matches["moves"][0]["cells"][1]["games"], 101);
    assert_eq!(
        matches["moves"][1]["cells"],
        json!([
            {"san":"c5","games":2,"whiteScore":"50%","draws":"0%"},
            {"san":"c5","games":1,"whiteScore":"0%","draws":"0%"}
        ])
    );
    assert_eq!(matches["moves"][2]["cells"][1], Value::Null);
    query["page"] = json!(2);
    let next = ask(&games, query.clone())?;
    assert_eq!(next["answer"]["total"], 104);
    assert_eq!(
        next["answer"]["rows"][3]["origins"],
        json!([{"path":second,"number":105}])
    );
    query["page"] = json!(1);
    query["source"] = json!(second);
    query["san"] = json!("c5");
    let detail = ask(&games, query.clone())?;
    assert_eq!(detail["answer"]["total"], 1);
    assert_eq!(detail["answer"]["moves"], matches["moves"]);
    assert_eq!(
        detail["answer"]["rows"][0]["origins"],
        json!([{"path":second,"number":2},{"path":first,"number":2}])
    );
    query["sourceYears"][first.to_string_lossy().as_ref()] = json!({"until":2020});
    let split = ask(&games, query.clone())?;
    assert_eq!(
        split["answer"]["rows"][0]["origins"],
        json!([{"path":second,"number":2}])
    );
    query["sourceYears"][second.to_string_lossy().as_ref()] = json!({"since":2025,"until":2021});
    assert_eq!(
        ask(&games, query)?["answer"],
        json!({"type":"Refused","reason":"The first year must not be later than the last year."})
    );
    fs::remove_dir_all(directory)
}

#[test]
fn pgn_and_position_rows_keep_openings_and_ratings_when_present() -> io::Result<()> {
    let directory = folder("native-tags")?;
    let source = directory.join("Examples.pgn");
    let path = directory.join("Examples.zobrist");
    fs::write(
        &source,
        "[ECO \"B20\"]\n[WhiteElo \"2431\"]\n[BlackElo \"2500\"]\n\n1. e4 c5 0-1\n",
    )?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    ask(&games, json!({"type":"NewGame"}))?;
    for query in [
        json!({"type":"OpenPgnFile","path":source}),
        json!({"type":"SearchDatabasePosition","game":1,"revision":0,"path":path,"page":1}),
    ] {
        let response = ask(&games, query)?;
        let row = &response["answer"]["rows"][0];
        assert_eq!(row["eco"], "B20");
        assert_eq!(row["whiteElo"], "2431");
        assert_eq!(row["blackElo"], "2500");
    }
    fs::remove_dir_all(directory)
}

#[test]
fn compares_native_collections_and_opens_the_selected_copy_at_its_match() -> io::Result<()> {
    let directory = folder("native-comparison")?;
    let source = directory.join("Examples.pgn");
    let first = directory.join("First.zobrist");
    let second = directory.join("Second.zobrist");
    let annotated = concat!(
        "[White \"Alpha\"]\n[Black \"Beta\"]\n\n",
        "1. e4 {Plan [%csl Rd4] [%cal Ge2e4]} 1... e5 (1... c5) 1-0\n",
    );
    fs::write(&source, format!("{annotated}\n1. e4 c5 0-1\n"))?;
    zobrist_store::import_pgn(&source, &first, |_| Ok(())).unwrap();
    fs::write(
        &source,
        concat!(
            "1. d4 d5 *\n\n",
            "[White \"Alpha\"]\n[Black \"Beta\"]\n\n1. e4 e5 1-0\n\n",
            "1. e4 1/2-1/2\n",
        ),
    )?;
    zobrist_store::import_pgn(&source, &second, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    ask(&games, json!({"type": "NewGame"}))?;
    let board = ask(
        &games,
        json!({"type":"PlayMove","game":1,"from":"e2","to":"e4","promotion":null}),
    )?;
    let query = json!({
        "type":"CompareDatabasePosition", "game":1, "revision":1,
        "paths":[first, second], "source":null, "san":null, "page":1,
    });
    let compared = ask(&games, query.clone())?;
    assert_eq!(compared["type"], "CompareDatabasePosition");
    let matches = &compared["answer"];
    assert_eq!(matches["type"], "Matches");
    assert_eq!(
        matches["moves"],
        json!([
            {"san":"e5", "play":{"from":"e7","to":"e5","promotion":null}, "cells":[
                {"san":"e5","games":1,"whiteScore":"100%","draws":"0%"},
                {"san":"e5","games":1,"whiteScore":"100%","draws":"0%"}
            ]},
            {"san":"c5", "play":{"from":"c7","to":"c5","promotion":null}, "cells":[
                {"san":"c5","games":1,"whiteScore":"0%","draws":"0%"},null
            ]}
        ])
    );
    assert_eq!(matches["total"], 3);
    let example = &matches["rows"][0];
    assert_eq!(
        example,
        &json!({
            "row":{"number":1,"white":"Alpha","black":"Beta","result":"1-0","date":"?","event":"?"},
            "san":"e5","ply":1,
            "origins":[{"path":first,"number":1},{"path":second,"number":2}],
        })
    );
    assert_eq!(matches["rows"][2]["san"], Value::Null);
    let mut scoped = query.clone();
    scoped["source"] = json!(second);
    scoped["san"] = json!("e5");
    let selected = ask(&games, scoped)?;
    assert_eq!(selected["answer"]["total"], 1);
    assert_eq!(selected["answer"]["moves"], matches["moves"]);
    assert_eq!(
        selected["answer"]["rows"][0]["origins"],
        json!([
            {"path":second,"number":2},{"path":first,"number":1}
        ])
    );
    let origin = &example["origins"][0];
    let opened = ask(
        &games,
        json!({
            "type":"OpenDatabaseGame", "path":origin["path"], "number":origin["number"], "ply":example["ply"]
        }),
    )?;
    let picture = &opened["answer"]["picture"];
    assert_eq!(picture["place"], json!([0]));
    assert_eq!(picture["fen"], board["picture"]["fen"]);
    assert_eq!(picture["file"], Value::Null);
    assert_eq!(picture["comment"], "Plan");
    assert_eq!(picture["squares"], json!([{"color":"red","square":"d4"}]));
    assert_eq!(
        picture["arrows"],
        json!([{"color":"green","from":"e2","to":"e4"}])
    );
    assert_eq!(picture["notation"][1]["variations"][0][0]["text"], "c5");
    assert_eq!(
        ask(&games, json!({"type":"GamePgn","game":2}))?["text"],
        annotated
    );
    ask(&games, json!({"type":"GoTo","game":1,"place":[]}))?;
    assert_eq!(
        ask(&games, query)?["answer"],
        json!({"type":"Refused","reason":"The board position has changed."})
    );
    fs::remove_dir_all(directory)
}

#[test]
fn comparison_continuations_use_editor_coordinates_and_leave_null_moves_unplayable()
-> io::Result<()> {
    let directory = folder("native-continuations")?;
    let source = directory.join("Examples.pgn");
    let path = directory.join("Examples.zobrist");
    let castles = "[FEN \"4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1\"]\n\n";
    let promotion = "[FEN \"7k/P7/8/8/8/8/8/7K w - - 0 1\"]\n\n";
    fs::write(
        &source,
        format!("{castles}1. O-O *\n\n{promotion}1. a8=N *\n\n1. -- *\n"),
    )?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    for (header, san, expected) in [
        (
            castles,
            "O-O",
            json!({"from":"e1","to":"g1","promotion":null}),
        ),
        (
            promotion,
            "a8=N",
            json!({"from":"a7","to":"a8","promotion":"knight"}),
        ),
        ("", "--", Value::Null),
    ] {
        let games = SharedGames::default();
        ask(
            &games,
            json!({"type":"OpenPgnText", "text":format!("{header}*")}),
        )?;
        let comparison = ask(
            &games,
            json!({
                "type":"CompareDatabasePosition", "game":1, "revision":0,
                "paths":[path], "source":null, "san":null, "page":1,
            }),
        )?;
        let continuation = &comparison["answer"]["moves"][0];
        assert_eq!(continuation["san"], san);
        assert_eq!(continuation["play"], expected);
        if !expected.is_null() {
            let mut request = continuation["play"].clone();
            request["type"] = json!("PlayMove");
            request["game"] = json!(1);
            assert_eq!(ask(&games, request)?["picture"]["notation"][0]["text"], san);
        }
    }
    fs::remove_dir_all(directory)
}

#[test]
fn a_replaced_collection_cannot_open_an_unrelated_position_or_create_a_board() -> io::Result<()> {
    let directory = folder("native-replaced")?;
    let source = directory.join("Examples.pgn");
    let path = directory.join("Examples.zobrist");
    fs::write(&source, "1. e4 e5 *\n\n1. c4 *\n")?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    let start = ask(&games, json!({"type":"NewGame"}))?;
    let after = ask(
        &games,
        json!({
            "type":"PlayMove", "game":1, "from":"e2", "to":"e4", "promotion":null
        }),
    )?;
    let matches = ask(
        &games,
        json!({
            "type":"CompareDatabasePosition", "game":1, "revision":1,
            "paths":[path], "source":null, "san":null, "page":1,
        }),
    )?;
    assert_eq!(matches["answer"]["rows"][0]["ply"], 1);
    let open = |number, ply, expected: &Value| {
        ask(
            &games,
            json!({
                "type":"OpenDatabaseGame", "path":path, "number":number, "ply":ply, "expectedFen":expected
            }),
        )
    };
    let different_clocks = json!("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 6 42");
    assert_eq!(open(1, 1, &different_clocks)?["answer"]["game"], 2);
    fs::rename(&path, directory.join("Previous.zobrist"))?;
    fs::write(
        &source,
        concat!(
            "1. d4 d5 *\n\n",
            "[FEN \"7k/P7/8/8/8/8/8/7K w - - 0 1\"]\n\n1. a8=N *\n"
        ),
    )?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let refused = json!({
        "type":"Refusal", "reason":"fileChanged", "system":"The game no longer reaches that position."
    });
    assert_eq!(open(1, 1, &after["picture"]["fen"])?["answer"], refused);
    assert_eq!(open(2, 0, &start["picture"]["fen"])?["answer"], refused);
    assert_eq!(ask(&games, json!({"type":"NewGame"}))?["game"], 3);
    fs::remove_dir_all(directory)
}

#[test]
fn a_filtered_game_must_still_play_the_move_at_the_first_match() -> io::Result<()> {
    let directory = folder("native-continuation")?;
    let source = directory.join("Examples.pgn");
    let path = directory.join("Examples.zobrist");
    fs::write(&source, "1. e4 *\n\n1. g3 Nf6 2. Nf3 g6 3. d4 *\n")?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    let start = ask(&games, json!({"type":"NewGame"}))?;
    let position = json!("rnbqkb1r/pppppp1p/5np1/8/8/5NP1/PPPPPP1P/RNBQKB1R w KQkq - 0 3");
    let matches = ask(
        &games,
        json!({
            "type":"SearchDatabasePosition", "game":1, "revision":0, "positionFen":position,
            "path":path, "page":1, "san":"d4"
        }),
    )?;
    assert_eq!(matches["answer"]["total"], 1);
    assert_eq!(matches["answer"]["rows"][0]["number"], 2);
    assert_eq!(matches["answer"]["rows"][0]["ply"], 4);
    let open = |number, fen: &Value| {
        ask(
            &games,
            json!({
                "type":"OpenDatabaseGame", "path":path, "number":number, "ply":4, "expectedFen":fen,
                "continuation":{"fen":fen, "ply":4, "san":"d4"}
            }),
        )
    };
    assert_eq!(open(2, &position)?["answer"]["game"], 2);
    let preview = ask(
        &games,
        json!({
            "type":"OpenDatabaseGame", "path":path, "number":2, "ply":5,
            "expectedFen":"rnbqkb1r/pppppp1p/5np1/8/3P4/5NP1/PPP1PP1P/RNBQKB1R b KQkq - 0 3",
            "continuation":{"fen":position, "ply":4, "san":"d4"}
        }),
    )?;
    assert_eq!(
        preview["answer"]["picture"]["place"],
        json!([0, 0, 0, 0, 0])
    );
    fs::rename(&path, directory.join("Previous.zobrist"))?;
    fs::write(
        &source,
        concat!(
            "1. g3 Nf6 2. Nf3 g6 *\n\n",
            "1. g3 Nf6 2. Nf3 g6 3. c4 *\n\n",
            "1. Nf3 Nf6 2. Ng1 Ng8 3. d4 *\n"
        ),
    )?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let refused = json!({
        "type":"Refusal", "reason":"fileChanged",
        "system":"The game no longer matches the selected continuation."
    });
    assert_eq!(open(2, &position)?["answer"], refused);
    assert_eq!(open(1, &position)?["answer"], refused);
    assert_eq!(open(3, &start["picture"]["fen"])?["answer"], refused);
    assert_eq!(ask(&games, json!({"type":"NewGame"}))?["game"], 4);
    fs::remove_dir_all(directory)
}

const AFTER_G6: &str = "rnbqkb1r/pppppp1p/5np1/8/8/5NP1/PPPPPP1P/RNBQKB1R w KQkq - 0 3";

/// Game 1 with 3. Bg2 in its notation and the board on 2... g6, at position revision 1.
fn board_after_g6(games: &SharedGames) -> io::Result<Value> {
    ask(
        games,
        json!({"type":"OpenPgnText","text":"1. Nf3 Nf6 2. g3 g6 3. Bg2 *"}),
    )?;
    ask(games, json!({"type":"GoTo","game":1,"place":[0, 0, 0, 0]}))
}

fn add_database_variation(
    games: &SharedGames,
    revision: usize,
    path: &Path,
    number: u64,
    moves: &[&str],
) -> io::Result<Value> {
    ask(
        games,
        json!({
            "type":"AddDatabaseVariation", "game":1, "revision":revision, "path":path,
            "number":number, "continuation":{"fen":AFTER_G6, "ply":4, "san":"d4"},
            "moves":moves
        }),
    )
}

#[test]
fn previewed_moves_of_a_transposed_game_become_one_undoable_variation() -> io::Result<()> {
    let directory = folder("native-variation")?;
    let source = directory.join("Examples.pgn");
    let path = directory.join("Examples.zobrist");
    fs::write(
        &source,
        "1. e4 *\n\n1. g3 Nf6 2. Nf3 g6 3. d4 d5 4. Bg2 Bg7 *\n",
    )?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let original = fs::read(&path)?;
    let games = SharedGames::default();
    let board = board_after_g6(&games)?;
    assert_eq!(board["picture"]["fen"], AFTER_G6);
    assert_eq!(board["picture"]["revision"], 1);
    assert_eq!(board["picture"]["canUndo"], false);
    let matches = ask(
        &games,
        json!({
            "type":"SearchDatabasePosition", "game":1, "revision":1, "path":path, "page":1,
            "san":"d4"
        }),
    )?;
    assert_eq!(matches["answer"]["rows"][0]["number"], 2);
    assert_eq!(matches["answer"]["rows"][0]["ply"], 4);
    let pgn =
        || Ok::<_, io::Error>(ask(&games, json!({"type":"GamePgn","game":1}))?["text"].take());
    let refused = json!({"type":"AddDatabaseVariation","answer":{"type":"Refused"}});
    // The preview has not passed the matching position, so there is no move to copy.
    assert_eq!(add_database_variation(&games, 1, &path, 2, &[])?, refused);
    assert_eq!(pgn()?, "1. Nf3 Nf6 2. g3 g6 3. Bg2 *\n");

    let line = ["d4", "d5", "Bg2"];
    let added = add_database_variation(&games, 1, &path, 2, &line)?;
    assert_eq!(added["type"], "AddDatabaseVariation");
    assert_eq!(added["answer"]["type"], "Added");
    let picture = &added["answer"]["picture"];
    assert_eq!(picture["fen"], AFTER_G6);
    assert_eq!(picture["place"], json!([0, 0, 0, 0]));
    assert_eq!(picture["revision"], 1);
    assert_eq!(picture["canUndo"], true);
    assert_eq!(picture["notation"][4]["text"], "Bg2");
    let alternatives = picture["notation"][4]["variations"].as_array().unwrap();
    assert_eq!(alternatives.len(), 1);
    let copied: Vec<_> = alternatives[0]
        .as_array()
        .unwrap()
        .iter()
        .map(|step| (&step["text"], &step["place"]))
        .collect();
    assert_eq!(
        copied,
        [
            (&json!("d4"), &json!([0, 0, 0, 0, 1])),
            (&json!("d5"), &json!([0, 0, 0, 0, 1, 0])),
            (&json!("Bg2"), &json!([0, 0, 0, 0, 1, 0, 0])),
        ]
    );
    let with_alternative = "1. Nf3 Nf6 2. g3 g6 3. Bg2 (3. d4 d5 4. Bg2) *\n";
    assert_eq!(pgn()?, with_alternative);

    let present = json!({"type":"AddDatabaseVariation","answer":{"type":"Present"}});
    for moves in [&line[..], &line[..1]] {
        assert_eq!(add_database_variation(&games, 1, &path, 2, moves)?, present);
    }
    assert_eq!(pgn()?, with_alternative);

    let study = directory.join("Study.pgn");
    assert_eq!(save_as(&games, 1, &study)?["answer"]["type"], "Saved");
    assert_eq!(fs::read_to_string(&study)?, with_alternative);
    let reopened = open(&SharedGames::default(), &study, 1)?;
    assert_eq!(
        reopened["answer"]["picture"]["notation"],
        picture["notation"]
    );

    let undone = ask(&games, json!({"type":"Undo","game":1}))?;
    assert_eq!(undone["picture"]["canUndo"], false);
    assert_eq!(undone["picture"]["place"], json!([0, 0, 0, 0]));
    assert_eq!(pgn()?, "1. Nf3 Nf6 2. g3 g6 3. Bg2 *\n");
    assert_eq!(fs::read(&path)?, original);
    fs::remove_dir_all(directory)
}

#[test]
fn outdated_previewed_moves_leave_the_open_game_as_it_was() -> io::Result<()> {
    let directory = folder("native-variation-outdated")?;
    let source = directory.join("Examples.pgn");
    let path = directory.join("Examples.zobrist");
    fs::write(&source, "1. g3 Nf6 2. Nf3 g6 3. d4 d5 4. Bg2 *\n")?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    let games = SharedGames::default();
    board_after_g6(&games)?;
    let refused = json!({"type":"AddDatabaseVariation","answer":{"type":"Refused"}});
    let line = ["d4", "d5", "Bg2"];
    // The board showed another revision, the collection has one game, and its line ends at 4. Bg2.
    for (revision, number, moves) in [
        (0, 1, &line[..]),
        (1, 2, &line[..]),
        (1, 1, &["d4", "d5", "Bg2", "Bg7"][..]),
    ] {
        assert_eq!(
            add_database_variation(&games, revision, &path, number, moves)?,
            refused
        );
    }
    let moved = ask(
        &games,
        json!({"type":"GoTo","game":1,"place":[0, 0, 0, 0, 0]}),
    )?;
    assert_eq!(moved["picture"]["revision"], 2);
    assert_eq!(add_database_variation(&games, 2, &path, 1, &line)?, refused);
    let back = ask(&games, json!({"type":"GoTo","game":1,"place":[0, 0, 0, 0]}))?;
    assert_eq!(back["picture"]["revision"], 3);

    fs::rename(&path, directory.join("Previous.zobrist"))?;
    assert_eq!(add_database_variation(&games, 3, &path, 1, &line)?, refused);
    fs::write(
        &source,
        concat!(
            "1. g3 Nf6 2. Nf3 g6 3. c4 d5 4. Bg2 *\n\n",
            "1. Nf3 Nf6 2. Ng1 Ng8 3. g3 Nf6 4. Nf3 g6 5. d4 d5 6. Bg2 *\n"
        ),
    )?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    // The first game no longer plays 3. d4, and the second first reaches the position later.
    for number in [1, 2] {
        assert_eq!(
            add_database_variation(&games, 3, &path, number, &line)?,
            refused
        );
    }

    fs::rename(&path, directory.join("Changed.zobrist"))?;
    fs::write(&source, "1. g3 Nf6 2. Nf3 g6 3. d4 d6 4. Bg2 *\n")?;
    zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
    // The game still plays 3. d4 at the same ply, but the preview showed 3... d5 as the reply.
    assert_eq!(add_database_variation(&games, 3, &path, 1, &line)?, refused);
    let unchanged = ask(&games, json!({"type":"GoTo","game":1,"place":[0, 0, 0, 0]}))?;
    assert_eq!(unchanged["picture"]["editRevision"], 0);
    assert_eq!(unchanged["picture"]["canUndo"], false);
    assert_eq!(
        ask(&games, json!({"type":"GamePgn","game":1}))?["text"],
        "1. Nf3 Nf6 2. g3 g6 3. Bg2 *\n"
    );
    fs::remove_dir_all(directory)
}

#[test]
fn refuses_invalid_comparison_sources_and_out_of_range_opening_plies() -> io::Result<()> {
    let directory = folder("native-comparison-invalid")?;
    let path = directory.join("Study.zobrist");
    fs::write(
        &path,
        include_bytes!("../../store/tests/fixtures/clean.zobrist"),
    )?;
    let games = SharedGames::default();
    ask(&games, json!({"type":"NewGame"}))?;
    for (paths, source) in [
        (json!([]), Value::Null),
        (json!([path, path]), Value::Null),
        (json!([path]), json!(directory.join("Other.zobrist"))),
    ] {
        let refusal = ask(
            &games,
            json!({
                "type":"CompareDatabasePosition", "game":1, "revision":0,
                "paths":paths, "source":source, "san":null, "page":1
            }),
        )?;
        assert_eq!(
            refusal["answer"],
            json!({"type":"Refused","reason":"Choose distinct databases to compare."})
        );
    }
    let open = ask(
        &games,
        json!({"type":"OpenDatabaseGame", "path":path, "number":1, "ply":usize::MAX}),
    )?;
    assert_eq!(
        open["answer"],
        json!({
            "type":"Refusal", "reason":"cannotRead", "system":"The game no longer reaches that position."
        })
    );
    assert_eq!(ask(&games, json!({"type":"NewGame"}))?["game"], 2);
    fs::remove_dir_all(directory)
}

#[test]
fn a_native_copy_tracks_edits_against_the_game_opened_then_the_game_saved() -> io::Result<()> {
    let directory = folder("native-copy-edits")?;
    let path = directory.join("Study.zobrist");
    fs::write(
        &path,
        include_bytes!("../../store/tests/fixtures/clean.zobrist"),
    )?;
    let games = SharedGames::default();
    let send = |request| ask(&games, request);
    let opened = send(json!({"type":"OpenDatabaseGame","path":path,"number":2,"ply":2}))?;
    assert_eq!(opened["answer"]["picture"]["place"], json!([0, 0]));
    assert_eq!(opened["answer"]["picture"]["unsaved"], false);
    assert_eq!(opened["answer"]["picture"]["canSaveCopy"], true);
    let walk = send(json!({"type":"GoTo","game":1,"place":[0]}))?;
    assert_eq!(walk["picture"]["unsaved"], false);
    let edit = send(json!({"type":"SetComment","game":1,"text":"My note"}))?;
    assert_eq!(edit["picture"]["unsaved"], true);
    let undo = json!({"type":"Undo","game":1});
    let redo = json!({"type":"Redo","game":1});
    assert_eq!(send(undo.clone())?["picture"]["unsaved"], false);
    assert_eq!(send(redo.clone())?["picture"]["unsaved"], true);
    let saved = save_as(&games, 1, &directory.join("copy.pgn"))?;
    assert_eq!(saved["answer"]["picture"]["unsaved"], false);
    assert_eq!(saved["answer"]["picture"]["file"]["number"], 1);
    assert_eq!(send(undo)?["picture"]["unsaved"], true);
    assert_eq!(send(redo)?["picture"]["unsaved"], false);
    fs::remove_dir_all(directory)
}

#[test]
fn append_database_game_preserves_the_reference_and_tracks_the_saved_copy() -> io::Result<()> {
    let directory = folder("append-study")?;
    let reference = directory.join("Reference.zobrist");
    let personal = directory.join("My games.zobrist");
    let alias = directory.join("Alias.zobrist");
    let original = include_bytes!("../../store/tests/fixtures/clean.zobrist");
    fs::write(&reference, original)?;
    fs::hard_link(&reference, &alias)?;
    fs::write(&personal, original)?;
    let catalog = directory.join("databases.json");
    fs::write(&catalog, serde_json::to_vec(&json!([reference, alias]))?)?;
    let games = SharedGames::with_history(Ok(directory.clone()));
    let send = |value| ask(&games, value);
    let opened = send(json!({"type":"OpenDatabaseGame","path":reference,"number":2}))?;
    assert_eq!(opened["answer"]["game"], 1);
    let edited = send(json!({"type":"SetTag","game":1,"tag":"Event","text":"My analysis"}))?;
    let revision = &edited["picture"]["editRevision"];
    let append = |path: &Path| {
        send(json!({"type":"AppendDatabaseGame","game":1,"path":path,"editRevision":revision}))
    };
    for path in [&reference, &alias, &personal] {
        assert_eq!(append(path)?["answer"]["type"], "Refusal");
        assert_eq!(fs::read(path)?, original);
    }
    // The second name still points to the original after the first name disappears.
    fs::remove_file(&reference)?;
    assert_eq!(append(&alias)?["answer"]["type"], "Refusal");
    assert_eq!(fs::read(&alias)?, original);
    // Reusing the old name for a different file must not make the original a destination.
    fs::write(&reference, original)?;
    assert_eq!(append(&alias)?["answer"]["type"], "Refusal");
    assert_eq!(fs::read(&alias)?, original);
    fs::remove_file(&reference)?;
    fs::hard_link(&alias, &reference)?;
    fs::write(
        &catalog,
        serde_json::to_vec(&json!([reference, alias, personal]))?,
    )?;
    let stale =
        send(json!({"type":"AppendDatabaseGame","game":1,"path":personal,"editRevision":0}))?;
    assert_eq!(stale["answer"]["type"], "Refusal");
    assert_eq!(fs::read(&personal)?, original);
    let saved = append(&personal)?;
    assert_eq!(saved["answer"]["type"], "Saved");
    assert_eq!(saved["answer"]["picture"]["unsaved"], false);
    assert_eq!(saved["answer"]["picture"]["database"], json!(personal));
    assert_eq!(saved["answer"]["picture"]["file"], Value::Null);
    assert_eq!(append(&personal)?["answer"]["type"], "Refusal");
    assert_eq!(
        send(json!({"type":"Undo","game":1}))?["picture"]["unsaved"],
        true
    );
    assert_eq!(
        send(json!({"type":"Redo","game":1}))?["picture"]["unsaved"],
        false
    );
    let read = send(json!({"type":"OpenDatabaseGame","path":personal,"number":3}))?;
    assert!(
        read["answer"]["picture"]["tags"]
            .as_array()
            .unwrap()
            .contains(&json!({"name":"Event","value":"My analysis"}))
    );
    assert_eq!(
        send(json!({"type":"OpenDatabaseGame","path":personal,"number":4}))?["answer"]["reason"],
        "noSuchGame"
    );
    assert_eq!(fs::read(reference)?, original);
    fs::remove_dir_all(directory)
}

#[test]
fn opens_a_native_game_with_its_place_in_the_database() -> io::Result<()> {
    let path = folder("native-copy")?.join("Study.zobrist");
    let original = include_bytes!("../../store/tests/fixtures/clean.zobrist");
    fs::write(&path, original)?;
    let games = SharedGames::default();
    let open = |number| {
        ask(
            &games,
            json!({"type": "OpenDatabaseGame", "path": path, "number": number}),
        )
    };
    let mut picture = second_game_at_its_start(&path, 2);
    picture["file"] = Value::Null;
    picture["canSaveCopy"] = json!(true);
    picture["database"] = json!(path);
    picture["databaseNumber"] = json!(2);
    assert_eq!(
        with_sorted_moves(open(2)?),
        json!({"type": "OpenDatabaseGame", "answer": {
            "type": "Game", "game": 1, "picture": picture
        }})
    );
    assert_eq!(open(3)?, refusal("OpenDatabaseGame", "noSuchGame", None));
    assert_eq!(fs::read(path)?, original);
    Ok(())
}

/// A folder with a registered database of two games, and the app that has opened the second one.
fn opened_database_game(name: &str) -> io::Result<(PathBuf, PathBuf, SharedGames)> {
    let directory = folder(name)?;
    let path = directory.join("Study.zobrist");
    fs::write(
        &path,
        include_bytes!("../../store/tests/fixtures/clean.zobrist"),
    )?;
    fs::write(
        directory.join("databases.json"),
        serde_json::to_vec(&json!([path]))?,
    )?;
    let games = SharedGames::with_history(Ok(directory.clone()));
    let opened = open_database_game(&games, &path, 2)?;
    assert_eq!(opened["answer"]["game"], 1);
    Ok((directory, path, games))
}

fn open_database_game(games: &SharedGames, path: &Path, number: u64) -> io::Result<Value> {
    ask(
        games,
        json!({"type":"OpenDatabaseGame","path":path,"number":number}),
    )
}

fn comment(games: &SharedGames, game: usize, text: &str) -> io::Result<Value> {
    ask(games, json!({"type":"SetComment","game":game,"text":text}))
}

fn save(games: &SharedGames, game: usize) -> io::Result<Value> {
    ask(games, json!({"type":"SaveGame","game":game}))
}

#[test]
fn a_save_writes_a_native_game_back_into_its_place() -> io::Result<()> {
    let (directory, path, games) = opened_database_game("native-save")?;
    let first = open_database_game(&games, &path, 1)?;
    comment(&games, 1, "My note")?;
    ask(
        &games,
        json!({"type":"SetTag","game":1,"tag":"White","text":"New name"}),
    )?;
    let saved = save(&games, 1)?;
    assert_eq!(saved["answer"]["type"], "Saved");
    let picture = &saved["answer"]["picture"];
    assert_eq!(picture["unsaved"], false);
    assert_eq!(picture["file"], Value::Null);
    assert_eq!(picture["database"], json!(path));
    assert_eq!(picture["databaseNumber"], 2);
    // A second change goes into the same place.
    comment(&games, 1, "My second note")?;
    assert_eq!(save(&games, 1)?["answer"]["type"], "Saved");

    let read = open_database_game(&games, &path, 2)?;
    let picture = &read["answer"]["picture"];
    assert_eq!(picture["comment"], "My second note");
    assert!(
        picture["tags"]
            .as_array()
            .unwrap()
            .contains(&json!({"name":"White","value":"New name"}))
    );
    let mut again = open_database_game(&games, &path, 1)?;
    again["answer"]["game"] = first["answer"]["game"].clone();
    assert_eq!(with_sorted_moves(again), with_sorted_moves(first));
    assert_eq!(
        open_database_game(&games, &path, 3)?["answer"]["reason"],
        "noSuchGame"
    );
    fs::remove_dir_all(directory)
}

#[test]
fn a_native_game_that_changed_meanwhile_is_not_overwritten() -> io::Result<()> {
    let (directory, path, games) = opened_database_game("native-conflict")?;
    let second = open_database_game(&games, &path, 2)?;
    assert_eq!(second["answer"]["game"], 2);
    comment(&games, 1, "From the first board")?;
    comment(&games, 2, "From the second board")?;
    assert_eq!(save(&games, 1)?["answer"]["type"], "Saved");
    let before = fs::read(&path)?;
    assert_eq!(save(&games, 2)?, refusal("SaveGame", "fileChanged", None));
    assert!(fs::read(&path)? == before);
    let kept = comment(&games, 2, "Still here")?;
    assert_eq!(kept["picture"]["unsaved"], true);

    // Another database under the same name, whose game 2 is a different one or missing.
    let other = directory.join("Other.zobrist");
    zobrist_store::DatabaseWriter::create(&other)?.finish()?;
    fs::rename(&other, &path)?;
    let before = fs::read(&path)?;
    comment(&games, 1, "Another change")?;
    assert_eq!(save(&games, 1)?, refusal("SaveGame", "fileChanged", None));
    assert!(fs::read(&path)? == before);
    fs::remove_file(&path)?;
    let missing = save(&games, 1)?;
    assert_eq!(missing["answer"]["type"], "Refusal");
    assert!(!path.exists());
    fs::remove_dir_all(directory)
}

#[test]
fn a_native_game_that_cannot_be_written_keeps_its_changes() -> io::Result<()> {
    let (directory, path, games) = opened_database_game("native-refused")?;
    comment(&games, 1, "My note")?;
    let before = fs::read(&path)?;
    let lock = fs::File::open(&path)?;
    lock.try_lock()?;
    let refused = save(&games, 1)?;
    #[cfg(unix)]
    assert_eq!(refused, refusal("SaveGame", "changeInProgress", None));
    assert_eq!(refused["answer"]["type"], "Refusal");
    drop(lock);

    let writable = fs::metadata(&path)?.permissions();
    let mut read_only = writable.clone();
    read_only.set_readonly(true);
    fs::set_permissions(&path, read_only)?;
    let refused = save(&games, 1);
    fs::set_permissions(&path, writable)?;
    assert_eq!(refused?["answer"]["reason"], "cannotWrite");
    assert!(fs::read(&path)? == before);

    assert_eq!(comment(&games, 1, "My notes")?["picture"]["unsaved"], true);
    assert_eq!(save(&games, 1)?["answer"]["type"], "Saved");
    fs::remove_dir_all(directory)
}

#[test]
fn a_native_game_saved_elsewhere_belongs_there_from_then_on() -> io::Result<()> {
    let (directory, path, games) = opened_database_game("native-elsewhere")?;
    let original = fs::read(&path)?;
    let personal = directory.join("My games.zobrist");
    fs::write(&personal, &original)?;
    fs::write(
        directory.join("databases.json"),
        serde_json::to_vec(&json!([path, personal]))?,
    )?;
    let edited = comment(&games, 1, "My note")?;
    let added = ask(
        &games,
        json!({
            "type":"AppendDatabaseGame",
            "game":1,
            "path":personal,
            "editRevision":edited["picture"]["editRevision"],
        }),
    )?;
    assert_eq!(added["answer"]["picture"]["databaseNumber"], 3);
    comment(&games, 1, "Another note")?;
    let saved = save(&games, 1)?;
    assert_eq!(saved["answer"]["picture"]["database"], json!(personal));
    assert_eq!(saved["answer"]["picture"]["databaseNumber"], 3);
    assert_eq!(
        open_database_game(&games, &personal, 3)?["answer"]["picture"]["comment"],
        "Another note"
    );
    assert!(fs::read(&path)? == original);

    let copy = directory.join("copy.pgn");
    let saved = save_as(&games, 1, &copy)?;
    assert_eq!(saved["answer"]["picture"].get("databaseNumber"), None);
    let database = fs::read(&personal)?;
    comment(&games, 1, "Only in the PGN file")?;
    assert_eq!(save(&games, 1)?["answer"]["type"], "Saved");
    assert!(fs::read_to_string(&copy)?.contains("Only in the PGN file"));
    assert!(fs::read(&personal)? == database);
    fs::remove_dir_all(directory)
}

#[cfg(target_os = "linux")]
#[test]
fn refuses_a_number_that_the_file_does_not_have_and_a_file_that_cannot_be_read() -> io::Result<()> {
    let folder = folder("open-refused")?;
    let games = SharedGames::default();
    for number in [0, 3] {
        assert_eq!(
            open(&games, &folder.join("clean.pgn"), number)?,
            json!({"type": "OpenGame", "answer": {
                "type": "Refusal", "reason": "noSuchGame", "system": null,
            }})
        );
    }
    assert_eq!(
        open(&games, &folder.join("missing.pgn"), 1)?,
        json!({"type": "OpenGame", "answer": {
            "type": "Refusal", "reason": "cannotRead",
            "system": "No such file or directory (os error 2)",
        }})
    );
    assert_eq!(ask(&games, json!({"type": "NewGame"}))?["game"], json!(1));
    Ok(())
}

#[test]
fn a_new_game_has_changes_only_while_it_has_a_move() -> io::Result<()> {
    let games = SharedGames::default();
    let new_game = ask(&games, json!({"type": "NewGame"}))?;
    assert_eq!(new_game["picture"]["file"], json!(null));
    assert_eq!(new_game["picture"]["unsaved"], json!(false));

    let played = ask(
        &games,
        json!({"type": "PlayMove", "game": 1, "from": "e2", "to": "e4", "promotion": null}),
    )?;
    assert_eq!(played["picture"]["unsaved"], json!(true));

    let undone = ask(&games, json!({"type": "Undo", "game": 1}))?;
    assert_eq!(undone["picture"]["unsaved"], json!(false));
    Ok(())
}

const SECOND_GAME_WITH_COMMENT: &[u8] = b"[Event \"Example\"]\n[Site \"?\"]\n\
    [Date \"2024.01.01\"]\n[Round \"2\"]\n[White \"Gamma\"]\n[Black \"Delta\"]\n\
    [Result \"0-1\"]\n\n1. f3 e5 2. g4 Qh4# {Fool's mate} 0-1\n";

/// The bytes of `clean.pgn` as the repository holds them. Its second game starts at byte 194.
fn clean_fixture() -> io::Result<Vec<u8>> {
    fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../cli/tests/fixtures/clean.pgn"))
}

fn refusal(kind: &str, reason: &str, system: Option<&str>) -> Value {
    json!({"type": kind, "answer": {"type": "Refusal", "reason": reason, "system": system}})
}

/// Opens game 2 of `clean.pgn` and writes the comment `Fool's mate` at its last move.
fn open_and_comment(games: &SharedGames, clean: &Path) -> io::Result<Value> {
    open(games, clean, 2)?;
    ask(
        games,
        json!({"type": "GoTo", "game": 1, "place": [0, 0, 0, 0]}),
    )?;
    ask(
        games,
        json!({"type": "SetComment", "game": 1, "text": "Fool's mate"}),
    )
}

/// The picture of game 2 of `clean.pgn` at its last move, with the comment.
fn second_game_with_comment(path: &Path, unsaved: bool) -> Value {
    let mut picture = second_game_at_its_start(path, 2);
    picture["revision"] = json!(1);
    picture["editRevision"] = json!(1);
    picture["fen"] = json!("rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3");
    picture["inCheck"] = json!(true);
    picture["legalMoves"] = json!([]);
    picture["opening"] = json!({"code": "A00", "name": "Barnes Opening: Fool's Mate"});
    picture["canUndo"] = json!(true);
    picture["hasNextMove"] = json!(false);
    picture["lastMove"] = json!({"from": "d8", "to": "h4"});
    picture["place"] = json!([0, 0, 0, 0]);
    picture["comment"] = json!("Fool's mate");
    picture["notation"][3] = notation_move(3, "Qh4#", false, &["Fool's mate"]);
    picture["unsaved"] = json!(unsaved);
    picture
}

#[test]
fn saves_a_changed_game_into_its_place_and_leaves_the_other_game_alone() -> io::Result<()> {
    let clean = folder("save")?.join("clean.pgn");
    let games = SharedGames::default();
    assert_eq!(
        open_and_comment(&games, &clean)?,
        json!({"type": "SetComment", "picture": second_game_with_comment(&clean, true)})
    );

    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        json!({"type": "SaveGame", "answer": {
            "type": "Saved", "picture": second_game_with_comment(&clean, false),
        }})
    );
    assert_eq!(
        fs::read(&clean)?,
        [&clean_fixture()?[..194], SECOND_GAME_WITH_COMMENT].concat()
    );
    Ok(())
}

#[test]
fn a_game_with_a_problem_opens_with_its_kept_moves_and_a_save_keeps_the_rest_in_the_file()
-> io::Result<()> {
    let damaged = folder("save-damaged")?.join("damaged.pgn");
    let fixture = fs::read(&damaged)?;
    let games = SharedGames::default();
    let opened = open(&games, &damaged, 2)?;
    assert_eq!(
        opened["answer"]["picture"]["notation"],
        json!([
            notation_move(0, "e4", true, &[]),
            notation_move(1, "e5", false, &[])
        ])
    );
    assert_eq!(opened["answer"]["picture"]["unsaved"], json!(false));

    ask(
        &games,
        json!({"type": "SetComment", "game": 1, "text": "Quiet but good"}),
    )?;
    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        refusal(
            "SaveGame",
            "partlyRead",
            Some("Problem: illegal move \"Ke3\" at White's move 2.")
        )
    );
    assert_eq!(fs::read(&damaged)?, fixture);

    let path = damaged.to_string_lossy();
    let saved = ask(
        &games,
        json!({"type": "SaveGameAs", "game": 1, "path": path}),
    )?;
    assert_eq!(saved["answer"]["type"], json!("Saved"));
    assert!(fs::read(&damaged)?.starts_with(&fixture));
    let saved = ask(&games, json!({"type": "SaveGame", "game": 1}))?;
    assert_eq!(saved["answer"]["type"], json!("Saved"));
    Ok(())
}

#[test]
fn a_save_keeps_text_that_the_reader_passed_over() -> io::Result<()> {
    let file = folder("save-passed-over")?.join("notes.pgn");
    let text = b"[White \"A\"]\n\n1. e4 ; the best move\ne5 *\n\n[White \"B\"]\n\n1. d4 *\n";
    fs::write(&file, text)?;
    let games = SharedGames::default();
    for (game, number) in [(1, 1), (2, 2)] {
        open(&games, &file, number)?;
        ask(
            &games,
            json!({"type": "SetTag", "game": game, "tag": "Black", "text": "C"}),
        )?;
    }
    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        refusal(
            "SaveGame",
            "partlyRead",
            Some("Not read: text such as a comment behind \";\" or a word that is not a move.")
        )
    );
    assert_eq!(fs::read(&file)?, text);

    let saved = ask(&games, json!({"type": "SaveGame", "game": 2}))?;
    assert_eq!(saved["answer"]["type"], json!("Saved"));
    Ok(())
}

#[test]
fn an_undo_behind_a_save_has_changes_and_the_redo_has_none() -> io::Result<()> {
    let clean = folder("save-undo")?.join("clean.pgn");
    let games = SharedGames::default();
    open_and_comment(&games, &clean)?;
    ask(&games, json!({"type": "SaveGame", "game": 1}))?;

    let undone = ask(&games, json!({"type": "Undo", "game": 1}))?;
    assert_eq!(undone["picture"]["notation"][3]["commentsAfter"], json!([]));
    assert_eq!(undone["picture"]["unsaved"], json!(true));
    let redone = ask(&games, json!({"type": "Redo", "game": 1}))?;
    assert_eq!(redone["picture"]["unsaved"], json!(false));
    Ok(())
}

#[test]
fn refuses_to_save_into_a_file_that_changed_and_keeps_every_byte_of_it() -> io::Result<()> {
    let clean = folder("save-changed")?.join("clean.pgn");
    let games = SharedGames::default();
    open_and_comment(&games, &clean)?;

    let in_front = [b"[White \"Front\"]\n\n1. c4 *\n\n", &clean_fixture()?[..]].concat();
    fs::write(&clean, &in_front)?;
    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        refusal("SaveGame", "fileChanged", None)
    );
    assert_eq!(fs::read(&clean)?, in_front);

    let one_game = &clean_fixture()?[..194];
    fs::write(&clean, one_game)?;
    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        refusal("SaveGame", "fileChanged", None)
    );
    assert_eq!(fs::read(&clean)?, one_game);
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn says_why_a_game_cannot_be_saved_into_its_place() -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;

    let folder = folder("save-refused")?;
    let clean = folder.join("clean.pgn");
    let games = SharedGames::default();
    open_and_comment(&games, &clean)?;

    fs::set_permissions(&clean, fs::Permissions::from_mode(0o444))?;
    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        refusal(
            "SaveGame",
            "cannotWrite",
            Some("Permission denied (os error 13)")
        )
    );
    assert_eq!(fs::read(&clean)?, clean_fixture()?);

    fs::remove_file(&clean)?;
    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        refusal(
            "SaveGame",
            "cannotRead",
            Some("No such file or directory (os error 2)")
        )
    );

    let only_tags = folder.join("only-tags.pgn");
    let two_games: &[u8] = b"[White \"A\"]\n\n[White \"B\"]\n\n1. e4 *\n";
    fs::write(&only_tags, two_games)?;
    assert_eq!(open(&games, &only_tags, 2)?["answer"]["game"], json!(2));
    ask(
        &games,
        json!({"type": "SetTag", "game": 2, "tag": "Black", "text": "Beta"}),
    )?;
    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 2}))?,
        refusal(
            "SaveGame",
            "cannotReplace",
            Some(
                "game 2 has only tags or follows a game with only tags, \
                 so its place in the file is unknown"
            )
        )
    );
    assert_eq!(fs::read(&only_tags)?, two_games);
    Ok(())
}

#[test]
fn a_game_without_a_file_cannot_be_saved_in_place() -> io::Result<()> {
    let games = SharedGames::default();
    new_game_with_e4(&games)?;
    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        refusal("SaveGame", "noFile", None)
    );
    Ok(())
}

fn new_game_with_e4(games: &SharedGames) -> io::Result<Value> {
    ask(games, json!({"type": "NewGame"}))?;
    ask(
        games,
        json!({"type": "PlayMove", "game": 1, "from": "e2", "to": "e4", "promotion": null}),
    )
}

fn save_as(games: &SharedGames, game: u64, path: &Path) -> io::Result<Value> {
    ask(
        games,
        json!({"type": "SaveGameAs", "game": game, "path": path.to_string_lossy()}),
    )
}

#[test]
fn saves_a_new_game_as_the_last_game_of_a_file() -> io::Result<()> {
    let clean = folder("save-as")?.join("clean.pgn");
    let games = SharedGames::default();
    let mut picture = new_game_with_e4(&games)?["picture"].take();
    assert_eq!(picture["file"], json!(null));
    assert_eq!(picture["unsaved"], json!(true));

    picture["file"] = json!({"path": clean.to_string_lossy(), "number": 3});
    picture["unsaved"] = json!(false);
    assert_eq!(
        save_as(&games, 1, &clean)?,
        json!({"type": "SaveGameAs", "answer": {"type": "Saved", "picture": picture}})
    );
    assert_eq!(
        fs::read(&clean)?,
        [&clean_fixture()?[..], b"\n1. e4 *\n"].concat()
    );
    Ok(())
}

#[test]
fn reports_a_saved_game_when_the_desktop_cannot_locate_its_data_folder() -> io::Result<()> {
    let path = folder("save-no-data-folder")?.join("game.pgn");
    fs::write(&path, b"1. d4 *\n")?;
    let games = SharedGames::with_history(Err("Local data folder unavailable.".into()));
    new_game_with_e4(&games)?;

    let saved = save_as(&games, 1, &path)?;
    assert_eq!(saved["answer"]["type"], "SavedWithWarning");
    assert_eq!(
        saved["answer"]["warning"],
        "Game saved. Could not keep the earlier state. Local data folder unavailable."
    );
    assert_eq!(saved["answer"]["picture"]["unsaved"], false);
    assert_eq!(fs::read(path)?, b"1. d4 *\n\n1. e4 *\n");
    Ok(())
}

#[test]
fn saving_as_a_new_game_creates_a_file_that_is_not_there() -> io::Result<()> {
    let new = folder("save-as-new")?.join("new.pgn");
    let games = SharedGames::default();
    new_game_with_e4(&games)?;

    let saved = save_as(&games, 1, &new)?;
    assert_eq!(
        saved["answer"]["picture"]["file"],
        json!({"path": new.to_string_lossy(), "number": 1})
    );
    assert_eq!(saved["answer"]["picture"]["unsaved"], json!(false));
    assert_eq!(fs::read(&new)?, b"1. e4 *\n");
    Ok(())
}

#[test]
fn saving_a_game_of_a_file_as_a_new_game_moves_it_to_the_new_place() -> io::Result<()> {
    let clean = folder("save-as-own")?.join("clean.pgn");
    let games = SharedGames::default();
    open(&games, &clean, 2)?;

    assert_eq!(
        with_sorted_moves(save_as(&games, 1, &clean)?),
        json!({"type": "SaveGameAs", "answer": {
            "type": "Saved", "picture": second_game_at_its_start(&clean, 3),
        }})
    );
    let fixture = clean_fixture()?;
    assert_eq!(
        fs::read(&clean)?,
        [&fixture[..], b"\n", &fixture[194..]].concat()
    );

    assert_eq!(open(&games, &clean, 3)?["answer"]["game"], json!(1));
    assert_eq!(open(&games, &clean, 2)?["answer"]["game"], json!(2));
    Ok(())
}

#[test]
fn refuses_to_add_a_game_behind_a_comment_that_is_still_open() -> io::Result<()> {
    let open = folder("save-as-open")?.join("open.pgn");
    let old: &[u8] = b"1. d4 {unfinished";
    fs::write(&open, old)?;
    let games = SharedGames::default();
    new_game_with_e4(&games)?;

    assert_eq!(
        save_as(&games, 1, &open)?,
        refusal(
            "SaveGameAs",
            "cannotWrite",
            Some("the file would not read back with the new game as its last game")
        )
    );
    assert_eq!(fs::read(&open)?, old);
    let picture = ask(&games, json!({"type": "GoTo", "game": 1, "place": [0]}))?;
    assert_eq!(picture["picture"]["file"], json!(null));
    assert_eq!(picture["picture"]["unsaved"], json!(true));
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn says_why_a_game_cannot_be_saved_as_a_new_game() -> io::Result<()> {
    let folder = folder("save-as-refused")?;
    let games = SharedGames::default();
    new_game_with_e4(&games)?;
    assert_eq!(
        save_as(&games, 1, &folder.join("missing-folder").join("new.pgn"))?,
        refusal(
            "SaveGameAs",
            "cannotWrite",
            Some("No such file or directory (os error 2)")
        )
    );
    Ok(())
}

#[test]
fn a_request_to_save_a_closed_game_answers_without_a_picture() -> io::Result<()> {
    let clean = folder("closed")?.join("clean.pgn");
    let games = SharedGames::default();
    open(&games, &clean, 2)?;
    ask(&games, json!({"type": "CloseGame", "game": 1}))?;

    assert_eq!(
        ask(&games, json!({"type": "SaveGame", "game": 1}))?,
        json!({"type": "SaveGame", "answer": null})
    );
    assert_eq!(
        save_as(&games, 1, &clean)?,
        json!({"type": "SaveGameAs", "answer": null})
    );
    assert_eq!(fs::read(&clean)?, clean_fixture()?);
    assert_eq!(open(&games, &clean, 2)?["answer"]["game"], json!(2));
    Ok(())
}

/// Sends a request that waits at the pipe at `path`, and in that time a request for a new
/// game. Then it writes `text` into the pipe. Returns the two answers in that order.
#[cfg(target_os = "linux")]
fn ask_at_a_pipe(
    games: &SharedGames,
    path: &Path,
    request: Value,
    text: &[u8],
) -> io::Result<(Value, Value)> {
    use std::io::Write as _;
    use std::sync::mpsc;
    use std::time::Duration;

    std::thread::scope(|scope| {
        let waiting = scope.spawn(|| ask(games, request));
        // This returns when Rust has the pipe open. From then on Rust waits there for the text.
        let mut writer = fs::File::options().write(true).open(path)?;
        let (sender, receiver) = mpsc::channel();
        scope.spawn(move || sender.send(ask(games, json!({"type": "NewGame"}))));
        let new_game = receiver.recv_timeout(Duration::from_secs(10));
        writer.write_all(text)?;
        drop(writer);
        let waited = waiting
            .join()
            .map_err(|_| io::Error::other("the request at the pipe panicked"))??;
        Ok((waited, new_game.map_err(io::Error::other)??))
    })
}

#[cfg(target_os = "linux")]
fn pipe_at(path: &Path) -> io::Result<()> {
    let made = process::Command::new("mkfifo").arg(path).status()?;
    assert!(made.success());
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn opens_a_new_game_while_a_game_of_a_slow_file_is_read() -> io::Result<()> {
    let slow = folder("slow-open")?.join("slow.pgn");
    pipe_at(&slow)?;
    let games = SharedGames::default();
    let request = json!({"type": "OpenGame", "path": slow.to_string_lossy(), "number": 1});

    let (opened, new_game) = ask_at_a_pipe(&games, &slow, request, b"1. e4 *\n")?;
    assert_eq!(new_game["game"], json!(1));
    assert_eq!(opened["answer"]["game"], json!(2));
    assert_eq!(
        opened["answer"]["picture"]["file"],
        json!({"path": slow.to_string_lossy(), "number": 1})
    );
    Ok(())
}

#[cfg(target_os = "linux")]
#[test]
fn opens_a_new_game_while_a_save_waits_at_its_file() -> io::Result<()> {
    let clean = folder("slow-save")?.join("clean.pgn");
    let games = SharedGames::default();
    open_and_comment(&games, &clean)?;
    fs::remove_file(&clean)?;
    pipe_at(&clean)?;

    let save = json!({"type": "SaveGame", "game": 1});
    let (saved, new_game) = ask_at_a_pipe(&games, &clean, save, b"1. c4 *\n")?;
    assert_eq!(new_game["game"], json!(2));
    assert_eq!(saved, refusal("SaveGame", "fileChanged", None));
    Ok(())
}

#[test]
fn two_saves_at_once_into_one_file_both_arrive() -> io::Result<()> {
    let clean = folder("two-saves")?.join("clean.pgn");
    let games = SharedGames::default();
    open(&games, &clean, 1)?;
    open(&games, &clean, 2)?;
    for round in 0..40 {
        let site = format!("round {round}");
        for game in [1, 2] {
            ask(
                &games,
                json!({"type": "SetTag", "game": game, "tag": "Site", "text": site}),
            )?;
        }
        let answers = std::thread::scope(|scope| {
            let save = |game| ask(&games, json!({"type": "SaveGame", "game": game}));
            [1, 2]
                .map(|game| scope.spawn(move || save(game)))
                .map(std::thread::ScopedJoinHandle::join)
        });
        for answer in answers {
            assert_eq!(answer.unwrap()?["answer"]["type"], json!("Saved"));
        }
        let text = fs::read_to_string(&clean)?;
        assert_eq!(text.matches(&format!("[Site \"{site}\"]")).count(), 2);
    }
    Ok(())
}
