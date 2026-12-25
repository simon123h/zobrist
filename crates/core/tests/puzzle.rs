//! Puzzles, their moves and when they come back.

use std::io;

use zobrist_core::game::Game;
use zobrist_core::pgn::{self, Entry};
use zobrist_core::puzzle::{BoardMove, FirstMove, Judgement, Puzzle};
use zobrist_core::recall::{Standing, Try};

fn from(fen: &str, moves: &str) -> io::Result<Game> {
    let pgn = format!("[SetUp \"1\"]\n[FEN \"{fen}\"]\n\n{moves} *\n");
    let mut found = None;
    pgn::read_games(pgn.as_bytes(), |entry| {
        if let Entry::Game { game, .. } = entry {
            found = Some(*game);
        }
    })?;
    found.ok_or_else(|| io::Error::other(pgn))
}

fn squares(from: &str, to: &str) -> BoardMove {
    BoardMove {
        from: from.into(),
        to: to.into(),
        promotion: None,
    }
}

#[test]
fn a_puzzle_is_named_by_the_position_in_which_the_player_moves() {
    let key = |fen, moves, first| {
        let game = from(fen, moves).unwrap();
        Puzzle::of(&game, first).map(|puzzle| puzzle.key())
    };
    let castling = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 5 20";
    assert_eq!(
        key(castling, "20. O-O O-O", FirstMove::Player).unwrap(),
        "r3k2r/8/8/8/8/8/8/R3K2R w KQkq -"
    );
    assert_eq!(
        key(castling, "20. Kf2 O-O", FirstMove::Opponent).unwrap(),
        "r3k2r/8/8/8/8/8/5K2/R6R b kq -"
    );
    // The pawn on d4 can take on e3, and no pawn can take on a3.
    let pawns = "4k3/8/8/8/3p4/8/P3P3/4K3 w - - 0 1";
    assert_eq!(
        key(pawns, "1. e4 dxe3", FirstMove::Opponent).unwrap(),
        "4k3/8/8/8/3pP3/8/P7/4K3 b - e3"
    );
    assert_eq!(
        key(pawns, "1. a4 d3", FirstMove::Opponent).unwrap(),
        "4k3/8/8/8/P2p4/8/4P3/4K3 b - -"
    );
}

#[test]
fn the_opponent_can_move_first() {
    let game = from(
        "6k1/3r1ppp/8/8/8/8/r4PPP/1R4K1 b - - 0 29",
        "29... Raa7 30. Rb8+ Rd8 31. Rxd8#",
    )
    .unwrap();
    let puzzle = Puzzle::of(&game, FirstMove::Opponent).unwrap();
    let position = puzzle.position();
    assert_eq!(position.fen, "6k1/r2r1ppp/8/8/8/8/5PPP/1R4K1 w - - 1 30");
    assert!(position.white_to_move);
    assert_eq!(position.last_move, Some(["a2".into(), "a7".into()]));
    let right = puzzle.judge(&[], Some(&squares("b1", "b8")));
    assert!(matches!(
        right,
        Some(Judgement::Reply { notation, position, .. })
            if notation == "30. Rb8+" && position.last_move == Some(["d7".into(), "d8".into()])
    ));
    assert!(matches!(
        puzzle.judge(&[], None),
        Some(Judgement::Solved { solution, .. }) if solution == "30. Rb8+ Rd8 31. Rxd8#"
    ));
}

#[test]
fn a_move_of_the_opponent_alone_is_no_puzzle() {
    for moves in ["29... Raa7", ""] {
        let game = from("6k1/3r1ppp/8/8/8/8/r4PPP/1R4K1 b - - 0 29", moves).unwrap();
        assert!(Puzzle::of(&game, FirstMove::Opponent).is_none());
    }
}

#[test]
fn the_tries_of_two_devices_count_in_the_order_of_their_times() {
    const NOON: u64 = 1_800_000_000;
    const DAY: u64 = 24 * 60 * 60;
    let known = |tries: &[(&str, u64, bool)]| {
        let tries = tries.iter().map(|&(id, at, solved)| Try { id, at, solved });
        Standing::after(tries).map(|standing| (standing.solved, standing.known_until))
    };
    let due = NOON + DAY - 4 * 60 * 60;
    assert_eq!(known(&[]), None);
    assert_eq!(known(&[("a", NOON, true)]), Some((true, Some(due))));
    assert_eq!(known(&[("a", NOON, false)]), Some((false, None)));
    // The miss came first, although this device heard of it later.
    let late = [("a", NOON, true), ("b", NOON - 1, false)];
    assert_eq!(known(&late), Some((true, Some(due))));
    // At the same time the ID decides, so all devices agree.
    let together = [("b", NOON, false), ("a", NOON, true)];
    assert_eq!(known(&together), Some((false, None)));
    // Solving it again before the day changes nothing, and on the day it goes on.
    assert_eq!(
        known(&[("a", NOON, true), ("b", due - 1, true)]),
        Some((true, Some(due)))
    );
    assert_eq!(
        known(&[("a", NOON, true), ("b", due, true)]),
        Some((true, Some(due + 3 * DAY - 4 * 60 * 60)))
    );
}

#[test]
fn a_try_with_a_damaged_time_stays_at_the_end_of_time() {
    let known_until = |solved| {
        let tries = [Try {
            id: "a",
            at: u64::MAX,
            solved,
        }];
        Standing::after(tries).map(|standing| standing.known_until)
    };
    assert_eq!(known_until(true), Some(Some(u64::MAX)));
    assert_eq!(known_until(false), Some(None));
}
