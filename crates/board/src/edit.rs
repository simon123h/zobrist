//! The edits that a view sends for an open game.

use serde::Deserialize;
use serde::Serialize;
use shakmaty::Role;
use ts_rs::TS;
use zobrist_core::editor::{self, GameEditor, Place};

use crate::picture::{MoveSymbol, PositionSymbol};

/// A move targeted in one picture of an open game.
#[derive(Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MoveEdit {
    /// The open game's number.
    pub game: usize,
    revision: usize,
    edit_revision: usize,
    place: Vec<usize>,
    action: MoveAction,
}

/// What the player chose in the move menu.
#[derive(Clone, Deserialize, TS)]
#[serde(tag = "type")]
pub enum MoveAction {
    /// Promote the line containing the move one level.
    PromoteVariation,
    /// Remove the line containing the move.
    DeleteVariation,
    /// Remove all continuations after the move.
    DeleteRest,
    /// Replace the visible comment without selecting the move.
    SetComment {
        /// Plain text after this move.
        text: String,
        /// Zero-based index among visible comments. Omit to replace the entire side.
        #[ts(optional)]
        index: Option<usize>,
    },
    /// Replace the visible text before this move without selecting it.
    SetCommentBefore {
        /// Plain text before this move.
        text: String,
        /// Zero-based index among visible comments. Omit to replace the entire side.
        #[ts(optional)]
        index: Option<usize>,
    },
    /// Set the recorded times after a move in a single edit.
    SetMoveTimes {
        /// Remaining clock time as `H:MM:SS` or `M:SS`, or blank to clear it.
        clock: String,
        /// Time spent on this move in the same form, or blank to clear it.
        elapsed: String,
    },
    /// Replace or clear the judgement of this move.
    SetMoveSymbol {
        /// The new judgement.
        symbol: Option<MoveSymbol>,
    },
    /// Replace or clear the assessment after this move.
    SetPositionSymbol {
        /// The new assessment.
        symbol: Option<PositionSymbol>,
    },
}

impl MoveEdit {
    /// Edits the game if it is still the one in the picture. A refused edit leaves it alone.
    #[must_use]
    pub fn apply(self, editor: &mut GameEditor, revision: usize) -> Option<()> {
        if self.revision != revision
            || self.edit_revision != editor.edit_revision()
            || (self.place.is_empty()
                && !matches!(
                    self.action,
                    MoveAction::SetCommentBefore { index: Some(_), .. }
                ))
        {
            return None;
        }
        let place = Place(self.place);
        match self.action {
            MoveAction::PromoteVariation => editor.promote_at(&place).ok(),
            MoveAction::DeleteVariation => editor.delete_variation_at(&place).ok(),
            MoveAction::DeleteRest => editor.delete_rest_at(&place).ok(),
            MoveAction::SetComment { text, index } => {
                editor.edit_move_comment(&place, &text, false, index).ok()
            }
            MoveAction::SetCommentBefore { text, index } => {
                editor.edit_move_comment(&place, &text, true, index).ok()
            }
            MoveAction::SetMoveTimes { clock, elapsed } => {
                editor.set_move_times_at(&place, &clock, &elapsed).ok()
            }
            MoveAction::SetMoveSymbol { symbol } => editor
                .set_move_symbol_at(&place, symbol.map(Into::into))
                .ok(),
            MoveAction::SetPositionSymbol { symbol } => editor
                .set_position_symbol_at(&place, symbol.map(Into::into))
                .ok(),
        }
    }
}

/// The piece a pawn becomes on promotion.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum Promotion {
    /// Promote to a queen.
    Queen,
    /// Promote to a rook.
    Rook,
    /// Promote to a bishop.
    Bishop,
    /// Promote to a knight.
    Knight,
}

impl From<Promotion> for Role {
    fn from(promotion: Promotion) -> Self {
        match promotion {
            Promotion::Queen => Self::Queen,
            Promotion::Rook => Self::Rook,
            Promotion::Bishop => Self::Bishop,
            Promotion::Knight => Self::Knight,
        }
    }
}

/// A PGN tag the view can edit directly.
#[derive(Clone, Copy, Deserialize, TS)]
pub enum EditableTag {
    /// Name of the event.
    Event,
    /// Place where the game was played.
    Site,
    /// Date of play.
    Date,
    /// Round of the event.
    Round,
    /// Player of the white pieces.
    White,
    /// Player of the black pieces.
    Black,
}

impl From<EditableTag> for editor::EditableTag {
    fn from(tag: EditableTag) -> Self {
        match tag {
            EditableTag::Event => Self::Event,
            EditableTag::Site => Self::Site,
            EditableTag::Date => Self::Date,
            EditableTag::Round => Self::Round,
            EditableTag::White => Self::White,
            EditableTag::Black => Self::Black,
        }
    }
}
