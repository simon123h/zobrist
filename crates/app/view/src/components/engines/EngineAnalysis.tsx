import { Cloud, Minus, Play, Plus, Settings, Square } from "lucide-react";
import {
  Fragment,
  type MouseEvent,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { BoardPlace, Game } from "../../component";
import {
  AnalysisTile,
  BoardIdentity,
  FaceIdentity,
  PublishAnalysis,
  ShowOnBoard,
  StartFaceTasks,
  sameBoardPlace,
} from "../../component";
import styles from "../../controls/EngineAnalysis.module.css";
import { IconButton } from "../../controls/IconButton";
import { Menu, type MenuPoint } from "../../controls/Menu";
import { searchMeasurements } from "../../controls/searchMeasurements";
import type { AnalysisLine } from "../../generated/AnalysisLine";
import type { CloudEngine } from "../../generated/CloudEngine";
import type { EngineEntry } from "../../generated/EngineEntry";
import type { LineStep } from "../../generated/LineStep";
import type { Response } from "../../generated/Response";
import { ask, errorText } from "../../ipc";
import {
  chosenEngines,
  EngineSetup,
  engineLabel,
  holdDefaultForStart,
  readEngines,
  useEngineSettings,
} from "./EnginesPage";
import {
  type EngineDisplay,
  toggleDisplay,
  useEngineDisplay,
} from "./engineDisplay";
import {
  cloudDisclosure,
  cloudEngines,
  isCloudEngine,
  lichessLineTiles,
  useCloudEngines,
  useCloudLookup,
} from "./LichessCloud";

function shownParts(display: EngineDisplay) {
  const parts = [
    ["Show win probability", "chances"],
    ["Show node count", "nodes"],
    ["Show node speed", "speed"],
  ] as const;
  return parts.map(([name, part]) => ({
    name,
    checked: display[part],
    disabled: false,
    staysOpen: true,
    run: () => toggleDisplay(part),
  }));
}

type Snapshot = Extract<Response, { type: "Analysis" }>["snapshot"];
type VariationSource =
  | Snapshot
  | (BoardPlace & { game: number; provider: CloudEngine });
type Run = "Starting local" | "Local" | CloudEngine;
type MenuLine = { row: VariationSource; moves: string[]; notation: string };
const { panel, lineControls, setup, feedback, stored } = styles;
let lastGeneration = 0;
let requestedLines = 2;

export function followAnalysis(
  game: number,
  origin: BoardPlace,
  askedLines: number,
  show: (snapshot: Snapshot) => void,
  name = "Engine analysis",
  tile = 1,
  engine?: string,
  threat?: number,
) {
  const generation = ++lastGeneration;
  const target = tile === 1 ? {} : { tile };
  let active = true;
  let pending = false;
  let maximumLines = 5;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function stop() {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    void ask({
      type: "Analysis",
      game,
      ...target,
      action: "Stop",
      line_count: askedLines,
      generation,
    }).catch(() => {
      // Closing the board can dispose of the game before this request arrives.
    });
  }

  function waiting() {
    show({
      game,
      generation,
      revision: origin.revision,
      place: origin.place,
      state: {
        type: "Searching",
        name,
        depth: null,
        nodes: null,
        nodes_per_second: null,
        threads: null,
        hash: null,
        line_count: Math.min(askedLines, maximumLines),
        maximum_lines: maximumLines,
        lines: [],
        ending: null,
      },
    });
  }

  async function read(type: "Start" | "Status"): Promise<void> {
    clearTimeout(timer);
    pending = true;
    const askedAt = origin;
    const askedCount = askedLines;
    const release = type === "Start" ? holdDefaultForStart() : undefined;
    try {
      const { snapshot } = await ask({
        type: "Analysis",
        game,
        ...target,
        ...(type === "Start" && engine !== undefined && { engine }),
        ...(type === "Start" && threat !== undefined && { threat }),
        action: type,
        line_count: askedCount,
        generation,
      });
      if (!active) return;
      if (
        snapshot.game === game &&
        snapshot.generation === generation &&
        askedCount === askedLines &&
        sameBoardPlace(snapshot, origin)
      ) {
        if (snapshot.state.type === "Searching") {
          maximumLines = snapshot.state.maximum_lines;
          name = snapshot.state.name;
        }
        show(snapshot);
        if (snapshot.state.type !== "Searching") {
          stop();
          return;
        }
      }
    } catch (reason) {
      if (active) {
        const message =
          reason instanceof Error ? reason.message : String(reason);
        show({
          game,
          revision: origin.revision,
          place: origin.place,
          generation,
          state: { type: "Failed", message },
        });
        stop();
      }
      return;
    } finally {
      pending = false;
      release?.();
    }
    if (origin !== askedAt || askedCount !== askedLines) {
      void read("Status");
    } else {
      timer = setTimeout(() => void read("Status"), 250);
    }
  }

  waiting();
  void read("Start");
  return {
    follow(next: BoardPlace, count: number) {
      if (!active || (sameBoardPlace(origin, next) && askedLines === count))
        return;
      origin = next;
      askedLines = count;
      waiting();
      if (!pending) void read("Status");
    },
    stop,
  };
}

export async function addVariation(
  row: VariationSource,
  moves: string[],
  draw: Game["draw"],
  tile = 1,
) {
  const { game, revision, place } = row;
  const { answer } =
    "generation" in row
      ? await ask({
          type: "AddEngineVariation",
          game,
          revision,
          generation: row.generation,
          ...(tile === 1 ? {} : { tile }),
          place,
          moves,
        })
      : await ask({
          type: "AddCloudVariation",
          game,
          revision,
          provider: row.provider,
          moves,
        });
  switch (answer.type) {
    case "Added":
      draw(answer.picture, row);
      return;
    case "Present":
      return "Already in notation.";
    case "Refused":
      return "Variation no longer available.";
  }
}

export function EngineAnalysis({
  game,
  origin,
  draw,
  inCheck,
  focused,
}: {
  game: number;
  origin: BoardPlace;
  draw: Game["draw"];
  inCheck: boolean;
  /** Whether the keys of the board go to this one. */
  focused: boolean;
}) {
  const number = use(AnalysisTile);
  const board = use(BoardIdentity);
  const identity = use(FaceIdentity);
  const search = useRef<ReturnType<typeof followAnalysis> | undefined>(
    undefined,
  );
  const {
    state: inventory,
    entries,
    localDefault,
    busy,
    startBlocked,
    reading,
    error,
    inspect,
    dialog,
  } = useEngineSettings(true);
  const [program, setProgram] =
    useState<Pick<EngineEntry, "name" | "path" | "test">>();
  const { available } = useCloudEngines();
  const display = useEngineDisplay();
  // Without a choice, or when the chosen engine is gone, the tile follows the default.
  const [chosen, setChosen] = useState(() => chosenEngines.get(identity));
  const cloudChoice = available.find((engine) => engine === chosen);
  const chosenLocal = entries?.find(({ path }) => path === chosen);
  const selected = chosenLocal ?? localDefault;
  const opening = use(StartFaceTasks);
  const [run, setRun] = useState<Run | undefined>(
    opening ? (cloudChoice ?? "Starting local") : undefined,
  );
  const [storedLines, setStoredLines] = useState(2);
  const cloudRun =
    run === "Starting local" || run === "Local" ? undefined : run;
  // An idle tile previews the engine it would start. A running tile keeps the one it started.
  const service = run ? cloudRun : cloudChoice;
  const lichessListed = available.includes("Lichess");
  const [showLine, setShowLine] = useState(() =>
    lichessLineTiles(board).has(number),
  );
  function toggleLine() {
    const tiles = lichessLineTiles(board);
    if (showLine) tiles.delete(number);
    else tiles.add(number);
    setShowLine(!showLine);
  }
  // Going to another position ends the threat, because the search then follows the game.
  const [threatAt, setThreatAt] = useState<BoardPlace>();
  const threat = threatAt !== undefined && sameBoardPlace(threatAt, origin);
  const extra = run === "Local" && showLine && lichessListed && !threat;
  const provider = cloudRun ?? (extra ? "Lichess" : undefined);
  const cloud = useCloudLookup(provider, game, origin.revision);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [askedLines, setAskedLines] = useState(requestedLines);
  const [maximumLines, setMaximumLines] = useState(5);
  function chooseLines(count: number) {
    if (service) return setStoredLines(count);
    requestedLines = count;
    setAskedLines(count);
  }
  const start = useCallback(
    (engine?: string) => {
      if (engine !== undefined) {
        chosenEngines.set(identity, engine);
        setChosen(engine);
      }
      if (engine === undefined) setRun(cloudChoice ?? "Starting local");
      else setRun(isCloudEngine(engine) ? engine : "Starting local");
    },
    [identity, cloudChoice],
  );
  useLayoutEffect(() => {
    if (search.current) {
      search.current.follow(origin, askedLines);
      return;
    }
    if (run !== "Starting local" || startBlocked) return;
    if (!selected) {
      setRun(undefined);
      return;
    }
    setRun("Local");
    // The UCI name need not match the file name. A new default applies only to the next start.
    const { path, name } = selected;
    search.current = followAnalysis(
      game,
      origin,
      askedLines,
      (next) => {
        if (next.state.type === "Searching") {
          setMaximumLines(next.state.maximum_lines);
          setProgram(
            next.state.name === name
              ? selected
              : { path, name: next.state.name },
          );
        } else {
          search.current = undefined;
          setRun(undefined);
        }
        setSnapshot(next);
      },
      name,
      number,
      chosenLocal?.path,
      threat ? origin.revision : undefined,
    );
  }, [
    game,
    origin,
    askedLines,
    selected,
    chosenLocal,
    startBlocked,
    number,
    run,
    threat,
  ]);
  useLayoutEffect(
    () => () => {
      search.current?.stop();
      search.current = undefined;
    },
    [],
  );
  const displayed =
    !service && snapshot?.game === game && sameBoardPlace(snapshot, origin)
      ? snapshot
      : undefined;
  const state = displayed?.state;
  const searching = state?.type === "Searching" ? state : undefined;
  const publish = use(PublishAnalysis);
  const running = run !== undefined && run !== "Starting local";
  const shown =
    running || program?.path === selected?.path ? program : selected;
  const toggleThreat = useCallback(() => {
    search.current?.stop();
    search.current = undefined;
    setThreatAt(threat ? undefined : origin);
    setRun("Starting local");
  }, [threat, origin]);
  const mayShowThreat = run === "Local" && !startBlocked && !inCheck;
  useLayoutEffect(() => {
    if (!focused || !mayShowThreat) return;
    const press = (event: KeyboardEvent) => {
      const { key, target, ctrlKey, altKey, metaKey, repeat } = event;
      if (key.toLowerCase() !== "x" || ctrlKey || altKey || metaKey || repeat)
        return;
      // The button that started the engine keeps the focus, so X counts there too. A press that
      // another engine tile has already handled counts here as well.
      if (
        event.isComposing ||
        (target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.closest("input, textarea, select"))) ||
        document.querySelector('dialog[open], [role="menu"], :popover-open')
      )
        return;
      event.preventDefault();
      toggleThreat();
    };
    document.addEventListener("keydown", press);
    return () => document.removeEventListener("keydown", press);
  }, [focused, mayShowThreat, toggleThreat]);
  function stop() {
    search.current?.stop();
    search.current = undefined;
    setThreatAt(undefined);
    setRun(undefined);
    setSnapshot(undefined);
    setNotice(undefined);
  }
  useLayoutEffect(() => {
    publish?.(identity, {
      running: run !== undefined,
      engine: service ?? (running ? program?.path : selected?.path),
      start,
    });
    return () => publish?.(identity, undefined);
  }, [
    identity,
    publish,
    run,
    running,
    service,
    start,
    program?.path,
    selected?.path,
  ]);
  // A tablebase answer has no search depth to report.
  const storedDepth =
    cloud?.type === "Evaluated" &&
    (cloud.depth === null ? "tablebase" : `depth ${cloud.depth}`);
  const measurements =
    service && storedDepth
      ? `Stored · ${storedDepth}`
      : searching &&
        !searching.ending &&
        searchMeasurements({
          depth: searching.depth,
          nodes: display.nodes ? searching.nodes : null,
          nodesPerSecond: display.speed ? searching.nodes_per_second : null,
          threads: searching.threads,
        });
  const memory = searching?.hash && `${searching.hash} MB of memory`;
  const lineLimit = service ? cloudEngines[service].lines : maximumLines;
  const shownLines = service
    ? Math.min(storedLines, lineLimit)
    : (searching?.line_count ?? Math.min(askedLines, maximumLines));

  const [notice, setNotice] = useState<{
    row: VariationSource;
    notation: string;
    message: string;
  }>();
  const lastClick = useRef(0);
  const [menu, setMenu] = useState<{
    point: MenuPoint;
    trigger: HTMLElement;
    line: MenuLine | undefined;
  }>();
  const closeMenu = useCallback(
    (reason: "dismiss" | "outside") => {
      setMenu(undefined);
      if (reason === "dismiss") menu?.trigger.focus({ preventScroll: true });
    },
    [menu],
  );
  const placement = useMemo(() => menu && { point: menu.point }, [menu]);
  function openMenu(event: MouseEvent<HTMLElement>, line?: MenuLine) {
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget;
    const { left, bottom } = trigger.getBoundingClientRect();
    setMenu({
      trigger,
      // A click from the keyboard has no position.
      point: event.clientX
        ? { x: event.clientX, y: event.clientY }
        : { x: left, y: bottom },
      line,
    });
  }
  async function copyToNotation({ row, moves, notation }: MenuLine) {
    const click = ++lastClick.current;
    setNotice(undefined);
    const message = await addVariation(row, moves, draw, number).catch(
      errorText,
    );
    if (message && click === lastClick.current)
      setNotice({ row, notation, message });
  }
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 3000);
    return () => clearTimeout(timer);
  }, [notice]);
  const unlisted = cloudRun !== undefined && !available.includes(cloudRun);
  const lineUnlisted = showLine && !lichessListed;
  useLayoutEffect(() => {
    // Removing a cloud engine ends its lookups here. Nothing starts in its place, and adding
    // it back waits for the player to start it again.
    if (unlisted) {
      setRun(undefined);
      setNotice(undefined);
    }
    if (lineUnlisted) setShowLine(false);
  }, [unlisted, lineUnlisted]);
  const localLines = searching?.lines ?? [];
  const cloudLines =
    cloud?.type === "Evaluated"
      ? cloud.lines.slice(0, extra ? 1 : shownLines)
      : [];
  const localNotice = notice && "generation" in notice.row;
  const besideLine =
    notice &&
    sameBoardPlace(notice.row, origin) &&
    ("generation" in notice.row
      ? notice.row.generation === displayed?.generation &&
        localLines.some((line) => line.notation === notice.notation)
      : notice.row.provider === provider &&
        cloudLines.some((line) => line.notation === notice.notation));
  const message = notice && notice.row.game === game && (
    <span className={feedback} role="status">
      {notice.message}
    </span>
  );

  const showOnBoard = use(ShowOnBoard);
  const shownRows = [...cloudLines, ...localLines];
  const listed = shownRows.length > 0;
  const list = useRef<HTMLOListElement>(null);
  const pointer = useRef<{ x: number; y: number }>(undefined);
  const [shownStep, setShownStep] = useState<LineStep>();
  const leaveLines = useCallback(() => {
    if (!pointer.current) return;
    pointer.current = undefined;
    setShownStep(undefined);
    showOnBoard?.(undefined);
  }, [showOnBoard]);
  // After a move in the game, or without rows, the board waits for the pointer to move again.
  useLayoutEffect(() => leaveLines, [leaveLines, origin, listed]);
  function showStep() {
    if (!pointer.current) return;
    const { x, y } = pointer.current;
    const target = document.elementFromPoint(x, y);
    const rows = [...(list.current?.children ?? [])];
    const line = shownRows[rows.findIndex((row) => row.contains(target))];
    const move = target?.closest<HTMLElement>("[data-step]");
    // Beside the moves of a line, its first move shows.
    const step = line?.steps[Number(move?.dataset["step"] ?? 0)];
    setShownStep(step);
    showOnBoard?.(step);
  }
  // The engine can change the lines under a pointer that rests on them.
  useLayoutEffect(showStep);

  function variation(line: AnalysisLine, row: VariationSource) {
    const local = "generation" in row;
    const open = (event: MouseEvent<HTMLElement>) =>
      openMenu(event, { row, moves: line.moves, notation: line.notation });
    return (
      <li
        key={`${local}/${line.notation}`}
        aria-label={!local && extra ? "Lichess line" : undefined}
      >
        <button
          type="button"
          aria-haspopup="menu"
          onClick={open}
          onContextMenu={open}
        >
          <strong>{line.evaluation}</strong>
          {display.chances && line.chances && (
            <small
              className={stored}
              title="White's expected score, then White's wins, draws and losses in percent"
            >
              {line.chances}
            </small>
          )}
          <span>
            {line.steps.map((step, index) => (
              // A move belongs to its place in the line.
              <Fragment key={`${index}/${step.text}`}>
                {index > 0 && " "}
                <span
                  data-step={index}
                  data-shown={step === shownStep || undefined}
                >
                  {step.text}
                </span>
              </Fragment>
            ))}
          </span>
          {!local && extra && storedDepth && (
            <small className={stored} title={`Lichess · ${storedDepth}`}>
              <Cloud aria-label="Lichess" /> {cloud.depth}
            </small>
          )}
        </button>
        {besideLine &&
          local === localNotice &&
          notice.notation === line.notation &&
          message}
      </li>
    );
  }
  const label = service
    ? cloudEngines[service].name
    : shown && engineLabel(shown, inventory.offers);
  const tile =
    !service && !shown ? (
      <section className={panel} aria-label="Engine analysis">
        <header>
          <h2>{entries ? "Set up an engine" : "Engine analysis"}</h2>
        </header>
        <div className={setup}>
          {/* The entry of an engine reports its own failed install. */}
          {error && !inventory.retry && <p role="alert">{error}</p>}
          {entries ? (
            <EngineSetup state={inventory} busy={busy} />
          ) : busy ? (
            "Loading engines…"
          ) : (
            <button
              type="button"
              className="actionButton"
              onClick={readEngines}
            >
              Retry
            </button>
          )}
        </div>
      </section>
    ) : (
      <section
        className={panel}
        aria-label={service ? cloudEngines[service].name : "Engine analysis"}
        onContextMenu={openMenu}
        onPointerMove={({ clientX: x, clientY: y }) => {
          pointer.current = { x, y };
          showStep();
        }}
        onPointerLeave={leaveLines}
      >
        <header>
          <IconButton
            name={running ? "Stop engine" : "Start engine"}
            icon={running ? Square : Play}
            {...(service && !running && { title: cloudDisclosure(service) })}
            disabled={!running && !service && startBlocked}
            onClick={running ? stop : () => start()}
          />
          <h2
            title={
              service ? cloudDisclosure(service) : `${label} · ${shown?.path}`
            }
          >
            {label}
          </h2>
          {threat && <mark>Threat</mark>}
          {measurements && (
            <small title={memory ? `${measurements} · ${memory}` : undefined}>
              {measurements}
            </small>
          )}
          <div className={lineControls}>
            {!service && lichessListed && (
              <IconButton
                name="Show Lichess line"
                icon={Cloud}
                pressed={showLine}
                title={
                  showLine
                    ? "Turn off the Lichess line for this board"
                    : "Show Lichess line. Automatically sends each position (FEN) to Lichess while this engine runs. Stays on for this board."
                }
                onClick={toggleLine}
              />
            )}
            {!service && shown && (
              <IconButton
                name={`Settings for ${label}`}
                icon={Settings}
                disabled={busy && reading !== shown.path}
                onClick={() => inspect(shown.path, label)}
              />
            )}
            <IconButton
              name="Fewer lines"
              icon={Minus}
              disabled={shownLines <= 1}
              onClick={() => chooseLines(shownLines - 1)}
            />
            <output aria-label="Engine lines">{shownLines}</output>
            <IconButton
              name="More lines"
              icon={Plus}
              disabled={shownLines >= lineLimit}
              onClick={() => chooseLines(shownLines + 1)}
            />
          </div>
        </header>
        {!besideLine && message}
        {state?.type === "Failed" && <p role="alert">{state.message}</p>}
        {!running && state?.type !== "Failed" && (
          <p>
            {service
              ? cloudDisclosure(service)
              : "Start the engine to analyse this position."}
          </p>
        )}
        {searching && localLines.length === 0 && (
          <p>{searching.ending ?? "Analysing…"}</p>
        )}
        {cloudRun && !cloud && <p role="status">Looking up saved analysis…</p>}
        {cloudRun && cloud?.type === "Missing" && (
          <p role="status">No stored evaluation for this position.</p>
        )}
        {cloud?.type === "Refused" && <p role="alert">{cloud.reason}</p>}
        {listed && (
          <ol ref={list}>
            {provider &&
              cloudLines.map((line) =>
                variation(line, {
                  game,
                  revision: origin.revision,
                  place: origin.place,
                  provider,
                }),
              )}
            {displayed && localLines.map((line) => variation(line, displayed))}
          </ol>
        )}
      </section>
    );
  return (
    <>
      {tile}
      {menu && placement && (
        <Menu
          name="Engine tools"
          placement={placement}
          onClose={closeMenu}
          entries={[
            ...(menu.line && !threat
              ? [
                  {
                    name: "Copy to notation",
                    disabled: false,
                    run: () => menu.line && void copyToNotation(menu.line),
                  },
                  { separator: "lines" },
                ]
              : []),
            {
              name: "Increase number of lines",
              disabled: shownLines >= lineLimit,
              staysOpen: true,
              run: () => chooseLines(shownLines + 1),
            },
            {
              name: "Decrease number of lines",
              disabled: shownLines <= 1,
              staysOpen: true,
              run: () => chooseLines(shownLines - 1),
            },
            ...(service
              ? []
              : [{ separator: "display" }, ...shownParts(display)]),
            { separator: "engine" },
            ...(service
              ? []
              : [
                  {
                    name: "Analyse threat",
                    shortcut: "X",
                    checked: threat,
                    disabled: !mayShowThreat,
                    run: toggleThreat,
                  },
                ]),
            {
              name: running ? "Stop engine" : "Start engine",
              disabled: !running && !service && startBlocked,
              run: running ? stop : () => start(),
            },
            ...(!service && shown
              ? [
                  {
                    name: "Engine settings…",
                    disabled: busy && reading !== shown.path,
                    run: () =>
                      inspect(shown.path, engineLabel(shown, inventory.offers)),
                  },
                ]
              : []),
          ]}
        />
      )}
      {dialog}
    </>
  );
}
