import { Chessground } from "@lichess-org/chessground";
import type { Api } from "@lichess-org/chessground/api";
import type { Config } from "@lichess-org/chessground/config";
import {
  cancel as cancelDrawing,
  type DrawShape,
} from "@lichess-org/chessground/draw";
import { initial, write } from "@lichess-org/chessground/fen";
import { renderResized, updateBounds } from "@lichess-org/chessground/render";
import type { Key } from "@lichess-org/chessground/types";
import "@lichess-org/chessground/assets/chessground.base.css";
import "@lichess-org/chessground/assets/chessground.brown.css";
import "./pieces.css";
import {
  type MouseEvent as ReactMouseEvent,
  type TouchEvent as ReactTouchEvent,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Menu, type MenuPoint } from "../controls/Menu";
import type { ExercisePosition } from "../generated/ExercisePosition";
import type { GamePicture } from "../generated/GamePicture";
import type { GradedMove } from "../generated/GradedMove";
import type { LineStep } from "../generated/LineStep";
import type { MoveSquares } from "../generated/MoveSquares";
import type { PositionFields } from "../generated/PositionFields";
import type { ShapeColor } from "../generated/ShapeColor";
import type { Side } from "../generated/Side";
import styles from "./Board.module.css";
import { useOwnBoard } from "./ownBoard";
import { Position } from "./Position";
import { PromotionChooser } from "./PromotionChooser";
import type { PositionSetup } from "./positionSetup";
import { SquareMarks } from "./SquareMarks";
import type { Move, Shapes } from "./tabs";

const { board, framedBoard, ground, linePreview, rated } = styles;

/** What the board knows about the moves of its pieces. */
export type MoveMarks = {
  repertoire: MoveSquares[];
  graded: GradedMove[];
  /** Shows the grade of a repertoire move too. The player chose that move already. */
  rateRepertoire: boolean;
};

function useChessground() {
  const api = useRef<Api>(null);
  useLayoutEffect(() => {
    // Changing screens can leave the CSS size unchanged, so Chessground's
    // ResizeObserver misses the change in physical pixels per square.
    let resolution: MediaQueryList;
    function watchResolution() {
      resolution = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolution.addEventListener("change", resize, { once: true });
    }
    function resize() {
      watchResolution();
      const state = api.current?.state;
      if (!state) return;
      // Resize in place so a dragged piece keeps its element.
      updateBounds(state);
      renderResized(state);
    }
    watchResolution();
    return () => {
      resolution.removeEventListener("change", resize);
      api.current?.destroy();
      api.current = null;
    };
  }, []);
  return api;
}

function drawShapes({ squares, arrows }: Shapes): DrawShape[] {
  return [
    ...squares.map(({ color, square }) => ({
      orig: square as Key,
      brush: color,
    })),
    ...arrows.map(({ color, from, to }) => ({
      orig: from as Key,
      dest: to as Key,
      brush: color,
    })),
  ];
}

type ReadOnlyPosition = {
  fen: string;
  bottomSide: Side;
  lastMove?: MoveSquares | null;
  /** Puts the board in a frame that carries the coordinates, with these drawings on it. */
  framed?: Shapes;
};

function ReadOnlyGround({
  fen,
  bottomSide,
  lastMove,
  framed,
}: ReadOnlyPosition) {
  const element = useRef<HTMLElement>(null);
  const view = useChessground();
  useLayoutEffect(() => {
    if (!element.current) return;
    const position = {
      fen,
      orientation: bottomSide,
      lastMove: lastMove ? [lastMove.from as Key, lastMove.to as Key] : [],
      drawable: { shapes: framed ? drawShapes(framed) : [] },
    };
    if (view.current) view.current.set(position);
    else {
      view.current = Chessground(element.current, {
        ...position,
        viewOnly: true,
        ranksPosition: framed ? "left" : "right",
        drawable: {
          enabled: false,
          visible: framed !== undefined,
          shapes: position.drawable.shapes,
        },
        animation: { enabled: false },
      });
    }
  }, [fen, bottomSide, lastMove, framed, view]);
  return (
    <section ref={element} className={ground} aria-label="Preview board" />
  );
}

