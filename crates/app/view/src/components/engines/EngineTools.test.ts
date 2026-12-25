import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type AnalysisTarget, Answered } from "../../component";
import type { MenuAction, MenuEntries } from "../../controls/Menu";
import { chosenEngines, EngineTools } from "./EnginesPage";

const ask = vi.hoisted(() => vi.fn());
vi.mock("../../ipc", () => ({ ask }));
const toolbar = vi.hoisted(() => vi.fn());
vi.mock("../../controls/ToolbarButton", () => ({ ToolbarButton: toolbar }));
const stockfish = "/programs/stockfish";
const leela = "/programs/lc0";
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_: unknown, current: () => object) =>
    Array.isArray(current())
      ? current()
      : {
          entries: [
            {
              name: "stockfish",
              path: "/programs/stockfish",
              is_default: true,
            },
            { name: "lc0", path: "/programs/lc0", is_default: false },
          ],
          error: "",
        },
}));

afterEach(() => {
  vi.resetAllMocks();
});

const close = vi.fn();
const showPage = vi.fn();

function target(engine: string, running: boolean) {
  return {
    tile: {},
    control: { engine, running, start: vi.fn() },
    reveal: vi.fn(),
  } satisfies AnalysisTarget;
}

function board(
  targets: AnalysisTarget[],
  add?: () => object,
  answered = (_: string) => true,
) {
  const tools = createElement(EngineTools, { targets, add, close, showPage });
  renderToStaticMarkup(createElement(Answered, { value: answered }, tools));
  const [properties] = toolbar.mock.lastCall ?? [];
  const { active, run, entries } = properties as {
    active: boolean;
    run: (() => void) | undefined;
    entries: MenuEntries;
  };
  const actions = entries.filter(
    (entry): entry is MenuAction => "run" in entry,
  );
  const entry = (name: string) => {
    const found = actions.find((action) => action.name === name);
    if (!found) throw Error(`No entry ${name}`);
    return found;
  };
  return { active, run, entry, names: actions.map(({ name }) => name) };
}

test("a click on an engine opens it in a new tile and leaves the default alone", () => {
  const tile = {};
  const add = vi.fn(() => tile);
  const running = target(stockfish, true);
  const { entry } = board([running], add);
  expect(entry("Stockfish").checked).toBe(true);
  expect(entry("Stockfish").shortcut).toBe("Default");
  expect(entry("Leela Chess Zero").checked).toBe(false);
  entry("Leela Chess Zero").run();
  expect(add).toHaveBeenCalledOnce();
  expect(chosenEngines.get(tile)).toBe(leela);
  expect(close).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
});

test("a click on a running engine closes only its tile", () => {
  const local = target(stockfish, true);
  const cloud = target("Lichess", true);
  const add = vi.fn(() => ({}));
  const { entry } = board([local, cloud], add);
  expect(entry("Lichess Engine").checked).toBe(true);
  entry("Lichess Engine").run();
  expect(close).toHaveBeenCalledExactlyOnceWith([cloud.tile]);
  expect(add).not.toHaveBeenCalled();
});

test("a click closes every tile that runs the engine in one step", () => {
  const first = target(stockfish, true);
  const second = target(stockfish, true);
  board([first, second]).entry("Stockfish").run();
  expect(close).toHaveBeenCalledExactlyOnceWith([first.tile, second.tile]);
});

test("a stopped tile takes the chosen engine before another tile opens", () => {
  const first = target(leela, false);
  const second = target("ChessDB", false);
  const { entry } = board(
    [first, second],
    vi.fn(() => ({})),
  );
  entry("ChessDB").run();
  expect(second.control.start).toHaveBeenCalledExactlyOnceWith("ChessDB");
  entry("Stockfish").run();
  expect(first.reveal).toHaveBeenCalledOnce();
  expect(first.control.start).toHaveBeenCalledExactlyOnceWith(stockfish);
});

test("the button turns the default engine on and off, whatever else runs", () => {
  const cloud = target("ChessDB", true);
  const tile = {};
  const add = vi.fn(() => tile);
  const off = board([cloud], add);
  expect(off.active).toBe(false);
  off.run?.();
  expect(add).toHaveBeenCalledOnce();
  expect(chosenEngines.get(tile)).toBe(stockfish);
  expect(close).not.toHaveBeenCalled();
  const local = target(stockfish, true);
  const on = board([cloud, local], add);
  expect(on.active).toBe(true);
  on.run?.();
  expect(close).toHaveBeenCalledExactlyOnceWith([local.tile]);
});

test("a full board can still close engines but opens no other", () => {
  const running = target(stockfish, true);
  const { entry, run, names } = board([running]);
  expect(entry("Stockfish").disabled).toBe(false);
  expect(entry("ChessDB").disabled).toBe(true);
  expect(run).toBeDefined();
  expect(names).not.toContain("Add engine tile");
  expect(board([target("ChessDB", true)]).run).toBeUndefined();
});

test("Install engine… opens the page Engines and no file dialog", () => {
  board([target(stockfish, true)])
    .entry("Install engine…")
    .run();
  expect(showPage).toHaveBeenCalledOnce();
  expect(ask).not.toHaveBeenCalled();
});

test("the web app offers its engine and nothing that needs a desktop", () => {
  const { names } = board(
    [target(stockfish, false)],
    undefined,
    (type) => type === "Analysis" || type === "EngineInventory",
  );
  expect(names).toEqual(["Stockfish", "Leela Chess Zero", "Engine settings…"]);
});
