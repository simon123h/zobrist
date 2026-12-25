//! Editing and navigating a game through board moves and PGN.

use std::io;

use shakmaty::Square::{
    self, A1, A7, A8, B1, C1, C2, C3, C4, C5, C7, D1, D2, D4, D5, D7, E1, E2, E3, E4, E5, E7, F3,
    G1, H1, H5,
};
use shakmaty::fen::Fen;
use shakmaty::uci::UciMove;
use shakmaty::{CastlingMode, Chess, Color, EnPassantMode, KnownOutcome, Outcome, Position, Role};
use zobrist_core::comment::Evaluation;
use zobrist_core::editor::{
    AnnotationError, EditVariationError, EditableTag, GameEditor, InsertGameError, MoveSymbol,
    NoSuchPlace, Place, PlayError, PositionSymbol, TagError,
};
use zobrist_core::ending::Ending;
use zobrist_core::game::{Game, MAX_VARIATION_DEPTH, Tag};
use zobrist_core::openings::Opening;
use zobrist_core::pgn::{self, Entry};
use zobrist_core::shapes::Color::{self as ShapeColor, Green, Red};
use zobrist_core::shapes::{Arrow, ColoredSquare, Shapes};

fn read_games(source: &[u8]) -> io::Result<Vec<Game>> {
    let mut games = Vec::new();
    pgn::read_games(source, |entry| {
        if let Entry::Game { game, problem, .. } = entry {
            assert_eq!(problem, None);
            games.push(*game);
        }
    })?;
    Ok(games)
}

fn open(text: &str) -> io::Result<GameEditor> {
    let [game] = read_games(text.as_bytes())?
        .try_into()
        .map_err(|_| io::Error::other("expected one game"))?;
    Ok(GameEditor::new(game))
}

fn assert_state(editor: &GameEditor, choices: &[usize], expected: &str) -> io::Result<()> {
    assert_eq!(editor.place(), &Place(choices.to_vec()));
    let mut bytes = Vec::new();
    pgn::write_game(editor.game(), &mut bytes)?;
    assert_eq!(std::str::from_utf8(&bytes), Ok(expected));
    Ok(())
}

fn start_position(fen: &str) -> io::Result<Chess> {
    fen.parse::<Fen>()
        .map_err(io::Error::other)?
        .into_position(CastlingMode::Standard)
        .map_err(io::Error::other)
}

#[test]
fn resetting_the_start_position_replaces_the_moves_and_undo_restores_them() -> io::Result<()> {
    let original = "[White \"Alpha\"]\n\n1. e4 e5 *\n";
    let mut editor = open(original)?;
    editor.go_to(Place(vec![0, 0])).unwrap();
    let previous = editor.position().clone();
    let fen = "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1";
    let tags = format!("[White \"Alpha\"]\n[SetUp \"1\"]\n[FEN \"{fen}\"]\n\n");
    editor.set_start_position(start_position(fen)?).unwrap();
    assert_state(&editor, &[], &format!("{tags}*\n"))?;
    assert_eq!(
        Fen::from_position(editor.position(), EnPassantMode::Always).to_string(),
        fen
    );
    assert!(editor.undo());
    assert_state(&editor, &[0, 0], original)?;
    assert_eq!(editor.position(), &previous);
    assert!(editor.redo());
    assert_state(&editor, &[], &format!("{tags}*\n"))?;
    editor.play(E2, E4, None).unwrap();
    assert_state(&editor, &[0], &format!("{tags}1. e4 *\n"))?;
    editor.set_start_position(Chess::default()).unwrap();
    assert_state(&editor, &[], "[White \"Alpha\"]\n\n*\n")?;
    assert_eq!(editor.position(), &Chess::default());
    Ok(())
}

#[test]
fn setting_the_start_keeps_fullmove_numbers_and_en_passant_targets() -> io::Result<()> {
    let mut editor = open("*")?;
    let fen = "4k3/4p3/8/8/8/8/8/4K3 b - - 0 12";
    editor.set_start_position(start_position(fen)?).unwrap();
    editor.play(E7, E5, None).unwrap();
    assert_state(
        &editor,
        &[0],
        &format!("[SetUp \"1\"]\n[FEN \"{fen}\"]\n\n12... e5 *\n"),
    )?;

    for fen in [
        "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 4 12",
        "4k3/8/8/8/4P3/8/8/4K3 b - e3 0 1",
    ] {
        editor.set_start_position(start_position(fen)?).unwrap();
        assert_state(
            &editor,
            &[],
            &format!("[SetUp \"1\"]\n[FEN \"{fen}\"]\n\n*\n"),
        )?;
    }
    Ok(())
}

#[test]
fn resetting_the_start_clears_annotations_and_updates_an_existing_result_in_place() -> io::Result<()>
{
    let original = "[White \"A\"]\n[FEN \"4k3/8/8/8/8/8/4P3/4K3 w - - 0 1\"]\n[Result \"1-0\"]\n[SetUp \"1\"]\n[Annotator \"N\"]\n[Result \"1-0\"]\n\n{Plan [%csl Gd4]} 1-0\n";
    let mut editor = open(original)?;
    let fen = "4k3/4p3/8/8/8/8/8/4K3 b - - 0 12";
    editor.set_start_position(start_position(fen)?).unwrap();
    assert_state(
        &editor,
        &[],
        &format!(
            "[White \"A\"]\n[Result \"*\"]\n[Annotator \"N\"]\n[SetUp \"1\"]\n[FEN \"{fen}\"]\n\n*\n"
        ),
    )?;
    assert!(editor.undo());
    assert_state(&editor, &[], original)
}

#[test]
fn a_forgotten_change_leaves_no_trace() -> io::Result<()> {
    let original = "1. e4 *\n";
    let mut editor = GameEditor::counting_from(open(original)?.into_game(), 7);
    assert!(!editor.forget_last_change());
    assert!(editor.forward());
    editor.set_comment("Best by test").unwrap();
    assert_eq!(editor.edit_revision(), 8);
    assert!(editor.forget_last_change());
    assert_state(&editor, &[0], original)?;
    assert_eq!(editor.edit_revision(), 7);
    assert!(!editor.can_undo());
    assert!(!editor.can_redo());
    Ok(())
}

#[test]
fn refuses_a_setup_edit_that_would_split_the_game_on_export() -> io::Result<()> {
    let original = "[SetUp \"1\"]\n[Annotator \"A\"]\n[Annotator \"B\"]\n\n1. e4 *\n";
    let mut editor = open(original)?;
    assert!(editor.forward());
    assert_eq!(
        editor.set_start_position(Chess::default()),
        Err(TagError::RepeatedFirstTag)
    );
    assert_state(&editor, &[0], original)?;
    assert!(!editor.can_undo());
    Ok(())
}

#[test]
fn plays_the_game_and_its_variations_one_board_move_at_a_time() -> io::Result<()> {
    let mut editor = open("*")?;
    assert_state(&editor, &[], "*\n")?;
    editor.play(E2, E4, None).unwrap();
    assert_state(&editor, &[0], "1. e4 *\n")?;
    editor.play(E7, E5, None).unwrap();
    assert_state(&editor, &[0, 0], "1. e4 e5 *\n")?;
    editor.play(G1, F3, None).unwrap();
    let main = "1. e4 e5 2. Nf3 *\n";
    assert_state(&editor, &[0, 0, 0], main)?;

    editor.back();
    assert_state(&editor, &[0, 0], main)?;
    editor.back();
    assert_state(&editor, &[0], main)?;
    editor.play(C7, C5, None).unwrap();
    assert_state(&editor, &[0, 1], "1. e4 e5 (1... c5) 2. Nf3 *\n")?;
    editor.play(G1, F3, None).unwrap();
    let sicilian = "1. e4 e5 (1... c5 2. Nf3) 2. Nf3 *\n";
    assert_state(&editor, &[0, 1, 0], sicilian)?;
    editor.back();
    assert_state(&editor, &[0, 1], sicilian)?;
    editor.play(B1, C3, None).unwrap();
    let nested = "1. e4 e5 (1... c5 2. Nf3 (2. Nc3)) 2. Nf3 *\n";
    assert_state(&editor, &[0, 1, 1], nested)?;

    editor.go_to(Place::default()).unwrap();
    assert_state(&editor, &[], nested)?;
    editor.play(E2, E4, None).unwrap();
    assert_state(&editor, &[0], nested)?;
    editor.play(C7, C5, None).unwrap();
    assert_state(&editor, &[0, 1], nested)?;
    editor.go_to(Place::default()).unwrap();
    assert_state(&editor, &[], nested)?;
    editor.play(D2, D4, None).unwrap();
    assert_state(
        &editor,
        &[1],
        "1. e4 (1. d4) 1... e5 (1... c5 2. Nf3 (2. Nc3)) 2. Nf3 *\n",
    )?;
    Ok(())
}

fn uci_line(moves: &str) -> io::Result<Vec<UciMove>> {
    moves
        .split_whitespace()
        .map(|text| text.parse().map_err(io::Error::other))
        .collect()
}

