//! Everything that crosses between the view and Rust.
//!
//! The view sends a [`DesktopRequest`] and gets back the [`Response`] case with the same name. The
//! TypeScript types of the view are generated from these two types.

mod accounts;
mod analysis;
mod assistant;
mod board_appearance;
mod broadcasts;
mod database_collection;
mod database_games;
mod database_line;
mod engine_catalog;
mod engines;
mod explorer;
mod file_collection;
mod game_file;
mod insert_game;
mod key_store;
mod local_library;
mod long_tasks;
mod pgn_file;
#[cfg(any(target_os = "android", test))]
pub(crate) mod picked_files;
mod preparation;
mod printing;
pub(crate) mod puzzle_packages;
mod session;
mod tablebase;
mod tablebase_download;
mod tablebase_files;
mod welcome;
mod workos;

pub use accounts::{AccountConnection, AccountRequest, LichessRow, LichessStudy};
pub use analysis::{
    AnalysisRequest, AnalysisSnapshot, CloudAnswer, CloudLookup, CloudVariation, EngineGameAction,
    EngineGameAnswer, GameReview, GuessAction, GuessAnswer, GuessPlace, GuessRefusal, GuessRequest,
    GuessStep, GuessVerdict, LiveAnalysis, LiveQuery, NewEngineGame, ReviewAction, VariationAnswer,
};
pub use assistant::{
    AnswerState, AssistantAction, AssistantConnection, AssistantExchange, AssistantModel,
    AssistantProvider, AssistantRequest, AssistantSnapshot, AssistantState, ChosenModel, Knowledge,
};
pub use board_appearance::{AppearanceRequest, BoardAppearance};
pub use broadcasts::{
    BroadcastEvent, BroadcastGame, BroadcastRequest, BroadcastRound, BroadcastSelection,
};
pub use database_collection::library::prepare_demo;
pub use database_collection::{
    BetterLine, CitedGame, CollectionCard, CollectionTag, ColorChoice, DatabaseEntry,
    DatabaseImport, DatabaseMember, DatabaseRequest, Exercise, ExerciseAnswer, ExerciseQuery,
    ExerciseQuestion, GameAnalysis, GamesToAnalyse, NewPositions, Puzzle, PuzzleQuery,
    PuzzleQuestion, Training, TrainingAnswer, TrainingMove, TrainingQuery, TrainingStep,
};
pub use database_games::{
    ComparisonGame, ComparisonMove, DatabaseComparisonAnswer, DatabaseComparisonQuery,
    DatabaseGameQuery, DatabaseGameTarget, DatabaseMove, DatabaseNameQuery, DatabaseNameRow,
    DatabasePositionAnswer, DatabasePositionGame, DatabasePositionQuery, DatabaseVariation,
    RepertoireHints, RepertoireQuery,
};
pub use database_line::{DatabaseLineAnswer, DatabaseLineQuery};
pub use engine_catalog::{CatalogEngine, EngineOffer, EngineVariant, ReleaseCheck};
pub use engines::{EngineAction, EngineEntry};
pub use explorer::{ExplorerAnswer, ExplorerQuery};
pub use file_collection::{
    AddedPgnPath, CollectionEntry, CollectionFile, CollectionFileKind, CollectionRequest,
    EarlierState, EntryKind, FileCollection, PickerChoice,
};
pub use game_file::{
    DeletePgnGameAnswer, GameFile, GameFileRefusal, ListedPgnGame, OpenGameAnswer, SaveGameAnswer,
};
use game_file::{GameSource, OpenGame, SaveHistory, SavedState, save_as};
pub use insert_game::{CiteGameAnswer, InsertGameAnswer, InsertedGame};
pub use local_library::{LibraryAction, LibraryResult, lock_profile};
pub use long_tasks::RunningWrite;
pub use pgn_file::{GameRow, PgnFile, PgnFileAnswer, RefusalReason};
pub use preparation::{PreparationQuery, PreparedSide};
pub use printing::Paper;
pub use session::{BoardPicture, SessionRequest};
pub use tablebase::{TablebaseAnswer, TablebaseMove, TablebaseSource};
pub use tablebase_files::{TablebaseFiles, TablebaseFilesAction};
pub use welcome::WelcomeRequest;
pub use workos::{ZobristAccount, ZobristRow};

use std::collections::BTreeMap;
use std::num::NonZeroU64;
use std::path::PathBuf;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Outcome, Square};
use tauri::async_runtime::{Mutex, RwLock, spawn_blocking};
use ts_rs::TS;
use zobrist_core::editor::{GameEditor, Place};
use zobrist_core::game::{Game, GameBuilder};

pub use zobrist_board::{
    DatabaseGame, Diagram, EditableTag, ExerciseMove, ExercisePosition, GameResult, MoveAction,
    MoveEdit, MoveSymbol, PackagePuzzle, PackageQuestion, PositionDraft, PositionFields,
    PositionInput, PositionSymbol, PreviewPosition, Promotion, PuzzleAnswer, PuzzleDownload,
    PuzzlePackage, PuzzlePackageRequest, PuzzleResult, PuzzleStart, ShapeEdit,
};
use zobrist_board::{
    EditorPicture, MoveSquares, PastedGame, Side, comment_texts, first_game, pgn_text, square,
    start_position,
};

mod cloud;
pub use cloud::{
    CloudAccess, CloudConnection, CloudCopy, CloudCopyDownload, CloudCopyRequest, CloudCopyStage,
    CloudFile, CloudOffer, CloudOffers, CloudOpenAnswer, CloudPrepareAnswer, CloudRequest,
    CloudSearchAnswer, CloudState,
};

/// The request sent to the desktop command.
#[derive(Deserialize, TS)]
#[serde(untagged)]
#[ts(export)]
pub enum DesktopRequest {
    /// Requests answered by the games and PGN editor.
    Editor(Request),
    /// Requests to restore or save the open boards.
    Session(SessionRequest),
    /// Requests about the engine analysing an open game.
    Analysis(AnalysisRequest),
    /// Requests about the player's collection or the system picker.
    Collection(CollectionRequest),
    /// Requests about the linked account on this device.
    Account(AccountRequest),
    /// Read or save the board preferences for this device.
    Appearance(AppearanceRequest),
    /// Public tournament broadcasts.
    Broadcast(BroadcastRequest),
    /// Requests about native databases registered on this device.
    Databases(DatabaseRequest),
    /// Requests about the player's Zobrist Cloud collections.
    Cloud(CloudRequest),
    /// Requests about the player's own language model.
    Assistant(AssistantRequest),
    /// Requests about copies of those collections on this device.
    CloudCopies(CloudCopyRequest),
    /// Requests about the welcome of a new player.
    Welcome(WelcomeRequest),
    /// Requests about the packages of ready-made puzzles.
    PuzzlePackages(PuzzlePackageRequest),
}

