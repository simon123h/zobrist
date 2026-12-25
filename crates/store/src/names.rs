//! The players and tournaments of a collection, counted from the rows of its games.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::num::NonZeroUsize;

use crate::query::PAGE_SIZE;
use crate::{Database, OpenError, PgnGameRow, PlayerSearch, SearchText, pgn_rating, pgn_year};

/// Which names of the games a list holds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NameKind {
    /// Everyone who played White or Black.
    Player,
    /// The values of the `Event` tag.
    Event,
}

/// The column that orders a list of names.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NameColumn {
    /// The name itself.
    Name,
    /// The number of games.
    Games,
    /// The share of points in finished games.
    Score,
    /// The highest rating of a player or the average rating in an event.
    Elo,
    /// The last year, then the first one.
    Years,
}

/// The order and page of a list of names.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NameQuery {
    /// Which names to list.
    pub kind: NameKind,
    /// Finds players as a [`PlayerSearch`] and events as a [`SearchText`]. An empty text finds
    /// every name.
    pub find: String,
    /// The column to order names by. Equal names in this order follow the alphabet.
    pub sort: NameColumn,
    /// Put larger values first. Names without a value always come last.
    pub descending: bool,
}

/// One player or event and what its games add up to.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct NameRow {
    /// The name exactly as the games write it.
    pub name: String,
    /// All games, including unfinished ones.
    pub games: usize,
    /// Two for each win and one for each draw of the player. White's points in an event.
    pub half_points: usize,
    /// The finished games behind the points.
    pub finished: usize,
    /// The highest rating of a player or the average rating in an event.
    pub elo: Option<u16>,
    /// The first and last known year.
    pub years: Option<(u16, u16)>,
}

/// One page of names.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct NameList {
    /// Up to 100 names in the requested order.
    pub rows: Vec<NameRow>,
    /// The number of names across all pages.
    pub total: usize,
}

#[derive(Default)]
struct Tally {
    games: usize,
    half_points: usize,
    finished: usize,
    highest: Option<u16>,
    ratings: usize,
    rating_sum: usize,
    years: Option<(u16, u16)>,
}

impl Tally {
    fn add_rating(&mut self, rating: Option<u16>) {
        if let Some(rating) = rating {
            self.highest = self.highest.max(Some(rating));
            self.ratings += 1;
            self.rating_sum += usize::from(rating);
        }
    }

    fn add_years(&mut self, years: Option<(u16, u16)>) {
        self.years = match (self.years, years) {
            (Some((first, last)), Some((from, through))) => {
                Some((first.min(from), last.max(through)))
            }
            (known, other) => known.or(other),
        };
    }

    fn add_points(&mut self, half_points: Option<usize>) {
        if let Some(half_points) = half_points {
            self.half_points += half_points;
            self.finished += 1;
        }
    }

    fn include(&mut self, other: &Self) {
        self.games += other.games;
        self.half_points += other.half_points;
        self.finished += other.finished;
        self.highest = self.highest.max(other.highest);
        self.ratings += other.ratings;
        self.rating_sum += other.rating_sum;
        self.add_years(other.years);
    }

    fn row(self, name: String, kind: NameKind) -> NameRow {
        NameRow {
            name,
            games: self.games,
            half_points: self.half_points,
            finished: self.finished,
            elo: match kind {
                NameKind::Player => self.highest,
                NameKind::Event => (self.rating_sum + self.ratings / 2)
                    .checked_div(self.ratings)
                    .and_then(|average| u16::try_from(average).ok()),
            },
            years: self.years,
        }
    }
}

type Tallies = HashMap<String, Tally>;

/// The tally of a name, or none where the game does not know it.
fn tally<'a>(tallies: &'a mut Tallies, name: &str) -> Option<&'a mut Tally> {
    if matches!(name.trim(), "" | "?") {
        return None;
    }
    // Most games repeat a known name, which then needs no copy.
    if !tallies.contains_key(name) {
        tallies.insert(name.to_owned(), Tally::default());
    }
    tallies.get_mut(name)
}

