import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { GameEdit } from "../component";
import { AnnotationPanel } from "../controls/AnnotationPanel";
import { NotationFace } from "../controls/Notation";
import type { GamePicture } from "../generated/GamePicture";
import type { NotationMove } from "../generated/NotationMove";
import { AnalysisWorkspace } from "./AnalysisWorkspace";
import { Board } from "./Board";
import { NotationTools } from "./NotationTools";

// The browser has no desktop process. An import that reaches it fails every test here.
vi.mock("../ipc", () => {
  throw new Error("The workspace must not load the desktop connection.");
});
vi.mock("./Board", () => ({ Board: vi.fn(() => null) }));
vi.mock("../controls/Notation", () => ({ NotationFace: vi.fn(() => null) }));
vi.mock("../controls/AnnotationPanel", () => ({
  AnnotationPanel: vi.fn(() => null),
}));
vi.mock("./NotationTools", async (original) => {
  const view = await original<typeof import("./NotationTools")>();
  return { ...view, NotationTools: vi.fn(view.NotationTools) };
});

// Tests run without a browser. State lives on between the static renders, and the effects run
// after each of them.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  nextState: 0,
  effects: [] as (() => unknown)[],
}));
vi.mock("react", async (original) => {
  const useEffect = (run: () => unknown) => {
    hooks.effects.push(run);
  };
  return {
    ...(await original<typeof import("react")>()),
    useState(initial: unknown) {
      const index = hooks.nextState++;
      if (index === hooks.states.length)
        hooks.states.push(typeof initial === "function" ? initial() : initial);
      return [
        hooks.states[index],
        (value: unknown) => {
          hooks.states[index] =
            typeof value === "function" ? value(hooks.states[index]) : value;
        },
      ];
    },
    useRef(initial: unknown) {
      const index = hooks.nextState++;
      if (index === hooks.states.length)
        hooks.states.push({ current: initial });
      return hooks.states[index];
    },
    useEffect,
    useLayoutEffect: useEffect,
  };
});

const move = (
  text: string,
  place: number[],
  number: number,
  side: "white" | "black",
  variations: NotationMove[][] = [],
) => ({ text, place, number, side, variations }) as NotationMove;
const opening = [
  move("e4", [0], 1, "white"),
  move("e5", [0, 0], 1, "black"),
  move("Nf3", [0, 0, 0], 2, "white"),
];
const oneLine = [...opening, move("Nc6", [0, 0, 0, 0], 2, "black")];
const bothLines = [
  ...opening,
  move("Nc6", [0, 0, 0, 0], 2, "black", [
    [move("Nf6", [0, 0, 0, 1], 2, "black")],
  ]),
];

/** 1. e4 e5 2. Nf3 Nc6 *, standing after 2. Nf3. */
const afterKnight = {
  revision: 3,
  editRevision: 1,
  tags: [
    { name: "White", value: "Ada" },
    { name: "Black", value: "Ben" },
  ],
  fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2",
  turn: "black",
  place: [0, 0, 0],
  notation: oneLine,
  inVariation: false,
  hasNextMove: true,
  comment: "",
  squares: [],
  arrows: [],
} as unknown as GamePicture;
const afterPetrov: GamePicture = {
  ...afterKnight,
  revision: 4,
  editRevision: 2,
  fen: "rnbqkb1r/pppp1ppp/5n2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3",
  turn: "white",
  place: [0, 0, 0, 1],
  notation: bothLines,
  inVariation: true,
  hasNextMove: false,
};

let picture = afterKnight;
const edit = vi.fn<(intent: GameEdit) => Promise<GamePicture | null>>();
const onSave = vi.fn();

type Listener = (event: object) => void;
const listeners = new Map<string, Set<Listener>>();
const page = {
  activeElement: null as unknown,
  querySelector: vi.fn<() => object | null>(),
  addEventListener(type: string, listener: Listener) {
    const known = listeners.get(type) ?? new Set<Listener>();
    listeners.set(type, known.add(listener));
  },
  removeEventListener(type: string, listener: Listener) {
    listeners.get(type)?.delete(listener);
  },
};
class PageElement {
  isContentEditable = false;
}
class Input extends PageElement {}
class Select extends PageElement {}
class TextArea extends PageElement {
  blur = vi.fn();
}
let cleanups: unknown[] = [];

