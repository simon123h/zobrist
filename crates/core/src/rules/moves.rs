use std::ops::ControlFlow;

use super::board::Piece;
use super::position::ChessPosition;
use super::reach;
use super::square::{Color, Square, Squares};

/// A legal move of a [`ChessPosition`], which is the only thing that makes one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ChessMove {
    piece: Piece,
    from: Square,
    to: Square,
    captured: Option<Piece>,
    kind: Kind,
}

/// What a move does besides going from one square to another.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Kind {
    Plain,
    Promotion(Piece),
    EnPassant,
    Castling,
}

/// The side of the board to which a king castles.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Wing {
    /// Short castling, `O-O`. The king ends on the g-file.
    KingSide,
    /// Long castling, `O-O-O`. The king ends on the c-file.
    QueenSide,
}

impl Wing {
    /// The files on which the king and the rook end.
    const fn files(self) -> (u8, u8) {
        match self {
            Self::KingSide => (6, 5),
            Self::QueenSide => (2, 3),
        }
    }
}

impl ChessMove {
    /// The piece that moves: the king in castling, and the pawn in a promotion.
    #[must_use]
    pub fn piece(self) -> Piece {
        self.piece
    }

    /// The square that the piece leaves.
    #[must_use]
    pub fn from(self) -> Square {
        self.from
    }

    /// The square that the piece reaches. In castling it is the square of the rook, which names
    /// the move in Chess960 as well. [`Self::king_target`] tells where the king ends.
    #[must_use]
    pub fn to(self) -> Square {
        self.to
    }

    /// The kind of piece that is captured.
    #[must_use]
    pub fn captured(self) -> Option<Piece> {
        self.captured
    }

    /// What a pawn becomes on the last rank.
    #[must_use]
    pub fn promotion(self) -> Option<Piece> {
        match self.kind {
            Kind::Promotion(piece) => Some(piece),
            Kind::Plain | Kind::EnPassant | Kind::Castling => None,
        }
    }

    /// Whether a pawn captures another one that has just passed it.
    #[must_use]
    pub fn is_en_passant(self) -> bool {
        self.kind == Kind::EnPassant
    }

    /// The side to which the king castles.
    #[must_use]
    pub fn castling(self) -> Option<Wing> {
        (self.kind == Kind::Castling).then_some(if self.to > self.from {
            Wing::KingSide
        } else {
            Wing::QueenSide
        })
    }

    /// The square where the king ends in castling.
    #[must_use]
    pub fn king_target(self) -> Option<Square> {
        let (king, _) = self.castling()?.files();
        Some(self.from.on_file(king))
    }
}

/// What the attacks on the king leave to the other pieces of its side.
struct Duties {
    /// The squares that end every check, or the whole board without a check.
    answers: Squares,
    /// The pieces that shield the king. They stay on the line between it and the attacker.
    pinned: Squares,
}

const PROMOTIONS: [Piece; 4] = [Piece::Queen, Piece::Rook, Piece::Bishop, Piece::Knight];

impl ChessPosition {
    /// Every legal move. Castling is one move for each rook, and a promotion is one for each of
    /// the four pieces.
    #[must_use]
    pub fn legal_moves(&self) -> Vec<ChessMove> {
        // Few positions of a game have more.
        let mut moves = Vec::with_capacity(48);
        self.find_move(Squares::ALL, Squares::ALL, |chess_move| {
            moves.push(chess_move);
            false
        });
        moves
    }

    /// The legal move between these squares. The king castles by going to the square of the rook
    /// or, if it starts on the e-file, two squares towards it.
    #[must_use]
    pub fn legal_move(
        &self,
        from: Square,
        to: Square,
        promotion: Option<Piece>,
    ) -> Option<ChessMove> {
        let from_square = Squares::only(from);
        self.find_move(from_square, Squares::only(to), |chess_move| {
            chess_move.promotion() == promotion
        })
        .or_else(|| {
            if from.file() != 4 || from.file().abs_diff(to.file()) != 2 || promotion.is_some() {
                return None;
            }
            let rooks = self.castling_rooks();
            self.find_move(from_square, rooks, |chess_move| {
                chess_move.king_target() == Some(to)
            })
        })
    }

    /// Plays a legal move of this position.
    pub fn play(&mut self, chess_move: ChessMove) {
        let ChessMove {
            piece,
            from,
            to,
            captured,
            kind,
        } = chess_move;
        let color = self.turn;
        self.passed_square = None;
        self.board.clear(from);
        match kind {
            Kind::Plain => {
                self.board.put(to, color, piece);
                if piece == Piece::Pawn && from.rank().abs_diff(to.rank()) == 2 {
                    self.passed_square = Some(from.on_rank(from.rank().midpoint(to.rank())));
                }
            }
            Kind::Promotion(promoted) => self.board.put(to, color, promoted),
            Kind::EnPassant => {
                self.board.clear(to.on_rank(from.rank()));
                self.board.put(to, color, piece);
            }
            Kind::Castling => {
                self.board.clear(to);
                if let Some(wing) = chess_move.castling() {
                    let (king, rook) = wing.files();
                    self.board.put(from.on_file(king), color, Piece::King);
                    self.board.put(from.on_file(rook), color, Piece::Rook);
                }
            }
        }

        if !self.castling_rooks.is_empty() {
            // A right ends when its rook moves or is captured, or when the king moves.
            let mut ended = Squares::only(from) | Squares::only(to);
            if piece == Piece::King {
                ended = ended | Squares::on_rank(color.home_rank());
            }
            self.castling_rooks = self.castling_rooks.without(ended);
        }
        self.halfmoves = if piece == Piece::Pawn || captured.is_some() {
            0
        } else {
            self.halfmoves.saturating_add(1)
        };
        self.end_turn();
    }

