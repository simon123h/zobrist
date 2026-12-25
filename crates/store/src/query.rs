use std::cmp::{Ordering, Reverse};
use std::collections::hash_map::Entry;
use std::collections::{HashMap, VecDeque};
use std::io;
use std::num::{NonZeroU64, NonZeroUsize};
use std::ops::{Range, RangeInclusive};
use std::str::FromStr;
use std::sync::{Arc, Mutex, PoisonError};

use shakmaty::{Chess, Color, KnownOutcome, Outcome, san::SanPlus};
use zobrist_core::game::{Game, Move};

use crate::codec::{self, Decoder, Location};
use crate::index_file::{self, Card, Covered, Games, IndexPiece, List, PositionIndex, Wanted};
use crate::list_tables::{BLACK, DATE, EVENT, PageSearch, Selection, WHITE};
use crate::shared_games::SharedGames;
use crate::{Database, OpenError, PgnGameRow, PlayerSearch, SearchText};

pub(super) const PAGE_SIZE: usize = 100;
/// The four-digit year of a PGN date, even if its month or day is unknown.
#[must_use]
pub fn pgn_year(date: &str) -> Option<u16> {
    date.split('.')
        .next()
        .filter(|year| year.len() == 4 && year.bytes().all(|digit| digit.is_ascii_digit()))
        .and_then(|year| year.parse().ok())
}

/// The rating in a PGN tag. Zero stands for a player without one.
#[must_use]
pub fn pgn_rating(elo: &str) -> Option<u16> {
    elo.trim().parse().ok().filter(|&elo| elo > 0)
}

/// The place of an ECO tag between A00, which is 0, and E99. A variation as in B90/05 has no
/// effect.
#[must_use]
pub fn pgn_eco(code: &str) -> Option<u16> {
    let &[letter, tens, ones] = code.trim().get(..3)?.as_bytes() else {
        return None;
    };
    let letter = letter.to_ascii_uppercase();
    (matches!(letter, b'A'..=b'E') && tens.is_ascii_digit() && ones.is_ascii_digit()).then(|| {
        u16::from(letter - b'A') * 100 + u16::from(tens - b'0') * 10 + u16::from(ones - b'0')
    })
}

/// Whose rating must lie in a range.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RatedPlayers {
    /// Both players.
    Both,
    /// At least one player.
    One,
    /// The average of both.
    Average,
}

/// The ratings and openings that a game must have. A missing or unreadable tag never matches.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct HeaderRanges {
    /// Whose rating must lie in which range.
    pub ratings: Option<(RatedPlayers, RangeInclusive<u16>)>,
    /// The first and last ECO code as [`pgn_eco`] reads them.
    pub codes: Option<RangeInclusive<u16>>,
}

impl HeaderRanges {
    /// Whether a game with these texts of its `ECO`, `WhiteElo` and `BlackElo` tags matches.
    #[must_use]
    pub fn admit(
        &self,
        eco: Option<&str>,
        white_elo: Option<&str>,
        black_elo: Option<&str>,
    ) -> bool {
        self.admit_code(eco.and_then(pgn_eco))
            && self.admit_ratings(
                white_elo.and_then(pgn_rating),
                black_elo.and_then(pgn_rating),
            )
    }

    pub(super) fn admit_code(&self, code: Option<u16>) -> bool {
        let mut codes = self.codes.iter();
        codes.all(|codes| code.is_some_and(|code| codes.contains(&code)))
    }

    pub(super) fn admit_ratings(&self, white: Option<u16>, black: Option<u16>) -> bool {
        self.ratings.as_ref().is_none_or(|(players, range)| {
            let fits = |elo: Option<u16>| elo.is_some_and(|elo| range.contains(&elo));
            match players {
                RatedPlayers::Both => fits(white) && fits(black),
                RatedPlayers::One => fits(white) || fits(black),
                RatedPlayers::Average => {
                    fits(white.zip(black).map(|(white, black)| white.midpoint(black)))
                }
            }
        })
    }

    fn admit_row(&self, row: &PgnGameRow) -> bool {
        self.admit(
            row.eco.as_deref(),
            row.white_elo.as_deref(),
            row.black_elo.as_deref(),
        )
    }
}

/// The result markers by their stored codes.
const RESULTS: [&str; 4] = ["*", "1-0", "0-1", "1/2-1/2"];

/// What the tables of an index can tell about a game. All parts must match.
#[derive(Default)]
pub(super) struct Filter {
    pub wanted: Option<Wanted>,
    /// Each finds White or Black.
    pub players: Vec<PlayerSearch>,
    /// Each is in the event.
    pub events: Vec<SearchText>,
    pub ranges: HeaderRanges,
}

type Predicate<'a> = &'a (dyn Fn(&PgnGameRow) -> bool + Sync);

/// The column that orders a game list.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum GameColumn {
    /// The original one-based game number.
    #[default]
    Number,
    /// The White player.
    White,
    /// The Black player.
    Black,
    /// The result marker.
    Result,
    /// The PGN date.
    Date,
    /// The event name.
    Event,
}

impl FromStr for GameColumn {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "number" => Ok(Self::Number),
            "white" => Ok(Self::White),
            "black" => Ok(Self::Black),
            "result" => Ok(Self::Result),
            "date" => Ok(Self::Date),
            "event" => Ok(Self::Event),
            _ => Err("expected number, white, black, result, date or event"),
        }
    }
}

/// All supplied filters must match the same game.
#[derive(Debug, Default, Eq, PartialEq)]
pub struct GameQuery {
    /// Each finds one of the two players as a [`PlayerSearch`].
    pub players: Vec<String>,
    /// Parts of the event, matched as a [`SearchText`].
    pub events: Vec<String>,
    /// The four-digit years of the PGN date. An unknown year is in no range.
    pub years: Option<RangeInclusive<u16>>,
    /// Any of these result markers, or every result if there is none.
    pub results: Vec<String>,
    /// The ratings and ECO codes.
    pub ranges: HeaderRanges,
    /// The column to order matches by.
    pub sort: GameColumn,
    /// Put larger values first. Ties always keep their original order.
    pub descending: bool,
}

