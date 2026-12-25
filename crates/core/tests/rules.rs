//! The rules of chess as callers use them.

#![expect(
    clippy::unwrap_used,
    reason = "a helper that cannot read its position fails the test"
)]

use std::collections::HashSet;

use zobrist_core::rules::{
    Board, CastlingRules, ChessMove, ChessPosition, Color, Coordinates, Fault, MoveMismatch,
    NoSuchSquare, Piece, PieceMove, Square, Squares, UnreadableBoard, UnreadableMove,
    UnreadablePosition, Wing, WrittenMove, WrittenPosition,
};

const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

fn square(name: &str) -> Square {
    name.parse().unwrap()
}

fn written(fen: &str) -> WrittenPosition {
    fen.parse().unwrap()
}

fn position(fen: &str) -> ChessPosition {
    let written = written(fen);
    written.check(written.castling_rules(), &[]).unwrap()
}

/// The faults of a position under the rules that its castling rights ask for.
fn faults(fen: &str) -> Vec<Fault> {
    let written = written(fen);
    let checked = written.check(written.castling_rules(), &[]);
    checked.map_or_else(|faults| faults, |_| Vec::new())
}

#[test]
fn a_square_has_a_name_a_file_and_a_rank() {
    let e4 = square("e4");
    assert_eq!((e4.file(), e4.rank(), e4.index()), (4, 3, 28));
    assert_eq!(Square::at(4, 3), Some(e4));
    assert_eq!(Square::from_index(63), Some(square("h8")));
    assert_eq!(square("a1").to_string(), "a1");
    for name in ["", "e", "e0", "e9", "i1", "E4", "e4 ", "é1"] {
        assert_eq!(name.parse::<Square>(), Err(NoSuchSquare), "{name:?}");
    }
    assert_eq!(Square::at(8, 0), None);
    assert_eq!(Square::from_index(64), None);
}

#[test]
fn a_set_of_squares_goes_along_the_ranks() {
    let set = Squares::only(square("h8")) | Squares::only(square("b1")) | Squares::on_rank(1);
    let names: Vec<_> = set.into_iter().map(|square| square.to_string()).collect();
    assert_eq!(
        names,
        ["b1", "a2", "b2", "c2", "d2", "e2", "f2", "g2", "h2", "h8"]
    );
    assert_eq!(set.count(), 10);
    assert_eq!(set.first(), Some(square("b1")));
    assert_eq!(set.last(), Some(square("h8")));
    assert_eq!((set & Squares::DARK).count(), 5);
    assert_eq!(set.without(Squares::on_rank(1)).count(), 2);
    assert_eq!(set & !set, Squares::NONE);
    assert_eq!(Squares::NONE.first(), None);
}

#[test]
fn a_board_keeps_one_piece_on_each_square() {
    let mut board = Board::empty();
    for (index, piece) in (0..).zip(Piece::ALL) {
        board.put(Square::at(index, 0).unwrap(), Color::White, piece);
        board.put(Square::at(index, 7).unwrap(), Color::Black, piece);
    }
    assert_eq!(board.to_string(), "pnbrqk2/8/8/8/8/8/8/PNBRQK2");

    board.put(square("a1"), Color::Black, Piece::Queen);
    assert_eq!(board.at(square("a1")), Some((Color::Black, Piece::Queen)));
    assert_eq!(board.all(Piece::Pawn), Squares::only(square("a8")));
    assert_eq!(board.pieces(Color::Black, Piece::Queen).count(), 2);
    assert_eq!(board.of(Color::White).count(), 5);

    board.clear(square("a1"));
    assert_eq!(board.at(square("a1")), None);
    assert_eq!(board.to_string(), "pnbrqk2/8/8/8/8/8/8/1NBRQK2");
    assert_eq!(board.mirrored().to_string(), "1nbrqk2/8/8/8/8/8/8/PNBRQK2");
}

#[test]
fn a_board_reads_eight_ranks_of_eight_squares() {
    let read = |text: &str| text.parse::<Board>().map(|board| board.to_string());
    assert_eq!(read("8/8/8/8/8/8/8/Kk6").unwrap(), "8/8/8/8/8/8/8/Kk6");
    assert_eq!(read("8/8/8/8/8/8/8/K~k~42").unwrap(), "8/8/8/8/8/8/8/Kk6");
    for text in [
        "",
        "8/8/8/8/8/8/8",
        "8/8/8/8/8/8/8/8/8",
        "8/8/8/8/8/8/8/9",
        "8/8/8/8/8/8/8/80",
        "8/8/8/8/8/8/8/7",
        "8/8/8/8/8/8/8/8K",
        "8/8/8/8/8/8/8/7x",
        "8/8/8/8/8/8/8/~8",
    ] {
        assert_eq!(read(text), Err(UnreadableBoard), "{text:?}");
    }
}

#[test]
fn a_game_starts_from_the_usual_position() {
    assert_eq!(WrittenPosition::start().to_string(), START);
    assert_eq!(written(START), WrittenPosition::start());

    let start = position(START);
    assert_eq!(start.turn(), Color::White);
    assert_eq!(start.castling_rules(), CastlingRules::Standard);
    assert_eq!(start.castling_rooks(), start.board().all(Piece::Rook));
    assert_eq!((start.halfmoves(), start.fullmoves().get()), (0, 1));
    assert!(!start.in_check());
}