#[test]
fn adding_a_line_reuses_shared_moves_and_has_one_undo_at_the_original_position() -> io::Result<()> {
    let before = "1. e4 e5 2. Nf3 *\n";
    let after = "1. e4 e5 (1... c5 2. Nf3) 2. Nf3 *\n";
    let line = uci_line("e2e4 c7c5 g1f3")?;
    let mut editor = open(before)?;
    assert_eq!(editor.add_variation(&line), Ok(true));
    assert_eq!(editor.add_variation(&line), Ok(false));
    assert_state(&editor, &[], after)?;
    assert_eq!(editor.position(), &Chess::default());
    assert!(editor.undo());
    assert_state(&editor, &[], before)?;
    assert!(!editor.can_undo());
    assert!(editor.redo());
    assert_state(&editor, &[], after)
}

#[test]
fn adding_a_line_extends_an_annotated_variation_and_keeps_the_board_at_its_origin() -> io::Result<()>
{
    let before = "1. e4 e5 (1... c5 {Sharp}) 2. Nf3 *\n";
    let after = "1. e4 e5 (1... c5 {Sharp} 2. Nf3 d6) 2. Nf3 *\n";
    let mut editor = open(before)?;
    editor.go_to(Place(vec![0])).unwrap();
    let position = editor.position().clone();
    assert_eq!(editor.add_variation(&uci_line("c7c5 g1f3 d7d6")?), Ok(true));
    assert_eq!(editor.position(), &position);
    assert_state(&editor, &[0], after)?;
    assert!(editor.undo());
    assert_state(&editor, &[0], before)
}

fn game(tags: &str, moves: &str) -> io::Result<Game> {
    Ok(open(&format!("{tags}\n\n{moves}\n"))?.into_game())
}

#[test]
fn an_inserted_game_shares_known_moves_and_ends_with_its_citation() -> io::Result<()> {
    let before = "1. e4 c5 2. Nf3 *\n";
    let after = "1. e4 c5 (1... e5 2. Nf3 {Ada – Ben, Harbor Open, 1990.05.01, 1-0}) 2. Nf3 *\n";
    let inserted = game(
        "[Event \"Harbor Open\"]\n[Date \"1990.05.01\"]\n[White \"Ada\"]\n[Black \"Ben\"]\n[Result \"1-0\"]",
        "1. e4 $1 {Best} e5 (1... c5) 2. Nf3 1-0",
    )?;
    let mut editor = open(before)?;
    editor.go_to(Place(vec![0, 0])).unwrap();
    let position = editor.position().clone();
    assert_eq!(editor.insert_game(&inserted), Ok(Some(Place(vec![0]))));
    assert_eq!(editor.position(), &position);
    assert_state(&editor, &[0, 0], after)?;
    assert_eq!(editor.insert_game(&inserted), Ok(None));
    assert_state(&editor, &[0, 0], after)?;
    assert!(editor.undo());
    assert_state(&editor, &[0, 0], before)?;
    assert!(!editor.can_undo());
    Ok(())
}

#[test]
fn an_inserted_game_goes_on_from_the_board_that_it_reaches_in_another_order() -> io::Result<()> {
    let mut editor = open("1. Nf3 Nf6 2. g3 g6 3. Bg2 *\n")?;
    editor.go_to(Place(vec![0; 4])).unwrap();
    let inserted = game("", "1. g3 Nf6 2. Nf3 g6 3. d4 d5 *")?;
    assert_eq!(editor.insert_game(&inserted), Ok(Some(Place(vec![0; 4]))));
    assert_state(
        &editor,
        &[0; 4],
        "1. Nf3 Nf6 2. g3 g6 3. Bg2 (3. d4 d5) *\n",
    )
}

#[test]
fn a_cited_game_is_named_once_at_the_current_place() -> io::Result<()> {
    let cited = game("[White \"Ada\"]\n[Black \"Ben\"]\n", "1. d4 *")?;
    for (before, place, after) in [
        ("*\n", vec![], "{Ada – Ben} *\n"),
        ("1. e4 *\n", vec![], "{Ada – Ben} 1. e4 *\n"),
        (
            "1. e4 {Solid} 1... e5 *\n",
            vec![0],
            "1. e4 {Solid} {Ada – Ben} 1... e5 *\n",
        ),
    ] {
        let mut editor = open(before)?;
        editor.go_to(Place(place.clone())).unwrap();
        assert!(editor.cite_game(&cited));
        assert_state(&editor, &place, after)?;
        assert!(!editor.cite_game(&cited));
        assert!(editor.undo());
        assert_state(&editor, &place, before)?;
        assert!(!editor.can_undo());
    }
    Ok(())
}

#[test]
fn a_citation_that_begins_like_another_one_is_still_added() -> io::Result<()> {
    let mut editor = open("*\n")?;
    for black in ["Ben Jr.", "Ben"] {
        let cited = game(
            &format!("[White \"Ada\"]\n[Black \"{black}\"]\n"),
            "1. d4 *",
        )?;
        assert!(editor.cite_game(&cited));
        assert!(!editor.cite_game(&cited));
    }
    assert_state(&editor, &[], "{Ada – Ben Jr.} {Ada – Ben} *\n")
}

#[test]
fn a_refused_game_leaves_the_board_as_it_was() -> io::Result<()> {
    let before = "1. e4 *\n";
    let mut editor = open(before)?;
    let ending = game(
        "[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/4P3/4K3 w - - 0 1\"]",
        "1. e4 *",
    )?;
    assert_eq!(
        editor.insert_game(&ending),
        Err(InsertGameError::NeverMeets)
    );
    assert_eq!(
        editor.insert_game(&game("", "1. d4 -- 2. c4 *")?),
        Err(InsertGameError::NullMove)
    );
    assert_state(&editor, &[], before)?;
    assert!(!editor.can_undo());
    Ok(())
}

#[test]
fn refusing_a_line_or_repeating_one_preserves_the_game_and_both_history_stacks() -> io::Result<()> {
    let before = "1. e4 e5 *\n";
    let mut editor = open(before)?;
    editor.set_comment("Start").unwrap();
    editor.set_comment("Edited").unwrap();
    assert!(editor.undo());
    let annotated = "{Start} 1. e4 e5 *\n";
    assert_state(&editor, &[], annotated)?;
    assert_eq!(
        editor.add_variation(&uci_line("e2e4 c7c5 e2e5")?),
        Err(PlayError::IllegalMove)
    );
    assert_eq!(editor.add_variation(&uci_line("e2e4 e7e5")?), Ok(false));
    assert_state(&editor, &[], annotated)?;
    assert!(editor.redo());
    assert_state(&editor, &[], "{Edited} 1. e4 e5 *\n")?;
    assert!(editor.undo());
    assert!(editor.undo());
    assert_state(&editor, &[], before)
}

#[test]
fn numbers_first_moves_in_reading_order_and_keeps_their_nesting() -> io::Result<()> {
    let text = "1. e4 (1. d4 (1. c4)) (1. Nf3) *\n";
    let mut editor = open(text)?;
    for (choice, square, role) in [
        (0, E4, Role::Pawn),
        (1, D4, Role::Pawn),
        (2, C4, Role::Pawn),
        (3, F3, Role::Knight),
    ] {
        editor.go_to(Place(vec![choice])).unwrap();
        assert_state(&editor, &[choice], text)?;
        assert_eq!(
            editor.position().board().piece_at(square),
            Some(role.of(Color::White))
        );
    }
    editor.back();
    editor.play(C2, C4, None).unwrap();
    assert_state(&editor, &[2], text)?;
    editor.play(E7, E5, None).unwrap();
    assert_state(&editor, &[2, 0], "1. e4 (1. d4 (1. c4 e5)) (1. Nf3) *\n")?;
    editor.go_to(Place::default()).unwrap();
    editor.play(B1, C3, None).unwrap();
    let extended = "1. e4 (1. d4 (1. c4 e5)) (1. Nf3) (1. Nc3) *\n";
    assert_state(&editor, &[4], extended)?;
    editor.go_to(Place(vec![2])).unwrap();
    assert!(editor.forward());
    assert_state(&editor, &[2, 0], extended)?;
    assert_eq!(
        Fen::from_position(editor.position(), EnPassantMode::Legal).to_string(),
        "rnbqkbnr/pppp1ppp/8/4p3/2P5/8/PP1PPPPP/RNBQKBNR w KQkq - 0 2"
    );
    Ok(())
}

#[test]
fn follows_the_first_copy_of_a_move_in_reading_order() -> io::Result<()> {
    let text = "1. e4 (1. e4) (1. d4 (1. c4 {first})) (1. c4 {second}) *\n";
    let mut editor = open(text)?;
    editor.play(E2, E4, None).unwrap();
    assert_state(&editor, &[0], text)?;
    editor.back();
    editor.play(C2, C4, None).unwrap();
    assert_state(&editor, &[3], text)?;
    Ok(())
}

