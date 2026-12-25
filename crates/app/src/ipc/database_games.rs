//! Browsing and opening games from a native collection on this device.

use std::collections::HashMap;
use std::io;
use std::num::{NonZeroU64, NonZeroUsize};
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use shakmaty::{
    Board, CastlingMode, Chess, Color, Position, PositionError, Role, fen::Fen, uci::UciMove,
};
use ts_rs::TS;
use zobrist_core::editor::{self, GameEditor, Place};
use zobrist_core::game::{AnnotationSymbol, Game, MainLine, Move};
use zobrist_store::{
    AnnotationQuery, Database, GameColumn, GameQuery, HeaderRanges, MaterialQuery, NameColumn,
    NameKind, NameQuery, PlacementQuery, PlayerSearch, SearchText, SideMaterial, pgn_eco, pgn_year,
};

use super::database_collection::{
    database_error, open_comparison, open_database, open_source, with_position_source,
};
use super::{
    FirstStep, GameFileRefusal, GamePicture, GameRow, GameSource, Games, MoveSquares, MoveSymbol,
    OpenGame, OpenGameAnswer, Promotion, Response, VariationAnswer,
};

/// A filtered and sorted page of a collection, numbered from one.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(from = "SavedQuery")]
pub struct DatabaseGameQuery {
    /// Part of the name on either side.
    player: Option<String>,
    event: Option<String>,
    extra: HeaderFilters,
    annotations: AnnotationFilters,
    material: MaterialFilters,
    position: PositionFilters,
    sort: DatabaseGameColumn,
    descending: bool,
    #[ts(type = "number")]
    page: NonZeroUsize,
}

/// A query as the view sends it or as any version saved it. Earlier versions wrote one exact year
/// and one result beside the other filters.
#[derive(Deserialize)]
struct SavedQuery {
    player: Option<String>,
    event: Option<String>,
    #[serde(default)]
    extra: HeaderFilters,
    #[serde(default)]
    annotations: AnnotationFilters,
    #[serde(default)]
    material: MaterialFilters,
    #[serde(default)]
    position: PositionFilters,
    year: Option<String>,
    result: Option<String>,
    sort: DatabaseGameColumn,
    descending: bool,
    page: NonZeroUsize,
}

impl From<SavedQuery> for DatabaseGameQuery {
    fn from(saved: SavedQuery) -> Self {
        let mut extra = saved.extra;
        if let Some(year) = saved.year.and_then(|year| year.parse().ok()) {
            extra.since = Some(extra.since.map_or(year, |since| since.max(year)));
            extra.until = Some(extra.until.map_or(year, |until| until.min(year)));
        }
        extra.results.extend(saved.result);
        Self {
            player: saved.player,
            event: saved.event,
            extra,
            annotations: saved.annotations,
            material: saved.material,
            position: saved.position,
            sort: saved.sort,
            descending: saved.descending,
            page: saved.page,
        }
    }
}

/// The filters beside player and event. Empty ones match every game.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(default)]
struct HeaderFilters {
    /// Whole names chosen in the list of players. Each of them plays in the game.
    players: Vec<String>,
    /// The whole name of the player with White.
    white_player: Option<String>,
    /// The whole name of the player with Black.
    black_player: Option<String>,
    /// The whole event name chosen in the list of tournaments.
    tournament: Option<String>,
    /// Part of the name on the other side of the player.
    opponent: String,
    white: String,
    black: String,
    since: Option<u16>,
    until: Option<u16>,
    /// The first ECO code or the start of one.
    eco_from: String,
    /// The last ECO code or the start of one.
    eco_through: String,
    elo_from: Option<u16>,
    elo_through: Option<u16>,
    elo_of: RatedPlayers,
    /// Any of these result markers.
    results: Vec<String>,
}

/// Whose rating must lie in the range. A missing rating never does.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
enum RatedPlayers {
    #[default]
    Both,
    One,
    Average,
}

/// What an annotator must have added somewhere in the game. Empty filters match every game.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(default)]
struct AnnotationFilters {
    /// Part of a comment that the notation shows.
    text: String,
    /// All of these.
    kinds: Vec<AnnotationKind>,
    /// Any of these judgements of a move.
    symbols: Vec<MoveSymbol>,
}

/// Something that an annotator can add to a game.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
enum AnnotationKind {
    Comments,
    Variations,
    /// Arrows or coloured squares.
    Shapes,
    Novelty,
}

impl From<AnnotationFilters> for AnnotationQuery {
    fn from(filters: AnnotationFilters) -> Self {
        let kinds = filters.kinds.into_iter().map(|kind| match kind {
            AnnotationKind::Comments => zobrist_store::AnnotationKind::Comment,
            AnnotationKind::Variations => zobrist_store::AnnotationKind::Variation,
            AnnotationKind::Shapes => zobrist_store::AnnotationKind::Shape,
            AnnotationKind::Novelty => zobrist_store::AnnotationKind::Novelty,
        });
        let symbols = filters.symbols.into_iter();
        Self {
            text: filters.text.trim().to_owned(),
            kinds: kinds.collect(),
            symbols: symbols
                .map(|symbol| AnnotationSymbol(editor::MoveSymbol::from(symbol) as u8))
                .collect(),
        }
    }
}

/// Material that the game must reach. It has no effect unless it limits the pieces or bishops.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(default)]
struct MaterialFilters {
    white: PieceCounts,
    black: PieceCounts,
    bishops: BishopSquares,
    /// Also find games in which Black has the pieces of White and White those of Black.
    reversed: bool,
    /// For how many moves of both sides the material stays. Without a number once is enough.
    moves: Option<u16>,
}

/// How many pieces of each kind a side has, as the player types it: `1`, `1-2` or `3+`. An empty
/// text allows any number.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(default)]
struct PieceCounts {
    queens: String,
    rooks: String,
    bishops: String,
    knights: String,
    pawns: String,
}

/// The squares of the bishops if each side has exactly one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
enum BishopSquares {
    #[default]
    Any,
    Same,
    Opposite,
}

fn piece_count(text: &str) -> io::Result<RangeInclusive<usize>> {
    let text = text.trim();
    let number = |text: &str| text.trim().parse::<u8>().ok().map(usize::from);
    let range = if text.is_empty() {
        Some(0..=usize::MAX)
    } else if let Some(least) = text.strip_suffix('+') {
        number(least).map(|least| least..=usize::MAX)
    } else {
        let (from, through) = text.split_once(['-', '–']).unwrap_or((text, text));
        number(from)
            .zip(number(through))
            .map(|(from, through)| from..=through)
    };
    range
        .filter(|range| !range.is_empty())
        .ok_or_else(|| io::Error::other("Enter pieces as a number such as 1, 1-2 or 3+."))
}

impl PieceCounts {
    fn side(&self) -> io::Result<SideMaterial> {
        Ok(SideMaterial {
            queens: piece_count(&self.queens)?,
            rooks: piece_count(&self.rooks)?,
            bishops: piece_count(&self.bishops)?,
            knights: piece_count(&self.knights)?,
            pawns: piece_count(&self.pawns)?,
        })
    }
}

impl MaterialFilters {
    fn query(&self) -> io::Result<Option<MaterialQuery>> {
        let [white, black] = [self.white.side()?, self.black.side()?];
        let any = PieceCounts::default().side()?;
        if white == any && black == any && self.bishops == BishopSquares::Any {
            return Ok(None);
        }
        Ok(Some(MaterialQuery {
            white,
            black,
            bishops: match self.bishops {
                BishopSquares::Any => None,
                BishopSquares::Same => Some(zobrist_store::BishopSquares::Same),
                BishopSquares::Opposite => Some(zobrist_store::BishopSquares::Opposite),
            },
            reversed: self.reversed,
            // The position before the first of these moves has the material too.
            positions: NonZeroUsize::MIN
                .saturating_add(2 * usize::from(self.moves.unwrap_or_default())),
        }))
    }
}