export function ReadOnlyBoard(position: ReadOnlyPosition) {
  const { fen, bottomSide, lastMove, framed } = position;
  return (
    <div className={framed ? framedBoard : board}>
      {useOwnBoard() ? (
        <section className={ground} aria-label="Preview board">
          <Position
            fen={fen}
            bottomSide={bottomSide}
            lastMove={lastMove ?? null}
            drawn={framed}
            framed={framed !== undefined}
          />
        </section>
      ) : (
        <ReadOnlyGround {...position} />
      )}
    </div>
  );
}

export function presetFields(preset: "start" | "empty"): PositionFields {
  const start = preset === "start";
  return {
    pieces: start ? initial : write(new Map()),
    turn: "white",
    whiteShort: start,
    whiteLong: start,
    blackShort: start,
    blackLong: start,
    enPassant: null,
  };
}

/** The part of a game that the board draws. */
type BoardPicture = Shapes &
  Pick<
    GamePicture,
    "revision" | "fen" | "turn" | "inCheck" | "legalMoves" | "lastMove"
  >;

type Props = {
  picture: BoardPicture;
  /** Covers the board with another position while the player looks at it. */
  preview?: LineStep | undefined;
  /** Marks the repertoire squares of the piece under the pointer and every rated square of a held one. */
  marks?: MoveMarks | undefined;
  /** Hears each movement of the pointer over the squares. */
  onReach?: () => void;
  bottomSide: Side;
  focused: boolean;
  inert: boolean;
  onFlip: () => void;
  onAppearance?: () => void;
  /** Offers a menu on a right click. The board of an exercise has none. */
  offersMenu?: boolean;
  /**
   * The moves that the player made and the picture does not have yet, in order. The board shows
   * them on the picture and takes further moves, although nobody knows yet if they are legal.
   * When the first one turns out to be a promotion without a piece, the board asks for it and
   * passes the whole move to `onMove`, or drops the moves when the player cancels.
   */
  ahead?: { moves: readonly Move[]; drop: () => void };
  onMove: (move: Move) => void;
  setup?:
    | {
        draft: PositionSetup;
        onPieces: (pieces: string) => void;
      }
    | undefined;
  /** Gets all shapes of the board after the player drew one or took some away. */
  onShapes: (shapes: Shapes) => void;
};

/** The board component draws with these four colors, and they are the colors of the picture. */
function isShapeColor(brush: string | undefined): brush is ShapeColor {
  return (
    brush === "green" ||
    brush === "red" ||
    brush === "blue" ||
    brush === "yellow"
  );
}

/** A shape of the board component without a target square is a circle on its square. */
function shapesOfBoard(drawn: readonly DrawShape[]): Shapes {
  const shapes: Shapes = { squares: [], arrows: [] };
  for (const { orig, dest, brush } of drawn) {
    if (!isShapeColor(brush)) {
      continue;
    }
    if (dest === undefined) {
      shapes.squares.push({ color: brush, square: orig });
    } else {
      shapes.arrows.push({ color: brush, from: orig, to: dest });
    }
  }
  return shapes;
}

/** Plays the moves on the board and lets the player choose the next one like a premove. */
function showAhead(api: Api, moves: readonly Move[], turn: Side) {
  const other = turn === "white" ? "black" : "white";
  const { selected } = api.state;
  for (const { from, to, promotion } of moves) {
    const piece = api.state.pieces.get(from as Key);
    api.move(from as Key, to as Key);
    if (piece && promotion)
      api.setPieces(new Map([[to as Key, { ...piece, role: promotion }]]));
  }
  // Chessground drops the choice of a piece when a move ends on its square. The player may have
  // chosen a piece that one of these moves brought there.
  if (selected) api.state.selected = selected;
  const moved = moves.length % 2 ? turn : other;
  api.set({
    turnColor: moved,
    movable: { color: moved === turn ? other : turn },
    animation: { enabled: true },
  });
}

