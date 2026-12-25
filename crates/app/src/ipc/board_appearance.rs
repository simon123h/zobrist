//! Board preferences shared by all games on this device.

use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::Response;
use super::file_collection::{lock_collection, publish_collection, read_list};

/// The board preferences shown on the Settings page and saved on this device.
#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardAppearance {
    piece_set: PieceSet,
    board_palette: BoardPalette,
    show_coordinates: bool,
    /// Scale of the artwork relative to a square, in percent.
    #[serde(default = "original_piece_size")]
    piece_size: u8,
    /// Whether each board shows the repertoire moves until the player decides otherwise there.
    #[serde(default = "marked_from_the_start")]
    mark_repertoire: bool,
    /// Which moves of a held piece show on their squares how good they are.
    #[serde(default)]
    rated_moves: RatedMoves,
}

fn original_piece_size() -> u8 {
    100
}

fn marked_from_the_start() -> bool {
    true
}

impl BoardAppearance {
    fn with_valid_size(mut self) -> Self {
        self.piece_size = self.piece_size.clamp(75, 105);
        self
    }
}

impl Default for BoardAppearance {
    fn default() -> Self {
        Self {
            piece_set: PieceSet::Cburnett,
            board_palette: BoardPalette::Azure,
            show_coordinates: true,
            piece_size: original_piece_size(),
            mark_repertoire: marked_from_the_start(),
            rated_moves: RatedMoves::default(),
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
enum RatedMoves {
    None,
    /// The player chose the repertoire moves already, so these need no grade.
    #[default]
    OutsideRepertoire,
    All,
}

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "lowercase")]
enum PieceSet {
    #[serde(alias = "zobrist")]
    Cburnett,
    Merida,
    MpChess,
    Chessnut,
    Studio,
    Firi,
}

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "lowercase")]
enum BoardPalette {
    Azure,
    Fjord,
    Brown,
    Green,
    Ocean,
    Slate,
    Jade,
    Walnut,
    Rose,
    Lavender,
}

/// Requests for the appearance of every board in the app.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum AppearanceRequest {
    /// Read the saved preferences or the defaults for a new installation.
    GetBoardAppearance,
    /// Save all board preferences together.
    SetBoardAppearance {
        /// The player's choice on the Settings page.
        appearance: BoardAppearance,
    },
}

const FILE: &str = "settings.json";