#[test]
fn a_fen_can_leave_out_its_last_fields() {
    let kings = "4k3/8/8/8/8/8/8/4K3";
    for (text, read) in [
        ("", " w - - 0 1"),
        (" b", " b - - 0 1"),
        (" b -", " b - - 0 1"),
        (" b - -", " b - - 0 1"),
        (" b - - 5", " b - - 5 1"),
        (" b - - 5 7", " b - - 5 7"),
        ("  b  -  -  05  07 ", " b - - 5 7"),
        ("_b_-_-_5_7", " b - - 5 7"),
        // There is no move 0, and larger counters end at the largest number.
        (" b - - 0 0", " b - - 0 1"),
        (" b - - 0 99999999999", " b - - 0 4294967295"),
        // Fields of Crazyhouse and Three-check.
        ("[Qp] b - - 5 7", " b - - 5 7"),
        ("/Qp b - - 5 7", " b - - 5 7"),
        (" b - - 3+2 5 7", " b - - 5 7"),
        (" b - - 5 7 +0+1", " b - - 5 7"),
    ] {
        let text = format!("{kings}{text}");
        assert_eq!(
            written(&text).to_string(),
            format!("{kings}{read}"),
            "{text}"
        );
    }
    for text in [
        " x - - 0 1",
        " B - - 0 1",
        " w x - 0 1",
        " w KQ- - 0 1",
        " w - e9 0 1",
        " w - E3 0 1",
        " w - - - 1",
        " w - - 0 +1",
        " w - - 0 1 x",
        " w - - 4+0 0 1",
        "[Qx] w - - 0 1",
        "\tw - - 0 1",
    ] {
        let text = format!("{kings}{text}");
        assert_eq!(
            text.parse::<WrittenPosition>(),
            Err(UnreadablePosition),
            "{text}"
        );
    }
    assert_eq!("".parse::<WrittenPosition>(), Err(UnreadablePosition));
}

#[test]
fn a_castling_right_names_a_rook() {
    for (fen, rooks, rules, letters) in [
        (START, "a1 h1 a8 h8", CastlingRules::Standard, "KQkq"),
        (
            "r3k2r/8/8/8/8/8/8/R3K2R w HAha - 0 1",
            "a1 h1 a8 h8",
            CastlingRules::Standard,
            "KQkq",
        ),
        (
            "4k3/8/8/8/8/8/8/R3K2R w Q - 0 1",
            "a1",
            CastlingRules::Standard,
            "Q",
        ),
        (
            "1r2k1r1/8/8/8/8/8/8/4K3 w kq - 0 1",
            "b8 g8",
            CastlingRules::Chess960,
            "kq",
        ),
        // `K` and `Q` mean the outermost rooks, so the inner ones need the letter of their file.
        (
            "4k3/8/8/8/8/8/8/RR2K1RR w KQ - 0 1",
            "a1 h1",
            CastlingRules::Standard,
            "KQ",
        ),
        (
            "4k3/8/8/8/8/8/8/RR2K1RR w GB - 0 1",
            "b1 g1",
            CastlingRules::Chess960,
            "GB",
        ),
        (
            "4k3/8/8/8/8/8/8/RK5R w KQ - 0 1",
            "a1 h1",
            CastlingRules::Chess960,
            "KQ",
        ),
        // One side castles as in ordinary chess and the other does not.
        (
            "r3k2r/8/8/8/8/8/8/R2K3R w KQkq - 0 1",
            "a1 h1 a8 h8",
            CastlingRules::Chess960,
            "KQkq",
        ),
    ] {
        let position = position(fen);
        let names: Vec<_> = position
            .castling_rooks()
            .into_iter()
            .map(|square| square.to_string())
            .collect();
        assert_eq!(names.join(" "), rooks, "{fen}");
        assert_eq!(position.castling_rules(), rules, "{fen}");
        let text = position.written().to_string();
        assert_eq!(text.split(' ').nth(2), Some(letters), "{fen}");
    }
    let three = "4k3/8/8/8/8/8/8/RR2K1RR w KQB - 0 1".parse::<WrittenPosition>();
    assert_eq!(three, Err(UnreadablePosition));
}

