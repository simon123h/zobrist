//! Public Lichess broadcasts, including games still in progress.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use zobrist_core::editor::{EditableTag, GameEditor};
use zobrist_core::game::Game;
use zobrist_core::pgn::{self, Entry};

use super::{
    Endpoint, FetchError, REQUEST_TIMEOUT, ends_with_result, read_bounded, read_response, request,
    valid_id,
};

/// A tournament from the public broadcast list.
#[derive(Debug, PartialEq, Eq)]
pub struct BroadcastEvent {
    /// Tournament ID for [`broadcast_rounds`].
    pub id: String,
    /// Tournament title, including the section if any.
    pub name: String,
    /// Playing site, empty if unknown.
    pub location: String,
    /// Time control as described by the organiser, empty if unknown.
    pub time_control: String,
    /// The round featured by Lichess.
    pub round: BroadcastRound,
}

/// A round that has started.
#[derive(Debug, PartialEq, Eq)]
pub struct BroadcastRound {
    /// Round ID for [`broadcast_games`].
    pub id: String,
    /// Round title as published by the organiser.
    pub name: String,
    /// Whether the broadcaster is still updating the round.
    pub live: bool,
    /// Scheduled start in milliseconds since the Unix epoch, if known.
    pub starts_at: Option<i64>,
}

/// Featured live broadcasts and completed rounds from the last seven days.
pub fn broadcast_events() -> Result<Vec<BroadcastEvent>, FetchError> {
    let bytes = request(
        Endpoint::Export("/api/broadcast/top"),
        "application/json",
        Some(REQUEST_TIMEOUT),
        read_response,
    )?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FetchError::Unavailable)?;
    parse_events(
        &bytes,
        i64::try_from(now.as_millis()).map_err(|_| FetchError::Unavailable)?,
    )
}

fn parse_events(bytes: &[u8], now: i64) -> Result<Vec<BroadcastEvent>, FetchError> {
    let page: Value = serde_json::from_slice(bytes).map_err(|_| FetchError::Unavailable)?;
    let active = page["active"].as_array().ok_or(FetchError::Unavailable)?;
    let past = page["past"]["currentPageResults"]
        .as_array()
        .ok_or(FetchError::Unavailable)?;
    let week = now - 7 * 24 * 60 * 60 * 1000..=now;
    Ok(active
        .iter()
        .chain(past)
        .filter_map(|record| {
            let round = started_round(&record["round"])?;
            let finished = record["round"]["finishedAt"].as_i64().or(round.starts_at);
            if !round.live && !week.contains(&finished?) {
                return None;
            }
            let tour = &record["tour"];
            let (id, name) = identity(tour)?;
            let info = &tour["info"];
            Some(BroadcastEvent {
                id,
                name,
                round,
                location: info["location"].as_str().unwrap_or_default().to_owned(),
                time_control: info["tc"].as_str().unwrap_or_default().to_owned(),
            })
        })
        .collect())
}

/// Started rounds of the selected tournament in broadcast order.
pub fn broadcast_rounds(event_id: &str) -> Result<Vec<BroadcastRound>, FetchError> {
    if !valid_id(event_id) {
        return Err(FetchError::InvalidLink);
    }
    let bytes = request(
        Endpoint::Export(&format!("/api/broadcast/{event_id}")),
        "application/json",
        Some(REQUEST_TIMEOUT),
        read_response,
    )?;
    parse_rounds(&bytes)
}

fn parse_rounds(bytes: &[u8]) -> Result<Vec<BroadcastRound>, FetchError> {
    let event: Value = serde_json::from_slice(bytes).map_err(|_| FetchError::Unavailable)?;
    let rounds = event["rounds"].as_array().ok_or(FetchError::Unavailable)?;
    Ok(rounds.iter().filter_map(started_round).collect())
}

fn identity(value: &Value) -> Option<(String, String)> {
    let id = value["id"].as_str().filter(|id| valid_id(id))?;
    let name = value["name"].as_str()?.trim();
    (!name.is_empty()).then(|| (id.to_owned(), name.to_owned()))
}

fn started_round(value: &Value) -> Option<BroadcastRound> {
    let finished = value["finishedAt"].is_i64() || value["finished"] == true;
    if !finished && value["ongoing"] != true {
        return None;
    }
    let (id, name) = identity(value)?;
    Some(BroadcastRound {
        id,
        name,
        live: !finished,
        starts_at: value["startsAt"].as_i64(),
    })
}

/// A snapshot of all readable standard games of one round in board order.
pub fn broadcast_games(round_id: &str) -> Result<Vec<Game>, FetchError> {
    if !valid_id(round_id) {
        return Err(FetchError::InvalidLink);
    }
    let bytes = request(
        Endpoint::Export(&format!("/api/broadcast/round/{round_id}.pgn")),
        "application/x-chess-pgn",
        Some(REQUEST_TIMEOUT),
        |response| read_bounded(response, 32 << 20),
    )?;
    parse_games(&bytes)
}

