//! Evaluation, remaining time and prose recorded after a move.

use zobrist_core::comment::{Evaluation, MoveReadings};

#[test]
fn reads_the_first_valid_score_and_clock_and_keeps_the_other_text() {
    let mut readings = MoveReadings::default();
    assert_eq!(
        readings.read_comment("Centre. [%eval ?,18] [%csl Ge4] [%eval 0.34,18] [%clk later]"),
        "Centre. [%eval ?,18] [%clk later]"
    );
    assert_eq!(
        readings.read_comment(
            "[%clk 0:04:59.50] [%eval -0.25] [%clk 0:02:04] [%cal Ge2e4] [%source local] More."
        ),
        "[%source local] More."
    );
    assert_eq!(readings.evaluation.as_deref(), Some("+0.34"));
    assert_eq!(readings.clock.as_deref(), Some("0:04:59.50"));
}

#[test]
fn shows_pawn_scores_and_mate_distances_without_the_depth() {
    for (input, expected) in [
        ("[%eval -0.25]", "-0.25"),
        ("[%eval +1.20,21]", "+1.20"),
        ("[%eval 0]", "+0"),
        ("[%eval #-1]", "#-1"),
        ("[%eval #3,15]", "#3"),
    ] {
        let mut readings = MoveReadings::default();
        assert_eq!(readings.read_comment(input), "");
        assert_eq!(readings.evaluation.as_deref(), Some(expected), "{input}");
        assert_eq!(readings.clock, None);
    }
    let mut readings = MoveReadings::default();
    assert_eq!(readings.read_comment("[%clk 12:59:00]"), "");
    assert_eq!(readings.clock.as_deref(), Some("12:59:00"));
    assert_eq!(readings.evaluation, None);
}

#[test]
fn winning_chances_follow_the_reading_and_level_off_in_a_decided_game() {
    for (text, evaluation, chances) in [
        ("+0", Some(Evaluation::Centipawns(0)), "0.000"),
        ("+0.3", Some(Evaluation::Centipawns(30)), "0.055"),
        ("-0.345", Some(Evaluation::Centipawns(-35)), "-0.064"),
        (
            "+99999999999",
            Some(Evaluation::Centipawns(i32::MAX)),
            "0.951",
        ),
        ("#3", Some(Evaluation::Mate(3)), "0.951"),
        ("#-1", Some(Evaluation::Mate(-1)), "-0.951"),
        ("#-0", None, ""),
    ] {
        let read = Evaluation::from_reading(text);
        assert_eq!(read, evaluation, "{text}");
        let shown = read.map(|read| format!("{:.3}", read.winning_chances()));
        assert_eq!(shown.unwrap_or_default(), chances, "{text}");
    }
}

#[test]
fn leaves_malformed_commands_in_the_notation() {
    for input in [
        "Plan. [%clk later]",
        "[%clk 1:62:02]",
        "[%clk 0:04:60.5]",
        "[%clk 0:04:59.]",
        "[%clk 0:04:59:01]",
        "[%eval -0.25,x]",
        "[%eval #1.5]",
        "[%eval NaN]",
        "[%eval +]",
        "[%eval 1.2.3]",
        "[%eval --1]",
        "[%eval 0.4",
    ] {
        let mut readings = MoveReadings::default();
        assert_eq!(readings.read_comment(input), input);
        assert_eq!(readings.evaluation, None);
        assert_eq!(readings.clock, None);
    }
}

#[test]
fn an_evaluation_is_written_in_the_form_that_the_notation_reads() {
    for (evaluation, written, shown) in [
        (Evaluation::Centipawns(34), "0.34", "+0.34"),
        (Evaluation::Centipawns(-5), "-0.05", "-0.05"),
        (Evaluation::Centipawns(1203), "12.03", "+12.03"),
        (Evaluation::Mate(3), "#3", "#3"),
        (Evaluation::Mate(-1), "#-1", "#-1"),
    ] {
        assert_eq!(evaluation.to_string(), written);
        let mut readings = MoveReadings::default();
        assert_eq!(readings.read_comment(&format!("[%eval {evaluation}]")), "");
        assert_eq!(readings.evaluation.as_deref(), Some(shown));
    }
}
