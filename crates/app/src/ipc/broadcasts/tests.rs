use std::{fs, io, path::Path};

use serde_json::{Value, json};
use zobrist_core::game::Game;
use zobrist_core::pgn::{self, Entry};
use zobrist_store::{Database, PendingWrite, append_database_game, compose_collection};

use crate::ipc::{DesktopRequest, SharedGames};

const FIRST: &str = r#"[Event "Autumn Open"]
[GameURL "https://lichess.org/broadcast/open/round/round001/game0001"]
[White "Alice"]
[Black "Beth"]
[BlackElo "2560"]
[Opening "Queen's Gambit Declined"]
[ECO "D55"]

1. d4 Nf6 2. c4 e6 3. Nc3 d5 4. Nf3 Be7 5. Bg5 h6 { [%clk 0:11:12] } 6. Bxf6 { [%clk 0:10:01] } *"#;
const SECOND: &str = r#"[Event "Autumn Open"]
[GameURL "https://lichess.org/broadcast/open/round/round001/game0002"]

1. e4 e5 1/2-1/2"#;

fn game(pgn: &str) -> io::Result<Game> {
    let mut parsed = None;
    pgn::read_games(pgn.as_bytes(), |entry| {
        if let Entry::Game {
            game,
            problem: None,
            ..
        } = entry
        {
            parsed = Some(*game);
        }
    })?;
    parsed.ok_or_else(|| io::Error::other("expected a game"))
}

fn ask(session: &SharedGames, directory: &Path, request: Value) -> io::Result<Value> {
    let request = serde_json::from_value(request)?;
    let write = session.start_write(&request)?;
    let DesktopRequest::Broadcast(request) = request else {
        return Err(io::Error::other("expected a broadcast request"));
    };
    Ok(serde_json::to_value(request.answer(
        session,
        directory,
        write.as_ref(),
    ))?)
}

#[test]
fn a_repertoire_variation_matches_by_position_and_opens_at_the_matching_move() -> io::Result<()> {
    let profile = tempfile::tempdir()?;
    let directory = profile.path();
    let path = directory.join("Lines.zobrist");
    compose_collection(&[], &path, &PendingWrite::default())?;
    append_database_game(
        &path,
        &game(
            "1. Nf3 d5 2. d4 Nf6 3. c4 e6 4. Nc3 Be7 5. Bg5 O-O (5... h6 6. Bh4 O-O 7. e3) 6. e3 *",
        )?,
    )?;
    fs::write(directory.join("databases.json"), json!([path]).to_string())?;
    let set_role = |role: &str, both_colors: bool| {
        let cards = json!({
            path.to_string_lossy(): {
                "role":role, "both_colors":both_colors, "title":"", "favorite":false, "searches":[]
            }
        });
        fs::write(directory.join("library.json"), cards.to_string())
    };
    let session = SharedGames::default();
    let load = || -> io::Result<Value> {
        Ok(serde_json::to_value(session.broadcast_round(
            directory,
            "round001".into(),
            vec![game(FIRST)?],
        ))?)
    };
    set_role("BlackRepertoire", false)?;
    assert_eq!(load()?["games"][0]["repertoire"], Value::Null);
    let black = serde_json::to_value(session.broadcast_round(
        directory,
        "round002".into(),
        vec![game(&FIRST.replace("Bxf6", "Bh4"))?, game("1. Nf3 *")?],
    ))?;
    assert_eq!(black["games"][0]["repertoire"], "6.Bh4");
    assert_eq!(black["games"][1]["repertoire"], Value::Null);
    set_role("WhiteRepertoire", true)?;
    let both = serde_json::to_value(session.broadcast_round(
        directory,
        "round003".into(),
        vec![game(FIRST)?, game(&FIRST.replace("Bxf6", "Bh4"))?],
    ))?;
    assert_eq!(both["games"][0]["repertoire"], "5...h6");
    assert_eq!(both["games"][1]["repertoire"], "6.Bh4");
    set_role("WhiteRepertoire", false)?;
    let round = load()?;
    assert_eq!(round["snapshot"], load()?["snapshot"]);
    assert_eq!(
        round["games"][0],
        json!({
            "white":"Alice","black":"Beth","whiteElo":"","blackElo":"2560",
            "whiteClock":"0:10:01","blackClock":"0:11:12","opening":"Queen's Gambit Declined","eco":"D55",
            "turn":"black","lastMove":{"from":"g5","to":"f6"},"repertoire":"5...h6","result":"*","engine":false,
            "fen":"rnbqk2r/ppp1bpp1/4pB1p/3p4/2PP4/2N2N2/PP2PPPP/R2QKB1R b KQkq - 0 6"
        })
    );
    let open = |repertoire| {
        ask(
            &session,
            directory,
            json!({
                "type":"OpenBroadcastGame","snapshot":round["snapshot"],"index":0,"repertoire":repertoire
            }),
        )
    };
    let latest = open(false)?;
    assert_eq!(latest["opened"]["picture"]["fen"], round["games"][0]["fen"]);
    assert_eq!(latest["opened"]["picture"]["unsaved"], false);
    assert_eq!(
        open(true)?["opened"]["picture"]["fen"],
        "rnbqk2r/ppp1bpp1/4pn1p/3p2B1/2PP4/2N2N2/PP2PPPP/R2QKB1R w KQkq - 0 6"
    );
    Ok(())
}