impl GameQuery {
    fn keeps_stored_order(&self) -> bool {
        self.sort == GameColumn::Number && !self.descending
    }

    /// What the years and results of the games rule out.
    fn wanted(&self) -> Option<Wanted> {
        let admits = |marker: &str| self.results.iter().any(|result| result == marker);
        (self.years.is_some() || !self.results.is_empty()).then(|| Wanted {
            years: self.years.clone().unwrap_or(0..=u16::MAX),
            unknown_years: self.years.is_none(),
            results: RESULTS.map(|marker| self.results.is_empty() || admits(marker)),
        })
    }

    fn takes_all(&self) -> bool {
        self.players.is_empty()
            && self.events.is_empty()
            && self.years.is_none()
            && self.results.is_empty()
            && self.ranges == HeaderRanges::default()
    }

    fn compare(&self, left: &PgnGameRow, right: &PgnGameRow) -> Ordering {
        let order = match self.sort {
            GameColumn::Number => left.number.cmp(&right.number),
            GameColumn::White => left.white.cmp(&right.white),
            GameColumn::Black => left.black.cmp(&right.black),
            GameColumn::Result => left.result.cmp(&right.result),
            GameColumn::Date => left.date.cmp(&right.date),
            GameColumn::Event => left.event.cmp(&right.event),
        };
        let order = if self.descending {
            order.reverse()
        } else {
            order
        };
        order.then_with(|| left.number.cmp(&right.number))
    }
}

/// The matches that can still appear on the wanted page.
#[derive(Default)]
struct MatchingRows {
    /// In the stored order the wanted rows so far, otherwise the best so far. Then those up to
    /// the last wanted one come first, and that one is the worst of them.
    rows: Vec<PgnGameRow>,
    sorted: bool,
    total: usize,
}

impl MatchingRows {
    fn add(&mut self, row: &PgnGameRow, query: &GameQuery, wanted: Range<usize>) {
        let rank = self.total;
        self.total += 1;
        if query.keeps_stored_order() {
            if wanted.contains(&rank) {
                self.rows.push(row.clone());
            }
        } else if !self.sorted || query.compare(row, &self.rows[wanted.end - 1]).is_lt() {
            self.rows.push(row.clone());
            self.drop_worst(query, wanted.end);
        }
    }

    fn drop_worst(&mut self, query: &GameQuery, end: usize) {
        if self.rows.len() / 2 >= end {
            self.rows
                .select_nth_unstable_by(end - 1, |a, b| query.compare(a, b));
            self.rows.truncate(end);
            self.sorted = true;
        }
    }

    fn finish(mut self, query: &GameQuery, wanted: Range<usize>) -> GameList {
        if !query.keeps_stored_order() {
            self.rows.sort_unstable_by(|a, b| query.compare(a, b));
            self.rows.truncate(wanted.end);
            self.rows.drain(..wanted.start.min(self.rows.len()));
        }
        GameList {
            rows: self.rows,
            total: self.total,
        }
    }
}

/// One page of a collection query, or all matches when no page was requested.
#[derive(Debug)]
pub struct GameList {
    /// Rows in the requested order, numbered as in the collection.
    pub rows: Vec<PgnGameRow>,
    /// The number of matches across all pages.
    pub total: usize,
}

/// One continuation of a position, counted once per game.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DatabaseMove {
    /// Standard algebraic notation, including check and mate.
    pub san: String,
    /// Games that played the move, including unfinished games.
    pub games: usize,
    /// Games won by White.
    pub white_wins: usize,
    /// Games drawn.
    pub draws: usize,
    /// Games won by Black.
    pub black_wins: usize,
}

/// Main-line matches for one position in a collection.
#[derive(Debug)]
pub struct PositionMatches {
    /// All continuations, most played first. Ties are ordered by notation.
    pub moves: Vec<DatabaseMove>,
    /// The requested page of games, optionally limited to a continuation.
    pub games: GameList,
}

/// One continuation across the collections in the comparison.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ComparisonMove {
    /// The move from the requested position.
    pub played: Move,
    /// Standard algebraic notation, including check and mate.
    pub san: String,
    /// One count per source in input order. Absent where the move was never played.
    pub cells: Vec<Option<DatabaseMove>>,
}

/// A matching game and its copies in other collections.
#[derive(Clone, Debug)]
pub struct ComparisonGame {
    /// The header in the first matching collection.
    pub row: PgnGameRow,
    /// Source index and original one-based number for each copy.
    pub origins: Vec<(usize, u64)>,
    /// Main-line moves before the first matching position.
    pub ply: usize,
    /// The next move, or none when this game ends at the match.
    pub san: Option<String>,
}

/// All continuations and a filtered page of games from several collections.
#[derive(Clone, Debug, Default)]
pub struct PositionComparison {
    /// Continuations ordered by combined frequency, then notation.
    pub moves: Vec<ComparisonMove>,
    /// The requested page in source and original game order.
    pub rows: Vec<ComparisonGame>,
    /// Games across all pages after grouping copies.
    pub total: usize,
}

const SAVED_PAGES: usize = 32;
const PAGE_TAG_BYTES: usize = 64 * 1024;

#[derive(Debug, Default)]
pub(super) struct PositionPages(Mutex<VecDeque<Arc<PositionPage>>>);

#[derive(Debug)]
struct PositionPage {
    target: Chess,
    page: NonZeroUsize,
    answer: Mutex<PageAnswer>,
}

#[derive(Debug)]
enum PageAnswer {
    Pending,
    Saved(Arc<PositionComparison>),
    TooLarge,
}