#[test]
fn an_illegal_move_an_unknown_place_and_the_ends_leave_the_editor_in_place() -> io::Result<()> {
    let text = "1. e4 (1. d4) 1... e5 *\n";
    let mut editor = open(text)?;
    let original = editor.game().clone();
    assert!(!editor.back());
    assert_state(&editor, &[], text)?;
    assert_eq!(editor.play(E2, E5, None), Err(PlayError::IllegalMove));
    assert_state(&editor, &[], text)?;
    assert_eq!(editor.position(), &Chess::default());
    editor.go_to(Place(vec![1])).unwrap();
    assert!(!editor.forward());
    assert_state(&editor, &[1], text)?;
    let after_d4 = editor.position().clone();
    for missing in [vec![2], vec![0, 1], vec![0, 0, 0], vec![1, 0]] {
        assert_eq!(editor.go_to(Place(missing)), Err(NoSuchPlace));
        assert_state(&editor, &[1], text)?;
        assert_eq!(editor.position(), &after_d4);
    }
    assert_eq!(editor.into_game(), original);
    Ok(())
}

#[test]
fn either_castling_gesture_plays_and_selects_the_same_move() -> io::Result<()> {
    for (fen, king_target, rook, notation) in [
        ("4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1", G1, H1, "O-O"),
        ("4k3/8/8/8/8/8/8/1R2K3 w B - 0 1", C1, B1, "O-O-O"),
    ] {
        let header = format!("[FEN \"{fen}\"]\n\n");
        let expected = format!("{header}1. {notation} *\n");
        for (first, second) in [(king_target, rook), (rook, king_target)] {
            let mut editor = open(&format!("{header}*"))?;
            editor.play(E1, first, None).unwrap();
            assert_state(&editor, &[0], &expected)?;
            editor.back();
            editor.play(E1, second, None).unwrap();
            assert_state(&editor, &[0], &expected)?;
        }
    }
    Ok(())
}

#[test]
fn plays_en_passant_and_underpromotion_from_the_given_start_position() -> io::Result<()> {
    for (fen, from, to, promotion, notation) in [
        (
            "8/8/8/8/3pP3/8/8/k6K b - e3 0 32",
            D4,
            E3,
            None,
            "32... dxe3",
        ),
        (
            "7k/P7/8/8/8/8/8/7K w - - 0 1",
            A7,
            A8,
            Some(Role::Knight),
            "1. a8=N",
        ),
    ] {
        let header = format!("[FEN \"{fen}\"]\n\n");
        let start = format!("{header}*\n");
        let mut editor = open(&start)?;
        assert_eq!(
            editor.play(from, to, Some(Role::King)),
            Err(PlayError::IllegalMove)
        );
        assert_state(&editor, &[], &start)?;
        editor.play(from, to, promotion).unwrap();
        assert_state(&editor, &[0], &format!("{header}{notation} *\n"))?;
    }
    Ok(())
}

#[test]
fn the_first_move_keeps_the_comments_of_an_empty_game() -> io::Result<()> {
    let mut editor = open("{First} {Second} 1-0")?;
    editor.play(E2, E4, None).unwrap();
    assert_state(&editor, &[0], "{First} {Second} 1. e4 1-0\n")?;
    Ok(())
}

#[test]
fn can_continue_after_an_imported_null_move() -> io::Result<()> {
    let mut editor = open("1. e4 -- *")?;
    editor.go_to(Place(vec![0, 0])).unwrap();
    assert_eq!(
        Fen::from_position(editor.position(), EnPassantMode::Legal).to_string(),
        "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 1 2"
    );
    editor.play(D2, D4, None).unwrap();
    assert_state(&editor, &[0, 0, 0], "1. e4 -- 2. d4 *\n")?;
    Ok(())
}

#[test]
fn enforces_the_actual_variation_depth_even_when_a_place_is_short() -> io::Result<()> {
    let depth = MAX_VARIATION_DEPTH - 1;
    let before = format!(
        "1. e4 {}e5{} *\n",
        "(1. d4 ".repeat(depth),
        ")".repeat(depth)
    );
    let mut editor = open(&before)?;
    editor.go_to(Place(vec![depth])).unwrap();
    assert_state(&editor, &[depth], &before)?;
    editor.play(D7, D5, None).unwrap();
    editor.play(G1, F3, None).unwrap();
    let limit = format!(
        "1. e4 {}e5 (1... d5 2. Nf3){} *\n",
        "(1. d4 ".repeat(depth),
        ")".repeat(depth)
    );
    assert_state(&editor, &[depth, 1, 0], &limit)?;
    editor.back();
    let at_limit = editor.game().clone();
    assert_eq!(editor.play(B1, C3, None), Err(PlayError::TooDeep));
    assert_eq!(
        editor.add_variation(&uci_line("b1c3")?),
        Err(PlayError::TooDeep)
    );
    assert_eq!(
        editor.insert_game(&game("", "1. d4 d5 2. Nc3 *")?),
        Err(InsertGameError::TooDeep)
    );
    assert_state(&editor, &[depth, 1], &limit)?;
    editor.play(G1, F3, None).unwrap();
    assert_state(&editor, &[depth, 1, 0], &limit)?;
    assert_eq!(editor.into_game(), at_limit);
    Ok(())
}

#[test]
fn visits_every_place_of_each_clean_fixture_game_and_returns_it_intact() -> io::Result<()> {
    let games = read_games(include_bytes!("../../cli/tests/fixtures/clean.pgn"))?;
    assert_eq!(games.len(), 2);
    for (game, main_plies) in games.into_iter().zip([7, 4]) {
        let mut editor = GameEditor::new(game.clone());
        assert_eq!(editor.place(), &Place::default());
        assert_eq!(editor.position(), game.start_position());
        for ply in 1..=main_plies {
            editor.forward();
            assert_eq!(editor.place(), &Place(vec![0; ply]));
        }
        if main_plies == 7 {
            editor.go_to(Place(vec![0, 0, 0, 0, 0, 1])).unwrap();
            editor.forward();
            assert_eq!(editor.place(), &Place(vec![0, 0, 0, 0, 0, 1, 0]));
        }
        assert_eq!(editor.into_game(), game);
    }
    Ok(())
}

const NESTED_GAME: &str = "1. e4 e5 (1... c5 2. Nf3 (2. Nc3)) 2. Nf3 Nc6 *\n";
const FIRST_MOVE_VARIATIONS: &str = "1. e4 (1. d4 (1. c4)) (1. Nf3) *\n";

#[test]
fn promotes_the_line_containing_the_current_move_one_level() -> io::Result<()> {
    let sicilian = "1. e4 c5 (1... e5 2. Nf3 Nc6) 2. Nf3 (2. Nc3) *\n";
    for (before, after, expected) in [
        (&[0, 1][..], &[0, 0][..], sicilian),
        (&[0, 1, 0], &[0, 0, 0], sicilian),
        (
            &[0, 1, 1],
            &[0, 1, 0],
            "1. e4 e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3 Nc6 *\n",
        ),
    ] {
        let mut editor = open(NESTED_GAME)?;
        editor.go_to(Place(before.to_vec())).unwrap();
        let position = editor.position().clone();
        editor.promote().unwrap();
        assert_state(&editor, after, expected)?;
        assert_eq!(editor.position(), &position);
    }
    Ok(())
}

#[test]
fn promotion_preserves_comments_and_sibling_variations() -> io::Result<()> {
    let mut editor = open("1. e4 e5 {after} (1... c5 {sicilian}) (1... e6) 2. Nf3 *")?;
    editor.go_to(Place(vec![0, 1])).unwrap();
    editor.promote().unwrap();
    assert_state(
        &editor,
        &[0, 0],
        "1. e4 c5 {sicilian} (1... e5 {after} 2. Nf3) (1... e6) *\n",
    )
}

#[test]
fn promotion_swaps_only_two_choices_among_first_move_variations() -> io::Result<()> {
    let mut editor = open(FIRST_MOVE_VARIATIONS)?;
    editor.go_to(Place(vec![2])).unwrap();
    editor.promote().unwrap();
    assert_state(&editor, &[1], "1. e4 (1. c4 (1. d4)) (1. Nf3) *\n")?;

    let mut editor = open(FIRST_MOVE_VARIATIONS)?;
    editor.go_to(Place(vec![1])).unwrap();
    editor.promote().unwrap();
    let expected = "1. d4 (1. e4) (1. c4) (1. Nf3) *\n";
    assert_state(&editor, &[0], expected)?;
    for (choice, square, role) in [
        (1, E4, Role::Pawn),
        (2, C4, Role::Pawn),
        (3, F3, Role::Knight),
    ] {
        editor.go_to(Place(vec![choice])).unwrap();
        assert_eq!(
            editor.position().board().piece_at(square),
            Some(role.of(Color::White))
        );
    }
    Ok(())
}

