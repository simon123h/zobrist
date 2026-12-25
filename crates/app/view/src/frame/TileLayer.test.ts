import { createElement, type EffectCallback, use, useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { StartFaceTasks } from "../component";
import { copyTiles, useTiles } from "./TileLayer";

// Server rendering has no ResizeObserver. Supply the measured page and commit the layout.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial = { width: 980, height: 720, gap: 6 }) =>
      react.useState(initial),
    useLayoutEffect: (effect: EffectCallback) => effect(),
  };
});

const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function Engine() {
  return use(StartFaceTasks) ? "Start requested" : "Idle engine";
}

const startComparison = vi.fn();

function newBoard() {
  const identity = {};
  copyTiles(undefined, identity, vi.fn());
  return identity;
}

function render(identity: object, compare: boolean, ...actions: string[]) {
  function Board() {
    const tiles = useTiles(vi.fn(), identity, compare, startComparison);
    const step = useRef(0);
    const action = actions[step.current++];
    if (action === "Extra engine") tiles.analysis.add?.();
    else if (action === "Close engines")
      tiles.analysis.close(tiles.analysis.targets.map(({ tile }) => tile));
    else if (action === "Close comparison") tiles.databases.closeComparison?.();
    else if (action) {
      const entry = [...tiles.view, ...tiles.layout].find(
        (item) => "run" in item && item.name === action,
      );
      if (!entry || !("run" in entry) || entry.disabled)
        throw new Error(`Missing action: ${action}`);
      entry.run();
    }
    return tiles.layer(
      { Engine: { content: createElement(Engine), controls: [] } },
      false,
    );
  }
  return renderToStaticMarkup(createElement(Board));
}

test("a fresh board starts with only Board and Notation and stays independent of a copy", () => {
  const board = {};
  const initial = render(board, false);
  expect(initial).toContain('aria-label="Board"');
  expect(initial).toContain('aria-label="Notation"');
  expect(initial).not.toContain('aria-label="Engine"');
  expect(initial).not.toContain('aria-label="Database"');
  expect(render(board, false, "Comments", "Notation")).not.toContain(
    'aria-label="Notation"',
  );
  const copy = {};
  copyTiles(board, copy, vi.fn());
  expect(render(copy, false)).toContain('aria-label="Comments"');
  expect(render(copy, false, "Comments", "Notation")).toContain(
    'aria-label="Notation"',
  );
  expect(render(board, false)).toContain('aria-label="Comments"');
  expect(render(board, false)).not.toContain('aria-label="Notation"');
});

test("each tile can be moved by its own grip unless it stands alone", () => {
  const board = {};
  const withReferences = render(board, false, "Add database", "Add database");
  expect(withReferences).toContain('aria-label="Move Board"');
  expect(withReferences).toContain('aria-label="Move Database"');
  expect(withReferences).toContain('aria-label="Move Database 2"');
  expect(render(newBoard(), false, "Notation")).not.toContain(
    'aria-label="Move Board"',
  );
});

test("a split opens a comparison once and respects a manually closed comparison on return", () => {
  const board = {};
  expect(render(board, true)).toContain('aria-label="Database"');
  expect(render(board, true, "Close comparison")).not.toContain(
    'aria-label="Database"',
  );
  expect(render(board, true)).not.toContain('aria-label="Database"');
  expect(render(board, true, "Compare below board")).toContain(
    'aria-label="Database"',
  );
});

test("returning to a split or arranging existing tiles does not restart a search", () => {
  const board = {};
  render(board, true);
  expect(render(board, true, "Engine")).toContain("Start requested");
  expect(render(board, true, "Arrange automatically")).toContain("Idle engine");
  expect(render(board, true, "Compare below board")).toContain("Idle engine");
});

test("several engine tiles close together, in an automatic and in a custom layout", () => {
  const board = {};
  const opened = render(board, false, "Extra engine", "Extra engine");
  expect(opened).toContain('aria-label="Engine"');
  expect(opened).toContain('aria-label="Engine 2"');
  expect(render(board, false, "Close engines")).not.toContain("Engine");
  render(board, true, "Compare below board", "Extra engine", "Extra engine");
  const closed = render(board, true, "Close engines");
  expect(closed).toContain('aria-label="Database"');
  expect(closed).not.toContain("Engine");
});

test("a new board inherits the engine tile without starting another search", () => {
  const board = {};
  const copy = {};
  expect(render(board, false, "Engine")).toContain("Start requested");
  copyTiles(board, copy, vi.fn());
  expect(render(copy, false)).toContain("Idle engine");
});

