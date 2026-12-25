//! Navigates and edits the moves of a game.

use std::{mem, ops::Deref};

use shakmaty::{
    Chess, Color, EnPassantMode, Outcome, Position, Role, Square, fen::Fen, uci::UciMove,
};

use crate::comment::Evaluation;
use crate::ending::Ending;
use crate::game::{
    AnnotationSymbol, Game, GameBuilder, Line, MAX_VARIATION_DEPTH, MainLine, Move, MoveError,
    Node, Step, Steps, Tag,
};
use crate::openings::{Opening, opening_at};
use crate::pgn::{escaped_tag_value, validate_comment};
use crate::shapes::{self, Shapes};

/// Each choice plays one move from the start of the game. An empty place is the start.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Place(
    /// Choices in PGN order, one per ply. The line's own move is `0`, followed by the
    /// variations of that move, including variations on their first moves.
    pub Vec<usize>,
);

impl Place {
    fn variation_ply(&self) -> Result<usize, EditVariationError> {
        self.0
            .iter()
            .rposition(|&choice| choice != 0)
            .ok_or(EditVariationError::NoVariation)
    }
}

/// A move in a game and the choices that reach it.
#[derive(Debug)]
pub struct PlacedStep<'game> {
    step: Step<'game>,
    parent: Place,
    choice: usize,
}

impl<'game> PlacedStep<'game> {
    /// The move, its notation, and the position it was played in.
    #[must_use]
    pub fn step(&self) -> &Step<'game> {
        &self.step
    }

    /// The place immediately after this move.
    #[must_use]
    pub fn place(&self) -> Place {
        let mut place = self.parent.clone();
        place.0.push(self.choice);
        place
    }

    /// Walks the lines that replace this move in their PGN order.
    pub fn variations(&self) -> impl Iterator<Item = impl Iterator<Item = PlacedStep<'game>>> {
        self.step
            .variations()
            .zip(variation_choices(self.step.node(), self.choice))
            .map(|(steps, choice)| walk_line(steps, self.parent.clone(), choice))
    }
}

fn walk_line(
    steps: Steps<'_>,
    mut parent: Place,
    mut first_choice: usize,
) -> impl Iterator<Item = PlacedStep<'_>> {
    steps.map(move |step| {
        let choice = mem::take(&mut first_choice);
        let placed = PlacedStep {
            step,
            parent: parent.clone(),
            choice,
        };
        parent.0.push(choice);
        placed
    })
}

/// The square targeted on the board. For castling, use the king's destination when it moves
/// two squares, and the rook's square for other starting arrangements.
#[must_use]
pub fn board_target(chess_move: shakmaty::Move, turn: Color) -> Square {
    if let (Some(from), Some(side)) = (chess_move.from(), chess_move.castling_side()) {
        let target = side.king_to(turn);
        if from.distance(target) == 2 {
            return target;
        }
    }
    chess_move.to()
}

/// The game has no move for at least one choice in the requested place.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NoSuchPlace;

/// Why [`GameEditor::play`] refused a move.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlayError {
    /// No legal move matches the given squares and promotion.
    IllegalMove,
    /// A new variation here would exceed [`MAX_VARIATION_DEPTH`].
    TooDeep,
}

/// Why [`GameEditor::insert_game`] refused a game.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InsertGameError {
    /// The game starts from another position and never reaches the current one.
    NeverMeets,
    /// The game passes a turn, which no played game does.
    NullMove,
    /// A new variation would exceed [`MAX_VARIATION_DEPTH`].
    TooDeep,
}

/// Why promoting or deleting the current variation was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditVariationError {
    /// The current place is at the start or in the main line.
    NoVariation,
    /// Demoting the outer line would exceed [`MAX_VARIATION_DEPTH`].
    TooDeep,
}

/// A judgement of a move, numbered by its PGN annotation glyph.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum MoveSymbol {
    /// A good move (`!`).
    Good = 1,
    /// A mistake (`?`).
    Mistake = 2,
    /// A brilliant move (`!!`).
    Brilliant = 3,
    /// A blunder (`??`).
    Blunder = 4,
    /// An interesting move (`!?`).
    Interesting = 5,
    /// A dubious move (`?!`).
    Dubious = 6,
}

impl MoveSymbol {
    /// The move judgement represented by this glyph, if any.
    #[must_use]
    pub fn from_glyph(glyph: AnnotationSymbol) -> Option<Self> {
        match glyph.0 {
            1 => Some(Self::Good),
            2 => Some(Self::Mistake),
            3 => Some(Self::Brilliant),
            4 => Some(Self::Blunder),
            5 => Some(Self::Interesting),
            6 => Some(Self::Dubious),
            _ => None,
        }
    }
}

/// An assessment of a position, numbered by its PGN annotation glyph.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PositionSymbol {
    /// An equal position.
    Equal = 10,
    /// An unclear position.
    Unclear = 13,
    /// White has a slight advantage.
    WhiteSlight = 14,
    /// Black has a slight advantage.
    BlackSlight = 15,
    /// White has a clear advantage.
    WhiteClear = 16,
    /// Black has a clear advantage.
    BlackClear = 17,
    /// White has a decisive advantage.
    WhiteDecisive = 18,
    /// Black has a decisive advantage.
    BlackDecisive = 19,
}

impl PositionSymbol {
    /// The position assessment represented by this glyph, if any.
    #[must_use]
    pub fn from_glyph(glyph: AnnotationSymbol) -> Option<Self> {
        match glyph.0 {
            10 => Some(Self::Equal),
            13 => Some(Self::Unclear),
            14 => Some(Self::WhiteSlight),
            15 => Some(Self::BlackSlight),
            16 => Some(Self::WhiteClear),
            17 => Some(Self::BlackClear),
            18 => Some(Self::WhiteDecisive),
            19 => Some(Self::BlackDecisive),
            _ => None,
        }
    }
}

/// Why the editor refused to change a comment, its shapes, or a symbol.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnnotationError {
    /// There is no move to annotate at the start of the game.
    NoMove,
    /// The comment cannot be written as PGN.
    InvalidComment,
}

/// A game tag that can be edited independently of the position and result.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditableTag {
    /// The event name.
    Event,
    /// The playing site.
    Site,
    /// The PGN date.
    Date,
    /// The round of the event.
    Round,
    /// The player with the white pieces.
    White,
    /// The player with the black pieces.
    Black,
}