impl PositionPages {
    fn get_or_search(
        &self,
        target: &Chess,
        page: NonZeroUsize,
        search: impl FnOnce() -> Result<PositionComparison, OpenError>,
    ) -> Result<PositionComparison, OpenError> {
        let mut pages = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let entry = if let Some(entry) = pages
            .iter()
            .find(|entry| entry.page == page && entry.target == *target)
        {
            Arc::clone(entry)
        } else {
            // Evict the oldest idle page. Never evict a search while another caller waits for it.
            if pages.len() == SAVED_PAGES {
                let Some(index) = pages.iter().position(|entry| Arc::strong_count(entry) == 1)
                else {
                    drop(pages);
                    return search();
                };
                pages.remove(index);
            }
            let entry = Arc::new(PositionPage {
                target: target.clone(),
                page,
                answer: Mutex::new(PageAnswer::Pending),
            });
            pages.push_back(Arc::clone(&entry));
            entry
        };
        drop(pages);

        let mut answer = entry.answer.lock().unwrap_or_else(PoisonError::into_inner);
        match &*answer {
            PageAnswer::Saved(result) => {
                let result = Arc::clone(result);
                drop(answer);
                Ok((*result).clone())
            }
            PageAnswer::TooLarge => {
                drop(answer);
                search()
            }
            PageAnswer::Pending => {
                let result = search()?;
                // Only PGN tags can grow without a chess rule or the page size bounding them.
                let bytes: usize = result
                    .rows
                    .iter()
                    .map(|game| {
                        let row = &game.row;
                        row.white.len()
                            + row.black.len()
                            + row.date.len()
                            + row.event.len()
                            + row.result.len()
                            + row.eco.as_ref().map_or(0, String::len)
                            + row.white_elo.as_ref().map_or(0, String::len)
                            + row.black_elo.as_ref().map_or(0, String::len)
                    })
                    .sum();
                *answer = if bytes <= PAGE_TAG_BYTES {
                    PageAnswer::Saved(Arc::new(result.clone()))
                } else {
                    PageAnswer::TooLarge
                };
                Ok(result)
            }
        }
    }
}

impl ComparisonMove {
    fn count(&mut self, source: usize, result: Outcome) {
        let row = self.cells[source].get_or_insert_with(|| DatabaseMove {
            san: self.san.clone(),
            ..DatabaseMove::default()
        });
        row.games += 1;
        match result {
            Outcome::Known(KnownOutcome::Decisive {
                winner: Color::White,
            }) => row.white_wins += 1,
            Outcome::Known(KnownOutcome::Decisive {
                winner: Color::Black,
            }) => row.black_wins += 1,
            Outcome::Known(KnownOutcome::Draw) => row.draws += 1,
            Outcome::Unknown => {}
        }
    }

    /// Adds the count of other games of the only source.
    fn include(&mut self, other: &Self) {
        if let (Some(count), Some(other)) = (&mut self.cells[0], &other.cells[0]) {
            count.games += other.games;
            count.white_wins += other.white_wins;
            count.draws += other.draws;
            count.black_wins += other.black_wins;
        }
    }

    fn order(&self) -> (Reverse<usize>, &str) {
        (
            Reverse(self.cells.iter().flatten().map(|cell| cell.games).sum()),
            &self.san,
        )
    }
}

/// What a single collection is asked for.
#[derive(Clone, Copy)]
struct Request<'a> {
    target: &'a Chess,
    san: Option<&'a str>,
    years: Option<&'a RangeInclusive<u16>>,
    /// The rank of the first game to show.
    offset: usize,
    /// The numbers of games in ascending order that another collection shows. They count for
    /// the moves but have no rank here.
    hidden: &'a [u64],
}

impl Request<'_> {
    /// Whether a game with the position has a rank.
    fn ranks(&self, number: u64, next: Option<&str>) -> bool {
        (self.san.is_none() || self.san == next) && self.hidden.binary_search(&number).is_err()
    }
}

impl Database {
    /// Searches each main line up to the first occurrence of the position, ignoring clocks.
    /// A final position matches only when no continuation is selected. Pages start at one
    /// and contain at most 100 games in their original order.
    pub fn search_position(
        &mut self,
        target: &Chess,
        san: Option<&str>,
        page: NonZeroUsize,
    ) -> Result<PositionMatches, OpenError> {
        let comparison =
            Self::compare_position(std::slice::from_ref(self), target, None, san, page)?;
        Ok(PositionMatches {
            moves: comparison
                .moves
                .into_iter()
                .flat_map(|row| row.cells)
                .flatten()
                .collect(),
            games: GameList {
                rows: comparison.rows.into_iter().map(|game| game.row).collect(),
                total: comparison.total,
            },
        })
    }

    /// Compares the first main-line occurrence in each game, ignoring the position's clocks.
    /// The zero-based source and SAN filters restrict only the page, never the counts.
    /// Copies with named players, matching roster tags, result, start and complete main line
    /// are paired in file order across sources. Repeats within one source remain separate.
    /// The selected source, if any, comes first in each row. Pages of 100 start at one.
    pub fn compare_position(
        sources: &[Self],
        target: &Chess,
        source: Option<usize>,
        san: Option<&str>,
        page: NonZeroUsize,
    ) -> Result<PositionComparison, OpenError> {
        let search = || Self::compare_position_filtered(sources, target, source, san, page, None);
        if let [database] = sources
            && source.is_none()
            && san.is_none()
        {
            database
                .indexes
                .position_pages
                .get_or_search(target, page, search)
        } else {
            search()
        }
    }

    /// Like [`Self::compare_position`], restricting both counts and games to the selected
    /// years. Unknown years match only when no date restriction is in effect.
    pub fn compare_position_filtered(
        sources: &[Self],
        target: &Chess,
        source: Option<usize>,
        san: Option<&str>,
        page: NonZeroUsize,
        years: Option<&RangeInclusive<u16>>,
    ) -> Result<PositionComparison, OpenError> {
        Self::compare_position_by_source(sources, target, source, san, page, |_| years)
    }

