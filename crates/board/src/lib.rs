//! What the desktop app and the web client draw of a game, and the edits they send.
//!
//! The desktop app keeps its open games in its own process and the web client keeps them in the
//! browser. Both draw the same picture and the same lines of an engine and send the same edits, so
//! the types stand here. Nothing in this crate reads or writes a file.

mod analysis;
mod drawing;
mod edit;
mod engine_option;
mod evaluated;
mod picture;
mod position;
mod puzzle;
mod stored;
mod training;

pub use analysis::{AnalysisLine, AnalysisState, LineStep};
pub use drawing::{BoardShapes, ShapeEdit, ShapeEditFields};
pub use edit::{EditableTag, MoveAction, MoveEdit, Promotion};
pub use engine_option::{Comfortable, EngineOption};
pub use evaluated::Evaluated;
pub use picture::{
    CurrentPlace, EditorPicture, GameResult, LegalMove, MoveEvaluation, MoveSquares, MoveSymbol,
    NotationMove, OpeningName, PastedGame, PositionSymbol, RecordedClock, Side, Tag, comment_texts,
    first_game, pgn_text,
};
pub use position::{PositionDraft, PositionFields, PositionInput, square, start_position};
pub use puzzle::{
    ExerciseMove, ExercisePosition, PackagePuzzle, PackageQuestion, PuzzleAnswer, PuzzleDownload,
    PuzzlePackage, PuzzlePackageRequest, PuzzleResult, PuzzleStart,
};
pub use stored::{DatabaseGame, Diagram, PreviewPosition};
pub use training::{LichessPuzzle, PuzzleTry, TrainingEntry};
