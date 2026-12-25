import { type EffectCallback, useLayoutEffect, useRef, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { BoardIdentity, type Game } from "../component";
import type { GamePicture } from "../generated/GamePicture";
import type { NotationMove } from "../generated/NotationMove";
import { Menu } from "./Menu";
import {
  changeEditor,
  hasDraft,
  NotationFace,
  NotationLines,
} from "./Notation";
import {
  annotationShortcut,
  changeNotationView,
  containsSelection,
  currentMove,
  trainingLine,
} from "./notationView";

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useRef: vi.fn(react.useRef),
    useLayoutEffect: vi.fn(react.useLayoutEffect),
    useState: vi.fn(react.useState),
  };
});
// The menu is a portal, which the server renderer refuses. The tests read what it was given.
vi.mock("./Menu", () => ({ Menu: vi.fn(() => null) }));

function move(
  text: string,
  place: number[],
  variations: NotationMove[][] = [],
): NotationMove {
  return {
    text,
    place,
    number: Math.ceil(place.length / 2),
    side: place.length % 2 ? "white" : "black",
    inVariation: place.some(Boolean),
    hasNextMove: true,
    commentsBefore: ["Preview spoiler"],
    commentsAfter: ["Solution spoiler"],
    symbols: ["!!"],
    moveSymbol: null,
    positionSymbol: null,
    variations,
  };
}

const alternative = [
  move("c5", [0, 1], [[move("e6", [0, 2]), move("d4", [0, 2, 0])]]),
  move("Nc3", [0, 1, 0]),
];
const moves = [
  move("e4", [0]),
  move("e5", [0, 0], [alternative, [move("c6", [0, 3])]]),
  move("Nf3", [0, 0, 0]),
  move("Nc6", [0, 0, 0, 0]),
];

test("annotation keys are local to the board and leave commands and composition alone", () => {
  const key = {
    key: "c",
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
  };
  expect(annotationShortcut(key)).toBe("after");
  expect(annotationShortcut({ ...key, key: "C", shiftKey: true })).toBe(
    "before",
  );
  expect(annotationShortcut({ ...key, key: "!", shiftKey: true })).toBe("!");
  expect(annotationShortcut({ ...key, key: "?" })).toBe("?");
  expect(annotationShortcut({ ...key, key: "=" })).toBe("=");
  for (const command of ["ctrlKey", "metaKey"]) {
    const all = { ...key, key: "a", [command]: true };
    expect(annotationShortcut(all)).toBe("after");
    expect(annotationShortcut({ ...all, key: "A", shiftKey: true })).toBe(
      "before",
    );
    expect(annotationShortcut({ ...all, key: "=" })).toBeUndefined();
  }
  expect(annotationShortcut({ ...key, key: "a" })).toBeUndefined();
  expect(annotationShortcut({ ...key, key: "ArrowRight" })).toBeUndefined();
  for (const modifier of [
    "ctrlKey",
    "altKey",
    "metaKey",
    "repeat",
    "isComposing",
  ]) {
    expect(annotationShortcut({ ...key, [modifier]: true })).toBeUndefined();
  }
});

test("annotation shortcuts target the selected move even in a nested variation", () => {
  expect(currentMove(moves, "0,2,0")?.text).toBe("d4");
  expect(currentMove(moves, "0,0,0")?.text).toBe("Nf3");
  expect(currentMove(moves, "")).toBeUndefined();
});

function render(
  board: object,
  place: number[],
  notation = moves,
  overrides: Partial<GamePicture> = { evaluation: "+4.23" },
) {
  const game: Game = {
    id: 1,
    picture: {
      notation,
      editRevision: 11,
      place,
      tags: [{ name: "Opening", value: "Opening spoiler" }],
      startComments: notation.length ? [] : ["Initial spoiler"],
      result: "whiteWin",
      turn: "white",
      hasNextMove: true,
      ...overrides,
    } as GamePicture,
    edit: vi.fn(),
    draw: vi.fn(),
  };
  const markup = renderToStaticMarkup(
    <BoardIdentity value={board}>
      <NotationFace game={game} focused />
    </BoardIdentity>,
  );
  expect(game.edit).not.toHaveBeenCalled();
  expect(game.draw).not.toHaveBeenCalled();
  return markup;
}