impl EditableTag {
    const NAMES: [&str; 6] = ["Event", "Site", "Date", "Round", "White", "Black"];
}

/// Why the editor refused a tag change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TagError {
    /// The trimmed value contains a line break.
    LineBreak,
    /// The value is not a PGN date.
    InvalidDate,
    /// The PGN writer cannot represent the value in a tag line.
    UnwritableValue,
    /// The new first tag would occur twice, splitting the game on import.
    RepeatedFirstTag,
}

fn check_first_tag<'a>(mut tags: impl Iterator<Item = &'a Tag>) -> Result<(), TagError> {
    if let Some(first) = tags.next()
        && tags.any(|tag| tag.name == first.name)
    {
        return Err(TagError::RepeatedFirstTag);
    }
    Ok(())
}

fn date_part(part: Option<&str>, unknown: &str, minimum: &str, maximum: &str) -> bool {
    part.is_some_and(|part| {
        part == unknown
            || (part.len() == unknown.len()
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && (minimum..=maximum).contains(&part))
    })
}

fn replace_tag(tags: &mut Vec<Tag>, name: &str, value: &str, later_names: &[&str]) {
    let index = tags
        .iter()
        .position(|tag| tag.name == name)
        .or_else(|| {
            tags.iter()
                .position(|tag| later_names.contains(&tag.name.as_str()))
        })
        .unwrap_or_else(|| {
            tags.iter()
                .rposition(|tag| EditableTag::NAMES.contains(&tag.name.as_str()))
                .map_or(0, |last| last + 1)
        });
    tags.retain(|tag| tag.name != name);
    tags.insert(
        index,
        Tag {
            name: name.to_owned(),
            value: value.to_owned(),
        },
    );
}

#[derive(Clone, Debug)]
struct EditorState {
    game: Game,
    place: Place,
    position: Chess,
    marked: Vec<MarkedMistake>,
}

/// What [`GameEditor::mark_mistake`] added to a game.
#[derive(Clone, Debug)]
struct MarkedMistake {
    /// The main line up to the marked move, because another line can have the same move there.
    moves: Vec<Move>,
    /// Absent if the move already had a judgement.
    symbol: Option<MoveSymbol>,
    better: Vec<shakmaty::Move>,
    /// How many moves of the better line the game already had.
    known: usize,
    evaluation: Option<Evaluation>,
}

/// Owns a game, the current place, and the changes that can be undone or redone.
#[derive(Debug)]
pub struct GameEditor {
    current: EditorState,
    edit_revision: usize,
    previous: Vec<EditorState>,
    undone: Vec<EditorState>,
}

impl GameEditor {
    /// Opens the game at its start position.
    #[must_use]
    pub fn new(game: Game) -> Self {
        Self {
            current: EditorState::at_start(game),
            edit_revision: 0,
            previous: Vec::new(),
            undone: Vec::new(),
        }
    }

    /// Opens the game at its start position in the place of an editor that is lost. The count of
    /// the changes goes on, so it never names two different states of the game.
    #[must_use]
    pub fn counting_from(game: Game, edit_revision: usize) -> Self {
        Self {
            edit_revision,
            ..Self::new(game)
        }
    }

    /// Counts changes to the game, including undo and redo, independently of navigation.
    #[must_use]
    pub fn edit_revision(&self) -> usize {
        self.edit_revision
    }

    /// Whether a change is available to undo.
    #[must_use]
    pub fn can_undo(&self) -> bool {
        !self.previous.is_empty()
    }

    /// Whether an undone change is available to redo.
    #[must_use]
    pub fn can_redo(&self) -> bool {
        !self.undone.is_empty()
    }

    /// Restores the game and place before the last change. Returns whether a state was restored.
    pub fn undo(&mut self) -> bool {
        let Some(previous) = self.previous.pop() else {
            return false;
        };
        self.undone.push(mem::replace(&mut self.current, previous));
        self.edit_revision = self.edit_revision.strict_add(1);
        true
    }

    /// Undoes the last change as if nobody had made it. Its count goes back too, and there is
    /// nothing to redo. Returns whether a state was restored.
    pub fn forget_last_change(&mut self) -> bool {
        let Some(previous) = self.previous.pop() else {
            return false;
        };
        self.current = previous;
        self.edit_revision = self.edit_revision.strict_sub(1);
        true
    }

    /// Restores the game and place saved by undo. Returns whether a state was restored.
    pub fn redo(&mut self) -> bool {
        let Some(undone) = self.undone.pop() else {
            return false;
        };
        self.previous.push(mem::replace(&mut self.current, undone));
        self.edit_revision = self.edit_revision.strict_add(1);
        true
    }

    /// Whether the current move belongs to a variation.
    #[must_use]
    pub fn in_variation(&self) -> bool {
        self.current.place.variation_ply().is_ok()
    }

    /// Whether the current line continues after this place.
    #[must_use]
    pub fn has_next_move(&self) -> bool {
        let MainLine::Moves(line) = self.current.game.main_line() else {
            return false;
        };
        Continuation::at(line, &self.current.place.0, |_| {})
            .is_ok_and(|next| next.line.nodes().nth(next.index).is_some())
    }

    /// The game as it stands, including all edits.
    #[must_use]
    pub fn game(&self) -> &Game {
        &self.current.game
    }

    /// Takes the game out of the editor.
    #[must_use]
    pub fn into_game(self) -> Game {
        self.current.game
    }

    /// The position after the moves in the current place.
    #[must_use]
    pub fn position(&self) -> &Chess {
        &self.current.position
    }

    /// The current place in the game.
    #[must_use]
    pub fn place(&self) -> &Place {
        &self.current.place
    }

    /// The played moves from the game's starting position to the current place.
    #[must_use]
    pub fn moves_to_place(&self) -> Vec<Move> {
        let mut moves = Vec::with_capacity(self.place().0.len());
        if let MainLine::Moves(line) = self.game().main_line() {
            // The editor only stores a place after it has successfully walked that path.
            let _continuation =
                Continuation::at(line, &self.place().0, |node| moves.push(node.played()));
        }
        moves
    }

