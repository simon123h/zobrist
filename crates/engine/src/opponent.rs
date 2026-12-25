//! A program as the opponent in a game, at its full strength or below it.

use std::collections::BTreeMap;
use std::io;
use std::path::Path;

use super::{Options, handshake};

const LIMIT: &str = "UCI_LimitStrength";
const RATING: &str = "UCI_Elo";

/// What a program says about itself before a game.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    /// The program name and version, when reported.
    pub name: Option<String>,
    /// The ratings to choose from, weakest first. Empty if the program only plays at its full
    /// strength.
    pub ratings: Vec<i32>,
}

impl Candidate {
    /// Asks a local program and lets it exit without a search.
    pub fn ask(path: &Path) -> io::Result<Self> {
        let mut options = Options::default();
        let (_, identity) = handshake(path, |line| options.observe(line))?;
        Ok(Self {
            name: identity.name,
            ratings: options.ratings(),
        })
    }
}

/// Sets the strength among the overrides of a program. Without a rating it plays as well as it
/// can, whatever the overrides said before.
pub fn set_rating(values: &mut BTreeMap<String, String>, rating: Option<i32>) {
    values
        .retain(|name, _| !name.eq_ignore_ascii_case(LIMIT) && !name.eq_ignore_ascii_case(RATING));
    values.insert(LIMIT.to_owned(), rating.is_some().to_string());
    if let Some(rating) = rating {
        values.insert(RATING.to_owned(), rating.to_string());
    }
}

impl Options {
    /// The lowest rating and the round ones above it.
    fn ratings(&self) -> Vec<i32> {
        const STEP: i32 = 200;
        let find = |name: &str| self.0.get(&name.to_ascii_lowercase());
        let limited = find(LIMIT).is_some_and(|option| option.accepts("true"));
        let Some((weakest, strongest)) = find(RATING)
            .filter(|_| limited)
            .and_then(|option| Some((option.min?, option.max?)))
        else {
            return Vec::new();
        };
        let round = (1..)
            .map(|step| step * STEP)
            .skip_while(|rating| *rating <= weakest)
            .take_while(|rating| *rating <= strongest);
        std::iter::once(weakest).chain(round).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ratings(lines: &[&str]) -> Vec<i32> {
        let mut options = Options::default();
        for line in lines {
            options.observe(line);
        }
        options.ratings()
    }

    #[test]
    fn offers_the_lowest_rating_and_the_round_ones_above_it() {
        let limit = "option name UCI_LimitStrength type check default false";
        let rating = "option name UCI_Elo type spin default 1320 min 1320 max 2100";
        assert_eq!(ratings(&[limit, rating]), [1320, 1400, 1600, 1800, 2000]);
        assert_eq!(ratings(&[limit]), [] as [i32; 0]);
        assert_eq!(ratings(&[rating]), [] as [i32; 0]);
        assert_eq!(ratings(&[]), [] as [i32; 0]);
    }

    #[test]
    fn a_new_strength_replaces_the_one_of_the_player_settings() {
        let mut values = BTreeMap::from([
            ("Hash".to_owned(), "64".to_owned()),
            ("uci_elo".to_owned(), "2000".to_owned()),
            ("UCI_LimitStrength".to_owned(), "true".to_owned()),
        ]);
        let listed = |values: &BTreeMap<String, String>| {
            let list: Vec<_> = values
                .iter()
                .map(|(name, value)| format!("{name}={value}"))
                .collect();
            list.join(" ")
        };
        set_rating(&mut values, Some(1400));
        assert_eq!(
            listed(&values),
            "Hash=64 UCI_Elo=1400 UCI_LimitStrength=true"
        );
        set_rating(&mut values, None);
        assert_eq!(listed(&values), "Hash=64 UCI_LimitStrength=false");
    }
}