/// Pieces that must stand on their squares. Without pieces every game matches.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(default)]
struct PositionFilters {
    /// The board of a FEN. Its other fields may follow and have no effect.
    pieces: String,
    /// Whether every other square is empty.
    exact: bool,
    /// Also find the position with colours reversed, on the mirrored ranks.
    reversed: bool,
}

impl PositionFilters {
    fn query(&self) -> io::Result<Option<PlacementQuery>> {
        let Some(pieces) = self.pieces.split_whitespace().next() else {
            return Ok(None);
        };
        let pieces = Board::from_ascii_board_fen(pieces.as_bytes()).map_err(|_| {
            io::Error::other("Enter the pieces as in a FEN, or put them on the board.")
        })?;
        Ok((!pieces.is_empty()).then_some(PlacementQuery {
            pieces,
            exact: self.exact,
            reversed: self.reversed,
        }))
    }
}

fn closed_range(
    from: Option<u16>,
    through: Option<u16>,
    refusal: &str,
) -> io::Result<Option<RangeInclusive<u16>>> {
    if from.is_none() && through.is_none() {
        return Ok(None);
    }
    let range = from.unwrap_or_default()..=through.unwrap_or(u16::MAX);
    if range.is_empty() {
        return Err(io::Error::other(refusal));
    }
    Ok(Some(range))
}

fn year_range(since: Option<u16>, until: Option<u16>) -> io::Result<Option<RangeInclusive<u16>>> {
    closed_range(
        since,
        until,
        "The first year must not be later than the last year.",
    )
}

/// Reads one end of a range of ECO codes. The digit completes a shorter code.
fn eco_bound(code: &str, digit: char) -> io::Result<Option<u16>> {
    let code = code.trim();
    if code.is_empty() {
        return Ok(None);
    }
    let mut complete = code.to_owned();
    complete.extend(std::iter::repeat_n(
        digit,
        3_usize.saturating_sub(code.len()),
    ));
    pgn_eco(&complete)
        .filter(|_| complete.len() == 3)
        .map(Some)
        .ok_or_else(|| io::Error::other("Enter ECO codes from A00 to E99."))
}

impl HeaderFilters {
    fn ranges(&self) -> io::Result<HeaderRanges> {
        let codes = closed_range(
            eco_bound(&self.eco_from, '0')?,
            eco_bound(&self.eco_through, '9')?,
            "The first ECO code must not be later than the last code.",
        )?;
        let ratings = closed_range(
            self.elo_from,
            self.elo_through,
            "The lowest Elo must not be above the highest Elo.",
        )?;
        let players = match self.elo_of {
            RatedPlayers::Both => zobrist_store::RatedPlayers::Both,
            RatedPlayers::One => zobrist_store::RatedPlayers::One,
            RatedPlayers::Average => zobrist_store::RatedPlayers::Average,
        };
        Ok(HeaderRanges {
            ratings: ratings.map(|ratings| (players, ratings)),
            codes,
        })
    }