    /// Like [`Self::compare_position_filtered`], choosing a range for each zero-based
    /// source index. Only eligible copies contribute to a matching game's origins.
    pub fn compare_position_by_source<'a>(
        sources: &[Self],
        target: &Chess,
        source: Option<usize>,
        san: Option<&str>,
        page: NonZeroUsize,
        years: impl Fn(usize) -> Option<&'a RangeInclusive<u16>>,
    ) -> Result<PositionComparison, OpenError> {
        if source.is_some_and(|index| index >= sources.len()) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Unknown collection").into());
        }
        let years: Vec<_> = (0..sources.len()).map(years).collect();
        let offset = (page.get() - 1).saturating_mul(PAGE_SIZE);
        let mut found = match sources {
            [] => PositionComparison::default(),
            [database] => database.compare_alone(Request {
                target,
                san,
                years: years[0],
                offset,
                hidden: &[],
            })?,
            _ => Self::compare_together(sources, target, source, san, offset, &years)?,
        };
        found
            .moves
            .sort_unstable_by(|a, b| a.order().cmp(&b.order()));
        Ok(found)
    }

    /// Joins the answers of several collections. Of the copies of a game only the first is
    /// counted and shown.
    fn compare_together(
        sources: &[Self],
        target: &Chess,
        source: Option<usize>,
        san: Option<&str>,
        offset: usize,
        years: &[Option<&RangeInclusive<u16>>],
    ) -> Result<PositionComparison, OpenError> {
        let shared = SharedGames::of(sources)?;
        let shared = shared.with_position(sources, target, san)?;
        // The copies of each game in each collection where its year counts.
        let shared: Vec<Vec<_>> = shared
            .into_iter()
            .map(|copies| {
                let copies = copies.chunk_by(|a, b| a.source == b.source);
                copies
                    .filter(|copies| copies[0].in_years(years[copies[0].source]))
                    .collect()
            })
            .collect();
        let mut hidden = vec![Vec::new(); sources.len()];
        if source.is_none() {
            for copies in &shared {
                // A collection can hold a game more than once. Its second copy matches only
                // the second copy in another collection.
                let mut shown = 0;
                for copies in copies {
                    let repeated = copies.iter().take(shown);
                    hidden[copies[0].source].extend(repeated.map(|game| game.number));
                    shown = shown.max(copies.len());
                }
            }
        }

        let mut moves: HashMap<_, ComparisonMove> = HashMap::new();
        let mut rows: Vec<ComparisonGame> = Vec::new();
        let mut on_page = HashMap::new();
        let mut total = 0;
        for (index, database) in sources.iter().enumerate() {
            hidden[index].sort_unstable();
            let include = source.is_none_or(|selected| selected == index);
            let shows = include && rows.len() < PAGE_SIZE;
            let found = database.compare_alone(Request {
                target,
                san,
                years: years[index],
                offset: if shows {
                    offset.saturating_sub(total)
                } else {
                    usize::MAX
                },
                hidden: &hidden[index],
            })?;
            for mut found in found.moves {
                let joined = moves.entry(found.played).or_insert_with(|| ComparisonMove {
                    played: found.played,
                    san: found.san,
                    cells: vec![None; sources.len()],
                });
                joined.cells[index] = found.cells[0].take();
            }
            if include {
                total += found.total;
                let free = PAGE_SIZE - rows.len();
                for mut game in found.rows.into_iter().take(free) {
                    game.origins = vec![(index, game.row.number)];
                    on_page.insert((index, game.row.number), rows.len());
                    rows.push(game);
                }
            }
        }
        for copies in &shared {
            for shown in copies {
                for (place, game) in shown.iter().enumerate() {
                    let Some(&row) = on_page.get(&(game.source, game.number)) else {
                        continue;
                    };
                    let others = copies
                        .iter()
                        .filter(|copies| copies[0].source != game.source)
                        .filter_map(|copies| copies.get(place));
                    rows[row]
                        .origins
                        .extend(others.map(|copy| (copy.source, copy.number)));
                }
            }
        }
        Ok(PositionComparison {
            moves: moves.into_values().collect(),
            rows,
            total,
        })
    }

    fn compare_alone(&self, request: Request<'_>) -> Result<PositionComparison, OpenError> {
        let Request { target, offset, .. } = request;
        let (covered, found) = self.compare_indexed(request).unwrap_or_default();
        let every_game = request.san.is_none() && request.hidden.is_empty();
        let PositionComparison {
            moves: counted,
            mut rows,
            mut total,
        } = found;
        let mut moves: HashMap<_, ComparisonMove> = HashMap::new();
        for row in counted {
            match moves.entry(row.played) {
                Entry::Occupied(mut known) => known.get_mut().include(&row),
                Entry::Vacant(place) => {
                    place.insert(row);
                }
            }
        }
        // If every match has a rank, only the tags of the page are read.
        let tag_rows = every_game.then(|| {
            offset.saturating_sub(total)..offset.saturating_add(PAGE_SIZE).saturating_sub(total)
        });
        self.visit_positions(
            target,
            covered,
            tag_rows.as_ref(),
            request.years,
            |number, record, found| {
                let next = found
                    .next
                    .map(|played| count_move(&mut moves, played, target, record.result));
                if !request.ranks(number, next) {
                    return;
                }
                if total >= offset && rows.len() < PAGE_SIZE {
                    rows.push(ComparisonGame {
                        row: PgnGameRow::from_tags(number, &record.tags, record.result),
                        origins: vec![(0, number)],
                        ply: found.ply,
                        san: next.map(str::to_owned),
                    });
                }
                total += 1;
            },
        )?;
        Ok(PositionComparison {
            moves: moves.into_values().collect(),
            rows,
            total,
        })
    }

    /// The answer for the games that indexes cover, if these have no damage. A move has its own
    /// count from each index.
    fn compare_indexed(&self, request: Request<'_>) -> Option<(Covered, PositionComparison)> {
        let index = self.index.as_ref()?;
        let mut all = PositionComparison::default();
        for piece in &index.pieces {
            let free = PAGE_SIZE - all.rows.len();
            let request = Request {
                offset: if free > 0 {
                    request.offset.saturating_sub(all.total)
                } else {
                    usize::MAX
                },
                hidden: piece.covers(request.hidden),
                ..request
            };
            let found = match piece.find(request.target).ok()? {
                Games::Common(list) => self.compare_listed(piece, &list, request),
                Games::Candidates(games) => self.compare_candidates(piece, &games, request),
            };
            let found = found.ok()?;
            all.moves.extend(found.moves);
            all.rows.extend(found.rows.into_iter().take(free));
            all.total += found.total;
        }
        Some((index.covered, all))
    }

    /// Replays the few games that the index names for a position.
    fn compare_candidates(
        &self,
        index: &IndexPiece,
        games: &[u64],
        request: Request<'_>,
    ) -> io::Result<PositionComparison> {
        let target = request.target;
        let cards = index.cards(games)?;
        let found = index_file::read_together(&cards, |card| self.replay_card(card, target))?;
        let mut moves = HashMap::new();
        let mut rows = Vec::new();
        let mut total = 0;
        for (card, found) in cards.into_iter().zip(found) {
            let Some(found) = found else {
                continue;
            };
            if request.years.is_some_and(|years| {
                pgn_year(&card.row.date).is_none_or(|year| !years.contains(&year))
            }) {
                continue;
            }
            let next = found
                .next
                .map(|played| count_move(&mut moves, played, target, card.result));
            if !request.ranks(card.row.number, next) {
                continue;
            }
            if total >= request.offset && rows.len() < PAGE_SIZE {
                rows.push(ComparisonGame {
                    origins: vec![(0, card.row.number)],
                    row: card.row,
                    ply: found.ply,
                    san: next.map(str::to_owned),
                });
            }
            total += 1;
        }
        Ok(PositionComparison {
            moves: moves.into_values().collect(),
            rows,
            total,
        })
    }

    /// Reads the counts of a common position and one page of its games.
    fn compare_listed(
        &self,
        index: &IndexPiece,
        list: &List,
        request: Request<'_>,
    ) -> io::Result<PositionComparison> {
        let Request {
            target,
            years,
            hidden,
            ..
        } = request;
        let moves = list.played(target)?;
        let name = |next: usize| moves[next].as_ref().map(|(_, san)| san.as_str());
        let selected = list.selected(target, request.san)?;
        let selected = selected.as_deref();
        let runs = index.runs(list, years)?;
        let total: usize = runs.iter().map(|run| run.matching(selected)).sum();
        let total = total.checked_sub(hidden.len()).ok_or_else(codec::damaged)?;
        let wanted = request.offset..request.offset.saturating_add(PAGE_SIZE);
        let page = index.page(list, &runs, selected, years, hidden, wanted)?;
        let numbers: Vec<_> = page.iter().map(|game| game.number).collect();
        let mut rows = Vec::with_capacity(page.len());
        for (card, game) in index.cards(&numbers)?.into_iter().zip(page) {
            let ply = match game.ply {
                Some(ply) => ply,
                None => {
                    self.replay_card(&card, target)?
                        .ok_or_else(codec::damaged)?
                        .ply
                }
            };
            rows.push(ComparisonGame {
                origins: vec![(0, card.row.number)],
                row: card.row,
                ply,
                san: name(game.next).map(str::to_owned),
            });
        }
        let moves = moves
            .into_iter()
            .enumerate()
            .filter_map(|(next, played)| {
                let (played, san) = played?;
                let count = |kind: usize| runs.iter().map(|run| run.counts[next][kind]).sum();
                let [games, white_wins, black_wins, draws] = std::array::from_fn(count);
                (games > 0).then(|| ComparisonMove {
                    played,
                    cells: vec![Some(DatabaseMove {
                        san: san.clone(),
                        games,
                        white_wins,
                        draws,
                        black_wins,
                    })],
                    san,
                })
            })
            .collect();
        Ok(PositionComparison { moves, rows, total })
    }

    fn replay_card(&self, card: &Card, target: &Chess) -> io::Result<Option<codec::Occurrence>> {
        codec::find_position(self, card, target)
    }

    /// Searches headers across the collection. Pages contain up to 100 matches and count from 1.
    pub fn query(
        &mut self,
        query: &GameQuery,
        page: Option<NonZeroUsize>,
    ) -> Result<GameList, OpenError> {
        if let Some(page) = page
            && query.sort == GameColumn::Number
            && query.takes_all()
        {
            return self.numbered_page(page, query.descending);
        }
        self.list(query, page, None)
    }

    fn numbered_page(&self, page: NonZeroUsize, descending: bool) -> Result<GameList, OpenError> {
        let total = usize::try_from(self.game_count()).map_err(|_| OpenError::Damaged)?;
        let offset = (page.get() - 1).saturating_mul(PAGE_SIZE).min(total);
        let end = offset.saturating_add(PAGE_SIZE).min(total);
        let (start, stop) = if descending {
            (total - end, total - offset)
        } else {
            (offset, end)
        };
        if let Some(index) = &self.index
            && let Ok(mut rows) = self.indexed_rows(index, start as u64..stop as u64)
        {
            if descending {
                rows.reverse();
            }
            return Ok(GameList { rows, total });
        }
        let mut decoder = Decoder::new(self, 0, Location::default())?;
        let mut rows = Vec::with_capacity(stop - start);
        for number in 0..stop {
            if number < start {
                decoder.skip_row()?;
            } else {
                let row = decoder.next_row(number as u64 + 1)?;
                rows.push(row.ok_or(OpenError::Damaged)?);
            }
        }
        if descending {
            rows.reverse();
        }
        Ok(GameList { rows, total })
    }

    /// Reads adjacent rows from the index and those of games that it lacks from the collection.
    fn indexed_rows(
        &self,
        index: &PositionIndex,
        games: Range<u64>,
    ) -> io::Result<Vec<PgnGameRow>> {
        let covered = index.covered;
        let numbers: Vec<_> = (games.start..games.end.min(covered.games)).collect();
        let cards = index.cards(&numbers)?;
        let mut rows: Vec<_> = cards.into_iter().map(|card| card.row).collect();
        if games.end > covered.games {
            let mut decoder = self.decoder_after(covered)?;
            for number in covered.games..games.end {
                if number < games.start {
                    decoder.skip_row()?;
                } else {
                    rows.push(decoder.next_row(number + 1)?.ok_or_else(codec::damaged)?);
                }
            }
        }
        Ok(rows)
    }

    /// Collects something from the rows of all games on several cores and joins the parts in the
    /// order of the games.
    pub(super) fn fold_rows<T: Default + Send>(
        &self,
        select: impl Fn(&mut T, &PgnGameRow) + Sync,
        join: impl Fn(&mut T, T),
    ) -> Result<T, OpenError> {
        let mut all = T::default();
        let mut covered = Covered::default();
        if let Some(index) = &self.index {
            let mut indexed = T::default();
            let mut take = |part| join(&mut indexed, part);
            let mut pieces = index.pieces.iter();
            let visited = pieces.try_for_each(|piece| {
                let every_game = piece.select(&Filter::default())?;
                piece.visit_rows(&every_game, &select, &mut take)
            });
            if visited.is_ok() {
                all = indexed;
                covered = index.covered;
            }
        }
        let mut decoder = self.decoder_after(covered)?;
        for number in covered.games + 1.. {
            let Some(row) = decoder.next_row(number)? else {
                break;
            };
            select(&mut all, &row);
        }
        Ok(all)
    }

    /// Applies an additional header filter before sorting, counting and paging matches.
    pub fn query_filtered(
        &mut self,
        query: &GameQuery,
        page: Option<NonZeroUsize>,
        predicate: impl Fn(&PgnGameRow) -> bool + Sync,
    ) -> Result<GameList, OpenError> {
        self.list(query, page, Some(&predicate))
    }

    fn list(
        &self,
        query: &GameQuery,
        page: Option<NonZeroUsize>,
        predicate: Option<Predicate<'_>>,
    ) -> Result<GameList, OpenError> {
        let offset = page.map_or(0, |page| (page.get() - 1).saturating_mul(PAGE_SIZE));
        let end = page.map_or(usize::MAX, |_| offset.saturating_add(PAGE_SIZE));
        let players = query.players.iter().map(|text| PlayerSearch::new(text));
        let players: Vec<_> = players.collect();
        let events = query.events.iter().map(|part| SearchText::new(part));
        let events: Vec<_> = events.collect();
        let matches = |row: &PgnGameRow| {
            players
                .iter()
                .all(|player| player.finds(&row.white) || player.finds(&row.black))
                && events.iter().all(|part| part.is_in(&row.event))
                && query.years.as_ref().is_none_or(|years| {
                    pgn_year(&row.date).is_some_and(|year| years.contains(&year))
                })
                && (query.results.is_empty() || query.results.contains(&row.result))
                && query.ranges.admit_row(row)
                && predicate.is_none_or(|predicate| predicate(row))
        };
        if let Some(index) = &self.index {
            let filter = Filter {
                wanted: query.wanted(),
                players: players.clone(),
                events: events.clone(),
                ranges: query.ranges.clone(),
            };
            if let Ok(list) =
                self.list_selected(index, query, offset..end, &filter, predicate, matches)
            {
                return Ok(list);
            }
        }
        let mut found = MatchingRows::default();
        let mut decoder = Decoder::new(self, 0, Location::default())?;
        for number in 1.. {
            let Some(row) = decoder.next_row(number)? else {
                break;
            };
            if matches(&row) {
                found.add(&row, query, offset..end);
            }
        }
        Ok(found.finish(query, offset..end))
    }

    /// Answers a query from the tables of the index. It reads only the rows of the page, unless
    /// the predicate has to see the rows of all games that pass the filter.
    fn list_selected(
        &self,
        index: &PositionIndex,
        query: &GameQuery,
        page: Range<usize>,
        filter: &Filter,
        predicate: Option<Predicate<'_>>,
        matches: impl Fn(&PgnGameRow) -> bool,
    ) -> io::Result<GameList> {
        let mut later = self.rows_after(index.covered)?;
        later.retain(matches);
        let mut pieces = Vec::with_capacity(index.pieces.len());
        for piece in &index.pieces {
            let mut selection = piece.select(filter)?;
            if let Some(predicate) = predicate {
                selection = piece.select_rows(&selection, predicate)?;
            }
            pieces.push((piece, selection));
        }
        let selected = pieces.iter().map(|(_, selection)| selection.count);
        let total = selected.sum::<usize>() + later.len();
        let page = page.start.min(total)..page.end.min(total);
        let mut numbers = if page.is_empty() {
            Vec::new()
        } else if page.len() == total {
            let later = later.iter().map(|row| row.number - 1);
            selected_games(&pieces).chain(later).collect()
        } else {
            games_on_page(query, &pieces, &later, page, total)?
        };
        numbers.sort_unstable();
        let covered = numbers.partition_point(|number| *number < index.covered.games);
        let (covered, behind) = numbers.split_at(covered);
        let cards = index.cards(covered)?;
        let mut rows: Vec<_> = cards.into_iter().map(|card| card.row).collect();
        let on_page = |row: &PgnGameRow| behind.binary_search(&(row.number - 1)).is_ok();
        rows.extend(later.into_iter().filter(on_page));
        rows.sort_unstable_by(|a, b| query.compare(a, b));
        Ok(GameList { rows, total })
    }

    /// Reads the rows of the games that no index covers.
    fn rows_after(&self, covered: Covered) -> io::Result<Vec<PgnGameRow>> {
        let mut decoder = self.decoder_after(covered)?;
        let mut rows = Vec::new();
        while let Some(row) = decoder.next_row(covered.games + rows.len() as u64 + 1)? {
            rows.push(row);
        }
        Ok(rows)
    }

    /// Reads the complete game with this original number, or `None` past the last game.
    pub fn game(&mut self, number: NonZeroU64) -> Result<Option<Game>, OpenError> {
        let target = number.get() - 1;
        if target >= self.game_count() {
            return Ok(None);
        }
        let (first, location) = self.near(target);
        let mut decoder = Decoder::for_few_games(self, first, location)?;
        for _ in first..target {
            decoder.skip_stored_game()?;
        }
        Ok(decoder.next_game()?)
    }
}

