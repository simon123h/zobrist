import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { GamePicture } from "../generated/GamePicture";
import { Board } from "./Board";
import { PromotionChooser } from "./PromotionChooser";
import type { Move } from "./tabs";

// Tests run without a browser. The hooks keep their state between the calls of the view.
const hooks = vi.hoisted(() => ({
  cells: [] as { value: unknown }[],
  next: 0,
  due: [] as (() => void)[],
  changed: false,
}));
vi.mock("react", async (original) => {
  function cell(first: () => unknown) {
    const index = hooks.next++;
    const kept = hooks.cells[index] ?? { value: first() };
    hooks.cells[index] = kept;
    return kept;
  }
  function useEffect(run: () => unknown, dependencies: readonly unknown[]) {
    const kept = cell(() => undefined);
    const last = kept.value as
      | { dependencies: readonly unknown[]; stop: unknown }
      | undefined;
    if (
      last &&
      dependencies.every((value, at) => Object.is(value, last.dependencies[at]))
    )
      return;
    hooks.due.push(() => {
      if (typeof last?.stop === "function") last.stop();
      kept.value = { dependencies, stop: run() };
    });
  }
  return {
    ...(await original<typeof import("react")>()),
    useCallback: (run: unknown, dependencies: readonly unknown[]) => {
      const kept = cell(() => ({ dependencies, run }));
      const last = kept.value as { dependencies: unknown[]; run: unknown };
      if (
        !dependencies.every((value, at) =>
          Object.is(value, last.dependencies[at]),
        )
      )
        kept.value = { dependencies, run };
      return (kept.value as { run: unknown }).run;
    },
    use: () => undefined,
    useRef: (current: unknown) => cell(() => ({ current })).value,
    useState(initial: unknown) {
      const kept = cell(() => initial);
      const set = (next: unknown) => {
        const value = typeof next === "function" ? next(kept.value) : next;
        if (Object.is(value, kept.value)) return;
        kept.value = value;
        hooks.changed = true;
      };
      return [kept.value, set];
    },
    useEffect,
    useLayoutEffect: useEffect,
  };
});

type Part = ReactElement<{
  children?: ReactNode;
  ref?: { current: unknown };
}>;

const start = {
  revision: 0,
  fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR",
  turn: "white",
  inCheck: false,
  legalMoves: [{ from: "e2", to: "e4", promotion: false }],
  lastMove: null,
  squares: [],
  arrows: [],
} as unknown as GamePicture;
const afterE4 = {
  ...start,
  revision: 1,
  fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR",
  turn: "black",
  legalMoves: [
    { from: "e7", to: "e5", promotion: false },
    { from: "e7", to: "e6", promotion: false },
  ],
  lastMove: { from: "e2", to: "e4" },
} as unknown as GamePicture;

const onMove = vi.fn();
const drop = vi.fn();
const nothing = () => {};

type Listener = (event: object) => void;

/** As much of a page element as the board component needs to draw and to hear the mouse. */
class PageElement {
  className = "";
  cgKey = "";
  style: { display?: string } = {};
  classList = { add: nothing, remove: nothing, toggle: nothing };
  children: PageElement[] = [];
  parent: PageElement | undefined;
  listeners = new Map<string, Listener[]>();
  constructor(readonly tagName = "") {}
  get firstChild() {
    return this.children[0];
  }
  get nextSibling() {
    const siblings = this.parent?.children ?? [];
    return siblings[siblings.indexOf(this) + 1];
  }
  appendChild(child: PageElement) {
    this.insertBefore(child);
  }
  insertBefore(child: PageElement, next?: PageElement | null) {
    child.parent = this;
    const at = next ? this.children.indexOf(next) : this.children.length;
    this.children.splice(at, 0, child);
  }
  removeChild(child: PageElement) {
    this.children.splice(this.children.indexOf(child), 1);
  }
  setAttribute() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 800 };
  }
  addEventListener(
    type: string,
    listener: Listener,
    options?: { signal?: AbortSignal },
  ) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    options?.signal?.addEventListener("abort", () =>
      this.listeners.set(
        type,
        (this.listeners.get(type) ?? []).filter((one) => one !== listener),
      ),
    );
  }
  removeEventListener() {}
  hear(type: string, event: object) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  all(tagName: string): PageElement[] {
    return this.children.flatMap((child) => [
      ...(child.tagName === tagName ? [child] : []),
      ...child.all(tagName),
    ]);
  }
}
let page: PageElement;
let ground: PageElement;

function parts(node: ReactNode): Part[] {
  if (Array.isArray(node)) return node.flatMap(parts);
  if (!isValidElement<Part["props"]>(node)) return [];
  return [node, ...parts(node.props.children)];
}

/** Draws the board with the moves that wait for an answer, and returns what it shows. */
function show(picture: GamePicture, moves: Move[] = []) {
  const ahead = { moves, drop };
  for (let drawings = 0; drawings < 10; drawings++) {
    hooks.changed = false;
    hooks.next = 0;
    const drawn = parts(
      Board({
        picture,
        bottomSide: "white",
        focused: true,
        inert: false,
        ahead,
        onFlip: nothing,
        onMove,
        onShapes: nothing,
      }),
    );
    for (const { props } of drawn) if (props.ref) props.ref.current = ground;
    for (const run of hooks.due.splice(0)) run();
    vi.advanceTimersByTime(500);
    if (!hooks.changed) return drawn;
  }
  throw new Error("The board never comes to rest.");
}