    fn predicate(
        self,
        player: &str,
        event: &str,
    ) -> io::Result<impl Fn(&zobrist_store::PgnGameRow) -> bool + use<>> {
        let years = year_range(self.since, self.until)?;
        let ranges = self.ranges()?;
        let event = SearchText::new(event.trim());
        let [player, opponent, white, black] = [player, &self.opponent, &self.white, &self.black]
            .map(|text| PlayerSearch::new(text.trim()));
        Ok(move |row: &zobrist_store::PgnGameRow| {
            white.finds(&row.white)
                && black.finds(&row.black)
                && event.is_in(&row.event)
                && (player.finds(&row.white) && opponent.finds(&row.black)
                    || player.finds(&row.black) && opponent.finds(&row.white))
                && self
                    .players
                    .iter()
                    .all(|name| row.white == *name || row.black == *name)
                && self
                    .white_player
                    .as_ref()
                    .is_none_or(|name| row.white == *name)
                && self
                    .black_player
                    .as_ref()
                    .is_none_or(|name| row.black == *name)
                && self
                    .tournament
                    .as_ref()
                    .is_none_or(|name| row.event == *name)
                && years.as_ref().is_none_or(|years| {
                    pgn_year(&row.date).is_some_and(|year| years.contains(&year))
                })
                && ranges.admit(
                    row.eco.as_deref(),
                    row.white_elo.as_deref(),
                    row.black_elo.as_deref(),
                )
                && (self.results.is_empty() || self.results.contains(&row.result))
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
enum DatabaseGameColumn {
    Number,
    White,
    Black,
    Result,
    Date,
    Event,
}

impl DatabaseGameQuery {
    pub(super) fn list(self, path: &Path) -> io::Result<Response> {
        let extra = &self.extra;
        let texts = |texts: &[&str]| {
            let texts = texts.iter().map(|text| text.trim());
            let texts = texts.filter(|text| !text.is_empty());
            texts.map(str::to_owned).collect::<Vec<_>>()
        };
        let player = self.player.as_deref().unwrap_or_default();
        let mut players = texts(&[player, &extra.opponent, &extra.white, &extra.black]);
        players.extend(extra.players.iter().cloned());
        players.extend(extra.white_player.clone());
        players.extend(extra.black_player.clone());
        let mut events = texts(&[self.event.as_deref().unwrap_or_default()]);
        events.extend(extra.tournament.clone());
        // The store finds these games without reading the rows of most others.
        let query = GameQuery {
            players,
            events,
            years: year_range(extra.since, extra.until)?,
            results: extra.results.clone(),
            ranges: extra.ranges()?,
            sort: match self.sort {
                DatabaseGameColumn::Number => GameColumn::Number,
                DatabaseGameColumn::White => GameColumn::White,
                DatabaseGameColumn::Black => GameColumn::Black,
                DatabaseGameColumn::Result => GameColumn::Result,
                DatabaseGameColumn::Date => GameColumn::Date,
                DatabaseGameColumn::Event => GameColumn::Event,
            },
            descending: self.descending,
        };
        let mut database = open_database(path)?;
        let known_to_store = HeaderFilters {
            since: extra.since,
            until: extra.until,
            results: extra.results.clone(),
            eco_from: extra.eco_from.clone(),
            eco_through: extra.eco_through.clone(),
            elo_from: extra.elo_from,
            elo_through: extra.elo_through,
            elo_of: extra.elo_of,
            ..HeaderFilters::default()
        };
        let list = if *extra == known_to_store
            && self.annotations == AnnotationFilters::default()
            && self.material == MaterialFilters::default()
            && self.position == PositionFilters::default()
        {
            database.query(&query, Some(self.page))
        } else {
            let page = self.page;
            let predicate = self.predicate(&database)?;
            database.query_filtered(&query, Some(page), predicate)
        }
        .map_err(database_error)?;
        Ok(Response::ListDatabaseGames {
            rows: list.rows.into_iter().map(Into::into).collect(),
            total: list.total,
        })
    }

    /// Reads the annotations and then the moves of the games that the other filters leave.
    pub(super) fn predicate(
        self,
        database: &Database,
    ) -> io::Result<impl Fn(&zobrist_store::PgnGameRow) -> bool + use<>> {
        let in_header = self.extra.predicate(
            self.player.as_deref().unwrap_or_default(),
            self.event.as_deref().unwrap_or_default(),
        )?;
        let material = self.material.query()?;
        let position = self.position.query()?;
        let query = AnnotationQuery::from(self.annotations);
        let annotated = if query == AnnotationQuery::default() {
            None
        } else {
            let games = database.annotated_games(&query, &in_header);
            Some(games.map_err(database_error)?)
        };
        let is_annotated = move |row: &zobrist_store::PgnGameRow| {
            in_header(row)
                && annotated
                    .as_ref()
                    .is_none_or(|games| games.contains(row.number))
        };
        let with_material = material
            .map(|query| database.games_with_material(&query, &is_annotated))
            .transpose()
            .map_err(database_error)?;
        let has_material = move |row: &zobrist_store::PgnGameRow| {
            is_annotated(row)
                && with_material
                    .as_ref()
                    .is_none_or(|games| games.contains(row.number))
        };
        let with_placement = position
            .map(|query| database.games_with_placement(&query, &has_material))
            .transpose()
            .map_err(database_error)?;
        Ok(move |row: &zobrist_store::PgnGameRow| {
            has_material(row)
                && with_placement
                    .as_ref()
                    .is_none_or(|games| games.contains(row.number))
        })
    }
}

/// A sorted page of the players or tournaments of a collection, numbered from one.
#[derive(Clone, Deserialize, TS)]
pub struct DatabaseNameQuery {
    /// Only the games that match these filters count. Their order and page have no effect.
    games: DatabaseGameQuery,
    of: DatabaseNames,
    /// Part of the name.
    find: String,
    sort: DatabaseNameColumn,
    descending: bool,
    #[ts(type = "number")]
    page: NonZeroUsize,
}

#[derive(Clone, Copy, Deserialize, TS)]
enum DatabaseNames {
    Players,
    Tournaments,
}

#[derive(Clone, Copy, Deserialize, TS)]
enum DatabaseNameColumn {
    Name,
    Games,
    Score,
    Elo,
    Years,
}

/// One player or tournament.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct DatabaseNameRow {
    name: String,
    games: usize,
    /// The points in finished games as a percentage. White's points in a tournament.
    score: Option<String>,
    /// The highest rating of a player or the average rating in a tournament.
    elo: Option<u16>,
    /// The first and last year.
    years: Option<(u16, u16)>,
}

impl DatabaseNameQuery {
    pub(super) fn list(self, path: &Path) -> io::Result<Response> {
        let query = NameQuery {
            kind: match self.of {
                DatabaseNames::Players => NameKind::Player,
                DatabaseNames::Tournaments => NameKind::Event,
            },
            find: self.find.trim().to_owned(),
            sort: match self.sort {
                DatabaseNameColumn::Name => NameColumn::Name,
                DatabaseNameColumn::Games => NameColumn::Games,
                DatabaseNameColumn::Score => NameColumn::Score,
                DatabaseNameColumn::Elo => NameColumn::Elo,
                DatabaseNameColumn::Years => NameColumn::Years,
            },
            descending: self.descending,
        };
        let database = open_database(path)?;
        let list = database
            .names(&query, self.page, self.games.predicate(&database)?)
            .map_err(database_error)?;
        let rows = list.rows.into_iter().map(|row| DatabaseNameRow {
            score: percent(row.half_points, row.finished),
            name: row.name,
            games: row.games,
            elo: row.elo,
            years: row.years,
        });
        Ok(Response::ListDatabaseNames {
            rows: rows.collect(),
            total: list.total,
        })
    }
}

/// The share of points in finished games, rounded to a tenth of a percent.
pub(super) fn percent(half_points: usize, finished: usize) -> Option<String> {
    let finished = finished as u128;
    let tenths = (half_points as u128 * 500 + finished / 2).checked_div(finished)?;
    Some(if tenths.is_multiple_of(10) {
        format!("{}%", tenths / 10)
    } else {
        format!("{}.{}%", tenths / 10, tenths % 10)
    })
}

/// A board position and the requested page of examples from a local collection.
#[derive(Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DatabasePositionQuery {
    game: usize,
    revision: usize,
    /// An independent results list keeps the original position as its board changes.
    #[ts(optional)]
    position_fen: Option<String>,
    path: PathBuf,
    san: Option<String>,
    #[ts(optional)]
    since: Option<u16>,
    #[ts(optional)]
    until: Option<u16>,
    #[ts(type = "number")]
    page: NonZeroUsize,
}

/// A continuation with the editor coordinates for playing it on the board.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct DatabaseMove {
    #[serde(flatten)]
    stats: DatabaseMoveStats,
    play: Option<Continuation>,
}

/// One move played at this position, with percentages based on finished games.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
struct DatabaseMoveStats {
    san: String,
    games: usize,
    white_score: Option<String>,
    draws: Option<String>,
}

impl From<zobrist_store::DatabaseMove> for DatabaseMoveStats {
    fn from(row: zobrist_store::DatabaseMove) -> Self {
        let finished = row.white_wins + row.draws + row.black_wins;
        Self {
            san: row.san,
            games: row.games,
            white_score: percent(2 * row.white_wins + row.draws, finished),
            draws: percent(2 * row.draws, finished),
        }
    }
}

/// A game and the number of main-line plies before the first matching position.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct DatabasePositionGame {
    #[serde(flatten)]
    row: GameRow,
    ply: usize,
}

/// The current board's continuations and a page of games in original order.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum DatabasePositionAnswer {
    /// A completed search, including one with no matches.
    Matches {
        /// All moves played from this position.
        moves: Vec<DatabaseMove>,
        /// The requested page of games.
        rows: Vec<DatabasePositionGame>,
        /// The number of matching games across all pages for the selected move or position.
        total: usize,
    },
    /// The board changed or the collection could not be read.
    Refused {
        /// The message to show beside the board.
        reason: String,
    },
}

pub(super) fn parse_position(text: &str) -> Option<Chess> {
    text.parse::<Fen>()
        .ok()?
        .into_position::<Chess>(CastlingMode::Chess960)
        .or_else(PositionError::ignore_too_much_material)
        .or_else(PositionError::ignore_impossible_check)
        .ok()
}

fn search_position(
    games: &Games,
    game: usize,
    revision: usize,
    position_fen: Option<&str>,
    search: impl FnOnce(&Chess) -> io::Result<Response> + Send + 'static,
    refused: fn(String) -> Response,
) -> FirstStep {
    let changed = move || refused("The board position has changed.".to_owned());
    let current = move |open: &OpenGame| open.position.revision == revision;
    let frozen = position_fen.is_some();
    let position = if let Some(text) = position_fen {
        let Some(position) = parse_position(text) else {
            return FirstStep::Answer(Box::new(refused("Invalid search position.".to_owned())));
        };
        position
    } else {
        let Some(open) = games.open_games.get(&game).filter(|open| current(open)) else {
            return FirstStep::Answer(Box::new(changed()));
        };
        open.editor.position().clone()
    };
    FirstStep::blocking_work(move || {
        let answer = search(&position).unwrap_or_else(|error| refused(error.to_string()));
        move |games: &mut Games| {
            if frozen || games.open_games.get(&game).is_some_and(current) {
                answer
            } else {
                changed()
            }
        }
    })
}

/// The displayed position and the collections assigned to the side to move.
#[derive(Clone, Deserialize, TS)]
pub struct RepertoireQuery {
    game: usize,
    revision: usize,
    paths: Vec<PathBuf>,
}

/// Distinct square pairs. An unavailable source leaves matches from other sources intact.
#[derive(Debug, Default, PartialEq, Eq, Serialize, TS)]
pub struct RepertoireHints {
    moves: Vec<MoveSquares>,
    unavailable: bool,
}

impl RepertoireQuery {
    pub(super) fn search(self, games: &Games) -> FirstStep {
        search_position(
            games,
            self.game,
            self.revision,
            None,
            move |position| {
                let mut hints = RepertoireHints::default();
                for (rank, path) in self.paths.iter().enumerate() {
                    let source = open_source(path, rank).and_then(|database| {
                        database.repertoire_moves(position).map_err(database_error)
                    });
                    let Ok(continuations) = source else {
                        hints.unavailable = true;
                        continue;
                    };
                    for played in continuations {
                        if let Some(squares) = MoveSquares::from_move(played, position.turn())
                            && !hints.moves.contains(&squares)
                        {
                            hints.moves.push(squares);
                        }
                    }
                }
                Ok(Response::RepertoireMoves(hints))
            },
            |_| {
                Response::RepertoireMoves(RepertoireHints {
                    moves: Vec::new(),
                    unavailable: true,
                })
            },
        )
    }
}

