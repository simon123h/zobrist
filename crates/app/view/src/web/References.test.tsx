import { Fragment, isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError, type Client, type Game, type Matches } from "./api";
import { References } from "./References";

// Tests run without a browser. These hooks keep state between drawings and run the effects
// after each one, so a test presses the controls of the view and reads what it shows next.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  effects: [] as {
    dependencies: readonly unknown[] | undefined;
    cleanup: unknown;
  }[],
  nextState: 0,
  nextEffect: 0,
  waiting: [] as (() => void)[],
  changed: false,
  record: vi.fn(),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  function useEffect(run: () => unknown, dependencies?: readonly unknown[]) {
    const index = hooks.nextEffect++;
    const previous = hooks.effects[index];
    if (
      previous?.dependencies &&
      dependencies?.length === previous.dependencies.length &&
      dependencies.every((value, at) =>
        Object.is(value, previous.dependencies?.[at]),
      )
    )
      return;
    hooks.waiting.push(() => {
      if (typeof previous?.cleanup === "function") previous.cleanup();
      hooks.effects[index] = { dependencies, cleanup: run() };
    });
  }
  return {
    ...react,
    useState(initial: unknown) {
      const index = hooks.nextState++;
      if (index === hooks.states.length) hooks.states.push(initial);
      return [
        hooks.states[index],
        (value: unknown) => {
          hooks.states[index] = value;
          hooks.changed = true;
        },
      ];
    },
    use: () => hooks.record,
    useRef(current: unknown) {
      const index = hooks.nextState++;
      hooks.states[index] ??= { current };
      return hooks.states[index];
    },
    useId: () => "scope",
    useEffect,
    useLayoutEffect: useEffect,
  };
});
vi.mock("../board/Board", async () => {
  const { createElement } = await import("react");
  return {
    ReadOnlyBoard: (props: object) => createElement("figure", props),
  };
});
/** A part of the page as drawn, with what the tests read from it. */
type Shown = {
  type: string;
  props: {
    children?: ReactNode;
    hidden?: boolean;
    className?: string;
    role?: string;
    title?: string;
    disabled?: boolean;
    onClick?: (event: object) => void;
    ref?: { current: unknown };
    fen?: string;
    bottomSide?: string;
    "aria-label"?: string;
    "aria-current"?: string;
    "aria-pressed"?: boolean;
    "aria-busy"?: boolean;
  };
  children: (Shown | string)[];
};

function expand(node: ReactNode): (Shown | string)[] {
  if (Array.isArray(node)) return node.flatMap(expand);
  if (typeof node === "string" || typeof node === "number")
    return [String(node)];
  if (!isValidElement<Shown["props"]>(node)) return [];
  const { type, props } = node;
  if (type === Fragment) return expand(props.children as ReactNode);
  if (typeof type === "function")
    return expand((type as (props: object) => ReactNode)(props));
  if (typeof type !== "string") return [];
  // What a hidden part holds is out of the player's reach.
  if (props.hidden) return [];
  return [{ type, props, children: expand(props.children as ReactNode) }];
}

function all(parts: (Shown | string)[]): Shown[] {
  return parts.flatMap((part) =>
    typeof part === "string" ? [] : [part, ...all(part.children)],
  );
}

function text(part: Shown | string): string {
  return typeof part === "string" ? part : part.children.map(text).join("");
}

const start = {
  san: "",
  fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
};
const e4 = {
  san: "e4",
  fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
};
const e5 = {
  san: "e5",
  fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
};
const knight = {
  san: "Nf3",
  fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2",
};
const afterNc6 =
  "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3";
const lateKnight =
  "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 3";

