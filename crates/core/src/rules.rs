//! The rules of chess, with the starting positions of Chess960.
//!
//! [`Board`] says which piece stands on which square. [`WrittenPosition`] holds the fields of a
//! FEN as somebody wrote them, whether or not anyone can play on from there. It becomes a
//! [`ChessPosition`] once it has passed the checks, so every `ChessPosition` can be played.
//!
//! ```
//! use zobrist_core::rules::{CastlingRules, ChessPosition, Fault, WrittenPosition};
//!
//! let written: WrittenPosition = "4k3/8/8/8/8/8/8/4K2R w K - 0 1".parse()?;
//! assert!(written.check(CastlingRules::Standard, &[]).is_ok());
//!
//! // Nobody can castle with a rook that is not there.
//! let written: WrittenPosition = "4k3/8/8/8/8/8/8/4K3 w K - 0 1".parse()?;
//! let faults = written.check(CastlingRules::Standard, &[]).unwrap_err();
//! assert_eq!(faults, [Fault::CastlingRight]);
//! let corrected = written.check(CastlingRules::Standard, &[Fault::CastlingRight]);
//! assert_eq!(corrected.unwrap().written().to_string(), "4k3/8/8/8/8/8/8/4K3 w - - 0 1");
//! # Ok::<(), zobrist_core::rules::UnreadablePosition>(())
//! ```

mod board;
mod moves;
mod notation;
mod position;
mod reach;
mod square;
mod written;

pub use board::{Board, Piece, UnreadableBoard};
pub use moves::{ChessMove, Wing};
pub use notation::{Coordinates, MoveMismatch, PieceMove, UnreadableMove, WrittenMove};
pub use position::{CastlingRules, ChessPosition};
pub use square::{Color, EachSquare, NoSuchSquare, Square, Squares};
pub use written::{Fault, UnreadablePosition, WrittenPosition};