beforeEach(() => {
  hooks.states.length = 0;
  hooks.effects.length = 0;
  cleanups = [];
  listeners.clear();
  picture = afterKnight;
  edit.mockReset();
  onSave.mockReset();
  page.activeElement = null;
  page.querySelector.mockReset().mockReturnValue(null);
  vi.stubGlobal("document", page);
  vi.stubGlobal("HTMLElement", PageElement);
  vi.stubGlobal("HTMLInputElement", Input);
  vi.stubGlobal("HTMLSelectElement", Select);
  vi.stubGlobal("HTMLTextAreaElement", TextArea);
});

afterEach(() => vi.unstubAllGlobals());

function draw(focused = true) {
  hooks.nextState = 0;
  return renderToStaticMarkup(
    <AnalysisWorkspace
      picture={picture}
      edit={edit}
      focused={focused}
      onSave={onSave}
    />,
  );
}

function runEffects() {
  for (const cleanup of cleanups) {
    if (typeof cleanup === "function") cleanup();
  }
  cleanups = hooks.effects.splice(0).map((run) => run());
}

function render(focused = true) {
  const markup = draw(focused);
  runEffects();
  return markup;
}

/** What the workspace gave this part in the last render. */
function given<Props>(part: (props: Props) => ReactNode): Props {
  const props = vi.mocked(part).mock.lastCall?.[0];
  if (!props) throw new Error("The workspace does not show this part.");
  return props;
}

function press(key: string, more: object = {}) {
  const event = {
    key,
    target: new PageElement(),
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    preventDefault: vi.fn(),
    ...more,
  };
  for (const listener of listeners.get("keydown") ?? []) {
    listener(event);
  }
  return event;
}

/** Waits until the workspace has heard the answers that are there. */
const heard = () => new Promise((done) => setTimeout(done));

function answer(next: GamePicture) {
  edit.mockImplementationOnce(async () => {
    picture = next;
    return next;
  });
}

test("a new reply gets a comment and an arrow beside the main line", async () => {
  expect(render()).not.toContain('aria-label="Choose continuation"');

  answer(afterPetrov);
  await given(Board).onMove({ from: "g8", to: "f6", promotion: null });
  render();
  expect(given(Board).picture).toHaveProperty("place", [0, 0, 0, 1]);

  const commented = { ...afterPetrov, comment: "Petrov" };
  answer(commented);
  await given(AnnotationPanel).onAnnotate({
    type: "SetComment",
    text: "Petrov",
  });
  render();
  expect(given(AnnotationPanel).picture.comment).toBe("Petrov");

  const arrow = { color: "green", from: "g8", to: "f6" } as const;
  answer({ ...commented, arrows: [arrow] });
  await given(Board).onShapes({ squares: [], arrows: [arrow] });
  render();
  expect(given(Board).picture.arrows).toEqual([arrow]);

  answer({ ...afterKnight, revision: 5, notation: bothLines });
  press("ArrowLeft");
  await heard();
  expect(render()).toContain('aria-label="Choose continuation"');
  expect(
    given(NotationFace).game.picture.notation[3]?.variations[0]?.[0]?.text,
  ).toBe("Nf6");

  answer({
    ...afterKnight,
    revision: 6,
    notation: bothLines,
    place: [0, 0, 0, 0],
    hasNextMove: false,
  });
  press("End");
  await heard();
  render();
  expect(given(Board).picture).toHaveProperty("place", [0, 0, 0, 0]);

  expect(edit.mock.calls).toEqual([
    [
      {
        type: "PlayMove",
        revision: 3,
        from: "g8",
        to: "f6",
        promotion: null,
      },
    ],
    [{ type: "SetComment", text: "Petrov" }],
    [{ type: "SetShapes", squares: [], arrows: [arrow] }],
    [{ type: "GoTo", place: [0, 0, 0] }],
    [{ type: "GoTo", place: [0, 0, 0, 0] }],
  ]);
});