impl DatabasePositionQuery {
    pub(super) fn search(self, games: &Games) -> FirstStep {
        search_position(
            games,
            self.game,
            self.revision,
            self.position_fen.as_deref(),
            move |position| {
                let years = year_range(self.since, self.until)?;
                let matches = with_position_source(&self.path, |database| {
                    Database::compare_position_filtered(
                        &[database],
                        position,
                        None,
                        self.san.as_deref(),
                        self.page,
                        years.as_ref(),
                    )
                })?;
                Ok(Response::SearchDatabasePosition {
                    answer: DatabasePositionAnswer::Matches {
                        moves: matches
                            .moves
                            .into_iter()
                            .filter_map(|row| {
                                Some(DatabaseMove {
                                    stats: row.cells.into_iter().next()??.into(),
                                    play: Continuation::from_move(row.played, position.turn()),
                                })
                            })
                            .collect(),
                        rows: matches
                            .rows
                            .into_iter()
                            .map(|game| DatabasePositionGame {
                                row: game.row.into(),
                                ply: game.ply,
                            })
                            .collect(),
                        total: matches.total,
                    },
                })
            },
            |reason| Response::SearchDatabasePosition {
                answer: DatabasePositionAnswer::Refused { reason },
            },
        )
    }
}

/// A comparison in column order. The source and move restrict just the games list.
#[derive(Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseComparisonQuery {
    game: usize,
    revision: usize,
    /// An independent results list keeps the original position as its board changes.
    #[ts(optional)]
    position_fen: Option<String>,
    paths: Vec<PathBuf>,
    source: Option<PathBuf>,
    san: Option<String>,
    #[ts(optional)]
    since: Option<u16>,
    #[ts(optional)]
    until: Option<u16>,
    /// Per-path ranges replace both shared bounds for those sources.
    #[ts(optional)]
    source_years: Option<HashMap<PathBuf, ComparisonYears>>,
    #[ts(type = "number")]
    page: NonZeroUsize,
}

#[derive(Clone, Deserialize, TS)]
struct ComparisonYears {
    #[ts(optional)]
    since: Option<u16>,
    #[ts(optional)]
    until: Option<u16>,
}

/// One continuation, including an editor move when the player can play it.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct ComparisonMove {
    san: String,
    play: Option<Continuation>,
    cells: Vec<Option<DatabaseMoveStats>>,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub(super) struct Continuation {
    #[serde(flatten)]
    squares: MoveSquares,
    promotion: Option<Promotion>,
}

impl Continuation {
    pub(super) fn from_move(played: Move, turn: Color) -> Option<Self> {
        let Move::Legal(legal) = played else {
            return None;
        };
        Some(Self {
            squares: MoveSquares::from_move(legal, turn)?,
            promotion: match legal.promotion() {
                Some(Role::Knight) => Some(Promotion::Knight),
                Some(Role::Bishop) => Some(Promotion::Bishop),
                Some(Role::Rook) => Some(Promotion::Rook),
                Some(Role::Queen) => Some(Promotion::Queen),
                Some(Role::Pawn | Role::King) | None => None,
            },
        })
    }
}

/// A matching game and the original records from which it can be opened.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct ComparisonGame {
    row: GameRow,
    san: Option<String>,
    origins: Vec<GameOrigin>,
    ply: usize,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
struct GameOrigin {
    path: PathBuf,
    #[ts(type = "number")]
    number: u64,
}

/// The current board's continuations in each collection and one page of distinct games.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum DatabaseComparisonAnswer {
    /// A completed comparison, including one with no matches.
    Matches {
        /// Every continuation, with cells in the requested column order.
        moves: Vec<ComparisonMove>,
        /// The requested page of games, including copies in other selected collections.
        rows: Vec<ComparisonGame>,
        /// The number of matching games across all pages after grouping copies.
        total: usize,
    },
    /// The board changed or a collection could not be read.
    Refused {
        /// The message to show beside the board.
        reason: String,
    },
}

impl DatabaseComparisonQuery {
    pub(super) fn search(self, games: &Games) -> FirstStep {
        search_position(
            games,
            self.game,
            self.revision,
            self.position_fen.as_deref(),
            move |position| {
                let invalid = || {
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Choose distinct databases to compare.",
                    )
                };
                let columns: HashMap<_, _> = self
                    .paths
                    .iter()
                    .enumerate()
                    .map(|(index, path)| (path, index))
                    .collect();
                if columns.is_empty() || columns.len() != self.paths.len() {
                    return Err(invalid());
                }
                let column = |path: &PathBuf| columns.get(path).copied().ok_or_else(invalid);
                let source = self.source.as_ref().map(column).transpose()?;
                let mut years = vec![year_range(self.since, self.until)?; columns.len()];
                for (path, bounds) in self.source_years.unwrap_or_default() {
                    years[column(&path)?] = year_range(bounds.since, bounds.until)?;
                }
                let sources = open_comparison(&self.paths)?;
                let matches = Database::compare_position_by_source(
                    &sources,
                    position,
                    source,
                    self.san.as_deref(),
                    self.page,
                    |index| years[index].as_ref(),
                )
                .map_err(database_error)?;
                Ok(Response::CompareDatabasePosition {
                    answer: DatabaseComparisonAnswer::Matches {
                        moves: matches
                            .moves
                            .into_iter()
                            .map(|row| ComparisonMove {
                                san: row.san,
                                play: Continuation::from_move(row.played, position.turn()),
                                cells: row
                                    .cells
                                    .into_iter()
                                    .map(|cell| cell.map(Into::into))
                                    .collect(),
                            })
                            .collect(),
                        rows: matches
                            .rows
                            .into_iter()
                            .map(|game| ComparisonGame {
                                row: game.row.into(),
                                san: game.san,
                                origins: game
                                    .origins
                                    .into_iter()
                                    .map(|(index, number)| GameOrigin {
                                        path: self.paths[index].clone(),
                                        number,
                                    })
                                    .collect(),
                                ply: game.ply,
                            })
                            .collect(),
                        total: matches.total,
                    },
                })
            },
            |reason| Response::CompareDatabasePosition {
                answer: DatabaseComparisonAnswer::Refused { reason },
            },
        )
    }
}

/// A native game number, optionally at a position found by a board search.
#[derive(Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseGameTarget {
    path: PathBuf,
    #[ts(type = "number")]
    number: NonZeroU64,
    #[ts(optional)]
    ply: Option<usize>,
    #[ts(optional)]
    expected_fen: Option<String>,
    #[ts(optional)]
    continuation: Option<DatabaseContinuation>,
}

/// The first match stays fixed when a preview opens at a different ply.
#[derive(Clone, Deserialize, TS)]
struct DatabaseContinuation {
    fen: String,
    ply: usize,
    san: String,
}

