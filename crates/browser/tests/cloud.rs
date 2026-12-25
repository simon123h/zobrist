//! What the Cloud search of the web client asks about moves and games.

use zobrist_browser::{CloudMove, cloud_move, reaches_position};

const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

fn moved(from: &str, to: &str, promotion: Option<&str>) -> CloudMove {
    CloudMove {
        from: from.into(),
        to: to.into(),
        promotion: promotion.map(str::to_owned),
    }
}

fn moves(fen: &str, sans: &[&str]) -> Result<Vec<CloudMove>, String> {
    sans.iter().map(|san| cloud_move(fen, san)).collect()
}

#[test]
fn moves_have_the_squares_that_the_player_would_use() {
    assert_eq!(
        moves(START, &["Nf3", "e4"]),
        Ok(vec![moved("g1", "f3", None), moved("e2", "e4", None)])
    );
    // The king moves two squares on the board, not onto its rook.
    assert_eq!(
        moves("4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1", &["O-O", "O-O-O"]),
        Ok(vec![moved("e1", "g1", None), moved("e1", "c1", None)])
    );
    // From another starting square the player drops the king on the rook.
    assert_eq!(
        moves("4k3/8/8/8/8/8/8/5K1R w H - 0 1", &["O-O"]),
        Ok(vec![moved("f1", "h1", None)])
    );
}

#[test]
fn a_promotion_names_its_piece() {
    assert_eq!(
        moves(
            "8/4P3/8/8/8/8/k7/4K3 w - - 0 1",
            &["e8=Q", "e8=R", "e8=B", "e8=N"]
        ),
        Ok(vec![
            moved("e7", "e8", Some("queen")),
            moved("e7", "e8", Some("rook")),
            moved("e7", "e8", Some("bishop")),
            moved("e7", "e8", Some("knight")),
        ])
    );
}

#[test]
fn a_move_that_does_not_fit_the_position_is_refused() {
    assert_eq!(
        moves(START, &["e4", "Ke2"]),
        Err("Ke2 is not a move at this position.".into())
    );
    assert!(moves("not a position", &["e4"]).is_err());
}

#[test]
fn a_game_reaches_a_position_at_one_half_move() {
    let game = "1. Nf3 d5 2. d4 (2. g3) Nf6 *";
    let transposed = "rnbqkb1r/ppp1pppp/5n2/3p4/3P4/5N2/PPP1PPPP/RNBQKB1R w KQkq - 9 30";
    assert_eq!(reaches_position(game, 0, START), Ok(true));
    // Another order of moves leads to other counters and the same position.
    assert_eq!(reaches_position(game, 4, transposed), Ok(true));
    assert_eq!(reaches_position(game, 3, transposed), Ok(false));
    assert_eq!(reaches_position(game, 5, transposed), Ok(false));
}

#[test]
fn an_en_passant_square_counts_only_when_a_pawn_can_take() {
    let nobody_takes = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq";
    for square in ["-", "e3"] {
        let fen = format!("{nobody_takes} {square} 0 1");
        assert_eq!(reaches_position("1. e4 *", 1, &fen), Ok(true));
    }
    let game = "1. e4 a6 2. e5 d5 *";
    let taken = "rnbqkbnr/1pp1pppp/p7/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq";
    assert_eq!(
        reaches_position(game, 4, &format!("{taken} d6 0 3")),
        Ok(true)
    );
    assert_eq!(
        reaches_position(game, 4, &format!("{taken} - 0 3")),
        Ok(false)
    );
}

#[test]
fn a_game_that_cannot_be_read_is_refused() {
    assert_eq!(
        reaches_position("1. Ke2 *", 1, START),
        Err("This text is not one complete PGN game.".into())
    );
}