fn read(directory: &Path) -> io::Result<BoardAppearance> {
    let appearance: BoardAppearance = read_list(
        &directory.join(FILE),
        "the board settings",
        "Restore the file from a backup or move it aside, then restart zobrist.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )?;
    Ok(appearance.with_valid_size())
}

/// What the Assistant learns about the board settings. A new setting stays here until it gets a
/// field.
#[derive(Serialize)]
pub(super) struct BoardSetup {
    piece_set: PieceSet,
    board_palette: BoardPalette,
    show_coordinates: bool,
    piece_size: u8,
    mark_repertoire: bool,
    rated_moves: RatedMoves,
}

pub(super) fn setup(directory: &Path) -> io::Result<BoardSetup> {
    let settings = read(directory)?;
    Ok(BoardSetup {
        piece_set: settings.piece_set,
        board_palette: settings.board_palette,
        show_coordinates: settings.show_coordinates,
        piece_size: settings.piece_size,
        mark_repertoire: settings.mark_repertoire,
        rated_moves: settings.rated_moves,
    })
}

impl AppearanceRequest {
    /// Answer from the desktop app's local data directory.
    pub fn answer(self, directory: &Path) -> io::Result<Response> {
        match self {
            Self::GetBoardAppearance => Ok(Response::GetBoardAppearance {
                appearance: read(directory)?,
            }),
            Self::SetBoardAppearance { appearance } => {
                let appearance = appearance.with_valid_size();
                let _lock = lock_collection(directory, "settings.lock")?;
                publish_collection(&directory.join(FILE), &appearance)?;
                Ok(Response::SetBoardAppearance { appearance })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{env, fs, process};

    use serde_json::{Value, json};

    use super::*;
    use crate::ipc::DesktopRequest;

    fn ask(request: Value, directory: &Path) -> io::Result<Value> {
        let DesktopRequest::Appearance(request) = serde_json::from_value(request)? else {
            return Err(io::Error::other("Expected a board appearance request."));
        };
        Ok(json!(request.answer(directory)?))
    }

    #[test]
    fn explains_how_to_recover_unreadable_board_settings() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-damaged-settings-{}", process::id()));
        fs::create_dir(&directory)?;
        let path = directory.join("settings.json");
        fs::write(&path, b"{")?;
        let error = ask(json!({"type":"GetBoardAppearance"}), &directory).unwrap_err();
        assert_eq!(
            error.to_string(),
            format!(
                "Could not read the board settings at {}. Restore the file from a backup or move it aside, then restart zobrist.",
                path.display()
            )
        );
        assert_eq!(fs::read(&path)?, b"{");
        fs::remove_dir_all(directory)
    }

    #[test]
    fn reopens_new_palettes_and_studio_pieces() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-board-designs-{}", process::id()));
        for palette in [
            "azure", "ocean", "slate", "jade", "walnut", "rose", "lavender",
        ] {
            let choice = json!({
                "pieceSet":"studio","boardPalette":palette,"showCoordinates":true,"pieceSize":105,
                "markRepertoire":true,"ratedMoves":"outsideRepertoire"
            });
            assert_eq!(
                ask(
                    json!({"type":"SetBoardAppearance","appearance":choice}),
                    &directory,
                )?,
                json!({"type":"SetBoardAppearance","appearance":choice})
            );
            assert_eq!(
                ask(json!({"type":"GetBoardAppearance"}), &directory)?,
                json!({"type":"GetBoardAppearance","appearance":choice})
            );
        }
        fs::remove_dir_all(directory)
    }

    #[test]
    fn reopens_the_additional_piece_sets_on_fjord() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-piece-sets-{}", process::id()));
        for set in ["merida", "mpchess", "firi"] {
            let choice = json!({
                "pieceSet":set,"boardPalette":"fjord","showCoordinates":false,"pieceSize":75,
                "markRepertoire":false,"ratedMoves":"none"
            });
            assert_eq!(
                ask(
                    json!({"type":"SetBoardAppearance","appearance":choice}),
                    &directory,
                )?,
                json!({"type":"SetBoardAppearance","appearance":choice})
            );
            assert_eq!(
                ask(json!({"type":"GetBoardAppearance"}), &directory)?,
                json!({"type":"GetBoardAppearance","appearance":choice})
            );
        }
        fs::remove_dir_all(directory)
    }

    #[test]
    fn keeps_the_board_preferences_from_the_fjord_preview() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-fjord-preview-{}", process::id()));
        fs::create_dir(&directory)?;
        let mut saved = json!({"pieceSet":"zobrist","boardPalette":"jade","showCoordinates":false});
        fs::write(directory.join("settings.json"), saved.to_string())?;
        saved["pieceSet"] = json!("cburnett");
        saved["pieceSize"] = json!(100);
        saved["markRepertoire"] = json!(true);
        saved["ratedMoves"] = json!("outsideRepertoire");
        assert_eq!(
            ask(json!({"type":"GetBoardAppearance"}), &directory)?,
            json!({"type":"GetBoardAppearance","appearance":saved})
        );
        fs::remove_dir_all(directory)
    }

    #[test]
    fn keeps_an_explicit_choice_of_the_original_board() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-classic-board-{}", process::id()));
        fs::create_dir(&directory)?;
        let mut saved =
            json!({"pieceSet":"cburnett","boardPalette":"brown","showCoordinates":false});
        let mut earlier = saved.clone();
        earlier["highlightRepertoire"] = json!(false);
        earlier["liveAnalysis"] = json!(false);
        fs::write(directory.join("settings.json"), earlier.to_string())?;
        saved["pieceSize"] = json!(100);
        saved["markRepertoire"] = json!(true);
        saved["ratedMoves"] = json!("outsideRepertoire");
        assert_eq!(
            ask(json!({"type":"GetBoardAppearance"}), &directory)?,
            json!({"type":"GetBoardAppearance","appearance":saved})
        );
        fs::remove_dir_all(directory)
    }

    #[test]
    fn limits_piece_size_without_losing_other_board_preferences() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-piece-size-{}", process::id()));
        fs::create_dir(&directory)?;
        for (requested, expected) in [(0, 75), (94, 94), (255, 105)] {
            let mut choice = json!({
                "pieceSet":"merida","boardPalette":"ocean","showCoordinates":false,
                "pieceSize":requested,"markRepertoire":true,"ratedMoves":"outsideRepertoire"
            });
            fs::write(directory.join("settings.json"), choice.to_string())?;
            let request = json!({"type":"SetBoardAppearance","appearance":choice});
            choice["pieceSize"] = json!(expected);
            assert_eq!(
                ask(json!({"type":"GetBoardAppearance"}), &directory)?,
                json!({"type":"GetBoardAppearance","appearance":choice})
            );
            assert_eq!(
                ask(request, &directory)?,
                json!({"type":"SetBoardAppearance","appearance":choice})
            );
            assert_eq!(
                ask(json!({"type":"GetBoardAppearance"}), &directory)?,
                json!({"type":"GetBoardAppearance","appearance":choice})
            );
        }
        fs::remove_dir_all(directory)
    }

    #[test]
    fn returns_the_defaults_then_saves_and_reopens_all_choices() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-board-appearance-{}", process::id()));
        let get = json!({"type":"GetBoardAppearance"});
        let defaults = json!({
            "pieceSet":"cburnett","boardPalette":"azure","showCoordinates":true,"pieceSize":100,
            "markRepertoire":true,"ratedMoves":"outsideRepertoire"
        });
        let chosen = json!({
            "pieceSet":"chessnut","boardPalette":"green","showCoordinates":false,"pieceSize":92,
            "markRepertoire":false,"ratedMoves":"all"
        });
        assert_eq!(
            ask(get.clone(), &directory)?,
            json!({"type":"GetBoardAppearance","appearance":defaults})
        );
        assert_eq!(
            ask(
                json!({"type":"SetBoardAppearance","appearance":chosen}),
                &directory
            )?,
            json!({"type":"SetBoardAppearance","appearance":chosen})
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(directory.join("settings.json"))?)?,
            chosen
        );
        assert_eq!(
            ask(get.clone(), &directory)?,
            json!({"type":"GetBoardAppearance","appearance":chosen})
        );

        fs::create_dir(directory.join("settings.tmp"))?;
        assert!(
            ask(
                json!({"type":"SetBoardAppearance","appearance":defaults}),
                &directory
            )
            .is_err()
        );
        assert_eq!(
            ask(get, &directory)?,
            json!({"type":"GetBoardAppearance","appearance":chosen})
        );
        fs::remove_dir_all(directory)
    }
}