/// The zero-based numbers of the selected games of all indexes, in ascending order.
fn selected_games<'a>(
    pieces: &'a [(&IndexPiece, Selection)],
) -> impl DoubleEndedIterator<Item = u64> + Clone + 'a {
    pieces.iter().flat_map(|(piece, selection)| {
        let first = piece.before.games;
        selection.games().map(move |game| first + game as u64)
    })
}

/// The zero-based numbers of the games on a page, which ends at or before the last match.
fn games_on_page(
    query: &GameQuery,
    pieces: &[(&IndexPiece, Selection)],
    later: &[PgnGameRow],
    page: Range<usize>,
    total: usize,
) -> io::Result<Vec<u64>> {
    let later_games = later.iter().map(|row| row.number - 1);
    let column = match query.sort {
        GameColumn::Number => {
            let games = selected_games(pieces).chain(later_games);
            return Ok(if query.descending {
                games.rev().skip(page.start).take(page.len()).collect()
            } else {
                games.skip(page.start).take(page.len()).collect()
            });
        }
        GameColumn::Result => {
            let mut results = [0, 1, 2, 3];
            results.sort_unstable_by_key(|code| RESULTS[usize::from(*code)]);
            if query.descending {
                results.reverse();
            }
            let mut left = page;
            let mut numbers = Vec::with_capacity(left.len());
            for code in results {
                let mut with_result = Vec::with_capacity(pieces.len());
                for (piece, selection) in pieces {
                    with_result.push((*piece, piece.select_result(selection, code)?));
                }
                let later = later
                    .iter()
                    .filter(|row| row.result == RESULTS[usize::from(code)])
                    .map(|row| row.number - 1);
                let counts = with_result.iter().map(|(_, selection)| selection.count);
                let count = counts.sum::<usize>() + later.clone().count();
                let games = selected_games(&with_result).chain(later);
                numbers.extend(games.skip(left.start).take(left.len()));
                left = left.start.saturating_sub(count)..left.end.saturating_sub(count);
            }
            return Ok(numbers);
        }
        GameColumn::White => WHITE,
        GameColumn::Black => BLACK,
        GameColumn::Date => DATE,
        GameColumn::Event => EVENT,
    };
    let mut later = later
        .iter()
        .map(|row| {
            let texts = [&row.white, &row.black, &row.date, &row.event];
            (texts[column].as_bytes(), row.number - 1)
        })
        .collect::<Vec<_>>();
    later.sort_unstable();
    let search = PageSearch {
        column,
        descending: query.descending,
        page,
        total,
        pieces,
        later: &later,
    };
    search.games()
}