#[test]
fn editing_another_branch_keeps_an_unaffected_choice_or_the_nearest_parent() -> io::Result<()> {
    for (before, after) in [
        (&[][..], &[][..]),
        (&[0], &[0]),
        (&[1], &[]),
        (&[2], &[]),
        (&[3], &[1]),
    ] {
        let mut editor = open(FIRST_MOVE_VARIATIONS)?;
        editor.go_to(Place(before.to_vec())).unwrap();
        let selected = editor.position().clone();
        editor.delete_variation_at(&Place(vec![1])).unwrap();
        assert_state(&editor, after, "1. e4 (1. Nf3) *\n")?;
        if after.is_empty() {
            assert_eq!(editor.position(), &Chess::default());
        } else {
            assert_eq!(editor.position(), &selected);
        }
        assert!(editor.undo());
        assert_state(&editor, before, FIRST_MOVE_VARIATIONS)?;
        assert_eq!(editor.position(), &selected);
    }
    let mut editor = open(NESTED_GAME)?;
    editor.go_to(Place(vec![0, 1])).unwrap();
    let parent = editor.position().clone();
    editor.go_to(Place(vec![0, 1, 1])).unwrap();
    editor.delete_rest_at(&Place(vec![0, 1])).unwrap();
    assert_state(&editor, &[0, 1], "1. e4 e5 (1... c5) 2. Nf3 Nc6 *\n")?;
    assert_eq!(editor.position(), &parent);
    Ok(())
}

#[test]
fn promotion_rebases_only_the_exchanged_branches_even_at_the_same_ply() -> io::Result<()> {
    for (before, after) in [
        (&[][..], &[][..]),
        (&[0], &[1]),
        (&[1], &[0]),
        (&[2], &[2]),
        (&[3], &[3]),
    ] {
        let mut editor = open(FIRST_MOVE_VARIATIONS)?;
        editor.go_to(Place(before.to_vec())).unwrap();
        let position = editor.position().clone();
        editor.promote_at(&Place(vec![1])).unwrap();
        assert_state(&editor, after, "1. d4 (1. e4) (1. c4) (1. Nf3) *\n")?;
        assert_eq!(editor.position(), &position);
    }
    let mut editor = open(NESTED_GAME)?;
    editor.go_to(Place(vec![0, 0, 0])).unwrap();
    let position = editor.position().clone();
    editor.promote_at(&Place(vec![0, 1, 1])).unwrap();
    assert_state(
        &editor,
        &[0, 0, 0],
        "1. e4 e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3 Nc6 *\n",
    )?;
    assert_eq!(editor.position(), &position);
    Ok(())
}

#[test]
fn deleting_a_variation_returns_to_the_position_before_its_first_move() -> io::Result<()> {
    for (game, before, after, expected) in [
        (
            NESTED_GAME,
            &[0, 1, 0][..],
            &[0][..],
            "1. e4 e5 2. Nf3 Nc6 *\n",
        ),
        (
            NESTED_GAME,
            &[0, 1, 1],
            &[0, 1],
            "1. e4 e5 (1... c5 2. Nf3) 2. Nf3 Nc6 *\n",
        ),
        (
            FIRST_MOVE_VARIATIONS,
            &[2],
            &[],
            "1. e4 (1. d4) (1. Nf3) *\n",
        ),
    ] {
        let mut editor = open(game)?;
        editor.go_to(Place(after.to_vec())).unwrap();
        let position = editor.position().clone();
        editor.go_to(Place(before.to_vec())).unwrap();
        editor.delete_variation().unwrap();
        assert_state(&editor, after, expected)?;
        assert_eq!(editor.position(), &position);
    }
    Ok(())
}

#[test]
fn deleting_the_rest_removes_all_continuations_from_the_current_place() -> io::Result<()> {
    for (place, expected) in [
        (&[0, 0][..], "1. e4 e5 (1... c5 2. Nf3 (2. Nc3)) *\n"),
        (&[0, 1], "1. e4 e5 (1... c5) 2. Nf3 Nc6 *\n"),
        (&[0], "1. e4 *\n"),
        (&[], "*\n"),
        (&[0, 0, 0, 0], NESTED_GAME),
        (&[0, 1, 1], NESTED_GAME),
    ] {
        let mut editor = open(NESTED_GAME)?;
        editor.go_to(Place(place.to_vec())).unwrap();
        let position = editor.position().clone();
        editor.delete_rest();
        assert_state(&editor, place, expected)?;
        assert_eq!(editor.position(), &position);
    }
    Ok(())
}

#[test]
fn deleting_all_moves_discards_move_comments_and_keeps_the_tags_and_result() -> io::Result<()> {
    let mut editor = open("[Event \"Final\"]\n\n{before} 1. e4 {after} 1-0")?;
    editor.delete_rest();
    assert_state(&editor, &[], "[Event \"Final\"]\n\n1-0\n")
}

#[test]
fn variation_edits_refuse_the_start_and_main_line() -> io::Result<()> {
    let mut editor = open(NESTED_GAME)?;
    for place in [&[][..], &[0, 0]] {
        editor.go_to(Place(place.to_vec())).unwrap();
        let position = editor.position().clone();
        assert_eq!(editor.promote(), Err(EditVariationError::NoVariation));
        assert_state(&editor, place, NESTED_GAME)?;
        assert_eq!(editor.position(), &position);
        assert_eq!(
            editor.delete_variation(),
            Err(EditVariationError::NoVariation)
        );
        assert_state(&editor, place, NESTED_GAME)?;
        assert_eq!(editor.position(), &position);
    }
    Ok(())
}

#[test]
fn promotion_checks_the_depth_of_the_demoted_continuation() -> io::Result<()> {
    for depth in [MAX_VARIATION_DEPTH - 1, MAX_VARIATION_DEPTH] {
        let replies = format!("e5{}{}", " (1... c5".repeat(depth), ")".repeat(depth));
        let before = format!("1. e4 (1. d4) 1... {replies} *\n");
        let mut editor = open(&before)?;
        editor.go_to(Place(vec![1])).unwrap();
        let position = editor.position().clone();
        if depth == MAX_VARIATION_DEPTH {
            assert_eq!(editor.promote(), Err(EditVariationError::TooDeep));
            assert_state(&editor, &[1], &before)?;
        } else {
            editor.promote().unwrap();
            assert_state(&editor, &[0], &format!("1. d4 (1. e4 {replies}) *\n"))?;
        }
        assert_eq!(editor.position(), &position);
    }
    Ok(())
}

#[test]
fn a_sibling_at_the_depth_limit_keeps_its_place_during_promotion() -> io::Result<()> {
    let nested = format!(
        "{}{}",
        " (1. c4".repeat(MAX_VARIATION_DEPTH),
        ")".repeat(MAX_VARIATION_DEPTH)
    );
    let mut editor = open(&format!("1. e4{nested} (1. d4) *"))?;
    editor.go_to(Place(vec![MAX_VARIATION_DEPTH + 1])).unwrap();
    editor.promote().unwrap();
    assert_state(&editor, &[0], &format!("1. d4{nested} (1. e4) *\n"))
}

const ANNOTATION_GAME: &str = "1. e4 e5 (1... c5) 2. Nf3 *\n";

#[test]
fn ordinary_comments_stay_ordinary_and_a_literal_directive_is_escaped() -> io::Result<()> {
    let original = "1. e4 {Plan} {[%other before] No change} 1... e5 (1... c5) 2. Nf3 *\n";
    let mut editor = open(original)?;
    assert_state(&editor, &[], original)?;
    editor
        .set_comment_before_at(&Place(vec![0]), "Start")
        .unwrap();
    editor
        .set_comment_before_at(&Place(vec![0, 0]), "Reply")
        .unwrap();
    editor
        .set_comment_before_at(&Place(vec![0, 0, 0]), "Continue")
        .unwrap();
    editor
        .set_move_comment_at(&Place(vec![0, 0]), "[%zobrist before] Literal")
        .unwrap();
    let expected = "{Start} 1. e4 {Plan} {[%other before] No change} {[%zobrist before] Reply} 1... e5 {[%zobrist literal] [%zobrist before] Literal} (1... c5) {Continue} 2. Nf3 *\n";
    assert_state(&editor, &[], expected)?;
    let mut reopened = open(expected)?;
    assert_eq!(reopened.game(), editor.game());
    reopened
        .set_comment_before_at(&Place(vec![0, 0]), "")
        .unwrap();
    let mut steps = reopened.game().steps();
    assert_eq!(
        steps.next().unwrap().node().comments_after(),
        ["Plan", "[%other before] No change"]
    );
    assert_eq!(
        steps.next().unwrap().node().comments_before(),
        [] as [String; 0]
    );
    Ok(())
}

#[test]
fn sets_replaces_and_removes_the_comment_at_a_place() -> io::Result<()> {
    let mut editor = open(ANNOTATION_GAME)?;
    editor.go_to(Place(vec![0])).unwrap();
    for (text, expected) in [
        (
            "Best by test",
            "1. e4 {Best by test} 1... e5 (1... c5) 2. Nf3 *\n",
        ),
        (
            "  King's pawn\t",
            "1. e4 {King's pawn} 1... e5 (1... c5) 2. Nf3 *\n",
        ),
        ("", ANNOTATION_GAME),
    ] {
        editor.set_comment(text).unwrap();
        assert_state(&editor, &[0], expected)?;
    }
    for (place, text, expected) in [
        (&[][..], "Start", "{Start} 1. e4 e5 (1... c5) 2. Nf3 *\n"),
        (&[0, 1], "Sharp", "1. e4 e5 (1... c5 {Sharp}) 2. Nf3 *\n"),
    ] {
        let mut editor = open(ANNOTATION_GAME)?;
        editor.go_to(Place(place.to_vec())).unwrap();
        editor.set_comment(text).unwrap();
        assert_state(&editor, place, expected)?;
    }
    Ok(())
}

