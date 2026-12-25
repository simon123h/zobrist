import { LoaderCircle } from "lucide-react";
import { Fragment, useCallback, useEffect, useId, useState } from "react";
import type { AnalysedRow } from "../generated/AnalysedRow";
import type { DatabaseEntry } from "../generated/DatabaseEntry";
import type { GameAnalysis } from "../generated/GameAnalysis";
import type { MistakeCount } from "../generated/MistakeCount";
import type { Opening } from "../generated/Opening";
import { ask, errorText } from "../ipc";
import styles from "./AnalyseGames.module.css";
import { paces, timeLeft } from "./analysisPace";
import collection from "./CollectionPage.module.css";

const { button, confirmation, confirmationActions, confirmButton } = collection;
const { pathText, refusal, title } = collection;
const { choices, detail, part, spinner, strip, position } = styles;
const { results, resultList, loss, mistakes, opening, roomy } = styles;

const count = (games: number) => (games === 1 ? "1 game" : `${games} games`);
const fileName = (path: string) =>
  path.replace(/^.*[\\/]/, "").replace(/\.zobrist$/i, "");

function heading({ games, finished, end }: GameAnalysis) {
  if (!end) return `Analysing ${count(games)}`;
  if (end.type === "Failed") return "The analysis failed";
  if (end.type === "Stopped") return "Analysis stopped";
  return finished.length === games
    ? `${count(games)} analysed`
    : `${finished.length} of ${count(games)} analysed`;
}

function openingText(found: Opening) {
  switch (found.type) {
    case "New":
      return found.notation;
    case "Known":
      return "known";
    case "NoEarlierGame":
      return "no earlier game";
    case "Undated":
      return "undated";
  }
}

function MistakeCell({ count }: { count: MistakeCount }) {
  const kinds = [
    [count.blunders, "??", "Blunders"],
    [count.mistakes, "?", "Mistakes"],
    [count.dubious, "?!", "Dubious moves"],
  ] as const;
  const found = kinds.filter(([number]) => number > 0);
  return (
    <td
      className={mistakes}
      title={
        found.map(([number, , name]) => `${name}: ${number}`).join(", ") ||
        undefined
      }
    >
      {found.map(([number, symbol]) => `${number}\u00a0${symbol}`).join(", ") ||
        "none"}
    </td>
  );
}