test("a pending comment survives a file renumbering while the board is hidden", () => {
  const notation = structuredClone(moves);
  const board = {};
  const text = { current: "Old" };
  changeEditor(board, {
    draft: {
      side: "after",
      place: [0],
      label: "after 1. e4",
      texts: ["Old"],
      index: 0,
      text,
      editRevision: 11,
    },
  });
  expect(hasDraft(board, true)).toBe(false);
  text.current = "My pending edit";
  const renumbered = { file: { path: "club.pgn", number: 1 } };
  expect(hasDraft(board)).toBe(true);
  expect(hasDraft(board, true)).toBe(true);
  expect(render(board, [0], notation, renumbered)).toContain("My pending edit");
  expect(hasDraft({})).toBe(false);
  expect(render(board, [0, 0], structuredClone(notation))).toContain(
    "My pending edit",
  );
  const stale = render(board, [0, 0], notation, { editRevision: 12 });
  expect(stale).toContain("My pending edit");
  expect(stale).toContain(
    "The game changed. Copy your draft and reopen the comment.",
  );
  expect(render({}, [0, 0], notation)).not.toContain("My pending edit");
  changeEditor(board, null);
  expect(hasDraft(board)).toBe(false);
});

test("resizing follows the current move until the reader scrolls elsewhere", () => {
  const pane = Object.assign(new EventTarget(), {
    scrollTop: 0,
    scrollHeight: 1000,
    clientHeight: 200,
    getBoundingClientRect() {
      return { top: 0, bottom: this.clientHeight, height: this.clientHeight };
    },
    querySelector: (selector: string) =>
      selector === "button[aria-current]" ? active : null,
  });
  const active = {
    getBoundingClientRect: () => {
      const top = 800 - pane.scrollTop;
      return { top, bottom: top + 20, height: 20 };
    },
  };
  const effects: EffectCallback[] = [];
  let notify = () => {};
  const resize = (height: number) => {
    pane.clientHeight = height;
    pane.scrollTop = Math.min(pane.scrollTop, pane.scrollHeight - height);
    notify();
  };
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  try {
    // Server rendering leaves the pane ref empty and skips the layout effects.
    vi.mocked(useRef).mockReturnValueOnce({ current: pane });
    vi.mocked(useLayoutEffect).mockImplementation((effect) => {
      effects.push(effect);
    });
    render({}, [0, 0]);
    const cleanup = effects.map((effect) => effect());
    expect(pane.scrollTop).toBe(710);
    resize(80);
    expect(pane.scrollTop).toBe(770);
    resize(400);
    expect(pane.scrollTop).toBe(600);
    resize(80);
    expect(pane.scrollTop).toBe(770);

    pane.scrollTop = 0;
    pane.dispatchEvent(new Event("scroll"));
    resize(1000);
    resize(200);
    expect(pane.scrollTop).toBe(0);
    pane.scrollTop = 150;
    resize(180);
    expect(pane.scrollTop).toBe(150);
    for (const dispose of cleanup) dispose?.();
  } finally {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  }
});

test("direct editing distinguishes separate notes, including identical text on the same side", () => {
  const line = structuredClone(moves);
  const reply = line[1];
  if (!reply) throw new Error("Missing reply");
  reply.commentsAfter = ["One note.", "Another note.", "One note."];
  const markup = render({}, [0, 0], line);
  expect(markup).toContain("Double-click to edit comment before 1... c5");
  expect(markup).toContain("Double-click to edit comment after 1... c5");
  expect(markup).toContain(
    'Double-click to edit comment after 1... e5 (1 of 3)">One note.</span>',
  );
  expect(markup).toContain(
    'Double-click to edit comment after 1... e5 (2 of 3)">Another note.</span>',
  );
  expect(markup).toContain(
    'Double-click to edit comment after 1... e5 (3 of 3)">One note.</span>',
  );
  expect(markup).toContain('aria-current="true">e5!!</button>');
  const board = {};
  changeNotationView(board, { training: false, folded: true });
  expect(render(board, [0, 0])).not.toContain(
    "Double-click to edit comment after 1... c5",
  );
});

test("copying adjacent inline notes keeps a space between the two edit targets", () => {
  const first = move("e4", [0]);
  first.commentsAfter = ["First", "Second"];
  const markup = render({}, [], [first]);
  expect(markup).toContain("First</span> <span");
  expect(markup.replace(/<[^>]+>/g, "")).toContain("First Second");
});

