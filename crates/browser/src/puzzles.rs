//! The packages of ready-made puzzles. The page downloads and keeps them, and this reads them and
//! judges the moves.
//!
//! A package is PGN in Zstandard frames. Each frame can be read alone. The puzzles are in the order
//! of their ratings, and the opponent plays the first move of each.

use std::collections::BTreeMap;
use std::ops::Range;

use ruzstd::decoding::{BlockDecodingStrategy, FrameDecoder};
use serde::Serialize;
use wasm_bindgen::prelude::wasm_bindgen;
use zobrist_board::{
    LichessPuzzle, PackagePuzzle, PackageQuestion, PuzzleAnswer, PuzzleResult, PuzzleStart,
    PuzzleTry, TrainingEntry,
};
use zobrist_core::game::Game;
use zobrist_core::pgn;
use zobrist_core::puzzle::{FirstMove, Puzzle};
use zobrist_core::recall::{Standing, Try};

const DAMAGED: &str = "This package of puzzles is damaged.";
/// Every puzzle begins with this line.
const FIRST_LINE: &str = "[Event \"";
const RATING_LINE: &str = "[PuzzleRating \"";
/// The name of a puzzle stands behind this address.
const ADDRESS: &str = "https://lichess.org/training/";
/// The player can start at each multiple of this rating.
const RATING_STEP: u16 = 50;
/// One answer ends after this many puzzles.
const PUZZLES: usize = 50;

/// One downloaded package.
#[wasm_bindgen]
pub struct BrowserPuzzles {
    bytes: Vec<u8>,
    frames: Vec<Frame>,
    starts: Vec<PuzzleStart>,
    opened: Option<Opened>,
}

struct Frame {
    /// Where it begins in the package.
    offset: usize,
    /// The number of its first puzzle, from 1.
    first: u32,
    puzzles: u32,
}

/// The frame that was read last.
struct Opened {
    frame: usize,
    text: String,
    puzzles: Vec<Range<usize>>,
}

/// The tries of the player at all puzzles, from this browser.
#[wasm_bindgen]
#[derive(Default)]
pub struct BrowserResults {
    by_position: BTreeMap<String, Vec<(String, PuzzleTry)>>,
}

/// The fields of `Response::ListPackagePuzzles`.
#[derive(Serialize)]
struct Listed {
    puzzles: Vec<PackagePuzzle>,
    known: u32,
    due: Option<u64>,
    next: Option<u32>,
}

/// The answer to a move, and the entry for the account if it decided the first try.
#[wasm_bindgen(getter_with_clone)]
pub struct Judged {
    /// The JSON of `PuzzleAnswer`.
    pub answer: String,
    /// The JSON of the result.
    pub entry: Option<String>,
}

#[wasm_bindgen]
impl BrowserResults {
    /// No tries yet.
    #[must_use]
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds an entry of the account. One that this version does not know is passed over.
    pub fn add(&mut self, id: String, body: &str) {
        if let Ok(TrainingEntry::Puzzle(one)) = serde_json::from_str(body) {
            let tries = self.by_position.entry(one.position.clone()).or_default();
            tries.push((id, one));
        }
    }

    fn standing(&self, position: &str, lichess: &str) -> Option<Standing> {
        let tries = self.by_position.get(position)?.iter();
        Standing::after(
            tries
                .filter(|(_, one)| one.counts_for(position, lichess))
                .map(|(id, one)| Try {
                    id,
                    at: one.at,
                    solved: one.solved,
                }),
        )
    }
}

