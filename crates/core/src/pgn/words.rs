//! Finds the words of the move text that pgn-reader would skip without telling its caller.

use shakmaty::Square;
use shakmaty::san::{San, SanPlus};

use super::{MARKED_TAG_LINE, decode_utf8_or_latin1};

/// Stands in the text for pgn-reader in place of a word that nobody can read. No game holds such
/// a move, because a pawn cannot be dropped on the first rank in any variant.
pub(super) const UNREAD: &str = "@a1";
pub(super) const UNREAD_MOVE: San = San::Put {
    role: shakmaty::Role::Pawn,
    to: Square::A1,
};

/// No move is longer. A longer word is left to pgn-reader, which skips it.
const MAX_WORD_LENGTH: usize = 32;

/// How many bytes [`Scanner::step`] must see at once, unless the text ends before.
pub(super) const LOOKAHEAD: usize = 64;

const DASHES: [&[u8]; 3] = [b"-", "–".as_bytes(), "—".as_bytes()];

/// What to do with the next bytes of the text.
pub(super) enum Step {
    Keep(usize),
    /// Keeps the bytes, but pgn-reader skips them, or the text that starts with them, without
    /// telling its caller.
    KeepSkipped(usize),
    Replace(Replacement),
}

pub(super) struct Replacement {
    pub(super) length: usize,
    pub(super) by: Vec<u8>,
    /// The word, if [`UNREAD`] stands for it.
    pub(super) unread_word: Option<String>,
}

/// The place in the text. It follows pgn-reader, so that no comment and no tag is taken for
/// moves.
#[derive(Clone, Copy)]
enum Place {
    /// Before a game or between its tags.
    OutsideMoves {
        at_line_start: bool,
        behind_tag: bool,
    },
    TagName,
    TagValue,
    /// Behind a backslash in a tag value.
    EscapedByte,
    BehindTag,
    Moves,
    Comment,
    /// A line between tags or games that starts with `%`.
    IgnoredLine {
        behind_tag: bool,
    },
    /// A comment behind `;`, or a line in the moves that starts with `%`.
    LineComment,
    RestOfWord,
}

const BEFORE_GAME: Place = Place::OutsideMoves {
    at_line_start: true,
    behind_tag: false,
};

pub(super) struct Scanner {
    place: Place,
}

impl Scanner {
    pub(super) fn new() -> Scanner {
        Scanner { place: BEFORE_GAME }
    }

    /// A byte order mark in front of `[` leaves the text, or becomes a line break. A tag line
    /// follows, unless a comment or a tag value reaches past the mark.
    pub(super) fn pass_mark(&mut self, becomes_line_break: bool) {
        if matches!(self.place, Place::EscapedByte) {
            self.place = Place::TagValue;
        } else if becomes_line_break && matches!(self.place, Place::TagValue)
            || !matches!(self.place, Place::Comment | Place::TagValue)
        {
            self.place = BEFORE_GAME;
        }
    }

    /// Takes the next bytes of `text`, which is not empty.
    pub(super) fn step(&mut self, text: &[u8]) -> Step {
        let through = |found: Option<usize>| found.map_or(text.len(), |index| index + 1);
        let first = text[0];
        let (length, next) = match self.place {
            Place::OutsideMoves {
                at_line_start,
                behind_tag,
            } => match first {
                b' ' | b'\t' | b'\r' => (1, self.place),
                b'\n' => (
                    1,
                    Place::OutsideMoves {
                        behind_tag,
                        at_line_start: true,
                    },
                ),
                b'%' if at_line_start => {
                    self.place = Place::IgnoredLine { behind_tag };
                    return Step::KeepSkipped(1);
                }
                b'[' => (1, Place::TagName),
                _ if !behind_tag && text.starts_with(&MARKED_TAG_LINE.as_bytes()[..3]) => {
                    (3, self.place)
                }
                _ => (0, Place::Moves),
            },
            Place::TagName => {
                let end = text
                    .iter()
                    .position(|byte| matches!(byte, b'"' | b'\n' | b']'));
                let next = match end.map(|index| text[index]) {
                    Some(b'"') => Place::TagValue,
                    Some(_) => {
                        self.place = Place::BehindTag;
                        return Step::KeepSkipped(through(end));
                    }
                    None => Place::TagName,
                };
                (through(end), next)
            }
            Place::TagValue => {
                let end = text
                    .iter()
                    .position(|byte| matches!(byte, b'"' | b'\n' | b'\\'));
                match end.map(|index| (index, text[index])) {
                    Some((index, b'\\')) => (index + 1, Place::EscapedByte),
                    Some((index, b'"')) => (index + 1, Place::BehindTag),
                    Some((index, _)) => (index, Place::BehindTag),
                    None => (text.len(), Place::TagValue),
                }
            }
            Place::EscapedByte => (1, Place::TagValue),
            Place::BehindTag => match first {
                b' ' | b'\t' | b'\r' => (1, Place::BehindTag),
                b']' | b'\n' => (
                    1,
                    Place::OutsideMoves {
                        behind_tag: true,
                        at_line_start: first == b'\n',
                    },
                ),
                b'[' => (1, Place::TagName),
                _ => (0, Place::Moves),
            },
            Place::Moves => return self.step_in_moves(text),
            Place::Comment => {
                let end = text.iter().position(|byte| *byte == b'}');
                let next = end.map_or(Place::Comment, |_| Place::Moves);
                (through(end), next)
            }
            Place::IgnoredLine { behind_tag } => {
                let end = text.iter().position(|byte| *byte == b'\n');
                let next = end.map_or(self.place, |_| Place::OutsideMoves {
                    at_line_start: true,
                    behind_tag,
                });
                (through(end), next)
            }
            Place::LineComment => {
                let end = text.iter().position(|byte| *byte == b'\n');
                let next = end.map_or(Place::LineComment, |_| Place::Moves);
                (end.unwrap_or(text.len()), next)
            }
            Place::RestOfWord => {
                let end = text.iter().position(|byte| ends_word(*byte));
                let next = end.map_or(Place::RestOfWord, |_| Place::Moves);
                (end.unwrap_or(text.len()), next)
            }
        };
        self.place = next;
        Step::Keep(length)
    }

