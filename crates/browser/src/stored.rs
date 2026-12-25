//! A saved game as the page Files shows it without opening it.

use std::num::NonZeroU64;

use serde::Serialize;
use wasm_bindgen::prelude::wasm_bindgen;
use zobrist_board::{DatabaseGame, PreviewPosition};
use zobrist_core::pgn;

use crate::games::{TOO_LARGE, picture_fits};

#[derive(Serialize)]
struct SavedGame {
    game: DatabaseGame,
    positions: Vec<PreviewPosition>,
}

/// Reads the PGN of a saved analysis. The answer is JSON with the `game` and the `positions` of
/// the generated type `PreviewPgnGame`. An analysis holds one game, so its number is 1.
#[wasm_bindgen(js_name = savedGame)]
pub fn saved_game(pgn: &str) -> Result<String, String> {
    let game = pgn::read_single_game(pgn.as_bytes()).ok_or("This is not one complete PGN game.")?;
    if !picture_fits(&game) {
        return Err(TOO_LARGE.to_owned());
    }
    let (game, positions) = DatabaseGame::with_positions(NonZeroU64::MIN, game);
    serde_json::to_string(&SavedGame { game, positions }).map_err(|error| error.to_string())
}