#[wasm_bindgen]
impl BrowserPuzzles {
    /// Reads a package once to its end. The page has compared its SHA-256 before.
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>) -> Result<Self, String> {
        let mut frames = Vec::new();
        let mut starts: Vec<PuzzleStart> = Vec::new();
        let mut offset = 0;
        let mut first = 1;
        while offset < bytes.len() {
            let (text, length) = read_frame(&bytes[offset..])?;
            let mut puzzles = 0;
            for line in text.lines() {
                if line.starts_with(FIRST_LINE) {
                    puzzles += 1;
                } else if let Some(rating) = line.strip_prefix(RATING_LINE) {
                    let rating = rating.trim_end_matches("\"]");
                    let rating = rating.parse().map_err(|_| DAMAGED)?;
                    mark_starts(&mut starts, rating, first + puzzles - 1);
                }
            }
            frames.push(Frame {
                offset,
                first,
                puzzles,
            });
            first += puzzles;
            offset += length;
        }
        if starts.is_empty() {
            return Err(DAMAGED.to_owned());
        }
        Ok(Self {
            bytes,
            frames,
            starts,
            opened: None,
        })
    }

    /// Where the player can start, as the JSON of a list of `PuzzleStart`.
    pub fn starts(&self) -> Result<String, String> {
        json(&self.starts)
    }

    /// The next puzzles from this number on, as the JSON of `ListPackagePuzzles` without its type.
    /// `now` is in seconds since 1970.
    pub fn list(
        &mut self,
        results: &BrowserResults,
        from: u32,
        all: bool,
        now: u32,
    ) -> Result<String, String> {
        let mut listed = Listed {
            puzzles: Vec::new(),
            known: 0,
            due: None,
            next: None,
        };
        let Some(frame) = self.frame_with(from) else {
            // The page asks behind the last puzzle whether there are more by now.
            return json(&listed);
        };
        let end = frame.first + frame.puzzles;
        let last = self.frames.last().is_some_and(|last| last.first < end);
        let mut number = from;
        while number < end && listed.puzzles.len() < PUZZLES {
            let game = self.game(number)?;
            let puzzle = Puzzle::of(&game, FirstMove::Opponent).ok_or(DAMAGED)?;
            let lichess = lichess(&game)?;
            let standing = results.standing(&puzzle.key(), &lichess.id);
            let back = standing
                .and_then(|standing| standing.known_until)
                .filter(|back| !all && *back > u64::from(now));
            if let Some(back) = back {
                listed.known += 1;
                listed.due = Some(listed.due.map_or(back, |due| due.min(back)));
            } else {
                listed.puzzles.push(PackagePuzzle {
                    number,
                    rating: lichess.rating,
                    position: puzzle.position().into(),
                    last: standing.map(|standing| PuzzleResult::of(standing.solved)),
                });
            }
            number += 1;
        }
        listed.next = (number < end || !last).then_some(number);
        json(&listed)
    }

    /// Judges the move in the JSON of a `PackageQuestion`. `now` is in seconds since 1970.
    pub fn answer(&mut self, question: &str, now: u32) -> Result<Judged, String> {
        let question: PackageQuestion =
            serde_json::from_str(question).map_err(|error| error.to_string())?;
        let game = self.game(question.number)?;
        let puzzle = Puzzle::of(&game, FirstMove::Opponent).ok_or(DAMAGED)?;
        let found: Vec<_> = question.found.into_iter().map(Into::into).collect();
        let played = question.played.map(Into::into);
        let judgement = puzzle.judge(&found, played.as_ref());
        let answer = PuzzleAnswer::from(judgement.ok_or("This move does not fit the puzzle.")?);
        let entry = match answer.result(played.is_none()) {
            Some(solved) if !question.missed => {
                let lichess = Some(lichess(&game)?);
                let one = PuzzleTry::new(puzzle.key(), now.into(), solved, lichess);
                Some(json(&TrainingEntry::Puzzle(one))?)
            }
            _ => None,
        };
        Ok(Judged {
            answer: json(&answer)?,
            entry,
        })
    }

    /// The PGN of a puzzle.
    pub fn pgn(&mut self, number: u32) -> Result<String, String> {
        Ok(self.text(number)?.to_owned())
    }
}

impl BrowserPuzzles {
    fn frame_with(&self, number: u32) -> Option<&Frame> {
        self.frames
            .iter()
            .find(|frame| (frame.first..frame.first + frame.puzzles).contains(&number))
    }

    fn game(&mut self, number: u32) -> Result<Game, String> {
        let text = self.text(number)?;
        pgn::read_single_game(text.as_bytes()).ok_or_else(|| DAMAGED.to_owned())
    }

    fn text(&mut self, number: u32) -> Result<&str, String> {
        let frame = self.frame_with(number).ok_or(DAMAGED)?;
        let (offset, first) = (frame.offset, frame.first);
        let opened = match self.opened.take() {
            Some(opened) if opened.frame == offset => opened,
            _ => Opened::read(offset, read_frame(&self.bytes[offset..])?.0),
        };
        let opened = self.opened.insert(opened);
        usize::try_from(number - first)
            .ok()
            .and_then(|index| opened.puzzles.get(index))
            .and_then(|range| opened.text.get(range.clone()))
            .ok_or_else(|| DAMAGED.to_owned())
    }
}

impl Opened {
    fn read(frame: usize, text: String) -> Self {
        let mut begins = vec![0];
        begins.extend(
            text.match_indices("\n[Event \"")
                .map(|(line_end, _)| line_end + 1),
        );
        let ends = begins.iter().skip(1).copied().chain([text.len()]);
        let puzzles = begins.iter().zip(ends).map(|(begin, end)| *begin..end);
        Self {
            frame,
            puzzles: puzzles.collect(),
            text,
        }
    }
}

/// Reads the first frame and tells how many bytes it takes.
fn read_frame(bytes: &[u8]) -> Result<(String, usize), String> {
    let mut rest = bytes;
    let mut decoder = FrameDecoder::new();
    decoder.reset(&mut rest).map_err(|_| DAMAGED)?;
    decoder
        .decode_blocks(&mut rest, BlockDecodingStrategy::All)
        .map_err(|_| DAMAGED)?;
    let text = decoder.collect().ok_or(DAMAGED)?;
    let text = String::from_utf8(text).map_err(|_| DAMAGED)?;
    Ok((text, bytes.len() - rest.len()))
}

/// Notes the lowest puzzle, and the first one at each round rating above it.
fn mark_starts(starts: &mut Vec<PuzzleStart>, rating: u16, number: u32) {
    let Some(last) = starts.last() else {
        starts.push(PuzzleStart { rating, number });
        return;
    };
    let round = rating - rating % RATING_STEP;
    if round > last.rating {
        starts.push(PuzzleStart {
            rating: round,
            number,
        });
    }
}

fn lichess(game: &Game) -> Result<LichessPuzzle, String> {
    let number = |name| game.tag(name)?.parse().ok();
    let puzzle = || {
        Some(LichessPuzzle {
            id: game.tag("Site")?.strip_prefix(ADDRESS)?.to_owned(),
            rating: number("PuzzleRating")?,
            deviation: number("PuzzleDeviation")?,
        })
    };
    puzzle().ok_or_else(|| DAMAGED.to_owned())
}

fn json(value: &impl Serialize) -> Result<String, String> {
    serde_json::to_string(value).map_err(|error| error.to_string())
}