#[test]
fn a_position_that_nobody_can_play_names_its_faults() {
    for (fen, expected) in [
        ("8/8/8/8/8/8/8/8 w - - 0 1", vec![Fault::Kings]),
        ("8/8/8/8/8/8/8/K7 w - - 0 1", vec![Fault::Kings]),
        ("KK6/8/8/8/8/8/8/7k w - - 0 1", vec![Fault::Kings]),
        (
            "P3k3/8/8/8/8/8/8/4K3 w - - 0 1",
            vec![Fault::PawnOnLastRank],
        ),
        (
            "4k3/8/8/8/8/8/8/p3K3 w - - 0 1",
            vec![Fault::PawnOnLastRank],
        ),
        ("Kk6/8/8/8/8/8/8/8 w - - 0 1", vec![Fault::OpponentInCheck]),
        ("K6R/7k/8/8/8/8/8/8 w - - 0 1", vec![Fault::OpponentInCheck]),
        (
            "P3k2R/8/8/8/8/8/8/4K3 w - - 0 1",
            vec![Fault::PawnOnLastRank, Fault::OpponentInCheck],
        ),
        // Nine queens are possible, but not with a pawn that is still there.
        ("4k3/8/8/8/QQQQQQQQ/Q7/8/4K3 b - - 0 1", vec![]),
        (
            "4k3/8/8/8/QQQQQQQQ/Q7/P7/4K3 b - - 0 1",
            vec![Fault::TooManyPieces],
        ),
        (
            "4k3/8/8/8/P7/8/PPPPPPPP/4K3 w - - 0 1",
            vec![Fault::TooManyPieces],
        ),
        // The two bishops of the start stand on squares of different colors.
        ("4k3/8/8/8/8/3BB3/PPPPPPPP/4K3 w - - 0 1", vec![]),
        (
            "4k3/8/8/8/8/2B1B3/PPPPPPPP/4K3 w - - 0 1",
            vec![Fault::TooManyPieces],
        ),
    ] {
        assert_eq!(faults(fen), expected, "{fen}");
    }
}

#[test]
fn a_check_must_come_from_a_last_move() {
    let impossible = vec![Fault::ImpossibleCheck];
    for (fen, expected) in [
        // A rook or a bishop appeared behind the piece that moved.
        ("4k3/8/8/8/1b6/8/4r3/4K3 w - - 0 1", vec![]),
        ("4k3/8/8/8/8/5n2/8/r3K3 w - - 0 1", vec![]),
        // Three checks at once, two from opposite sides, and two without an open line.
        ("4k3/8/8/8/8/5n2/4r3/r3K3 w - - 0 1", impossible.clone()),
        ("4k3/8/8/8/8/8/8/r3K2r w - - 0 1", impossible.clone()),
        ("k7/7b/8/8/4K3/8/8/1b6 w - - 0 1", impossible.clone()),
        ("4k3/8/8/8/8/3n1n2/8/4K3 w - - 0 1", impossible.clone()),
        ("4k3/8/8/8/8/8/3p1p2/4K3 w - - 0 1", impossible.clone()),
        // The pawn that just went to e4 gives check, or opened the diagonal through e2.
        ("8/8/8/5k2/3pP3/8/8/4K3 b - e3 0 1", vec![]),
        ("8/8/k7/8/3pP3/8/8/4KB2 b - e3 0 1", vec![]),
        ("8/8/8/8/3pP3/1k6/8/3BK3 b - e3 0 1", impossible.clone()),
        ("5k2/8/8/8/3pP3/8/8/4KR2 b - e3 0 1", impossible.clone()),
        ("5k2/8/8/8/3pP3/8/8/4KR2 b - - 0 1", vec![]),
        // The pawn that just went to d4 opened the second rank. The queen on b6 would have given
        // check before that, because d4 was still empty.
        ("8/8/7K/8/3P4/8/2R2k2/8 b - d3 0 1", vec![]),
        ("8/8/1Q5K/8/3P4/8/2R2k2/8 b - d3 0 1", impossible.clone()),
    ] {
        assert_eq!(faults(fen), expected, "{fen}");
    }
}

#[test]
fn impossible_castling_rights_and_en_passant_squares_can_be_left_out() {
    let castling = Fault::CastlingRight;
    let en_passant = Fault::EnPassantSquare;
    for (fen, fault, corrected) in [
        // No rook, a king on another square, or no rights under the rules of ordinary chess.
        (
            "4k3/8/8/8/8/8/8/R3K2R w KQkq - 0 1",
            castling,
            "4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1",
        ),
        (
            "4k3/8/8/8/8/8/4K3/R6R w KQ - 0 1",
            castling,
            "4k3/8/8/8/8/8/4K3/R6R w - - 0 1",
        ),
        (
            "4k3/8/8/8/8/8/8/1R2K1R1 w KQ - 0 1",
            castling,
            "4k3/8/8/8/8/8/8/1R2K1R1 w - - 0 1",
        ),
        // The wrong side, no pawn, a piece on the way and the wrong rank.
        (
            "4k3/8/8/8/3pP3/8/8/4K3 w - e3 0 1",
            en_passant,
            "4k3/8/8/8/3pP3/8/8/4K3 w - - 0 1",
        ),
        (
            "4k3/8/8/8/3p4/8/8/4K3 b - e3 0 1",
            en_passant,
            "4k3/8/8/8/3p4/8/8/4K3 b - - 0 1",
        ),
        (
            "4k3/8/8/8/3pP3/8/4N3/4K3 b - e3 0 1",
            en_passant,
            "4k3/8/8/8/3pP3/8/4N3/4K3 b - - 0 1",
        ),
        (
            "2k5/8/8/2p5/8/8/8/4K3 w - c8 0 1",
            en_passant,
            "2k5/8/8/2p5/8/8/8/4K3 w - - 0 1",
        ),
    ] {
        let written = written(fen);
        let check = |forgiven: &[Fault]| written.check(CastlingRules::Standard, forgiven);
        assert_eq!(check(&[]).unwrap_err(), [fault], "{fen}");
        let position = check(&[castling, en_passant]).unwrap();
        assert_eq!(position.written().to_string(), corrected, "{fen}");
    }
    // The square stays in the position even where no pawn can capture.
    let quiet = "4k3/8/8/8/4P3/8/8/4K3 b - e3 0 1";
    assert_eq!(position(quiet).written().to_string(), quiet);
}