test("an opening paragraph can be edited before the game has any moves", () => {
  expect(render({}, [], [])).toContain(
    "Double-click to edit comment at the start of the game",
  );
});

test("a short comment before the first move stands in the text, long and multiline notes have paragraphs", () => {
  const first = move("e4", [0]);
  first.commentsBefore = ["What do we play?"];
  first.commentsAfter = [
    "Best by test!",
    "Examine the central pawn structure before developing your pieces and choosing which side to castle.",
    "Two ideas:\nDefend or attack.",
  ];
  const markup = render({}, [], [first]);
  expect(markup).toMatch(
    /<span [^>]*data-editable="before" title="[^"]+">What do we play\?<\/span>/,
  );
  expect(markup.match(/data-paragraph="true"/g)).toHaveLength(2);
  expect(markup).toMatch(
    /<span [^>]*data-editable="after" title="[^"]+">Best by test!<\/span>/,
  );
  const start = { startComments: ["Chapter one"] };
  expect(render({}, [], [first], start)).toMatch(
    /<span [^>]*data-editable="before" title="[^"]+">Chapter one<\/span>/,
  );
});

test("training hides the solution, other branches, result and annotations only on its own tile", () => {
  const board = {};
  changeNotationView(board, { training: true, folded: false });
  const hidden = render(board, [0, 2]);
  expect(hidden).toContain("Reveal next");
  expect(hidden).toContain("Exit training");
  expect(hidden).toContain('aria-current="true">e6</button>');
  expect(hidden).toContain(">e4</button>");
  expect(hidden).not.toMatch(/spoiler|!!|1–0|4\.23|>e5|>c5|>c6|>d4|>Nf3|>Nc3/);
  const other = render({}, [0, 2]);
  expect(other).not.toMatch(/Reveal next|Exit training|<fieldset/);
  expect(other).toContain("Solution spoiler");
  expect(other).toContain("Opening spoiler");
  expect(other).toContain("d4!!");
  expect(other).toContain("1–0");
  expect(render(board, [])).toContain("White to move");
  expect(render(board, [])).not.toContain(">e4");
  expect(render(board, [], [])).not.toContain("Initial spoiler");
});

const caroKann = { code: "B12", name: "Caro-Kann Defense" };

test("the heading names the opening on the board, also in a game without tags", () => {
  const named = render({}, [0], moves, { tags: [], opening: caroKann });
  expect(named).toContain("<strong>B12</strong> Caro-Kann Defense</p>");
  const unnamed = render({}, [], moves, { tags: [] });
  expect(unnamed).not.toContain("<strong>");
});

test("the heading shows a code or name of the file once when the board has the same", () => {
  const tags = [
    { name: "White", value: "Alpha" },
    { name: "Date", value: "2024.01.01" },
    { name: "ECO", value: "B12" },
    { name: "Opening", value: "Caro-Kann Defense" },
  ];
  const same = render({}, [0], moves, { tags, opening: caroKann });
  expect(same).toContain(">2024.01.01</div>");
  expect(same).toContain("<strong>B12</strong> Caro-Kann Defense</p>");
  const kingsPawn = { code: "B00", name: "King's Pawn Game" };
  const other = render({}, [0], moves, { tags, opening: kingsPawn });
  expect(other).toContain(">2024.01.01 · B12 · Caro-Kann Defense</div>");
});

test("training leaves out the name of the opening", () => {
  const board = {};
  changeNotationView(board, { training: true, folded: false });
  const hidden = render(board, [0], moves, { tags: [], opening: caroKann });
  expect(hidden).not.toContain("Caro-Kann");
});

test("the notation shows the evaluation but leaves the times to the board", () => {
  const times: Partial<GamePicture> = {
    clock: { side: "black", time: "0:04:56" },
    elapsed: { side: "black", time: "0:00:04" },
  };
  const evaluated = render({}, [0, 0], moves, {
    ...times,
    evaluation: "+4.23",
  });
  expect(evaluated).toContain("Evaluation <strong>+4.23</strong>");
  expect(evaluated).not.toMatch(/0:04:56|0:00:04/);
  const timed = render({}, [0, 0], moves, times);
  expect(timed).not.toContain("Recorded move values");
});

