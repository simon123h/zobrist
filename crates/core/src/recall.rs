//! When a question comes back to a player who learns by repetition.

const MISSED_AGAIN: u64 = 10 * 60;
const DAY: u64 = 24 * 60 * 60;
/// The days until a question comes back, by its right answers in a row.
const DAYS: [u64; 6] = [1, 3, 7, 14, 30, 90];
/// Someone who trains a little earlier than the day before still gets the questions of the day.
const EARLIER: u64 = 4 * 60 * 60;

/// How well the player knows the answer to one question.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Recall {
    /// Right answers in a row. After a miss there are none.
    pub streak: u32,
    /// When the question comes back, in seconds since 1970.
    pub due: u64,
}

impl Recall {
    /// What an answer at this time makes of the right answers in a row before it.
    #[must_use]
    pub fn after(streak: u32, right: bool, now: u64) -> Self {
        if !right {
            return Self {
                streak: 0,
                due: now.saturating_add(MISSED_AGAIN),
            };
        }
        let longest = DAYS[DAYS.len() - 1];
        let days = usize::try_from(streak)
            .ok()
            .and_then(|streak| DAYS.get(streak))
            .unwrap_or(&longest);
        Self {
            streak: streak.saturating_add(1),
            due: now.saturating_add(days * DAY - EARLIER),
        }
    }
}

/// One try at a puzzle. It is never changed, so the tries of several devices can be put together.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Try<'a> {
    /// Chosen at random.
    pub id: &'a str,
    /// In seconds since 1970.
    pub at: u64,
    /// Whether the player solved it without a wrong move and without a look at the solution.
    pub solved: bool,
}

/// What all tries at one puzzle came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Standing {
    /// Whether the last try solved it.
    pub solved: bool,
    /// When the puzzle comes back, in seconds since 1970. Nothing after a miss, because a missed
    /// puzzle is left at once.
    pub known_until: Option<u64>,
}

impl Standing {
    /// Puts the tries of all devices in the order of their times. Solving a puzzle again before it
    /// comes back changes nothing.
    #[must_use]
    pub fn after<'a>(tries: impl IntoIterator<Item = Try<'a>>) -> Option<Self> {
        let mut tries: Vec<_> = tries.into_iter().collect();
        tries.sort_unstable_by_key(|one| (one.at, one.id));
        let solved = tries.last()?.solved;
        let mut recall = Recall { streak: 0, due: 0 };
        for Try { at, solved, .. } in tries {
            if !(solved && recall.streak > 0 && at < recall.due) {
                recall = Recall::after(recall.streak, solved, at);
            }
        }
        Some(Self {
            solved,
            known_until: (recall.streak > 0).then_some(recall.due),
        })
    }
}