#[test]
fn a_forgiven_fault_leaves_the_position_as_it_is_written() {
    let rooks = written("4k3/8/8/8/8/8/PPPPPPPP/r2QKQ1r w - - 0 1");
    assert_eq!(
        rooks.check(CastlingRules::Standard, &[]).unwrap_err(),
        [Fault::TooManyPieces]
    );
    let rooks = written("4k3/8/8/8/8/8/PPPPPPPP/r3K2r w - - 0 1");
    let position = rooks.check(CastlingRules::Standard, &[Fault::ImpossibleCheck]);
    let position = position.unwrap();
    assert!(position.in_check());
    assert_eq!(position.written(), rooks);

    // Without two kings there is nothing to play, whatever is forgiven.
    let kings = written("8/8/8/8/8/8/8/K7 w - - 0 1");
    assert_eq!(
        kings
            .check(CastlingRules::Standard, &[Fault::Kings])
            .unwrap_err(),
        [Fault::Kings]
    );
}

#[test]
fn every_kind_of_piece_gives_check_along_its_own_way() {
    for (fen, in_check) in [
        ("4k3/8/8/8/8/8/4r3/4K3 w - - 0 1", true),
        ("4k3/4r3/8/8/8/8/4P3/4K3 w - - 0 1", false),
        ("4k3/8/8/8/8/8/8/r3K3 w - - 0 1", true),
        ("4k3/8/8/8/7b/8/8/4K3 w - - 0 1", true),
        ("4k3/8/8/8/7b/8/5P2/4K3 w - - 0 1", false),
        ("4k3/8/8/b7/8/8/8/4K3 w - - 0 1", true),
        ("4k3/8/8/8/4q3/8/8/4K3 w - - 0 1", true),
        ("4k3/8/8/8/8/8/6n1/4K3 w - - 0 1", true),
        ("4k3/8/8/8/8/8/3p4/4K3 w - - 0 1", true),
        ("4k3/8/8/8/8/8/4p3/4K3 w - - 0 1", false),
        ("4k3/3P4/8/8/8/8/8/4K3 b - - 0 1", true),
        ("4k3/8/3P4/8/8/8/8/4K3 b - - 0 1", false),
        ("8/7k/8/8/8/8/8/B5K1 b - - 0 1", false),
        ("7k/8/8/8/8/8/8/B5K1 b - - 0 1", true),
        ("k7/8/8/8/8/8/8/6KB b - - 0 1", true),
    ] {
        assert_eq!(position(fen).in_check(), in_check, "{fen}");
    }
}

/// The number of different games of this many halfmoves.
fn count_games(position: &ChessPosition, halfmoves: u32) -> usize {
    let moves = position.legal_moves();
    if halfmoves == 1 {
        return moves.len();
    }
    moves
        .into_iter()
        .map(|chess_move| count_games(&after(position, chess_move), halfmoves - 1))
        .sum()
}

fn after(position: &ChessPosition, chess_move: ChessMove) -> ChessPosition {
    let mut next = position.clone();
    next.play(chess_move);
    next
}

/// Plays moves that are given by their squares, like `e2e4`.
fn play(mut position: ChessPosition, moves: &str) -> ChessPosition {
    for squares in moves.split_whitespace() {
        let (from, to) = (square(&squares[..2]), square(&squares[2..]));
        position.play(position.legal_move(from, to, None).unwrap());
    }
    position
}

/// The squares that a piece can reach, in alphabetical order.
fn targets(fen: &str, from: &str) -> String {
    let mut names: Vec<_> = position(fen)
        .legal_moves()
        .into_iter()
        .filter(|chess_move| chess_move.from() == square(from))
        .map(|chess_move| chess_move.to().to_string())
        .collect();
    names.sort();
    names.join(" ")
}

#[test]
fn the_number_of_possible_games_is_the_published_one() {
    // The test positions of the Chess Programming Wiki. Together they hold every special move,
    // pins and all kinds of checks.
    for (fen, counts) in [
        (START, &[20, 400, 8902][..]),
        (
            "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
            &[48, 2039, 97862],
        ),
        (
            "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
            &[14, 191, 2812, 43238],
        ),
        (
            "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
            &[6, 264, 9467],
        ),
        (
            "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
            &[44, 1486, 62379],
        ),
        (
            "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
            &[46, 2079, 89890],
        ),
    ] {
        for (halfmoves, count) in (1..).zip(counts) {
            assert_eq!(count_games(&position(fen), halfmoves), *count, "{fen}");
        }
    }
}