    /// The position after the side to move passes, which annotators use to show a threat. It
    /// counts like a move. Nobody can pass in check.
    #[must_use]
    pub fn passed(&self) -> Option<Self> {
        if self.in_check() {
            return None;
        }
        let mut next = self.clone();
        next.passed_square = None;
        next.halfmoves = next.halfmoves.saturating_add(1);
        next.end_turn();
        Some(next)
    }

    fn end_turn(&mut self) {
        if self.turn == Color::Black {
            self.fullmoves = self.fullmoves.saturating_add(1);
        }
        self.turn = self.turn.other();
    }

    /// The square where a pawn can capture another one that has just passed it. Unlike in
    /// [`Self::written`], the capture has to be legal.
    #[must_use]
    pub fn en_passant(&self) -> Option<Square> {
        let square = self.passed_square?;
        let pawns =
            self.board.pieces(self.turn, Piece::Pawn) & reach::pawn(self.turn.other(), square);
        pawns
            .into_iter()
            .any(|from| self.can_capture_en_passant(from, square))
            .then_some(square)
    }

    /// Whether the king is attacked and no move ends the attack.
    #[must_use]
    pub fn is_checkmate(&self) -> bool {
        self.in_check() && !self.has_legal_move()
    }

    /// Whether the side to move has no legal move and is not in check.
    #[must_use]
    pub fn is_stalemate(&self) -> bool {
        !self.in_check() && !self.has_legal_move()
    }

    /// Whether no series of moves leads to mate, because only a single knight or only bishops on
    /// squares of one color are left beside the kings.
    #[must_use]
    pub fn is_insufficient_material(&self) -> bool {
        let bishops = self.board.all(Piece::Bishop);
        let others = self
            .board
            .occupied()
            .without(self.board.all(Piece::King) | bishops);
        if others.is_empty() {
            !bishops.meets(Squares::DARK) || bishops.without(Squares::DARK).is_empty()
        } else {
            bishops.is_empty() && others.count() == 1 && others == self.board.all(Piece::Knight)
        }
    }

    fn has_legal_move(&self) -> bool {
        self.find_move(Squares::ALL, Squares::ALL, |_| true)
            .is_some()
    }

    /// The first legal move that is wanted, from some squares to some squares.
    pub(super) fn find_move(
        &self,
        from: Squares,
        to: Squares,
        mut wanted: impl FnMut(ChessMove) -> bool,
    ) -> Option<ChessMove> {
        self.visit_moves(from, to, |chess_move| {
            if wanted(chess_move) {
                ControlFlow::Break(chess_move)
            } else {
                ControlFlow::Continue(())
            }
        })
        .break_value()
    }

    /// Visits the legal moves from some squares to some squares, until the visitor breaks off.
    /// Castling goes to the square of the rook.
    fn visit_moves(
        &self,
        from: Squares,
        to: Squares,
        mut visit: impl FnMut(ChessMove) -> ControlFlow<ChessMove>,
    ) -> ControlFlow<ChessMove> {
        let own = self.board.of(self.turn);
        let duties = self.duties();
        for from in own & from {
            let Some((_, piece)) = self.board.at(from) else {
                continue;
            };
            let mut allowed = to & duties.answers;
            if duties.pinned.contains(from) {
                allowed = allowed & self.line_of_king(from);
            }
            let occupied = self.board.occupied();
            let reached = match piece {
                Piece::Pawn => {
                    self.visit_pawn_moves(from, allowed, to, &mut visit)?;
                    continue;
                }
                Piece::King => {
                    self.visit_king_moves(from, to, &duties, &mut visit)?;
                    continue;
                }
                Piece::Knight => reach::knight(from),
                Piece::Bishop if !reach::diagonal_lines(from).meets(allowed) => continue,
                Piece::Rook if !reach::straight_lines(from).meets(allowed) => continue,
                Piece::Bishop => reach::bishop(from, occupied),
                Piece::Rook => reach::rook(from, occupied),
                Piece::Queen => reach::bishop(from, occupied) | reach::rook(from, occupied),
            };
            for to in (reached & allowed).without(own) {
                visit(self.plain_move(piece, from, to))?;
            }
        }
        ControlFlow::Continue(())
    }