fn count_move<'a>(
    moves: &'a mut HashMap<Move, ComparisonMove>,
    played: Move,
    target: &Chess,
    result: Outcome,
) -> &'a str {
    let row = moves.entry(played).or_insert_with(|| ComparisonMove {
        played,
        san: notation(played, target),
        cells: vec![None],
    });
    row.count(0, result);
    row.san.as_str()
}

impl List {
    /// The next moves and their notation, or none where games end.
    pub(super) fn played(&self, target: &Chess) -> io::Result<Vec<Option<(Move, String)>>> {
        let played = |code: u16| {
            let played = codec::legal_move(code, target)?.map_or(Move::Null, Move::Legal);
            Ok((played, notation(played, target)))
        };
        self.moves
            .iter()
            .map(|code| code.map(played).transpose())
            .collect()
    }

    /// Which of the next moves are this one, if only one move counts.
    pub(super) fn selected(
        &self,
        target: &Chess,
        san: Option<&str>,
    ) -> io::Result<Option<Vec<bool>>> {
        let Some(san) = san else {
            return Ok(None);
        };
        let moves = self.played(target)?;
        let selects =
            |next: &Option<(Move, String)>| next.as_ref().is_some_and(|(_, name)| name == san);
        Ok(Some(moves.iter().map(selects).collect()))
    }
}