fn parse_games(bytes: &[u8]) -> Result<Vec<Game>, FetchError> {
    let mut games = Vec::new();
    pgn::read_games(bytes, |entry| {
        let Entry::Game {
            game,
            problem: None,
            range: Some(range),
            ..
        } = entry
        else {
            return;
        };
        let (Ok(start), Ok(end)) = (usize::try_from(range.start), usize::try_from(range.end))
        else {
            return;
        };
        let marker = game.result().to_string();
        if game
            .tag("Variant")
            .is_some_and(|variant| variant != "Standard")
            || game
                .tag("GameURL")
                .is_none_or(|url| !url.starts_with("https://lichess.org/broadcast/"))
            || game.tag("Result").is_some_and(|result| result != marker)
            || !ends_with_result(&bytes[start..end], &marker)
        {
            return;
        }
        // The Event tag often describes the pairing rather than the tournament.
        if let Some(title) = game
            .tag("BroadcastName")
            .filter(|title| !title.trim().is_empty())
        {
            let title = title.to_owned();
            let mut editor = GameEditor::new(*game);
            if editor.set_tag(EditableTag::Event, &title).is_ok() {
                games.push(editor.into_game());
            }
        } else {
            games.push(*game);
        }
    })
    .map_err(|_| FetchError::InvalidGame)?;
    if games.is_empty() && !bytes.trim_ascii().is_empty() {
        return Err(FetchError::InvalidGame);
    }
    Ok(games)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_keep_live_rounds_and_the_last_week_of_completed_rounds() {
        let events = parse_events(
            br#"{
                "active": [
                    {"tour":{"id":"Open2026","name":"Open","info":{"location":"Bern","tc":"5+3"}},
                     "round":{"id":"abcdefgh","name":"Round 3","ongoing":true}},
                    {"tour":{"id":"Blitz123","name":"Blitz"},
                     "round":{"id":"round001","name":"Day 1","startsAt":800000000}},
                    {"tour":{"id":"Rapid123","name":"Rapid"},
                     "round":{"id":"round002","name":"Day 2","finished":true,"startsAt":395200000}}
                ],
                "past":{"currentPageResults":[
                    {"tour":{"id":"Autumn12","name":"Autumn"},
                     "round":{"id":"round003","name":"Final","startsAt":395199999,"finishedAt":395200001}},
                    {"tour":{"id":"Winter12","name":"Winter"},
                     "round":{"id":"round004","name":"Round 1","finishedAt":395199999}}
                ]}
            }"#,
            1_000_000_000,
        )
        .unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].name, "Open");
        assert_eq!(events[0].location, "Bern");
        assert_eq!(events[0].time_control, "5+3");
        assert_eq!(events[0].round.id, "abcdefgh");
        assert!(events[0].round.live);
        assert_eq!(events[1].id, "Rapid123");
        assert_eq!(events[2].id, "Autumn12");
        assert!(!events[2].round.live);
        assert!(parse_events(b"{}", 1_000_000_000).is_err());
    }

    #[test]
    fn tournament_lists_only_started_rounds_with_usable_ids() {
        let rounds = parse_rounds(
            br#"{"rounds":[
                {"id":"round001","name":"Round 1","finishedAt":2000,"startsAt":1000},
                {"id":"round002","name":"Round 2","ongoing":true},
                {"id":"round003","name":"Round 3","startsAfterPrevious":true},
                {"id":"../other","name":"Round 4","ongoing":true}
            ]}"#,
        )
        .unwrap();
        assert_eq!(rounds.len(), 2);
        assert_eq!(rounds[0].name, "Round 1");
        assert_eq!(rounds[0].starts_at, Some(1000));
        assert_eq!(rounds[1].id, "round002");
        assert!(rounds[1].live);
        assert_eq!(broadcast_rounds("../other"), Err(FetchError::InvalidLink));
        assert_eq!(broadcast_games("../other"), Err(FetchError::InvalidLink));
    }

    #[test]
    fn round_keeps_live_clocks_source_and_board_order_across_bad_entries() {
        let games = parse_games(
            br#"[Event "Round 2: A - B"]
[BroadcastName "Autumn Open"]
[GameURL "https://lichess.org/broadcast/open/2/round002/board001"]
[Variant "Standard"]
[Result "*"]

1. e4 { [%clk 0:05:01] } *

[GameURL "https://lichess.org/broadcast/open/2/round002/board002"]
[Variant "Chess960"]

1. e4 *

[GameURL "https://lichess.org/broadcast/open/2/round002/board003"]

1. e5 *

[GameURL "https://lichess.org/broadcast/open/2/round002/board004"]
[Result "1-0"]

1. d4 d5 1-0
"#,
        )
        .unwrap();
        assert_eq!(games.len(), 2);
        assert_eq!(games[0].tag("Event"), Some("Autumn Open"));
        assert_eq!(
            games[0].tag("GameURL"),
            Some("https://lichess.org/broadcast/open/2/round002/board001")
        );
        assert!(games[0].result().is_unknown());
        let first = games[0].steps().next().unwrap();
        assert_eq!(first.node().comments_after(), ["[%clk 0:05:01]"]);
        assert_eq!(games[1].result().to_string(), "1-0");
        assert_eq!(games[1].steps().count(), 2);
    }

    #[test]
    fn an_empty_round_differs_from_an_unreadable_export() {
        assert_eq!(parse_games(b"\n"), Ok(vec![]));
        for broken in [
            "not a PGN",
            "[GameURL \"https://lichess.org/broadcast/open/2/round002/board001\"]\n\n1. e4",
            "[Event \"No game identity\"]\n\n1. e4 *",
        ] {
            assert_eq!(parse_games(broken.as_bytes()), Err(FetchError::InvalidGame));
        }
    }
}
