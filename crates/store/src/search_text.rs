//! Finding names by the plain letters that players type.
//!
//! The view filters lists that it already holds by the same rule in `src/controls/searchText.ts`.

use std::cmp::Reverse;
use std::slice;

use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

/// Part of a name to search for, without regard to case, accents and special letters.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SearchText(String);

impl SearchText {
    /// Prepares the text that a player typed. An empty one is part of every name.
    #[must_use]
    pub fn new(text: &str) -> Self {
        Self(plain(text))
    }

    /// Whether this one name can hold the text. It saves most names the work of [`Self::is_in`].
    pub(super) fn may_be_in_name(&self, name: &[u8]) -> bool {
        let part = self.0.as_bytes();
        let mut places = name.windows(part.len().max(1));
        part.is_empty() || places.any(|place| place.eq_ignore_ascii_case(part)) || !name.is_ascii()
    }

    /// Whether the name holds the text, in either spelling.
    #[must_use]
    pub fn is_in(&self, name: &str) -> bool {
        self.0.is_empty() || plain(name).contains(&self.0)
    }
}

/// A player to search for. Beside the names that hold the typed text, it finds those in which each
/// typed word begins a word of its own, whatever their order and the commas between them.
#[derive(Clone, Debug)]
pub struct PlayerSearch {
    text: SearchText,
    /// Longest first. Empty if they find no more than the text does.
    words: Vec<SearchText>,
}

impl PlayerSearch {
    /// Prepares the text that a player typed. An empty one finds everyone.
    #[must_use]
    pub fn new(text: &str) -> Self {
        let text = SearchText::new(text);
        let words = words(&text.0).map(|word| SearchText(word.to_owned()));
        let mut words: Vec<_> = words.collect();
        if words.first() == Some(&text) {
            words.clear();
        }
        words.sort_by_key(|word| Reverse(word.0.len()));
        Self { text, words }
    }

    /// The parts that every name found holds.
    fn parts(&self) -> &[SearchText] {
        if self.words.is_empty() {
            slice::from_ref(&self.text)
        } else {
            &self.words
        }
    }

    /// Like [`SearchText::may_be_in_name`].
    pub(super) fn may_be_in_name(&self, name: &[u8]) -> bool {
        self.parts().iter().all(|part| part.may_be_in_name(name))
    }

    /// Whether this is the name of the player.
    #[must_use]
    pub fn finds(&self, name: &str) -> bool {
        let name = plain(name);
        let as_typed = name.contains(&self.text.0);
        if as_typed || self.words.is_empty() {
            return as_typed;
        }
        let mut free: Vec<_> = words(&name).collect();
        // A long word fits no more names than its beginning does, so it chooses first.
        self.words.iter().all(|word| {
            let place = free.iter().position(|name| name.starts_with(&word.0));
            place.map(|place| free.swap_remove(place)).is_some()
        })
    }
}

/// The words between spaces, commas and other punctuation.
fn words(plain: &str) -> impl Iterator<Item = &str> {
    let words = plain.split(|letter: char| !letter.is_alphanumeric());
    words.filter(|word| !word.is_empty())
}

/// Lowercase letters without accents.
fn plain(text: &str) -> String {
    // Most names of a large collection need nothing else.
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    let mut plain = String::with_capacity(text.len());
    for letter in text.chars().flat_map(char::to_lowercase).nfd() {
        // Unicode does not take these letters apart.
        plain.push_str(match letter {
            mark if is_combining_mark(mark) => "",
            'ß' => "ss",
            'æ' => "ae",
            'œ' => "oe",
            'þ' => "th",
            'ø' | 'ɔ' => "o",
            'ł' => "l",
            'đ' | 'ð' | 'ɖ' | 'ɗ' => "d",
            'ħ' => "h",
            'ŧ' => "t",
            'ı' => "i",
            'ŋ' => "n",
            'ə' | 'ɛ' => "e",
            'ɓ' => "b",
            'ǥ' | 'ɣ' => "g",
            'ƙ' => "k",
            'ƴ' => "y",
            // Greek writes this letter differently at the end of a word.
            'ς' => "σ",
            _ => {
                plain.push(letter);
                continue;
            }
        });
    }
    plain
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_that_holds_the_text_is_never_ruled_out() {
        for (text, name) in [
            ("karpov", "Karpov"),
            ("karpov", "\u{212a}arpov"),
            ("ivar", "\u{130}var"),
            ("odegard", "Ødegård"),
            ("Müller", "MULLER"),
            ("Карпов", "КАРПОВ"),
            ("", "Karpov"),
        ] {
            let text = SearchText::new(text);
            assert!(text.is_in(name), "{text:?} {name}");
            assert!(text.may_be_in_name(name.as_bytes()), "{text:?} {name}");
        }
        for (text, name) in [
            ("isil, yilmaz", "Yılmaz, Işıl"),
            ("m. carlsen", "Carlsen, Magnus"),
            ("arlsen, m", "Carlsen, Magnus"),
            ("-", "Vachier-Lagrave"),
            ("", "Karpov"),
        ] {
            let player = PlayerSearch::new(text);
            assert!(player.finds(name), "{text:?} {name}");
            assert!(player.may_be_in_name(name.as_bytes()), "{text:?} {name}");
        }
        assert!(!PlayerSearch::new("magnus carlsen").may_be_in_name(b"Carlsen, Tom"));
        assert!(!SearchText::new("karpov").may_be_in_name(b"Carlsen, M"));
        assert!(!SearchText::new("karpov").may_be_in_name(b"Karp"));
        assert!(!SearchText::new("Карпов").may_be_in_name(b"Karpov"));
    }
}