test("reveal adds exactly one move along the selected line, including nested alternatives", () => {
  const original = structuredClone(moves);
  const texts = (place: number[]) =>
    trainingLine(moves, place, true).map((move) => move.text);
  expect(texts([])).toEqual(["e4"]);
  expect(texts([0])).toEqual(["e4", "e5"]);
  expect(texts([0, 0])).toEqual(["e4", "e5", "Nf3"]);
  expect(texts([0, 1])).toEqual(["e4", "c5", "Nc3"]);
  expect(texts([0, 2])).toEqual(["e4", "e6", "d4"]);
  expect(texts([0, 3])).toEqual(["e4", "c6"]);
  expect(moves).toEqual(original);
});

test("folding keeps the selected nested variation and the line of an active draft", () => {
  const board = {};
  changeNotationView(board, { training: false, folded: true });
  const folded = render(board, [0, 2]);
  expect(folded).toContain('aria-current="true">e6!!</button>');
  expect(folded).toContain("1 hidden at 1... e5");
  expect(folded).not.toContain(">c6!!</button>");
  expect(folded).toContain(">Nc6!!</button>");
  expect(render(board, [0])).toContain("2 hidden at 1... e5");
  expect(containsSelection(alternative, "0", "0,2,0")).toBe(true);
  expect(containsSelection(alternative, "0", "0,3")).toBe(false);
  expect(render({}, [0])).toContain(">c6!!</button>");
});

test("expanding one branch keeps its nested alternatives folded until selected", () => {
  const board = {};
  const expanded = { revision: 11, places: new Set(["0,0"]) };
  changeNotationView(board, { training: false, folded: true, expanded });
  const opened = render(board, [0]);
  expect(opened).toContain(">c5!!</button>");
  expect(opened).toContain(">c6!!</button>");
  expect(opened).not.toContain(">e6!!</button>");
  expect(opened).toContain("1 hidden at 1... c5");
  changeNotationView(board, {
    training: false,
    folded: true,
    expanded: { ...expanded, revision: 10 },
  });
  expect(render(board, [0])).not.toContain(">c5!!</button>");
});

function quiet(
  text: string,
  place: number[],
  variations: NotationMove[][] = [],
): NotationMove {
  return {
    ...move(text, place, variations),
    commentsBefore: [],
    commentsAfter: [],
    symbols: [],
  };
}

// 1. e4 e5 2. Nf3 Nc6 (2... Nf6 {Petrov})
const petrov: NotationMove = {
  ...quiet("Nf6", [0, 0, 0, 1]),
  commentsAfter: ["Petrov"],
  hasNextMove: false,
};
const knights = [
  quiet("e4", [0]),
  quiet("e5", [0, 0]),
  quiet("Nf3", [0, 0, 0]),
  quiet("Nc6", [0, 0, 0, 0], [[petrov]]),
];

function renderVariationMenuOnly(
  notation: NotationMove[],
  place: number[],
  board = {},
) {
  const edit = vi.fn(async () => null);
  const picture = {
    notation,
    revision: 7,
    editRevision: 11,
    place,
    tags: [],
    startComments: [],
    result: "unknown",
    turn: "white",
    hasNextMove: false,
  } as unknown as GamePicture;
  const markup = renderToStaticMarkup(
    <BoardIdentity value={board}>
      <NotationFace game={{ picture, edit }} focused variationMenuOnly />
    </BoardIdentity>,
  );
  return { markup, edit };
}

test("a host with only walks and variation tools shows both lines and folds them, without the editing controls", () => {
  const { markup, edit } = renderVariationMenuOnly(knights, [0, 0, 0, 1]);
  expect(markup.replace(/<[^>]+>/g, "")).toContain(
    "1.e4e52.Nf3Nc6(2...Nf6Petrov)",
  );
  expect(markup).toContain('aria-current="true">Nf6</button>');
  expect(markup).toMatch(
    /<span [^>]*role="note" data-note="0,0,0,1:after:0">Petrov<\/span>/,
  );
  expect(markup).toContain("Collapse variations outside the current line");
  expect(markup).not.toMatch(/Double-click|data-editable|Training/);
  expect(edit).not.toHaveBeenCalled();

  const folded = {};
  changeNotationView(folded, { training: false, folded: true });
  const mainLine = renderVariationMenuOnly(knights, [0, 0, 0], folded).markup;
  expect(mainLine).toContain("Show variations, 1 hidden at 2... Nc6");
  expect(mainLine).not.toContain(">Nf6</button>");
  expect(
    renderVariationMenuOnly(knights, [0, 0, 0, 1], folded).markup,
  ).toContain('aria-current="true">Nf6</button>');

  const trained = {};
  changeNotationView(trained, { training: true, folded: false });
  const untrained = renderVariationMenuOnly(knights, [0, 0, 0], trained).markup;
  expect(untrained).toContain(">Nf6</button>");
  expect(untrained).toContain("Petrov");
  expect(untrained).not.toContain("Reveal next");

  expect(
    renderVariationMenuOnly(knights.slice(0, 3), [0, 0, 0]).markup,
  ).not.toContain("Notation display");
  const unplayed = renderVariationMenuOnly([], []).markup;
  expect(unplayed).toContain(">Play a move on the board.</p>");
  expect(render({}, [], [], { startComments: [] })).toContain(
    ">Play a move or paste a PGN from the Edit menu.</p>",
  );
});

