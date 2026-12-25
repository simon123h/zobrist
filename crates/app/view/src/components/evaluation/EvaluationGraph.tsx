import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Game } from "../../component";
import { paces, timeLeft } from "../../controls/analysisPace";
import type { Evaluated } from "../../generated/Evaluated";
import type { GameReview } from "../../generated/GameReview";
import type { NotationMove } from "../../generated/NotationMove";
import type { ReviewAction } from "../../generated/ReviewAction";
import { ask, errorText } from "../../ipc";
import styles from "./EvaluationGraph.module.css";

const { panel, header, reading, controls, empty, plot, area, columns } = styles;
const { mark, summary, refusal } = styles;

const marks = { "?!": "dubious", "?": "mistake", "??": "blunder" } as const;

const moveText = ({ number, side, text, moveSymbol }: NotationMove) =>
  `${number}${side === "white" ? "." : "..."} ${text}${moveSymbol ?? ""}`;
const shownValue = (text: string) => text.replace("-", "−");
const readingText = (move: NotationMove) =>
  move.evaluation
    ? `${moveText(move)} ${shownValue(move.evaluation.text)}`
    : moveText(move);

/** White's share of the height, from the bottom, in percent. */
const share = (chances: number) => (1000 + chances) / 20;

/**
 * One closed shape for each run of evaluated moves. A move without an evaluation leaves a gap.
 * Each move is one unit wide, and its value stands in the middle.
 */
export function whiteShare(moves: readonly NotationMove[]) {
  const shapes: string[] = [];
  let run: string[] = [];
  moves.forEach(({ evaluation }, index) => {
    if (!evaluation) return;
    const height = 100 - share(evaluation.chances);
    if (!run.length) run.push(`M${index} 100V${height}`);
    run.push(`L${index + 0.5} ${height}`);
    if (!moves[index + 1]?.evaluation) {
      shapes.push(`${run.join("")}L${index + 1} ${height}V100Z`);
      run = [];
    }
  });
  return shapes.join("");
}

/** The number of main-line moves on the way to the place. In a variation it stands where it began. */
export function movesOnMainLine(place: readonly number[]) {
  const left = place.findIndex((choice) => choice !== 0);
  return left < 0 ? place.length : left;
}

export function Graph({
  moves,
  current,
  goTo,
  children,
}: {
  moves: readonly NotationMove[];
  /** The index of the move on the board, or -1 at the start. */
  current: number;
  goTo: (place: number[]) => void;
  /** The controls that share a row with the move under the pointer or on the board. */
  children?: ReactNode;
}) {
  const [hovered, setHovered] = useState<number>();
  const shown = moves[hovered ?? current];
  return (
    <>
      <div className={header}>
        {children}
        <p className={reading}>
          {shown ? readingText(shown) : "Start position"}
        </p>
      </div>
      <div className={plot} onPointerLeave={() => setHovered(undefined)}>
        <svg
          aria-hidden="true"
          className={area}
          viewBox={`0 0 ${moves.length} 100`}
          preserveAspectRatio="none"
        >
          <path d={whiteShare(moves)} />
          <line x1="0" x2={moves.length} y1="50" y2="50" />
        </svg>
        <fieldset className={columns} aria-label="White's winning chances">
          {moves.map((move, index) => {
            const kind =
              move.evaluation &&
              move.moveSymbol &&
              move.moveSymbol in marks &&
              marks[move.moveSymbol as keyof typeof marks];
            return (
              <button
                key={move.place.length}
                type="button"
                tabIndex={-1}
                aria-label={readingText(move)}
                aria-current={index === current || undefined}
                // The board keeps the focus, so its arrow keys go on.
                onMouseDown={(event) => event.preventDefault()}
                onPointerEnter={() => setHovered(index)}
                onClick={() => goTo(move.place)}
              >
                {kind && move.evaluation && (
                  <span
                    className={mark}
                    data-kind={kind}
                    style={{ bottom: `${share(move.evaluation.chances)}%` }}
                  />
                )}
              </button>
            );
          })}
        </fieldset>
      </div>
    </>
  );
}

function side(name: string, loss: number | null, count?: MistakesOfSide) {
  const found = [
    [count?.blunders, "??"],
    [count?.mistakes, "?"],
    [count?.dubious, "?!"],
  ].flatMap(([number, symbol]) => (number ? `${number}\u00a0${symbol}` : []));
  return `${name} ${loss ?? "–"}${found.length ? ` (${found.join(", ")})` : ""}`;
}
type MistakesOfSide = NonNullable<Evaluated["mistakes"]>["white"];