const ada: Game = {
  white: "Ada",
  black: "Ben",
  result: "1-0",
  event: "Cup",
  pgn: "1. e4 e5 2. Nf3 Nc6 1-0",
  positions: [start, e4, e5, knight, { san: "Nc6", fen: afterNc6 }],
};
// The second game loses a move on the way, so its match stands two plies later.
const cy: Game = {
  white: "Cy",
  black: "?",
  result: "1/2-1/2",
  event: "Open",
  pgn: "1. e3 e6 2. e4 e5 3. Nf3 1/2-1/2",
  positions: [
    start,
    {
      san: "e3",
      fen: "rnbqkbnr/pppppppp/8/8/8/4P3/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
    },
    {
      san: "e6",
      fen: "rnbqkbnr/pppp1ppp/4p3/8/8/4P3/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
    },
    {
      san: "e4",
      fen: "rnbqkbnr/pppp1ppp/4p3/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 2",
    },
    {
      san: "e5",
      fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 3",
    },
    { san: "Nf3", fen: lateKnight },
  ],
};
const rows: Matches["games"] = [
  { number: 11, ...ada, year: 2024, ply: 3 },
  { number: 12, ...cy, year: null, ply: 5 },
];
const replies = new Map([
  [start.fen, e4],
  [e4.fen, e5],
  [e5.fen, knight],
]);

/** The server's answers: two pages of matches for every position, the second with two games. */
const position = vi.fn(
  async (_collection: string, page: number, fen = start.fen) => {
    const reply = replies.get(fen);
    return {
      fen,
      moves: reply
        ? [{ ...reply, games: 102, white: 40, draws: 30, black: 32 }]
        : [],
      games:
        page === 2
          ? rows
          : Array.from({ length: 100 }, (_, index) => ({
              ...rows[0],
              number: 100 + index,
            })),
      total: 102,
    } as Matches;
  },
);
const game =
  vi.fn<
    (collection: string, number: number, signal?: AbortSignal) => Promise<Game>
  >();
const analyze = vi.fn();
/** The key listeners of the document, each with whether it hears a key before the page does. */
const keys = new Map<(event: KeyboardEvent) => void, boolean>();

class Element {
  isContentEditable = false;
  constructor(private readonly field: boolean) {}
  closest() {
    return this.field ? this : null;
  }
}

let view: (Shown | string)[] = [];
let visible = true;
let boardFen: string | undefined = start.fen;
let menu: object | null = null;

const api = { position, game } as unknown as Client;
const collections = [
  { id: "rapid", name: "Rapid" },
  { id: "soon", name: "Club (Planned)" },
  { id: "blitz", name: "Blitz", description: "Three minutes each." },
];
let granted = collections;
let search: { collection: string } | undefined;
let revoked = false;

/** The analysis around the panel makes a new search of every choice. */
function choose(collection?: string) {
  search = collection ? { collection } : undefined;
  revoked = false;
}

/** It also ends the search in a collection that the account lost. */
const onRevoked = vi.fn((id: string) => {
  granted = granted.filter((item) => item.id !== id);
  search = undefined;
  revoked = true;
});

function draw() {
  let drawings = 0;
  do {
    if (++drawings > 20) throw new Error("The view never comes to rest.");
    hooks.changed = false;
    hooks.nextState = 0;
    hooks.nextEffect = 0;
    view = expand(
      <References
        api={api}
        collections={granted}
        search={search}
        revoked={revoked}
        choose={choose}
        onRevoked={onRevoked}
        analyze={analyze}
        shown={visible}
        boardFen={boardFen}
      />,
    );
    // As in React, a state set while drawing discards that drawing with its effects.
    if (hooks.changed) {
      hooks.waiting.length = 0;
      continue;
    }
    // The effects of parts that left the page end with them.
    for (const { cleanup } of hooks.effects.splice(hooks.nextEffect))
      if (typeof cleanup === "function") cleanup();
    for (const run of hooks.waiting.splice(0)) run();
  } while (hooks.changed);
}

/** Draws what a press changed, lets the answers of the server arrive, and draws those. */
async function settle() {
  draw();
  await new Promise((done) => setTimeout(done));
  draw();
}