    fn step_in_moves(&mut self, text: &[u8]) -> Step {
        let length = match text[0] {
            b'{' => {
                self.place = Place::Comment;
                1
            }
            b';' => {
                self.place = Place::LineComment;
                return Step::KeepSkipped(1);
            }
            b'$' => {
                self.place = Place::RestOfWord;
                if !starts_with_symbol_number(&text[1..]) {
                    return Step::KeepSkipped(1);
                }
                1
            }
            b'\n' => match text[1..] {
                [b'%', ..] => {
                    self.place = Place::LineComment;
                    return Step::KeepSkipped(2);
                }
                [b'[' | b'\n', ..] | [b'\r', b'\n', ..] => {
                    self.place = BEFORE_GAME;
                    1
                }
                _ => 1,
            },
            // A move can stand right behind a result or a move number.
            b'1' if text.starts_with(b"1/2") => draw_length(text, b"1/2"),
            b'0' | b'1' => 1 + dash_length(&text[1..]),
            b'\xc2' if text.starts_with("½".as_bytes()) => draw_length(text, "½".as_bytes()),
            b'2'..=b'9' | b'\xc2' => 1,
            byte if ends_word(byte) && byte != b'}' => 1,
            _ => return self.read_word(text),
        };
        Step::Keep(length)
    }

    fn read_word(&mut self, text: &[u8]) -> Step {
        let end = text[1..].iter().position(|byte| ends_word(*byte));
        let whole = end.map_or(text.len(), |index| index + 1);
        if whole > MAX_WORD_LENGTH {
            self.place = Place::RestOfWord;
            return Step::KeepSkipped(whole);
        }
        let mut length = result_start(&text[..whole]).unwrap_or(whole);
        let is_glued = length < whole;
        if let [b'(', _, b')', ..] = text[length..]
            && in_standard_notation(&text[..length + 3]).is_some()
        {
            length += 3;
        }
        let word = &text[..length];
        let san = read_san(word);
        if !looks_like_a_move(word) && san != Some(UNREAD_MOVE) {
            // `e.p.` behind a capture says nothing that the move does not say.
            return if san.is_some() || matches!(word, b"e" | b"p" | b"ep") {
                Step::Keep(length)
            } else {
                Step::KeepSkipped(length)
            };
        }
        let (mut by, unread_word) = match san {
            Some(san) if san != UNREAD_MOVE => {
                if !is_glued {
                    return Step::Keep(length);
                }
                (word.to_vec(), None)
            }
            _ => match in_standard_notation(word) {
                Some(by) => (by, None),
                None => (UNREAD.into(), Some(decode_utf8_or_latin1(word))),
            },
        };
        if is_glued {
            by.push(b' ');
        }
        Step::Replace(Replacement {
            length,
            by,
            unread_word,
        })
    }
}

/// Where a result starts that stands right behind a move, as in `Qh4#0-1`. pgn-reader would
/// read the result and skip the move.
fn result_start(word: &[u8]) -> Option<usize> {
    let results = [("1", "0"), ("0", "1"), ("1/2", "1/2"), ("½", "½")];
    (1..word.len()).find(|start| {
        results.iter().any(|(white, black)| {
            word[*start..]
                .strip_prefix(white.as_bytes())
                .is_some_and(|rest| {
                    let dash = dash_length(rest);
                    dash > 0 && rest[dash..].starts_with(black.as_bytes())
                })
        })
    })
}

