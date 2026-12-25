import {
  ArrowDownUp,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { PreviewBoard } from "../component";
import type { DatabaseGame } from "../generated/DatabaseGame";
import type { PreviewPosition } from "../generated/PreviewPosition";
import { ask, errorText } from "../ipc";
import { Divider } from "./Divider";
import styles from "./GamePreview.module.css";
import { IconButton } from "./IconButton";
import { moveLabel, NotationLines } from "./Notation";
import { currentMove } from "./notationView";

const {
  area,
  split,
  panel,
  heading,
  caption,
  content,
  diagram,
  moves,
  actions,
  step,
  insert,
  notice,
} = styles;

type Preview = {
  game: DatabaseGame;
  /** The position at the start and after each move, by its place in the notation. */
  positions: ReadonlyMap<string, PreviewPosition>;
};
const start: number[] = [];

export function GamePreview({
  children,
  game,
  onInsert,
  onClose,
}: {
  children: ReactNode;
  game:
    | {
        path: string;
        number: number;
        title: string;
        initialPly?: number;
        /** The version of the PGN file that holds the game. A game of a database has none. */
        pgnVersion?: string | undefined;
      }
    | undefined;
  /** Copies these SAN moves, played from the initial ply. Resolves to a message when nothing was added. */
  onInsert?: ((moves: string[]) => Promise<string | undefined>) | undefined;
  onClose: () => void;
}) {
  const Board = use(PreviewBoard);
  const previewArea = useRef<HTMLFieldSetElement>(null);
  const [width, setWidth] = useState(38);
  const [height, setHeight] = useState(56);
  const pane = useRef<HTMLElement>(null);
  const text = useRef<HTMLElement>(null);
  const pending = useRef(Promise.resolve());
  const [result, show] = useState<{
    path: string;
    number: number;
    answer: Preview | string;
  }>();
  const [flipped, flip] = useState(false);
  const [place, setPlace] = useState(start);
  const { path, number, initialPly = 0, pgnVersion } = game ?? {};
  const answer =
    result && result.path === path && result.number === number
      ? result.answer
      : undefined;
  const preview = typeof answer === "string" ? undefined : answer;
  const position = preview?.positions.get(place.join());
  const move = preview && currentMove(preview.game.notation, place.join());
  const atEnd = !preview?.positions.has([...place, 0].join());
  const [inserting, setInserting] = useState(false);
  const [outcome, report] = useState<{ position: object; text: string }>();

  useEffect(() => {
    if (path === undefined || number === undefined) {
      show(undefined);
      return;
    }
    let active = true;
    setPlace(start);
    pending.current = pending.current.then(async () => {
      if (!active) return;
      try {
        const { game, positions } = await ask({
          type:
            pgnVersion === undefined ? "PreviewDatabaseGame" : "PreviewPgnGame",
          path,
          number,
        });
        if (active) {
          const byPlace = new Map(
            positions.map((position) => [position.place.join(), position]),
          );
          const initial = Array<number>(initialPly).fill(0);
          setPlace(byPlace.has(initial.join()) ? initial : start);
          show({ path, number, answer: { game, positions: byPlace } });
        }
      } catch (cause) {
        if (active) show({ path, number, answer: errorText(cause) });
      }
    });
    return () => {
      active = false;
    };
  }, [path, number, initialPly, pgnVersion]);

  useLayoutEffect(() => {
    const line = text.current;
    if (!line || !preview) return undefined;
    if (!place.length) {
      line.scrollTop = 0;
      return undefined;
    }
    const button = line.querySelector("button[aria-current]");
    if (!button) return undefined;
    // The observer also runs once at the start.
    const watch = new ResizeObserver(() => {
      const bounds = line.getBoundingClientRect();
      const target = button.getBoundingClientRect();
      if (target.top < bounds.top) line.scrollTop += target.top - bounds.top;
      else if (target.bottom > bounds.bottom)
        line.scrollTop += target.bottom - bounds.bottom;
    });
    watch.observe(line);
    return () => watch.disconnect();
  }, [preview, place]);

  function close() {
    onClose();
    previewArea.current
      ?.querySelector<HTMLButtonElement>('tbody button[tabindex="0"]')
      ?.focus({ preventScroll: true });
  }
  function goTo(target: number[]) {
    // The clicked move is no longer the current one after the next key, and an active
    // navigation button becomes disabled at either end.
    if (pane.current?.contains(document.activeElement))
      text.current?.focus({ preventScroll: true });
    setPlace(target);
  }
  function lineEnd() {
    const end = [...place];
    while (preview?.positions.has([...end, 0].join())) end.push(0);
    return end;
  }
  const previous = () => place.slice(0, -1);
  const next = () => (atEnd ? place : [...place, 0]);

  // Rust inserts moves of the main line only.
  const insertable =
    place.length > initialPly && place.every((choice) => choice === 0);
  async function insertMoves({ game }: Preview, shown: object) {
    if (!onInsert) return;
    setInserting(true);
    const line = game.notation
      .slice(initialPly, place.length)
      .map(({ text }) => text);
    const refusal = await onInsert(line).catch(errorText);
    setInserting(false);
    report(
      refusal === undefined ? undefined : { position: shown, text: refusal },
    );
  }

  function navigate(event: KeyboardEvent<HTMLFieldSetElement>) {
    if (
      !(
        event.target instanceof Node &&
        event.currentTarget.contains(event.target)
      )
    )
      return;
    if (event.key === "Escape" && game) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const inPreview = pane.current?.contains(event.target);
    let target: number[];
    switch (event.key) {
      case "ArrowUp":
      case "ArrowDown":
        if (!inPreview) return;
        target = event.key === "ArrowUp" ? previous() : next();
        break;
      case "ArrowLeft":
        target = previous();
        break;
      case "ArrowRight":
        target = next();
        break;
      case "Home":
        target = start;
        break;
      case "End":
        target = lineEnd();
        break;
      default:
        return;
    }
    // The board listens on document, even while the preview is loading.
    event.stopPropagation();
    if (!game) return;
    event.preventDefault();
    if (preview && !event.ctrlKey && !event.metaKey && !event.altKey)
      goTo(target);
  }

  return (
    <div className={area}>
      <fieldset
        ref={previewArea}
        className={split}
        aria-label="Game browser"
        onKeyDown={navigate}
        style={
          {
            "--preview-width": `${width}%`,
            "--preview-height": `${height}%`,
          } as React.CSSProperties
        }
      >
        {children}
        {game && (
          <>
            <Divider
              label="Resize game preview"
              pane="last"
              range={[30, 65]}
              onResize={(arrangement, size) =>
                (arrangement === "beside" ? setWidth : setHeight)(size)
              }
              onReset={() => {
                setWidth(38);
                setHeight(56);
              }}
            />
            <aside aria-label="Game preview" className={panel} ref={pane}>
              <header className={heading}>
                <div>
                  <div className={caption}>
                    Game preview · {game.number.toLocaleString("en")}
                  </div>
                  <h2 title={game.title}>{game.title}</h2>
                </div>
                <IconButton
                  name="Flip preview board"
                  icon={ArrowDownUp}
                  pressed={flipped}
                  disabled={!preview}
                  onClick={() => flip(!flipped)}
                />
                <IconButton name="Close preview" icon={X} onClick={close} />
              </header>
              {answer === undefined && <p role="status">Loading game…</p>}
              {typeof answer === "string" && <p role="alert">{answer}</p>}
              {preview && position && Board && (
                <>
                  <div className={content}>
                    <div className={diagram} tabIndex={-1}>
                      <Board
                        fen={position.fen}
                        lastMove={position.lastMove}
                        framed={position}
                        bottomSide={flipped ? "black" : "white"}
                      />
                    </div>
                    <nav
                      ref={text}
                      aria-label="Game notation"
                      className={moves}
                      // biome-ignore lint/a11y/noNoninteractiveTabindex: The arrow keys step through the moves from here.
                      tabIndex={0}
                    >
                      <NotationLines
                        startComments={preview.game.startComments}
                        moves={preview.game.notation}
                        result={preview.game.result}
                        currentPlace={place.join()}
                        onGoTo={goTo}
                      />
                    </nav>
                  </div>
                  {outcome && outcome.position === position && (
                    <p role="status" className={notice}>
                      {outcome.text}
                    </p>
                  )}
                  <footer className={actions}>
                    <IconButton
                      name="Start position (Home)"
                      icon={ChevronsLeft}
                      disabled={!place.length}
                      onClick={() => goTo(start)}
                    />
                    <IconButton
                      name="Previous move (←)"
                      icon={ChevronLeft}
                      disabled={!place.length}
                      onClick={() => goTo(previous())}
                    />
                    <span className={step} aria-live="polite">
                      {move && moveLabel(move)}
                    </span>
                    <IconButton
                      name="Next move (→)"
                      icon={ChevronRight}
                      disabled={atEnd}
                      onClick={() => goTo(next())}
                    />
                    <IconButton
                      name="End of line (End)"
                      icon={ChevronsRight}
                      disabled={atEnd}
                      onClick={() => goTo(lineEnd())}
                    />
                    {onInsert && (
                      <button
                        type="button"
                        className={insert}
                        disabled={!insertable || inserting}
                        onClick={() => void insertMoves(preview, position)}
                      >
                        Insert
                      </button>
                    )}
                  </footer>
                </>
              )}
            </aside>
          </>
        )}
      </fieldset>
    </div>
  );
}