test("the move menu of such a host holds only the three variation tools and sends each as an edit of that move", async () => {
  const { useState: realState } =
    await vi.importActual<typeof import("react")>("react");
  const menu = {
    move: petrov,
    point: { x: 0, y: 0 },
    button: { focus: vi.fn() },
    revision: 7,
    editRevision: 11,
    submenu: null,
  };
  const openMenu = () => {
    let states = 0;
    // The open menu is the second state of the face. A right-click on the move sets it.
    vi.mocked(useState).mockImplementation((...initial: unknown[]) => {
      states += 1;
      return states === 2 ? [menu, vi.fn()] : realState(initial[0]);
    });
  };
  const entries = () => vi.mocked(Menu).mock.lastCall?.[0].entries ?? [];
  const names = () =>
    entries().map((entry) => ("name" in entry ? entry.name : entry));
  try {
    openMenu();
    render({}, [0, 0, 0, 1], knights, { revision: 7 });
    expect(names()).toEqual([
      "Promote variation",
      "Delete variation",
      "Delete the rest",
      { separator: "symbols" },
      "Move symbol",
      "Position symbol",
      { separator: "comment" },
      "Comment before",
      "Edit comment after",
      { separator: "times" },
      "Move times…",
    ]);

    openMenu();
    const { edit } = renderVariationMenuOnly(knights, [0, 0, 0, 1]);
    expect(entries()).toEqual([
      expect.objectContaining({ name: "Promote variation", disabled: false }),
      expect.objectContaining({ name: "Delete variation", disabled: false }),
      expect.objectContaining({ name: "Delete the rest", disabled: true }),
    ]);
    for (const entry of entries()) if ("run" in entry) entry.run();
    const request = {
      type: "EditMove",
      revision: 7,
      editRevision: 11,
      place: [0, 0, 0, 1],
    };
    expect(edit.mock.calls).toEqual([
      [{ ...request, action: { type: "PromoteVariation" } }],
      [{ ...request, action: { type: "DeleteVariation" } }],
      [{ ...request, action: { type: "DeleteRest" } }],
    ]);
  } finally {
    vi.resetAllMocks();
  }
});

test("a stored game shows its comments, variations and result without editing tools", () => {
  const page = renderToStaticMarkup(
    <NotationLines
      startComments={["From the archive."]}
      moves={[
        { ...move("d4", [0]), commentsBefore: [], commentsAfter: [] },
        {
          ...move(
            "d5",
            [0, 0],
            [
              [
                {
                  ...move("Nf6", [0, 1]),
                  commentsBefore: [],
                  commentsAfter: ["Indian."],
                  symbols: ["!?"],
                },
              ],
            ],
          ),
          commentsBefore: [],
          commentsAfter: ["Main reply."],
          symbols: [],
        },
      ]}
      result="blackWin"
      currentPlace="0,1"
      onGoTo={vi.fn()}
    />,
  );
  expect(
    page
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  ).toBe("From the archive. 1. d4!! d5 Main reply. ( 1... Nf6!? Indian. ) 0–1");
  expect(page.match(/<button[^>]*aria-current="true"[^>]*>Nf6/g)).toHaveLength(
    1,
  );
  // The arrow keys stay in a line, so Tab has to reach the start of each variation.
  expect(page.match(/<button[^>]*tabindex="-1"[^>]*>[^<]+/gi)).toHaveLength(2);
  expect(page).not.toMatch(/<button[^>]*tabindex="-1"[^>]*>Nf6/i);
  expect(page).not.toContain("data-editable");
});