    /// A new game with these tags that begins with the moves to the current place. It also takes
    /// over the tags that explain the start position, and neither comments nor variations.
    pub fn branch_off(&self, mut tags: Vec<Tag>) -> Result<Game, MoveError> {
        let setup = |tag: &&Tag| matches!(tag.name.as_str(), "Variant" | "SetUp" | "FEN");
        tags.extend(self.game().tags().iter().filter(setup).cloned());
        let mut game = GameBuilder::new(tags, self.game().start_position().clone());
        for played in self.moves_to_place() {
            game.append_move(played)?;
        }
        Ok(game.finish(Outcome::Unknown))
    }

    /// Why the game is over at the current place, if the rules end it there.
    #[must_use]
    pub fn ending(&self) -> Option<Ending> {
        Ending::after(self.game().start_position(), &self.moves_to_place())
    }

    /// The opening of the current position, or else of the last named position on the way to it.
    #[must_use]
    pub fn opening(&self) -> Option<Opening> {
        let mut position = self.game().start_position().clone();
        let mut opening = opening_at(&position);
        if let MainLine::Moves(line) = self.game().main_line() {
            // The editor only stores a place after it has successfully walked that path.
            let _continuation = Continuation::at(line, &self.place().0, |node| {
                node.replay(&mut position);
                opening = opening_at(&position).or(opening);
            });
        }
        opening
    }