/** The one button with this accessible name, or with this title where its text is a table row. */
function button(name: string) {
  const found = all(view).filter(
    (part) =>
      part.type === "button" &&
      [
        part.props["aria-label"] ?? text(part).trim(),
        part.props.title,
      ].includes(name),
  );
  expect(found, `buttons named ${name}`).toHaveLength(1);
  return found[0] as Shown;
}

/** The parts from the outermost one down to the given part. */
function pathTo(target: Shown, parts = view): Shown[] {
  for (const part of parts) {
    if (typeof part === "string") continue;
    if (part === target) return [part];
    const inner = pathTo(target, part.children);
    if (inner.length) return [part, ...inner];
  }
  return [];
}

/** A click on an enabled button, which rises through the parts around it as in a browser. */
async function press(name: string) {
  const target = button(name);
  expect(target.props.disabled ?? false).toBe(false);
  const heard = pathTo(target)
    .reverse()
    .flatMap(({ props }) => (props.onClick ? [props.onClick] : []));
  expect(heard).not.toEqual([]);
  for (const hear of heard) hear({});
  await settle();
}

async function key(name: string, event: object = {}) {
  const pressed = {
    key: name,
    target: new Element(false),
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...event,
  };
  const listeners = [...keys];
  for (const capturing of [true, false]) {
    if (pressed.stopPropagation.mock.calls.length) break;
    for (const [listener, capture] of listeners)
      if (capture === capturing) listener(pressed as unknown as KeyboardEvent);
  }
  await settle();
  return pressed.preventDefault.mock.calls.length;
}

const disabled = (name: string) => button(name).props.disabled === true;

function board() {
  const [squares] = all(view).filter(({ type }) => type === "figure");
  return squares?.props;
}

/** The accessible names and texts of the player rows, from the top of the board down. */
function players() {
  const lines: string[][] = [];
  const diagram = all(view).find(({ props }) => props.className === "diagram");
  for (const part of all(diagram?.children ?? [])) {
    if (part.type === "nav") break;
    if (part.type !== "span") continue;
    const name = part.props["aria-label"] as string | undefined;
    if (name?.endsWith(" player")) lines.push([]);
    lines.at(-1)?.push(name ?? text(part));
  }
  return lines;
}

const currentMoves = () =>
  all(view)
    .filter(({ type, props }) => type === "button" && props["aria-current"])
    .map((move) => text(move));

const gameList = () =>
  all(view).find(
    ({ type, props }) => type === "nav" && props["aria-label"] === "Game list",
  );

/** What the game list control says, or nothing while no game is open. */
const listed = () => {
  const list = gameList();
  return list && text(list);
};

const alerts = () =>
  all(view)
    .filter(({ props }) => props.role === "alert")
    .map((alert) => text(alert).trim());

const texts = () => all(view).map(text);

const buttons = () =>
  all(view)
    .filter(({ type }) => type === "button")
    .map(text);

const credits = () =>
  all(view)
    .filter((part) => part.type === "p" && text(part) === "Three minutes each.")
    .map(text);

/** The collection, page and position of every search so far. */
const searches = () => position.mock.calls.map((call) => call.slice(0, 3));

/** Opens the first granted collection, which starts at the position on the analysis board. */
async function enter() {
  draw();
  await press("Rapid");
}

/** The explored position after 1. e4 e5 2. Nf3 on the second page of its matches. */
async function secondPage() {
  await enter();
  for (const move of ["e4", "e5", "Nf3"]) await press(`Play ${move}`);
  await press("Next page");
}

const open = (row: number, players: string, event: string) =>
  press(`#${row} · ${players} · ${event}`);

