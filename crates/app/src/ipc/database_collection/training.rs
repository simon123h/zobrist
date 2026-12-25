//! A repertoire as positions in which the player finds the next move, and how well each one is known.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Color, EnPassantMode, Position as _, fen::Epd};
use ts_rs::TS;
use zobrist_core::game::{Game, Move};
use zobrist_core::puzzle::judged_wrong;
use zobrist_core::recall;

use super::exercises::numbered_move;
use super::{database_error, library, open_database};
use crate::ipc::file_collection::{lock_collection, publish_collection, read_list};
use crate::ipc::{ExerciseMove, ExercisePosition, MoveSquares, Response, Side};

const PROGRESS: &str = "repertoire-training.json";
const COLORS: &str = "repertoire-colors.json";
/// Each question reads all lines again, so a collection of whole games would answer too slowly.
const POSITIONS: usize = 100_000;

/// Which repertoire to train.
#[derive(Deserialize, TS)]
pub struct TrainingQuery {
    /// A collection that is used as a repertoire.
    path: PathBuf,
    /// The side to play, or none for every side of the repertoire.
    side: Option<Side>,
    /// How many new positions to ask, or none for all at once.
    new: Option<NewPositions>,
    /// The games to go through once, whatever the player knows. Without any, the training asks
    /// what is new or due in the whole repertoire.
    #[ts(type = "number[]")]
    games: Vec<NonZeroU64>,
}

/// The new positions of one day. Those of all repertoires count together.
#[derive(Clone, Copy, Deserialize, TS)]
pub struct NewPositions {
    /// At most so many.
    limit: usize,
    /// When the day of the player began, in seconds since 1970.
    #[ts(type = "number")]
    since: u64,
}

impl NewPositions {
    /// What is left of the limit.
    fn left(self, progress: &Progress) -> usize {
        let asked = progress
            .values()
            .filter(|recall| recall.first.is_some_and(|first| first >= self.since))
            .count();
        self.limit.saturating_sub(asked)
    }
}

/// The side to train in some games of a repertoire for both colors.
#[derive(Deserialize, TS)]
pub struct ColorChoice {
    /// Original game numbers.
    #[ts(type = "Array<number>")]
    numbers: Vec<NonZeroU64>,
    /// The side, or none for both.
    side: Option<Side>,
}

/// The answer of the player to one question.
#[derive(Deserialize, TS)]
pub struct TrainingMove {
    /// The training that asked.
    training: TrainingQuery,
    /// The position of the question.
    key: String,
    /// The move on the board. Without one the player gives up.
    played: Option<ExerciseMove>,
    /// Whether the player already missed this question. A right move then no longer counts.
    missed: bool,
}

/// Where a training stands.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct Training {
    /// The positions in which the player has a move.
    positions: usize,
    /// Those that are due or missed, and the new ones of today.
    left: usize,
    /// The new ones that are left for later days.
    waiting: usize,
    next: TrainingStep,
}

/// What comes next in a training.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum TrainingStep {
    /// A position in which the player has to find a move. It does not tell the move.
    Question {
        /// Names the position in the answer.
        key: String,
        /// The moves that lead here, like `1. e4 e5`, or nothing at the start.
        line: String,
        /// What the board shows.
        position: ExercisePosition,
    },
    /// Every position is known for now, or new and left for a later day.
    Done {
        /// When the first known one comes back, in seconds since 1970. None if none is known.
        #[ts(type = "number | null")]
        due: Option<u64>,
    },
}

/// What a move in a training is worth.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum TrainingAnswer {
    /// The repertoire holds the move, or the player gave up and sees it.
    Right {
        /// The move with its number.
        notation: String,
        /// The other moves that the repertoire holds here.
        others: Vec<String>,
        /// The position after the move.
        position: ExercisePosition,
        /// Goes on with a reply to the move where a position after it is left.
        training: Box<Training>,
    },
    /// The repertoire does not hold the move.
    Wrong {
        /// The move with its number.
        notation: String,
    },
}

/// How well the player knows one position.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
struct Recall {
    /// Right answers in a row. After a miss there are none.
    streak: u32,
    /// In seconds since 1970.
    due: u64,
    /// When it was first asked. Older files do not know it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    first: Option<u64>,
}

impl Recall {
    /// What an answer makes of the earlier ones.
    fn after(earlier: Option<Self>, right: bool, now: u64) -> Self {
        let first = earlier.map_or(Some(now), |recall| recall.first);
        let streak = earlier.map_or(0, |recall| recall.streak);
        let recall::Recall { streak, due } = recall::Recall::after(streak, right, now);
        Self { streak, due, first }
    }
}

/// By position, because the same position is the same question in every file and move order.
type Progress = BTreeMap<String, Recall>;

/// The games that count for one side only. All others count for both.
type Colors = BTreeMap<NonZeroU64, Side>;

/// The order in which positions are asked. Among equals the order of the repertoire decides.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Standing {
    Due(u64),
    New,
    /// Missed a moment ago. It waits until nothing else is left.
    Missed(u64),
    Known(u64),
}

struct Continuation {
    played: shakmaty::Move,
    to: usize,
    /// Marked as a mistake wherever the repertoire holds it.
    wrong: bool,
}