    /// Walks the main line from the start. Each move gives its place and nested variations.
    pub fn walk(&self) -> impl Iterator<Item = PlacedStep<'_>> {
        walk_line(self.current.game.steps(), Place::default(), 0)
    }

    /// Goes back one move. Returns whether the place changed.
    pub fn back(&mut self) -> bool {
        let Some((_, previous)) = self.current.place.0.split_last() else {
            return false;
        };
        self.go_to(Place(previous.to_vec())).is_ok()
    }

    /// Goes forward one move along the current line. Returns whether the place changed.
    pub fn forward(&mut self) -> bool {
        let mut place = self.current.place.clone();
        place.0.push(0);
        self.go_to(place).is_ok()
    }

    /// Goes to a place. A refusal leaves the editor unchanged.
    pub fn go_to(&mut self, place: Place) -> Result<(), NoSuchPlace> {
        let mut position = self.current.game.start_position().clone();
        if !place.0.is_empty() {
            let MainLine::Moves(line) = self.current.game.main_line() else {
                return Err(NoSuchPlace);
            };
            Continuation::at(line, &place.0, |node| node.replay(&mut position))?;
        }
        self.current.place = place;
        self.current.position = position;
        Ok(())
    }

    /// Plays a legal move and advances to it. Castling accepts a king move of two squares to
    /// its castled square or a king move onto its rook. A refusal leaves the editor unchanged.
    pub fn play(
        &mut self,
        from: Square,
        to: Square,
        promotion: Option<Role>,
    ) -> Result<(), PlayError> {
        let chess_move = self
            .current
            .position
            .legal_moves()
            .into_iter()
            .find(|candidate| {
                candidate.from() == Some(from)
                    && candidate.promotion() == promotion
                    && (candidate.to() == to
                        || board_target(*candidate, self.current.position.turn()) == to)
            })
            .ok_or(PlayError::IllegalMove)?;

        self.change(|state| state.play(chess_move))
    }

    /// Adds a line from the current place as one undoable edit, keeping the board at that place.
    /// Returns false if every move already exists. A refusal leaves the game and history intact.
    pub fn add_variation(&mut self, moves: &[UciMove]) -> Result<bool, PlayError> {
        let mut next = self.current.clone();
        for coordinates in moves {
            let chess_move = coordinates
                .to_move(&next.position)
                .map_err(|_| PlayError::IllegalMove)?;
            next.play(chess_move)?;
        }
        next.place.clone_from(&self.current.place);
        next.position.clone_from(&self.current.position);
        Ok(self.replace_state(next))
    }

    /// Adds the main line of another game as one undoable edit, keeping the board at its place.
    /// The moves go on from the current position if the game reaches it, and otherwise from the
    /// start that both games share. A comment after the last move cites the game. Returns the
    /// place that the first new move follows, or nothing if every move already exists. A refusal
    /// leaves the game and history intact.
    pub fn insert_game(&mut self, inserted: &Game) -> Result<Option<Place>, InsertGameError> {
        let mut next = self.current.clone();
        let reached = inserted
            .steps()
            .position(|step| *step.position_before() == next.position);
        if reached.is_none() {
            if inserted.start_position() != self.game().start_position() {
                return Err(InsertGameError::NeverMeets);
            }
            next.place = Place::default();
            next.position = inserted.start_position().clone();
        }
        let mut origin = None;
        for step in inserted.steps().skip(reached.unwrap_or_default()) {
            let Move::Legal(chess_move) = step.node().played() else {
                return Err(InsertGameError::NullMove);
            };
            if origin.is_none() && next.choice_of(&next.place, chess_move).is_none() {
                origin = Some(next.place.clone());
            }
            next.play(chess_move)
                .map_err(|_| InsertGameError::TooDeep)?;
        }
        if origin.is_none() {
            return Ok(None);
        }
        let citation = inserted.citation();
        if !citation.is_empty()
            && let Ok(last) = EditorState::node_at(&mut next.game, &next.place)
        {
            last.comments_after.push(citation);
        }
        next.place.clone_from(&self.current.place);
        next.position.clone_from(&self.current.position);
        self.replace_state(next);
        Ok(origin)
    }

    /// Names another game in a comment of its own at the current place. Returns whether that is
    /// new there.
    pub fn cite_game(&mut self, cited: &Game) -> bool {
        let citation = cited.citation();
        self.change(|state| match state.comments_here() {
            Ok(comments) if !comments.contains(&citation) => {
                comments.push(citation);
                true
            }
            _ => false,
        })
    }

    /// Starts a new line from a legal position with standard castling rules. Clears the moves
    /// and annotations and resets the result. Undo restores the game and its previous place.
    pub fn set_start_position(&mut self, position: Chess) -> Result<(), TagError> {
        let mut tags: Vec<_> = self
            .game()
            .tags()
            .iter()
            .filter(|tag| !matches!(tag.name.as_str(), "SetUp" | "FEN"))
            .cloned()
            .collect();
        if self.game().tag("Result").is_some() {
            replace_tag(&mut tags, "Result", "*", &[]);
        }
        check_first_tag(tags.iter())?;
        let fen = Fen::from_position(&position, EnPassantMode::Always);
        if fen != Fen::default() {
            tags.push(Tag {
                name: "SetUp".to_owned(),
                value: "1".to_owned(),
            });
            tags.push(Tag {
                name: "FEN".to_owned(),
                value: fen.to_string(),
            });
        }
        let game = GameBuilder::new(tags, position).finish(Outcome::Unknown);
        self.change(|state| *state = EditorState::at_start(game));
        Ok(())
    }

    /// The text and distinct shapes in the comments at the current place.
    #[must_use]
    pub fn comment(&self) -> (String, Shapes) {
        let comments = match self.game().main_line() {
            MainLine::Empty { comments } => comments,
            MainLine::Moves(line) if self.place().0.is_empty() => line.first.comments_before(),
            MainLine::Moves(line) => Continuation::last_played(line, self.place())
                .and_then(|(line, index)| line.nodes().nth(index))
                .map_or(&[][..], Node::comments_after),
        };
        split_comments(comments)
    }

    /// Replaces the text at the current place and adds any shapes in the new text.
    pub fn set_comment(&mut self, text: &str) -> Result<(), AnnotationError> {
        let text = text.trim();
        validate_comment(text).map_err(|_| AnnotationError::InvalidComment)?;
        self.change(|state| {
            state.edit_comment(|_, mut shapes| {
                let (text, additions) = shapes::split(text);
                add_shapes(&mut shapes, &additions);
                shapes::join(&text, &shapes)
            })
        })
    }

    /// Replaces the visible notation text of a move, preserving recorded data and the cursor.
    pub fn set_move_comment_at(
        &mut self,
        place: &Place,
        text: &str,
    ) -> Result<(), AnnotationError> {
        self.edit_move_comment(place, text, false, None)
    }

    /// Replaces the text immediately before a move without changing the selected position.
    pub fn set_comment_before_at(
        &mut self,
        place: &Place,
        text: &str,
    ) -> Result<(), AnnotationError> {
        self.edit_move_comment(place, text, true, None)
    }

    /// Replaces a single displayed comment or, without an index, the whole side.
    /// Index zero also starts the first visible comment. An empty path is valid
    /// only for an opening comment in a game without moves.
    pub fn edit_move_comment(
        &mut self,
        place: &Place,
        text: &str,
        before: bool,
        index: Option<usize>,
    ) -> Result<(), AnnotationError> {
        let text = text.trim();
        validate_comment(text).map_err(|_| AnnotationError::InvalidComment)?;
        // The inline field cannot display commands, so a paste must not change hidden data.
        if crate::comment::MoveReadings::default().read_comment(text) != text {
            return Err(AnnotationError::InvalidComment);
        }
        self.change(|state| {
            let comments = if place.0.is_empty() && before && index.is_some() {
                let MainLine::Empty { comments } = &mut state.game.main_line else {
                    return Err(AnnotationError::NoMove);
                };
                comments
            } else {
                let node = EditorState::node_at(&mut state.game, place)?;
                if before {
                    &mut node.comments_before
                } else {
                    &mut node.comments_after
                }
            };
            let range = if let Some(index) = index {
                match crate::comment::MoveReadings::default()
                    .visible_comments(comments)
                    .nth(index)
                {
                    Some((slot, _)) => slot..slot + 1,
                    None if index == 0 => comments.len()..comments.len(),
                    None => return Err(AnnotationError::InvalidComment),
                }
            } else {
                0..comments.len()
            };
            let comment = crate::comment::with_recorded_commands(text, &comments[range.clone()]);
            validate_comment(&crate::comment::movetext(&comment, before))
                .map_err(|_| AnnotationError::InvalidComment)?;
            comments.splice(range, (!comment.is_empty()).then_some(comment));
            Ok(())
        })
    }

    /// Sets both times after a move in one undo step. An empty field clears that reading.
    pub fn set_move_times_at(
        &mut self,
        place: &Place,
        clock: &str,
        elapsed: &str,
    ) -> Result<(), AnnotationError> {
        let mut next = self.current.clone();
        let comments = &mut EditorState::node_at(&mut next.game, place)?.comments_after;
        for (name, time) in [("clk", clock), ("emt", elapsed)] {
            crate::comment::set_time(comments, name, time.trim())
                .ok_or(AnnotationError::InvalidComment)?;
        }
        for comment in comments {
            validate_comment(&crate::comment::movetext(comment, false))
                .map_err(|_| AnnotationError::InvalidComment)?;
        }
        self.replace_state(next);
        Ok(())
    }

    /// Marks a move of the main line as a novelty and tells about it in a comment of its own, in
    /// one undo step. What the move already has stays. `ply` counts the moves before it.
    pub fn mark_novelty(&mut self, ply: usize, comment: &str) -> Result<(), AnnotationError> {
        let comment = comment.trim();
        validate_comment(comment).map_err(|_| AnnotationError::InvalidComment)?;
        self.change(|state| {
            let MainLine::Moves(line) = &mut state.game.main_line else {
                return Err(AnnotationError::NoMove);
            };
            let node = line.nodes_mut().nth(ply).ok_or(AnnotationError::NoMove)?;
            if !node.annotation_symbols.contains(&AnnotationSymbol::NOVELTY) {
                node.annotation_symbols.push(AnnotationSymbol::NOVELTY);
            }
            if !node.comments_after.iter().any(|earlier| earlier == comment) {
                node.comments_after.push(comment.to_owned());
            }
            Ok(())
        })
    }

    /// Judges a move of the main line and adds the better line beside it, whose first move gets
    /// the evaluation, in one undo step. A judgement that the move already has stays. `ply`
    /// counts the moves before it. A refusal leaves the game unchanged.
    pub fn mark_mistake(
        &mut self,
        ply: usize,
        symbol: MoveSymbol,
        better: &[UciMove],
        evaluation: Option<Evaluation>,
    ) -> Result<(), PlayError> {
        let refused = |_| PlayError::IllegalMove;
        let mut before = Self::new(self.game().clone());
        before
            .go_to(Place(vec![0; ply]))
            .map_err(|NoSuchPlace| PlayError::IllegalMove)?;
        let mut next = before.current;
        next.marked.clone_from(&self.current.marked);
        let played = Place(vec![0; ply + 1]);
        let node = EditorState::node_at(&mut next.game, &played).map_err(refused)?;
        let judged = |&glyph: &AnnotationSymbol| MoveSymbol::from_glyph(glyph).is_some();
        let unjudged = !node.annotation_symbols.iter().any(judged);
        let mut marked = MarkedMistake {
            moves: next.main_line_start(ply + 1),
            symbol: unjudged.then_some(symbol),
            better: Vec::new(),
            known: 0,
            evaluation,
        };
        if marked.symbol.is_some() {
            next.set_move_symbol(&played, marked.symbol)
                .map_err(refused)?;
        }
        for (index, coordinates) in better.iter().enumerate() {
            let chess_move = coordinates
                .to_move(&next.position)
                .map_err(|_| PlayError::IllegalMove)?;
            if next.choice_of(&next.place, chess_move).is_some() {
                marked.known += 1;
            }
            next.play(chess_move)?;
            marked.better.push(chess_move);
            if index == 0
                && let Some(evaluation) = evaluation
            {
                let first = EditorState::node_at(&mut next.game, &next.place).map_err(refused)?;
                crate::comment::set_evaluation(&mut first.comments_after, evaluation);
            }
        }
        next.marked.push(marked);
        next.place.clone_from(&self.current.place);
        next.position.clone_from(&self.current.position);
        self.replace_state(next);
        Ok(())
    }

    /// Takes back what [`Self::mark_mistake`] added since the game was opened, in one undo step.
    /// A judgement that was changed stays, and so do the moves of a better line up to the last
    /// one that got a comment, a symbol, a variation or a continuation.
    pub fn take_back_mistakes(&mut self) {
        self.change(|state| {
            for marked in mem::take(&mut state.marked) {
                state.take_back(&marked);
            }
        });
    }

    /// Makes several changes one undo step. The first refusal leaves the game unchanged.
    pub fn in_one_step<E>(
        &mut self,
        changes: impl FnOnce(&mut Self) -> Result<(), E>,
    ) -> Result<(), E> {
        let mut inner = Self {
            current: self.current.clone(),
            previous: Vec::new(),
            undone: Vec::new(),
            edit_revision: 0,
        };
        changes(&mut inner)?;
        self.replace_state(inner.current);
        Ok(())
    }

    /// Records the evaluation after each move of the main line, in order, in one undo step.
    /// A move without a new evaluation keeps what it has.
    pub fn record_evaluations(&mut self, evaluations: &[Option<Evaluation>]) {
        self.change(|state| {
            if let MainLine::Moves(line) = &mut state.game.main_line {
                for (node, evaluation) in line.nodes_mut().zip(evaluations) {
                    if let Some(evaluation) = *evaluation {
                        crate::comment::set_evaluation(&mut node.comments_after, evaluation);
                    }
                }
            }
        });
    }

    /// Replaces the shapes at the current place and keeps its comment text.
    pub fn set_shapes(&mut self, shapes: &Shapes) -> Result<(), AnnotationError> {
        self.change(|state| state.edit_comment(|text, _| shapes::join(&text, shapes)))
    }

    /// Sets a game tag at its existing line or inserts it in PGN roster order.
    /// Empty text removes every copy. A refusal leaves the game and its history unchanged.
    pub fn set_tag(&mut self, tag: EditableTag, text: &str) -> Result<(), TagError> {
        let text = text.trim();
        let order = tag as usize;
        let name = EditableTag::NAMES[order];
        if text.is_empty() {
            let tags = self.game().tags();
            if tags.first().is_some_and(|first| first.name == name) {
                check_first_tag(tags.iter().filter(|tag| tag.name != name))?;
            }
            self.change(|state| state.game.tags.retain(|tag| tag.name != name));
            return Ok(());
        }
        if text.contains(['\n', '\r']) {
            return Err(TagError::LineBreak);
        }
        if tag == EditableTag::Date {
            let mut parts = text.split('.');
            if !date_part(parts.next(), "????", "0000", "9999")
                || !date_part(parts.next(), "??", "01", "12")
                || !date_part(parts.next(), "??", "01", "31")
                || parts.next().is_some()
            {
                return Err(TagError::InvalidDate);
            }
        }
        escaped_tag_value(name, text).map_err(|_| TagError::UnwritableValue)?;
        self.change(|state| {
            replace_tag(
                &mut state.game.tags,
                name,
                text,
                &EditableTag::NAMES[order + 1..],
            );
        });
        Ok(())
    }

    /// Sets the result tag and the marker ending the move text in a single edit.
    pub fn set_result(&mut self, result: Outcome) {
        self.change(|state| {
            replace_tag(&mut state.game.tags, "Result", &result.to_string(), &[]);
            state.game.result = result;
        });
    }

    /// Replaces all move judgements at the current move, keeping the other glyphs in order.
    pub fn set_move_symbol(&mut self, symbol: Option<MoveSymbol>) -> Result<(), AnnotationError> {
        self.set_move_symbol_at(&self.current.place.clone(), symbol)
    }

    /// Replaces the judgement of the specified move without selecting it.
    pub fn set_move_symbol_at(
        &mut self,
        place: &Place,
        symbol: Option<MoveSymbol>,
    ) -> Result<(), AnnotationError> {
        self.change(|state| state.set_move_symbol(place, symbol))
    }

    /// Replaces all position assessments at the current move, keeping the other glyphs in order.
    pub fn set_position_symbol(
        &mut self,
        symbol: Option<PositionSymbol>,
    ) -> Result<(), AnnotationError> {
        self.set_position_symbol_at(&self.current.place.clone(), symbol)
    }

    /// Replaces the assessment after the specified move without selecting it.
    pub fn set_position_symbol_at(
        &mut self,
        place: &Place,
        symbol: Option<PositionSymbol>,
    ) -> Result<(), AnnotationError> {
        self.change(|state| state.set_position_symbol(place, symbol))
    }

    /// Promotes the current variation one level and stays on the same move.
    pub fn promote(&mut self) -> Result<(), EditVariationError> {
        self.promote_at(&self.current.place.clone())
    }

    /// Promotes the variation containing the specified move and keeps the selected move.
    pub fn promote_at(&mut self, place: &Place) -> Result<(), EditVariationError> {
        self.change(|state| state.promote(place))
    }

    /// Deletes the current variation and returns to the position before its first move.
    pub fn delete_variation(&mut self) -> Result<(), EditVariationError> {
        self.delete_variation_at(&self.current.place.clone())
    }

    /// Deletes the specified variation. A selection inside it returns to its parent position.
    pub fn delete_variation_at(&mut self, place: &Place) -> Result<(), EditVariationError> {
        self.change(|state| state.delete_variation(place))
    }

    /// Deletes every continuation after the current place.
    pub fn delete_rest(&mut self) {
        let _deleted = self.delete_rest_at(&self.current.place.clone());
    }

    /// Removes the continuations after a place, returning there if the selection is removed.
    pub fn delete_rest_at(&mut self, place: &Place) -> Result<(), NoSuchPlace> {
        self.change(|state| state.delete_rest(place))
    }

    fn change<T>(&mut self, change: impl FnOnce(&mut EditorState) -> T) -> T {
        let mut next = self.current.clone();
        let result = change(&mut next);
        self.replace_state(next);
        result
    }

    fn replace_state(&mut self, next: EditorState) -> bool {
        let before = mem::replace(&mut self.current, next);
        // Playing a move already in the game advances the place and preserves both histories.
        let changed = self.current.game != before.game;
        if changed {
            self.edit_revision = self.edit_revision.strict_add(1);
            self.previous.push(before);
            self.undone.clear();
        }
        changed
    }
}