#[test]
fn the_number_of_possible_games_of_chess960_is_the_published_one() {
    for (fen, counts) in [
        (
            "bqnb1rkr/pp3ppp/3ppn2/2p5/5P2/P2P4/NPP1P1PP/BQ1BNRKR w HFhf - 2 9",
            [21, 528, 12189],
        ),
        (
            "2nnrbkr/p1qppppp/8/1ppb4/6PP/3PP3/PPP2P2/BQNNRBKR w HEhe - 1 9",
            [21, 807, 18002],
        ),
        (
            "b1q1rrkb/pppppppp/3nn3/8/P7/1PPP4/4PPPP/BQNNRKRB w GE - 1 9",
            [20, 479, 10471],
        ),
        (
            "qbbnnrkr/2pp2pp/p7/1p2pp2/8/P3PP2/1PPP1KPP/QBBNNR1R w hf - 0 9",
            [22, 593, 13440],
        ),
        (
            "1nbbnrkr/p1p1ppp1/3p4/1p3P1p/3Pq2P/8/PPP1P1P1/QNBBNRKR w HFhf - 0 9",
            [28, 1120, 31058],
        ),
    ] {
        for (halfmoves, count) in (1..).zip(counts) {
            assert_eq!(count_games(&position(fen), halfmoves), count, "{fen}");
        }
    }
}

#[test]
fn a_piece_that_shields_its_king_stays_on_the_line() {
    let pinned = "4r2k/8/8/b7/8/2N5/4R3/4K3 w - - 0 1";
    assert_eq!(targets(pinned, "c3"), "");
    assert_eq!(targets(pinned, "e2"), "e3 e4 e5 e6 e7 e8");
    // The king cannot step back along the line of the rook.
    let checked = "4r2k/8/8/8/8/4K3/8/3N4 w - - 0 1";
    assert_eq!(targets(checked, "e3"), "d2 d3 d4 f2 f3 f4");
    assert_eq!(targets(checked, "d1"), "");
    // A piece ends a check by a capture or in between.
    assert_eq!(targets("4r2k/8/8/8/2B5/8/8/4K3 w - - 0 1", "c4"), "e2 e6");
    assert_eq!(targets("7k/8/8/8/2B5/5n2/8/4K3 w - - 0 1", "c4"), "");
}

#[test]
fn a_pawn_captures_another_one_that_has_just_passed_it() {
    let mut position = play(position(START), "e2e4 a7a6 e4e5 d7d5");
    assert_eq!(position.en_passant(), Some(square("d6")));
    let capture = position
        .legal_move(square("e5"), square("d6"), None)
        .unwrap();
    assert!(capture.is_en_passant());
    assert_eq!(capture.captured(), Some(Piece::Pawn));
    position.play(capture);
    assert_eq!(
        position.fen(),
        "rnbqkbnr/1pp1pppp/p2P4/8/8/8/PPPP1PPP/RNBQKBNR b KQkq - 0 3"
    );

    let missed = play(
        play(self::position(START), "e2e4 a7a6 e4e5 d7d5"),
        "a2a3 a6a5",
    );
    assert_eq!(targets(&missed.fen(), "e5"), "e6");

    // Both pawns leave the fourth rank at once, which would open it for the rook.
    let open_rank = "8/8/8/8/k2pP2R/8/8/4K3 b - e3 0 1";
    assert_eq!(targets(open_rank, "d4"), "d3");
    // The capture can end a check by the pawn.
    assert_eq!(targets("8/8/8/5k2/3pP3/8/8/4K3 b - e3 0 1", "d4"), "e3");
}

#[test]
fn a_pawn_becomes_one_of_four_pieces() {
    let position = position("3r3k/2P5/8/8/8/8/8/K7 w - - 0 1");
    let mut found: Vec<_> = position
        .legal_moves()
        .into_iter()
        .filter_map(|chess_move| Some((chess_move.to().to_string(), chess_move.promotion()?)))
        .collect();
    found.sort_by_key(|(target, piece)| (target.clone(), piece.letter()));
    let four = [Piece::Bishop, Piece::Knight, Piece::Queen, Piece::Rook];
    let expected: Vec<_> = ["c8", "d8"]
        .into_iter()
        .flat_map(|target| four.map(|piece| (target.to_owned(), piece)))
        .collect();
    assert_eq!(found, expected);

    let (from, to) = (square("c7"), square("d8"));
    for refused in [None, Some(Piece::King), Some(Piece::Pawn)] {
        assert_eq!(position.legal_move(from, to, refused), None);
    }
    let promotion = position.legal_move(from, to, Some(Piece::Knight)).unwrap();
    assert_eq!(promotion.piece(), Piece::Pawn);
    assert_eq!(promotion.captured(), Some(Piece::Rook));
    assert_eq!(
        after(&position, promotion).fen(),
        "3N3k/8/8/8/8/8/8/K7 b - - 0 1"
    );
    let king = position.legal_move(square("a1"), square("a2"), Some(Piece::Queen));
    assert_eq!(king, None);
}