beforeEach(() => {
  hooks.record.mockClear();
  hooks.states.length = 0;
  hooks.effects.length = 0;
  hooks.waiting.length = 0;
  keys.clear();
  visible = true;
  boardFen = start.fen;
  menu = null;
  granted = collections;
  choose();
  onRevoked.mockClear();
  position.mockClear();
  analyze.mockClear();
  game.mockReset().mockImplementation(async (_collection, number) => {
    const found = number === 11 ? ada : number === 12 ? cy : undefined;
    if (!found) throw new ApiError(404, "Game not found");
    return found;
  });
  vi.stubGlobal("HTMLElement", Element);
  vi.stubGlobal("document", {
    addEventListener: (
      _: string,
      listener: (event: KeyboardEvent) => void,
      capture = false,
    ) => keys.set(listener, capture),
    removeEventListener: (
      _: string,
      listener: (event: KeyboardEvent) => void,
    ) => keys.delete(listener),
    querySelector: () => menu,
  });
});

afterEach(() => vi.unstubAllGlobals());

test("the game controls visit the next and the previous match of the page, each on its match, and return to the same results", async () => {
  await secondPage();
  expect(listed()).toBeUndefined();
  await open(11, "Ada vs Ben", "Cup");
  expect(listed()).toBe("Game 1 of 2");
  expect(disabled("Previous game")).toBe(true);
  expect(disabled("Next game")).toBe(false);
  expect(board()).toEqual({ fen: knight.fen, bottomSide: "white" });
  expect(currentMoves()).toEqual(["2. Nf3"]);

  // Leave the match, so the next game has to find its own.
  await press("Previous move");
  expect(board()?.fen).toBe(e5.fen);
  await press("Next game");
  expect(
    game.mock.calls.map(([collection, number]) => [collection, number]),
  ).toEqual([
    ["rapid", 11],
    ["rapid", 12],
  ]);
  expect(listed()).toBe("Game 2 of 2");
  expect(disabled("Previous game")).toBe(false);
  expect(disabled("Next game")).toBe(true);
  expect(board()).toEqual({ fen: lateKnight, bottomSide: "white" });
  expect(currentMoves()).toEqual(["3. Nf3"]);

  await press("Previous game");
  expect(listed()).toBe("Game 1 of 2");
  expect(board()).toEqual({ fen: knight.fen, bottomSide: "white" });
  expect(currentMoves()).toEqual(["2. Nf3"]);

  const asked = position.mock.calls.length;
  await press("Back to matches");
  expect(listed()).toBeUndefined();
  expect(board()).toEqual({ fen: knight.fen, bottomSide: "white" });
  expect(currentMoves()).toEqual(["2. Nf3"]);
  expect(all(view).map(text)).toContain("2 / 2");
  expect(button("#12 · Cy vs ? · Open").props.disabled).toBe(false);
  expect(position.mock.calls).toHaveLength(asked);
  expect(position.mock.lastCall?.slice(0, 3)).toEqual(["rapid", 2, knight.fen]);
});

test("Back to matches shows the list where the player left it", async () => {
  /** Stands in for the panel on the page, which every drawing asks for again. */
  function scrollPanel(scrollTop: number) {
    const panel = { scrollTop };
    const drawn = all(view).find(
      ({ props }) => props["aria-label"] === "Zobrist Cloud",
    );
    if (!drawn?.props.ref) throw new Error("Zobrist Cloud panel");
    drawn.props.ref.current = panel;
    return panel;
  }
  const scrollTo = vi.fn();
  vi.stubGlobal("window", { scrollY: 651, scrollTo });
  await secondPage();
  scrollPanel(2403);
  await open(11, "Ada vs Ben", "Cup");
  scrollPanel(0);
  await press("Next game");
  const panel = scrollPanel(0);
  await press("Back to matches");
  expect(panel.scrollTop).toBe(2403);
  expect(scrollTo.mock.calls).toEqual([[0, 651]]);
});