struct Place {
    position: Chess,
    moves: Vec<Continuation>,
}

impl Place {
    fn key(&self) -> String {
        Epd::from_position(&self.position, EnPassantMode::Legal).to_string()
    }

    /// The moves that a player of this side learns or meets here.
    fn moves_for(&self, side: Color) -> impl DoubleEndedIterator<Item = &Continuation> {
        let own = self.position.turn() == side;
        self.moves.iter().filter(move |next| !(own && next.wrong))
    }

    fn asks(&self, side: Color) -> bool {
        self.position.turn() == side && self.moves_for(side).next().is_some()
    }

    fn standing(&self, progress: &Progress, now: u64) -> Standing {
        match progress.get(&self.key()) {
            None => Standing::New,
            Some(recall) if recall.due <= now => Standing::Due(recall.due),
            Some(Recall { streak: 0, due, .. }) => Standing::Missed(*due),
            Some(recall) => Standing::Known(recall.due),
        }
    }
}

/// Places in the order of the repertoire, each with the way to it.
struct Walk {
    order: Vec<usize>,
    came_from: HashMap<usize, (usize, shakmaty::Move)>,
}

impl Walk {
    /// The place where the walk began and the moves from there.
    fn way_to(&self, mut place: usize) -> (usize, Vec<shakmaty::Move>) {
        let mut moves = Vec::new();
        while let Some(&(before, played)) = self.came_from.get(&place) {
            moves.push(played);
            place = before;
        }
        moves.reverse();
        (place, moves)
    }
}

/// The lines of a repertoire that count for one side. Transpositions meet in one place.
#[derive(Default)]
struct Lines {
    places: Vec<Place>,
    by_position: HashMap<Chess, usize>,
    starts: Vec<usize>,
}

impl Lines {
    fn add(&mut self, game: &Game) -> io::Result<()> {
        let Some(first) = game.steps().next() else {
            return Ok(());
        };
        let start = self.place(first.position_before());
        self.starts.push(start);
        let mut pending = vec![game.steps()];
        while let Some(line) = pending.pop() {
            for step in line {
                pending.extend(step.variations());
                // No side can train what follows a move that nobody may play.
                let Move::Legal(played) = step.node().played() else {
                    break;
                };
                let from = self.place(step.position_before());
                let to = self.place(&step.position_after());
                let wrong = judged_wrong(&step).is_some();
                let moves = &mut self.places[from].moves;
                match moves.iter_mut().find(|next| next.played == played) {
                    Some(next) => next.wrong &= wrong,
                    None => moves.push(Continuation { played, to, wrong }),
                }
                if self.places.len() > POSITIONS {
                    return Err(io::Error::other(
                        "This repertoire is too large to train. Choose one with at most 100,000 positions.",
                    ));
                }
            }
        }
        Ok(())
    }

    fn place(&mut self, position: &Chess) -> usize {
        if let Some(&place) = self.by_position.get(position) {
            return place;
        }
        let place = self.places.len();
        self.places.push(Place {
            position: position.clone(),
            moves: Vec::new(),
        });
        self.by_position.insert(position.clone(), place);
        place
    }

    /// Follows each line to its end before the next one.
    fn walk(&self, side: Color, starts: &[usize]) -> Walk {
        let mut seen = HashSet::new();
        let mut walk = Walk {
            order: Vec::new(),
            came_from: HashMap::new(),
        };
        let mut pending: Vec<_> = starts.iter().rev().map(|&start| (start, None)).collect();
        while let Some((place, came_from)) = pending.pop() {
            if !seen.insert(place) {
                continue;
            }
            walk.order.push(place);
            if let Some(came_from) = came_from {
                walk.came_from.insert(place, came_from);
            }
            pending.extend(
                self.places[place]
                    .moves_for(side)
                    .rev()
                    .map(|next| (next.to, Some((place, next.played)))),
            );
        }
        walk
    }

    fn question(&self, place: usize, (start, moves): (usize, Vec<shakmaty::Move>)) -> TrainingStep {
        let mut position = self.places[start].position.clone();
        let mut line = Vec::new();
        let mut last_move = None;
        for (index, played) in moves.into_iter().enumerate() {
            line.push(if index == 0 || position.turn() == Color::White {
                numbered_move(&position, played)
            } else {
                shakmaty::san::SanPlus::from_move(position.clone(), played).to_string()
            });
            last_move = MoveSquares::from_move(played, position.turn());
            position.play_unchecked(played);
        }
        let place = &self.places[place];
        TrainingStep::Question {
            key: place.key(),
            line: line.join(" "),
            position: ExercisePosition::new(&place.position, last_move),
        }
    }
}

/// One side that the player trains.
struct Course {
    side: Color,
    lines: Lines,
    walk: Walk,
}

impl Course {
    fn positions(&self) -> impl Iterator<Item = usize> {
        self.walk
            .order
            .iter()
            .copied()
            .filter(|&place| self.lines.places[place].asks(self.side))
    }

    fn question(&self, place: usize) -> TrainingStep {
        self.lines.question(place, self.walk.way_to(place))
    }