#[test]
fn castling_needs_a_free_and_safe_way() {
    let castles = |fen: &str| {
        let position = position(fen);
        let mut wings: Vec<_> = position
            .legal_moves()
            .into_iter()
            .filter_map(ChessMove::castling)
            .map(|wing| match wing {
                Wing::KingSide => "short",
                Wing::QueenSide => "long",
            })
            .collect();
        wings.sort_unstable();
        wings.join(" ")
    };
    assert_eq!(castles("4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1"), "long short");
    assert_eq!(castles("4k3/8/8/8/8/8/8/R3K2R w K - 0 1"), "short");
    // Something stands in the way, even if only the rook has to pass it.
    assert_eq!(castles("4k3/8/8/8/8/8/8/RN2K1NR w KQ - 0 1"), "");
    // The king is in check, or a square of its way is attacked.
    assert_eq!(castles("4k3/8/8/8/4r3/8/8/R3K2R w KQ - 0 1"), "");
    assert_eq!(castles("4k3/8/8/8/3r1r2/8/8/R3K2R w KQ - 0 1"), "");
    assert_eq!(castles("4k3/8/8/8/2r3r1/8/8/R3K2R w KQ - 0 1"), "");
    // The rook may be attacked, and so may the b-file that only it crosses.
    assert_eq!(castles("4k3/8/8/8/1r5r/8/8/R3K2R w KQ - 0 1"), "long short");
    // The king stays on c1, but its rook uncovers the one on a1.
    assert_eq!(castles("4k3/8/8/8/8/8/8/rRK5 w B - 0 1"), "");
    assert_eq!(castles("4k3/8/8/8/8/8/r7/1RK5 w B - 0 1"), "long");
}

#[test]
fn castling_moves_the_king_and_the_rook() {
    let both = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 3 10";
    for (moves, fen) in [
        ("e1g1", "r3k2r/8/8/8/8/8/8/R4RK1 b kq - 4 10"),
        ("e1h1", "r3k2r/8/8/8/8/8/8/R4RK1 b kq - 4 10"),
        ("e1c1", "r3k2r/8/8/8/8/8/8/2KR3R b kq - 4 10"),
        ("e1a1 e8g8", "r4rk1/8/8/8/8/8/8/2KR3R w - - 5 11"),
        // The rights end with the first move of a king or a rook and with a captured rook.
        ("e1e2", "r3k2r/8/8/8/8/8/4K3/R6R b kq - 4 10"),
        ("a1b1", "r3k2r/8/8/8/8/8/8/1R2K2R b Kkq - 4 10"),
        ("h1h8", "r3k2R/8/8/8/8/8/8/R3K3 b Qq - 0 10"),
    ] {
        assert_eq!(play(position(both), moves).fen(), fen, "{moves}");
    }

    // In Chess960 the king names the rook. It can stay where it is or go only one square.
    for (fen, moves, after) in [
        (
            "4k3/8/8/8/8/8/8/1RK3R1 w GB - 0 1",
            "c1b1",
            "4k3/8/8/8/8/8/8/2KR2R1 b - - 1 1",
        ),
        (
            "4k3/8/8/8/8/8/8/R4KR1 w GA - 0 1",
            "f1g1",
            "4k3/8/8/8/8/8/8/R4RK1 b - - 1 1",
        ),
        (
            "4k3/8/8/8/8/8/8/RK5R w HA - 0 1",
            "b1h1",
            "4k3/8/8/8/8/8/8/R4RK1 b - - 1 1",
        ),
        // A king that goes two squares names the wing here as well.
        (
            "4k3/8/8/8/8/8/8/1R2K3 w B - 0 1",
            "e1c1",
            "4k3/8/8/8/8/8/8/2KR4 b - - 1 1",
        ),
    ] {
        assert_eq!(play(position(fen), moves).fen(), after);
    }
    let castling = position("4k3/8/8/8/8/8/8/RK5R w HA - 0 1");
    let castling = castling
        .legal_move(square("b1"), square("h1"), None)
        .unwrap();
    assert_eq!(castling.to(), square("h1"));
    assert_eq!(castling.king_target(), Some(square("g1")));
    assert_eq!(castling.captured(), None);
}

#[test]
fn moves_and_passes_advance_the_counters() {
    let opened = play(ChessPosition::default(), "e2e4 e7e5 g1f3");
    assert_eq!((opened.halfmoves(), opened.fullmoves().get()), (1, 2));

    let passed = play(ChessPosition::default(), "e2e4").passed().unwrap();
    assert_eq!(
        passed.written().to_string(),
        "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 1 2"
    );
    // Nobody passes in check.
    assert_eq!(position("4k3/8/8/8/8/8/4r3/4K3 w - - 0 1").passed(), None);
}