#[test]
fn a_game_without_moves_can_keep_and_clear_a_comment() -> io::Result<()> {
    let mut editor = open("*")?;
    editor.set_comment("Only a comment").unwrap();
    assert_state(&editor, &[], "{Only a comment} *\n")?;
    editor.set_comment(" \t\n ").unwrap();
    assert_state(&editor, &[], "*\n")
}

#[test]
fn replacing_comments_leaves_those_before_the_next_move_intact() -> io::Result<()> {
    for (game, place, text, expected) in [
        (
            "1. e4 {one} {two} *",
            &[0][..],
            "three",
            "1. e4 {three} *\n",
        ),
        (
            "1. e4 e5 (1... c5) {After the variation} 2. Nf3 *",
            &[0, 0],
            "x",
            "1. e4 e5 {x} (1... c5) {After the variation} 2. Nf3 *\n",
        ),
    ] {
        let mut editor = open(game)?;
        editor.go_to(Place(place.to_vec())).unwrap();
        editor.set_comment(text).unwrap();
        assert_state(&editor, place, expected)?;
    }
    Ok(())
}

#[test]
fn move_and_position_symbols_can_be_set_and_removed_independently() -> io::Result<()> {
    let mut editor = open(ANNOTATION_GAME)?;
    editor.go_to(Place(vec![0])).unwrap();
    editor.set_move_symbol(Some(MoveSymbol::Good)).unwrap();
    assert_state(&editor, &[0], "1. e4 $1 1... e5 (1... c5) 2. Nf3 *\n")?;
    editor.set_move_symbol(Some(MoveSymbol::Blunder)).unwrap();
    assert_state(&editor, &[0], "1. e4 $4 1... e5 (1... c5) 2. Nf3 *\n")?;

    let mut editor = open(ANNOTATION_GAME)?;
    editor.go_to(Place(vec![0, 0])).unwrap();
    editor.set_move_symbol(Some(MoveSymbol::Dubious)).unwrap();
    assert_state(&editor, &[0, 0], "1. e4 e5 $6 (1... c5) 2. Nf3 *\n")?;
    editor
        .set_position_symbol(Some(PositionSymbol::WhiteSlight))
        .unwrap();
    assert_state(&editor, &[0, 0], "1. e4 e5 $6 $14 (1... c5) 2. Nf3 *\n")?;
    editor.set_move_symbol(None).unwrap();
    assert_state(&editor, &[0, 0], "1. e4 e5 $14 (1... c5) 2. Nf3 *\n")
}

#[test]
fn replacing_imported_symbols_preserves_every_glyph_of_other_kinds_in_order() -> io::Result<()> {
    let mut editor = open("1. e4 $1 $3 $10 $16 $7 *")?;
    editor.go_to(Place(vec![0])).unwrap();
    editor.set_move_symbol(Some(MoveSymbol::Mistake)).unwrap();
    assert_state(&editor, &[0], "1. e4 $2 $10 $16 $7 *\n")?;
    editor.set_position_symbol(None).unwrap();
    assert_state(&editor, &[0], "1. e4 $2 $7 *\n")
}

#[test]
fn refused_annotations_preserve_the_place_and_the_game() -> io::Result<()> {
    let original = "{before} 1. e4 {after} *\n";
    let mut editor = open(original)?;
    assert_eq!(
        editor.set_move_symbol(Some(MoveSymbol::Good)),
        Err(AnnotationError::NoMove)
    );
    assert_state(&editor, &[], original)?;
    assert_eq!(
        editor.set_position_symbol(None),
        Err(AnnotationError::NoMove)
    );
    assert_state(&editor, &[], original)?;

    editor.go_to(Place(vec![0])).unwrap();
    let too_long = "x".repeat((1 << 20) + 1);
    for text in ["contains }", "contains \u{feff}[", &too_long] {
        assert_eq!(
            editor.set_comment(text),
            Err(AnnotationError::InvalidComment)
        );
        assert_state(&editor, &[0], original)?;
    }
    Ok(())
}

#[test]
fn undo_and_redo_restore_moves_variations_and_places() -> io::Result<()> {
    let mut editor = open("*")?;
    let first = "1. e4 *\n";
    let main = "1. e4 e5 *\n";
    let variation = "1. e4 e5 (1... c5) *\n";
    editor.play(E2, E4, None).unwrap();
    assert_state(&editor, &[0], first)?;
    editor.play(E7, E5, None).unwrap();
    assert_state(&editor, &[0, 0], main)?;

    assert!(editor.undo());
    assert_state(&editor, &[0], first)?;
    assert!(editor.undo());
    assert_state(&editor, &[], "*\n")?;
    assert!(!editor.undo());
    assert_state(&editor, &[], "*\n")?;

    assert!(editor.redo());
    assert_state(&editor, &[0], first)?;
    assert!(editor.redo());
    assert_state(&editor, &[0, 0], main)?;
    assert!(!editor.redo());
    assert_state(&editor, &[0, 0], main)?;

    assert!(editor.back());
    assert_state(&editor, &[0], main)?;
    editor.play(C7, C5, None).unwrap();
    assert_state(&editor, &[0, 1], variation)?;
    assert!(editor.undo());
    assert_state(&editor, &[0], main)?;
    editor.play(E7, E5, None).unwrap();
    assert_state(&editor, &[0, 0], main)?;
    assert!(editor.can_redo());
    assert!(editor.redo());
    assert_state(&editor, &[0, 1], variation)
}

#[test]
fn undo_after_walking_restores_the_place_from_before_the_edit() -> io::Result<()> {
    let mut editor = open("*")?;
    editor.play(E2, E4, None).unwrap();
    editor.play(E7, E5, None).unwrap();
    assert!(editor.back());
    assert!(editor.back());
    assert!(editor.undo());
    assert_state(&editor, &[0], "1. e4 *\n")?;

    assert!(editor.redo());
    assert_state(&editor, &[], "1. e4 e5 *\n")?;
    editor.play(E2, E4, None).unwrap();
    assert!(editor.undo());
    assert_state(&editor, &[0], "1. e4 *\n")?;
    editor.play(C7, C5, None).unwrap();
    assert!(!editor.can_redo());
    assert!(!editor.redo());
    assert_state(&editor, &[0, 0], "1. e4 c5 *\n")
}

#[test]
fn refused_and_unchanged_edits_leave_history_alone() -> io::Result<()> {
    let mut editor = open("*")?;
    editor.play(E2, E4, None).unwrap();
    assert_eq!(editor.play(E2, E5, None), Err(PlayError::IllegalMove));
    assert!(editor.undo());
    assert_state(&editor, &[], "*\n")?;

    let annotated = "1. e4 $1 $14 {test} *\n";
    let mut editor = open(annotated)?;
    assert!(editor.forward());
    editor.play(E7, E5, None).unwrap();
    assert!(editor.undo());
    editor.set_comment(" test ").unwrap();
    editor.set_move_symbol(Some(MoveSymbol::Good)).unwrap();
    editor
        .set_position_symbol(Some(PositionSymbol::WhiteSlight))
        .unwrap();
    editor.delete_rest();
    assert_eq!(
        editor.delete_variation(),
        Err(EditVariationError::NoVariation)
    );
    assert!(!editor.can_undo());
    assert!(editor.can_redo());
    assert_state(&editor, &[0], annotated)?;
    assert!(editor.redo());
    assert_state(&editor, &[0, 0], "1. e4 $1 $14 {test} 1... e5 *\n")
}

fn assert_edit_round_trip(
    before: &[usize],
    edit: impl FnOnce(&mut GameEditor),
    after: &[usize],
    expected: &str,
) -> io::Result<()> {
    let mut editor = open(ANNOTATION_GAME)?;
    assert_eq!(editor.go_to(Place(before.to_vec())), Ok(()));
    let before_position = editor.position().clone();
    edit(&mut editor);
    assert_state(&editor, after, expected)?;
    let after_position = editor.position().clone();
    assert!(editor.undo());
    assert_state(&editor, before, ANNOTATION_GAME)?;
    assert_eq!(editor.position(), &before_position);
    assert!(editor.redo());
    assert_state(&editor, after, expected)?;
    assert_eq!(editor.position(), &after_position);
    Ok(())
}

#[test]
fn undo_and_redo_restore_an_edited_variation_and_its_place() -> io::Result<()> {
    assert_edit_round_trip(
        &[0, 1],
        |editor| editor.promote().unwrap(),
        &[0, 0],
        "1. e4 c5 (1... e5 2. Nf3) *\n",
    )?;
    assert_edit_round_trip(
        &[0, 1],
        |editor| editor.delete_variation().unwrap(),
        &[0],
        "1. e4 e5 2. Nf3 *\n",
    )?;
    assert_edit_round_trip(&[0], GameEditor::delete_rest, &[0], "1. e4 *\n")
}

