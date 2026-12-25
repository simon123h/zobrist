import {
  Children,
  createElement,
  type EffectCallback,
  isValidElement,
  type ReactNode,
  useState,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { Boards } from "../board/BoardPage";
import { apply, type Change, type Shown, type Tab } from "../board/tabs";
import { Frame } from "./Frame";
import { hasUnappliedInput, usePaneChanges } from "./PaneChanges";
import { ApplicationMenus, TopBar } from "./TopBar";

test("unapplied changes belong to their board even if the last saved picture is clean", () => {
  const tab = { picture: { fen: "original", unsaved: false } } as Tab;
  expect(hasUnappliedInput(tab)).toBe(false);
  expect(
    hasUnappliedInput({ ...tab, panel: { type: "paste", text: "1. e4" } }),
  ).toBe(true);
  expect(hasUnappliedInput({ ...tab, pasteDraft: "1. d4" })).toBe(true);
  expect(
    hasUnappliedInput({
      ...tab,
      panel: {
        type: "setup",
        draft: { position: { fen: "changed" }, tool: null, raw: null },
      },
    } as Tab),
  ).toBe(true);
});

const dropped = vi.hoisted(() => vi.fn());
const hasDraft = vi.hoisted(() => vi.fn());
const ask = vi.hoisted(() => vi.fn());
const answersOnTheirWay = vi.hoisted(() => vi.fn());
const effects = vi.hoisted(() => [] as EffectCallback[]);
vi.mock("../components/list", () => ({
  components: [
    { name: "Files", page: {}, hears: { pathsDropped: dropped } },
    { name: "Notation", beside: { hasDraft } },
  ],
}));
vi.mock("../board/BoardPage", () => ({}));
vi.mock("./PageArea", () => ({ PageArea: () => null }));
vi.mock("./TileLayer", () => ({ copyTiles: vi.fn() }));
vi.mock("./tiles", () => ({ faces: [] }));
vi.mock("../ipc", () => ({
  ask: ask.mockResolvedValue({
    type: "RestoreBoards",
    boards: [],
    selected: null,
    link: null,
  }),
  prepareToClose: vi.fn(),
  finishRequests: vi.fn(),
  answersOnTheirWay,
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: vi.fn(react.useState),
    useLayoutEffect: (effect: EffectCallback) => effects.push(effect),
  };
});

test("the first Files view can split without another tab and keeps its sidebar width", () => {
  for (const pair of [false, true]) {
    vi.mocked(useState).mockReturnValueOnce([
      {
        tabs: [],
        page: "Home",
        ...(pair && {
          shownPage: 1,
          pages: [
            { id: 1, page: "Home" },
            { id: 2, page: "Events" },
          ],
          pairs: [
            { left: { page: 1 }, right: { page: 2 }, share: 35, stacked: true },
          ],
        }),
      },
      vi.fn(),
    ]);
    function Window() {
      const children = Children.toArray(Frame().props.children);
      type Header = {
        splitAction: { disabled: boolean };
        iconBarOpen: boolean;
      };
      const header = children.find(
        (item) => isValidElement<Header>(item) && item.props.splitAction,
      );
      if (!isValidElement<Header>(header)) throw new Error("Missing tab strip");
      expect(header.props.splitAction.disabled).toBe(false);
      expect(header.props.iconBarOpen).toBe(false);
      if (pair) {
        const area = children.at(-1);
        if (!isValidElement<{ style: { gridTemplateRows: string } }>(area))
          throw new Error("Missing workspace");
        expect(area.props.style.gridTemplateRows).toContain("35fr");
        expect(area.props.style.gridTemplateRows).toContain("65fr");
      }
      return null;
    }
    try {
      renderToStaticMarkup(createElement(Window));
    } finally {
      effects.length = 0;
    }
  }
});

test("the tab strip is the top row and takes the commands of the Application menu", () => {
  vi.mocked(useState).mockReturnValueOnce([
    { tabs: [], page: "Home" },
    vi.fn(),
  ]);
  function Window() {
    const children = Children.toArray(Frame().props.children);
    type Commands = {
      onOpenTab: () => void;
      onOpenFiles: () => void;
      onToggleIconBar: () => void;
      splitAction: { name: string };
    };
    const strip = children[0];
    if (!isValidElement<Commands>(strip)) throw new Error("Missing tab strip");
    expect(strip.type).toBe(TopBar);
    expect(
      children.some(
        (item) => isValidElement(item) && item.type === ApplicationMenus,
      ),
    ).toBe(false);
    expect(strip.props.onOpenTab).toEqual(expect.any(Function));
    expect(strip.props.onOpenFiles).toEqual(expect.any(Function));
    expect(strip.props.onToggleIconBar).toEqual(expect.any(Function));
    expect(strip.props.splitAction.name).toBe("Split view");
    return null;
  }
  try {
    renderToStaticMarkup(createElement(Window));
  } finally {
    effects.length = 0;
  }
});

test("the window starts with a collapsed sidebar unless the player chose an open one", () => {
  for (const [stored, open] of [
    [null, false],
    ["unknown", false],
    ["true", true],
  ] as const) {
    vi.stubGlobal("window", { localStorage: { getItem: () => stored } });
    vi.mocked(useState).mockReturnValueOnce([
      { tabs: [], page: "Home" },
      vi.fn(),
    ]);
    function Window() {
      const [strip] = Children.toArray(Frame().props.children);
      if (!isValidElement<{ iconBarOpen: boolean }>(strip))
        throw new Error("Missing tab strip");
      expect(strip.props.iconBarOpen).toBe(open);
      return null;
    }
    try {
      renderToStaticMarkup(createElement(Window));
    } finally {
      effects.length = 0;
      vi.unstubAllGlobals();
    }
  }
});

test("File > Open… goes on in the Files pane with the focus, or in a Files page that stands alone", () => {
  const alone = { tabs: [], page: "Home" };
  const split = {
    ...alone,
    shownPage: 2,
    startPage: 1,
    pages: [
      { id: 1, page: "Home" },
      { id: 2, page: "Home" },
    ],
    pairs: [{ left: { page: 1 }, right: { page: 2 }, share: 50 }],
  };
  type FilesPage = { pane?: "left" | "right"; focused?: true };
  const cases: [object, FilesPage[], number[]][] = [
    [alone, [{}], [1]],
    [split, [{ pane: "left" }, { pane: "right", focused: true }], [0, 1]],
    [split, [{ pane: "left", focused: true }, { pane: "right" }], [1, 0]],
  ];
  for (const [shown, files, focused] of cases) {
    vi.mocked(useState).mockReturnValueOnce([shown, vi.fn()]);
    const controls = files.map(() => ({ focus: vi.fn() }));
    let openFiles = () => {};
    function Window() {
      const children = Children.toArray(Frame().props.children);
      const strip = children.find(
        (item) => isValidElement(item) && item.type === TopBar,
      );
      const area = children.at(-1);
      if (
        !isValidElement<{ onOpenFiles: () => void }>(strip) ||
        !isValidElement<{ ref: { current: unknown } }>(area)
      )
        throw new Error("Missing tab strip or workspace");
      // Files pages in document order. Only a selector that names the focus passes an unfocused pane.
      area.props.ref.current = {
        querySelector: (selector: string) =>
          controls[
            files.findIndex(
              (page) =>
                !selector.includes("[data-focused]") ||
                page.focused ||
                !page.pane,
            )
          ],
      };
      openFiles = strip.props.onOpenFiles;
      return null;
    }
    try {
      renderToStaticMarkup(createElement(Window));
      openFiles();
    } finally {
      effects.length = 0;
    }
    expect(controls.map((control) => control.focus.mock.calls.length)).toEqual(
      focused,
    );
  }
});

test("only background presses on game rows bypass pane activation and editor blur", () => {
  const list = { path: "round.pgn", title: "Round", page: "Files" };
  vi.mocked(useState).mockReturnValueOnce([
    {
      tabs: [{ game: 1, picture: { tags: [], notation: [] } }],
      shownTab: 1,
      documents: [list],
      pairs: [
        { left: { board: 1 }, right: { document: list.path }, share: 50 },
      ],
    },
    vi.fn(),
  ]);
  class Cell {
    constructor(
      readonly table: string,
      readonly control?: string,
    ) {}
    closest(selector: string) {
      if (selector === "button")
        return this.control
          ? {
              hasAttribute: (name: string) =>
                name === "data-open-game" && this.control === "Open game 1",
            }
          : null;
      return selector === "[data-game-line]" && this.table !== "Moves played"
        ? this
        : null;
    }
    getAttribute(name: string) {
      if (name !== "data-game-line") return null;
      return this.table === "Database games" ? "select" : "open";
    }
  }
  vi.stubGlobal("Element", Cell);
  function Split() {
    const surface = Children.toArray(Frame().props.children).at(-1);
    type Surface = { onPointerDownCapture?: (event: Event) => void };
    if (!isValidElement<Surface>(surface)) throw new Error("Missing split");
    const press = (
      target: Cell,
      button: number,
      ctrlKey = false,
      metaKey = false,
    ) => {
      const event = new Event("pointerdown", { cancelable: true });
      Object.defineProperty(event, "target", { value: target });
      surface.props.onPointerDownCapture?.(
        Object.assign(event, { button, ctrlKey, metaKey }),
      );
      return [event.cancelBubble, event.defaultPrevented];
    };
    const pgn = new Cell("PGN games");
    const database = new Cell("Database games");
    expect(press(pgn, 1)).toEqual([true, true]);
    expect(press(database, 1)).toEqual([true, true]);
    expect(press(pgn, 0)).toEqual([false, false]);
    expect(press(database, 0, true)).toEqual([false, false]);
    expect(press(pgn, 0, true)).toEqual([true, true]);
    expect(press(pgn, 0, false, true)).toEqual([true, true]);
    expect(press(new Cell("PGN games", "Open game 1"), 0, true)).toEqual([
      true,
      true,
    ]);
    expect(press(new Cell("PGN games", "Delete game 1"), 0, true)).toEqual([
      false,
      false,
    ]);
    expect(press(new Cell("Moves played"), 1)).toEqual([false, false]);
    return null;
  }
  try {
    renderToStaticMarkup(createElement(Split));
  } finally {
    effects.length = 0;
    vi.unstubAllGlobals();
  }
});

test.each([true, false])(
  "quitting waits for a comment on a hidden board and protects its draft (accepted: %s)",
  async (accepted) => {
    const events = new EventTarget();
    vi.stubGlobal("window", events);
    vi.stubGlobal("HTMLElement", class {});
    vi.stubGlobal("document", { body: { inert: false } });
    ask.mockClear().mockResolvedValueOnce({
      type: "RestoreBoards",
      boards: [
        { game: 4, picture: { tags: [], notation: [] } },
        { game: 7, picture: { tags: [], notation: [] } },
      ],
      selected: 4,
    });
    const close = async () => {
      events.dispatchEvent(new Event("zobrist-close-requested"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    try {
      renderToStaticMarkup(createElement(Frame));
      const cleanup = effects.map((effect) => effect());
      hasDraft.mockReturnValueOnce(false).mockReturnValue(true);
      let finish = () => {};
      answersOnTheirWay.mockClear().mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      await close();
      expect(answersOnTheirWay.mock.calls).toEqual([[7]]);
      expect(ask.mock.calls).toEqual([
        [{ type: "RestoreBoards" }],
        [{ type: "IsNewPlayer" }],
      ]);
      expect(document.body.inert).toBe(true);
      hasDraft.mockReturnValue(!accepted);
      finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!accepted) {
        expect(ask.mock.calls).toEqual([
          [{ type: "RestoreBoards" }],
          [{ type: "IsNewPlayer" }],
        ]);
        expect(document.body.inert).toBe(false);
        hasDraft.mockReturnValue(false);
        await close();
      }
      expect(ask).toHaveBeenLastCalledWith({
        type: "QuitWithBoards",
        boards: [4, 7],
        selected: 4,
      });
      for (const dispose of cleanup) dispose?.();
    } finally {
      effects.length = 0;
      vi.unstubAllGlobals();
    }
  },
);

test("native drops leave an active import dialog in place", async () => {
  const events = new EventTarget();
  let open = true;
  vi.stubGlobal("window", events);
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("document", {
    body: { inert: false },
    querySelector: (selector: string) =>
      open && selector === "dialog[open][data-block-file-drop]" ? {} : null,
  });
  const detail = { paths: ["round.pgn"] };
  const send = async () => {
    events.dispatchEvent(new CustomEvent("zobrist-file-drop", { detail }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  try {
    renderToStaticMarkup(createElement(Frame));
    const cleanup = effects.map((effect) => effect());
    await send();
    expect(dropped).not.toHaveBeenCalled();
    open = false;
    await send();
    expect(dropped).toHaveBeenCalledExactlyOnceWith(detail, expect.any(Object));
    const stillHere = dropped.mock.calls[0]?.[1].followSelection();
    expect(stillHere()).toBe(true);
    open = true;
    expect(stillHere()).toBe(false);
    for (const dispose of cleanup) dispose?.();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("games from links open one after another, in the order of the links", async () => {
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("document", { body: { inert: false } });
  const links: string[] = [];
  const downloads: { link: string; refuse: (reason: string) => void }[] = [];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const send = async (link: string) => {
    links.push(link);
    events.dispatchEvent(new Event("zobrist-game-link"));
    await settle();
  };
  const requested = () => downloads.map(({ link }) => link);
  ask.mockImplementation((request: { type: string; link: string }) => {
    if (request.type === "TakeGameLink")
      return Promise.resolve({ link: links.shift() ?? null });
    if (request.type !== "OpenGameLink")
      return Promise.resolve({
        type: "RestoreBoards",
        boards: [],
        selected: null,
      });
    return new Promise((resolve) =>
      downloads.push({
        link: request.link,
        refuse: (reason) => resolve({ answer: { type: "Refused", reason } }),
      }),
    );
  });
  effects.length = 0;
  try {
    renderToStaticMarkup(createElement(Frame));
    const cleanup = effects.map((effect) => effect());
    await settle();
    await send("first");
    await send("second");
    expect(requested()).toEqual(["first"]);
    downloads[0]?.refuse("No such game.");
    await settle();
    expect(requested()).toEqual(["first", "second"]);
    downloads[1]?.refuse("No such game.");
    await settle();
    await send("third");
    expect(requested()).toEqual(["first", "second", "third"]);
    for (const dispose of cleanup) dispose?.();
  } finally {
    vi.unstubAllGlobals();
  }
});

const club = { path: "club.pgn", number: 1 };
const refusal = { type: "Refusal", reason: "cannotWrite", system: null };

function boardTab(game: number, picture: object, tab?: Partial<Tab>) {
  return {
    game,
    picture: { fen: "start", file: null, tags: [], unsaved: true, ...picture },
    bottomSide: "white",
    gameData: "closed",
    ...tab,
  } as Tab;
}

/** The panes of a window with these boards. Each look at them draws the newest state. */
function paneWindow(tabs: Tab[], drafts: number[] = []) {
  vi.stubGlobal("document", { body: { inert: false } });
  ask.mockReset();
  answersOnTheirWay.mockReset();
  const newest: { current: Shown } = {
    current: { tabs, page: "Home", shownTab: tabs[0]?.game },
  };
  const change = (next: Change) => {
    newest.current = apply(newest.current, next);
  };
  const tell = vi.fn();
  const editor = { focus: vi.fn() };
  const boards = {
    change,
    now: (game: number) => newest.current.tabs.find((tab) => tab.game === game),
    app: { tell },
  } as unknown as Boards;
  const panes = () => {
    let drawn: ReturnType<typeof usePaneChanges> | undefined;
    function Panes() {
      const restoreFocus = { current: editor as unknown as HTMLElement };
      drawn = usePaneChanges(
        newest,
        boards,
        (game) => drafts.includes(game),
        restoreFocus,
      );
      return null;
    }
    renderToStaticMarkup(createElement(Panes));
    effects.length = 0;
    if (!drawn) throw new Error("Missing panes");
    return drawn;
  };
  type Button = { children?: ReactNode; onClick?: () => unknown };
  const buttons = (node: ReactNode): Button[] =>
    Children.toArray(node).flatMap((item) => {
      if (!isValidElement<Button>(item)) return [];
      return item.type === "button"
        ? [item.props]
        : buttons(item.props.children);
    });
  return {
    change,
    tell,
    editor,
    panes,
    shown: () => newest.current,
    open: () => newest.current.tabs.map((tab) => tab.game),
    question: () => renderToStaticMarkup(panes().prompt),
    answers: () => buttons(panes().prompt).map(({ children }) => children),
    async close(game: number) {
      panes().close(game);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async answer(name: string) {
      const button = buttons(panes().prompt).find(
        ({ children }) => children === name,
      );
      if (!button) throw new Error(`Missing ${name}`);
      await button.onClick?.();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("closing an edited game asks in one dialog that names it, and Cancel keeps it and its focus", async () => {
  const players = [
    { name: "White", value: "Ada" },
    { name: "Black", value: "Bo" },
  ];
  const view = paneWindow([
    boardTab(4, {}),
    boardTab(7, { tags: players }),
    boardTab(9, { unsaved: false }),
  ]);
  await view.close(7);
  expect(view.question().match(/<dialog/g)).toHaveLength(1);
  expect(view.question()).toContain("Save changes to Ada - Bo?");
  expect(view.question()).toContain("Board 2 has unsaved changes.");
  expect(view.answers()).toEqual(["Cancel", "Discard", "Save"]);
  await view.answer("Cancel");
  expect(view.question()).toBe("");
  expect(view.editor.focus).not.toHaveBeenCalled();

  await view.close(4);
  expect(view.question()).toContain("Save changes to New game?");
  await view.answer("Cancel");
  expect(view.editor.focus).toHaveBeenCalledExactlyOnceWith({
    preventScroll: true,
  });
  expect(view.open()).toEqual([4, 7, 9]);

  await view.close(9);
  expect(view.question()).toBe("");
  expect(view.open()).toEqual([4, 7]);
  expect(ask.mock.calls).toEqual([[{ type: "CloseGame", game: 9 }]]);
});

test("Discard closes only the game in the question", async () => {
  const view = paneWindow([boardTab(4, {}), boardTab(7, {})]);
  await view.close(7);
  await view.answer("Discard");
  expect(view.open()).toEqual([4]);
  expect(view.shown().shownTab).toBe(4);
  expect(ask.mock.calls).toEqual([[{ type: "CloseGame", game: 7 }]]);
});

test("Save writes a background game to its own file and then closes only that game", async () => {
  const view = paneWindow([boardTab(4, {}), boardTab(7, { file: club })]);
  const { picture } = boardTab(7, { file: club, unsaved: false });
  ask.mockResolvedValueOnce({ answer: { type: "Saved", picture } });
  await view.close(7);
  await view.answer("Save");
  expect(ask.mock.calls).toEqual([
    [{ type: "SaveGame", game: 7 }],
    [{ type: "CloseGame", game: 7 }],
  ]);
  expect(view.tell).toHaveBeenCalledExactlyOnceWith("gamesWritten", {
    path: "club.pgn",
  });
  expect(view.open()).toEqual([4]);
  expect(view.shown().shownTab).toBe(4);
});

test("a failed save shows the game with its refusal, and a later save does not close it", async () => {
  const view = paneWindow([boardTab(4, {}), boardTab(7, { file: club })]);
  ask.mockResolvedValueOnce({ answer: refusal });
  await view.close(7);
  await view.answer("Save");
  expect(view.open()).toEqual([4, 7]);
  expect(view.question()).toBe("");
  expect(view.shown().shownTab).toBe(7);
  expect(view.shown().tabs[1]?.refusedSave).toEqual(refusal);
  expect(view.shown().tabs[1]?.picture.unsaved).toBe(true);
  expect(view.panes().afterSave(7)).toBeUndefined();
  expect(ask.mock.calls).toEqual([[{ type: "SaveGame", game: 7 }]]);
});

test("a background save that ends with a warning shows its game and leaves it open", async () => {
  const view = paneWindow([boardTab(4, {}), boardTab(7, { file: club })]);
  const { picture } = boardTab(7, { file: club, unsaved: false });
  ask.mockResolvedValueOnce({
    answer: { type: "SavedWithWarning", picture, warning: "Check it." },
  });
  await view.close(7);
  expect(view.shown().shownTab).toBe(4);
  await view.answer("Save");
  expect(view.shown().shownTab).toBe(7);
  expect(view.open()).toEqual([4, 7]);
  expect(view.shown().tabs[1]?.saveWarning).toBe("Check it.");
  expect(view.question()).toBe("");
  expect(ask.mock.calls).toEqual([[{ type: "SaveGame", game: 7 }]]);
});

test.each([true, false])(
  "Save asks a game without a file for its destination, and only that save closes it (cancelled first: %s)",
  async (cancelled) => {
    const view = paneWindow([boardTab(4, {}), boardTab(7, {})]);
    await view.close(7);
    await view.answer("Save");
    expect(view.question()).toBe("");
    expect(view.shown().shownTab).toBe(7);
    expect(view.shown().tabs[1]?.gameData).toBe("openToSave");
    expect(view.panes().afterSave(4)).toBeUndefined();
    const afterSave = view.panes().afterSave(7);
    expect(afterSave).toEqual(expect.any(Function));
    if (cancelled) {
      view.change({ type: "setGameData", game: 7, gameData: "closed" });
      expect(view.panes().afterSave(7)).toBeUndefined();
      view.change({ type: "setGameData", game: 7, gameData: "openToSave" });
    }

    const { picture } = boardTab(7, { file: club, unsaved: false });
    view.change({ type: "drawPicture", game: 7, picture });
    view.change({ type: "setGameData", game: 7, gameData: "closed" });
    afterSave?.();

    expect(view.open()).toEqual(cancelled ? [4, 7] : [4]);
    expect(ask.mock.calls).toEqual(
      cancelled ? [] : [[{ type: "CloseGame", game: 7 }]],
    );
  },
);

test("closing asks before it drops an unfinished comment or paste, and can go back to it", async () => {
  const panel = { type: "paste", text: "1. e4" } as const;
  const clean = { unsaved: false };
  const view = paneWindow(
    [boardTab(4, clean), boardTab(7, clean), boardTab(9, clean, { panel })],
    [7],
  );
  for (const game of [7, 9]) {
    view.change({ type: "showTab", game: 4 });
    await view.close(game);
    expect(view.question()).toContain(
      "Discard unfinished changes to New game?",
    );
    expect(view.answers()).toEqual(["Cancel", "Discard", "Keep editing"]);
    await view.answer("Keep editing");
    expect(view.question()).toBe("");
    expect(view.shown().shownTab).toBe(game);
  }
  expect(view.open()).toEqual([4, 7, 9]);
  expect(view.shown().tabs[2]?.panel).toEqual({ type: "paste", text: "1. e4" });
  expect(ask).not.toHaveBeenCalled();
});