test("White sits below and Black above until the board is flipped, and the turn marker follows the position on the board", async () => {
  await enter();
  expect(players()).toEqual([
    ["Black player", "Black"],
    ["White player", "White", "White to move"],
  ]);
  for (const move of ["e4", "e5", "Nf3"]) await press(`Play ${move}`);
  await press("Next page");
  await open(11, "Ada vs Ben", "Cup");
  expect(players()).toEqual([
    ["Black player", "Ben", "Black to move"],
    ["White player", "Ada"],
  ]);
  expect(button("Flip board").props["aria-pressed"]).toBe(false);

  await press("Flip board");
  expect(button("Flip board").props["aria-pressed"]).toBe(true);
  expect(board()).toEqual({ fen: knight.fen, bottomSide: "black" });
  expect(players()).toEqual([
    ["White player", "Ada"],
    ["Black player", "Ben", "Black to move"],
  ]);
  await press("Next move");
  expect(board()).toEqual({ fen: afterNc6, bottomSide: "black" });
  expect(players()).toEqual([
    ["White player", "Ada", "White to move"],
    ["Black player", "Ben"],
  ]);

  // The orientation stays while browsing, and an unrecorded name is not made up.
  await press("Next game");
  expect(board()).toEqual({ fen: lateKnight, bottomSide: "black" });
  expect(players()).toEqual([
    ["White player", "Cy"],
    ["Black player", "Black", "Black to move"],
  ]);
  await press("Back to matches");
  expect(board()).toEqual({ fen: knight.fen, bottomSide: "black" });
});

test("the keys step through the open game, the match is one press away, and a hidden view or a field keeps the keys", async () => {
  await secondPage();
  await open(11, "Ada vs Ben", "Cup");
  expect(disabled("Match")).toBe(true);

  expect(await key("ArrowLeft")).toBe(1);
  expect(board()?.fen).toBe(e5.fen);
  expect(currentMoves()).toEqual(["e5"]);
  expect(await key("Home")).toBe(1);
  expect(board()?.fen).toBe(start.fen);
  expect(currentMoves()).toEqual([]);
  expect(disabled("Previous move")).toBe(true);
  expect(await key("ArrowLeft")).toBe(0);
  expect(await key("End")).toBe(1);
  expect(board()?.fen).toBe(afterNc6);
  expect(currentMoves()).toEqual(["Nc6"]);
  expect(disabled("Next move")).toBe(true);

  await press("Go to match");
  expect(board()?.fen).toBe(knight.fen);
  expect(currentMoves()).toEqual(["2. Nf3"]);

  expect(await key("ArrowLeft", { target: new Element(true) })).toBe(0);
  expect(await key("ArrowLeft", { ctrlKey: true })).toBe(0);
  expect(await key("ArrowLeft", { isComposing: true })).toBe(0);
  expect(board()?.fen).toBe(knight.fen);

  // My analyses hides the references. Their keys rest until the player returns.
  await key("ArrowRight");
  visible = false;
  draw();
  expect(await key("ArrowLeft")).toBe(0);
  expect(await key("Home")).toBe(0);
  visible = true;
  draw();
  expect(board()).toEqual({ fen: afterNc6, bottomSide: "white" });
  expect(currentMoves()).toEqual(["Nc6"]);
  expect(all(view).map(text)).toContain("Ada – Ben");
  expect(await key("ArrowLeft")).toBe(1);
  expect(board()?.fen).toBe(knight.fen);
});

test("a game that answers after the player went back to the matches stays closed", async () => {
  await secondPage();
  await open(11, "Ada vs Ben", "Cup");
  let answer!: (found: Game) => void;
  game.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  await press("Next game");
  expect(gameList()?.props["aria-busy"]).toBe(true);
  expect(disabled("Previous game")).toBe(true);
  expect(disabled("Next game")).toBe(true);
  expect(board()?.fen).toBe(knight.fen);

  await press("Back to matches");
  expect(game.mock.lastCall?.[2]?.aborted).toBe(true);
  answer(cy);
  await settle();
  expect(listed()).toBeUndefined();
  expect(board()).toEqual({ fen: knight.fen, bottomSide: "white" });
  expect(button("#11 · Ada vs Ben · Cup").props.disabled).toBe(false);
  expect(all(view).map(text)).not.toContain("Opening…");
});