#[test]
fn undo_and_redo_restore_comments_and_both_kinds_of_symbol() -> io::Result<()> {
    let place = &[0, 1];
    assert_edit_round_trip(
        place,
        |editor| editor.set_comment("Sharp").unwrap(),
        place,
        "1. e4 e5 (1... c5 {Sharp}) 2. Nf3 *\n",
    )?;
    assert_edit_round_trip(
        place,
        |editor| editor.set_move_symbol(Some(MoveSymbol::Good)).unwrap(),
        place,
        "1. e4 e5 (1... c5 $1) 2. Nf3 *\n",
    )?;
    assert_edit_round_trip(
        place,
        |editor| {
            editor
                .set_position_symbol(Some(PositionSymbol::Equal))
                .unwrap();
        },
        place,
        "1. e4 e5 (1... c5 $10) 2. Nf3 *\n",
    )
}

#[test]
fn the_current_line_determines_whether_a_move_follows_the_place() -> io::Result<()> {
    let mut editor =
        open("1. e4 (1. d4 (1. c4 e5)) 1... e5 (1... c5 2. Nf3 (2. Nc3)) 2. Nf3 Nc6 *")?;
    for (place, in_variation, has_next) in [
        (&[][..], false, true),
        (&[1], true, false),
        (&[2], true, true),
        (&[2, 0], true, false),
        (&[0, 0], false, true),
        (&[0, 1], true, true),
        (&[0, 1, 0], true, false),
        (&[0, 1, 1], true, false),
        (&[0, 0, 0, 0], false, false),
    ] {
        editor.go_to(Place(place.to_vec())).unwrap();
        assert_eq!(editor.in_variation(), in_variation);
        assert_eq!(editor.has_next_move(), has_next);
    }
    Ok(())
}

#[test]
fn edits_the_players_event_and_result_at_the_current_place() -> io::Result<()> {
    let mut editor = open("1. e4 *")?;
    assert!(editor.forward());
    editor.set_tag(EditableTag::White, " Alpha\t").unwrap();
    assert_state(&editor, &[0], "[White \"Alpha\"]\n\n1. e4 *\n")?;
    assert!(editor.undo());
    assert_state(&editor, &[0], "1. e4 *\n")?;
    assert!(editor.redo());

    editor.set_tag(EditableTag::Black, "Beta").unwrap();
    assert_state(
        &editor,
        &[0],
        "[White \"Alpha\"]\n[Black \"Beta\"]\n\n1. e4 *\n",
    )?;
    editor.set_tag(EditableTag::Event, "Example").unwrap();
    let before_result = "[Event \"Example\"]\n[White \"Alpha\"]\n[Black \"Beta\"]\n\n1. e4 *\n";
    assert_state(&editor, &[0], before_result)?;
    editor.set_result(Outcome::Known(KnownOutcome::Decisive {
        winner: Color::White,
    }));
    assert_state(
        &editor,
        &[0],
        "[Event \"Example\"]\n[White \"Alpha\"]\n[Black \"Beta\"]\n[Result \"1-0\"]\n\n1. e4 1-0\n",
    )?;
    assert!(editor.undo());
    assert_state(&editor, &[0], before_result)?;
    assert!(editor.redo());

    editor.set_tag(EditableTag::White, "Gamma").unwrap();
    assert_state(
        &editor,
        &[0],
        "[Event \"Example\"]\n[White \"Gamma\"]\n[Black \"Beta\"]\n[Result \"1-0\"]\n\n1. e4 1-0\n",
    )?;
    editor.set_tag(EditableTag::Black, "").unwrap();
    assert_state(
        &editor,
        &[0],
        "[Event \"Example\"]\n[White \"Gamma\"]\n[Result \"1-0\"]\n\n1. e4 1-0\n",
    )?;
    editor.set_result(Outcome::Unknown);
    assert_state(
        &editor,
        &[0],
        "[Event \"Example\"]\n[White \"Gamma\"]\n[Result \"*\"]\n\n1. e4 *\n",
    )
}

#[test]
fn new_tags_take_their_pgn_order_even_when_set_in_reverse() -> io::Result<()> {
    let mut editor = open("*")?;
    for (tag, value) in [
        (EditableTag::Black, "B"),
        (EditableTag::White, "W"),
        (EditableTag::Round, "1"),
        (EditableTag::Date, "2026.11.26"),
        (EditableTag::Site, "S"),
        (EditableTag::Event, "E"),
    ] {
        editor.set_tag(tag, value).unwrap();
    }
    assert_state(
        &editor,
        &[],
        "[Event \"E\"]\n[Site \"S\"]\n[Date \"2026.11.26\"]\n[Round \"1\"]\n[White \"W\"]\n[Black \"B\"]\n\n*\n",
    )
}

#[test]
fn inserts_editable_tags_and_result_around_imported_tags() -> io::Result<()> {
    let mut editor = open("[Annotator \"N\"]\n[White \"A\"]\n[ECO \"C20\"]\n\n*")?;
    editor.set_tag(EditableTag::Event, "E").unwrap();
    assert_state(
        &editor,
        &[],
        "[Annotator \"N\"]\n[Event \"E\"]\n[White \"A\"]\n[ECO \"C20\"]\n\n*\n",
    )?;
    editor.set_tag(EditableTag::Black, "B").unwrap();
    editor.set_result(Outcome::Known(KnownOutcome::Draw));
    assert_state(
        &editor,
        &[],
        "[Annotator \"N\"]\n[Event \"E\"]\n[White \"A\"]\n[Black \"B\"]\n[Result \"1/2-1/2\"]\n[ECO \"C20\"]\n\n1/2-1/2\n",
    )?;

    let mut editor = open("[WhiteElo \"1714\"]\n\n*")?;
    editor.set_result(Outcome::Unknown);
    assert_state(&editor, &[], "[Result \"*\"]\n[WhiteElo \"1714\"]\n\n*\n")?;
    editor.set_tag(EditableTag::Site, "S").unwrap();
    assert_state(
        &editor,
        &[],
        "[Site \"S\"]\n[Result \"*\"]\n[WhiteElo \"1714\"]\n\n*\n",
    )
}

#[test]
fn updating_repeated_tags_keeps_their_first_line_and_clearing_removes_all() -> io::Result<()> {
    let mut editor = open(
        "[Annotator \"N\"]\n[White \"A\"]\n[ECO \"C20\"]\n[White \"B\"]\n[Result \"*\"]\n[BlackElo \"1800\"]\n[Result \"1-0\"]\n\n*",
    )?;
    editor.set_tag(EditableTag::White, "C").unwrap();
    assert_state(
        &editor,
        &[],
        "[Annotator \"N\"]\n[White \"C\"]\n[ECO \"C20\"]\n[Result \"*\"]\n[BlackElo \"1800\"]\n[Result \"1-0\"]\n\n*\n",
    )?;
    assert!(editor.undo());
    editor.set_tag(EditableTag::White, " \t\n").unwrap();
    assert_state(
        &editor,
        &[],
        "[Annotator \"N\"]\n[ECO \"C20\"]\n[Result \"*\"]\n[BlackElo \"1800\"]\n[Result \"1-0\"]\n\n*\n",
    )?;
    editor.set_result(Outcome::Known(KnownOutcome::Decisive {
        winner: Color::Black,
    }));
    assert_state(
        &editor,
        &[],
        "[Annotator \"N\"]\n[ECO \"C20\"]\n[Result \"0-1\"]\n[BlackElo \"1800\"]\n\n0-1\n",
    )
}

#[test]
fn dates_accept_unknown_parts_and_check_each_part_independently() -> io::Result<()> {
    let mut editor = open("*")?;
    for value in [
        "2026.11.26",
        "2026.11.??",
        "2026.??.??",
        "????.??.??",
        "2026.02.31",
    ] {
        editor.set_tag(EditableTag::Date, value).unwrap();
        assert_state(&editor, &[], &format!("[Date \"{value}\"]\n\n*\n"))?;
    }
    for value in [
        "26.11.2026",
        "2026-11-26",
        "2026.13.01",
        "2026.11.32",
        "2026.11",
        "2026.00.01",
        "2026.11.00",
        "202?.11.26",
        "2026.1?.26",
        "2026.11.?6",
    ] {
        assert_eq!(
            editor.set_tag(EditableTag::Date, value),
            Err(TagError::InvalidDate),
            "{value}"
        );
    }
    assert_state(&editor, &[], "[Date \"2026.02.31\"]\n\n*\n")?;
    editor.set_tag(EditableTag::Date, "  ").unwrap();
    assert_state(&editor, &[], "*\n")
}

