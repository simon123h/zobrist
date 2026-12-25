//! Finds games by what an annotator added to their moves.

use std::sync::Arc;

use zobrist_core::comment::MoveReadings;
use zobrist_core::game::AnnotationSymbol;
use zobrist_core::shapes::{self, Shapes};

use crate::codec::Annotation;
use crate::{Database, GameSet, OpenError, PgnGameRow, SearchText};

/// Something that an annotator can add to a game.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AnnotationKind {
    /// A comment with text. Recorded times, evaluations, arrows and coloured squares are not text.
    Comment,
    /// A variation.
    Variation,
    /// An arrow or a coloured square.
    Shape,
    /// A move marked as a novelty.
    Novelty,
}

/// What a game must have somewhere in its main line or variations. An empty query asks for
/// nothing.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct AnnotationQuery {
    /// Part of the text of one comment, matched as a [`SearchText`].
    pub text: String,
    /// All of these.
    pub kinds: Vec<AnnotationKind>,
    /// Any of these symbols. An empty list asks for none.
    pub symbols: Vec<AnnotationSymbol>,
}

impl AnnotationQuery {
    /// Drops what this annotation has from the things that a game still lacks.
    fn cross_off(&mut self, annotation: &Annotation<'_>, text: &SearchText) {
        match annotation {
            Annotation::Variation => self.cross_off_kind(AnnotationKind::Variation),
            Annotation::Symbol(symbol) => {
                if *symbol == AnnotationSymbol::NOVELTY {
                    self.cross_off_kind(AnnotationKind::Novelty);
                }
                if self.symbols.contains(symbol) {
                    self.symbols.clear();
                }
            }
            Annotation::Comment(comment) => {
                if self.kinds.contains(&AnnotationKind::Shape)
                    && shapes::split(comment).1 != Shapes::default()
                {
                    self.cross_off_kind(AnnotationKind::Shape);
                }
                if self.kinds.contains(&AnnotationKind::Comment) || !self.text.is_empty() {
                    let shown = MoveReadings::default().read_comment(comment);
                    if !shown.is_empty() {
                        self.cross_off_kind(AnnotationKind::Comment);
                    }
                    if text.is_in(&one_line(&shown)) {
                        self.text.clear();
                    }
                }
            }
        }
    }

    fn cross_off_kind(&mut self, found: AnnotationKind) {
        self.kinds.retain(|kind| *kind != found);
    }
}

/// A PGN file can break the lines of a comment anywhere between two words.
fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Database {
    /// Finds the games with these annotations among those whose row passes the test. The answer
    /// says nothing about other games. The collection keeps the latest answer, so asking again
    /// for the same annotations reads only games that no earlier test let pass.
    pub fn annotated_games(
        &self,
        query: &AnnotationQuery,
        among: impl Fn(&PgnGameRow) -> bool + Sync,
    ) -> Result<Arc<GameSet>, OpenError> {
        let text = SearchText::new(&one_line(&query.text));
        self.matching_games(&self.indexes.annotated, query, among, |games, number| {
            let mut lacking = query.clone();
            games
                .annotated_at(number - 1)?
                .visit_annotations(|annotation| lacking.cross_off(&annotation, &text))?;
            Ok(lacking == AnnotationQuery::default())
        })
    }
}