test("analyzing a game starts from the position on the board, also away from the match", async () => {
  await secondPage();
  await open(11, "Ada vs Ben", "Cup");
  await press("Previous move");
  expect(board()?.fen).toBe(e5.fen);
  await press("Analyse game");
  expect(analyze).toHaveBeenCalledExactlyOnceWith(ada, 2);

  await key("Home");
  expect(board()?.fen).toBe(start.fen);
  await press("Analyse game");
  expect(analyze).toHaveBeenLastCalledWith(ada, 0);
});

test("a game that cannot open says so beside the game on screen and leaves its controls working", async () => {
  await secondPage();
  await open(11, "Ada vs Ben", "Cup");
  game.mockRejectedValueOnce(new ApiError(404, "Game not found"));
  await press("Next game");
  expect(alerts()).toEqual(["Game not found"]);
  expect(listed()).toBe("Game 1 of 2");
  expect(board()?.fen).toBe(knight.fen);
  expect(all(view).map(text)).toContain("Ada – Ben");

  game.mockResolvedValueOnce({ ...cy, positions: cy.positions.slice(0, 5) });
  await press("Next game");
  expect(alerts()).toEqual([
    "The matching position is missing from this game.",
  ]);
  expect(listed()).toBe("Game 1 of 2");

  await press("Next game");
  expect(alerts()).toEqual([]);
  expect(listed()).toBe("Game 2 of 2");
  expect(all(view).map(text)).toContain("Cy – ?");
  await press("Analyse game");
  expect(analyze).toHaveBeenCalledExactlyOnceWith(cy, 5);
});

test("the catalog lists the granted collections in server order, and only a choice sends the position", async () => {
  draw();
  await settle();
  expect(buttons()).toEqual(["Rapid", "Club (Planned)", "Blitz"]);
  expect(position).not.toHaveBeenCalled();
  expect(disabled("Club (Planned)")).toBe(true);
  const options = all(view).filter((part) => part.type === "button");
  expect(options.map((part) => [text(part), !!part.props.disabled])).toEqual([
    ["Rapid", false],
    ["Club (Planned)", true],
    ["Blitz", false],
  ]);
  await press("Blitz");
  expect(all(view).find(({ type }) => type === "h2")?.props.title).toBe(
    "Blitz",
  );
  expect(all(view).filter(({ type }) => type === "select")).toEqual([]);
  expect(searches()).toEqual([["blitz", 1, start.fen]]);
  expect(credits()).toEqual(["Three minutes each."]);
  await press("Next page");
  await open(11, "Ada vs Ben", "Cup");
  expect(credits()).toEqual(["Three minutes each."]);

  await press("Back to matches");
  await press("Back to collections");
  expect(buttons()).toEqual(["Rapid", "Club (Planned)", "Blitz"]);
  expect(credits()).toEqual(["Three minutes each."]);
  expect(position).toHaveBeenCalledTimes(2);
});

test("the search follows the analysis board, whose next position ends the explored line and the open reference", async () => {
  let answer!: (found: Matches) => void;
  position.mockImplementationOnce(
    () =>
      new Promise<Matches>((resolve) => {
        answer = resolve;
      }),
  );
  await enter();
  expect(texts()).toContain("Finding games…");

  boardFen = e4.fen;
  await settle();
  expect(searches()).toEqual([
    ["rapid", 1, start.fen],
    ["rapid", 1, e4.fen],
  ]);
  answer({ fen: start.fen, moves: [], games: [], total: 0 });
  await settle();
  expect(texts()).not.toContain("No games match this position.");
  expect(board()?.fen).toBe(e4.fen);

  await press("Play e5");
  expect(board()?.fen).toBe(e5.fen);
  expect(currentMoves()).toEqual(["e5"]);
  await press("Next page");
  await open(11, "Ada vs Ben", "Cup");
  expect(listed()).toBe("Game 1 of 2");

  boardFen = knight.fen;
  await settle();
  expect(listed()).toBeUndefined();
  expect(currentMoves()).toEqual([]);
  expect(board()?.fen).toBe(knight.fen);
  expect(searches().at(-1)).toEqual(["rapid", 1, knight.fen]);
});