impl DatabaseGameTarget {
    fn read(&self) -> Result<(OpenGame, Box<GamePicture>), OpenGameAnswer> {
        let resolved = self
            .path
            .canonicalize()
            .map_err(|error| OpenGameAnswer::Refusal {
                reason: GameFileRefusal::CannotRead,
                system: Some(error.to_string()),
            })?;
        // The catalog evicts readers by the registered path. Resolve aliases only for source protection.
        let (stored, identity) = open_database(&self.path)
            .and_then(|mut database| {
                let identity = database.file_identity()?;
                let game = database.game(self.number).map_err(database_error)?;
                Ok(game.map(|game| (game, identity)))
            })
            .map_err(|error| OpenGameAnswer::Refusal {
                reason: GameFileRefusal::CannotRead,
                system: Some(error.to_string()),
            })?
            .ok_or(OpenGameAnswer::Refusal {
                reason: GameFileRefusal::NoSuchGame,
                system: None,
            })?;
        if self.path.canonicalize().as_ref().ok() != Some(&resolved) {
            return Err(OpenGameAnswer::Refusal {
                reason: GameFileRefusal::FileChanged,
                system: Some("The database location changed while opening the game.".to_owned()),
            });
        }
        let changed = || OpenGameAnswer::Refusal {
            reason: if self.expected_fen.is_some() {
                GameFileRefusal::FileChanged
            } else {
                GameFileRefusal::CannotRead
            },
            system: Some("The game no longer reaches that position.".to_owned()),
        };
        if let Some(selected) = &self.continuation {
            let position = parse_position(&selected.fen).ok_or_else(changed)?;
            if !selected.holds(&stored, &position) {
                return Err(OpenGameAnswer::Refusal {
                    reason: GameFileRefusal::FileChanged,
                    system: Some(
                        "The game no longer matches the selected continuation.".to_owned(),
                    ),
                });
            }
        }
        let mut editor = GameEditor::new(stored);
        if let Some(ply) = self.ply.filter(|ply| *ply > 0) {
            // Bound the allocation by the stored line, even for an invalid IPC request.
            let present = matches!(
                editor.game().main_line(),
                MainLine::Moves(line) if line.nodes().nth(ply - 1).is_some()
            );
            if !present || editor.go_to(Place(vec![0; ply])).is_err() {
                return Err(changed());
            }
        }
        if let Some(text) = &self.expected_fen {
            let expected = parse_position(text).ok_or_else(changed)?;
            if editor.position() != &expected {
                return Err(changed());
            }
        }
        let source = GameSource::database_copy(
            editor.game().clone(),
            self.path.clone(),
            resolved,
            identity,
            Some(self.number),
        );
        let open = OpenGame::new(editor, source);
        let picture = Box::new(open.picture());
        Ok((open, picture))
    }

    pub(super) fn open(self) -> FirstStep {
        FirstStep::blocking_work(move || {
            let read = self.read();
            move |games: &mut Games| Response::OpenDatabaseGame {
                answer: match read {
                    Ok((open, picture)) => OpenGameAnswer::Game {
                        game: games.insert(open),
                        picture,
                    },
                    Err(refusal) => refusal,
                },
            }
        })
    }
}

impl DatabaseContinuation {
    /// Whether the main line first reaches the position at this ply and plays this move there.
    fn holds(&self, game: &Game, position: &Chess) -> bool {
        game.steps()
            .enumerate()
            .find(|(_, step)| step.position_before() == position)
            .is_some_and(|(ply, step)| ply == self.ply && step.notation().to_string() == self.san)
    }
}

/// Main-line moves of a previewed game, to add to the open game as one variation.
#[derive(Clone, Deserialize, TS)]
pub struct DatabaseVariation {
    /// The open board that receives the moves.
    game: usize,
    /// The position revision that the board displayed when the game was found.
    revision: usize,
    /// The collection that holds the previewed game.
    path: PathBuf,
    /// The original game number.
    #[ts(type = "number")]
    number: NonZeroU64,
    /// The searched board position, the ply of its first match and the move selected there.
    continuation: DatabaseContinuation,
    /// The previewed moves in SAN, from the first match through the last move to copy.
    moves: Vec<String>,
}

impl DatabaseVariation {
    /// The previewed moves, unless the stored game no longer plays each of them.
    fn read(&self, position: &Chess) -> Option<Vec<UciMove>> {
        let stored = open_database(&self.path).ok()?.game(self.number).ok()??;
        if !self.continuation.holds(&stored, position) {
            return None;
        }
        let mode = stored.start_position().castles().mode();
        let mut line = stored.steps().skip(self.continuation.ply);
        self.moves
            .iter()
            .map(|san| {
                let step = line.next()?;
                match step.node().played() {
                    Move::Legal(chess_move) if step.notation().to_string() == *san => {
                        Some(UciMove::from_move(chess_move, mode))
                    }
                    Move::Legal(_) | Move::Null => None,
                }
            })
            .collect()
    }