    /// The first position left in the line that goes on with this move.
    fn reply(
        &self,
        after: Found,
        progress: &Progress,
        new: usize,
        now: u64,
    ) -> Option<TrainingStep> {
        let onward = self.lines.walk(self.side, &[after.to]);
        let place = onward.order.iter().copied().find(|&place| {
            let place = &self.lines.places[place];
            place.asks(self.side)
                && match place.standing(progress, now) {
                    Standing::Due(_) => true,
                    Standing::New => new > 0,
                    Standing::Missed(_) | Standing::Known(_) => false,
                }
        })?;
        let (start, mut moves) = self.walk.way_to(after.from);
        moves.push(after.played);
        moves.extend(onward.way_to(place).1);
        Some(self.lines.question(place, (start, moves)))
    }
}

/// The move that the player just found or saw.
#[derive(Clone, Copy)]
struct Found {
    from: usize,
    played: shakmaty::Move,
    to: usize,
}

fn open_courses(directory: &Path, query: &TrainingQuery) -> io::Result<Vec<Course>> {
    let cards = library::read(directory)?;
    let sides = cards
        .get(&query.path)
        .map_or(&[][..], |card| card.repertoire_sides());
    let mut trained: Vec<_> = sides
        .iter()
        .filter(|&&color| query.side.is_none_or(|side| side == color.into()))
        .map(|&color| (color, Lines::default()))
        .collect();
    if trained.is_empty() {
        return Err(io::Error::other(
            "This database is no longer used as this repertoire.",
        ));
    }
    // A repertoire for one color trains it in every game.
    let colors = if sides.len() > 1 {
        read_colors(directory)?
            .remove(&query.path)
            .unwrap_or_default()
    } else {
        Colors::new()
    };
    let database = open_database(&query.path)?;
    let games = database
        .games_starting_at(NonZeroU64::MIN)
        .map_err(database_error)?;
    let mut number = NonZeroU64::MIN;
    for game in games {
        let game = game.map_err(database_error)?;
        let only = colors.get(&number);
        let chosen = query.games.is_empty() || query.games.contains(&number);
        for (side, lines) in &mut trained {
            if chosen && only.is_none_or(|only| *only == (*side).into()) {
                lines.add(&game)?;
            }
        }
        number = number.saturating_add(1);
    }
    Ok(trained
        .into_iter()
        .map(|(side, lines)| Course {
            side,
            walk: lines.walk(side, &lines.starts),
            lines,
        })
        .collect())
}

/// Goes on with the reply to a move, or else with the position that is most urgent.
fn training(
    courses: &[Course],
    progress: &Progress,
    new: usize,
    now: u64,
    reply: Option<TrainingStep>,
) -> Training {
    let standings: Vec<_> = courses
        .iter()
        .flat_map(|course| course.positions().map(move |place| (course, place)))
        .map(|(course, place)| {
            let standing = course.lines.places[place].standing(progress, now);
            (standing, course, place)
        })
        .collect();
    let known = |standing: &Standing| matches!(standing, Standing::Known(_));
    let is_new = |standing: &Standing| *standing == Standing::New;
    let left = standings.iter().filter(|(standing, ..)| !known(standing));
    let all_new = standings.iter().filter(|(standing, ..)| is_new(standing));
    let waiting = all_new.count().saturating_sub(new);
    let next = reply.unwrap_or_else(|| {
        let asked = standings
            .iter()
            .filter(|(standing, ..)| new > 0 || !is_new(standing));
        match asked.min_by_key(|(standing, ..)| *standing) {
            Some((Standing::Known(due), ..)) => TrainingStep::Done { due: Some(*due) },
            Some((_, course, place)) => course.question(*place),
            None => TrainingStep::Done { due: None },
        }
    });
    Training {
        positions: standings.len(),
        left: left.count() - waiting,
        waiting,
        next,
    }
}

fn read_colors(directory: &Path) -> io::Result<BTreeMap<PathBuf, Colors>> {
    read_list(
        &directory.join(COLORS),
        "the colors of your repertoire games",
        "Your databases are untouched. Restore the file from a backup, or move it aside to start again.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )
}

/// Changes the colors of some games if asked to, and answers with those of the whole collection.
pub(super) fn colors(
    directory: &Path,
    path: PathBuf,
    change: Option<ColorChoice>,
) -> io::Result<Response> {
    let colors = if let Some(ColorChoice { numbers, side }) = change {
        let _lock = lock_collection(directory, "repertoire-colors.lock")?;
        let mut all = read_colors(directory)?;
        let colors = all.entry(path).or_default();
        for number in numbers {
            match side {
                Some(side) => colors.insert(number, side),
                None => colors.remove(&number),
            };
        }
        let colors = colors.clone();
        all.retain(|_, colors| !colors.is_empty());
        publish_collection(&directory.join(COLORS), &all)?;
        colors
    } else {
        read_colors(directory)?.remove(&path).unwrap_or_default()
    };
    let games = |wanted: Side| {
        colors
            .iter()
            .filter(|(_, side)| **side == wanted)
            .map(|(number, _)| *number)
            .collect()
    };
    Ok(Response::RepertoireColors {
        white: games(Side::White),
        black: games(Side::Black),
    })
}

fn read_progress(directory: &Path) -> io::Result<Progress> {
    read_list(
        &directory.join(PROGRESS),
        "the progress of your repertoire training",
        "Your databases are untouched. Restore the file from a backup, or move it aside to start again.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )
}

fn record(directory: &Path, key: String, right: bool, now: u64) -> io::Result<Progress> {
    let _lock = lock_collection(directory, "repertoire-training.lock")?;
    let mut progress = read_progress(directory)?;
    let recall = Recall::after(progress.get(&key).copied(), right, now);
    progress.insert(key, recall);
    publish_collection(&directory.join(PROGRESS), &progress)?;
    Ok(progress)
}

pub(super) fn now() -> io::Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_secs())
}