function click(square: string) {
  const event = {
    button: 0,
    buttons: 1,
    clientX: ("abcdefgh".indexOf(square.charAt(0)) + 0.5) * 100,
    clientY: (8.5 - Number(square.charAt(1))) * 100,
    preventDefault: nothing,
  };
  ground.all("CG-BOARD")[0]?.hear("mousedown", event);
  page.hear("mousedown", event);
  page.hear("mouseup", { ...event, buttons: 0 });
}

function play(from: string, to: string) {
  click(from);
  click(to);
}

const pieceOn = (square: string) =>
  ground.all("PIECE").find(({ cgKey }) => cgKey === square)?.className;

beforeEach(() => {
  hooks.cells.length = 0;
  hooks.due.length = 0;
  onMove.mockReset();
  drop.mockReset();
  vi.useFakeTimers();
  page = new PageElement();
  ground = new PageElement();
  vi.stubGlobal("window", page);
  vi.stubGlobal(
    "document",
    Object.assign(page, {
      body: page,
      createElement: (tagName: string) =>
        new PageElement(tagName.toUpperCase()),
      createElementNS: (_: string, tagName: string) => new PageElement(tagName),
    }),
  );
  vi.stubGlobal("matchMedia", () => page);
  vi.stubGlobal("requestAnimationFrame", (draw: () => void) =>
    setTimeout(draw, 16),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const move = (
  from: string,
  to: string,
  promotion: Move["promotion"] = null,
) => ({
  from,
  to,
  promotion,
});
const e4 = move("e2", "e4");
const e5 = move("e7", "e5");

test("the board shows the moves without an answer and takes the next one", () => {
  show(start);
  play("e2", "e4");
  show(start, [e4]);
  play("e7", "e5");
  show(start, [e4, e5]);
  play("g1", "f3");
  expect(onMove.mock.calls).toEqual([[e4], [e5], [move("g1", "f3")]]);
  expect(pieceOn("e4")).toBe("white pawn");
  expect(pieceOn("e5")).toBe("black pawn");
  play("d7", "d5");
  expect(onMove).toHaveBeenCalledTimes(3);

  show(afterE4, [e5]);
  expect(pieceOn("e4")).toBe("white pawn");
  expect(pieceOn("e5")).toBe("black pawn");
  play("b1", "c3");
  expect(onMove).toHaveBeenLastCalledWith(move("b1", "c3"));
});

test("moves that are dropped go back on the board", () => {
  show(start);
  play("e2", "e4");
  show(start, [e4, e5]);
  show(afterE4);
  expect(pieceOn("e4")).toBe("white pawn");
  expect(pieceOn("e5")).toBeUndefined();
  expect(pieceOn("e7")).toBe("black pawn");
  play("e7", "e6");
  expect(onMove).toHaveBeenLastCalledWith(move("e7", "e6"));
});

test("a refused move goes back on the board with the moves after it", () => {
  show(start);
  play("e2", "e4");
  show(start, [e4, e5]);
  show({ ...start });
  expect(pieceOn("e2")).toBe("white pawn");
  expect(pieceOn("e4")).toBeUndefined();
  expect(pieceOn("e7")).toBe("black pawn");
  play("e2", "e4");
  expect(onMove.mock.calls).toEqual([[e4], [e4]]);
});

test("a piece that a waiting move brought to its square stays chosen when an answer arrives", () => {
  const knight = move("g1", "f3");
  show(start, [e4, e5, knight, move("b8", "c6")]);
  click("f3");
  show(afterE4, [e5, knight, move("b8", "c6")]);
  click("g5");
  expect(onMove.mock.calls).toEqual([[move("f3", "g5")]]);
});

test("before the answer a click on another piece of the same side chooses that piece", () => {
  show(start, [e4]);
  click("f8");
  click("e7");
  click("e5");
  expect(onMove.mock.calls).toEqual([[e5]]);
});

test("castling before the answer moves the rook too", () => {
  show(
    { ...start, turn: "black", fen: "4k3/8/8/8/8/8/8/4K2R" } as GamePicture,
    [move("e8", "e7"), move("e1", "g1")],
  );
  expect(pieceOn("g1")).toBe("white king");
  expect(pieceOn("f1")).toBe("white rook");
  expect(pieceOn("h1")).toBeUndefined();
});

test("a promotion ahead asks for its piece after the answer and then shows it", () => {
  const promoting = {
    ...start,
    fen: "8/P3k3/8/8/8/8/8/4K3",
    legalMoves: [{ from: "a7", to: "a8", promotion: true }],
  } as GamePicture;
  const chooser = (drawn: Part[]) =>
    drawn.find(({ type }) => type === PromotionChooser)?.props as
      | Parameters<typeof PromotionChooser>[0]
      | undefined;
  const asked = chooser(show(promoting, [move("a7", "a8"), move("e7", "e6")]));
  expect(asked?.targetSquare).toBe("a8");
  asked?.onCancel();
  expect(drop).toHaveBeenCalledOnce();
  expect(onMove).not.toHaveBeenCalled();
  asked?.onChoose("queen");
  expect(onMove.mock.calls).toEqual([[move("a7", "a8", "queen")]]);
  const chosen = [move("a7", "a8", "queen"), move("e7", "e6")];
  expect(chooser(show(promoting, chosen))).toBeUndefined();
  expect(pieceOn("a8")).toBe("white queen");
  expect(pieceOn("e6")).toBe("black king");
});