fn count(tallies: &mut Tallies, row: &PgnGameRow, kind: NameKind) {
    let white_points = match row.result.as_str() {
        "1-0" => Some(2),
        "1/2-1/2" => Some(1),
        "0-1" => Some(0),
        _ => None,
    };
    let rating = |elo: &Option<String>| elo.as_deref().and_then(pgn_rating);
    let ratings = [rating(&row.white_elo), rating(&row.black_elo)];
    let year = pgn_year(&row.date).filter(|&year| year > 0);
    let years = year.map(|year| (year, year));
    match kind {
        NameKind::Player => {
            let points = [white_points, white_points.map(|points| 2 - points)];
            for (side, name) in [&row.white, &row.black].into_iter().enumerate() {
                let Some(tally) = tally(tallies, name) else {
                    continue;
                };
                // A name on both sides still has one game.
                tally.games += usize::from(side == 0 || row.white != row.black);
                tally.add_points(points[side]);
                tally.add_rating(ratings[side]);
                tally.add_years(years);
            }
        }
        NameKind::Event => {
            if let Some(tally) = tally(tallies, &row.event) {
                tally.games += 1;
                tally.add_points(white_points);
                for rating in ratings {
                    tally.add_rating(rating);
                }
                tally.add_years(years);
            }
        }
    }
}

impl NameQuery {
    fn compare(&self, left: &NameRow, right: &NameRow) -> Ordering {
        let directed = |order: Ordering| {
            if self.descending {
                order.reverse()
            } else {
                order
            }
        };
        let known = |left: bool, right: bool| right.cmp(&left);
        match self.sort {
            NameColumn::Name => directed(left.name.cmp(&right.name)),
            NameColumn::Games => directed(left.games.cmp(&right.games)),
            NameColumn::Score => known(left.finished > 0, right.finished > 0).then_with(|| {
                let left_share = left.half_points as u128 * right.finished as u128;
                directed(left_share.cmp(&(right.half_points as u128 * left.finished as u128)))
            }),
            NameColumn::Elo => known(left.elo.is_some(), right.elo.is_some())
                .then_with(|| directed(left.elo.cmp(&right.elo))),
            NameColumn::Years => {
                let latest = |row: &NameRow| row.years.map(|(first, last)| (last, first));
                known(left.years.is_some(), right.years.is_some())
                    .then_with(|| directed(latest(left).cmp(&latest(right))))
            }
        }
        .then_with(|| left.name.cmp(&right.name))
    }
}

impl Database {
    /// Lists the players or events of the games that match the predicate. Games that lack a
    /// name count for none. Pages contain up to 100 names and count from 1.
    pub fn names(
        &self,
        query: &NameQuery,
        page: NonZeroUsize,
        predicate: impl Fn(&PgnGameRow) -> bool + Sync,
    ) -> Result<NameList, OpenError> {
        let tallies = self.fold_rows(
            |tallies: &mut Tallies, row| {
                if predicate(row) {
                    count(tallies, row, query.kind);
                }
            },
            |all, part| {
                for (name, tally) in part {
                    all.entry(name).or_default().include(&tally);
                }
            },
        )?;
        let player = PlayerSearch::new(&query.find);
        let event = SearchText::new(&query.find);
        let mut rows: Vec<_> = tallies
            .into_iter()
            .filter(|(name, _)| match query.kind {
                NameKind::Player => player.finds(name),
                NameKind::Event => event.is_in(name),
            })
            .map(|(name, tally)| tally.row(name, query.kind))
            .collect();
        let total = rows.len();
        let start = (page.get() - 1).saturating_mul(PAGE_SIZE).min(total);
        let end = start.saturating_add(PAGE_SIZE).min(total);
        if end < total {
            rows.select_nth_unstable_by(end, |a, b| query.compare(a, b));
            rows.truncate(end);
        }
        rows.sort_unstable_by(|a, b| query.compare(a, b));
        rows.drain(..start);
        Ok(NameList { rows, total })
    }
}