/// The bytes behind which pgn-reader ends a word.
fn ends_word(byte: u8) -> bool {
    matches!(
        byte,
        b' ' | b'\t'
            | b'\n'
            | b'\r'
            | b'{'
            | b'}'
            | b'('
            | b')'
            | b'!'
            | b'?'
            | b'$'
            | b';'
            | b'.'
            | b'*'
    )
}

/// Whether the word behind a `$` is the number of an annotation symbol.
fn starts_with_symbol_number(text: &[u8]) -> bool {
    let end = text.iter().position(|byte| ends_word(*byte));
    let word = &text[..end.unwrap_or(text.len())];
    word.iter().all(u8::is_ascii_digit)
        && std::str::from_utf8(word).is_ok_and(|number| number.parse::<u8>().is_ok())
}

fn dash_length(text: &[u8]) -> usize {
    DASHES
        .iter()
        .find(|dash| text.starts_with(dash))
        .map_or(0, |dash| dash.len())
}

/// The length of a draw like `1/2-1/2`, or of the part of it that is there.
fn draw_length(text: &[u8], half: &[u8]) -> usize {
    let dash = dash_length(&text[half.len()..]);
    let first = half.len() + dash;
    if dash > 0 && text[first..].starts_with(half) {
        first + half.len()
    } else {
        first
    }
}

fn read_san(word: &[u8]) -> Option<San> {
    match SanPlus::from_ascii_prefix(word) {
        Ok((san_plus, length)) if length == word.len() => Some(san_plus.san),
        Ok(_) | Err(_) => None,
    }
}

/// Whether a word names a square or looks like castling. Other words, such as `=` or `N` behind
/// a move, comment on the game, and the moves behind them can still be read.
fn looks_like_a_move(word: &[u8]) -> bool {
    let names_a_square = word
        .windows(2)
        .any(|pair| matches!(pair, [b'a'..=b'h', b'1'..=b'8']));
    let castles = matches!(word, [b'O' | b'o', b'-', b'O' | b'o' | b'0', ..]);
    names_a_square || castles
}

/// Rewrites long notation, figurines, German piece letters, a promotion without `=`, `ep` behind
/// a capture and a doubled check sign as the notation that pgn-reader knows.
fn in_standard_notation(word: &[u8]) -> Option<Vec<u8>> {
    let mut san = Vec::with_capacity(word.len() + 1);
    // `e.p.` ends the word at its first dot.
    let mut rest = match word {
        [capture @ .., b'e', b'p'] | [capture @ .., b'e'] if capture.contains(&b'x') => capture,
        _ => word,
    };
    let mut is_pawn = true;
    if let Some((piece, behind)) = piece(rest) {
        is_pawn = piece == b'P';
        if !is_pawn {
            san.push(piece);
        }
        rest = behind;
    }
    while let [byte, behind @ ..] = rest {
        let dash = dash_length(rest);
        if matches!(byte, b'a'..=b'h' | b'1'..=b'8' | b'x') {
            san.push(*byte);
            rest = behind;
        } else if dash > 0
            && matches!(san.last(), Some(b'1'..=b'8'))
            && matches!(rest.get(dash), Some(b'a'..=b'h'))
        {
            rest = &rest[dash..];
        } else {
            break;
        }
    }
    if is_pawn && matches!(san.last(), Some(b'1' | b'8')) {
        let (promotion, behind) = match rest {
            [b'(', promotion, b')', behind @ ..] => (std::slice::from_ref(promotion), behind),
            [b'=', promotion @ ..] | promotion => (promotion, &[][..]),
        };
        let promoted = match promotion {
            [letter @ (b'q' | b'r' | b'b' | b'n'), after @ ..] => {
                Some((letter.to_ascii_uppercase(), after))
            }
            _ => piece(promotion),
        };
        if let Some((piece, after)) = promoted {
            san.extend([b'=', piece]);
            rest = if after.is_empty() { behind } else { after };
        }
    }
    if !rest.is_empty() {
        san.push(rest[0]);
        if !matches!(rest, b"+" | b"#" | b"++") {
            return None;
        }
    }
    read_san(&san).map(|_| san)
}

/// The English letter of the piece that starts the text, and the text behind it.
fn piece(text: &[u8]) -> Option<(u8, &[u8])> {
    match text {
        [
            letter @ (b'K' | b'Q' | b'R' | b'B' | b'N' | b'P'),
            behind @ ..,
        ] => Some((*letter, behind)),
        [b'D', behind @ ..] => Some((b'Q', behind)),
        [b'T', behind @ ..] => Some((b'R', behind)),
        [b'L', behind @ ..] => Some((b'B', behind)),
        [b'S', behind @ ..] => Some((b'N', behind)),
        // The figurines from `♔` to `♟`, six white ones and six black ones.
        [0xe2, 0x99, figurine @ 0x94..=0x9f, behind @ ..] => {
            let letter = b"KQRBNP"[usize::from(figurine - 0x94) % 6];
            Some((letter, behind))
        }
        _ => None,
    }
}