test.each([
  ["Promote variation", "PromoteVariation"],
  ["Delete variation", "DeleteVariation"],
])("%s edits the move that the notation shows", (name, type) => {
  picture = afterPetrov;
  render();
  const tools = given(NotationTools).groups.flat();
  expect(tools.map((tool) => [tool.name, tool.disabled])).toEqual([
    ["Promote variation", false],
    ["Delete variation", false],
    ["Delete the rest", true],
  ]);
  tools.find((tool) => tool.name === name)?.run();
  expect(edit.mock.calls).toEqual([
    [
      {
        type: "EditMove",
        revision: 4,
        editRevision: 2,
        place: [0, 0, 0, 1],
        action: { type },
      },
    ],
  ]);
});

test("Delete the rest needs a move that stays", () => {
  render();
  const deleteRest = () => given(NotationTools).groups.flat()[2];
  expect(deleteRest()).toMatchObject({
    name: "Delete the rest",
    disabled: false,
  });
  deleteRest()?.run();
  expect(edit.mock.calls).toEqual([
    [
      {
        type: "EditMove",
        revision: 3,
        editRevision: 1,
        place: [0, 0, 0],
        action: { type: "DeleteRest" },
      },
    ],
  ]);
  picture = { ...afterKnight, place: [] };
  render();
  expect(deleteRest()).toMatchObject({ disabled: true });
});

test("a refused move or drawing leaves the board again", async () => {
  render();
  expect(given(Board).picture).toBe(afterKnight);
  edit.mockResolvedValueOnce(null);
  await given(Board).onMove({ from: "g8", to: "f6", promotion: null });
  render();
  const first = given(Board).picture;
  expect(first).not.toBe(afterKnight);
  expect(first).toEqual(afterKnight);

  edit.mockRejectedValueOnce(new Error("The worker stopped."));
  await expect(
    given(Board).onShapes({ squares: [], arrows: [] }),
  ).rejects.toThrow("The worker stopped.");
  render();
  expect(given(Board).picture).not.toBe(first);
  expect(given(Board).picture).toEqual(afterKnight);
});

/** An edit whose answer comes when the test wants it. */
function hold() {
  let settle: (next: GamePicture | null) => void = () => {};
  edit.mockReturnValueOnce(
    new Promise((resolve) => {
      settle = resolve;
    }),
  );
  return async (next: GamePicture | null) => {
    settle(next);
    await heard();
    // The browser can run the effects of the last drawing after an answer has arrived.
    runEffects();
    if (next) picture = next;
    render();
    render();
  };
}
const played = () =>
  edit.mock.calls.map(([intent]) =>
    intent.type === "PlayMove"
      ? [intent.revision, intent.from, intent.to, intent.promotion]
      : intent.type,
  );
const petrov = { from: "g8", to: "f6", promotion: null };
const takesPawn = { from: "f3", to: "e5", promotion: null };
const pawnUp = { from: "d7", to: "d6", promotion: null };
const legalAfterPetrov: GamePicture = {
  ...afterPetrov,
  legalMoves: [{ from: "f3", to: "e5", promotion: false }],
};

test("moves played before the answers are sent one by one in their order", async () => {
  render();
  const first = hold();
  given(Board).onMove(petrov);
  render();
  given(Board).onMove(takesPawn);
  render();
  given(Board).onMove(pawnUp);
  draw();
  expect(given(Board).ahead?.moves).toEqual([petrov, takesPawn, pawnUp]);
  expect(played()).toEqual([[3, "g8", "f6", null]]);

  const second = hold();
  await first(legalAfterPetrov);
  expect(given(Board).ahead?.moves).toEqual([takesPawn, pawnUp]);
  expect(played().slice(1)).toEqual([[4, "f3", "e5", null]]);

  const third = hold();
  await second({
    ...afterPetrov,
    revision: 5,
    legalMoves: [{ from: "d7", to: "d6", promotion: false }],
  });
  expect(given(Board).ahead?.moves).toEqual([pawnUp]);
  expect(played().slice(2)).toEqual([[5, "d7", "d6", null]]);
  await third({ ...afterPetrov, revision: 6 });
  expect(given(Board).ahead?.moves).toEqual([]);
  expect(edit).toHaveBeenCalledTimes(3);
});

