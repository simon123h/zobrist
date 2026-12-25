import type { AnalysisState } from "../generated/AnalysisState";
import type {
  BrowserEngine,
  BrowserReview,
  EngineControls,
} from "./rust/zobrist_browser";

/** The game on the board and the selected move in it. */
export type EnginePlace = {
  pgn: string;
  place: number[];
  /** Whether to look for what the opponent threatens there. */
  threat?: boolean;
};

export type EnginePicture = Extract<AnalysisState, { type: "Searching" }>;

export type EngineState =
  | { type: "Searching"; picture?: EnginePicture }
  | { type: "Failed"; message: string };

const program = "/assets/stockfish-19-lite-single";
const notStarted = "The engine could not start. Reload the page and try again.";
/** A slow connection needs this long for the engine. */
const loadingTime = 60_000;
/** The engine writes many lines per second, and a player reads none of them that fast. */
const drawingPause = 250;

/** Loads the Rust side and the engine, so that a missing file shows before a worker starts. */
async function load() {
  const rust = await import("./rust/zobrist_browser");
  await rust.default();
  // The worker does not tell when its second file is missing. It then finds this one in the
  // cache of the browser.
  const file = await fetch(`${program}.wasm`);
  if (!file.ok) throw new Error("Missing engine");
  await file.arrayBuffer();
  return rust;
}

/** Asks an engine of its own for the settings it offers, until the session has ended. */
export async function readEngineControls(
  ended: AbortSignal,
): Promise<EngineControls> {
  let worker: Worker | undefined;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const givenUp = new Promise<never>((_, reject) => {
    waiting = setTimeout(reject, loadingTime);
    ended.addEventListener("abort", reject, { once: true });
  });
  async function read() {
    const rust = await load();
    // The download can arrive after the player was told that it did not.
    if (over) throw new Error(notStarted);
    const engine = new Worker(`${program}.js`);
    worker = engine;
    const output: string[] = [];
    await new Promise<void>((resolve, reject) => {
      engine.onerror = reject;
      engine.onmessage = ({ data }: MessageEvent<unknown>) => {
        output.push(String(data));
        if (data === "uciok") resolve();
      };
      engine.postMessage("uci");
    });
    return new rust.EngineControls(output);
  }
  try {
    return await Promise.race([read(), givenUp]);
  } catch {
    throw new Error(notStarted);
  } finally {
    over = true;
    clearTimeout(waiting);
    worker?.terminate();
  }
}

type Rust = typeof import("./rust/zobrist_browser");
/** The Rust side of one worker. It reads the lines of the engine and chooses the commands. */
type Conversation = Pick<
  BrowserEngine,
  "receive" | "takeCommands" | "identified" | "free"
>;

/**
 * Runs Stockfish in a worker on the player's device and only carries text between it and Rust.
 * `heard` runs after each line of the engine.
 */
function runWorker<Side extends Conversation>(
  begin: (rust: Rust) => Side,
  heard: (side: Side) => void,
  failed: (message: string) => void,
) {
  let active = true;
  let side: Side | undefined;
  let worker: Worker | undefined;
  const loading = setTimeout(() => {
    if (!side?.identified()) fail(notStarted);
  }, loadingTime);

  function endWorker() {
    clearTimeout(loading);
    if (!worker) return;
    // An error that is already on its way would take back what the engine has found.
    worker.onerror = null;
    worker.terminate();
    worker = undefined;
  }

  function stop() {
    active = false;
    endWorker();
    const last = side;
    side = undefined;
    try {
      last?.free();
    } catch {
      // Rust does not let go of an engine that it was using when it crashed.
    }
  }

  function fail(message: string) {
    if (!active) return;
    stop();
    failed(message);
  }

  /** Lets Rust act, then sends what it wants to say. Rust refuses with a text for the player. */
  function carry(act: (side: Side) => void) {
    if (!side) return;
    try {
      act(side);
      for (const command of side.takeCommands()) worker?.postMessage(command);
    } catch (reason) {
      fail(typeof reason === "string" ? reason : "The engine stopped.");
    }
  }

  async function start() {
    const rust = await load();
    if (!active) return;
    worker = new Worker(`${program}.js`);
    worker.onerror = () => fail(notStarted);
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      carry((side) => side.receive(String(data)));
      if (side) heard(side);
    };
    try {
      side = begin(rust);
    } catch (reason) {
      fail(typeof reason === "string" ? reason : notStarted);
    }
    carry(() => {});
  }

  start().catch(() => fail(notStarted));
  return { carry, endWorker, stop };
}

/**
 * Searches the position on the board and follows it. The settings are the text that the
 * `EngineControls` gave the page to keep.
 */
export function runEngine(
  board: EnginePlace,
  lineCount: number,
  show: (state: EngineState) => void,
  settings = "{}",
) {
  let drawing: ReturnType<typeof setTimeout> | undefined;

  const draw = (engine: BrowserEngine) =>
    show({ type: "Searching", picture: JSON.parse(engine.picture()) });

  show({ type: "Searching" });
  const { carry, stop } = runWorker(
    (rust) =>
      new rust.BrowserEngine(
        board.pgn,
        Uint32Array.from(board.place),
        board.threat ?? false,
        lineCount,
        settings,
      ),
    () => {
      drawing ??= setTimeout(() => {
        drawing = undefined;
        carry(draw);
      }, drawingPause);
    },
    (message) => {
      clearTimeout(drawing);
      show({ type: "Failed", message });
    },
  );
  return {
    follow(next: EnginePlace, count: number) {
      board = next;
      lineCount = count;
      carry((engine) => {
        const { pgn, place, threat = false } = board;
        engine.follow(pgn, Uint32Array.from(place), threat, lineCount);
        draw(engine);
      });
    },
    stop() {
      clearTimeout(drawing);
      stop();
    },
  };
}

/**
 * Sends an engine of its own through the main line of a game, with this many milliseconds for
 * each position. It ends by itself once nobody wants the result any more.
 */
export function runReview(
  pgn: string,
  thinkingTime: number,
  settings: string,
  wanted: () => boolean,
  failed: (message: string) => void,
) {
  let done = 0;
  let result: BrowserReview | undefined;
  const { endWorker, stop } = runWorker(
    (rust) => new rust.BrowserReview(pgn, thinkingTime, settings),
    (review) => {
      done = review.done();
      if (!wanted()) stop();
      else if (review.finished()) {
        endWorker();
        result = review;
      }
    },
    failed,
  );
  return {
    /** The number of positions that the engine has seen. */
    done: () => done,
    /** What the engine found, once it has seen every position. It is gone after a stop. */
    result: () => result,
    stop,
  };
}