impl EditorState {
    fn at_start(game: Game) -> Self {
        Self {
            position: game.start_position().clone(),
            game,
            place: Place::default(),
            marked: Vec::new(),
        }
    }

    /// The choice that plays this move from a place, if the game has it there.
    fn choice_of(&self, place: &Place, chess_move: shakmaty::Move) -> Option<usize> {
        let MainLine::Moves(line) = &self.game.main_line else {
            return None;
        };
        let next = Continuation::at(line, &place.0, |_| {}).ok()?;
        next.choice_of(chess_move).ok()
    }

    fn main_line_start(&self, length: usize) -> Vec<Move> {
        match &self.game.main_line {
            MainLine::Empty { .. } => Vec::new(),
            MainLine::Moves(line) => line.nodes().take(length).map(Node::played).collect(),
        }
    }

    fn take_back(&mut self, marked: &MarkedMistake) {
        if self.main_line_start(marked.moves.len()) != marked.moves {
            return;
        }
        let ply = marked.moves.len() - 1;
        if let Some(symbol) = marked.symbol
            && let Ok(node) = Self::node_at(&mut self.game, &Place(vec![0; ply + 1]))
        {
            node.annotation_symbols
                .retain(|&glyph| glyph != AnnotationSymbol(symbol as u8));
        }
        let mut last = Place(vec![0; ply]);
        for &chess_move in &marked.better {
            let Some(choice) = self.choice_of(&last, chess_move) else {
                break;
            };
            last.0.push(choice);
        }
        while last.0.len() > ply + marked.known {
            let mut comments = Vec::new();
            if last.0.len() == ply + 1
                && let Some(evaluation) = marked.evaluation
            {
                crate::comment::set_evaluation(&mut comments, evaluation);
            }
            if !self.ends_untouched(&last, &comments) {
                return;
            }
            let starts_variation = last.0.last() != Some(&0);
            let parent = Place(last.0[..last.0.len() - 1].to_vec());
            let removed = if starts_variation {
                self.delete_variation(&last).is_ok()
            } else {
                self.delete_rest(&parent).is_ok()
            };
            if !removed {
                return;
            }
            last = parent;
        }
    }