test("an illegal move leaves the board with all moves after it", async () => {
  render();
  const first = hold();
  given(Board).onMove(petrov);
  given(Board).onMove({ from: "f3", to: "f6", promotion: null });
  given(Board).onMove(pawnUp);
  await first({
    ...legalAfterPetrov,
    legalMoves: [
      { from: "f3", to: "e5", promotion: false },
      { from: "d7", to: "d6", promotion: false },
    ],
  });
  expect(given(Board).ahead?.moves).toEqual([]);
  expect(edit).toHaveBeenCalledTimes(1);
});

test("a refused move takes all moves after it with it, and the next one is sent again", async () => {
  render();
  const first = hold();
  given(Board).onMove(petrov);
  given(Board).onMove(takesPawn);
  await first(null);
  expect(given(Board).ahead?.moves).toEqual([]);
  expect(edit).toHaveBeenCalledTimes(1);
  hold();
  given(Board).onMove(petrov);
  expect(played()).toEqual([
    [3, "g8", "f6", null],
    [3, "g8", "f6", null],
  ]);
});

test("a promotion among the waiting moves is sent once the player chose its piece", async () => {
  render();
  const first = hold();
  const promotion = { from: "a7", to: "a8" };
  given(Board).onMove(petrov);
  given(Board).onMove({ ...promotion, promotion: null });
  given(Board).onMove(pawnUp);
  await first({
    ...afterPetrov,
    legalMoves: [{ ...promotion, promotion: true }],
  });
  expect(edit).toHaveBeenCalledTimes(1);
  expect(given(Board).ahead?.moves).toHaveLength(2);
  hold();
  given(Board).onMove({ ...promotion, promotion: "queen" });
  render();
  expect(played().slice(1)).toEqual([[4, "a7", "a8", "queen"]]);
  expect(given(Board).ahead?.moves).toEqual([
    { ...promotion, promotion: "queen" },
    pawnUp,
  ]);
  given(Board).ahead?.drop();
  render();
  expect(given(Board).ahead?.moves).toEqual([]);
});

test("a late refusal does not replace a newer picture", async () => {
  render();
  let refuse = () => {};
  edit.mockReturnValueOnce(
    new Promise((resolve) => {
      refuse = () => resolve(null);
    }),
  );
  const refused = given(Board).onMove({
    from: "g8",
    to: "f6",
    promotion: null,
  });
  picture = afterPetrov;
  render();
  refuse();
  await refused;
  render();
  expect(given(Board).picture).toBe(afterPetrov);
});

test.each([
  ["Home", []],
  ["ArrowLeft", [0, 0]],
  ["ArrowRight", [0, 0, 0, 0]],
  ["End", [0, 0, 0, 0]],
])("%s walks the line", (key, place) => {
  render();
  expect(press(key).preventDefault).toHaveBeenCalledOnce();
  expect(edit.mock.calls).toEqual([[{ type: "GoTo", place }]]);
});

const atStart: GamePicture = { ...afterKnight, place: [] };
const steps = () =>
  edit.mock.calls.map(([intent]) =>
    intent.type === "GoTo" ? intent.place : intent.type,
  );
const isOffered = (markup: string, button: string) =>
  !markup
    .match(new RegExp(`<button[^>]*aria-label="${button}"[^>]*>`))?.[0]
    .includes("disabled");

test("steps before the answer go on from the last step", async () => {
  picture = atStart;
  expect(isOffered(render(), "Previous move")).toBe(false);
  const first = hold();
  press("ArrowRight");
  expect(isOffered(render(), "Previous move")).toBe(true);
  for (const key of ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft"]) {
    press(key);
    render();
  }
  expect(steps()).toEqual([[0]]);

  const second = hold();
  await first({ ...afterKnight, place: [0] });
  expect(steps()).toEqual([[0], [0, 0, 0]]);
  press("ArrowRight");
  expect(isOffered(render(), "Next move")).toBe(false);
  expect(press("ArrowRight").preventDefault).not.toHaveBeenCalled();

  const third = hold();
  await second(afterKnight);
  await third({ ...afterKnight, place: [0, 0, 0, 0], hasNextMove: false });
  expect(steps()).toEqual([[0], [0, 0, 0], [0, 0, 0, 0]]);
  edit.mockResolvedValueOnce(null);
  press("ArrowLeft");
  expect(steps().slice(3)).toEqual([[0, 0, 0]]);
});