    pub(super) fn insert(self, games: &Games) -> FirstStep {
        let game = self.game;
        let revision = self.revision;
        let current = move |open: &OpenGame, position: &Chess| {
            open.position.revision == revision && open.editor.position() == position
        };
        let position = parse_position(&self.continuation.fen).filter(|position| {
            !self.moves.is_empty()
                && games
                    .open_games
                    .get(&game)
                    .is_some_and(|open| current(open, position))
        });
        let Some(position) = position else {
            return FirstStep::Answer(Box::new(Response::AddDatabaseVariation {
                answer: VariationAnswer::Refused,
            }));
        };
        FirstStep::blocking_work(move || {
            let moves = self.read(&position);
            move |games: &mut Games| {
                // The board may have moved while the collection was read.
                let open = games
                    .open_games
                    .get_mut(&game)
                    .filter(|open| current(open, &position));
                Response::AddDatabaseVariation {
                    answer: moves
                        .zip(open)
                        .map_or(VariationAnswer::Refused, |(moves, open)| {
                            VariationAnswer::insert(open, &moves)
                        }),
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::{env, fs, process};

    use serde_json::json;
    use zobrist_store::import_pgn;

    use super::*;
    use crate::ipc::{Request, SaveHistory};

    #[test]
    fn searches_the_displayed_revision_and_refreshes_a_replaced_collection() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-moves-{}", process::id()));
        fs::create_dir(&directory)?;
        let source = directory.join("line.pgn");
        let path = directory.join("Club.zobrist");
        let replacement = directory.join("Other.zobrist");
        for (file, line) in [(&path, "1. e4 e5"), (&replacement, "1. d4 d5")] {
            fs::write(&source, format!("[Result \"*\"]\n\n{line} *\n"))?;
            import_pgn(&source, file, |_| Ok(())).unwrap();
        }
        let mut games = Games::default();
        let game = games.open_pgn("[Result \"*\"]\n\n1. e4 *").0.unwrap().game;
        let search = |revision| -> Request {
            serde_json::from_value(json!({
                "type": "SearchDatabasePosition", "game": game, "revision": revision, "path": path, "page": 1
            }))
            .unwrap()
        };
        let FirstStep::BlockingWork(work) = games.begin(search(0), &SaveHistory::Disabled) else {
            return Err(io::Error::other("The search held the board lock"));
        };
        let finish = work();
        assert_eq!(
            json!(games.answer(Request::GoTo {
                game,
                place: vec![0]
            }))["picture"]["revision"],
            1
        );
        let changed = json!({"type": "SearchDatabasePosition", "answer": {
            "type": "Refused", "reason": "The board position has changed."
        }});
        assert_eq!(json!(finish(&mut games)), changed);
        assert_eq!(json!(games.answer(search(0))), changed);
        assert_eq!(
            json!(games.answer(search(1))),
            json!({"type": "SearchDatabasePosition",
            "answer": {"type": "Matches", "total": 1, "moves": [
                {"san":"e5","games":1,"whiteScore":null,"draws":null,
                 "play":{"from":"e7","to":"e5","promotion":null}}
            ],"rows":[{"number":1,"white":"?","black":"?","result":"*","date":"?","event":"?","ply":1}]}})
        );
        fs::rename(&replacement, &path)?;
        assert_eq!(
            json!(games.answer(search(1))),
            json!({"type": "SearchDatabasePosition",
            "answer": {"type": "Matches", "total": 0, "moves": [], "rows": []}})
        );
        fs::remove_file(&path)?;
        assert_eq!(
            json!(games.answer(search(1))),
            json!({"type": "SearchDatabasePosition",
            "answer": {"type": "Refused", "reason": "File unavailable"}})
        );
        fs::remove_dir_all(directory)
    }

    #[test]
    fn a_board_that_moves_while_the_collection_is_read_keeps_its_notation() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-variation-{}", process::id()));
        fs::create_dir(&directory)?;
        let source = directory.join("line.pgn");
        let path = directory.join("Club.zobrist");
        fs::write(&source, "1. e4 e5 2. Nf3 *\n")?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        let mut games = Games::default();
        let game = games.open_pgn("1. e4 *").0.unwrap().game;
        let insert = |revision| -> Request {
            serde_json::from_value(json!({
                "type": "AddDatabaseVariation", "game": game, "revision": revision, "path": path,
                "number": 1, "moves": ["e4", "e5", "Nf3"], "continuation": {
                    "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                    "ply": 0, "san": "e4"
                }
            }))
            .unwrap()
        };
        let FirstStep::BlockingWork(work) = games.begin(insert(0), &SaveHistory::Disabled) else {
            return Err(io::Error::other("The insertion held the board lock"));
        };
        let finish = work();
        let walk = |games: &mut Games, place| json!(games.answer(Request::GoTo { game, place }));
        assert_eq!(walk(&mut games, vec![0])["picture"]["revision"], 1);
        assert_eq!(
            json!(finish(&mut games)),
            json!({"type": "AddDatabaseVariation", "answer": {"type": "Refused"}})
        );
        assert_eq!(walk(&mut games, vec![])["picture"]["editRevision"], 0);
        // The stored game starts with the move on the board, so only its continuation is new.
        assert_eq!(json!(games.answer(insert(2)))["answer"]["type"], "Added");
        assert_eq!(
            json!(games.answer(Request::GamePgn { game }))["text"],
            "1. e4 e5 2. Nf3 *\n"
        );
        fs::remove_dir_all(directory)
    }

    /// The numbers of the games that a query lists, or the message of its refusal.
    fn listed(path: &Path, filters: &serde_json::Value) -> serde_json::Value {
        let mut query = json!({"sort": "Number", "descending": false, "page": 1});
        for (name, value) in filters.as_object().unwrap() {
            query[name] = value.clone();
        }
        let query: DatabaseGameQuery = serde_json::from_value(query).unwrap();
        match query.list(path) {
            Ok(answer) => json!(answer)["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["number"].clone())
                .collect(),
            Err(error) => json!(error.to_string()),
        }
    }

    #[test]
    fn every_filter_of_the_window_selects_its_games() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Club.zobrist");
        let game = |white, black, year, result, tags| {
            format!(
                "[White \"{white}\"]\n[Black \"{black}\"]\n[Date \"{year}.??.??\"]\n[Result \"{result}\"]\n{tags}\n1. e4 {result}\n\n"
            )
        };
        let rated = |eco, white, black| {
            format!("[ECO \"{eco}\"]\n[WhiteElo \"{white}\"]\n[BlackElo \"{black}\"]\n")
        };
        let games = [
            game("Ada", "Ben", "1990", "1-0", rated("B90", "2600", "2500")),
            game("Ben", "Ada", "2000", "0-1", rated("C99/05", "2700", "2400")),
            game("Ada", "Cora", "2000", "1/2-1/2", rated("b89", "2400", "0")),
            game("Cora", "Ben", "????", "*", String::new()),
        ];
        fs::write(&source, games.concat())?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        let eco = "Enter ECO codes from A00 to E99.";
        for (filters, expected) in [
            (json!({}), json!([1, 2, 3, 4])),
            (json!({"player": " ada "}), json!([1, 2, 3])),
            (json!({"extra": {"opponent": "ben"}}), json!([1, 2, 4])),
            (
                json!({"player": "ADA", "extra": {"opponent": " ben"}}),
                json!([1, 2]),
            ),
            (
                json!({"player": "Ada", "extra": {"opponent": "Ada"}}),
                json!([]),
            ),
            (
                json!({"player": "Ben", "extra": {"white": "Ada"}}),
                json!([1]),
            ),
            (
                json!({"extra": {"since": 1991, "until": 2000}}),
                json!([2, 3]),
            ),
            (json!({"extra": {"results": ["1-0", "0-1"]}}), json!([1, 2])),
            (json!({"extra": {"results": ["*"]}}), json!([4])),
            (
                json!({"extra": {"eco_from": "B9", "eco_through": "c"}}),
                json!([1, 2]),
            ),
            (json!({"extra": {"eco_through": "B89"}}), json!([3])),
            (json!({"extra": {"eco_from": "F"}}), json!(eco)),
            (json!({"extra": {"eco_from": "B900"}}), json!(eco)),
            (json!({"extra": {"eco_through": "9"}}), json!(eco)),
            (
                json!({"extra": {"eco_from": "C", "eco_through": "B"}}),
                json!("The first ECO code must not be later than the last code."),
            ),
            (json!({"extra": {"elo_from": 2500}}), json!([1])),
            (
                json!({"extra": {"elo_from": 2500, "elo_of": "One"}}),
                json!([1, 2]),
            ),
            (
                json!({"extra": {"elo_through": 2400, "elo_of": "One"}}),
                json!([2, 3]),
            ),
            (
                json!({"extra": {"elo_from": 2550, "elo_through": 2550, "elo_of": "Average"}}),
                json!([1, 2]),
            ),
            (
                json!({"extra": {"elo_through": 4000, "elo_of": "Average"}}),
                json!([1, 2]),
            ),
            (
                json!({"extra": {"elo_from": 2500, "elo_through": 2400}}),
                json!("The lowest Elo must not be above the highest Elo."),
            ),
            (
                json!({"extra": {"since": 2001, "until": 2000}}),
                json!("The first year must not be later than the last year."),
            ),
        ] {
            assert_eq!(listed(&path, &filters), expected, "{filters}");
        }
        Ok(())
    }

    const CLUB: &str = r#"[Event "Harbor Open"]
[White "Ada"]
[Black "Ben"]
[Date "1990.??.??"]
[Result "1-0"]
[WhiteElo "2600"]
[BlackElo "2501"]

1. e4 1-0

[Event "Harbor Open"]
[White "Cora"]
[Black "Ada"]
[Date "2001.05.01"]
[Result "1/2-1/2"]
[WhiteElo "2400"]
[BlackElo "2650"]

1. e4 1/2-1/2

[Event "?"]
[White "Ben"]
[Black "Ada"]
[Date "????.??.??"]
[Result "1-0"]

1. e4 1-0

[Event "Spring Cup"]
[White "Dan"]
[Black "?"]
[Date "2003.??.??"]
[Result "*"]

1. e4 *
"#;

    #[test]
    fn a_chosen_name_matches_only_as_a_whole() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Club.zobrist");
        fs::write(&source, CLUB)?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        for (filters, expected) in [
            (json!({"event": "harbor"}), json!([1, 2])),
            (json!({"extra": {"players": ["Ben"]}}), json!([1, 3])),
            (json!({"extra": {"players": ["Ben", "Ada"]}}), json!([1, 3])),
            (json!({"extra": {"players": ["Ben", "Cora"]}}), json!([])),
            (json!({"extra": {"players": ["Be"]}}), json!([])),
            (
                json!({"player": "c", "extra": {"players": ["Ada"]}}),
                json!([2]),
            ),
            (
                json!({"extra": {"tournament": "Harbor Open"}}),
                json!([1, 2]),
            ),
            (json!({"extra": {"tournament": "Harbor"}}), json!([])),
        ] {
            assert_eq!(listed(&path, &filters), expected, "{filters}");
        }
        Ok(())
    }

    #[test]
    fn a_player_chosen_for_one_colour_has_that_colour() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Club.zobrist");
        fs::write(
            &source,
            "[White \"Lena\"]\n[Black \"Lena Maria\"]\n\n1. e4 *\n\n\
             [White \"Ada\"]\n[Black \"Lena\"]\n\n1. e4 *\n",
        )?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        for (filters, expected) in [
            (json!({"extra": {"white_player": "Lena"}}), json!([1])),
            (json!({"extra": {"black_player": "Lena"}}), json!([2])),
            (
                json!({"extra": {"white_player": "Lena", "black_player": "Lena"}}),
                json!([]),
            ),
        ] {
            assert_eq!(listed(&path, &filters), expected, "{filters}");
        }
        Ok(())
    }

    #[test]
    fn filters_for_part_of_a_name_ignore_accents_but_a_chosen_name_does_not() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Club.zobrist");
        fs::write(
            &source,
            "[Event \"Kraków Open\"]\n[White \"Müller\"]\n[Black \"Sørensen\"]\n\n1. e4 *\n\n\
             [Event \"Krakow Open\"]\n[White \"Muller\"]\n[Black \"Łukasz\"]\n\n1. e4 *\n",
        )?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        for (filters, expected) in [
            (json!({"player": " muller "}), json!([1, 2])),
            (json!({"player": "MÜLLER"}), json!([1, 2])),
            (json!({"event": "krakow"}), json!([1, 2])),
            (
                json!({"player": "muller", "extra": {"opponent": "sorensen"}}),
                json!([1]),
            ),
            (json!({"extra": {"white": "muller"}}), json!([1, 2])),
            (json!({"extra": {"black": "lukasz"}}), json!([2])),
            (json!({"extra": {"players": ["Muller"]}}), json!([2])),
            (json!({"extra": {"tournament": "Kraków Open"}}), json!([1])),
        ] {
            assert_eq!(listed(&path, &filters), expected, "{filters}");
        }
        Ok(())
    }

