import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type EngineState, readEngineControls, runEngine } from "./engine";

const rust = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  made: [] as {
    asked: unknown[];
    heard: string[];
    commands: string[];
    freed: boolean;
    known: boolean;
    refusal: string | undefined;
    crashed: boolean;
  }[],
}));
// The real module is compiled from crates/browser, whose own tests cover the exchange.
vi.mock("./rust/zobrist_browser", () => ({
  default: rust.load,
  BrowserEngine: class {
    asked: unknown[] = [];
    heard: string[] = [];
    commands = ["uci"];
    freed = false;
    known = false;
    refusal: string | undefined;
    crashed = false;
    constructor(pgn: string, place: Uint32Array, ...rest: unknown[]) {
      this.asked.push([pgn, [...place], ...rest]);
      rust.made.push(this);
    }
    follow(pgn: string, place: Uint32Array, ...rest: unknown[]) {
      this.asked.push([pgn, [...place], ...rest]);
      this.commands.push("stop");
    }
    receive(line: string) {
      if (this.refusal) throw this.refusal;
      if (this.crashed) throw new Error("unreachable");
      this.heard.push(line);
    }
    takeCommands() {
      return this.commands.splice(0);
    }
    identified() {
      return this.known;
    }
    picture() {
      return `{"depth":${this.heard.length}}`;
    }
    free() {
      if (this.crashed) throw new Error("recursive use of an object");
      this.freed = true;
    }
  },
  EngineControls: class {
    constructor(readonly output: string[]) {}
  },
}));

const workers: FakeWorker[] = [];
class FakeWorker {
  sent: string[] = [];
  ended = false;
  onerror?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  constructor(readonly file: string) {
    workers.push(this);
  }
  postMessage(command: string) {
    this.sent.push(command);
  }
  terminate() {
    this.ended = true;
  }
}

