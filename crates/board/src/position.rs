//! The position that a player sets up, and the squares and positions in a request.

use serde::{Deserialize, Serialize};
use shakmaty::Color;
use ts_rs::TS;

use crate::picture::Side;

/// Text or board controls supplied by the player setting up a position.
#[derive(Clone, Deserialize, TS)]
#[serde(tag = "type")]
pub enum PositionInput {
    /// The contents of the FEN field.
    Fen {
        /// The text to read.
        fen: String,
    },
    /// The current board and its controls.
    Fields {
        /// The edited values.
        fields: PositionFields,
    },
}

/// The fields the player can edit on the board or beside it.
#[expect(
    clippy::struct_excessive_bools,
    reason = "The board has four independent castling checkboxes."
)]
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PositionFields {
    pieces: String,
    turn: Side,
    white_short: bool,
    white_long: bool,
    black_short: bool,
    black_long: bool,
    en_passant: Option<String>,
}

/// A complete description of the position being set up.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct PositionDraft {
    fen: String,
    fields: PositionFields,
}

impl PositionInput {
    /// Completes the board, or answers nothing when the input does not have the form of a position.
    #[must_use]
    pub fn describe(self) -> Option<PositionDraft> {
        use zobrist_core::position::PositionDraft as Draft;

        let draft = match self {
            Self::Fen { fen } => Draft::from_fen(&fen),
            Self::Fields { fields } => Draft::from_fields(
                &fields.pieces,
                match fields.turn {
                    Side::White => Color::White,
                    Side::Black => Color::Black,
                },
                [
                    fields.white_short,
                    fields.white_long,
                    fields.black_short,
                    fields.black_long,
                ],
                fields.en_passant.as_deref(),
            ),
        }?;
        let [white_short, white_long, black_short, black_long] = draft.castling;
        Some(PositionDraft {
            fen: draft.fen,
            fields: PositionFields {
                pieces: draft.pieces,
                turn: draft.turn.into(),
                white_short,
                white_long,
                black_short,
                black_long,
                en_passant: draft.en_passant.map(|square| square.to_string()),
            },
        })
    }
}

/// Reads the position to start from. Text that is no legal position reads as none.
pub mod start_position {
    use serde::{Deserialize, Deserializer};
    use shakmaty::{CastlingMode, Chess, fen::Fen};

    /// Reads the text of the request.
    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Chess>, D::Error> {
        let text = String::deserialize(deserializer)?;
        Ok(Fen::from_ascii(text.as_bytes())
            .ok()
            .and_then(|fen| fen.into_position(CastlingMode::Standard).ok()))
    }
}

/// Reads a square by its name.
pub mod square {
    use serde::{Deserialize, Deserializer, de};
    use shakmaty::Square;

    /// Reads the text of the request.
    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Square, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(de::Error::custom)
    }
}