test("an answer for a collection the player left never reaches the next one", async () => {
  let answer!: (found: Matches) => void;
  position.mockImplementationOnce(
    () =>
      new Promise<Matches>((resolve) => {
        answer = resolve;
      }),
  );
  await enter();
  await press("Back to collections");
  await press("Blitz");
  answer({ fen: start.fen, moves: [], games: [], total: 0 });
  await settle();
  expect(searches()).toEqual([
    ["rapid", 1, start.fen],
    ["blitz", 1, start.fen],
  ]);
  expect(texts()).not.toContain("No games match this position.");
  expect(disabled("Play e4")).toBe(false);
});

test("a closed panel sends nothing, forgets the game on its way and keeps its results", async () => {
  await enter();
  visible = false;
  boardFen = e4.fen;
  await settle();
  expect(searches()).toEqual([["rapid", 1, start.fen]]);

  visible = true;
  await settle();
  expect(searches()).toEqual([
    ["rapid", 1, start.fen],
    ["rapid", 1, e4.fen],
  ]);
  visible = false;
  await settle();
  visible = true;
  await settle();
  expect(position).toHaveBeenCalledTimes(2);
  expect(disabled("Play e5")).toBe(false);

  await press("Next page");
  let answer!: (found: Game) => void;
  game.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  await open(11, "Ada vs Ben", "Cup");
  expect(texts()).toContain("Opening…");
  visible = false;
  await settle();
  expect(game.mock.lastCall?.[2]?.aborted).toBe(true);
  answer(ada);
  await settle();
  visible = true;
  await settle();
  expect(listed()).toBeUndefined();
  expect(texts()).not.toContain("Opening…");
  expect(game).toHaveBeenCalledOnce();
});

test("the catalog and the explanation of a collection send nothing, wherever the board goes", async () => {
  draw();
  boardFen = e4.fen;
  await settle();
  expect(position).not.toHaveBeenCalled();

  await press("Blitz");
  const focus = vi.fn();
  button("About this collection").props.onClick?.({ currentTarget: { focus } });
  await settle();
  expect(focus).toHaveBeenCalledOnce();
  expect(searches()).toEqual([["blitz", 1, e4.fen]]);

  await press("Back to collections");
  boardFen = e5.fen;
  await settle();
  expect(searches()).toEqual([["blitz", 1, e4.fen]]);
});

test("at 2. Nf3 the reply stands with its games, and every step of the analysis sends one search", async () => {
  const replied: Matches = {
    fen: knight.fen,
    moves: [
      { san: "Nc6", fen: afterNc6, games: 2, white: 1, draws: 1, black: 0 },
    ],
    games: rows,
    total: 2,
  };
  boardFen = knight.fen;
  position.mockResolvedValueOnce(replied);
  await enter();
  for (const name of [
    "Play Nc6",
    "#11 · Ada vs Ben · Cup",
    "#12 · Cy vs ? · Open",
  ])
    expect(disabled(name)).toBe(false);
  expect(searches()).toEqual([["rapid", 1, knight.fen]]);

  boardFen = e5.fen;
  await settle();
  position.mockResolvedValueOnce(replied);
  boardFen = knight.fen;
  await settle();
  const sent = [
    ["rapid", 1, knight.fen],
    ["rapid", 1, e5.fen],
    ["rapid", 1, knight.fen],
  ];
  expect(searches()).toEqual(sent);

  await open(11, "Ada vs Ben", "Cup");
  expect(
    game.mock.calls.map(([collection, number]) => [collection, number]),
  ).toEqual([["rapid", 11]]);
  expect(board()?.fen).toBe(knight.fen);
  expect(currentMoves()).toEqual(["2. Nf3"]);
  expect(searches()).toEqual(sent);
});