/// What the view can ask for.
#[derive(Clone, Deserialize, TS)]
#[serde(tag = "type")]
#[ts(export)]
pub enum Request {
    /// The version of zobrist.
    Version,
    /// Open a game at the starting position.
    NewGame,
    /// Describe the position being set up.
    DescribePosition {
        /// Text from the FEN field or the edited board fields.
        input: PositionInput,
    },
    /// Start the open game again from a FEN position.
    SetStartPosition {
        /// The open game's number.
        game: usize,
        /// The requested position. An invalid FEN leaves the game as it was.
        #[serde(with = "start_position")]
        #[ts(as = "String")]
        fen: Option<Chess>,
    },
    /// Open the first game in PGN text.
    OpenPgnText {
        /// The PGN to read.
        text: String,
    },
    /// Open a finished game from its public link.
    OpenGameLink {
        /// The link entered by the player.
        link: String,
    },
    /// Open a copy of a stored game in a board tab.
    OpenDatabaseGame(DatabaseGameTarget),
    /// Add the previewed moves of a stored game to the notation as one variation.
    AddDatabaseVariation(DatabaseVariation),
    /// Add a whole stored game to the notation of an open board as one variation.
    InsertGame(InsertedGame),
    /// Name a stored game at the current place of an open board and keep a copy of the game.
    CiteGame(InsertedGame),
    /// Find main-line moves and games at the displayed board position.
    SearchDatabasePosition(DatabasePositionQuery),
    /// Compare main-line continuations in several native collections.
    CompareDatabasePosition(DatabaseComparisonQuery),
    /// Check the selected moves against one reference collection.
    CheckDatabaseLine(DatabaseLineQuery),
    /// Ask one provider for stored analysis of the displayed position.
    LookupCloud(CloudLookup),
    /// Add one of this board's stored lines to the notation.
    AddCloudVariation(CloudVariation),
    /// Look up the board position the player selected.
    LookupTablebase {
        /// The open game on the board.
        game: usize,
        /// The position revision the board displayed.
        revision: usize,
        /// Sends the position to Lichess. Otherwise only the player's files answer.
        online: bool,
    },
    /// Get the current game as PGN text.
    GamePgn {
        /// The open game's number.
        game: usize,
    },
    /// Set or clear one field of the game data.
    SetTag {
        /// The number from the new-game answer.
        game: usize,
        /// The field to edit.
        tag: EditableTag,
        /// The field's value. Empty text removes the tag.
        text: String,
    },
    /// Set the game's result tag and move-text marker together.
    SetResult {
        /// The number from the new-game answer.
        game: usize,
        /// The result to record.
        result: GameResult,
    },
    /// Play a board move in an open game.
    PlayMove {
        /// The number from the new-game answer.
        game: usize,
        /// The position that supplied a suggested move, when applicable.
        #[ts(optional)]
        revision: Option<usize>,
        /// The square the piece moves from.
        #[serde(with = "square")]
        #[ts(as = "String")]
        from: Square,
        /// The square the piece moves to.
        #[serde(with = "square")]
        #[ts(as = "String")]
        to: Square,
        /// The new piece when a pawn promotes.
        promotion: Option<Promotion>,
    },
    /// Show the position reached by the sequence of choices.
    GoTo {
        /// The number from the new-game answer.
        game: usize,
        /// One choice per ply, starting from the initial position.
        place: Vec<usize>,
    },
    /// Apply a notation menu action without navigating to its target.
    EditMove(MoveEdit),
    /// Replace the comment at the current place.
    SetComment {
        /// The number from the new-game answer.
        game: usize,
        /// The new text. Empty text leaves just the shapes.
        text: String,
    },
    /// Replace the colored squares and arrows at the current place.
    SetShapes(#[ts(as = "zobrist_board::ShapeEditFields")] ShapeEdit),
    /// Replace the symbol that annotates the current move.
    SetMoveSymbol {
        /// The number from the new-game answer.
        game: usize,
        /// The move symbol to keep, or none to remove it.
        symbol: Option<MoveSymbol>,
    },
    /// Replace the symbol that evaluates the current position.
    SetPositionSymbol {
        /// The number from the new-game answer.
        game: usize,
        /// The position symbol to keep, or none to remove it.
        symbol: Option<PositionSymbol>,
    },
    /// Take back the last change to the game.
    Undo {
        /// The number from the new-game answer.
        game: usize,
    },
    /// Restore the last change taken back.
    Redo {
        /// The number from the new-game answer.
        game: usize,
    },
    /// Promote the current variation one level.
    PromoteVariation {
        /// The number from the new-game answer.
        game: usize,
    },
    /// Delete the current variation.
    DeleteVariation {
        /// The number from the new-game answer.
        game: usize,
    },
    /// Delete the moves after the current place.
    DeleteRest {
        /// The number from the new-game answer.
        game: usize,
    },
    /// Close an open game.
    CloseGame {
        /// The number from the new-game answer.
        game: usize,
    },
    /// List the games of a PGN file.
    OpenPgnFile {
        /// The path as it was typed.
        path: String,
    },
    /// Create a new, empty PGN file where nothing is yet.
    CreatePgnFile {
        /// The path as it was typed.
        path: String,
    },
    /// Delete the confirmed row from the listed version of its file.
    DeletePgnGame(ListedPgnGame),
    /// Open one game of a PGN file as an open game of the app.
    OpenGame {
        /// The path of the file.
        path: String,
        /// The number of the game in the file, counting from 1.
        #[ts(type = "number")]
        number: u64,
    },
    /// Save an open game into its place in its PGN file or its database.
    SaveGame {
        /// The open game's number.
        game: usize,
    },
    /// Save an open game as the last game of a file.
    SaveGameAs {
        /// The open game's number.
        game: usize,
        /// The path of the file. Rust creates the file when nothing is there.
        path: String,
    },
    /// Append the confirmed version of an open game to a registered collection.
    AppendDatabaseGame {
        /// The open game's number.
        game: usize,
        /// The database explicitly selected in the save dialog.
        path: PathBuf,
        /// The editor revision shown when the player confirmed the copy.
        #[serde(rename = "editRevision")]
        edit_revision: usize,
    },
    /// Find moves in the repertoire for the side to move.
    RepertoireMoves(RepertoireQuery),
}

/// What Rust answers. Each case has the name of its request.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
#[ts(export)]
pub enum Response {
    /// The Assistant after an action.
    Assistant {
        /// Everything its window shows.
        assistant: AssistantSnapshot,
    },
    /// Available events in broadcast order.
    ListBroadcasts {
        /// Live or recent tournaments.
        events: Vec<BroadcastEvent>,
        /// Why the list could not be loaded.
        error: Option<String>,
    },
    /// Started rounds of one tournament.
    ListBroadcastRounds {
        /// Rounds available for viewing.
        rounds: Vec<BroadcastRound>,
        /// Why the rounds could not be loaded.
        error: Option<String>,
    },
    /// A snapshot of one round.
    LoadBroadcastRound {
        /// Identifies the edition shown to the player.
        snapshot: String,
        /// Boards in broadcast order.
        games: Vec<BroadcastGame>,
        /// Why the games could not be loaded.
        error: Option<String>,
    },
    /// A board copy independent of future refreshes.
    OpenBroadcastGame {
        /// The game at the requested position.
        opened: Option<OpenedGame>,
        /// Why the game could not be opened.
        error: Option<String>,
    },
    /// The result of saving a game or round.
    SaveBroadcastGames {
        /// New games written.
        #[ts(type = "number")]
        saved: u64,
        /// Games already saved.
        #[ts(type = "number")]
        skipped: u64,
        /// Why the games could not be saved.
        error: Option<String>,
    },
    /// How comments name the games in Reference Games.
    ListCitations {
        /// Absent before the first citation.
        path: Option<PathBuf>,
        /// Every game with something to cite, in the order of the collection.
        games: Vec<CitedGame>,
    },
    /// The Lichess studies in the library.
    ListLibraryStudies {
        /// The database of each study, by the ID of the study.
        studies: BTreeMap<String, PathBuf>,
    },
    /// Current profile metadata by path.
    LibraryCards {
        /// Personal collection settings.
        cards: BTreeMap<PathBuf, CollectionCard>,
        /// The player's tags, by name.
        tags: Vec<CollectionTag>,
    },
    /// The player's tags after a change.
    EditCollectionTags {
        /// Every tag that a collection has, by name.
        tags: Vec<CollectionTag>,
    },
    /// Updated profile metadata by path.
    SaveCollectionCard {
        /// Personal collection settings after the edit.
        cards: BTreeMap<PathBuf, CollectionCard>,
    },
    /// A stored game to look through beside its list.
    PreviewDatabaseGame {
        /// The game with its comments, symbols and variations.
        game: DatabaseGame,
        /// The board at the start and after each move, in the order of the notation.
        positions: Vec<PreviewPosition>,
    },
    /// A game of a PGN file to look through beside its list.
    PreviewPgnGame {
        /// The game with its comments, symbols and variations.
        game: DatabaseGame,
        /// The board at the start and after each move, in the order of the notation.
        positions: Vec<PreviewPosition>,
    },
    /// A new collection or independent backup.
    ComposeDatabase {
        /// File created.
        path: PathBuf,
        /// Number of games written.
        #[ts(type = "number")]
        games: u64,
        /// The list after registration. Backups have no registration.
        entries: Option<Vec<DatabaseEntry>>,
    },
    /// The selected collection games after copying, exporting or saving them for training.
    UseDatabaseGames {
        /// Full PGN to copy. Absent after an export or a new Training collection.
        text: Option<String>,
    },
    /// The selected games with their whole notation.
    ReadDatabaseGames {
        /// In the order of the request.
        games: Vec<DatabaseGame>,
    },
    /// Whose mistakes a collection can show.
    ListExercisePlayers {
        /// Those with the most games, in this order.
        players: Vec<String>,
        /// The one with more games than anybody else, whose own collection this probably is.
        owner: Option<String>,
        /// Whether the first game is a puzzle, and the others probably are too.
        puzzles: bool,
    },
    /// Marked mistakes for the page Tactics.
    ListExercises {
        /// In the order of the games. They do not tell the better moves.
        exercises: Vec<Exercise>,
        /// The game to continue from, unless this was the last one.
        #[ts(type = "number | null")]
        next: Option<NonZeroU64>,
    },
    /// What a move in an exercise is worth, or its solution.
    AnswerExercise {
        /// Holds the better lines only once the exercise is over.
        answer: ExerciseAnswer,
    },
    /// Puzzles for the page Tactics.
    ListPuzzles {
        /// In the order of the games. They do not tell the solutions.
        puzzles: Vec<Puzzle>,
        /// The number of the last game looked at. Those without a puzzle are left out.
        #[ts(type = "number")]
        seen: u64,
        /// The puzzles left out because the player knows them for now.
        known: usize,
        /// When the first of those comes back, in seconds since 1970.
        #[ts(type = "number | null")]
        due: Option<u64>,
        /// The game to continue from, unless this was the last one.
        #[ts(type = "number | null")]
        next: Option<NonZeroU64>,
    },
    /// What a move in a puzzle is worth, or its solution.
    AnswerPuzzle {
        /// Holds the solution only once the puzzle is over.
        answer: PuzzleAnswer,
    },
    /// Where the training of a repertoire stands.
    TrainRepertoire {
        /// With the next question, if one is left.
        training: Training,
    },
    /// The games of a repertoire that count for one side only, by their numbers.
    RepertoireColors {
        /// Those that the player trains as White.
        #[ts(type = "Array<number>")]
        white: Vec<NonZeroU64>,
        /// Those that the player trains as Black.
        #[ts(type = "Array<number>")]
        black: Vec<NonZeroU64>,
    },
    /// What a move in a training is worth.
    AnswerTraining {
        /// Holds the moves of the repertoire only once the question is over.
        answer: TrainingAnswer,
    },
    /// The print dialog of the system was asked to open.
    PrintPages,
    /// The analysis of the selected games after its end.
    AnalyseDatabaseGames {
        /// The finished games and what became of them.
        analysis: GameAnalysis,
    },
    /// The same analysis after another attempt to save its games.
    SaveAnalysedGames {
        /// The finished games and what became of them.
        analysis: GameAnalysis,
    },
    /// Whether the player needs to wait for a background task before quitting.
    PrepareToClose {
        /// The sentence to show while waiting.
        message: Option<&'static str>,
    },
    /// The boards in tab order after restoring the session.
    RestoreBoards {
        /// The games and their pictures at the saved places.
        boards: Vec<BoardPicture>,
        /// The selected runtime game number, when a board was selected.
        selected: Option<usize>,
        /// Where to find the original session if any part could not be restored.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        warning: Option<String>,
    },
    /// The settled session is ready for the next start.
    CheckpointBoards,
    /// The session was written and the window can close.
    QuitWithBoards,
    /// The result of one explicit lookup at a cloud engine.
    LookupCloud {
        /// Stored lines or the reason they are unavailable.
        answer: CloudAnswer,
    },
    /// The result of selecting a stored line.
    AddCloudVariation {
        /// Whether the notation changed.
        answer: VariationAnswer,
    },
    /// The result of adding the engine row selected on the board.
    AddEngineVariation {
        /// Whether anything changed in the game.
        answer: VariationAnswer,
    },
    /// The analysis of an open game.
    ReviewGame {
        /// Its progress or its result.
        review: GameReview,
    },
    /// The answer to a guess in an open game.
    GuessMove {
        /// The verdict, the hint or the next question.
        answer: GuessAnswer,
    },
    /// How strong an engine can play.
    EngineStrengths {
        /// Its ratings, weakest first. Empty if it only plays at its full strength.
        ratings: Vec<i32>,
    },
    /// The board of a new game against an engine.
    PlayEngine {
        /// Absent when the game with the first position is no longer open.
        opened: Option<OpenedGame>,
    },
    /// The game against an engine after an action.
    EngineGame {
        /// What became of it.
        answer: EngineGameAnswer,
    },
    /// The grades of the moves at the current position of an open game.
    LiveAnalysis {
        /// What the engine has found so far.
        analysis: LiveAnalysis,
    },
    /// The state of one search at one position.
    Analysis {
        /// Tagged with the game, revision and search generation.
        snapshot: AnalysisSnapshot,
    },
    /// The optional Zobrist session for this process.
    ZobristAccount {
        /// The row shown on User.
        row: ZobristRow,
    },
    /// The state of the linked Lichess account.
    LichessAccount {
        /// The row shown on User.
        row: LichessRow,
    },
    /// Local snapshot for Files, without consuming a sign-in notice.
    LichessStudyAccount {
        /// Display name of the linked player.
        name: Option<String>,
        /// The browser sign-in is still in progress.
        pending: bool,
    },
    /// Studies owned by the connected player.
    ListLichessStudies {
        /// Available studies in the order returned by Lichess.
        studies: Vec<LichessStudy>,
    },
    /// A local copy of all chapters.
    ImportLichessStudy(DatabaseImport),
    /// Opening statistics from the selected Lichess database.
    LookupExplorer {
        /// The continuations at this position or a reason for refusal.
        answer: ExplorerAnswer,
    },
    /// One Lichess example, opened at the matching position.
    OpenExplorerGame {
        /// The opened board or a reason for refusal.
        answer: OpenGameLinkAnswer,
    },
    /// The collections Zobrist Cloud lists for the preview access of this run.
    ConnectCloud {
        /// The collections or a refusal.
        answer: CloudConnection,
    },
    /// The moves and games at a board position in one Zobrist Cloud collection.
    SearchCloudPosition {
        /// One page of matches or a refusal.
        answer: CloudSearchAnswer,
    },
    /// One Zobrist Cloud game, checked against the board and held for opening.
    PrepareCloudGame {
        /// The ticket to accept or a refusal.
        answer: CloudPrepareAnswer,
    },
    /// The prepared Zobrist Cloud game, opened at the matching position.
    AcceptCloudGame {
        /// The opened board or a refusal.
        answer: CloudOpenAnswer,
    },
    /// One fixed page of the Zobrist Cloud archive credit, handed to the browser.
    OpenCloudCredit {
        /// Whether the system took the address.
        opened: bool,
    },
    /// The copies of cloud collections on this device and their downloads.
    ListCloudCopies {
        /// In the order of their collections.
        copies: Vec<CloudCopy>,
    },
    /// The cloud collections that the player can download.
    OfferCloudCopies {
        /// Files with their sizes or a refusal.
        answer: CloudOffers,
    },
    /// A download has ended or stopped.
    DownloadCloudCopy {
        /// All copies afterwards.
        copies: Vec<CloudCopy>,
    },
    /// A download has lost its permission to go on.
    PauseCloudCopy {
        /// All copies afterwards.
        copies: Vec<CloudCopy>,
    },
    /// An unfinished download was deleted.
    CancelCloudCopy {
        /// All copies afterwards.
        copies: Vec<CloudCopy>,
    },
    /// Public games added to the chosen PGN.
    DownloadLichessGames {
        /// Number published, including zero for an empty export.
        #[ts(type = "number")]
        added: u64,
        /// The local name of the destination file.
        file: String,
        /// A history warning after a successful append.
        warning: Option<String>,
    },
    /// New public games added to the collection of the linked Lichess account.
    ImportLichessGames {
        /// Games added after the games the collection already had.
        #[ts(type = "number")]
        added: u64,
        /// Games the collection already had, known by their Lichess ID.
        #[ts(type = "number")]
        skipped: u64,
        /// Games that zobrist could not read completely, such as a chess variant.
        #[ts(type = "number")]
        #[serde(rename = "leftOut")]
        left_out: u64,
        /// The collection of the account. It exists once a game was added.
        path: PathBuf,
    },
    /// The public Chess.com name saved on this device.
    ChessComSource {
        /// Absent when no name is saved. Nobody has verified who owns the name.
        name: Option<String>,
    },
    /// The public Chess.com name after saving it.
    SaveChessComSource {
        /// The name in the form Chess.com uses in its addresses.
        name: Option<String>,
    },
    /// The public Chess.com name after removing it.
    RemoveChessComSource {
        /// Absent because no name is saved any more.
        name: Option<String>,
    },
    /// New public games of one month added to the collection of the saved Chess.com name.
    ImportChessComGames {
        /// Games added after the games the collection already had.
        #[ts(type = "number")]
        added: u64,
        /// Games the collection already had, known by their Chess.com ID.
        #[ts(type = "number")]
        skipped: u64,
        /// Games that zobrist could not read completely, such as a chess variant.
        #[ts(type = "number")]
        #[serde(rename = "leftOut")]
        left_out: u64,
        /// The collection of the name. It exists once a game was added.
        path: PathBuf,
    },
    /// Whether the running Chess.com import was stopped.
    CancelChessComImport {
        /// False when no import was running or it had already begun to publish.
        cancelled: bool,
    },
    /// The version of zobrist.
    Version {
        /// The version of this crate.
        version: String,
    },
    /// The newly opened game.
    NewGame {
        /// The game's number for this run of the app.
        game: usize,
        /// The picture at the starting position.
        picture: GamePicture,
    },
    /// The position being set up, including its FEN.
    DescribePosition {
        /// Absent when the input does not have the form of a position.
        draft: Option<PositionDraft>,
    },
    /// The position after accepting or refusing the FEN.
    SetStartPosition {
        /// Absent when the game is no longer open.
        change: Option<PositionChange>,
    },
    /// The first game read from the supplied text.
    OpenPgnText {
        /// Absent when the text contains no game.
        opened: Option<OpenedGame>,
        /// How many games the text holds after the opened one.
        further: usize,
    },
    /// The fetched game or the reason it could not be opened.
    OpenGameLink {
        /// The outcome of the fetch.
        answer: OpenGameLinkAnswer,
    },
    /// A link for [`Request::OpenGameLink`]. Each one is handed out once.
    TakeGameLink {
        /// Absent when no link is left.
        link: Option<String>,
    },
    /// The new board tab, or the reason the collection game could not open.
    OpenDatabaseGame {
        /// Opening a native game never attaches a PGN save target.
        answer: OpenGameAnswer,
    },
    /// The result of copying previewed moves from a stored game.
    AddDatabaseVariation {
        /// Whether the notation changed.
        answer: VariationAnswer,
    },
    /// The result of inserting a whole stored game.
    InsertGame {
        /// Whether the notation changed.
        answer: InsertGameAnswer,
    },
    /// The result of citing a stored game.
    CiteGame {
        /// Whether the board and the collection Reference Games name the game.
        answer: CiteGameAnswer,
    },
    /// Continuations and games at the requested position, or a refusal.
    SearchDatabasePosition {
        /// Matches in the selected collection.
        answer: DatabasePositionAnswer,
    },
    /// Continuations and a page of games across the selected collections.
    CompareDatabasePosition {
        /// Matches for this board position or a refusal.
        answer: DatabaseComparisonAnswer,
    },
    /// The selected move and the first gap in this reference.
    CheckDatabaseLine {
        /// Evidence from the selected collection or a refusal.
        answer: DatabaseLineAnswer,
    },
    /// The outcomes for the position and its moves, or a refusal.
    LookupTablebase {
        /// The answer to this board's lookup.
        answer: TablebaseAnswer,
    },
    /// The PGN text or the reason it could not be written.
    GamePgn(PgnExport),
    /// The game after the editor accepts or refuses the tag edit.
    SetTag {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after setting the result.
    SetResult {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after the editor accepts or refuses the move.
    PlayMove {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after the editor accepts or refuses the place.
    GoTo {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after setting or refusing a comment.
    SetComment {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after setting or refusing the shapes.
    SetShapes {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after setting or refusing a move symbol.
    SetMoveSymbol {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after a move menu edit.
    EditMove {
        /// Absent if the game closed, the menu was stale or the edit was refused.
        picture: Option<GamePicture>,
    },
    /// The game after setting or refusing a position symbol.
    SetPositionSymbol {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after the undo request.
    Undo {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after the redo request.
    Redo {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after the request to promote the variation.
    PromoteVariation {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after the request to delete the variation.
    DeleteVariation {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game after the request to delete the remaining moves.
    DeleteRest {
        /// Absent when the game is no longer open.
        picture: Option<GamePicture>,
    },
    /// The game is closed.
    CloseGame,
    /// The board preferences for this device.
    GetBoardAppearance {
        /// The saved preferences, or the defaults on first use.
        appearance: BoardAppearance,
    },
    /// The board preferences after a successful save.
    SetBoardAppearance {
        /// The preferences to apply to every board.
        appearance: BoardAppearance,
    },
    /// Whether the player still has to be welcomed.
    IsNewPlayer {
        /// True from the first start on this device until the welcome ends.
        new: bool,
    },
    /// The welcome will not show again.
    EndWelcome,
    /// The packages of ready-made puzzles.
    ListPuzzlePackages {
        /// In the order of their ratings. None where Zobrist cannot use packages.
        packages: Option<Vec<PuzzlePackage>>,
    },
    /// The download of a package is over.
    DownloadPuzzlePackage {
        /// Whether the package is on this device. It is not after the player stopped the download.
        downloaded: bool,
    },
    /// How far the download is.
    PollPuzzleDownload {
        /// Absent while no download runs.
        download: Option<PuzzleDownload>,
    },
    /// The download was stopped, or none ran.
    CancelPuzzleDownload,
    /// The package is no longer on this device.
    RemovePuzzlePackage,
    /// A package is open.
    OpenPuzzlePackage {
        /// Where the player can start, from the lowest rating up.
        starts: Vec<PuzzleStart>,
    },
    /// The next puzzles of a package.
    ListPackagePuzzles {
        /// In the order of their ratings. They do not tell the solutions.
        puzzles: Vec<PackagePuzzle>,
        /// The puzzles left out because the player knows them for now.
        known: u32,
        /// When the first of those comes back, in seconds since 1970.
        #[ts(type = "number | null")]
        due: Option<u64>,
        /// The puzzle to continue from, unless this was the last one.
        next: Option<u32>,
    },
    /// What a move in a puzzle of a package is worth, or its solution.
    AnswerPackagePuzzle {
        /// Holds the solution only once the puzzle is over.
        answer: PuzzleAnswer,
    },
    /// The new board tab with a puzzle of a package.
    OpenPackagePuzzle {
        /// The game is a copy that belongs to no file.
        answer: OpenGameAnswer,
    },
    /// The executable path selected on this computer.
    PickEnginePath {
        /// Absent after cancellation.
        path: Option<std::path::PathBuf>,
    },
    /// The engines registered on this computer.
    EngineInventory {
        /// The default comes first.
        entries: Vec<EngineEntry>,
        /// Official builds for this computer.
        offers: Vec<EngineOffer>,
    },
    /// Latest stable upstream tags for supported projects.
    CheckEngineUpdates {
        /// Metadata only. Installation still requires a package from the catalog.
        releases: Vec<ReleaseCheck>,
    },
    /// Whether cancellation won the race with publication.
    CancelEngineDownload {
        /// True while the download could still be abandoned.
        abandoned: bool,
    },
    /// Progress of the single active engine installation.
    PollEngineDownload {
        /// Bytes received, up to the pinned file size.
        received: u32,
    },
    /// Whether cancellation came before the last table.
    CancelTablebaseDownload {
        /// True while the download could still be abandoned.
        abandoned: bool,
    },
    /// Progress of the tablebase download.
    PollTablebaseDownload {
        /// Bytes received, or nothing while no download runs.
        received: Option<u32>,
    },
    /// The path the player chose, or nothing after cancellation.
    PickPgnPath {
        /// The absolute path returned by the system.
        path: Option<std::path::PathBuf>,
    },
    /// The selected file and how to open or import it.
    PickCollectionFile {
        /// Absent after cancellation.
        file: Option<CollectionFile>,
    },
    /// The chosen native database, or nothing after cancellation.
    PickDatabasePath {
        /// The absolute path returned by the system.
        path: Option<std::path::PathBuf>,
    },
    /// The next file that another app gave to the app on a phone.
    TakeReceivedFile {
        /// The copy to import, or none if no app sent one since the last request.
        path: Option<std::path::PathBuf>,
    },
    /// The chosen PGN, ZIP or Zstandard PGN, or nothing after cancellation.
    PickDatabaseSource {
        /// The absolute path returned by the system.
        path: Option<std::path::PathBuf>,
    },
    /// Latest counts from one PGN import, identified by its destination.
    PollDatabaseImport {
        /// True while the worker is preparing or publishing the collection.
        running: bool,
        /// Number of games read so far, including recoverable games.
        #[ts(type = "number")]
        games: u64,
        /// Number of damaged games and runs of stray text so far.
        problems: usize,
        /// First diagnostic, in source order.
        #[serde(rename = "firstProblem")]
        first_problem: Option<String>,
    },
    /// The latest analysis of selected games in this session.
    PollGameAnalysis {
        /// Absent before the first one.
        analysis: Option<GameAnalysis>,
    },
    /// The analysis ends after what the engine does now.
    StopGameAnalysis,
    /// The games that could not be saved are gone.
    DiscardAnalysedGames,
    /// Whether the PGN import stopped before publication.
    CancelDatabaseImport {
        /// When true, the import can no longer create the destination.
        abandoned: bool,
    },
    /// The chosen CBH or 2CBH header, or nothing after cancellation.
    PickChessBaseSource {
        /// The absolute path returned by the system.
        path: Option<std::path::PathBuf>,
    },
    /// Whether this import was still running when cancellation was requested.
    CancelChessBaseImport {
        /// False if the request arrived before startup or after completion.
        running: bool,
    },
    /// The library location or the result of a deliberate profile import.
    LocalLibrary {
        /// Only display information crosses this boundary.
        result: LibraryResult,
    },
    /// The folder with the player's tablebase files.
    TablebaseFiles {
        /// The folder and what it holds.
        files: TablebaseFiles,
    },
    /// The chosen destination for a new database, or nothing after cancellation.
    PickNewDatabasePath {
        /// The absolute path returned by the system.
        path: Option<std::path::PathBuf>,
    },
    /// The native databases registered on this device.
    ListDatabases {
        /// Names and locations of the registered collections.
        entries: Vec<DatabaseEntry>,
    },
    /// The PGNs in the chosen ZIP, in archive order.
    ListDatabaseMembers {
        /// Full member names and checksums to preserve the player's choice.
        members: Vec<DatabaseMember>,
    },
    /// One page of the selected collection's matching games.
    ListDatabaseGames {
        /// Rows in the requested order, with their original game numbers.
        rows: Vec<GameRow>,
        /// Number of matches across all pages.
        total: usize,
    },
    /// One page of the players or tournaments in the selected collection.
    ListDatabaseNames {
        /// Rows in the requested order.
        rows: Vec<DatabaseNameRow>,
        /// Number of names across all pages.
        total: usize,
    },
    /// The openings of one player in the selected collection.
    PreparePlayer {
        /// What the player does with White.
        white: PreparedSide,
        /// What the player does with Black.
        black: PreparedSide,
    },
    /// The updated list and count from the selected database.
    AddDatabase {
        /// Names and locations after registration.
        entries: Vec<DatabaseEntry>,
        /// The verified number of games, or none while an earlier format is being converted.
        #[ts(type = "number | null")]
        games: Option<u64>,
    },
    /// The published and registered PGN import.
    ImportDatabase(DatabaseImport),
    /// The published and registered games of a pasted text.
    ImportPgnText(DatabaseImport),
    /// A verified CBH or 2CBH import and its audit report.
    ImportChessBase {
        /// The registered collections after the import.
        entries: Vec<DatabaseEntry>,
        /// The newly saved native database.
        path: std::path::PathBuf,
        /// The adjacent record-by-record JSON Lines report.
        audit: std::path::PathBuf,
        /// Number of playable games in the new collection.
        games: u32,
        /// Source records skipped because they were not games.
        skipped: u32,
        /// Number of records with at least one conversion warning.
        warnings: u32,
        /// Any problem cleaning up the staging folder.
        cleanup: Option<String>,
    },
    /// The path that Rust chose for a new database.
    PlaceNewDatabase {
        /// A name that is free in the library.
        path: PathBuf,
    },
    /// The result of opening the selected native database.
    InspectDatabase {
        /// The verified number of games, or none while an earlier format is being converted.
        #[ts(type = "number | null")]
        games: Option<u64>,
    },
    /// The sizes of the listed databases.
    CountGames {
        /// In the order of the request, with none for a database that cannot be read as it is.
        #[ts(type = "Array<number | null>")]
        games: Vec<Option<u64>>,
    },
    /// The file manager received the selected location.
    RevealDatabase,
    /// The whole database left the app as PGN.
    ExportDatabase {
        /// How many games it holds, or none if the player closed the dialog.
        #[ts(type = "number | null")]
        games: Option<u64>,
    },
    /// The remaining databases after forgetting an entry.
    RemoveDatabase {
        /// Names and locations after removal.
        entries: Vec<DatabaseEntry>,
    },
    /// The saved references.
    GetFileCollection {
        /// The list or the available recovery action.
        collection: FileCollection,
    },
    /// The result of the player's request to recover the collection list.
    RecoverFileCollection {
        /// The recovered entries or the reason recovery could not complete.
        collection: FileCollection,
    },
    /// The files the player recently opened.
    GetRecentFiles {
        /// Up to ten PGN files, newest first.
        entries: Vec<CollectionEntry>,
    },
    /// The PGN selected on Home or Files, or the refusal.
    OpenListedPgnFile {
        /// The file with its games or why it could not be opened.
        answer: PgnFileAnswer,
    },
    /// Earlier states of this PGN, most recent first.
    ListPgnStates {
        /// A damaged state still has its number.
        states: Vec<EarlierState>,
    },
    /// The current file as seen when the player chose a state.
    PreparePgnRestore {
        /// Identifies the bytes the player is about to replace.
        stamp: String,
    },
    /// The chosen state is now on disk.
    RestorePgnState,
    /// The collection and the selected file or folder after applying the picker result.
    AddPgnPath {
        /// The new selection or the reason the file operation was refused.
        answer: AddedPgnPath,
    },
    /// The file dropped on the window or the reason the drop was refused.
    DropPgnPaths {
        /// The same selection as opening a PGN from the picker.
        answer: AddedPgnPath,
    },
    /// The immediate PGN files and subfolders of a folder.
    ReadPgnFolder {
        /// Folders first, then files, in name order.
        entries: Vec<CollectionEntry>,
    },
    /// The file with its games, or the refusal.
    OpenPgnFile {
        /// What the page Files shows next.
        answer: PgnFileAnswer,
    },
    /// The new file without games, or the refusal.
    CreatePgnFile {
        /// What the page Files shows next.
        answer: PgnFileAnswer,
    },
    /// Updated tab bindings after publication, or the reason deletion was refused.
    DeletePgnGame {
        /// The result of confirming deletion.
        answer: DeletePgnGameAnswer,
    },
    /// The open game, or the refusal.
    OpenGame {
        /// The game and its picture, or why there is none.
        answer: OpenGameAnswer,
    },
    /// The game after it was saved into its place, or the refusal.
    SaveGame {
        /// Absent when the game is no longer open.
        answer: Option<SaveGameAnswer>,
    },
    /// The game after it was saved as the last game of a file, or the refusal.
    SaveGameAs {
        /// Absent when the game is no longer open.
        answer: Option<SaveGameAnswer>,
    },
    /// A native copy has no in-place PGN save target.
    AppendDatabaseGame {
        /// Absent when the game is no longer open.
        answer: Option<SaveGameAnswer>,
    },
    /// The squares a player can try before committing to a move.
    RepertoireMoves(RepertoireHints),
}

/// The complete picture after a request to set the start position.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct PositionChange {
    picture: GamePicture,
    refused: bool,
}

/// A newly opened game and the reader's first problem, if any.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct OpenedGame {
    game: usize,
    picture: GamePicture,
    problem: Option<String>,
}

/// The result of opening a public game link or explorer example.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum OpenGameLinkAnswer {
    /// The game was opened without a local file.
    Opened {
        /// The game's number for this run of the app.
        game: usize,
        /// The picture at the requested position.
        picture: Box<GamePicture>,
    },
    /// The link did not produce a finished game.
    Refused {
        /// The reason to show the player.
        reason: String,
    },
}

/// The result of writing an open game to PGN.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(untagged)]
pub enum PgnExport {
    /// The game as PGN, including its final newline.
    Text {
        /// Absent when the game is no longer open.
        text: Option<String>,
    },
    /// The game could not be written as PGN.
    Error {
        /// The writer's explanation.
        error: String,
    },
}

impl From<Option<&OpenGame>> for PgnExport {
    fn from(board: Option<&OpenGame>) -> Self {
        let Some(board) = board else {
            return Self::Text { text: None };
        };
        match pgn_text(board.editor.game()) {
            Ok(text) => Self::Text { text: Some(text) },
            Err(error) => Self::Error {
                error: error.to_string(),
            },
        }
    }
}

/// Everything the view draws for one open game, with its place in a file or a database.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GamePicture {
    revision: usize,
    tablebase_unavailable_reason: Option<String>,
    #[serde(flatten)]
    editor: EditorPicture,
    /// A loaded copy can be saved to a PGN even before the first edit.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    can_save_copy: Option<bool>,
    /// The native source, kept separate from writable PGN bindings.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    database: Option<PathBuf>,
    /// The game's number in that database, where a save writes it back.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    database_number: Option<NonZeroU64>,
    #[serde(flatten)]
    saved: SavedState,
}

impl GamePicture {
    fn from_editor(editor: &GameEditor, file: &GameSource, revision: usize) -> Self {
        Self {
            revision,
            tablebase_unavailable_reason: tablebase::unavailable_reason(editor.position()),
            editor: editor.into(),
            can_save_copy: matches!(file, GameSource::Copy(..)).then_some(true),
            database: file.database().map(|source| source.path.clone()),
            database_number: file.database().and_then(|source| source.number),
            saved: SavedState::of(editor.game(), file),
        }
    }
}

/// The open games of one run of the app.
pub struct Games {
    open_games: BTreeMap<usize, OpenGame>,
    next_number: usize,
}

impl Default for Games {
    fn default() -> Self {
        Self {
            open_games: BTreeMap::new(),
            next_number: 1,
        }
    }
}

impl Games {
    fn open(&mut self, game: Game, file: GameSource) -> (usize, GamePicture) {
        let open = OpenGame::new(GameEditor::new(game), file);
        let picture = open.picture();
        (self.insert(open), picture)
    }

    fn insert(&mut self, open: OpenGame) -> usize {
        let number = self.next_number;
        self.next_number = number.strict_add(1);
        self.open_games.insert(number, open);
        number
    }

    fn open_pgn_text(&mut self, text: &str) -> Response {
        let (opened, further) = self.open_pgn(text);
        Response::OpenPgnText { opened, further }
    }

    /// Opens the first game of the text and counts the games after it.
    fn open_pgn(&mut self, text: &str) -> (Option<OpenedGame>, usize) {
        let Some(PastedGame {
            game,
            problem,
            further,
        }) = first_game(text)
        else {
            return (None, 0);
        };
        let source = GameSource::copy_of(&game);
        let (game, picture) = self.open(game, source);
        let opened = OpenedGame {
            game,
            picture,
            problem,
        };
        (Some(opened), further)
    }

    fn edit_move(&mut self, edit: MoveEdit) -> Option<GamePicture> {
        let open = self.open_games.get_mut(&edit.game)?;
        let revision = open.position.revision;
        open.edit(|editor| edit.apply(editor, revision))?;
        Some(open.picture())
    }

    fn edit<T>(
        &mut self,
        game: usize,
        change: impl FnOnce(&mut GameEditor) -> T,
    ) -> Option<GamePicture> {
        self.edit_at(game, None, change)
    }

    fn edit_at<T>(
        &mut self,
        game: usize,
        revision: Option<usize>,
        change: impl FnOnce(&mut GameEditor) -> T,
    ) -> Option<GamePicture> {
        let open = self.open_games.get_mut(&game)?;
        if revision.is_none_or(|expected| expected == open.position.revision) {
            let _result = open.edit(change);
        }
        // A refused edit leaves the editor at the position the view should draw.
        Some(open.picture())
    }

    /// Answers a request one step after the other. The app does not call this, because it
    /// would hold the lock on its games during file or network I/O. It calls
    /// [`SharedGames::answer`].
    #[must_use]
    pub fn answer(&mut self, request: Request) -> Response {
        match self.begin(request, &SaveHistory::default()) {
            FirstStep::Answer(response) => *response,
            FirstStep::BlockingWork(work) => work()(self),
        }
    }

    fn new_game(&mut self) -> Response {
        let new = GameBuilder::new(Vec::new(), Chess::default()).finish(Outcome::Unknown);
        let (game, picture) = self.open(new, GameSource::New);
        Response::NewGame { game, picture }
    }

    fn set_start_position(&mut self, game: usize, fen: Option<Chess>) -> Response {
        Response::SetStartPosition {
            change: self.open_games.get_mut(&game).map(|open| {
                let refused = fen.is_none_or(|position| {
                    open.edit(|editor| editor.set_start_position(position).is_err())
                });
                PositionChange {
                    picture: open.picture(),
                    refused,
                }
            }),
        }
    }

    fn close(&mut self, game: usize) -> FirstStep {
        let Some(open) = self.open_games.remove(&game) else {
            return FirstStep::Answer(Box::new(Response::CloseGame));
        };
        FirstStep::blocking_work(move || {
            analysis::close(&open.analysis);
            |_| Response::CloseGame
        })
    }

    /// Applies the view's request and builds its answer before another request can edit the
    /// game. A request that waits for I/O only starts here.
    fn begin(&mut self, request: Request, history: &SaveHistory) -> FirstStep {
        FirstStep::Answer(Box::new(match request {
            Request::Version => Response::Version {
                version: env!("CARGO_PKG_VERSION").to_owned(),
            },
            Request::NewGame => self.new_game(),
            Request::DescribePosition { input } => Response::DescribePosition {
                draft: input.describe(),
            },
            Request::SetStartPosition { game, fen } => self.set_start_position(game, fen),
            Request::OpenPgnText { text } => self.open_pgn_text(&text),
            Request::OpenGameLink { link } => return open_game_link(link),
            Request::OpenDatabaseGame(target) => return target.open(),
            Request::AddDatabaseVariation(line) => return line.insert(self),
            Request::InsertGame(inserted) => return inserted.insert(),
            Request::CiteGame(cited) => return cited.cite(self, history),
            Request::SearchDatabasePosition(query) => return query.search(self),
            Request::CompareDatabasePosition(query) => return query.search(self),
            Request::RepertoireMoves(query) => return query.search(self),
            Request::CheckDatabaseLine(query) => return query.check(self),
            Request::LookupCloud(lookup) => return self.cloud(lookup),
            Request::AddCloudVariation(row) => Response::AddCloudVariation {
                answer: self.add_cloud_variation(&row),
            },
            Request::LookupTablebase {
                game,
                revision,
                online,
            } => return self.tablebase(game, revision, online, history.profile()),
            Request::GamePgn { game } => Response::GamePgn(self.open_games.get(&game).into()),
            Request::SetTag { game, tag, text } => Response::SetTag {
                picture: self.edit(game, |editor| editor.set_tag(tag.into(), &text)),
            },
            Request::SetResult { game, result } => Response::SetResult {
                picture: self.edit(game, |editor| editor.set_result(result.into())),
            },
            Request::PlayMove {
                game,
                revision,
                from,
                to,
                promotion,
            } => Response::PlayMove {
                picture: self.edit_at(game, revision, |editor| {
                    editor.play(from, to, promotion.map(Into::into))
                }),
            },
            Request::GoTo { game, place } => Response::GoTo {
                picture: self.edit(game, |editor| editor.go_to(Place(place))),
            },
            Request::EditMove(edit) => Response::EditMove {
                picture: self.edit_move(edit),
            },
            Request::SetComment { game, text } => Response::SetComment {
                picture: self.edit(game, |editor| editor.set_comment(&text)),
            },
            Request::SetShapes(edit) => Response::SetShapes {
                picture: self.edit(edit.game, |editor| editor.set_shapes(&edit.shapes)),
            },
            Request::SetMoveSymbol { game, symbol } => Response::SetMoveSymbol {
                picture: self.edit(game, |editor| {
                    editor.set_move_symbol(symbol.map(Into::into))
                }),
            },
            Request::SetPositionSymbol { game, symbol } => Response::SetPositionSymbol {
                picture: self.edit(game, |editor| {
                    editor.set_position_symbol(symbol.map(Into::into))
                }),
            },
            Request::Undo { game } => Response::Undo {
                picture: self.edit(game, GameEditor::undo),
            },
            Request::Redo { game } => Response::Redo {
                picture: self.edit(game, GameEditor::redo),
            },
            Request::PromoteVariation { game } => Response::PromoteVariation {
                picture: self.edit(game, GameEditor::promote),
            },
            Request::DeleteVariation { game } => Response::DeleteVariation {
                picture: self.edit(game, GameEditor::delete_variation),
            },
            Request::DeleteRest { game } => Response::DeleteRest {
                picture: self.edit(game, GameEditor::delete_rest),
            },
            Request::CloseGame { game } => return self.close(game),
            Request::OpenPgnFile { path } => return pgn_file::open(path),
            Request::CreatePgnFile { path } => return pgn_file::create(path),
            Request::DeletePgnGame(listed) => return game_file::delete(listed, history),
            Request::OpenGame { path, number } => return game_file::open(path, number),
            Request::SaveGame { game } => return game_file::save(self, game, history),
            Request::SaveGameAs { game, path } => return save_as(self, game, path, history),
            Request::AppendDatabaseGame {
                game,
                path,
                edit_revision,
            } => {
                return game_file::append_database(self, game, path, edit_revision, history);
            }
        }))
    }
}

fn open_game_link(link: String) -> FirstStep {
    FirstStep::blocking_work(move || {
        let fetched = zobrist_online::fetch_game(&link);
        move |games: &mut Games| Response::OpenGameLink {
            answer: match fetched {
                Ok(fetched) => {
                    let source = GameSource::copy_of(&fetched);
                    let (game, picture) = games.open(fetched, source);
                    OpenGameLinkAnswer::Opened {
                        game,
                        picture: Box::new(picture),
                    }
                }
                Err(refusal) => OpenGameLinkAnswer::Refused {
                    reason: refusal.to_string(),
                },
            },
        }
    })
}

/// How far a request got in its first step, which has the games.
enum FirstStep {
    Answer(Box<Response>),
    /// Only the final step of a file or network operation needs the games lock again.
    BlockingWork(Box<dyn FnOnce() -> LastStep + Send>),
}

type LastStep = Box<dyn FnOnce(&mut Games) -> Response + Send>;

impl FirstStep {
    fn blocking_work<Last>(work: impl FnOnce() -> Last + Send + 'static) -> Self
    where
        Last: FnOnce(&mut Games) -> Response + Send + 'static,
    {
        Self::BlockingWork(Box::new(move || Box::new(work())))
    }
}

/// The open games behind their lock, as the requests of the view share them.
#[derive(Default)]
pub struct SharedGames {
    broadcasts: std::sync::Mutex<broadcasts::Broadcasts>,
    long_tasks: std::sync::Mutex<long_tasks::LongTasks>,
    games: std::sync::Arc<Mutex<Games>>,
    one_save: Mutex<session::SessionFile>,
    restored_selection: OnceLock<Option<usize>>,
    file_rows: RwLock<()>,
    history: SaveHistory,
    game_links: session::GameLinks,
}

impl SharedGames {
    /// Enables PGN history for desktop saves, reporting a directory lookup failure at Save.
    #[must_use]
    pub fn with_history(directory: Result<PathBuf, String>) -> Self {
        Self {
            history: match directory {
                Ok(path) => SaveHistory::Directory(path),
                Err(reason) => SaveHistory::Unavailable(reason),
            },
            ..Self::default()
        }
    }

    /// Answers a request. It holds the lock on the games only for the steps that touch them.
    /// File and network I/O run between those steps, on a thread that may wait.
    pub async fn answer(&self, request: Request) -> tauri::Result<Response> {
        // A game read before a deletion belongs to its old row until its tab is registered.
        // Take the row lock first so a slow open cannot block saves to another file.
        let _opening = if matches!(request, Request::OpenGame { .. }) {
            Some(self.file_rows.read().await)
        } else {
            None
        };
        let _deleting = if matches!(request, Request::DeletePgnGame(_)) {
            Some(self.file_rows.write().await)
        } else {
            None
        };
        // A save publishes its file whole. Two saves into one file that overlap would each
        // publish it without the game of the other, so a save waits for the save before it.
        let saves = matches!(
            request,
            Request::SaveGame { .. }
                | Request::SaveGameAs { .. }
                | Request::AppendDatabaseGame { .. }
                | Request::CiteGame(_)
                | Request::DeletePgnGame(_)
        );
        let _one_save = if saves {
            Some(self.one_save.lock().await)
        } else {
            None
        };
        let first = self.games.lock().await.begin(request, &self.history);
        match first {
            FirstStep::Answer(response) => Ok(*response),
            FirstStep::BlockingWork(work) => {
                let last = spawn_blocking(work).await?;
                Ok(last(&mut *self.games.lock().await))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use serde_json::json;

    use super::*;

    #[test]
    fn copied_database_games_carry_their_pgn_and_other_uses_carry_none() -> io::Result<()> {
        for (text, answer) in [
            (
                Some("1. e4 *\n".to_owned()),
                json!({"type":"UseDatabaseGames","text":"1. e4 *\n"}),
            ),
            (None, json!({"type":"UseDatabaseGames","text":null})),
        ] {
            assert_eq!(
                serde_json::to_value(Response::UseDatabaseGames { text })?,
                answer
            );
        }
        Ok(())
    }
}