#[test]
fn a_player_with_the_title_bot_makes_an_engine_game() -> io::Result<()> {
    let profile = tempfile::tempdir()?;
    let round = serde_json::to_value(SharedGames::default().broadcast_round(
        profile.path(),
        "round001".into(),
        vec![
            game("[WhiteTitle \"BOT\"]\n[BlackTitle \"BOT\"]\n\n1. e4 *")?,
            game("[WhiteTitle \"GM\"]\n[BlackTitle \"BOT\"]\n\n1. e4 *")?,
            game("[WhiteTitle \"GM\"]\n\n1. e4 *")?,
        ],
    ))?;
    assert_eq!(round["games"][0]["engine"], true);
    assert_eq!(round["games"][1]["engine"], true);
    assert_eq!(round["games"][2]["engine"], false);
    Ok(())
}

#[test]
fn a_broadcast_matches_the_last_position_of_each_repertoire_line() -> io::Result<()> {
    let profile = tempfile::tempdir()?;
    let directory = profile.path();
    let path = directory.join("Lines.zobrist");
    let opening = "1. d4 Nf6 2. c4 e6 3. Nc3 d5 4. Nf3 Be7 5. Bg5 h6 6. Bh4";
    compose_collection(&[], &path, &PendingWrite::default())?;
    append_database_game(&path, &game(&format!("{opening} O-O (6... b6) *"))?)?;
    fs::write(directory.join("databases.json"), json!([path]).to_string())?;
    let cards = json!({
        path.to_string_lossy(): {"role":"WhiteRepertoire", "title":"", "favorite":false, "searches":[]}
    });
    fs::write(directory.join("library.json"), cards.to_string())?;
    let session = SharedGames::default();
    for _ in 0..2 {
        let round = serde_json::to_value(session.broadcast_round(
            directory,
            "round001".into(),
            vec![
                game(&format!("{opening} O-O 7. e3 *"))?,
                game(&format!("{opening} b6 7. e3 *"))?,
                game(&format!("{opening} a6 7. e3 *"))?,
            ],
        ))?;
        assert_eq!(round["games"][0]["repertoire"], "6...O-O");
        assert_eq!(round["games"][1]["repertoire"], "6...b6");
        assert_eq!(round["games"][2]["repertoire"], "5...h6");
    }
    Ok(())
}

#[test]
fn saving_a_displayed_game_then_the_new_round_keeps_one_unchanged_copy() -> io::Result<()> {
    let profile = tempfile::tempdir()?;
    let directory = profile.path();
    let path = directory.join("My games.zobrist");
    compose_collection(&[], &path, &PendingWrite::default())?;
    let original = game("1. Nf3 {keep my annotation} *")?;
    append_database_game(&path, &original)?;
    let session = SharedGames::default();
    let first = serde_json::to_value(session.broadcast_round(
        directory,
        "round001".into(),
        vec![game(FIRST)?],
    ))?;
    let latest = serde_json::to_value(session.broadcast_round(
        directory,
        "round001".into(),
        vec![game(SECOND)?, game(&FIRST.replace(" *", " Bxf6 *"))?],
    ))?;
    let save = |round: &Value, index: Value| {
        ask(
            &session,
            directory,
            json!({
                "type":"SaveBroadcastGames","path":path,"snapshot":round["snapshot"],"index":index
            }),
        )
    };
    assert_eq!(
        save(&first, json!(0))?["error"],
        "Select a database registered in Files."
    );
    fs::write(directory.join("databases.json"), json!([path]).to_string())?;
    assert!(
        serde_json::from_value::<DesktopRequest>(json!({
            "type":"SaveBroadcastGames","path":path,"snapshot":first["snapshot"]
        }))
        .is_err()
    );
    assert_eq!(
        save(&first, json!(1))?["error"],
        "This round has changed. Reload it and try again."
    );
    assert_eq!(
        save(&first, json!(0))?,
        json!({"type":"SaveBroadcastGames","saved":1,"skipped":0,"error":null})
    );
    assert_eq!(
        save(&latest, Value::Null)?,
        json!({"type":"SaveBroadcastGames","saved":1,"skipped":1,"error":null})
    );
    let mut database = Database::open(&path).map_err(io::Error::other)?;
    let saved = database
        .games()
        .map_err(io::Error::other)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)?;
    assert_eq!(saved, [original, game(FIRST)?, game(SECOND)?]);
    for round in 1..=12 {
        session.broadcast_round(directory, format!("event{round}"), vec![game(SECOND)?]);
    }
    assert_eq!(
        save(&latest, Value::Null)?["error"],
        "This round has changed. Reload it and try again."
    );
    Ok(())
}
