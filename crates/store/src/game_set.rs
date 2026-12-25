//! Which games of a collection match a question that only the games themselves answer.

use std::sync::{Arc, Mutex, PoisonError};

use crate::positions::GameReader;
use crate::{Database, OpenError, PgnGameRow};

/// Some games of a collection.
#[derive(Clone, Debug, Default)]
pub struct GameSet(Vec<u64>);

impl GameSet {
    /// Whether the game with this one-based number is one of them.
    #[must_use]
    pub fn contains(&self, number: u64) -> bool {
        let word = usize::try_from(number / 64)
            .ok()
            .and_then(|word| self.0.get(word));
        word.is_some_and(|word| word >> (number % 64) & 1 == 1)
    }

    fn for_games(count: u64) -> Result<Self, OpenError> {
        let words = usize::try_from(count / 64 + 1).map_err(|_| OpenError::Damaged)?;
        Ok(Self(vec![0; words]))
    }

    /// Adds games whose numbers are at most the count that the set was made for.
    fn add(&mut self, numbers: &[u64]) {
        for number in numbers {
            if let Ok(word) = usize::try_from(number / 64) {
                self.0[word] |= 1 << (number % 64);
            }
        }
    }

    fn count(&self) -> u64 {
        self.0.iter().map(|word| u64::from(word.count_ones())).sum()
    }
}

/// The latest question and what is known about the games so far.
#[derive(Debug)]
pub(super) struct Answer<Query> {
    query: Query,
    read: GameSet,
    found: Arc<GameSet>,
}

impl Database {
    /// Finds the matching games among those whose row passes the test. The answer says nothing
    /// about other games. It is kept, so that the same question again reads only games that no
    /// earlier test let pass.
    pub(super) fn matching_games<Query: Clone + PartialEq>(
        &self,
        kept: &Mutex<Option<Answer<Query>>>,
        query: &Query,
        among: impl Fn(&PgnGameRow) -> bool + Sync,
        matches: impl Fn(&mut GameReader<'_>, u64) -> Result<bool, OpenError> + Sync,
    ) -> Result<Arc<GameSet>, OpenError> {
        let mut kept = kept.lock().unwrap_or_else(PoisonError::into_inner);
        let (mut read, mut found) = match &*kept {
            Some(answer) if answer.query == *query => {
                if answer.read.count() == self.game_count() {
                    return Ok(Arc::clone(&answer.found));
                }
                (answer.read.clone(), GameSet::clone(&answer.found))
            }
            _ => {
                let none = GameSet::for_games(self.game_count())?;
                (none.clone(), none)
            }
        };
        let numbers = self.fold_rows(
            |numbers: &mut Vec<_>, row| {
                if !read.contains(row.number) && among(row) {
                    numbers.push(row.number);
                }
            },
            |numbers, mut later| numbers.append(&mut later),
        )?;
        let matching = self.read_shares(&numbers, |games, number| {
            Ok(matches(games, number)?.then_some(number))
        })?;
        read.add(&numbers);
        found.add(&matching);
        let found = Arc::new(found);
        *kept = Some(Answer {
            query: query.clone(),
            read,
            found: Arc::clone(&found),
        });
        drop(kept);
        Ok(found)
    }
}