#[test]
fn refused_tag_edits_preserve_the_game_and_its_history() -> io::Result<()> {
    let source = "[White \"A\"]\n[Annotator \"x\"]\n[Annotator \"y\"]\n\n*\n";
    let mut editor = open(source)?;
    editor.set_tag(EditableTag::Site, "S").unwrap();
    assert!(editor.undo());
    assert_eq!(
        editor.set_tag(EditableTag::White, ""),
        Err(TagError::RepeatedFirstTag)
    );
    for tag in [
        EditableTag::Event,
        EditableTag::Site,
        EditableTag::Date,
        EditableTag::Round,
        EditableTag::White,
        EditableTag::Black,
    ] {
        for value in ["A\nB", "A\rB"] {
            assert_eq!(editor.set_tag(tag, value), Err(TagError::LineBreak));
        }
    }
    let too_long_once_escaped = "\\".repeat(32_764);
    for value in ["A\u{feff}[B", &too_long_once_escaped] {
        assert_eq!(
            editor.set_tag(EditableTag::White, value),
            Err(TagError::UnwritableValue)
        );
    }
    editor.set_tag(EditableTag::White, "A").unwrap();
    assert_state(&editor, &[], source)?;
    assert!(!editor.can_undo());
    assert!(editor.can_redo());
    Ok(())
}

fn square(color: ShapeColor, square: Square) -> ColoredSquare {
    ColoredSquare { color, square }
}

#[test]
fn edits_and_clears_shapes_and_comment_text_independently() -> io::Result<()> {
    let game = "1. e4 e5 *\n";
    let with_shapes = "1. e4 {[%csl Gd4] [%cal Ge2e4]} 1... e5 *\n";
    let with_text = "1. e4 {Center} 1... e5 *\n";
    let with_both = "1. e4 {Center [%csl Gd4] [%cal Ge2e4]} 1... e5 *\n";
    let mut shapes = Shapes::default();
    shapes.add_square(square(Green, D4));
    shapes.add_arrow(Arrow::new(Green, E2, E4).unwrap());
    let mut editor = open(game)?;
    assert!(editor.forward());
    editor.set_shapes(&shapes).unwrap();
    assert_state(&editor, &[0], with_shapes)?;
    assert!(editor.undo());
    assert_state(&editor, &[0], game)?;
    assert!(editor.redo());
    assert_state(&editor, &[0], with_shapes)?;
    editor.set_shapes(&Shapes::default()).unwrap();
    assert_state(&editor, &[0], game)?;

    editor.set_shapes(&shapes).unwrap();
    assert_state(&editor, &[0], with_shapes)?;
    editor.set_comment("Center").unwrap();
    assert_state(&editor, &[0], with_both)?;
    editor.set_shapes(&Shapes::default()).unwrap();
    assert_state(&editor, &[0], with_text)?;
    assert!(editor.undo());
    assert_state(&editor, &[0], with_both)?;
    editor.set_comment("").unwrap();
    assert_state(&editor, &[0], with_shapes)?;

    let mut editor = open(game)?;
    assert!(editor.forward());
    editor.set_comment("Center").unwrap();
    assert_state(&editor, &[0], with_text)?;
    editor.set_shapes(&shapes).unwrap();
    assert_state(&editor, &[0], with_both)
}

#[test]
fn sets_shapes_at_the_start_with_and_without_moves() -> io::Result<()> {
    let mut shapes = Shapes::default();
    shapes.add_arrow(Arrow::new(Red, D1, H5).unwrap());
    for (source, expected) in [
        ("1. e4 e5 *", "{[%cal Rd1h5]} 1. e4 e5 *\n"),
        ("*", "{[%cal Rd1h5]} *\n"),
    ] {
        let mut editor = open(source)?;
        editor.set_shapes(&shapes).unwrap();
        assert_state(&editor, &[], expected)?;
        assert_eq!(editor.comment(), (String::new(), shapes.clone()));
    }
    Ok(())
}

#[test]
fn replacing_imported_shapes_keeps_the_text_from_every_comment_part() -> io::Result<()> {
    let mut editor = open("1. e4 {Plan [%csl Gd4]} {more [%cal Ge2e4]} *")?;
    assert!(editor.forward());
    let (text, shapes) = editor.comment();
    assert_eq!(text, "Plan more");
    assert_eq!(shapes.squares(), [square(Green, D4)]);
    assert_eq!(shapes.arrows(), [Arrow::new(Green, E2, E4).unwrap()]);

    let mut replacement = Shapes::default();
    replacement.add_square(square(Red, A1));
    editor.set_shapes(&replacement).unwrap();
    assert_state(&editor, &[0], "1. e4 {Plan more [%csl Ra1]} *\n")
}

#[test]
fn typed_shape_commands_extend_the_shapes_in_order_without_duplicates() -> io::Result<()> {
    let mut editor = open("1. e4 *")?;
    assert!(editor.forward());
    editor.set_comment("Idea [%csl Gd4]").unwrap();
    let (text, shapes) = editor.comment();
    assert_eq!(text, "Idea");
    assert_eq!(shapes.squares(), [square(Green, D4)]);
    assert_eq!(shapes.arrows(), []);
    assert_state(&editor, &[0], "1. e4 {Idea [%csl Gd4]} *\n")?;

    editor
        .set_comment("Plan [%csl Ra1,Gd4] [%cal Ge2e4]")
        .unwrap();
    assert_state(
        &editor,
        &[0],
        "1. e4 {Plan [%csl Gd4,Ra1] [%cal Ge2e4]} *\n",
    )?;
    editor.set_comment("Threat [%cal Rd1h5,Ge2e4]").unwrap();
    assert_state(
        &editor,
        &[0],
        "1. e4 {Threat [%csl Gd4,Ra1] [%cal Ge2e4,Rd1h5]} *\n",
    )
}

#[test]
fn refuses_shape_and_text_edits_when_the_combined_comment_is_too_long() -> io::Result<()> {
    let text = "x".repeat(1 << 20);
    let mut shapes = Shapes::default();
    shapes.add_square(square(Green, D4));
    let mut editor = open("1. e4 *")?;
    assert!(editor.forward());
    editor.set_comment(&text).unwrap();
    assert_eq!(
        editor.set_shapes(&shapes),
        Err(AnnotationError::InvalidComment)
    );
    assert_state(&editor, &[0], &format!("1. e4 {{{text}}} *\n"))?;
    assert!(editor.undo());
    assert_state(&editor, &[0], "1. e4 *\n")?;

    editor.set_shapes(&shapes).unwrap();
    assert_eq!(
        editor.set_comment(&text),
        Err(AnnotationError::InvalidComment)
    );
    assert_state(&editor, &[0], "1. e4 {[%csl Gd4]} *\n")?;
    assert!(editor.undo());
    assert_state(&editor, &[0], "1. e4 *\n")
}

#[test]
fn a_novelty_is_marked_once_beside_what_the_move_already_has() -> io::Result<()> {
    let mut editor = open("1. e4 {Centre.} e5 $1 {Main.} 2. Nf3 *")?;
    for _ in 0..2 {
        editor.mark_novelty(1, "New. Ada – Ben, 1990.").unwrap();
    }
    assert_state(
        &editor,
        &[],
        "1. e4 {Centre.} 1... e5 $1 $146 {Main.} {New. Ada – Ben, 1990.} 2. Nf3 *\n",
    )?;
    assert_eq!(editor.mark_novelty(3, "New."), Err(AnnotationError::NoMove));
    assert_eq!(
        editor.mark_novelty(1, "New}"),
        Err(AnnotationError::InvalidComment)
    );
    assert!(editor.undo());
    assert!(!editor.can_undo());
    Ok(())
}

#[test]
fn a_mistake_gets_its_symbol_and_the_better_line_in_one_step() -> io::Result<()> {
    let mut editor = open("1. e4 {Centre.} e5 (1... c5 {Sharp.}) 2. Nf3 $5 *")?;
    let line = |moves: &str| -> Vec<UciMove> {
        moves
            .split(' ')
            .map(|coordinates| coordinates.parse().unwrap())
            .collect()
    };
    editor.go_to(Place(vec![0, 1])).unwrap();
    let evaluation = Some(Evaluation::Centipawns(-20));
    for _ in 0..2 {
        let better = line("c7c5 g1f3");
        editor
            .mark_mistake(1, MoveSymbol::Mistake, &better, evaluation)
            .unwrap();
    }
    assert_state(
        &editor,
        &[0, 1],
        "1. e4 {Centre.} 1... e5 $2 (1... c5 {Sharp.} {[%eval -0.20]} 2. Nf3) 2. Nf3 $5 *\n",
    )?;
    assert!(editor.undo());
    assert!(!editor.can_undo());

    // The player's own judgement stays.
    let mate = Some(Evaluation::Mate(3));
    editor
        .mark_mistake(2, MoveSymbol::Blunder, &line("d1h5"), mate)
        .unwrap();
    let marked = "1. e4 {Centre.} 1... e5 (1... c5 {Sharp.}) 2. Nf3 $5 (2. Qh5 {[%eval #3]}) *\n";
    assert_state(&editor, &[0, 1], marked)?;
    for (ply, moves) in [(3, "b8c6"), (1, "c7c5 c7c5")] {
        assert_eq!(
            editor.mark_mistake(ply, MoveSymbol::Mistake, &line(moves), mate),
            Err(PlayError::IllegalMove)
        );
    }
    assert_state(&editor, &[0, 1], marked)
}