    #[test]
    fn filters_find_a_player_whatever_the_order_of_the_words() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Club.zobrist");
        fs::write(
            &source,
            "[Event \"Club Open\"]\n[White \"Yılmaz, Işıl\"]\n[Black \"Carlsen, Magnus\"]\n\n1. e4 *\n\n\
             [Event \"Club Open\"]\n[White \"Carlsen, Tom\"]\n[Black \"Yılmaz, Işıl\"]\n\n1. e4 *\n",
        )?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        for (filters, expected) in [
            (json!({"player": " isil yilmaz "}), json!([1, 2])),
            (json!({"player": "m carlsen"}), json!([1])),
            (
                json!({"player": "tom carlsen", "extra": {"opponent": "isil yilmaz"}}),
                json!([2]),
            ),
            (json!({"extra": {"white": "isil yilmaz"}}), json!([1])),
            (json!({"extra": {"black": "isil yilmaz"}}), json!([2])),
            (json!({"extra": {"players": ["Magnus Carlsen"]}}), json!([])),
            (json!({"event": "open club"}), json!([])),
        ] {
            assert_eq!(listed(&path, &filters), expected, "{filters}");
        }
        Ok(())
    }

    #[test]
    fn players_and_tournaments_add_up_the_games_that_match_the_filters() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Club.zobrist");
        fs::write(&source, CLUB)?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        let list = |of, sort, descending, find, page, filters: serde_json::Value| {
            let mut games = json!({"sort": "Number", "descending": false, "page": 1});
            games["extra"] = filters;
            let query: DatabaseNameQuery = serde_json::from_value(json!({
                "games": games, "of": of, "find": find,
                "sort": sort, "descending": descending, "page": page,
            }))
            .unwrap();
            query.list(&path).map(|answer| json!(answer))
        };
        let names = |of, sort, descending| -> io::Result<serde_json::Value> {
            Ok(list(of, sort, descending, "", 1, json!({}))?["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["name"].clone())
                .collect())
        };
        assert_eq!(
            list("Players", "Games", true, "", 1, json!({}))?,
            json!({"type": "ListDatabaseNames", "total": 4, "rows": [
                {"name": "Ada", "games": 3, "score": "50%", "elo": 2650, "years": [1990, 2001]},
                {"name": "Ben", "games": 2, "score": "50%", "elo": 2501, "years": [1990, 1990]},
                {"name": "Cora", "games": 1, "score": "50%", "elo": 2400, "years": [2001, 2001]},
                {"name": "Dan", "games": 1, "score": null, "elo": null, "years": [2003, 2003]},
            ]})
        );
        assert_eq!(
            list("Tournaments", "Name", false, "", 1, json!({}))?,
            json!({"type": "ListDatabaseNames", "total": 2, "rows": [
                {"name": "Harbor Open", "games": 2, "score": "75%", "elo": 2538, "years": [1990, 2001]},
                {"name": "Spring Cup", "games": 1, "score": null, "elo": null, "years": [2003, 2003]},
            ]})
        );
        assert_eq!(
            list(
                "Players",
                "Score",
                true,
                " A",
                1,
                json!({"results": ["1-0"], "until": 1995})
            )?["rows"],
            json!([
                {"name": "Ada", "games": 1, "score": "100%", "elo": 2600, "years": [1990, 1990]}
            ])
        );
        assert_eq!(
            list("Players", "Name", false, "", 2, json!({}))?,
            json!({"type": "ListDatabaseNames", "total": 4, "rows": []})
        );
        assert_eq!(
            names("Players", "Name", true)?,
            json!(["Dan", "Cora", "Ben", "Ada"])
        );
        // A name without a value stands last in both directions.
        assert_eq!(
            names("Players", "Elo", false)?,
            json!(["Cora", "Ben", "Ada", "Dan"])
        );
        assert_eq!(
            names("Players", "Elo", true)?,
            json!(["Ada", "Ben", "Cora", "Dan"])
        );
        assert_eq!(
            names("Players", "Years", true)?,
            json!(["Dan", "Cora", "Ada", "Ben"])
        );
        assert!(
            list("Players", "Name", false, "", 1, json!({"eco_from": "F"})).is_err(),
            "a filter that the window refuses is refused here too"
        );
        Ok(())
    }

    #[test]
    fn annotation_filters_combine_with_the_others_in_every_list() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Club.zobrist");
        let game = |white, moves| format!("[White \"{white}\"]\n[Black \"Ben\"]\n\n{moves} *\n\n");
        let games = [
            game("Ada", "1. e4 {The best\nmove, says Åsa.} e5 $4"),
            game("Ada", "1. e4 (1. d4 d5 {The best move}) 1... e5 $146"),
            game("Cora", "1. e4 {[%clk 0:10:00]} e5 {[%cal Ge2e4]} 2. Nf3 $2"),
            game("Cora", "1. e4 e5"),
        ];
        fs::write(&source, games.concat())?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        for (filters, expected) in [
            (json!({}), json!([1, 2, 3, 4])),
            (json!({"text": " BEST move"}), json!([1, 2])),
            (json!({"text": "asa"}), json!([1])),
            (json!({"text": "clk"}), json!([])),
            (json!({"text": "  "}), json!([1, 2, 3, 4])),
            (json!({"kinds": ["Comments"]}), json!([1, 2])),
            (json!({"kinds": ["Comments", "Variations"]}), json!([2])),
            (json!({"kinds": ["Shapes"]}), json!([3])),
            (json!({"kinds": ["Novelty"]}), json!([2])),
            (json!({"symbols": ["?", "??"]}), json!([1, 3])),
            (json!({"symbols": ["!"]}), json!([])),
        ] {
            let query = json!({"annotations": filters});
            assert_eq!(listed(&path, &query), expected, "{filters}");
        }
        let judged = json!({"symbols": ["?", "??"]});
        let of_ada = json!({"player": "ada", "annotations": judged});
        assert_eq!(listed(&path, &of_ada), json!([1]));
        // A saved search keeps them.
        let query = |filters: &serde_json::Value| -> DatabaseGameQuery {
            serde_json::from_value(filters.clone()).unwrap()
        };
        let mut saved = of_ada;
        saved["sort"] = json!("Date");
        saved["descending"] = json!(true);
        saved["page"] = json!(1);
        assert_eq!(query(&json!(query(&saved))), query(&saved));
        assert_eq!(
            json!(query(&saved))["annotations"]["symbols"],
            json!(["?", "??"])
        );
        let names: DatabaseNameQuery = serde_json::from_value(json!({
            "games": {
                "annotations": judged, "sort": "Number", "descending": false, "page": 1
            },
            "of": "Players", "find": "", "sort": "Name", "descending": false, "page": 1
        }))?;
        let names = json!(names.list(&path)?);
        let count = |row: &serde_json::Value| json!([row["name"], row["games"]]);
        let counts: Vec<_> = names["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(count)
            .collect();
        assert_eq!(json!(counts), json!([["Ada", 1], ["Ben", 2], ["Cora", 1]]));
        Ok(())
    }

    #[test]
    fn a_material_filter_reads_typed_counts_and_finds_the_games_that_reached_it() -> io::Result<()>
    {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Endings.zobrist");
        let game = |white, position, moves| {
            format!(
                "[White \"{white}\"]\n[SetUp \"1\"]\n[FEN \"{position} w - - 0 1\"]\n\n{moves} *\n\n"
            )
        };
        let games = [
            // The rooks leave the board at once.
            game("Ada", "3rk3/pp6/8/8/8/8/PPP5/3RK3", "1. Rxd8+ Kxd8 2. Kd2"),
            // The same material with colours reversed stays until the end.
            game("Ben", "r3k3/ppp5/8/8/8/8/PP6/R3K3", "1. Kd2 Kd7 2. Kc3 Kc6"),
            game("Ada", "4kb2/p7/8/8/8/8/P7/4KB2", "1. Kd2"),
            game("Ben", "2b1k3/p7/8/8/8/8/P7/2B1K3", "1. Kf2"),
            game("Ben", "2b1k3/p7/8/8/8/8/P7/4KB2", "1. Kd2"),
        ];
        fs::write(&source, games.concat())?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        let rook = |pawns| json!({"queens": "0", "rooks": "1", "pawns": pawns});
        let refusal = "Enter pieces as a number such as 1, 1-2 or 3+.";
        for (material, expected) in [
            // Neither of these limits the material.
            (
                json!({"reversed": true, "moves": 3}),
                json!([1, 2, 3, 4, 5]),
            ),
            (json!({"white": rook(""), "black": rook("")}), json!([1, 2])),
            (json!({"white": rook("3"), "black": rook("2")}), json!([1])),
            (
                json!({"white": rook(" 3+ "), "black": rook("1-2")}),
                json!([1]),
            ),
            (
                json!({"white": rook("3"), "black": rook("2"), "reversed": true}),
                json!([1, 2]),
            ),
            (
                json!({"white": rook(""), "black": rook(""), "moves": 2}),
                json!([2]),
            ),
            (
                json!({"white": rook(""), "black": rook(""), "moves": 3}),
                json!([]),
            ),
            (
                json!({"white": {"rooks": "0"}, "black": {"pawns": "2 – 3"}}),
                json!([1]),
            ),
            (json!({"bishops": "Opposite"}), json!([3, 4])),
            (json!({"bishops": "Same"}), json!([5])),
            (json!({"white": {"pawns": "2-1"}}), json!(refusal)),
            (json!({"black": {"queens": "x"}}), json!(refusal)),
            (json!({"black": {"queens": "-"}}), json!(refusal)),
        ] {
            let query = json!({"material": material});
            assert_eq!(listed(&path, &query), expected, "{material}");
        }
        let of_ben = json!({
            "player": "Ben", "material": {"white": rook("3"), "black": rook("2"), "reversed": true}
        });
        assert_eq!(listed(&path, &of_ben), json!([2]));
        Ok(())
    }

    #[test]
    fn a_position_filter_finds_the_games_that_had_the_pieces_on_their_squares() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Outposts.zobrist");
        let games = [
            ("Ada", "1. Nc3 e6 2. Nd5"),
            // The knight reaches d5 only in a variation.
            ("Ada", "1. Nc3 e6 2. a3 (2. Nd5) 2... a6"),
            ("Ben", "1. a3 Nc6 2. a4 Nd4"),
            ("Ben", "1. Nc3 e6 2. Nd5 exd5"),
        ]
        .map(|(white, moves)| format!("[White \"{white}\"]\n\n{moves} *\n\n"));
        fs::write(&source, games.concat())?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        let knight = "8/8/8/3N4/8/8/8/8";
        let after_both = "rnbqkbnr/pppp1ppp/4p3/3N4/8/8/PPPPPPPP/R1BQKBNR";
        let refusal = "Enter the pieces as in a FEN, or put them on the board.";
        for (position, expected) in [
            // An empty board limits nothing.
            (json!({"pieces": " ", "exact": true}), json!([1, 2, 3, 4])),
            (
                json!({"pieces": "8/8/8/8/8/8/8/8", "exact": true}),
                json!([1, 2, 3, 4]),
            ),
            (json!({"pieces": knight}), json!([1, 4])),
            (
                json!({"pieces": knight, "reversed": true}),
                json!([1, 3, 4]),
            ),
            (json!({"pieces": knight, "exact": true}), json!([])),
            (
                json!({"pieces": format!(" {after_both} b KQkq - 1 2"), "exact": true}),
                json!([1, 4]),
            ),
            // The knight on d5 and a black pawn that has left e7 without reaching e6.
            (json!({"pieces": "8/4p3/8/3N4/8/8/8/8"}), json!([])),
            (json!({"pieces": "8/8/8/3p4/8/8/8/8"}), json!([4])),
            (json!({"pieces": "8/8/8/3N4/8/8/8"}), json!(refusal)),
            (json!({"pieces": "Nd5"}), json!(refusal)),
        ] {
            let query = json!({"position": position});
            assert_eq!(listed(&path, &query), expected, "{position}");
        }
        let of_ben = json!({
            "player": "Ben",
            "position": {"pieces": knight, "reversed": true},
            "material": {"white": {"knights": "1"}}
        });
        assert_eq!(listed(&path, &of_ben), json!([4]));
        Ok(())
    }

    #[test]
    fn a_search_saved_by_an_earlier_version_keeps_its_filters() {
        let earlier = |year, result, extra| {
            let mut query = json!({
                "player": "Ada", "event": null, "year": year, "result": result,
                "sort": "Black", "descending": true, "page": 1
            });
            if let Some(extra) = extra {
                query["extra"] = extra;
            }
            let query: DatabaseGameQuery = serde_json::from_value(query).unwrap();
            let read = json!(query);
            assert_eq!(read["player"], "Ada");
            assert_eq!(read["sort"], "Black");
            assert_eq!(read["descending"], true);
            let extra = &read["extra"];
            json!([
                extra["white"],
                extra["since"],
                extra["until"],
                extra["results"]
            ])
        };
        assert_eq!(earlier(None, None, None), json!(["", null, null, []]));
        assert_eq!(
            earlier(Some("2025"), Some("0-1"), None),
            json!(["", 2025, 2025, ["0-1"]])
        );
        let extra = json!({"white": "Ada", "black": "", "since": 2000, "until": null});
        assert_eq!(
            earlier(None, None, Some(extra.clone())),
            json!(["Ada", 2000, null, []])
        );
        assert_eq!(
            earlier(Some("2025"), None, Some(extra)),
            json!(["Ada", 2025, 2025, []])
        );
    }
}