/// Goes through every position once. The next one comes after the one just answered.
fn run_through(courses: &[Course], answered: Option<&str>) -> Training {
    let positions: Vec<_> = courses
        .iter()
        .flat_map(|course| course.positions().map(move |place| (course, place)))
        .collect();
    let asked = positions
        .iter()
        .position(|(course, place)| Some(&*course.lines.places[*place].key()) == answered)
        .map_or(0, |index| index + 1);
    Training {
        positions: positions.len(),
        left: positions.len() - asked,
        waiting: 0,
        next: positions
            .get(asked)
            .map_or(TrainingStep::Done { due: None }, |(course, place)| {
                course.question(*place)
            }),
    }
}

impl TrainingQuery {
    fn new_left(&self, progress: &Progress) -> usize {
        self.new.map_or(usize::MAX, |new| new.left(progress))
    }

    pub(super) fn start(&self, directory: &Path, now: u64) -> io::Result<Response> {
        let courses = open_courses(directory, self)?;
        let training = if self.games.is_empty() {
            let progress = read_progress(directory)?;
            training(&courses, &progress, self.new_left(&progress), now, None)
        } else {
            run_through(&courses, None)
        };
        Ok(Response::TrainRepertoire { training })
    }
}

impl TrainingMove {
    pub(super) fn answer(self, directory: &Path, now: u64) -> io::Result<Response> {
        let Self {
            training: query,
            key,
            played,
            missed,
        } = self;
        let gone =
            || io::Error::other("This position is no longer in the repertoire. Train it again.");
        let courses = open_courses(directory, &query)?;
        let (course, from) = courses
            .iter()
            .flat_map(|course| course.positions().map(move |place| (course, place)))
            .find(|&(course, place)| course.lines.places[place].key() == key)
            .ok_or_else(gone)?;
        let side = course.side;
        let place = &course.lines.places[from];
        let before = &place.position;
        let chosen = match played {
            Some(played) => {
                let choice = played.find(before).ok_or_else(gone)?;
                let Some(next) = place.moves_for(side).find(|next| next.played == choice) else {
                    record(directory, key, false, now)?;
                    return Ok(Response::AnswerTraining {
                        answer: TrainingAnswer::Wrong {
                            notation: numbered_move(before, choice),
                        },
                    });
                };
                next
            }
            None => place.moves_for(side).next().ok_or_else(gone)?,
        };
        let right = played.is_some();
        let progress = read_progress(directory)?;
        // Going through a line once more must not push its next day further away.
        let known =
            !query.games.is_empty() && matches!(place.standing(&progress, now), Standing::Known(_));
        let progress = if right && (missed || known) {
            progress
        } else {
            record(directory, key.clone(), right, now)?
        };
        let training = if query.games.is_empty() {
            let new = query.new_left(&progress);
            let after = Found {
                from,
                played: chosen.played,
                to: chosen.to,
            };
            let reply = course.reply(after, &progress, new, now);
            training(&courses, &progress, new, now, reply)
        } else {
            run_through(&courses, Some(&key))
        };
        Ok(Response::AnswerTraining {
            answer: TrainingAnswer::Right {
                notation: numbered_move(before, chosen.played),
                others: place
                    .moves_for(side)
                    .filter(|next| next.played != chosen.played)
                    .map(|next| numbered_move(before, next.played))
                    .collect(),
                position: ExercisePosition::new(
                    &course.lines.places[chosen.to].position,
                    MoveSquares::from_move(chosen.played, side),
                ),
                training: Box::new(training),
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::{Value, json};

    use super::*;
    use crate::ipc::DatabaseRequest;

    const DAY: u64 = 24 * 60 * 60;
    const NOON: u64 = 1_800_000_000;
    const HOUR: u64 = 60 * 60;
    /// Two games for White, whose second line comes to a position of the first by another order.
    const LINES: &str = "\
1. e4 e5 (1... c5 2. Nf3 (2. Nc3) (2. Qh5 $2 Nc6)) 2. Nf3 Nc6 *\n\n\
[White \"Transposed\"]\n\n1. e4 Nc6 2. Nf3 e5 3. Bb5 *\n";

    struct Club(tempfile::TempDir);

    impl Club {
        fn new(pgn: &str, uses: &[&str]) -> io::Result<Self> {
            let club = Self(tempfile::tempdir()?);
            let source = club.0.path().join("Club.pgn");
            fs::write(&source, pgn)?;
            club.ask(json!({"type":"ImportDatabase","source":source,"destination":club.path()}))?;
            club.use_as(uses)?;
            Ok(club)
        }

        fn use_as(&self, uses: &[&str]) -> io::Result<()> {
            self.ask(json!({
                "type":"SaveCollectionCard","path":self.path(),
                "card":{"title":"","uses":uses,"favorite":false,"searches":[]}
            }))?;
            Ok(())
        }

        fn path(&self) -> PathBuf {
            self.0.path().join("Club.zobrist")
        }

        fn ask(&self, request: Value) -> io::Result<Value> {
            let request: DatabaseRequest = serde_json::from_value(request)?;
            Ok(json!(request.apply(self.0.path(), None)?))
        }

        fn start(&self, side: Option<&str>, now: u64) -> io::Result<Value> {
            let query: TrainingQuery =
                serde_json::from_value(json!({"path":self.path(),"side":side,"games":[]}))?;
            Ok(json!(query.start(self.0.path(), now)?)["training"].take())
        }

        fn answer(
            &self,
            asked: &Value,
            played: &Value,
            missed: bool,
            now: u64,
        ) -> io::Result<Value> {
            let answer: TrainingMove = serde_json::from_value(json!({
                "training":{"path":self.path(),"side":null,"games":[]},
                "key":asked["next"]["key"],"played":played,"missed":missed
            }))?;
            Ok(json!(answer.answer(self.0.path(), now)?)["answer"].take())
        }

        /// Plays a right move and returns the training after it.
        fn right(&self, asked: &Value, from: &str, to: &str, now: u64) -> io::Result<Value> {
            let mut answer = self.answer(asked, &squares(from, to), false, now)?;
            assert_eq!(answer["type"], "Right");
            Ok(answer["training"].take())
        }
    }

    fn squares(from: &str, to: &str) -> Value {
        json!({"from":from,"to":to,"promotion":null})
    }

    /// The positions left, all positions, and the line of the question.
    fn stands(training: &Value) -> Value {
        json!([
            training["left"],
            training["positions"],
            training["next"]["line"]
        ])
    }

    #[test]
    fn a_question_shows_the_position_and_not_the_move() -> io::Result<()> {
        let club = Club::new(LINES, &["WhiteRepertoire"])?;
        let mut training = club.start(None, NOON)?;
        let moves = training["next"]["position"]["legalMoves"].take();
        assert_eq!(moves.as_array().unwrap().len(), 20);
        assert_eq!(
            training,
            json!({
                "positions":5,"left":5,"waiting":0,
                "next":{
                    "type":"Question","line":"",
                    "key":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -",
                    "position":{
                        "fen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                        "turn":"white","inCheck":false,"legalMoves":null,"lastMove":null
                    }
                }
            })
        );
        Ok(())
    }

    #[test]
    fn the_training_follows_each_line_and_asks_a_transposition_once() -> io::Result<()> {
        let club = Club::new(LINES, &["WhiteRepertoire"])?;
        let bytes = fs::read(club.path())?;
        let training = club.right(&club.start(None, NOON)?, "e2", "e4", NOON)?;
        assert_eq!(stands(&training), json!([4, 5, "1. e4 e5"]));
        assert_eq!(
            training["next"]["position"]["lastMove"],
            json!({"from":"e7","to":"e5"})
        );
        let training = club.right(&training, "g1", "f3", NOON)?;
        assert_eq!(stands(&training), json!([3, 5, "1. e4 e5 2. Nf3 Nc6"]));
        let training = club.right(&training, "f1", "b5", NOON)?;
        assert_eq!(stands(&training), json!([2, 5, "1. e4 c5"]));
        let mut answer = club.answer(&training, &squares("b1", "c3"), false, NOON)?;
        let training = answer["training"].take();
        answer["position"].take();
        assert_eq!(
            answer,
            json!({
                "type":"Right","notation":"2. Nc3","others":["2. Nf3"],
                "position":null,"training":null
            })
        );
        assert_eq!(stands(&training), json!([1, 5, "1. e4 Nc6"]));
        let training = club.right(&training, "g1", "f3", NOON)?;
        assert_eq!(
            training,
            json!({"positions":5,"left":0,"waiting":0,"next":{"type":"Done","due":NOON + 20 * HOUR}})
        );
        assert_eq!(fs::read(club.path())?, bytes);
        Ok(())
    }

    #[test]
    fn a_missed_position_comes_back_after_the_others_and_before_the_known_ones() -> io::Result<()> {
        let club = Club::new("1. e4 e5 2. Nf3 *\n", &["WhiteRepertoire"])?;
        let first = club.start(None, NOON)?;
        assert_eq!(
            club.answer(&first, &squares("d2", "d4"), false, NOON)?,
            json!({"type":"Wrong","notation":"1. d4"})
        );
        // Another start does not forget the miss, so the other position comes first.
        let training = club.start(None, NOON)?;
        assert_eq!(stands(&training), json!([2, 2, "1. e4 e5"]));
        let after_retry = club.answer(&first, &squares("e2", "e4"), true, NOON)?;
        assert_eq!(stands(&after_retry["training"]), json!([2, 2, "1. e4 e5"]));
        let training = club.right(&training, "g1", "f3", NOON)?;
        assert_eq!(stands(&training), json!([1, 2, ""]));

        // Once found without a miss it is known for a day, like any other.
        let training = club.right(&training, "e2", "e4", NOON + 60)?;
        assert_eq!(training["next"]["due"], NOON + 20 * HOUR);
        Ok(())
    }

    #[test]
    fn giving_up_shows_the_move_and_counts_as_missed() -> io::Result<()> {
        let club = Club::new("1. e4 *\n", &["WhiteRepertoire"])?;
        let training = club.start(None, NOON)?;
        let answer = club.answer(&training, &Value::Null, false, NOON)?;
        assert_eq!(answer["notation"], "1. e4");
        assert_eq!(
            answer["position"]["fen"],
            "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"
        );
        assert_eq!(stands(&answer["training"]), json!([1, 1, ""]));
        Ok(())
    }

    #[test]
    fn a_known_position_comes_back_later_each_time_until_it_is_missed() -> io::Result<()> {
        let club = Club::new("1. e4 *\n", &["WhiteRepertoire"])?;
        let mut now = NOON;
        for days in [1, 3, 7, 14, 30, 90, 90] {
            let training = club.right(&club.start(None, now)?, "e2", "e4", now)?;
            let due = training["next"]["due"].as_u64().unwrap();
            assert_eq!(due - now, days * 24 * HOUR - 4 * HOUR);
            assert_eq!(club.start(None, due - 1)?["left"], 0);
            now = due;
        }
        club.answer(&club.start(None, now)?, &Value::Null, false, now)?;
        let training = club.right(&club.start(None, now)?, "e2", "e4", now)?;
        assert_eq!(training["next"]["due"], now + 20 * HOUR);
        Ok(())
    }

    #[test]
    fn positions_that_are_due_come_before_new_ones() -> io::Result<()> {
        let club = Club::new(
            "1. e4 *\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 *\n",
            &["WhiteRepertoire"],
        )?;
        let training = club.right(&club.start(None, NOON)?, "e2", "e4", NOON)?;
        club.right(&training, "g1", "f3", NOON + HOUR)?;
        assert_eq!(
            club.start(None, NOON + HOUR)?["next"]["line"],
            "1. e4 e5 2. Nf3 Nc6"
        );
        assert_eq!(club.start(None, NOON + 48 * HOUR)?["next"]["line"], "");
        Ok(())
    }

    #[test]
    fn a_repertoire_for_both_colors_trains_each_side_or_both() -> io::Result<()> {
        let club = Club::new(
            "1. e4 e5 2. Nf3 Nc6 *\n",
            &["WhiteRepertoire", "BlackRepertoire"],
        )?;
        assert_eq!(stands(&club.start(Some("white"), NOON)?), json!([2, 2, ""]));
        assert_eq!(
            stands(&club.start(Some("black"), NOON)?),
            json!([2, 2, "1. e4"])
        );
        // A line stays with its side, and the other side follows after it.
        let training = club.right(&club.start(None, NOON)?, "e2", "e4", NOON)?;
        assert_eq!(stands(&training), json!([3, 4, "1. e4 e5"]));
        let training = club.right(&training, "g1", "f3", NOON)?;
        assert_eq!(stands(&training), json!([2, 4, "1. e4"]));
        let training = club.right(&training, "e7", "e5", NOON)?;
        assert_eq!(stands(&training), json!([1, 4, "1. e4 e5 2. Nf3"]));
        assert_eq!(club.start(Some("white"), NOON)?["left"], 0);

        club.use_as(&["BlackRepertoire"])?;
        assert_eq!(club.start(None, NOON)?["positions"], 2);
        assert_eq!(
            club.start(Some("white"), NOON).unwrap_err().to_string(),
            "This database is no longer used as this repertoire."
        );
        Ok(())
    }

    #[test]
    fn a_game_with_a_color_is_only_trained_from_that_side() -> io::Result<()> {
        let pgn = "1. e4 e5 2. Nf3 *\n\n1. d4 d5 2. c4 *\n\n1. e4 c5 *\n";
        let club = Club::new(pgn, &["WhiteRepertoire", "BlackRepertoire"])?;
        let bytes = fs::read(club.path())?;
        let colors = |change: Value| {
            club.ask(json!({"type":"RepertoireColors","path":club.path(),"change":change}))
        };
        let answer = |white: Value, black: Value| json!({"type":"RepertoireColors","white":white,"black":black});
        let positions =
            |side| Ok::<_, io::Error>(club.start(Some(side), NOON)?["positions"].clone());
        assert_eq!(colors(Value::Null)?, answer(json!([]), json!([])));
        assert_eq!(
            (positions("white")?, positions("black")?),
            (json!(3), json!(2))
        );

        assert_eq!(
            colors(json!({"numbers":[1, 3],"side":"white"}))?,
            answer(json!([1, 3]), json!([]))
        );
        assert_eq!(
            colors(json!({"numbers":[3, 2],"side":"black"}))?,
            answer(json!([1]), json!([2, 3]))
        );
        // White starts with 1. e4 alone, and Black meets 1. e4 and 1. d4.
        assert_eq!(
            (positions("white")?, positions("black")?),
            (json!(2), json!(2))
        );
        let start = club.start(Some("white"), NOON)?;
        assert_eq!(
            club.answer(&start, &squares("d2", "d4"), false, NOON)?["type"],
            "Wrong"
        );
        let black = club.start(Some("black"), NOON)?;
        assert_eq!(black["next"]["line"], "1. d4");
        let training = club.right(&black, "d7", "d5", NOON)?;
        assert_eq!(training["positions"], 4);

        assert_eq!(
            colors(json!({"numbers":[1, 2],"side":null}))?,
            answer(json!([]), json!([3]))
        );
        assert_eq!(positions("white")?, 3);
        club.use_as(&["WhiteRepertoire"])?;
        assert_eq!(club.start(None, NOON)?["positions"], 3);
        assert_eq!(fs::read(club.path())?, bytes);
        Ok(())
    }

    #[test]
    fn marked_mistakes_are_never_right_but_those_of_the_opponent_are_answered() -> io::Result<()> {
        let pgn = "1. e4 (1. f3 $6 e5 2. g4 $4) 1... f6 $2 2. d4 *\n";
        let club = Club::new(pgn, &["WhiteRepertoire"])?;
        let training = club.start(None, NOON)?;
        assert_eq!(training["positions"], 2);
        assert_eq!(
            club.answer(&training, &squares("f2", "f3"), false, NOON)?,
            json!({"type":"Wrong","notation":"1. f3"})
        );
        let training = club.right(&training, "e2", "e4", NOON)?;
        assert_eq!(training["next"]["line"], "1. e4 f6");
        Ok(())
    }

    #[test]
    fn a_database_without_moves_has_nothing_to_train() -> io::Result<()> {
        let club = Club::new("[White \"Ada\"]\n\n*\n", &["WhiteRepertoire"])?;
        assert_eq!(
            club.start(None, NOON)?,
            json!({"positions":0,"left":0,"waiting":0,"next":{"type":"Done","due":null}})
        );
        Ok(())
    }

    #[test]
    fn a_damaged_progress_file_is_named_and_kept() -> io::Result<()> {
        let club = Club::new("1. e4 *\n", &["WhiteRepertoire"])?;
        let training = club.start(None, NOON)?;
        let file = club.0.path().join("repertoire-training.json");
        fs::write(&file, "[")?;
        let expected = format!(
            "Could not read the progress of your repertoire training at {}. Your databases are \
             untouched. Restore the file from a backup, or move it aside to start again.",
            file.display()
        );
        assert_eq!(club.start(None, NOON).unwrap_err().to_string(), expected);
        let answer = club.answer(&training, &squares("e2", "e4"), false, NOON);
        assert_eq!(answer.unwrap_err().to_string(), expected);
        assert_eq!(fs::read(&file)?, b"[");
        Ok(())
    }

    /// A training that asks at most two new positions a day.
    struct TwoADay<'club>(&'club Club);

    impl TwoADay<'_> {
        fn query(&self, now: u64) -> Value {
            let since = now - (now - NOON) % DAY;
            json!({"path":self.0.path(),"side":null,"new":{"limit":2,"since":since},"games":[]})
        }

        fn start(&self, now: u64) -> io::Result<Value> {
            let query: TrainingQuery = serde_json::from_value(self.query(now))?;
            Ok(json!(query.start(self.0.0.path(), now)?)["training"].take())
        }

        fn play(&self, asked: &Value, from: &str, to: &str, now: u64) -> io::Result<Value> {
            let answer: TrainingMove = serde_json::from_value(json!({
                "training":self.query(now),"key":asked["next"]["key"],
                "played":squares(from, to),"missed":false
            }))?;
            Ok(json!(answer.answer(self.0.0.path(), now)?)["answer"].take())
        }

        fn right(&self, asked: &Value, from: &str, to: &str, now: u64) -> io::Result<Value> {
            Ok(self.play(asked, from, to, now)?["training"].take())
        }
    }

    /// The positions left for today, the new ones for later days, and what comes next.
    fn day(training: &Value) -> Value {
        let next = &training["next"];
        json!([
            training["left"],
            training["waiting"],
            next.get("line").or(next.get("due"))
        ])
    }

    const FIVE: &str = "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O *\n";

    #[test]
    fn a_day_asks_only_a_few_new_positions_and_the_next_day_more() -> io::Result<()> {
        let club = Club::new(FIVE, &["WhiteRepertoire"])?;
        let club = TwoADay(&club);
        let training = club.start(NOON)?;
        assert_eq!(day(&training), json!([2, 3, ""]));
        let training = club.right(&training, "e2", "e4", NOON)?;
        assert_eq!(day(&training), json!([1, 3, "1. e4 e5"]));
        // The line does not go on beyond the last one of the day.
        let training = club.right(&training, "g1", "f3", NOON)?;
        assert_eq!(day(&training), json!([0, 3, NOON + 20 * HOUR]));
        assert_eq!(day(&club.start(NOON + DAY - 5 * HOUR)?), day(&training));

        // What comes back is asked beside the new ones and does not count as new again.
        let training = club.start(NOON + DAY)?;
        assert_eq!(day(&training), json!([4, 1, ""]));
        let training = club.right(&training, "e2", "e4", NOON + DAY)?;
        let training = club.right(&training, "g1", "f3", NOON + DAY)?;
        assert_eq!(day(&training), json!([2, 1, "1. e4 e5 2. Nf3 Nc6"]));
        assert_eq!(club.0.start(None, NOON + DAY)?["left"], 3);
        Ok(())
    }

    #[test]
    fn a_missed_new_position_counts_once_and_is_asked_again() -> io::Result<()> {
        let club = Club::new(FIVE, &["WhiteRepertoire"])?;
        let club = TwoADay(&club);
        let first = club.start(NOON)?;
        assert_eq!(club.play(&first, "d2", "d4", NOON)?["type"], "Wrong");
        let training = club.start(NOON)?;
        assert_eq!(day(&training), json!([2, 3, "1. e4 e5"]));
        let training = club.right(&training, "g1", "f3", NOON)?;
        assert_eq!(day(&training), json!([1, 3, ""]));
        let training = club.right(&training, "e2", "e4", NOON + 60)?;
        assert_eq!(day(&training), json!([0, 3, NOON + 20 * HOUR]));
        Ok(())
    }

    #[test]
    fn the_new_positions_of_all_repertoires_count_together() -> io::Result<()> {
        let club = Club::new(FIVE, &["WhiteRepertoire"])?;
        fs::write(
            club.0.path().join(PROGRESS),
            json!({
                "elsewhere":{"streak":1,"due":NOON + DAY,"first":NOON},
                "yesterday":{"streak":1,"due":NOON + DAY,"first":NOON - 1},
                "from an older version":{"streak":1,"due":NOON + DAY}
            })
            .to_string(),
        )?;
        assert_eq!(day(&TwoADay(&club).start(NOON)?), json!([1, 4, ""]));
        Ok(())
    }

    /// Goes through the chosen games while the daily training asks no new position.
    struct Chosen<'club>(&'club Club, &'static [u64]);

    impl Chosen<'_> {
        fn query(&self) -> Value {
            json!({
                "path":self.0.path(),"side":null,"games":self.1,"new":{"limit":0,"since":NOON}
            })
        }

        fn start(&self) -> io::Result<Value> {
            let query: TrainingQuery = serde_json::from_value(self.query())?;
            Ok(json!(query.start(self.0.0.path(), NOON)?)["training"].take())
        }

        fn play(&self, asked: &Value, played: &Value, now: u64) -> io::Result<Value> {
            let answer: TrainingMove = serde_json::from_value(json!({
                "training":self.query(),"key":asked["next"]["key"],"played":played,"missed":false
            }))?;
            Ok(json!(answer.answer(self.0.0.path(), now)?)["answer"].take())
        }

        fn right(&self, asked: &Value, from: &str, to: &str, now: u64) -> io::Result<Value> {
            Ok(self.play(asked, &squares(from, to), now)?["training"].take())
        }
    }

    const THREE_LINES: &str = "1. e4 e5 2. Nf3 *\n\n[White \"Second\"]\n\n1. d4 d5 2. c4 *\n\n\
[White \"Third\"]\n\n1. d4 Nf6 2. Bg5 *\n";

    #[test]
    fn chosen_games_are_gone_through_once_also_when_known() -> io::Result<()> {
        let club = Club::new(THREE_LINES, &["WhiteRepertoire"])?;
        let chosen = Chosen(&club, &[2, 3]);
        let mut known = Vec::new();
        for now in [NOON, NOON + HOUR] {
            let training = chosen.start()?;
            assert_eq!(stands(&training), json!([3, 3, ""]));
            let training = chosen.right(&training, "d2", "d4", now)?;
            assert_eq!(stands(&training), json!([2, 3, "1. d4 d5"]));
            let training = chosen.right(&training, "c2", "c4", now)?;
            assert_eq!(stands(&training), json!([1, 3, "1. d4 Nf6"]));
            let training = chosen.right(&training, "c1", "g5", now)?;
            assert_eq!(
                training,
                json!({"positions":3,"left":0,"waiting":0,"next":{"type":"Done","due":null}})
            );
            known.push(fs::read(club.0.path().join(PROGRESS))?);
        }
        // The second time changed no day.
        assert_eq!(known.first(), known.last());
        assert_eq!(
            stands(&club.start(None, NOON + HOUR)?),
            json!([1, 4, "1. e4 e5"])
        );
        Ok(())
    }

    #[test]
    fn a_miss_in_a_chosen_game_comes_back_in_the_daily_training() -> io::Result<()> {
        let club = Club::new(THREE_LINES, &["WhiteRepertoire"])?;
        let chosen = Chosen(&club, &[1]);
        let training = chosen.start()?;
        let training = chosen.right(&training, "e2", "e4", NOON)?;
        chosen.right(&training, "g1", "f3", NOON)?;
        assert_eq!(club.start(None, NOON)?["left"], 2);

        let training = chosen.start()?;
        assert_eq!(
            chosen.play(&training, &squares("a2", "a3"), NOON)?["type"],
            "Wrong"
        );
        let shown = chosen.play(&training, &Value::Null, NOON)?;
        assert_eq!(stands(&shown["training"]), json!([1, 2, "1. e4 e5"]));
        assert_eq!(club.start(None, NOON)?["left"], 3);
        Ok(())
    }
}
