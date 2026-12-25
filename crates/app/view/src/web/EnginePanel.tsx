import { Minus, Play, Plus, Square } from "lucide-react";
import { use, useLayoutEffect, useRef, useState } from "react";
import { RecordActivity } from "../controls/activityEvents";
import styles from "../controls/EngineAnalysis.module.css";
import { IconButton } from "../controls/IconButton";
import { searchMeasurements } from "../controls/searchMeasurements";
import { type EnginePlace, type EngineState, runEngine } from "./engine";

const { panel, lineControls } = styles;

/** Stockfish on the player's own device, for the position on the board. */
export function EnginePanel({ pgn, place }: EnginePlace) {
  const record = use(RecordActivity);
  const engine = useRef<ReturnType<typeof runEngine>>(undefined);
  const [state, setState] = useState<EngineState>();
  const [askedLines, setAskedLines] = useState(2);
  // Every answer of the server brings a new array for the same place.
  const step = place.join();
  const [followed, setFollowed] = useState({ pgn, step, askedLines });
  const moved = followed.pgn !== pgn || followed.step !== step;
  if (moved || followed.askedLines !== askedLines)
    setFollowed({ pgn, step, askedLines });
  const board = useRef<EnginePlace>({ pgn, place });
  useLayoutEffect(() => {
    board.current = {
      pgn: followed.pgn,
      place: followed.step ? followed.step.split(",").map(Number) : [],
    };
    engine.current?.follow(board.current, followed.askedLines);
  }, [followed]);
  useLayoutEffect(() => () => engine.current?.stop(), []);
  const running = state?.type === "Searching";
  const picture = running && !moved ? state.picture : undefined;
  const lines = picture?.lines ?? [];
  const ending = picture?.ending;
  const measurements =
    picture &&
    !ending &&
    searchMeasurements({
      depth: picture.depth,
      nodes: null,
      nodesPerSecond: picture.nodes_per_second,
      threads: null,
    });
  const lineCount = picture?.line_count ?? askedLines;
  const maximumLines = picture?.maximum_lines ?? 5;
  return (
    <section className={panel} aria-label="Engine analysis">
      <header>
        <IconButton
          name={running ? "Stop engine" : "Start engine"}
          icon={running ? Square : Play}
          onClick={() => {
            if (running) {
              engine.current?.stop();
              engine.current = undefined;
              setState(undefined);
            } else {
              engine.current = runEngine(board.current, askedLines, setState);
            }
          }}
        />
        <h2>Stockfish 19 lite</h2>
        {measurements && <small>{measurements}</small>}
        <div className={lineControls}>
          <IconButton
            name="Fewer lines"
            icon={Minus}
            disabled={lineCount <= 1}
            onClick={() => {
              record({ kind: "clicked", button: "fewer-lines" });
              setAskedLines(lineCount - 1);
            }}
          />
          <output aria-label="Engine lines">{lineCount}</output>
          <IconButton
            name="More lines"
            icon={Plus}
            disabled={lineCount >= maximumLines}
            onClick={() => {
              record({ kind: "clicked", button: "more-lines" });
              setAskedLines(lineCount + 1);
            }}
          />
        </div>
      </header>
      {state?.type === "Failed" && <p role="alert">{state.message}</p>}
      {!state && (
        <p>
          Runs on your device. Its{" "}
          <a
            href="/assets/stockfish-license.txt"
            target="_blank"
            rel="noopener noreferrer"
          >
            license and source
          </a>{" "}
          are open.
        </p>
      )}
      {running && lines.length === 0 && <p>{ending ?? "Analysing…"}</p>}
      {lines.length > 0 && (
        <ol>
          {lines.map(({ evaluation, notation }) => (
            <li key={notation}>
              <strong>{evaluation}</strong>
              <span>{notation}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