test("a saved layout takes precedence over the last game without rearranging open boards", () => {
  const active = {};
  const untouched = {};
  render(active, false, "Comments");
  render(untouched, false);
  expect(
    render(newBoard(), false, "Engine", "Save as default layout"),
  ).toContain("Default layout saved");
  const next = {};
  copyTiles(active, next, vi.fn());
  expect(render(next, false)).toContain("Idle engine");
  expect(render(next, false)).not.toContain('aria-label="Comments"');
  expect(render(active, false)).toContain('aria-label="Comments"');
  expect(render(untouched, false)).not.toContain("Idle engine");
  expect(render(newBoard(), false)).toContain("Idle engine");
  render(next, false, "Engine");
  expect(render(newBoard(), false)).toContain("Idle engine");
});

test("forgetting the default leaves the board alone and restores normal inheritance", () => {
  const board = {};
  render(board, false, "Add database", "Save as default layout");
  expect(render(newBoard(), false)).toContain('aria-label="Database"');
  expect(render(board, false, "Forget default layout")).toContain(
    "Default layout forgotten",
  );
  expect(render(board, false)).toContain('aria-label="Database"');
  expect(render(newBoard(), false)).not.toContain('aria-label="Database"');
  const next = {};
  copyTiles(board, next, vi.fn());
  expect(render(next, false)).toContain('aria-label="Database"');
});

test("a matching live reference can be copied without storing its selection in the layout", () => {
  const active = {};
  render(active, false, "Add database", "Save as default layout");
  render(active, false, "Comments");
  const next = {};
  const copy = vi.fn();
  copyTiles(active, next, copy);
  const reference = { name: "Database", kind: "Database" };
  expect(copy).toHaveBeenCalledWith(reference, reference);
  expect(render(next, false)).not.toContain('aria-label="Comments"');
  const stored = storage.get("zobrist.nightly.defaultLayout.v1");
  expect(JSON.parse(stored ?? "null")?.tiles).toEqual([
    { name: "Board", kind: "Board" },
    { name: "Notation", kind: "Notation" },
    reference,
  ]);
});

test("unvisited tabs keep the layout from when they opened or were restored", () => {
  const active = {};
  render(active, false);
  const background = {};
  copyTiles(active, background, vi.fn());
  render(active, false, "Comments", "Save as default layout");
  expect(render(background, false)).not.toContain('aria-label="Comments"');

  const restored = {};
  copyTiles(undefined, restored, vi.fn());
  render(active, false, "Forget default layout");
  expect(render(restored, false)).toContain('aria-label="Comments"');
});

test("a new comparison keeps the other database's selection and initializes only once", () => {
  const active = {};
  render(
    active,
    false,
    "Add database",
    "Compare below board",
    "Save as default layout",
  );
  render(active, false, "Close comparison");
  const next = {};
  const copy = vi.fn();
  copyTiles(active, next, copy);
  const reference = { name: "Database", kind: "Database" };
  expect(copy).toHaveBeenCalledWith(reference, reference);
  render(active, false, "Forget default layout");
  startComparison.mockClear();
  expect(render(next, false)).toContain('aria-label="Database 2"');
  expect(render(next, false)).toContain('aria-label="Database"');
  expect(startComparison).toHaveBeenCalledExactlyOnceWith({
    name: "Database 2",
    kind: "Database",
    comparison: true,
  });
});

test("corrupt or inaccessible preferences do not block a board or report a successful save", () => {
  storage.set("zobrist.nightly.defaultLayout.v1", "{");
  expect(render(newBoard(), false)).toContain('aria-label="Board"');
  vi.stubGlobal("window", {
    get localStorage() {
      throw new Error("unavailable");
    },
  });
  const board = {};
  expect(render(board, false, "Comments", "Save as default layout")).toContain(
    "Could not save the default layout",
  );
  expect(render(board, false)).toContain('aria-label="Comments"');
  expect(render(newBoard(), false)).toContain('aria-label="Notation"');
});

test("an extra engine survives closing the original and a layout copy starts neither", () => {
  const board = newBoard();
  const both = render(board, false, "Engine", "Extra engine");
  expect(both).toContain('aria-label="Engine 2"');
  const copy = {};
  copyTiles(board, copy, vi.fn());
  expect(render(copy, false).match(/Idle engine/g)).toHaveLength(2);
  const remaining = render(board, false, "Engine");
  expect(remaining).not.toContain('aria-label="Engine"');
  expect(remaining).toContain('aria-label="Engine 2"');
});

test("the saved layout keeps an extra engine idle after closing the original, and View closes it", () => {
  render(
    newBoard(),
    false,
    "Engine",
    "Extra engine",
    "Engine",
    "Save as default layout",
  );
  const restored = newBoard();
  const extra = render(restored, false);
  expect(extra).not.toContain('aria-label="Engine"');
  expect(extra).toContain('aria-label="Engine 2"');
  expect(extra).toContain("Idle engine");
  expect(render(restored, false, "Engine")).not.toContain(
    'aria-label="Engine 2"',
  );
});