export function lossText({ white_loss, black_loss, mistakes }: Evaluated) {
  return `Loss per move: ${side("White", white_loss, mistakes?.white)} · ${side("Black", black_loss, mistakes?.black)}`;
}

type Running = Extract<GameReview, { type: "Running" }>;

/** The analysis of the open game. Rust keeps the run, so it goes on while another board is shown. */
function useReview(game: Game) {
  const [running, setRunning] = useState<Running>();
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<{
    evaluated: Evaluated;
    editRevision: number;
  }>();
  const latest = useRef(game);
  useLayoutEffect(() => {
    latest.current = game;
  });
  const shown = useRef(false);
  const { id } = game;

  const send = useCallback(
    async (action: ReviewAction) => {
      try {
        const { review } = await ask({ type: "ReviewGame", game: id, action });
        // Rust answers with the result once, so it is drawn even if this tile is gone by now.
        if (review.type === "Added") latest.current.draw(review.picture);
        if (!shown.current) return;
        setRunning(review.type === "Running" ? review : undefined);
        if (review.type === "Failed") setFailure(review.message);
        if (review.type === "Added")
          setResult({
            evaluated: review.evaluated,
            editRevision: review.picture.editRevision,
          });
      } catch (cause) {
        if (!shown.current) return;
        setRunning(undefined);
        setFailure(errorText(cause));
      }
    },
    [id],
  );

  useEffect(() => {
    shown.current = true;
    void send({ type: "Status" });
    return () => {
      shown.current = false;
    };
  }, [send]);

  // Each answer is a new object, so each asks for the next look.
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => void send({ type: "Status" }), 300);
    return () => clearTimeout(timer);
  }, [running, send]);

  return {
    running,
    failure,
    // The numbers describe the game as the engine left it.
    evaluated:
      result?.editRevision === game.picture.editRevision
        ? result.evaluated
        : undefined,
    start(thinking_time: number) {
      setFailure("");
      setResult(undefined);
      void send({ type: "Start", thinking_time });
    },
    stop: () => void send({ type: "Stop" }),
  };
}

let chosenPace: number = paces[1][0];

export function EvaluationGraph({ game }: { game: Game }) {
  const moves = game.picture.notation;
  const { running, failure, evaluated, start, stop } = useReview(game);
  const [pace, setPace] = useState(chosenPace);
  const drawn = moves.some((move) => move.evaluation);
  const controlRow = running ? (
    <div className={controls} data-running="">
      <progress
        aria-label="Positions analysed"
        value={running.done}
        max={running.positions}
      />
      <span role="status">{timeLeft(running.seconds_left)}</span>
      <button type="button" onClick={stop}>
        Stop
      </button>
    </div>
  ) : (
    <div className={controls}>
      <select
        aria-label="Thinking time"
        value={pace}
        onChange={(event) => {
          chosenPace = Number(event.target.value);
          setPace(chosenPace);
        }}
      >
        {paces.map(([time, name, duration]) => (
          <option key={time} value={time} title={`${duration} per position`}>
            {name}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={!moves.length}
        title="Your default engine marks the mistakes and adds the better lines"
        onClick={() => start(pace)}
      >
        Analyse this game
      </button>
    </div>
  );
  return (
    <section aria-label="Evaluation graph" className={panel}>
      {failure && (
        <p role="alert" className={refusal}>
          {failure}
        </p>
      )}
      {drawn ? (
        <Graph
          moves={moves}
          current={movesOnMainLine(game.picture.place) - 1}
          goTo={(place) => void game.edit({ type: "GoTo", place })}
        >
          {controlRow}
        </Graph>
      ) : (
        <>
          <div className={header}>{controlRow}</div>
          {!failure && (
            <p className={empty}>
              {moves.length
                ? "The graph shows where the game turned, once an engine has gone through it."
                : "Play or open a game to analyse it."}
            </p>
          )}
        </>
      )}
      {evaluated && (
        <p
          role="status"
          className={summary}
          title="What a side gave away per move on average, in hundredths of a pawn. Lower is better."
        >
          {lossText(evaluated)}
        </p>
      )}
    </section>
  );
}