    /// Whether the move at this place ends its line and has nothing but these comments after it.
    fn ends_untouched(&self, place: &Place, comments: &[String]) -> bool {
        let MainLine::Moves(line) = &self.game.main_line else {
            return false;
        };
        Continuation::last_played(line, place).is_some_and(|(line, index)| {
            let mut nodes = line.nodes().skip(index);
            nodes.next().is_some_and(|node| {
                node.annotation_symbols.is_empty()
                    && node.comments_before.is_empty()
                    && node.comments_after == comments
                    && node.variations.is_empty()
            }) && nodes.next().is_none()
        })
    }

    fn play(&mut self, chess_move: shakmaty::Move) -> Result<(), PlayError> {
        let choice = match &mut self.game.main_line {
            MainLine::Empty { comments } => {
                let node = Node::legal(chess_move, mem::take(comments));
                self.game.main_line = MainLine::Moves(Line::new(node));
                0
            }
            MainLine::Moves(line) => {
                let next = Continuation::at(line, &self.place.0, |_| {})
                    .map_err(|NoSuchPlace| PlayError::IllegalMove)?;
                let existing = next.choice_of(chess_move);
                if existing.is_err() {
                    let Continuation { line, index, depth } = next;
                    let node = Node::legal(chess_move, Vec::new());
                    if let Some(replaced) = line.nodes_mut().nth(index) {
                        if depth == MAX_VARIATION_DEPTH {
                            return Err(PlayError::TooDeep);
                        }
                        replaced.variations.push(Line::new(node));
                    } else {
                        line.push(node);
                    }
                }
                existing.unwrap_or_else(|choices| choices)
            }
        };

        self.place.0.push(choice);
        self.position.play_unchecked(chess_move);
        Ok(())
    }

    /// The comments at the current place.
    fn comments_here(&mut self) -> Result<&mut Vec<String>, AnnotationError> {
        if !self.place.0.is_empty() {
            return Ok(&mut Self::node_at(&mut self.game, &self.place)?.comments_after);
        }
        Ok(match &mut self.game.main_line {
            MainLine::Empty { comments } => comments,
            MainLine::Moves(line) => &mut line.first.comments_before,
        })
    }

    fn edit_comment(
        &mut self,
        edit: impl FnOnce(String, Shapes) -> String,
    ) -> Result<(), AnnotationError> {
        let comments = self.comments_here()?;
        let (text, shapes) = split_comments(comments);
        let comment = edit(text, shapes);
        validate_comment(&comment).map_err(|_| AnnotationError::InvalidComment)?;
        comments.clear();
        if !comment.is_empty() {
            comments.push(comment);
        }
        Ok(())
    }

    fn set_move_symbol(
        &mut self,
        place: &Place,
        symbol: Option<MoveSymbol>,
    ) -> Result<(), AnnotationError> {
        let glyphs = &mut Self::node_at(&mut self.game, place)?.annotation_symbols;
        glyphs.retain(|&glyph| MoveSymbol::from_glyph(glyph).is_none());
        if let Some(symbol) = symbol {
            glyphs.insert(0, AnnotationSymbol(symbol as u8));
        }
        Ok(())
    }