#[test]
fn a_game_can_end_with_its_position() {
    for (fen, checkmate, stalemate, insufficient) in [
        (START, false, false, false),
        (
            "rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3",
            true,
            false,
            false,
        ),
        ("7k/5Q2/8/8/8/8/8/K7 b - - 0 1", false, true, false),
        // The capture en passant is the only move.
        ("k7/2Q5/8/8/3pP3/3N4/8/4K3 b - e3 0 1", false, false, false),
        ("k7/2Q5/8/8/3pP3/3N4/8/4K3 b - - 0 1", false, true, false),
        ("4k3/8/8/8/8/8/8/4K3 w - - 0 1", false, false, true),
        ("4k3/8/8/8/8/8/8/4KN2 w - - 0 1", false, false, true),
        ("4k3/8/8/8/8/8/8/3NKN2 w - - 0 1", false, false, false),
        ("4kn2/8/8/8/8/8/8/4KN2 w - - 0 1", false, false, false),
        ("4k3/8/8/8/8/8/8/4KB2 w - - 0 1", false, false, true),
        // Bishops mate only if they stand on squares of both colors.
        ("4kb2/8/8/8/8/8/8/2B1K3 w - - 0 1", false, false, true),
        ("4kb2/8/8/8/8/8/8/4KB2 w - - 0 1", false, false, false),
        ("4kb2/8/8/8/8/8/8/4KN2 w - - 0 1", false, false, false),
        ("4k3/8/8/8/8/8/P7/4K3 w - - 0 1", false, false, false),
    ] {
        let position = position(fen);
        assert_eq!(position.is_checkmate(), checkmate, "{fen}");
        assert_eq!(position.is_stalemate(), stalemate, "{fen}");
        assert_eq!(position.is_insufficient_material(), insufficient, "{fen}");
    }
}

#[test]
fn positions_are_equal_if_the_same_moves_are_legal() {
    let known: HashSet<_> = [position("4k3/8/8/8/3pP3/8/8/4K2R b K - 0 1")].into();
    for (fen, same) in [
        ("4k3/8/8/8/3pP3/8/8/4K2R b K - 7 20", true),
        ("4k3/8/8/8/3pP3/8/8/4K2R w K - 0 1", false),
        ("4k3/8/8/8/3pP3/8/8/4K2R b - - 0 1", false),
        ("4k3/8/8/8/3pP3/8/8/4K1R1 b - - 0 1", false),
        // The pawn on d4 can capture.
        ("4k3/8/8/8/3pP3/8/8/4K2R b K e3 0 1", false),
    ] {
        assert_eq!(known.contains(&position(fen)), same, "{fen}");
    }

    // No pawn can capture on e3, so the double step makes no difference.
    let passed = position("4k3/8/8/8/4P3/8/8/4K3 b - e3 0 1");
    let quiet = position("4k3/8/8/8/4P3/8/8/4K3 b - - 0 1");
    assert_eq!(passed, quiet);
    assert_eq!(passed.fen(), "4k3/8/8/8/4P3/8/8/4K3 b - - 0 1");

    // The rules of Chess960 change nothing that can happen here.
    let written = written(START);
    let shuffled = written.check(CastlingRules::Chess960, &[]).unwrap();
    assert_eq!(shuffled, ChessPosition::default());
}

/// The legal move that somebody wrote, as its two squares and what a pawn becomes.
fn meant(fen: &str, text: &str) -> Result<String, MoveMismatch> {
    let chess_move = text
        .parse::<WrittenMove>()
        .unwrap()
        .to_move(&position(fen))?;
    let promotion = chess_move.promotion().map(|piece| format!("={piece:?}"));
    Ok(format!(
        "{}{}{}",
        chess_move.from(),
        chess_move.to(),
        promotion.unwrap_or_default()
    ))
}

#[test]
fn a_move_is_written_as_short_as_it_can_be() {
    for (fen, from, to, promotion, expected) in [
        (START, "e2", "e4", None, "e4"),
        (START, "g1", "f3", None, "Nf3"),
        // A file, a rank or both tell two pieces apart.
        ("4k3/8/8/8/8/8/4K3/R6R w - - 0 1", "a1", "d1", None, "Rad1"),
        ("4k3/8/8/R7/8/8/8/R3K3 w - - 0 1", "a1", "a3", None, "R1a3"),
        ("6k1/8/8/8/Q6Q/8/8/K6Q w - - 0 1", "h4", "d4", None, "Qhd4"),
        (
            "6k1/8/8/8/4Q2Q/8/8/K6Q w - - 0 1",
            "h4",
            "e1",
            None,
            "Qh4e1",
        ),
        // The knight on c3 is pinned.
        (
            "4k3/8/8/8/1b6/2N5/8/4K1N1 w - - 0 1",
            "g1",
            "e2",
            None,
            "Ne2",
        ),
        (
            "4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1",
            "e4",
            "d5",
            None,
            "exd5",
        ),
        (
            "4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1",
            "e5",
            "d6",
            None,
            "exd6",
        ),
        (
            "3r3k/4P3/8/8/8/8/8/4K3 w - - 0 1",
            "e7",
            "d8",
            Some(Piece::Queen),
            "exd8=Q+",
        ),
        (
            "8/4P3/8/8/8/8/8/k3K3 w - - 0 1",
            "e7",
            "e8",
            Some(Piece::Knight),
            "e8=N",
        ),
        ("4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1", "e1", "h1", None, "O-O"),
        (
            "3k4/8/8/8/8/8/8/R3K2R w KQ - 0 1",
            "e1",
            "a1",
            None,
            "O-O-O+",
        ),
        (
            "6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1",
            "a1",
            "a8",
            None,
            "Ra8#",
        ),
    ] {
        let position = position(fen);
        let chess_move = position.legal_move(square(from), square(to), promotion);
        let notation = chess_move.map(|chess_move| position.notation(chess_move));
        assert_eq!(notation.unwrap_or_default(), expected, "{fen}");
    }
}

