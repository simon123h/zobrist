//! Recorded evaluations and move times in PGN comments.

use std::{borrow::Cow, fmt, ops::Range};

use crate::shapes::Shapes;

pub(crate) const BEFORE: &str = "[%zobrist before] ";
pub(crate) const LITERAL: &str = "[%zobrist literal] ";

/// Comments between two uninterrupted moves otherwise all attach to the earlier move.
/// PGN and the database use the same event order and leave clear placements unmarked.
#[must_use]
pub fn movetext(text: &str, needs_before_marker: bool) -> Cow<'_, str> {
    if needs_before_marker && !text.is_empty() {
        Cow::Owned(format!("{BEFORE}{text}"))
    } else if text.starts_with(BEFORE) || text.starts_with(LITERAL) {
        Cow::Owned(format!("{LITERAL}{text}"))
    } else {
        Cow::Borrowed(text)
    }
}

/// The text of a comment without the marker that [`movetext`] can put before it.
#[must_use]
pub fn without_marker(movetext: &str) -> &str {
    let text = movetext.strip_prefix(BEFORE);
    text.or_else(|| movetext.strip_prefix(LITERAL))
        .unwrap_or(movetext)
}

/// The evaluation of a position, always from White's point of view.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Evaluation {
    /// Hundredths of a pawn. A positive value is better for White.
    Centipawns(i32),
    /// Moves to mate. White mates with a positive value and Black with a negative one.
    Mate(i32),
}

impl Evaluation {
    /// Reads a value that [`MoveReadings`] returned. A mate in no moves names no winner.
    #[must_use]
    pub fn from_reading(text: &str) -> Option<Self> {
        if let Some(moves) = text.strip_prefix('#') {
            let moves: i32 = moves.parse().ok()?;
            return (moves != 0).then_some(Self::Mate(moves));
        }
        let pawns: f64 = text.parse().ok()?;
        #[expect(
            clippy::cast_possible_truncation,
            reason = "A value beyond the range takes its nearest end."
        )]
        let centipawns = (pawns * 100.0).round() as i32;
        Some(Self::Centipawns(centipawns))
    }

    /// Hundredths of a pawn, at most ten pawns either way. Without the limit one blunder in a
    /// decided game would hide every other move.
    #[must_use]
    pub fn limited_centipawns(self) -> i32 {
        const LIMIT: i32 = 1000;
        match self {
            Self::Centipawns(value) => value.clamp(-LIMIT, LIMIT),
            Self::Mate(moves) => LIMIT * moves.signum(),
        }
    }

    /// White's winning chances from -1 to 1. The curve is that of Lichess.
    #[must_use]
    pub fn winning_chances(self) -> f64 {
        2.0 / (1.0 + (-0.003_682_08 * f64::from(self.limited_centipawns())).exp()) - 1.0
    }
}

impl fmt::Display for Evaluation {
    /// Writes the value of an `[%eval …]` command.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::Centipawns(value) => {
                let sign = if value < 0 { "-" } else { "" };
                let value = value.unsigned_abs();
                write!(formatter, "{sign}{}.{:02}", value / 100, value % 100)
            }
            Self::Mate(moves) => write!(formatter, "#{moves}"),
        }
    }
}

/// The evaluation and times collected from the comments after one move.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct MoveReadings {
    /// The first valid evaluation from White's perspective, without the search depth.
    pub evaluation: Option<String>,
    /// The first valid remaining time on the mover's clock.
    pub clock: Option<String>,
    /// The first valid time spent on this move.
    pub elapsed: Option<String>,
}

impl MoveReadings {
    /// The notation shows only nonempty text. Keep its PGN slot for individual edits.
    pub fn visible_comments<'a>(
        &'a mut self,
        comments: &'a [String],
    ) -> impl Iterator<Item = (usize, String)> + 'a {
        comments.iter().enumerate().filter_map(|(slot, comment)| {
            let text = self.read_comment(comment);
            (!text.is_empty()).then_some((slot, text))
        })
    }

    /// Collects each first valid reading and returns the text to show in the notation.
    /// Unknown and malformed commands stay in the text.
    #[must_use]
    pub fn read_comment(&mut self, comment: &str) -> String {
        let mut shapes = Shapes::default();
        without_commands(comment, |command| self.read_command(command, &mut shapes))
    }

    fn read_command(&mut self, command: &str, shapes: &mut Shapes) -> Option<()> {
        match command.split_once(' ') {
            Some(("eval", value)) => {
                self.evaluation
                    .get_or_insert(read_evaluation(value.trim())?);
            }
            Some((name @ ("clk" | "emt"), value)) => {
                let time = read_clock(value.trim())?;
                let reading = if name == "clk" {
                    &mut self.clock
                } else {
                    &mut self.elapsed
                };
                reading.get_or_insert_with(|| time.to_owned());
            }
            _ => return shapes.read_command(command),
        }
        Some(())
    }
}