pub(super) fn notation(played: Move, target: &Chess) -> String {
    match played {
        Move::Legal(legal) => SanPlus::from_move(target.clone(), legal).to_string(),
        Move::Null => "--".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use std::num::{NonZeroU64, NonZeroUsize};
    use std::path::Path;
    use std::sync::Barrier;
    use std::sync::atomic::Ordering;
    use std::thread;

    use shakmaty::{Chess, Position};

    use super::{Database, HeaderRanges, PositionComparison, RatedPlayers, pgn_eco};

    #[test]
    fn a_code_is_read_without_its_variation() {
        let codes = ["A00", "e99", " B90/05 ", "F00", "B9", "", "B9é"];
        assert_eq!(
            codes.map(pgn_eco),
            [Some(0), Some(499), Some(190), None, None, None, None]
        );
    }

    #[test]
    fn a_missing_rating_lies_in_no_range() {
        let elos = [
            ("2600", "2700"),
            ("2590", "2610"),
            ("2590", "2700"),
            ("", "2600"),
            ("0", "x"),
        ];
        for (players, expected) in [
            (RatedPlayers::Both, [true, false, false, false, false]),
            (RatedPlayers::One, [true, true, true, true, false]),
            (RatedPlayers::Average, [true, true, true, false, false]),
        ] {
            let ranges = HeaderRanges {
                ratings: Some((players, 2600..=u16::MAX)),
                codes: None,
            };
            let admitted = elos.map(|(white, black)| ranges.admit(None, Some(white), Some(black)));
            assert_eq!(admitted, expected, "{players:?}");
            assert!(!ranges.admit(Some("A00"), None, None));
        }
    }

    fn fixture() -> Database {
        Database::open(Path::new("tests/fixtures/clean.zobrist")).unwrap()
    }

    fn first_page(database: &Database) -> PositionComparison {
        Database::compare_position(
            std::slice::from_ref(database),
            &Chess::default(),
            None,
            None,
            NonZeroUsize::MIN,
        )
        .unwrap()
    }

    #[test]
    fn concurrent_position_requests_read_at_most_one_page_search() {
        let control = fixture();
        let expected = first_page(&control);
        let budget = control.source.bytes_read.load(Ordering::Relaxed);
        assert!(budget > 0);
        let database = fixture();
        let start = Barrier::new(8);
        thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    let handle = database.clone();
                    start.wait();
                    let page = first_page(&handle);
                    assert_eq!(page.total, 2);
                    assert_eq!(page.moves, expected.moves);
                    assert_eq!(
                        page.rows
                            .iter()
                            .map(|game| (game.row.number, game.ply, game.san.as_deref()))
                            .collect::<Vec<_>>(),
                        [(1, 0, Some("e4")), (2, 0, Some("f3"))]
                    );
                });
            }
        });
        let bytes = database.source.bytes_read.load(Ordering::Relaxed);
        assert!(
            bytes <= budget,
            "read {bytes} bytes for a single-search budget of {budget}"
        );
        assert_eq!(first_page(&database).total, 2);
        assert_eq!(database.source.bytes_read.load(Ordering::Relaxed), bytes);
    }

    #[test]
    fn saved_pages_respect_the_position_page_filters_and_open_file() {
        let database = fixture();
        let sources = std::slice::from_ref(&database);
        let start = Chess::default();
        let first = NonZeroUsize::MIN;
        let mut answer = first_page(&database);
        answer.rows.clear();
        let after = start
            .clone()
            .play(
                "e2e4"
                    .parse::<shakmaty::uci::UciMove>()
                    .unwrap()
                    .to_move(&start)
                    .unwrap(),
            )
            .unwrap();
        let reply = Database::compare_position(sources, &after, None, None, first).unwrap();
        assert_eq!(reply.total, 1);
        assert_eq!(reply.rows[0].ply, 1);
        assert_eq!(reply.rows[0].san.as_deref(), Some("e5"));
        let second =
            Database::compare_position(sources, &start, None, None, NonZeroUsize::new(2).unwrap())
                .unwrap();
        assert_eq!(second.total, 2);
        assert!(second.rows.is_empty());
        let selected =
            Database::compare_position(sources, &start, None, Some("f3"), first).unwrap();
        assert_eq!(selected.total, 1);
        assert_eq!(selected.rows[0].row.number, 2);
        assert!(Database::compare_position(sources, &start, Some(1), None, first).is_err());
        let filtered = Database::compare_position_filtered(
            sources,
            &start,
            None,
            None,
            first,
            Some(&(2025..=2026)),
        )
        .unwrap();
        assert_eq!(filtered.total, 0);
        let grouped =
            Database::compare_position(&[database.clone(), fixture()], &start, None, None, first)
                .unwrap();
        assert_eq!(grouped.rows[0].origins, [(0, 1), (1, 1)]);
        assert_eq!(first_page(&database).rows.len(), 2);
        let reopened = fixture();
        let before = reopened.source.bytes_read.load(Ordering::Relaxed);
        assert_eq!(first_page(&reopened).rows.len(), 2);
        assert!(reopened.source.bytes_read.load(Ordering::Relaxed) > before);
    }

    #[test]
    fn failed_and_oversized_searches_do_not_supply_later_answers() {
        let pages = super::PositionPages::default();
        let target = Chess::default();
        let page = NonZeroUsize::MIN;
        let fail = || Err(super::OpenError::Read(std::io::Error::other("read failed")));
        assert!(pages.get_or_search(&target, page, fail).is_err());
        let mut large = first_page(&fixture());
        large.rows[0].row.black_elo = Some("1".repeat(64 * 1024));
        let result = pages.get_or_search(&target, page, || Ok(large)).unwrap();
        assert_eq!(result.total, 2);
        assert!(pages.get_or_search(&target, page, fail).is_err());
    }

    #[test]
    fn older_pages_can_be_read_again_after_eviction() {
        let database = fixture();
        assert_eq!(first_page(&database).total, 2);
        for page in 2..=33 {
            let result = Database::compare_position(
                std::slice::from_ref(&database),
                &Chess::default(),
                None,
                None,
                NonZeroUsize::new(page).unwrap(),
            )
            .unwrap();
            assert!(result.rows.is_empty());
        }
        let before = database.source.bytes_read.load(Ordering::Relaxed);
        assert_eq!(first_page(&database).total, 2);
        assert!(database.source.bytes_read.load(Ordering::Relaxed) > before);
    }

    #[test]
    fn a_number_after_the_last_game_is_answered_without_reading_the_others() {
        let mut database = fixture();
        let before = database.source.bytes_read.load(Ordering::Relaxed);
        for number in [3, u64::MAX] {
            let number = NonZeroU64::new(number).unwrap();
            assert!(database.game(number).unwrap().is_none());
        }
        assert_eq!(database.source.bytes_read.load(Ordering::Relaxed), before);
    }
}
