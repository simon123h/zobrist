//! What an engine found, as the tile of the engine draws it.

use serde::Serialize;
use shakmaty::{Chess, EnPassantMode, Position as _, fen::Fen};
use ts_rs::TS;
use zobrist_engine::{Line, Snapshot, Step, ending, play_line};

use crate::MoveSquares;

/// What one engine tile shows.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum AnalysisState {
    /// No engine runs, or it runs for another position.
    Stopped,
    /// The engine analyses the position.
    Searching {
        /// The UCI name, or another one until the engine tells it.
        name: String,
        /// Most recent search depth in plies.
        depth: Option<u32>,
        /// Positions searched so far.
        #[ts(type = "number | null")]
        nodes: Option<u64>,
        /// Most recent speed.
        #[ts(type = "number | null")]
        nodes_per_second: Option<u64>,
        /// Search threads the engine runs with, if it has such a setting.
        threads: Option<i32>,
        /// Megabytes of its hash table, if it has such a setting.
        hash: Option<i32>,
        /// The number of lines it searches for.
        line_count: u8,
        /// The largest number of lines it offers.
        maximum_lines: u8,
        /// The lines so far, the best one first.
        lines: Vec<AnalysisLine>,
        /// How the game ended, if the position has no legal move. The engine then has no line.
        ending: Option<&'static str>,
    },
    /// The engine ended.
    Failed {
        /// The reason to show the player.
        message: String,
    },
}

impl AnalysisState {
    /// The lines of an engine that searches this position.
    #[must_use]
    pub fn searching(snapshot: Snapshot, position: &Chess) -> Self {
        Self::Searching {
            name: snapshot.name,
            depth: snapshot.depth,
            nodes: snapshot.nodes,
            nodes_per_second: snapshot.nodes_per_second,
            threads: snapshot.threads,
            hash: snapshot.hash,
            line_count: snapshot.line_count.into(),
            maximum_lines: snapshot.maximum_lines.into(),
            lines: snapshot
                .lines
                .into_iter()
                .filter_map(|line| AnalysisLine::at(line, position))
                .collect(),
            ending: ending(position),
        }
    }
}

/// A complete legal variation with White-relative evaluation and numbered notation.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct AnalysisLine {
    /// The moves in the notation of UCI.
    pub moves: Vec<String>,
    /// The evaluation from White's point of view.
    pub evaluation: String,
    /// The results that the engine expects, in percent from White's side.
    pub chances: Option<String>,
    /// The moves in numbered notation.
    pub notation: String,
    /// The moves one by one.
    pub steps: Vec<LineStep>,
}

/// One move of a line, and what a board shows after it.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LineStep {
    /// The move as the notation of the line writes it.
    pub text: String,
    /// The position after the move.
    pub fen: String,
    /// The squares of the move.
    pub last_move: Option<MoveSquares>,
}

impl LineStep {
    fn new(step: Step) -> Self {
        Self {
            text: step.text,
            fen: Fen::from_position(&step.position, EnPassantMode::Legal).to_string(),
            last_move: MoveSquares::from_move(step.chess_move, !step.position.turn()),
        }
    }
}

impl AnalysisLine {
    fn at(line: Line, root: &Chess) -> Option<Self> {
        let chances = line.chances.map(|chances| chances.for_white(root.turn()));
        Some(Self {
            chances,
            ..Self::replay(line.moves, line.score.for_white(root.turn()), root)?
        })
    }

    /// Plays these UCI moves from `root`. Nothing if one of them is illegal.
    #[must_use]
    pub fn replay(moves: Vec<String>, evaluation: String, root: &Chess) -> Option<Self> {
        let steps: Vec<_> = play_line(&moves, root)?
            .into_iter()
            .map(LineStep::new)
            .collect();
        let texts: Vec<_> = steps.iter().map(|step| step.text.as_str()).collect();
        let notation = texts.join(" ");
        Some(Self {
            moves,
            evaluation,
            chances: None,
            notation,
            steps,
        })
    }
}