// Save the exact hidden commands, including evaluation depth and fractional clock time.
pub(crate) fn with_recorded_commands(text: &str, comments: &[String]) -> String {
    let mut result = text.to_owned();
    for comment in comments {
        let mut readings = MoveReadings::default();
        let mut shapes = Shapes::default();
        without_commands(comment, |command| {
            readings.read_command(command, &mut shapes)?;
            if !result.is_empty() {
                result.push(' ');
            }
            result.push_str("[%");
            result.push_str(command);
            result.push(']');
            Some(())
        });
    }
    result
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn whole_part(decimal: &str) -> Option<&str> {
    match decimal.split_once('.') {
        Some((whole, fraction)) => digits(fraction).then_some(whole),
        None => Some(decimal),
    }
}

fn read_evaluation(value: &str) -> Option<String> {
    let score = match value.split_once(',') {
        Some((score, depth)) if digits(depth) => score,
        Some(_) => return None,
        None => value,
    };
    let signed = score.strip_prefix('#').unwrap_or(score);
    let magnitude = signed.strip_prefix(['+', '-']).unwrap_or(signed);
    if score.starts_with('#') {
        return digits(magnitude).then(|| score.to_owned());
    }
    digits(whole_part(magnitude)?).then(|| {
        if score.starts_with(['+', '-']) {
            score.to_owned()
        } else {
            format!("+{score}")
        }
    })
}

fn read_clock(time: &str) -> Option<&str> {
    let (hours, rest) = time.split_once(':')?;
    let (minutes, seconds) = rest.split_once(':')?;
    let under_sixty = |field: &str| matches!(field.as_bytes(), [b'0'..=b'5', b'0'..=b'9']);
    (digits(hours) && under_sixty(minutes) && under_sixty(whole_part(seconds)?)).then_some(time)
}

/// The time a player typed, as PGN writes it. The hours may be left out, so `90:00` is an hour
/// and a half.
fn typed_clock(time: &str) -> Option<String> {
    if let Some(time) = read_clock(time) {
        return Some(time.to_owned());
    }
    let (minutes, seconds) = time.split_once(':')?;
    if !digits(minutes) {
        return None;
    }
    let minutes = minutes.parse::<u32>().ok()?;
    let time = format!("{}:{:02}:{seconds}", minutes / 60, minutes % 60);
    read_clock(&time).map(str::to_owned)
}

fn commands(comment: &str) -> impl Iterator<Item = (Range<usize>, &str)> {
    comment.match_indices("[%").filter_map(|(start, prefix)| {
        let body_start = start + prefix.len();
        let body = &comment[body_start..];
        let Some((length, "]")) = body.match_indices(['[', ']']).next() else {
            return None;
        };
        Some((start..body_start + length + 1, &body[..length]))
    })
}

fn command_time<'a>(command: &'a str, name: &str) -> Option<&'a str> {
    read_clock(command.strip_prefix(name)?.strip_prefix(' ')?.trim())
}

pub(crate) fn set_time(comments: &mut Vec<String>, name: &str, time: &str) -> Option<()> {
    if time.is_empty() {
        // Clearing only the first reading would expose the next one.
        comments.retain_mut(|comment| {
            if comment.is_empty() {
                return true;
            }
            *comment = without_commands(comment, |body| command_time(body, name).map(|_| ()));
            !comment.is_empty()
        });
        return Some(());
    }
    let time = typed_clock(time)?;
    set_command(comments, format!("[%{name} {time}]"), |body| {
        command_time(body, name).map(|old| old == time)
    });
    Some(())
}

pub(crate) fn set_evaluation(comments: &mut Vec<String>, evaluation: Evaluation) {
    let value = evaluation.to_string();
    set_command(comments, format!("[%eval {value}]"), |body| {
        let old = body.strip_prefix("eval ")?.trim();
        read_evaluation(old).map(|_| old == value)
    });
}

/// Replaces the first command of the same kind, which is the one that readers show, or adds one.
/// `is_current` answers for a command of that kind whether it already holds the value.
fn set_command(
    comments: &mut Vec<String>,
    replacement: String,
    is_current: impl Fn(&str) -> Option<bool>,
) {
    for comment in &mut *comments {
        let first = commands(comment).find_map(|(range, body)| Some((range, is_current(body)?)));
        if let Some((range, current)) = first {
            if !current {
                comment.replace_range(range, &replacement);
            }
            return;
        }
    }
    comments.push(replacement);
}

pub(crate) fn without_commands(
    comment: &str,
    mut read_command: impl FnMut(&str) -> Option<()>,
) -> String {
    let mut parts = Vec::new();
    let mut text_start = 0;
    for (range, body) in commands(comment) {
        if read_command(body).is_some() {
            parts.push(comment[text_start..range.start].trim());
            text_start = range.end;
        }
    }
    parts.push(comment[text_start..].trim());
    parts.retain(|part| !part.is_empty());
    parts.join(" ")
}