#[test]
fn a_written_move_names_a_legal_move() {
    let rooks = "4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1";
    let promotion = "3r3k/4P3/8/8/8/8/8/4K3 w - - 0 1";
    for (fen, text, expected) in [
        (START, "e4", Ok("e2e4")),
        (START, "Pe4", Ok("e2e4")),
        (START, "e2e4", Ok("e2e4")),
        (START, "Ng1f3", Ok("g1f3")),
        (START, "e5", Err(MoveMismatch::Illegal)),
        (START, "Nd2", Err(MoveMismatch::Illegal)),
        (START, "Nxf3", Err(MoveMismatch::Illegal)),
        (START, "--", Err(MoveMismatch::Illegal)),
        (rooks, "Rd1", Ok("a1d1")),
        (rooks, "Rf1", Ok("h1f1")),
        (rooks, "O-O", Ok("e1h1")),
        (rooks, "O-O-O", Ok("e1a1")),
        // Only castling notation castles.
        (rooks, "Kg1", Err(MoveMismatch::Illegal)),
        (promotion, "exd8=Q+", Ok("e7d8=Queen")),
        (promotion, "e8=n", Ok("e7e8=Knight")),
        (promotion, "ed8=Q", Err(MoveMismatch::Illegal)),
        (promotion, "e8", Err(MoveMismatch::Illegal)),
        (promotion, "e8=K", Err(MoveMismatch::Illegal)),
        (
            "4k3/8/8/8/8/8/4K3/R6R w - - 0 1",
            "Rd1",
            Err(MoveMismatch::Ambiguous),
        ),
        // A pinned knight can't be meant.
        ("4k3/8/8/8/1b6/2N5/8/4K1N1 w - - 0 1", "Ne2", Ok("g1e2")),
    ] {
        assert_eq!(
            meant(fen, text).as_deref(),
            expected.as_deref(),
            "{text} in {fen}"
        );
    }
}

#[test]
fn notation_says_what_is_written_and_no_more() {
    assert_eq!(
        "Ng1xf3+".parse(),
        Ok(WrittenMove::Piece(PieceMove {
            piece: Piece::Knight,
            from_file: Some(6),
            from_rank: Some(0),
            captures: true,
            to: square("f3"),
            promotion: None,
        }))
    );
    assert_eq!("O-O#".parse(), Ok(WrittenMove::Castling(Wing::KingSide)));
    assert_eq!("Z0".parse(), Ok(WrittenMove::Pass));
    for (text, written_back) in [
        ("e4", "e4"),
        ("Pe4", "e4"),
        ("N1f3+", "N1f3"),
        ("exd8=q#", "exd8=Q"),
        ("O-O-O", "O-O-O"),
        ("Z0", "--"),
    ] {
        let written: WrittenMove = text.parse().unwrap();
        assert_eq!(written.to_string(), written_back);
    }
    for text in [
        "", "e", "e9", "i4", "nf3", "exd", "e2-e4", "Nxxf3", "Nfgf3", "e8Q", "e8=", "e8=X", "0-0",
        "o-o", "O-O-O-O", "e4!", "e4++", "e4 ", " e4", "N@f3", "é4", "+",
    ] {
        assert_eq!(text.parse::<WrittenMove>(), Err(UnreadableMove), "{text:?}");
    }
}

#[test]
fn an_engine_names_a_move_by_its_squares() {
    let fen = "4k3/P7/8/8/8/8/8/R3K2R w KQ - 0 1";
    let standard = position(fen);
    let shuffled = written(fen).check(CastlingRules::Chess960, &[]).unwrap();
    for (text, ordinary, chess960) in [
        ("e1e2", "e1e2", "e1e2"),
        ("a7a8q", "a7a8q", "a7a8q"),
        ("a7a8N", "a7a8n", "a7a8n"),
        // A king may castle onto its new square or onto its rook.
        ("e1g1", "e1g1", "e1h1"),
        ("e1h1", "e1g1", "e1h1"),
        ("e1c1", "e1c1", "e1a1"),
        ("e1a1", "e1c1", "e1a1"),
    ] {
        let coordinates: Coordinates = text.parse().unwrap();
        for (position, expected) in [(&standard, ordinary), (&shuffled, chess960)] {
            let chess_move = coordinates.to_move(position).unwrap();
            assert_eq!(
                Coordinates::of(chess_move, position.castling_rules()).to_string(),
                expected
            );
        }
    }
    for text in ["a7a8", "a7a8k", "e1e3", "a8a7", "0000"] {
        let coordinates: Coordinates = text.parse().unwrap();
        assert_eq!(coordinates.to_move(&standard), None, "{text}");
    }
    assert_eq!("0000".parse(), Ok(Coordinates::Pass));
    assert_eq!(Coordinates::Pass.to_string(), "0000");
    for text in [
        "", "e2", "e2e", "e2e9", "e7e8x", "e7e8qq", "O-O", "E2E4", "eé1", "000",
    ] {
        assert_eq!(text.parse::<Coordinates>(), Err(UnreadableMove), "{text:?}");
    }
}
