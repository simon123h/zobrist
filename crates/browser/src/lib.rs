//! The Rust side of the web client, compiled to WebAssembly.

mod cloud;
mod engine;
mod games;
mod puzzles;
mod review;
mod stored;

pub use cloud::{CloudMove, cloud_move, reaches_position};
pub use engine::{BrowserEngine, EngineControls};
pub use games::{BrowserGame, describe_position};
pub use puzzles::{BrowserPuzzles, BrowserResults, Judged};
pub use review::BrowserReview;
pub use stored::saved_game;

use wasm_bindgen::prelude::wasm_bindgen;

/// The version that the page shows, the same as that of the desktop app.
#[must_use]
#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}