    fn set_position_symbol(
        &mut self,
        place: &Place,
        symbol: Option<PositionSymbol>,
    ) -> Result<(), AnnotationError> {
        let glyphs = &mut Self::node_at(&mut self.game, place)?.annotation_symbols;
        glyphs.retain(|&glyph| PositionSymbol::from_glyph(glyph).is_none());
        if let Some(symbol) = symbol {
            let after_moves = glyphs
                .iter()
                .rposition(|&glyph| MoveSymbol::from_glyph(glyph).is_some())
                .map_or(0, |last_move| last_move + 1);
            glyphs.insert(after_moves, AnnotationSymbol(symbol as u8));
        }
        Ok(())
    }

    fn node_at<'game>(
        game: &'game mut Game,
        place: &Place,
    ) -> Result<&'game mut Node, AnnotationError> {
        let MainLine::Moves(line) = &mut game.main_line else {
            return Err(AnnotationError::NoMove);
        };
        Continuation::last_played(line, place)
            .and_then(|(line, index)| line.nodes_mut().nth(index))
            .ok_or(AnnotationError::NoMove)
    }

    fn promote(&mut self, target: &Place) -> Result<(), EditVariationError> {
        let ply = target.variation_ply()?;
        let (outer, slot, outer_choice) =
            Continuation::outer(&mut self.game.main_line, target, ply, |_| {})?;
        // The replaced move's alternatives stay at this ply. Only later moves and their
        // variations gain a level of nesting.
        if outer.line.rest[outer.index..]
            .iter()
            .any(|node| reaches_depth_limit(node, outer.depth))
        {
            return Err(EditVariationError::TooDeep);
        }

        let old_rest = outer.line.rest.split_off(outer.index);
        let replaced = outer.line.last_mut();
        let mut alternatives = mem::take(&mut replaced.variations);
        let promoted = &mut alternatives[slot];
        mem::swap(replaced, &mut promoted.first);
        let new_rest = mem::replace(&mut promoted.rest, old_rest);
        let after_slot = slot + 1;
        alternatives.splice(after_slot..after_slot, mem::take(&mut replaced.variations));
        replaced.variations = alternatives;
        outer.line.rest.extend(new_rest);
        // Flattened choices at this ply keep their numbers except for the two swapped moves.
        if self.place.0.starts_with(&target.0[..ply])
            && let Some(choice) = self.place.0.get_mut(ply)
        {
            if *choice == target.0[ply] {
                *choice = outer_choice;
            } else if *choice == outer_choice {
                *choice = target.0[ply];
            }
        }
        Ok(())
    }

    fn delete_variation(&mut self, target: &Place) -> Result<(), EditVariationError> {
        let ply = target.variation_ply()?;
        let mut position = self.game.start_position().clone();
        let (outer, slot, _) =
            Continuation::outer(&mut self.game.main_line, target, ply, |node| {
                node.replay(&mut position);
            })?;
        let replaced = outer
            .line
            .nodes_mut()
            .nth(outer.index)
            .ok_or(EditVariationError::NoVariation)?;
        let removed = replaced.variations.remove(slot);
        if self.place.0.starts_with(&target.0[..ply])
            && let Some(choice) = self.place.0.get_mut(ply)
            && *choice >= target.0[ply]
        {
            let count = first_move_count(&removed.first);
            if *choice < target.0[ply] + count {
                self.place.0.truncate(ply);
                self.position = position;
            } else {
                *choice -= count;
            }
        }
        Ok(())
    }

    fn delete_rest(&mut self, target: &Place) -> Result<(), NoSuchPlace> {
        let mut position = self.game.start_position().clone();
        let MainLine::Moves(line) = &mut self.game.main_line else {
            return target.0.is_empty().then_some(()).ok_or(NoSuchPlace);
        };
        if target.0.is_empty() {
            self.game.main_line = MainLine::Empty {
                comments: Vec::new(),
            };
        } else {
            let next = Continuation::at(line, &target.0, |node| node.replay(&mut position))?;
            next.line.rest.truncate(next.index - 1);
        }
        if self.place.0.starts_with(&target.0) {
            self.place.clone_from(target);
            self.position = position;
        }
        Ok(())
    }
}

/// The text and distinct shapes in these comments.
#[must_use]
pub fn split_comments(comments: &[String]) -> (String, Shapes) {
    let mut texts = Vec::new();
    let mut shapes = Shapes::default();
    for comment in comments {
        let (text, additions) = shapes::split(comment);
        if !text.is_empty() {
            texts.push(text);
        }
        add_shapes(&mut shapes, &additions);
    }
    (texts.join(" "), shapes)
}

fn add_shapes(shapes: &mut Shapes, additions: &Shapes) {
    for &square in additions.squares() {
        shapes.add_square(square);
    }
    for &arrow in additions.arrows() {
        shapes.add_arrow(arrow);
    }
}

fn reaches_depth_limit(node: &Node, depth: usize) -> bool {
    depth == MAX_VARIATION_DEPTH
        || node.variations.iter().any(|variation| {
            variation
                .nodes()
                .any(|child| reaches_depth_limit(child, depth + 1))
        })
}

trait LineReference: Deref<Target = Line> + Sized {
    fn into_variation(self, index: usize, slot: usize) -> Option<Self>;
}

impl LineReference for &Line {
    fn into_variation(self, index: usize, slot: usize) -> Option<Self> {
        self.nodes().nth(index)?.variations.get(slot)
    }
}

impl LineReference for &mut Line {
    fn into_variation(self, index: usize, slot: usize) -> Option<Self> {
        self.nodes_mut().nth(index)?.variations.get_mut(slot)
    }
}

struct Continuation<L> {
    line: L,
    index: usize,
    depth: usize,
}

impl<'game> Continuation<&'game mut Line> {
    fn outer(
        main: &'game mut MainLine,
        place: &Place,
        ply: usize,
        visit: impl FnMut(&Node),
    ) -> Result<(Self, usize, usize), EditVariationError> {
        let MainLine::Moves(line) = main else {
            return Err(EditVariationError::NoVariation);
        };
        // A forged or obsolete target may still name a real branch but no move on it.
        Continuation::at(&*line, &place.0, |_| {})
            .map_err(|NoSuchPlace| EditVariationError::NoVariation)?;
        let next = Self::at(line, &place.0[..ply], visit)
            .map_err(|NoSuchPlace| EditVariationError::NoVariation)?;
        let mut path = next
            .path_to(place.0[ply])
            .ok_or(EditVariationError::NoVariation)?;
        let (slot, parent_choice) = path.pop().ok_or(EditVariationError::NoVariation)?;
        let outer = next.descend(&path).ok_or(EditVariationError::NoVariation)?;
        Ok((outer, slot, parent_choice))
    }
}