#[test]
fn takes_back_the_marks_that_the_player_left_alone() -> io::Result<()> {
    let played = "1. e4 e5 (1... c5 {Sharp.}) 2. Nf3 Nc6 $6 *\n";
    let mut editor = open(played)?;
    let mark = |editor: &mut GameEditor, ply, moves: &str| {
        let better: Vec<UciMove> = moves.split(' ').map(|text| text.parse().unwrap()).collect();
        let evaluation = Some(Evaluation::Centipawns(20));
        editor
            .mark_mistake(ply, MoveSymbol::Mistake, &better, evaluation)
            .unwrap();
    };
    mark(&mut editor, 0, "d2d4 d7d5");
    mark(&mut editor, 1, "e7e6 d2d4 d7d5");
    mark(&mut editor, 2, "f1c4 g8f6");
    mark(&mut editor, 3, "g8f6 f3e5");
    assert_state(
        &editor,
        &[],
        "1. e4 $2 (1. d4 {[%eval 0.20]} 1... d5) \
         1... e5 $2 (1... c5 {Sharp.}) (1... e6 {[%eval 0.20]} 2. d4 d5) \
         2. Nf3 $2 (2. Bc4 {[%eval 0.20]} 2... Nf6) \
         2... Nc6 $6 (2... Nf6 {[%eval 0.20]} 3. Nxe5) *\n",
    )?;

    // The player judges 1... e5, comments on 2. d4 and adds a move to the line with 2. Bc4.
    editor
        .set_move_symbol_at(&Place(vec![0, 0]), Some(MoveSymbol::Good))
        .unwrap();
    editor
        .set_move_comment_at(&Place(vec![0, 2, 0]), "Solid.")
        .unwrap();
    editor.go_to(Place(vec![0, 0, 1, 0])).unwrap();
    editor.play(Square::D2, Square::D3, None).unwrap();
    // The board stands on a move that goes.
    editor.go_to(Place(vec![0, 0, 0, 1, 0])).unwrap();
    editor.take_back_mistakes();
    let kept = "1. e4 e5 $1 (1... c5 {Sharp.}) (1... e6 {[%eval 0.20]} 2. d4 {Solid.}) \
                2. Nf3 (2. Bc4 {[%eval 0.20]} 2... Nf6 3. d3) 2... Nc6 $6 *\n";
    assert_state(&editor, &[0, 0, 0], kept)?;

    // What stayed belongs to the player now.
    editor.take_back_mistakes();
    assert_state(&editor, &[0, 0, 0], kept)?;
    assert!(editor.undo());
    editor.take_back_mistakes();
    assert_state(&editor, &[0, 0, 0], kept)
}

#[test]
fn a_line_that_the_player_already_had_is_not_taken_back() -> io::Result<()> {
    let mut editor = open("1. e4 e5 (1... c5 2. Nf3) *")?;
    let better = ["c7c5", "g1f3", "d7d6"].map(|text| text.parse().unwrap());
    editor
        .mark_mistake(1, MoveSymbol::Mistake, &better, None)
        .unwrap();
    editor.take_back_mistakes();
    assert_state(&editor, &[], "1. e4 e5 (1... c5 2. Nf3) *\n")?;

    // Another line became the main one, so nothing beside it is the engine's any more.
    editor
        .mark_mistake(1, MoveSymbol::Mistake, &better, None)
        .unwrap();
    editor.promote_at(&Place(vec![0, 1])).unwrap();
    editor.take_back_mistakes();
    assert_state(&editor, &[], "1. e4 c5 (1... e5 $2) 2. Nf3 d6 *\n")
}

#[test]
fn the_same_move_after_other_moves_keeps_its_own_judgement() -> io::Result<()> {
    let mut editor = open("1. e4 (1. d4 d5 2. Nf3 Nc6 $2) 1... e5 2. Nf3 Nc6 *")?;
    let better = ["g8f6"].map(|text| text.parse().unwrap());
    editor
        .mark_mistake(3, MoveSymbol::Mistake, &better, None)
        .unwrap();
    editor.promote_at(&Place(vec![1])).unwrap();
    editor.take_back_mistakes();
    assert_state(
        &editor,
        &[],
        "1. d4 (1. e4 e5 2. Nf3 Nc6 $2 (2... Nf6)) 1... d5 2. Nf3 Nc6 $2 *\n",
    )
}

#[test]
fn several_changes_are_one_undo_step_or_none() -> io::Result<()> {
    let mut editor = open("1. e4 e5 *")?;
    let judge = |editor: &mut GameEditor, moves: usize| {
        (1..=moves).try_for_each(|length| {
            editor.set_move_symbol_at(&Place(vec![0; length]), Some(MoveSymbol::Good))
        })
    };
    assert_eq!(
        editor.in_one_step(|editor| judge(editor, 3)),
        Err(AnnotationError::NoMove)
    );
    assert!(!editor.can_undo());
    editor.in_one_step(|editor| judge(editor, 2)).unwrap();
    assert_state(&editor, &[], "1. e4 $1 1... e5 $1 *\n")?;
    assert!(editor.undo());
    assert!(!editor.can_undo());
    assert_state(&editor, &[], "1. e4 e5 *\n")
}

fn opening_after(text: &str, place: &[usize]) -> io::Result<Option<(&'static str, &'static str)>> {
    let mut editor = open(text)?;
    editor
        .go_to(Place(place.to_vec()))
        .map_err(|NoSuchPlace| io::Error::other("no such place"))?;
    Ok(editor.opening().map(|Opening { code, name }| (code, name)))
}

#[test]
fn the_opening_follows_the_place_on_the_board() -> io::Result<()> {
    let game = "1. e4 c6 (1... c5 2. Nf3) 2. d4 d5 3. e5 *";
    let kings_pawn = Some(("B00", "King's Pawn Game"));
    let caro_kann = Some(("B10", "Caro-Kann Defense"));
    let advance = Some(("B12", "Caro-Kann Defense: Advance Variation"));
    let sicilian = Some(("B20", "Sicilian Defense"));

    assert_eq!(opening_after(game, &[])?, None);
    assert_eq!(opening_after(game, &[0])?, kings_pawn);
    assert_eq!(opening_after(game, &[0, 0])?, caro_kann);
    assert_eq!(opening_after(game, &[0; 5])?, advance);
    assert_eq!(opening_after(game, &[0, 1])?, sicilian);
    Ok(())
}

#[test]
fn an_opening_reached_by_other_moves_has_the_same_name() -> io::Result<()> {
    assert_eq!(
        opening_after("1. d4 c6 2. e4 d5 3. e5 *", &[0; 5])?,
        Some(("B12", "Caro-Kann Defense: Advance Variation"))
    );
    Ok(())
}

#[test]
fn a_line_that_leaves_the_known_openings_keeps_its_last_name() -> io::Result<()> {
    assert_eq!(
        opening_after("1. e4 c6 2. d4 d5 3. e5 a6 4. a3 h6 *", &[0; 8])?,
        Some(("B12", "Caro-Kann Defense: Advance Variation"))
    );
    Ok(())
}

#[test]
fn a_game_from_a_position_of_its_own_has_no_opening() -> io::Result<()> {
    let endgame = "[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/4P3/4K3 w - - 0 1\"]\n\n1. e4 Kd7 *";
    assert_eq!(opening_after(endgame, &[0, 0])?, None);
    Ok(())
}

#[test]
fn a_new_game_takes_the_moves_to_the_place_and_the_start_but_nothing_else() -> io::Result<()> {
    let mut editor = open(concat!(
        "[White \"Alpha\"]\n[SetUp \"1\"]\n",
        "[FEN \"4k3/8/8/8/8/8/4P3/4K3 w - - 0 1\"]\n\n",
        "1. e4 $1 {Best.} (1. e3 Kd7 {Closer.} 2. Kd2) 1... Ke7 *\n",
    ))?;
    editor.go_to(Place(vec![1, 0])).unwrap();
    let copy = editor.branch_off(vec![Tag {
        name: "BlackElo".to_owned(),
        value: "1400".to_owned(),
    }]);
    assert_state(
        &GameEditor::new(copy.unwrap()),
        &[],
        concat!(
            "[BlackElo \"1400\"]\n[SetUp \"1\"]\n",
            "[FEN \"4k3/8/8/8/8/8/4P3/4K3 w - - 0 1\"]\n\n",
            "1. e3 Kd7 *\n",
        ),
    )
}

#[test]
fn the_ending_follows_the_place_on_the_board() -> io::Result<()> {
    let mut editor = open("1. f3 e5 2. g4 Qh4# *\n")?;
    assert_eq!(editor.ending(), None);
    editor.go_to(Place(vec![0; 4])).unwrap();
    assert_eq!(
        editor.ending(),
        Some(Ending::Checkmate {
            winner: Color::Black
        })
    );
    Ok(())
}