test("a click in the notation replaces the steps that wait", async () => {
  picture = atStart;
  render();
  const first = hold();
  press("ArrowRight");
  render();
  press("ArrowRight");
  render();
  given(NotationFace).game.edit({ type: "GoTo", place: [0, 0, 0, 0] });
  render();
  hold();
  await first({ ...afterKnight, place: [0] });
  expect(steps()).toEqual([[0], [0, 0, 0, 0]]);
});

test("a refused step takes the steps after it with it", async () => {
  picture = atStart;
  render();
  const first = hold();
  press("ArrowRight");
  render();
  press("ArrowRight");
  render();
  await first(null);
  expect(steps()).toEqual([[0]]);
  hold();
  press("ArrowRight");
  expect(steps()).toEqual([[0], [0]]);
});

test("a key that is not a step for this board stays with the page", () => {
  render();
  const editable = new PageElement();
  editable.isContentEditable = true;
  const ignored = [
    press("ArrowLeft", { target: new TextArea() }),
    press("ArrowLeft", { target: new Input() }),
    press("ArrowLeft", { target: new Select() }),
    press("ArrowLeft", { target: editable }),
    press("ArrowLeft", { altKey: true }),
    press("ArrowLeft", { ctrlKey: true }),
    press("ArrowLeft", { metaKey: true }),
    press("ArrowLeft", { shiftKey: true }),
    press("ArrowLeft", { isComposing: true }),
    press("ArrowLeft", { defaultPrevented: true }),
    press("z", { ctrlKey: true }),
    press("F2"),
  ];
  page.querySelector.mockReturnValue({});
  ignored.push(press("ArrowLeft"));
  page.querySelector.mockReturnValue(null);
  render(false);
  ignored.push(press("ArrowLeft"), press("s", { ctrlKey: true }));
  picture = afterPetrov;
  render();
  ignored.push(press("ArrowRight"), press("End"));
  for (const { preventDefault } of ignored)
    expect(preventDefault).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
});

test("Ctrl+S saves, also from the comment field", () => {
  render();
  const events = [
    press("s", { ctrlKey: true }),
    press("s", { ctrlKey: true, target: new TextArea() }),
  ];
  for (const { preventDefault } of events)
    expect(preventDefault).toHaveBeenCalledOnce();
  expect(onSave).toHaveBeenCalledTimes(2);
  expect(edit).not.toHaveBeenCalled();
});

test("a press on the board first sends the text of the comment field", () => {
  render();
  const field = new TextArea();
  page.activeElement = field;
  const pressOn = (target: object) => {
    for (const listener of listeners.get("mousedown") ?? [])
      listener({ button: 0, ctrlKey: false, metaKey: false, target });
  };
  pressOn(field);
  expect(field.blur).not.toHaveBeenCalled();
  pressOn(new PageElement());
  expect(field.blur).toHaveBeenCalledOnce();
});

test("the board turns with its players", () => {
  const names = (markup: string) =>
    [...markup.matchAll(/title="(Ada|Ben)"/g)].map(([, name]) => name);
  expect(names(render())).toEqual(["Ben", "Ada"]);
  expect(given(Board).bottomSide).toBe("white");
  given(Board).onFlip();
  expect(names(render())).toEqual(["Ada", "Ben"]);
  expect(given(Board).bottomSide).toBe("black");
});

test("the browser gets no control that it cannot serve", () => {
  const buttons = render().matchAll(/<button[^>]*aria-label="([^"]+)"/g);
  expect(Array.from(buttons, ([, name]) => name)).toEqual([
    "Turn the board",
    "Starting position",
    "Previous move",
    "Next move",
    "End of line",
    "Promote variation",
    "Delete variation",
    "Delete the rest",
  ]);
  expect(given(Board)).toMatchObject({ offersMenu: true });
  expect(given(Board).onAppearance).toBeUndefined();
  expect(given(NotationFace)).toMatchObject({ variationMenuOnly: true });
  expect(given(AnnotationPanel)).toMatchObject({ commentOnly: true });
});