    fn visit_king_moves(
        &self,
        from: Square,
        targets: Squares,
        duties: &Duties,
        visit: &mut impl FnMut(ChessMove) -> ControlFlow<ChessMove>,
    ) -> ControlFlow<ChessMove> {
        let own = self.board.of(self.turn);
        // The king does not hide a square behind it from an attacker.
        let without_king = self.board.occupied().without(Squares::only(from));
        for to in (reach::king(from) & targets).without(own) {
            if !self.is_attacked(to, without_king) {
                visit(self.plain_move(Piece::King, from, to))?;
            }
        }
        if duties.answers == Squares::ALL {
            for rook in self.castling_rooks & own & targets {
                if let Some(castling) = self.castling_with(from, rook) {
                    visit(castling)?;
                }
            }
        }
        ControlFlow::Continue(())
    }

    /// Castling with this rook, if the way is free and safe. The king must not be in check.
    fn castling_with(&self, king: Square, rook: Square) -> Option<ChessMove> {
        let castling = ChessMove {
            piece: Piece::King,
            from: king,
            to: rook,
            captured: None,
            kind: Kind::Castling,
        };
        let (king_file, rook_file) = castling.castling()?.files();
        let (king_target, rook_target) = (king.on_file(king_file), king.on_file(rook_file));
        let both = Squares::only(king) | Squares::only(rook);
        let others = self.board.occupied().without(both);
        let king_way = Squares::from_to(king, king_target);
        let rook_way = Squares::from_to(rook, rook_target);
        if others.meets(king_way | rook_way) {
            return None;
        }
        let occupied = self.board.occupied();
        let is_safe = king_way
            .into_iter()
            .all(|square| !self.is_attacked(square, occupied))
            // In Chess960 the rook can uncover an attacker beside it.
            && !self.is_attacked(king_target, others | Squares::only(rook_target));
        is_safe.then_some(castling)
    }

    /// The moves of a pawn to the allowed squares. `targets` ignores the duties, because the
    /// pawn captured en passant does not stand on the square that the capture reaches.
    fn visit_pawn_moves(
        &self,
        from: Square,
        allowed: Squares,
        targets: Squares,
        visit: &mut impl FnMut(ChessMove) -> ControlFlow<ChessMove>,
    ) -> ControlFlow<ChessMove> {
        let opponent = self.board.of(self.turn.other());
        let reached = reach::pawn(self.turn, from) & opponent
            | reach::pawn_steps(self.turn, from, self.board.occupied());
        for to in reached & allowed {
            let plain = self.plain_move(Piece::Pawn, from, to);
            if to.rank() == self.turn.other().home_rank() {
                for piece in PROMOTIONS {
                    visit(ChessMove {
                        kind: Kind::Promotion(piece),
                        ..plain
                    })?;
                }
            } else {
                visit(plain)?;
            }
        }
        if let Some(to) = self.passed_square
            && targets.contains(to)
            && reach::pawn(self.turn, from).contains(to)
            && self.can_capture_en_passant(from, to)
        {
            visit(ChessMove {
                piece: Piece::Pawn,
                from,
                to,
                captured: Some(Piece::Pawn),
                kind: Kind::EnPassant,
            })?;
        }
        ControlFlow::Continue(())
    }

    /// Whether the king is safe after this capture. It empties two squares at once, so neither
    /// the pins nor the answers to a check tell that.
    fn can_capture_en_passant(&self, from: Square, to: Square) -> bool {
        let captured = Squares::only(to.on_rank(from.rank()));
        let occupied = self
            .board
            .occupied()
            .without(captured | Squares::only(from))
            | Squares::only(to);
        self.king().is_none_or(|king| {
            self.board
                .attackers(self.turn.other(), king, occupied)
                .without(captured)
                .is_empty()
        })
    }

    fn plain_move(&self, piece: Piece, from: Square, to: Square) -> ChessMove {
        ChessMove {
            piece,
            from,
            to,
            captured: self.board.at(to).map(|(_, captured)| captured),
            kind: Kind::Plain,
        }
    }

    fn duties(&self) -> Duties {
        let mut duties = Duties {
            answers: Squares::ALL,
            pinned: Squares::NONE,
        };
        let Some(king) = self.king() else {
            return duties;
        };
        let own = self.board.of(self.turn);
        let attacker = self.turn.other();
        // Seen through the own pieces, every line piece that attacks the king or pins.
        for piece in self
            .board
            .attackers(attacker, king, self.board.of(attacker))
        {
            let between = reach::between(king, piece);
            let shield = between & own;
            match shield.count() {
                0 => duties.answers = duties.answers & (between | Squares::only(piece)),
                1 => duties.pinned = duties.pinned | shield,
                _ => {}
            }
        }
        duties
    }

    /// The line on which a pinned piece can move.
    fn line_of_king(&self, pinned: Square) -> Squares {
        self.king()
            .map_or(Squares::NONE, |king| reach::line_through(king, pinned))
    }

    fn is_attacked(&self, square: Square, occupied: Squares) -> bool {
        !self
            .board
            .attackers(self.turn.other(), square, occupied)
            .is_empty()
    }
}
