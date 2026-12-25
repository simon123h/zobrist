//! The messages between an app, the web server and a computer that runs an engine for them.
//!
//! Each message is one JSON object, and its `type` names the kind.

use std::collections::BTreeMap;
use std::io;
use std::num::NonZeroU32;
use std::path::Path;

use serde::{Deserialize, Serialize};
use shakmaty::{CastlingMode, Chess, FromSetup as _, Position as _, fen::Fen, uci::UciMove};
use zobrist_core::game::Move;

use super::{History, Line, LineCount, Options, Position, Snapshot, handshake, validate_options};

/// Stockfish ends itself when one of the two counters of a FEN is very large. A game is a draw after
/// 150 of these halfmoves.
const MOST_HALFMOVES: u32 = 150;
const MOST_FULLMOVES: NonZeroU32 = NonZeroU32::new(5000).unwrap();

/// What an app asks for.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Request {
    /// Analyse this position instead of the one before.
    Follow(Follow),
    /// The player is still there.
    Continue,
}

/// A position to analyse, as an app describes it. Nobody has checked it yet.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Follow {
    /// Rises with every `Follow` of a connection. The engine ignores one that does not.
    pub search: usize,
    /// The FEN of the position that the moves start from, unless it is the usual one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
    /// The moves up to the position, written in UCI coordinates.
    pub moves: Vec<String>,
    /// How many lines the player wants to see.
    pub lines: LineCount,
    /// Whether the castling rights and castling moves are those of Chess960.
    #[serde(default)]
    pub chess960: bool,
}

impl Follow {
    /// Asks for `position`, which these moves reached from the start of the game.
    #[must_use]
    pub fn new(
        search: usize,
        start: &Chess,
        moves: &[Move],
        position: &Chess,
        lines: LineCount,
    ) -> Self {
        let History {
            start,
            moves,
            chess960,
        } = History::of(start, moves, position);
        Self {
            search,
            start,
            moves,
            lines,
            chess960,
        }
    }

    /// The position for an engine, or nothing if the start or a move is not legal. Its text is
    /// written from the legal moves, so an engine never reads a word that an app sent.
    #[must_use]
    pub fn position(&self) -> Option<Position> {
        let mode = CastlingMode::from_chess960(self.chess960);
        let mut start = match &self.start {
            Some(fen) => fen.parse::<Fen>().ok()?.into_setup(),
            None => Fen::default().into_setup(),
        };
        start.halfmoves = start.halfmoves.min(MOST_HALFMOVES);
        start.fullmoves = start.fullmoves.min(MOST_FULLMOVES);
        let start = Chess::from_setup(start, mode).ok()?;
        let mut position = start.clone();
        let mut moves = Vec::with_capacity(self.moves.len());
        for coordinates in &self.moves {
            let chess_move = coordinates
                .parse::<UciMove>()
                .ok()?
                .to_move(&position)
                .ok()?;
            position.play_unchecked(chess_move);
            moves.push(Move::Legal(chess_move));
        }
        Some(Position::after(&start, &moves, &position))
    }
}

/// What a program that runs an engine reports.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Report {
    /// The engine is ready for the first position.
    Started(Program),
    /// The lines so far.
    Snapshot(Progress),
    /// The position of this search is not legal. The search before it goes on.
    Refused {
        /// The number from the refused `Follow`.
        search: usize,
    },
}

/// The engine that answers, and what it may use.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    /// The name that the engine gives itself.
    pub name: String,
    /// Search threads, if it has such a setting.
    pub threads: Option<i32>,
    /// Megabytes of its hash table, if it has such a setting.
    pub hash: Option<i32>,
    /// The largest number of lines that it can search for.
    pub maximum_lines: LineCount,
}

impl Program {
    /// Starts the engine once to learn its name and to check that it takes these settings.
    pub fn introduce(path: &Path, values: &BTreeMap<String, String>) -> io::Result<Self> {
        let mut options = Options::default();
        let (_, identity) = handshake(path, |line| options.observe(line))?;
        validate_options(&options.clone().into_list(), values)?;
        let (maximum_lines, _) = options.board_controls();
        Ok(Self {
            name: identity.name.unwrap_or_else(|| {
                let file = path.file_name().unwrap_or_default();
                file.to_string_lossy().into_owned()
            }),
            threads: options.number("threads", values),
            hash: options.number("hash", values),
            maximum_lines: maximum_lines.min(LineCount::MOST_SHOWN),
        })
    }
}

/// How far the search for one position has come.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// The number from the `Follow` that asked for it.
    pub search: usize,
    /// Most recent search depth in plies.
    pub depth: Option<u32>,
    /// Positions searched so far.
    pub nodes: Option<u64>,
    /// Most recent speed.
    pub nodes_per_second: Option<u64>,
    /// Whether the engine ended this search by itself.
    pub finished: bool,
    /// The lines received so far, the best one first.
    pub lines: Vec<Line>,
}

impl From<Snapshot> for Progress {
    fn from(snapshot: Snapshot) -> Self {
        Self {
            search: snapshot.revision,
            depth: snapshot.depth,
            nodes: snapshot.nodes,
            nodes_per_second: snapshot.nodes_per_second,
            finished: snapshot.finished,
            lines: snapshot.lines,
        }
    }
}

/// What a player gets from the web server.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Answer {
    /// The engine is ready for the first position.
    Started {
        /// The engine that answers.
        #[serde(flatten)]
        program: Program,
        /// How long the account can still use it this month.
        seconds_left: u64,
    },
    /// The lines so far.
    Snapshot(Progress),
    /// The position of this search is not legal. The search before it goes on.
    Refused {
        /// The number from the refused `Follow`.
        search: usize,
    },
    /// Nothing came from the player for a long time. Any `Request` answers.
    Asking {
        /// How long the server waits for the answer.
        seconds: u64,
    },
    /// The analysis is over, and nothing follows.
    Ended {
        /// Why it is over.
        reason: Reason,
    },
}

/// Why the web server ended an analysis or did not begin it.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    /// Another player uses the engine.
    Busy,
    /// Nobody answered `Asking`.
    Idle,
    /// One analysis has a longest time.
    TimeLimit,
    /// The account has no time left this month.
    Hours,
    /// All accounts together have no time left this month.
    SharedHours,
    /// The player signed out, the session ended or the account was blocked.
    SignedOut,
    /// The same account began an analysis elsewhere.
    Replaced,
    /// The engine does not run or failed.
    Unavailable,
}
