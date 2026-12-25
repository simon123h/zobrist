//! What an engine says about the two sides of a whole game.

use serde::Serialize;
use shakmaty::Color;
use ts_rs::TS;
use zobrist_core::editor::MoveSymbol;
use zobrist_engine::{AnalysedGame, Mistake};

/// What the engine found out about the two sides of a game.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
pub struct Evaluated {
    /// Centipawns lost per move on average. A side without a move has no loss.
    white_loss: Option<u32>,
    black_loss: Option<u32>,
    /// Absent if the player did not ask for them.
    mistakes: Option<Mistakes>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
struct Mistakes {
    white: MistakeCount,
    black: MistakeCount,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
struct MistakeCount {
    blunders: usize,
    mistakes: usize,
    dubious: usize,
}

impl Evaluated {
    /// Counts the mistakes only for a player who asked for them.
    #[must_use]
    pub fn of(analysed: &AnalysedGame, with_mistakes: bool) -> Self {
        Self {
            white_loss: analysed.white_loss,
            black_loss: analysed.black_loss,
            mistakes: with_mistakes.then(|| Mistakes::count(&analysed.mistakes)),
        }
    }
}

impl Mistakes {
    fn count(found: &[Mistake]) -> Self {
        let of = |side, symbol| {
            found
                .iter()
                .filter(|mistake| mistake.side == side && mistake.symbol == symbol)
                .count()
        };
        let count = |side| MistakeCount {
            blunders: of(side, MoveSymbol::Blunder),
            mistakes: of(side, MoveSymbol::Mistake),
            dubious: of(side, MoveSymbol::Dubious),
        };
        Self {
            white: count(Color::White),
            black: count(Color::Black),
        }
    }
}