impl<L: LineReference> Continuation<L> {
    fn last_played(line: L, place: &Place) -> Option<(L, usize)> {
        let next = Self::at(line, &place.0, |_| {}).ok()?;
        Some((next.line, next.index.checked_sub(1)?))
    }

    fn at(line: L, choices: &[usize], mut visit: impl FnMut(&Node)) -> Result<Self, NoSuchPlace> {
        let mut next = Self {
            line,
            index: 0,
            depth: 0,
        };
        for &choice in choices {
            let path = next.path_to(choice).ok_or(NoSuchPlace)?;
            next = next.descend(&path).ok_or(NoSuchPlace)?;
            visit(next.line.nodes().nth(next.index).ok_or(NoSuchPlace)?);
            next.index += 1;
        }
        Ok(next)
    }

    fn descend(mut self, path: &[(usize, usize)]) -> Option<Self> {
        for &(slot, _) in path {
            self.line = self.line.into_variation(self.index, slot)?;
            self.index = 0;
            self.depth += 1;
        }
        Some(self)
    }

    fn path_to(&self, choice: usize) -> Option<Vec<(usize, usize)>> {
        self.find(|_, number| number == choice)
    }

    /// The choice that plays this move, or the number of choices if none does.
    fn choice_of(&self, chess_move: shakmaty::Move) -> Result<usize, usize> {
        let mut choice = 0;
        self.find(|node, _| {
            let found = node.played() == Move::Legal(chess_move);
            choice += usize::from(!found);
            found
        })
        .map_or(Err(choice), |_| Ok(choice))
    }

    fn find(&self, mut matches: impl FnMut(&Node, usize) -> bool) -> Option<Vec<(usize, usize)>> {
        let mut path = Vec::new();
        let node = self.line.nodes().nth(self.index)?;
        find_choice(node, &mut matches, 0, &mut path).then_some(path)
    }
}

// A place numbers first moves in PGN order, flattening nested alternatives at the same ply.
// Each step back to the tree records the variation's slot and the choice it replaces.
fn find_choice(
    node: &Node,
    matches: &mut impl FnMut(&Node, usize) -> bool,
    number: usize,
    path: &mut Vec<(usize, usize)>,
) -> bool {
    if matches(node, number) {
        return true;
    }
    for (slot, (variation, choice)) in node
        .variations
        .iter()
        .zip(variation_choices(node, number))
        .enumerate()
    {
        path.push((slot, number));
        if find_choice(&variation.first, matches, choice, path) {
            return true;
        }
        path.pop();
    }
    false
}

fn variation_choices(node: &Node, parent: usize) -> impl Iterator<Item = usize> {
    // All first moves nested under the preceding variation also occupy choices at this ply.
    let offsets = std::iter::once(1).chain(
        node.variations
            .iter()
            .map(|line| first_move_count(&line.first)),
    );
    offsets
        .take(node.variations.len())
        .scan(parent, |choice, offset| {
            *choice += offset;
            Some(*choice)
        })
}

fn first_move_count(node: &Node) -> usize {
    1 + node
        .variations
        .iter()
        .map(|line| first_move_count(&line.first))
        .sum::<usize>()
}

#[cfg(test)]
mod tests {
    use std::io;

    use shakmaty::{Color, Position, Square};

    use crate::game::Move;
    use crate::pgn::{self, Entry};

    use super::{GameEditor, Place, PlacedStep, board_target};

    type WalkedMove = (Vec<usize>, Place, String);

    fn collect_line<'game>(
        line: impl Iterator<Item = PlacedStep<'game>>,
        variations: &mut Vec<usize>,
        moves: &mut Vec<WalkedMove>,
        follower: &mut GameEditor,
    ) {
        for placed in line {
            let place = placed.place();
            follower.go_to(place.clone()).unwrap();
            let Move::Legal(played) = placed.step().node().played() else {
                unreachable!("these fixtures have only legal board moves")
            };
            let after = placed
                .step()
                .position_before()
                .clone()
                .play(played)
                .unwrap();
            assert_eq!(follower.position(), &after);
            assert!(follower.back());
            assert_eq!(follower.position(), placed.step().position_before());
            moves.push((
                variations.clone(),
                place,
                placed.step().notation().to_string(),
            ));
            for (slot, variation) in placed.variations().enumerate() {
                variations.push(slot);
                collect_line(variation, variations, moves, follower);
                variations.pop();
            }
        }
    }

    fn walk_games(source: &[u8]) -> io::Result<Vec<Vec<WalkedMove>>> {
        let mut games = Vec::new();
        pgn::read_games(source, |entry| {
            if let Entry::Game { game, problem, .. } = entry {
                assert_eq!(problem, None);
                let mut follower = GameEditor::new((*game).clone());
                let editor = GameEditor::new(*game);
                let mut moves = Vec::new();
                collect_line(editor.walk(), &mut Vec::new(), &mut moves, &mut follower);
                games.push(moves);
            }
        })?;
        Ok(games)
    }

    #[test]
    fn walks_first_move_variations_with_their_places_and_nesting() -> io::Result<()> {
        let games = walk_games(b"1. e4 (1. d4 (1. c4)) (1. Nf3) *")?;
        assert_eq!(
            games,
            [vec![
                (vec![], Place(vec![0]), "e4".to_owned()),
                (vec![0], Place(vec![1]), "d4".to_owned()),
                (vec![0, 0], Place(vec![2]), "c4".to_owned()),
                (vec![1], Place(vec![3]), "Nf3".to_owned()),
            ]]
        );
        Ok(())
    }

    #[test]
    fn follows_every_walked_place_of_the_clean_games() -> io::Result<()> {
        let games = walk_games(include_bytes!("../../cli/tests/fixtures/clean.pgn"))?;
        assert_eq!(games.iter().map(Vec::len).collect::<Vec<_>>(), [9, 4]);
        Ok(())
    }

    #[test]
    fn castling_targets_the_rook_when_the_king_moves_only_one_square() {
        assert_eq!(
            board_target(
                shakmaty::Move::Castle {
                    king: Square::F1,
                    rook: Square::H1
                },
                Color::White,
            ),
            Square::H1
        );
    }
}