test("the log gets one entry for a search, whatever the player looks at after it", async () => {
  await secondPage();
  await open(11, "Ada vs Ben", "Cup");
  await press("Analyse game");
  boardFen = e5.fen;
  await settle();
  expect(searches().length).toBeGreaterThan(4);
  const found = { kind: "searched", place: "position", found: true };
  expect(hooks.record.mock.calls).toEqual([
    [found],
    [{ kind: "clicked", button: "analyse-game" }],
  ]);
  hooks.record.mockClear();
  position.mockResolvedValueOnce({
    fen: e5.fen,
    moves: [],
    games: [],
    total: 0,
  });
  choose("blitz");
  await settle();
  expect(hooks.record.mock.calls).toEqual([[{ ...found, found: false }]]);
});

test("a new search starts again at the analysis board, also after a failure", async () => {
  await secondPage();
  await open(11, "Ada vs Ben", "Cup");
  const asked = position.mock.calls.length;
  choose("blitz");
  await settle();
  expect(listed()).toBeUndefined();
  expect(currentMoves()).toEqual([]);
  expect(board()?.fen).toBe(start.fen);
  expect(position).toHaveBeenCalledTimes(asked + 1);
  expect(searches().at(-1)).toEqual(["blitz", 1, start.fen]);

  position.mockRejectedValueOnce(new ApiError(500, "Cannot read collection."));
  choose("rapid");
  await settle();
  expect(alerts()).toEqual(["Cannot read collection. Retry"]);
  choose("rapid");
  await settle();
  expect(alerts()).toEqual([]);
  expect(disabled("Play e4")).toBe(false);
  expect(searches().slice(asked + 1)).toEqual([
    ["rapid", 1, start.fen],
    ["rapid", 1, start.fen],
  ]);
});

test("a collection the account lost says so and waits for another choice", async () => {
  position.mockRejectedValueOnce(new ApiError(404, "Collection not found."));
  await enter();
  expect(onRevoked.mock.calls).toEqual([["rapid"]]);
  expect(alerts()).toEqual(["This collection is no longer available."]);
  expect(buttons()).toEqual(["Club (Planned)", "Blitz"]);
  boardFen = e4.fen;
  await settle();
  expect(searches()).toEqual([["rapid", 1, start.fen]]);

  await press("Blitz");
  expect(alerts()).toEqual([]);
  expect(searches()).toEqual([
    ["rapid", 1, start.fen],
    ["blitz", 1, e4.fen],
  ]);
});

test("without a position on the analysis board nothing is searched", async () => {
  boardFen = undefined;
  await enter();
  expect(position).not.toHaveBeenCalled();
  expect(board()).toBeUndefined();
  expect(texts()).toContain(
    "The search starts when the board shows a position.",
  );

  boardFen = e4.fen;
  await settle();
  expect(searches()).toEqual([["rapid", 1, e4.fen]]);
});

test("an explored line or an open reference keeps the move keys from the analysis", async () => {
  await enter();
  const analysis = vi.fn();
  keys.set(analysis, false);
  await key("ArrowRight");
  expect(analysis).toHaveBeenCalledTimes(1);

  // The explored line has no move ahead, and the analysis still stays where it is.
  await press("Play e4");
  expect(await key("ArrowRight")).toBe(0);
  expect(await key("ArrowLeft")).toBe(1);
  expect(board()?.fen).toBe(start.fen);
  expect(analysis).toHaveBeenCalledTimes(1);
  await key("ArrowLeft");
  expect(analysis).toHaveBeenCalledTimes(2);

  await press("Next page");
  await open(11, "Ada vs Ben", "Cup");
  expect(await key("End")).toBe(1);
  expect(await key("ArrowRight")).toBe(0);
  expect(board()?.fen).toBe(afterNc6);
  expect(analysis).toHaveBeenCalledTimes(2);

  // An open menu has the keys to itself.
  menu = {};
  expect(await key("ArrowLeft")).toBe(0);
  expect(board()?.fen).toBe(afterNc6);
  expect(analysis).toHaveBeenCalledTimes(3);
});