export function Board({
  picture,
  preview,
  marks,
  onReach,
  bottomSide,
  focused,
  inert,
  onFlip,
  onAppearance,
  offersMenu = false,
  ahead,
  onMove,
  onShapes,
  setup,
}: Props) {
  const [menu, setMenu] = useState<{
    point: MenuPoint;
    picture: BoardPicture;
  } | null>(null);
  const drawing = useRef<
    { requested: boolean; selected: Key | undefined } | "drawn" | undefined
  >(undefined);
  const groundElement = useRef<HTMLElement>(null);
  const groundApi = useChessground();
  const [promotionInPicture, setPromotionInPicture] = useState<{
    picture: BoardPicture;
    squares: MoveSquares;
  } | null>(null);
  const first = ahead?.moves[0];
  const promotionAhead =
    first?.promotion === null &&
    picture.legalMoves.some(
      ({ from, to, promotion }) =>
        promotion && from === first.from && to === first.to,
    );
  let waitingPromotion: MoveSquares | null = null;
  if (promotionAhead) waitingPromotion = first;
  else if (setup === undefined && promotionInPicture?.picture === picture)
    waitingPromotion = promotionInPicture.squares;

  const watching = !!marks && !setup && !waitingPromotion;
  const [held, setHeld] = useState<Key>();
  const [pointed, setPointed] = useState<Key>();
  useLayoutEffect(() => {
    const element = groundElement.current;
    if (!watching || !element) return;
    const events = new AbortController();
    const { signal } = events;
    const read = () => setHeld(groundApi.current?.state.selected);
    read();
    // Chessground listens on its board and on the document, so these listeners come after it.
    element.addEventListener("mousedown", read, { signal });
    element.addEventListener("touchstart", read, { signal });
    window.addEventListener("mouseup", read, { signal });
    window.addEventListener("touchend", read, { signal });
    element.addEventListener(
      "mousemove",
      ({ clientX, clientY }) =>
        setPointed(groundApi.current?.getKeyAtDomPos([clientX, clientY])),
      { signal },
    );
    element.addEventListener("mouseleave", () => setPointed(undefined), {
      signal,
    });
    return () => {
      events.abort();
      setHeld(undefined);
      setPointed(undefined);
    };
  }, [watching, picture.revision, groundApi]);

  function preparePress(event: ReactMouseEvent | ReactTouchEvent) {
    const api = groundApi.current;
    if (!api) return;
    // Moving a tile can move the board without a resize or scroll.
    api.state.dom.bounds.clear();
    if (setup || !api.state.drawable.shapes.length) return;
    const point = "touches" in event ? event.touches[0] : event;
    if (!point) return;
    const square = api.getKeyAtDomPos([point.clientX, point.clientY]);
    if (!square) return;
    // Chessground also erases on a click on the opponent's piece. Only
    // a bare square should clear drawings when no piece is selected.
    const enabled =
      event.shiftKey ||
      ("button" in event && event.button === 2) ||
      !api.state.pieces.has(square);
    if (api.state.drawable.enabled !== enabled)
      api.set({ drawable: { enabled } });
  }

  // The answer to a drawing is a new picture of the same position, and the player may already
  // be drawing the next stroke there.
  useLayoutEffect(() => {
    if (groundApi.current) cancelDrawing(groundApi.current.state);
  }, [picture.revision, bottomSide, groundApi]);

  const playLegal = useCallback(
    (from: string, to: string) => {
      const played = picture.legalMoves.find(
        (legal) => legal.from === from && legal.to === to,
      );
      if (played?.promotion) {
        setPromotionInPicture({ picture, squares: { from, to } });
      } else {
        onMove({ from, to, promotion: null });
      }
    },
    [picture, onMove],
  );

  useLayoutEffect(() => {
    if (groundElement.current === null) {
      return;
    }
    let drawn: Config;
    if (setup === undefined) {
      const targets = new Map<Key, Key[]>();
      for (const { from, to } of picture.legalMoves) {
        targets.set(from as Key, [
          ...(targets.get(from as Key) ?? []),
          to as Key,
        ]);
      }
      const takesMoves =
        waitingPromotion === null && picture.legalMoves.length > 0;
      drawn = {
        autoCastle: true,
        fen: picture.fen,
        orientation: bottomSide,
        turnColor: picture.turn,
        check: picture.inCheck,
        lastMove:
          picture.lastMove === null
            ? []
            : [picture.lastMove.from as Key, picture.lastMove.to as Key],
        selectable: { enabled: takesMoves },
        draggable: { enabled: takesMoves },
        movable: {
          free: false,
          color: picture.turn,
          dests: targets,
          events: ahead ? {} : { after: playLegal },
        },
        drawable: {
          enabled: true,
          // The board keeps what the player drew only until the next picture, so it never shows
          // a shape that Rust does not have at this place.
          shapes: drawShapes(picture),
          onChange: (drawnShapes) => onShapes(shapesOfBoard(drawnShapes)),
        },
        ...(ahead && {
          // The moves ahead stood on the board before, so they must not glide there again.
          animation: { enabled: ahead.moves.length === 0 },
          premovable: {
            enabled: ahead.moves.length > 0 && waitingPromotion === null,
            // A click on another piece of the same side chooses that piece.
            additionalPremoveRequirements: ({ friendlies, dest }) =>
              !friendlies.has(dest.key),
          },
        }),
      };
    } else {
      const { position } = setup.draft;
      drawn = {
        orientation: bottomSide,
        ...(groundApi.current && setup.draft.pending
          ? {}
          : { fen: position.fields.pieces }),
        turnColor: position.fields.turn,
        autoCastle: false,
        lastMove: [],
        check: false,
        selectable: { enabled: false },
        draggable: { enabled: true },
        movable: {
          free: true,
          color: "both",
          dests: new Map(),
          events: {
            after: () => {
              const pieces = groundApi.current?.getFen();
              if (pieces !== undefined) {
                setup.onPieces(pieces);
              }
            },
          },
        },
        drawable: { enabled: false, shapes: [] },
      };
    }
    if (groundApi.current === null) {
      // The first picture goes in when the board is made. Set afterwards, its pieces would
      // glide there from the start position. Without `trustAllEvents` the board component
      // takes only the events of a real mouse, and the driver of the end-to-end test makes
      // its events in the page.
      groundApi.current = Chessground(groundElement.current, {
        ...drawn,
        trustAllEvents: true,
      });
    } else {
      groundApi.current.set(drawn);
    }
    if (ahead?.moves.length)
      showAhead(groundApi.current, ahead.moves, picture.turn);
    const tool = setup?.draft.tool;
    if (!setup || !tool) {
      return;
    }

    const element = groundElement.current;
    const api = groundApi.current;
    let pressed: Key | undefined;
    const squareAt = (event: MouseEvent | TouchEvent) => {
      const point =
        "changedTouches" in event
          ? event.changedTouches.item(0)
          : event.button === 0
            ? event
            : null;
      return point
        ? api.getKeyAtDomPos([point.clientX, point.clientY])
        : undefined;
    };
    const press = (event: MouseEvent | TouchEvent) => {
      pressed = squareAt(event);
    };
    const release = (event: MouseEvent | TouchEvent) => {
      const square = squareAt(event);
      // A drag moves the piece that was on the board, even with a palette tool chosen.
      if (square !== undefined && square === pressed) {
        api.setPieces(
          new Map([[square, tool === "eraser" ? undefined : tool]]),
        );
        setup.onPieces(api.getFen());
      }
      pressed = undefined;
    };
    element.addEventListener("mousedown", press);
    element.addEventListener("mouseup", release);
    element.addEventListener("touchstart", press);
    element.addEventListener("touchend", release);
    return () => {
      element.removeEventListener("mousedown", press);
      element.removeEventListener("mouseup", release);
      element.removeEventListener("touchstart", press);
      element.removeEventListener("touchend", release);
    };
  }, [
    picture,
    bottomSide,
    waitingPromotion,
    ahead,
    playLegal,
    onShapes,
    setup,
    groundApi,
  ]);

  // Chessground reports a move with a timer, and a busy browser handles the next clicks before it.
  // They would then meet a board without the move. So this looks for the move right after the
  // event, and the new picture is drawn before the browser takes the next one.
  useLayoutEffect(() => {
    if (!ahead) return;
    const events = new AbortController();
    const take = () => {
      const api = groundApi.current;
      if (!api) return;
      const { premovable, movable, lastMove } = api.state;
      const [played, target] = lastMove ?? [];
      if (premovable.current) {
        const [from, to] = premovable.current;
        api.cancelPremove();
        onMove({ from, to, promotion: null });
      } else if (!movable.dests && played && target) {
        // Only a move of the player leaves the board without targets.
        api.set({ movable: { dests: new Map() } });
        playLegal(played, target);
      }
    };
    for (const event of ["mousedown", "mouseup", "touchstart", "touchend"])
      window.addEventListener(event, take, { signal: events.signal });
    return () => events.abort();
  }, [ahead, playLegal, onMove, groundApi]);

  const marked = [];
  const origin = watching ? (held ?? pointed) : undefined;
  const targets = new Set(
    picture.legalMoves
      .filter(({ from }) => from === origin)
      .map(({ to }) => to),
  );
  for (const square of targets) {
    const same = ({ from, to }: MoveSquares) =>
      from === origin && to === square;
    const repertoire = !!marks?.repertoire.some(same);
    const grade =
      !held || (repertoire && !marks?.rateRepertoire)
        ? undefined
        : marks?.graded.find(same)?.grade;
    if (grade || repertoire) marked.push({ square, grade, repertoire });
  }
  const everyMoveRated =
    marked.some(({ grade }) => grade) && marked.length === targets.size;

  return (
    <div className={everyMoveRated ? `${board} ${rated}` : board} inert={inert}>
      <section
        ref={groundElement}
        className={ground}
        aria-label="Chessboard"
        onPointerDown={onReach}
        onPointerMove={onReach}
        onTouchStartCapture={preparePress}
        onMouseDownCapture={(event) => {
          preparePress(event);
          drawing.current =
            offersMenu && event.button === 2
              ? {
                  requested: false,
                  selected: groundApi.current?.state.selected,
                }
              : undefined;
        }}
        onContextMenu={(event) => {
          if (!offersMenu || event.button !== 2) return;
          event.preventDefault();
          event.stopPropagation();
          // On some platforms the menu is requested before we know whether this is a drag.
          if (drawing.current && drawing.current !== "drawn") {
            drawing.current.requested = true;
            return;
          }
          if (drawing.current !== "drawn") {
            const square = groundApi.current?.getKeyAtDomPos([
              event.clientX,
              event.clientY,
            ]);
            if (square)
              setMenu({
                picture,
                point: { x: event.clientX, y: event.clientY },
              });
          }
          drawing.current = undefined;
        }}
        onMouseUpCapture={(event) => {
          if (!offersMenu || event.button !== 2) return;
          const gesture = drawing.current;
          if (!gesture || gesture === "drawn") return;
          const { requested, selected } = gesture;
          drawing.current = requested ? undefined : "drawn";
          const api = groundApi.current;
          const stroke = api?.state.drawable.current;
          if (!api || !stroke || stroke.brush !== "green") return;
          const square = api.getKeyAtDomPos([event.clientX, event.clientY]);
          if (square !== stroke.orig) return;
          cancelDrawing(api.state);
          // Chessground cancelled the pending move when it began the stroke.
          if (selected && !api.state.selected) api.selectSquare(selected);
          drawing.current = undefined;
          if (requested)
            setMenu({
              picture,
              point: { x: event.clientX, y: event.clientY },
            });
        }}
      />
      <SquareMarks bottomSide={bottomSide} marks={marked} />
      {preview && (
        <div className={linePreview}>
          <ReadOnlyBoard
            fen={preview.fen}
            lastMove={preview.lastMove}
            bottomSide={bottomSide}
          />
        </div>
      )}
      {menu && offersMenu && !setup && menu.picture === picture && (
        <Menu
          name="Board tools"
          placement={{ point: menu.point }}
          entries={[
            { name: "Flip board", disabled: false, run: onFlip },
            ...(onAppearance
              ? [
                  {
                    name: "Board appearance…",
                    disabled: false,
                    run: onAppearance,
                  },
                ]
              : []),
            ...(picture.squares.length || picture.arrows.length
              ? [
                  {
                    name: "Clear drawings",
                    disabled: false,
                    run: () => onShapes({ squares: [], arrows: [] }),
                  },
                ]
              : []),
          ]}
          onClose={() => setMenu(null)}
        />
      )}
      {waitingPromotion !== null && (
        <PromotionChooser
          side={picture.turn}
          focused={focused}
          targetSquare={waitingPromotion.to}
          bottomSide={bottomSide}
          onChoose={(promotion) => {
            setPromotionInPicture(null);
            onMove({ ...waitingPromotion, promotion });
          }}
          onCancel={() => {
            setPromotionInPicture(null);
            if (promotionAhead) ahead?.drop();
          }}
        />
      )}
    </div>
  );
}

/** The board of a position that belongs to no open game, so nothing drawn on it is kept. */
export function MoveBoard({
  position,
  bottomSide,
  onMove,
}: {
  position: ExercisePosition;
  bottomSide: Side;
  onMove: (move: Move) => void;
}) {
  const picture = useMemo(
    () => ({ ...position, revision: 0, squares: [], arrows: [] }),
    [position],
  );
  const ignore = useCallback(() => {}, []);
  return (
    <Board
      picture={picture}
      bottomSide={bottomSide}
      focused
      inert={false}
      onFlip={ignore}
      onMove={onMove}
      onShapes={ignore}
    />
  );
}