function Results({ rows }: { rows: AnalysedRow[] }) {
  const evaluated = rows.some((row) => row.evaluated);
  const marked = rows.some((row) => row.evaluated?.mistakes);
  const compared = rows.some((row) => row.opening);
  return (
    <div className={results}>
      <table className={resultList} aria-label="Analysed games">
        <thead>
          <tr>
            {(["White", "Black"] as const).map((side) => (
              <Fragment key={side}>
                <th scope="col">{side}</th>
                {evaluated && (
                  <th
                    scope="col"
                    className={loss}
                    title="Average centipawn loss"
                  >
                    Loss
                  </th>
                )}
                {marked && (
                  <th scope="col" className={mistakes}>
                    Mistakes
                  </th>
                )}
              </Fragment>
            ))}
            {compared && (
              <th scope="col" className={opening}>
                New move
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.number}>
              {(["white", "black"] as const).map((side) => (
                <Fragment key={side}>
                  <td title={row[side]}>{row[side]}</td>
                  {evaluated && (
                    <td className={loss}>
                      {row.evaluated?.[`${side}_loss`] ?? "–"}
                    </td>
                  )}
                  {row.evaluated?.mistakes && (
                    <MistakeCell count={row.evaluated.mistakes[side]} />
                  )}
                </Fragment>
              ))}
              {row.opening && (
                <td
                  className={row.opening.type === "New" ? opening : detail}
                  title={
                    row.opening.type === "New"
                      ? row.opening.evidence
                      : undefined
                  }
                >
                  {openingText(row.opening)}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The state of an analysis that has started. Everything in it comes from Rust. */
export function AnalysisReport({ analysis }: { analysis: GameAnalysis }) {
  const { games, comparing, positions, done, finished, end } = analysis;
  return (
    <>
      {!end && (
        <div className={position}>
          <progress
            aria-label="Positions analysed"
            value={comparing ? undefined : done}
            max={positions || 1}
          />
          <p role="status">
            {comparing
              ? "Looking for new moves…"
              : positions
                ? `Game ${Math.min(finished.length + 1, games)} of ${games} · ${timeLeft(analysis.seconds_left)}`
                : "Starting the engine…"}
          </p>
        </div>
      )}
      {(end?.type === "Failed" || end?.type === "Unsaved") && (
        <p role="alert" className={refusal}>
          {end.message}
        </p>
      )}
      {end?.type === "Stopped" && (
        <p>No game was finished, so there is no new database.</p>
      )}
      {(end?.type === "Saved" || end?.type === "Unsaved") && end.failure && (
        <p role="alert" className={refusal}>
          The engine did not reach the other games. {end.failure}
        </p>
      )}
      {finished.length > 0 && (
        <>
          <Results rows={finished} />
          {positions > 0 && (
            <p className={pathText}>
              Loss is what a side gave away per move on average, in hundredths
              of a pawn. Lower is better.
            </p>
          )}
          {finished.some((row) => row.evaluated?.mistakes) && (
            <p className={pathText}>
              Mistakes are blunders (??), mistakes (?) and dubious moves (?!).
              The notation shows the better line beside each.
            </p>
          )}
          {finished.some((row) => row.opening) && (
            <p className={pathText}>
              A new move leaves all games played before it. Its comment in the
              notation names the latest of them.
            </p>
          )}
        </>
      )}
      {end?.type === "Saved" && (
        <p className={pathText}>Saved in {analysis.destination}</p>
      )}
    </>
  );
}

/**
 * The window for the games chosen in a list, and a line on the page while the window is hidden.
 * Rust keeps the analysis, so it goes on when this page closes and any list of games shows it again.
 */
export function AnalyseGames({
  path,
  pgnVersion,
  numbers,
  onClose,
  created,
  openDatabase,
}: {
  path: string;
  /** Present for games of a PGN file: the version their list was read from. */
  pgnVersion?: string | undefined;
  /** The games to analyse. While another analysis runs, they wait. Without them only that one shows. */
  numbers: number[] | undefined;
  onClose: () => void;
  created: (path: string) => void;
  openDatabase: (path: string, title: string) => void;
}) {
  const label = useId();
  const [analysis, setAnalysis] = useState<GameAnalysis>();
  const [started, setStarted] = useState<number[]>();
  const [open, setOpen] = useState(false);
  const [engine, setEngine] = useState<string>();
  const [failure, setFailure] = useState("");
  const [pace, setPace] = useState(1000);
  const [evaluate, setEvaluate] = useState(true);
  const [markMistakes, setMarkMistakes] = useState(true);
  const [compare, setCompare] = useState(true);
  const [references, setReferences] = useState<DatabaseEntry[]>([]);
  const [reference, setReference] = useState(path);
  const [stopping, setStopping] = useState(false);
  const running = !!analysis && !analysis.end;
  const unsaved = analysis?.end?.type === "Unsaved";
  // Every open list of games shows these, and each can stop, save or discard them.
  const shared = running || unsaved;

  const read = useCallback(async () => {
    const answer = await ask({ type: "PollGameAnalysis" });
    return answer.analysis ?? undefined;
  }, []);

  // Another open list can start an analysis at any time. One that has ended is old news,
  // unless its games are not saved yet.
  useEffect(() => {
    if (shared) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function look() {
      const latest = await read().catch(() => undefined);
      if (!current) return;
      if (latest && (!latest.end || latest.end.type === "Unsaved")) {
        // The window shows why nothing new can start, so a refusal would say it twice.
        setFailure("");
        setAnalysis(latest);
      } else timer = setTimeout(look, 2000);
    }
    void look();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [shared, read]);

  useEffect(() => {
    if (!shared) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const latest = await read();
        // Another open list may have discarded the unsaved games.
        if (current && (latest || unsaved)) setAnalysis(latest);
      } catch (cause) {
        if (current) setFailure(errorText(cause));
      }
      if (current) timer = setTimeout(poll, 500);
    }
    timer = setTimeout(poll, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [shared, unsaved, read]);

  // A new choice puts the result of an earlier analysis away, unless no file holds its games.
  useEffect(() => {
    if (numbers)
      setAnalysis((earlier) =>
        earlier?.end && earlier.end.type !== "Unsaved" ? undefined : earlier,
      );
  }, [numbers]);

  const evaluating = evaluate && !!engine;
  const fromPgn = pgnVersion !== undefined;
  // Only a database can hold the earlier games.
  const comparable = !fromPgn || references.length > 0;
  const comparing = compare && comparable;
  // A refused start returns to the same choices, so they must not load again.
  const choosing = !!numbers;
  useEffect(() => {
    if (!choosing) return;
    let current = true;
    setFailure("");
    void ask({ type: "EngineInventory", action: { type: "List" } }).then(
      ({ entries }) => {
        if (current)
          setEngine(entries.find((entry) => entry.is_default)?.name ?? "");
      },
      (cause: unknown) => {
        if (current) setFailure(errorText(cause));
      },
    );
    void Promise.all([
      ask({ type: "ListDatabases" }),
      ask({ type: "LibraryCards" }),
    ]).then(
      ([{ entries }, { cards }]) => {
        if (!current) return;
        const others = entries.filter((entry) => entry.path !== path);
        setReferences(
          others.map((entry) => ({
            ...entry,
            name: cards[entry.path]?.title || fileName(entry.name),
          })),
        );
        const marked = others.find((entry) =>
          cards[entry.path]?.uses.includes("Reference"),
        );
        const usual = fromPgn ? others[0]?.path : path;
        setReference(marked?.path ?? usual ?? path);
      },
      (cause: unknown) => {
        if (current) setFailure(errorText(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [choosing, path, fromPgn]);

  function close() {
    setOpen(false);
    if (analysis?.end && !unsaved) setAnalysis(undefined);
    onClose();
  }

  async function saveElsewhere() {
    setFailure("");
    try {
      const { path: destination } = await ask({ type: "PickNewDatabasePath" });
      if (!destination) return;
      const { analysis: ended } = await ask({
        type: "SaveAnalysedGames",
        destination,
      });
      setAnalysis(ended);
      if (ended.end?.type === "Saved") created(ended.destination);
    } catch (cause) {
      setFailure(errorText(cause));
    }
  }

  async function start(numbers: number[]) {
    setFailure("");
    try {
      const { path: destination } = await ask({ type: "PickNewDatabasePath" });
      if (!destination) return;
      setStopping(false);
      const answer = ask({
        type: "AnalyseDatabaseGames",
        path,
        ...(pgnVersion !== undefined && { pgn_version: pgnVersion }),
        numbers,
        destination,
        engine: evaluating
          ? { thinking_time: pace, mark_mistakes: markMistakes }
          : null,
        reference: comparing ? reference : null,
      });
      setAnalysis({
        source: path,
        destination,
        games: numbers.length,
        comparing,
        positions: 0,
        done: 0,
        seconds_left: 0,
        finished: [],
        end: null,
      });
      setStarted(numbers);
      setOpen(true);
      const { analysis: ended } = await answer;
      setAnalysis(ended);
      if (ended.end?.type === "Saved") created(ended.destination);
    } catch (cause) {
      setStarted(undefined);
      setAnalysis(undefined);
      setFailure(errorText(cause));
    }
  }

  async function discard() {
    try {
      await ask({ type: "DiscardAnalysedGames" });
      setAnalysis(undefined);
      close();
    } catch (cause) {
      setFailure(errorText(cause));
    }
  }

  async function stop() {
    setStopping(true);
    try {
      await ask({ type: "StopGameAnalysis" });
    } catch (cause) {
      setStopping(false);
      setFailure(errorText(cause));
    }
  }

  const waiting = analysis && numbers !== started ? numbers : undefined;
  const shown = open || !!numbers;
  if (!shown) {
    if (!analysis) return null;
    return (
      <div className={strip} role="status">
        {running && <LoaderCircle aria-hidden="true" className={spinner} />}
        <span>
          {heading(analysis)}
          {running &&
            analysis.positions > 0 &&
            ` · ${timeLeft(analysis.seconds_left)}`}
          {unsaved && " · not saved yet"}
        </span>
        <button type="button" className={button} onClick={() => setOpen(true)}>
          Show analysis
        </button>
      </div>
    );
  }
  return (
    <dialog
      data-block-file-drop=""
      className={`${confirmation} ${roomy}`}
      aria-labelledby={label}
      ref={(node) => {
        if (node && !node.open) node.showModal();
      }}
      onCancel={(event) => {
        event.preventDefault();
        setFailure("");
        close();
      }}
    >
      <h2 id={label} className={title}>
        {analysis
          ? heading(analysis)
          : `Analyse ${count(numbers?.length ?? 0)}`}
      </h2>
      {running && waiting && (
        <p>
          {waiting.length === 1
            ? "The game you chose has"
            : `The ${waiting.length} games you chose have`}{" "}
          not started, because only one analysis runs at a time. Wait here until
          this one ends, or stop it.
        </p>
      )}
      {analysis ? (
        <AnalysisReport analysis={analysis} />
      ) : (
        <>
          <p>
            The analysed games go into a new database, and this{" "}
            {fromPgn ? "file" : "one"} stays as it is.
          </p>
          <fieldset className={choices}>
            <label>
              <input
                type="checkbox"
                checked={evaluating}
                disabled={!engine}
                onChange={() => setEvaluate(!evaluate)}
              />
              Evaluate every position
            </label>
            <p className={detail}>
              {engine === ""
                ? "Add an engine on the page Engines first."
                : `${engine ?? "The engine"} shows how much each side lost.`}
            </p>
            {evaluating &&
              paces.map(([time, name, duration]) => (
                <label key={time}>
                  <input
                    type="radio"
                    name={label}
                    checked={pace === time}
                    onChange={() => setPace(time)}
                  />
                  {name}
                  <span>{duration} per position</span>
                </label>
              ))}
            {evaluating && (
              <label className={part}>
                <input
                  type="checkbox"
                  checked={markMistakes}
                  onChange={() => setMarkMistakes(!markMistakes)}
                />
                Mark mistakes
                <span>with the better line</span>
              </label>
            )}
          </fieldset>
          <fieldset className={choices}>
            <label>
              <input
                type="checkbox"
                checked={comparing}
                disabled={!comparable}
                onChange={() => setCompare(!compare)}
              />
              Find the new move
            </label>
            <p className={detail}>
              {comparable
                ? "Compares each game with the games played before it."
                : "Add a database with earlier games in Files first."}
            </p>
            {comparing && (
              <select
                aria-label="Reference database"
                value={reference}
                title={reference}
                onChange={(event) => setReference(event.target.value)}
              >
                {!fromPgn && <option value={path}>This database</option>}
                {references.map((entry) => (
                  <option key={entry.path} value={entry.path}>
                    {entry.name}
                  </option>
                ))}
              </select>
            )}
          </fieldset>
        </>
      )}
      {failure && (
        <p role="alert" className={refusal}>
          {failure}
        </p>
      )}
      <div className={confirmationActions}>
        {running && (
          <button
            type="button"
            className={button}
            disabled={stopping}
            title="Ends the analysis and keeps the finished games"
            onClick={() => void stop()}
          >
            {stopping ? "Stopping…" : "Stop"}
          </button>
        )}
        <button
          type="button"
          className={button}
          onClick={() => {
            setFailure("");
            if (unsaved) void discard();
            else close();
          }}
        >
          {running
            ? "Hide"
            : unsaved
              ? "Discard"
              : analysis
                ? "Close"
                : "Cancel"}
        </button>
        {unsaved && (
          <button
            type="button"
            className={`${button} ${confirmButton}`}
            onClick={() => void saveElsewhere()}
          >
            Save elsewhere…
          </button>
        )}
        {analysis?.end && !unsaved && waiting && (
          <button
            type="button"
            className={button}
            onClick={() => setAnalysis(undefined)}
          >
            Analyse {count(waiting.length)}…
          </button>
        )}
        {analysis?.end?.type === "Saved" && (
          <button
            type="button"
            className={`${button} ${confirmButton}`}
            onClick={(event) => {
              // The frame opens a tab in the background while a dialog is open.
              event.currentTarget.closest("dialog")?.close();
              openDatabase(
                analysis.destination,
                fileName(analysis.destination),
              );
              close();
            }}
          >
            Open database
          </button>
        )}
        {!analysis && numbers && (
          <button
            type="button"
            className={`${button} ${confirmButton}`}
            disabled={!evaluating && !comparing}
            onClick={() => void start(numbers)}
          >
            Analyse…
          </button>
        )}
      </div>
    </dialog>
  );
}