const start = { pgn: "1. e4 e5 *", place: [0] };
const failed = {
  type: "Failed",
  message: "The engine could not start. Reload the page and try again.",
};
const download = vi.fn(async () => new Response("engine"));
let shown: EngineState[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("fetch", download);
  workers.length = 0;
  rust.made.length = 0;
  shown = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run() {
  const engine = runEngine(start, 2, (state) => shown.push(state));
  await vi.waitFor(() => {
    if (!workers[0]?.sent.length) throw new Error("not started");
  });
  const [worker] = workers;
  const [made] = rust.made;
  if (!worker || !made) throw new Error("not started");
  return { engine, worker, made };
}

test("Stockfish hears what Rust says and Rust hears every line of it", async () => {
  const { worker, made } = await run();
  expect(worker.file).toBe("/assets/stockfish-19-lite-single.js");
  expect(worker.sent).toEqual(["uci"]);
  expect(made.asked).toEqual([["1. e4 e5 *", [0], false, 2, "{}"]]);
  expect(shown).toEqual([{ type: "Searching" }]);

  made.commands.push("isready");
  worker.onmessage?.({ data: "id name Stockfish" });
  worker.onmessage?.({ data: "uciok" });
  expect(made.heard).toEqual(["id name Stockfish", "uciok"]);
  expect(worker.sent).toEqual(["uci", "isready"]);
});

test("many lines of the engine are drawn as one picture", async () => {
  const { worker } = await run();
  for (const data of ["info depth 1", "info depth 2", "info depth 3"])
    worker.onmessage?.({ data });
  expect(shown).toHaveLength(1);
  vi.advanceTimersByTime(250);
  expect(shown.slice(1)).toEqual([
    { type: "Searching", picture: { depth: 3 } },
  ]);
});

test("the search follows a move at once", async () => {
  const { engine, worker, made } = await run();
  engine.follow({ pgn: "1. e4 e5 *", place: [0, 0] }, 3);
  expect(made.asked.at(-1)).toEqual(["1. e4 e5 *", [0, 0], false, 3]);
  expect(worker.sent).toEqual(["uci", "stop"]);
  expect(shown).toHaveLength(2);
});

test("a move played while the engine loads is the one it starts with", async () => {
  const engine = runEngine(start, 2, (state) => shown.push(state));
  engine.follow({ pgn: "1. d4 *", place: [] }, 1);
  await vi.waitFor(() => expect(rust.made).toHaveLength(1));
  expect(rust.made[0]?.asked).toEqual([["1. d4 *", [], false, 1, "{}"]]);
});

test("a threat and the kept settings reach Rust at the start", async () => {
  const threat = { ...start, threat: true };
  runEngine(threat, 2, () => {}, '{"Hash":"64"}');
  await vi.waitFor(() => expect(rust.made).toHaveLength(1));
  expect(rust.made[0]?.asked).toEqual([
    ["1. e4 e5 *", [0], true, 2, '{"Hash":"64"}'],
  ]);
});

test("the settings come from an engine that ends once it has told them", async () => {
  const reading = readEngineControls(new AbortController().signal);
  await vi.waitFor(() => expect(workers[0]?.sent).toEqual(["uci"]));
  const [worker] = workers;
  for (const data of ["id name Stockfish", "option name Hash", "uciok"])
    worker?.onmessage?.({ data });
  expect(await reading).toEqual({
    output: ["id name Stockfish", "option name Hash", "uciok"],
  });
  expect(worker?.ended).toBe(true);
});

test("settings that never come say so", async () => {
  const reading = readEngineControls(new AbortController().signal);
  const refused = expect(reading).rejects.toThrow(failed.message);
  await vi.waitFor(() => expect(workers).toHaveLength(1));
  vi.advanceTimersByTime(60_000);
  await refused;
  expect(workers[0]?.ended).toBe(true);
});

test("settings whose download stalls say so and start no worker later", async () => {
  let arrive = (_: Response) => {};
  download.mockReturnValueOnce(
    new Promise((resolve) => {
      arrive = resolve;
    }),
  );
  const reading = readEngineControls(new AbortController().signal);
  const refused = expect(reading).rejects.toThrow(failed.message);
  await vi.advanceTimersByTimeAsync(60_000);
  await refused;
  arrive(new Response("engine"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(workers).toEqual([]);
});

test("the end of the session ends the engine that tells its settings", async () => {
  const session = new AbortController();
  const refused = expect(readEngineControls(session.signal)).rejects.toThrow(
    failed.message,
  );
  await vi.waitFor(() => expect(workers).toHaveLength(1));
  session.abort();
  await refused;
  expect(workers[0]?.ended).toBe(true);
});

test("Stop ends the worker, and nothing is drawn after it", async () => {
  const { engine, worker, made } = await run();
  worker.onmessage?.({ data: "info depth 1" });
  engine.stop();
  expect(worker.ended).toBe(true);
  expect(made.freed).toBe(true);
  worker.onmessage?.({ data: "info depth 2" });
  vi.advanceTimersByTime(60_000);
  expect(shown).toEqual([{ type: "Searching" }]);
});

test("Stop during the download never starts a worker", async () => {
  const file = new Response("engine");
  download.mockResolvedValueOnce(file);
  runEngine(start, 2, (state) => shown.push(state)).stop();
  // On a slow machine the download would otherwise begin in the next test.
  await vi.waitFor(() => expect(file.bodyUsed).toBe(true));
  await vi.advanceTimersByTimeAsync(1000);
  expect(workers).toEqual([]);
  expect(shown).toEqual([{ type: "Searching" }]);
});

test("a missing engine file is told at once", async () => {
  download.mockResolvedValueOnce(new Response(null, { status: 404 }));
  runEngine(start, 2, (state) => shown.push(state));
  await vi.waitFor(() =>
    expect(shown).toEqual([{ type: "Searching" }, failed]),
  );
  expect(workers).toEqual([]);
});

test("an engine that stays silent for a minute has failed", async () => {
  const { worker } = await run();
  vi.advanceTimersByTime(60_000);
  expect(shown.at(-1)).toEqual(failed);
  expect(worker.ended).toBe(true);
});

test("an engine that introduced itself may think for longer than a minute", async () => {
  const { worker, made } = await run();
  made.known = true;
  vi.advanceTimersByTime(60_000);
  expect(worker.ended).toBe(false);
  expect(shown).toEqual([{ type: "Searching" }]);
});

test("a refusal of Rust ends the engine and reaches the player", async () => {
  const { worker, made } = await run();
  made.refusal = "This engine does not support Chess960 castling.";
  worker.onmessage?.({ data: "uciok" });
  expect(shown.at(-1)).toEqual({
    type: "Failed",
    message: "This engine does not support Chess960 castling.",
  });
  expect(worker.ended).toBe(true);
});

test("a crash of Rust ends the engine and lets the player start it again", async () => {
  const { engine, worker, made } = await run();
  made.crashed = true;
  worker.onmessage?.({ data: "uciok" });
  expect(shown.at(-1)).toEqual({
    type: "Failed",
    message: "The engine stopped.",
  });
  expect(worker.ended).toBe(true);
  expect(() => engine.stop()).not.toThrow();
});
