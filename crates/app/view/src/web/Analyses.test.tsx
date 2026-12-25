import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BoardSettingsForm } from "../board/BoardSettings";
import { CloudButton } from "../controls/CloudCatalog";
import { ThemeSettings } from "../frame/Theme";
import { Analyses, type Editor } from "./Analyses";
import {
  type Analysis,
  ApiError,
  type Client,
  type Library,
  type User,
} from "./api";
import type { CloudPanel } from "./References";

const hooks = vi.hoisted(() => ({
  cells: [] as { value: unknown }[],
  next: 0,
  due: [] as (() => void)[],
  changed: false,
  record: vi.fn(),
}));
vi.mock("react", async (original) => {
  function cell(first: () => unknown) {
    const index = hooks.next++;
    const kept = hooks.cells[index] ?? { value: first() };
    hooks.cells[index] = kept;
    return kept;
  }
  return {
    ...(await original<typeof import("react")>()),
    use: () => hooks.record,
    useCallback: (run: unknown) => run,
    useMemo: (make: () => unknown) => make(),
    useRef: (current: unknown) => cell(() => ({ current })).value,
    useState(initial: unknown) {
      const kept = cell(() =>
        typeof initial === "function" ? initial() : initial,
      );
      const set = (next: unknown) => {
        const value = typeof next === "function" ? next(kept.value) : next;
        if (Object.is(value, kept.value)) return;
        kept.value = value;
        hooks.changed = true;
      };
      return [kept.value, set];
    },
    useEffect(run: () => unknown, dependencies: readonly unknown[]) {
      const kept = cell(() => undefined);
      const last = kept.value as
        | { dependencies: readonly unknown[]; stop: unknown }
        | undefined;
      if (
        last &&
        dependencies.every((value, at) =>
          Object.is(value, last.dependencies[at]),
        )
      )
        return;
      hooks.due.push(() => {
        if (typeof last?.stop === "function") last.stop();
        kept.value = { dependencies, stop: run() };
      });
    },
  };
});

type Part = ReactElement<{
  children?: ReactNode;
  className?: string;
  hidden?: boolean;
  name?: string;
  label?: string;
  title?: string;
  href?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  inert?: boolean;
  role?: string;
  ref?: { current: unknown } | ((node: unknown) => void);
  onClick?: (event: object) => void;
  onChange?: (event: object) => void;
  onKeyDown?: (event: object) => void;
  onBlur?: (event: object) => void;
  onSubmit?: (event: object) => void;
  run?: () => void;
  entries?: { name?: string; run?: () => void }[];
  picture?: { place: number[] };
  edit?: (intent: object) => void;
  focused?: boolean;
  onSave?: () => void;
  panel?: { content: ReactNode };
  controls?: Record<string, ReactNode>;
  active?: boolean;
  split?: Parameters<typeof CloudButton>[0]["split"];
  "aria-label"?: string;
  "aria-current"?: string | boolean;
  "aria-expanded"?: boolean;
}>;

const saved: Analysis = {
  id: "cup",
  title: "Cup",
  version: 2,
  pgn: "1. e4 e5 2. Nf3 Nc6 *",
};
const grants: User["collections"] = [
  { id: "blitz", name: "Blitz" },
  { id: "archive", name: "Zobrist Complete" },
  { id: "soon", name: "Club (Planned)" },
];
const analyses = vi.fn<() => Promise<Library>>();
const analysis = vi.fn<(id: string) => Promise<Analysis>>();
const editAnalysis = vi.fn(async (pgn: string, place: number[]) => ({
  pgn,
  picture: { place, fen: "after the move", comment: "" },
}));
const save = vi.fn<() => Promise<Analysis>>();
const api = { analyses, analysis, editAnalysis, save } as unknown as Client;
const confirm = vi.fn<() => boolean>();
const onPending = () => {};
const keys = new Set<(event: object) => void>();
const documentKeys = new Set<(event: object) => void>();

let page: ReactNode;
let editor: Editor | undefined;
let focus: string | undefined;
let collections: User["collections"];
let privacy: ReactNode;
/** What the Cloud panel was given last, or nothing while the page has no panel. */
let panel: CloudPanel | undefined;

function edit(next?: Editor) {
  editor = next;
  hooks.changed = true;
}

function parts(node: ReactNode, behind = false): Part[] {
  if (Array.isArray(node)) return node.flatMap((item) => parts(item, behind));
  if (!isValidElement<Part["props"]>(node)) return [];
  if (node.props.hidden && !behind) return [];
  return [node, ...parts(node.props.children, behind)];
}

function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return `${node}`;
  return isValidElement<Part["props"]>(node) ? text(node.props.children) : "";
}

const nameOf = ({ props }: Part) =>
  props["aria-label"] ?? props.name ?? props.label ?? text(props.children);

const buttons = (node: ReactNode) =>
  parts(node).filter(({ props }) => props.onClick || props.run);

function draw() {
  for (let drawings = 0; drawings < 20; drawings++) {
    hooks.changed = false;
    hooks.next = 0;
    panel = undefined;
    page = Analyses({
      api,
      editor,
      edit,
      shown: true,
      onPending,
      collections,
      cloud: (view) => {
        panel = view;
        return view.shown ? "Cloud listens" : "Cloud rests";
      },
      account: <button type="submit">Sign out</button>,
      feedback: null,
      administration: "Accounts",
      privacy,
    });
    for (const { props } of parts(page)) {
      const { ref, children } = props;
      if (!ref || typeof ref === "function") continue;
      const [first] = buttons(children);
      ref.current = {
        querySelector: () => ({
          focus: () => {
            focus = first && nameOf(first);
          },
          select: () => {},
        }),
        requestSubmit: () => {},
      };
    }
    for (const run of hooks.due.splice(0)) run();
    if (!hooks.changed) return;
  }
  throw new Error("The view never comes to rest.");
}

/** Lets the answers arrive. An opened game asks for its board after its own answer. */
async function settle() {
  for (let answer = 0; answer < 3; answer++) {
    draw();
    await new Promise((done) => setTimeout(done));
  }
  draw();
}

const named = (name: string) =>
  buttons(page).filter((part) => nameOf(part) === name);

async function press(name: string) {
  const found = named(name);
  expect(found, `buttons named ${name}`).toHaveLength(1);
  const props = found[0]?.props;
  expect(props?.disabled ?? false).toBe(false);
  if (props?.onClick) props.onClick({});
  else props?.run?.();
  await settle();
}

async function choose(menu: string, command: string) {
  await press(menu);
  const list = parts(page).find(
    ({ props }) => props.entries && props.name === menu,
  );
  list?.props.entries?.find(({ name }) => name === command)?.run?.();
  await settle();
}

const headings = () =>
  parts(page)
    .filter(({ type }) => type === "h2")
    .map(text);
const alerts = () =>
  parts(page)
    .filter(({ props }) => props.role === "alert")
    .map(text);
const workspace = (behind = false) =>
  parts(page, behind).find(({ props }) => props.picture)?.props;

/** The collection that receives the position, or nothing while none may. */
const searching = () => (panel?.shown ? panel.search?.collection : undefined);

function cloudButton() {
  const found = parts(page).find(({ type }) => type === CloudButton);
  if (!found) throw new Error("Cloud button");
  return found.props;
}

const cloudEntries = () =>
  (cloudButton().split?.entries ?? []).flatMap((entry) =>
    "run" in entry ? [entry] : [],
  );

async function clickCloud() {
  const { disabled, onClick, split } = cloudButton();
  expect([disabled, split?.opensMenu]).toEqual([false, false]);
  onClick?.({});
  await settle();
}

async function pickCollection(name: string) {
  const entry = cloudEntries().find((each) => each.name === name);
  expect(entry?.disabled).toBe(false);
  entry?.run();
  await settle();
}

function pressKey(key: string) {
  const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn() };
  for (const listeners of [keys, documentKeys]) {
    if (event.stopPropagation.mock.calls.length) break;
    for (const hear of [...listeners]) hear(event);
  }
  return event;
}

function openWindow(innerWidth: number, innerHeight = 800) {
  vi.stubGlobal("window", {
    innerWidth,
    innerHeight,
    confirm,
    addEventListener: (_: string, hear: (event: object) => void) =>
      keys.add(hear),
    removeEventListener: (_: string, hear: (event: object) => void) =>
      keys.delete(hear),
    matchMedia: () => ({
      matches: innerWidth > 960,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
}

beforeEach(() => {
  hooks.record.mockClear();
  privacy = false;
  hooks.cells.length = 0;
  hooks.due.length = 0;
  keys.clear();
  documentKeys.clear();
  focus = undefined;
  editor = { title: "", pgn: "*" };
  collections = grants;
  analyses.mockReset().mockResolvedValue({ items: [saved] });
  analysis.mockReset().mockResolvedValue(saved);
  editAnalysis.mockClear();
  confirm.mockReset().mockReturnValue(true);
  openWindow(1280);
  vi.stubGlobal("document", {
    addEventListener: (_: string, hear: (event: object) => void) =>
      documentKeys.add(hear),
    removeEventListener: (_: string, hear: (event: object) => void) =>
      documentKeys.delete(hear),
  });
});

afterEach(() => vi.unstubAllGlobals());

test("collapsing the sidebar names its icons and keeps the open page", async () => {
  await settle();
  await press("Settings");
  const entry = () => named("Settings")[0]?.props;
  expect(entry()?.title).toBeUndefined();
  await press("Collapse the icon bar");
  expect(entry()?.title).toBe("Settings");
  expect(entry()?.["aria-current"]).toBe("page");
  expect(headings()).toEqual(["Settings"]);
  await press("Open the icon bar");
  expect(entry()?.title).toBeUndefined();
});

test("My analyses refreshes its list and opens a saved analysis on the board", async () => {
  await settle();
  await press("My analyses");
  await press("Refresh analyses");
  expect(analyses).toHaveBeenCalledTimes(2);
  await press("Cup v2");
  expect(analysis.mock.calls[0]?.[0]).toBe("cup");
  expect(headings()).toEqual([]);
  expect(editor).toEqual({ current: saved, title: "Cup", pgn: saved.pgn });
  expect(workspace()?.focused).toBe(true);
});

test("the versions of a saved analysis stand beside Save, so the menus keep one row", async () => {
  editor = { current: saved, title: saved.title, pgn: saved.pgn };
  await settle();
  const versions = parts(page)
    .filter(({ props }) => ["bar", "actions"].includes(props.className ?? ""))
    .map((part) => [
      part.props.className,
      parts(part)
        .filter(({ type }) => type === "option")
        .map(text),
    ]);
  expect(versions).toEqual([
    ["bar", []],
    ["actions", ["v2", "v1"]],
  ]);
});

test("a refused save says so between the title and the board", async () => {
  editor = { title: "Mine", pgn: "1. d4 *" };
  save.mockRejectedValue(
    new ApiError(413, "Your storage is full. This version was not saved."),
  );
  await settle();
  const form = parts(page).find(({ props }) => props.onSubmit);
  form?.props.onSubmit?.({ preventDefault: () => {} });
  await settle();
  const order = parts(page).flatMap((part) => {
    if (part.props.onSubmit) return ["title"];
    if (part.props.role === "alert") return [text(part)];
    return part.props.picture ? ["board"] : [];
  });
  expect(order).toEqual([
    "title",
    "Your storage is full. This version was not saved.",
    "board",
  ]);
});

test("a refused comment says how to reach its field while Cloud covers it", async () => {
  editor = { title: "Mine", pgn: "1. d4 *", pendingComment: "Try }" };
  await settle();
  editAnalysis.mockRejectedValueOnce(new ApiError(422, "Remove the }."));
  workspace()?.edit?.({ type: "SetComment", text: "Try }" });
  await settle();
  expect(alerts()).toEqual(["Remove the }."]);
  await clickCloud();
  expect(alerts()).toEqual([
    "Remove the }. Close Cloud to change your comment.",
  ]);
  await clickCloud();
  expect(alerts()).toEqual(["Remove the }."]);
});

test("a saved analysis that cannot open says so in the list and leaves the draft alone", async () => {
  const draft = { title: "Mine", pgn: "1. d4 *" };
  editor = draft;
  analysis.mockRejectedValue(new ApiError(404, "Analysis not found"));
  await settle();
  await press("My analyses");
  await press("Cup v2");
  expect(headings()).toEqual(["My analyses"]);
  expect(alerts()).toEqual(["Analysis not found"]);
  expect(editor).toBe(draft);
});

test("visiting every page keeps the draft mounted, takes its keys away and sends nothing", async () => {
  const draft: Editor = {
    current: saved,
    title: "Cup, revised",
    pgn: "1. e4 e5 2. Nf3 (2. d4) 2... Nc6 *",
    place: [0, 0, 0],
    pendingComment: "Try d4",
  };
  editor = draft;
  await settle();
  await choose("View", "Cloud");
  expect(workspace()?.panel?.content).toBe("Cloud listens");
  editAnalysis.mockClear();
  for (const name of ["My analyses", "User", "Settings"]) {
    await press(name);
    expect(headings()).toEqual([name]);
    expect(workspace()).toBeUndefined();
    const behind = workspace(true);
    expect(behind?.picture?.place).toEqual([0, 0, 0]);
    expect(behind?.focused).toBe(false);
    expect(behind?.panel?.content).toBe("Cloud rests");
  }
  await press("Collapse the icon bar");
  await press("Cup, revised");
  expect(headings()).toEqual([]);
  expect(workspace()?.picture?.place).toEqual([0, 0, 0]);
  expect(workspace()?.focused).toBe(true);
  expect(editor).toBe(draft);
  expect(editAnalysis).not.toHaveBeenCalled();
});

const berlin: Analysis = {
  id: "berlin",
  title: "Cup final, Berlin",
  version: 2,
  pgn: "1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6 *",
};
const london: Analysis = {
  id: "london",
  title: "Cup final, London",
  version: 5,
  pgn: "1. d4 d5 2. Bf4 *",
};

const searchField = () =>
  parts(page).find(
    ({ type, props }) =>
      type === "input" && props["aria-label"] === "Search analyses",
  )?.props;
const rows = () =>
  buttons(page)
    .map(nameOf)
    .filter((name) => / v\d+$/.test(name));
const notices = () =>
  parts(page)
    .filter(({ type }) => type === "p")
    .map(text);

async function searchFor(value: string) {
  expect(searchField()).toBeDefined();
  searchField()?.onChange?.({ target: { value } });
  await settle();
}

test("searching My analyses finds part of a title without asking the service", async () => {
  analyses.mockResolvedValue({ items: [berlin, saved, london] });
  editor = { current: london, title: london.title, pgn: london.pgn };
  await settle();
  await press("My analyses");
  await press("Search analyses");
  analyses.mockClear();
  editAnalysis.mockClear();
  await searchFor("  CUP Final ");
  expect(rows()).toEqual(["Cup final, Berlin v2", "Cup final, London v5"]);
  await searchFor("  LonDON ");
  expect(rows()).toEqual(["Cup final, London v5"]);
  expect(named("Cup final, London v5")[0]?.props["aria-current"]).toBe(true);
  expect(workspace(true)?.focused).toBe(false);
  await searchFor("");
  expect(rows()).toEqual([
    "Cup final, Berlin v2",
    "Cup v2",
    "Cup final, London v5",
  ]);
  expect(analyses).not.toHaveBeenCalled();
  expect(analysis).not.toHaveBeenCalled();
  expect(editAnalysis).not.toHaveBeenCalled();
});

test("searching My analyses ignores accents", async () => {
  analyses.mockResolvedValue({
    items: [berlin, { ...london, title: "Müller – Sørensen" }],
  });
  await settle();
  await press("My analyses");
  await press("Search analyses");
  await searchFor("sorensen");
  expect(rows()).toEqual(["Müller – Sørensen v5"]);
});

test("Escape clears the analysis search and returns to its button", async () => {
  analyses.mockResolvedValue({ items: [saved, london] });
  await settle();
  await press("My analyses");
  const expanded = () => named("Search analyses")[0]?.props["aria-expanded"];
  expect(expanded()).toBe(false);
  await press("Search analyses");
  expect(expanded()).toBe(true);
  await searchFor("london");
  const step = { key: "ArrowLeft", preventDefault: vi.fn() };
  searchField()?.onKeyDown?.(step);
  await settle();
  expect(step.preventDefault).not.toHaveBeenCalled();
  expect(rows()).toEqual(["Cup final, London v5"]);
  const escapeKey = { key: "Escape", preventDefault: vi.fn() };
  searchField()?.onKeyDown?.(escapeKey);
  expect(focus).toBe("Search analyses");
  await settle();
  expect(escapeKey.preventDefault).toHaveBeenCalledOnce();
  expect(expanded()).toBe(false);
  expect(searchField()).toBeUndefined();
  expect(rows()).toEqual(["Cup v2", "Cup final, London v5"]);
});

test("a search tells an empty library from no matches and survives a refresh", async () => {
  analyses.mockResolvedValue({ items: [] });
  await settle();
  await press("My analyses");
  await press("Search analyses");
  await searchFor("final");
  expect(notices()).toEqual(["No saved analyses."]);
  analyses.mockResolvedValue({ items: [saved] });
  await press("Refresh analyses");
  expect(rows()).toEqual([]);
  expect(notices()).toEqual(["No matching analyses."]);
  analyses.mockResolvedValue({ items: [saved, london] });
  await press("Refresh analyses");
  expect(rows()).toEqual(["Cup final, London v5"]);
  expect(notices()).toEqual([]);
  analyses.mockRejectedValue(new ApiError(503, "Analyses are unavailable"));
  await press("Refresh analyses");
  expect(alerts()).toEqual(["Analyses are unavailable"]);
  expect(rows()).toEqual(["Cup final, London v5"]);
  await searchFor("");
  expect(alerts()).toEqual(["Analyses are unavailable"]);
  expect(rows()).toEqual(["Cup v2", "Cup final, London v5"]);
});

test("a search result replaces a changed draft only after the player agrees", async () => {
  const draft: Editor = {
    current: saved,
    title: "Cup, revised",
    pgn: "1. e4 e5 2. Nf3 (2. d4) 2... Nc6 *",
    place: [0, 0, 0],
    pendingComment: "Try d4",
  };
  editor = draft;
  analyses.mockResolvedValue({ items: [saved, london] });
  analysis.mockResolvedValue(london);
  confirm.mockReturnValue(false);
  await settle();
  await press("My analyses");
  await press("Search analyses");
  await searchFor("london");
  await press("Cup final, London v5");
  expect(confirm).toHaveBeenCalledOnce();
  expect(analysis).not.toHaveBeenCalled();
  expect(editor).toBe(draft);
  expect(workspace(true)?.picture?.place).toEqual([0, 0, 0]);
  expect(headings()).toEqual(["My analyses"]);
  expect(rows()).toEqual(["Cup final, London v5"]);
  confirm.mockReturnValue(true);
  await press("Cup final, London v5");
  expect(analysis.mock.calls[0]?.[0]).toBe("london");
  expect(headings()).toEqual([]);
  expect(editor).toEqual({
    current: london,
    title: "Cup final, London",
    pgn: "1. d4 d5 2. Bf4 *",
  });
  expect(workspace()?.picture?.place).toEqual([]);
  expect(workspace()?.focused).toBe(true);
});

test("User holds the account controls and Settings the themes of the desktop app", async () => {
  await settle();
  await press("View");
  const view = parts(page).find(({ props }) => props.entries);
  expect(view?.props.entries?.map(({ name }) => name)).toEqual([
    "My analyses",
    "Refresh analyses",
    "Cloud",
  ]);
  const signOut = () =>
    parts(page).filter((part) => nameOf(part) === "Sign out");
  expect(signOut()).toHaveLength(0);
  await press("User");
  expect(signOut()).not.toHaveLength(0);
  await press("Settings");
  const controls =
    parts(page).find(({ props }) => props.controls)?.props.controls ?? {};
  expect(Object.keys(controls)).toEqual(["Board appearance", "Theme"]);
  const board = parts(controls["Board appearance"]);
  expect(board).toContainEqual(<BoardSettingsForm moveHints={false} />);
  expect(controls["Theme"]).toEqual(<ThemeSettings />);
  const licenses = board.filter(({ type }) => type === "a");
  expect(licenses.map(({ props }) => [props.children, props.href])).toEqual([
    ["Cburnett", "/pieces/cburnett/LICENSE.txt"],
    ["Merida", "/pieces/merida/LICENSE.txt"],
    ["MPChess", "/pieces/mpchess/LICENSE.txt"],
    ["Chessnut", "/pieces/chessnut/LICENSE.txt"],
    ["Studio", "/pieces/studio/LICENSE.txt"],
    ["Firi", "/pieces/firi/LICENSE.txt"],
  ]);
});

test("Settings offers Privacy only beside a server with a log", async () => {
  privacy = "Switches";
  await settle();
  await press("Settings");
  const controls = parts(page).find(({ props }) => props.controls)?.props
    .controls;
  expect(Object.entries(controls ?? {}).at(-1)).toEqual([
    "Privacy",
    "Switches",
  ]);
});

test("the log hears of pages, buttons and searches, but not of Feedback or Administration", async () => {
  const heard = () => hooks.record.mock.calls.splice(0).map(([event]) => event);
  await settle();
  for (const name of ["User", "Feedback", "Administration", "Settings"])
    await press(name);
  await press("Settings");
  await press("My analyses");
  expect(heard()).toEqual([
    { kind: "opened", page: "user" },
    { kind: "opened", page: "settings" },
    { kind: "opened", page: "analyses" },
  ]);
  await press("Search analyses");
  for (const [value, found] of [
    ["cu", true],
    ["cup of tea", false],
  ] as const) {
    await searchFor(value);
    expect(heard()).toEqual([]);
    searchField()?.onBlur?.({});
    searchField()?.onBlur?.({});
    expect(heard()).toEqual([{ kind: "searched", place: "analyses", found }]);
  }
  await press("New analysis");
  await press("Engine");
  await clickCloud();
  await pickCollection("Blitz");
  await clickCloud();
  workspace()?.onSave?.();
  expect(heard()).toEqual([
    { kind: "clicked", button: "new-analysis" },
    { kind: "clicked", button: "engine-analysis" },
    { kind: "opened", page: "cloud" },
  ]);
});

test("Databases and the View menu still reach the saved analyses", async () => {
  await settle();
  await press("Databases");
  expect(headings()).toEqual(["My analyses"]);
  await press("New game");
  expect(headings()).toEqual([]);
  await choose("View", "My analyses");
  expect(headings()).toEqual(["My analyses"]);
});

test("a new analysis leaves the page only after the player gives up the draft", async () => {
  const draft = { title: "Mine", pgn: "1. d4 *" };
  editor = draft;
  confirm.mockReturnValue(false);
  await settle();
  await press("Settings");
  await press("New analysis");
  expect(headings()).toEqual(["Settings"]);
  expect(editor).toBe(draft);
  confirm.mockReturnValue(true);
  await press("New analysis");
  expect(headings()).toEqual([]);
  expect(editor).toEqual({ title: "", pgn: "*" });
});

test("one click on Cloud searches the position in Zobrist Complete and the next one closes the panel", async () => {
  draw();
  expect(cloudButton().disabled).toBe(true);
  await settle();
  expect(panel).toMatchObject({ shown: false, search: undefined });
  expect(cloudButton().active).toBe(false);
  expect(cloudButton().split?.title).toBe(
    "Search this position in Zobrist Complete",
  );
  await clickCloud();
  expect(panel).toMatchObject({
    boardFen: "after the move",
    shown: true,
    search: { collection: "archive" },
    revoked: false,
  });
  expect(cloudButton().active).toBe(true);
  expect(cloudButton().split?.title).toBe("Close Zobrist Cloud");
  await clickCloud();
  expect(cloudButton().active).toBe(false);
  expect(searching()).toBeUndefined();
});

test("on a phone Engine and Cloud bring the panel they open into view, and closing one scrolls nothing", async () => {
  openWindow(390);
  const seen: string[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
  Object.assign(document, {
    querySelector: (selector: string) => ({
      scrollIntoView: () => seen.push(selector),
    }),
  });
  await settle();
  await press("Engine");
  expect(seen).toEqual(['[aria-label="Engine analysis"]']);
  await press("Engine");
  expect(seen).toHaveLength(1);
  await clickCloud();
  expect(seen).toEqual(['[aria-label="Engine analysis"]', ".cloudPane"]);
  await clickCloud();
  expect(seen).toHaveLength(2);
});

test("a phone held sideways brings the engine panel into view although it is wide", async () => {
  openWindow(844, 390);
  const seen: string[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
  Object.assign(document, {
    querySelector: (selector: string) => ({
      scrollIntoView: () => seen.push(selector),
    }),
  });
  await settle();
  await press("Engine");
  expect(seen).toEqual(['[aria-label="Engine analysis"]']);
});

test("on a phone a refused comment brings its message into view, and again when it holds back a move", async () => {
  openWindow(390);
  const seen: string[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
  Object.assign(document, {
    querySelector: (selector: string) => ({
      scrollIntoView: () => seen.push(selector),
    }),
  });
  editor = { title: "Mine", pgn: "1. d4 *", pendingComment: "Try }" };
  await settle();
  editAnalysis.mockRejectedValueOnce(new ApiError(422, "Remove the }."));
  workspace()?.edit?.({ type: "SetComment", text: "Try }" });
  await settle();
  expect(seen).toEqual([".alerts"]);
  workspace()?.edit?.({ type: "GoTo", place: [] });
  await settle();
  expect(seen).toEqual([".alerts", ".alerts"]);
});

test("in a wide window Engine opens its panel without scrolling", async () => {
  const frame = vi.fn();
  vi.stubGlobal("requestAnimationFrame", frame);
  await settle();
  await press("Engine");
  expect(frame).not.toHaveBeenCalled();
});

test("the arrow lists the grants in server order, sends nothing, and a pick searches and is remembered", async () => {
  await settle();
  const listed = () =>
    cloudEntries().map(({ name, checked, disabled }) => [
      name,
      checked,
      disabled,
    ]);
  expect(listed()).toEqual([
    ["Blitz", false, false],
    ["Zobrist Complete", true, false],
    ["Club (Planned)", false, true],
  ]);
  cloudButton().split?.onOpen();
  await settle();
  expect(panel).toMatchObject({ shown: false, search: undefined });

  await pickCollection("Blitz");
  expect(searching()).toBe("blitz");
  expect(listed()).toEqual([
    ["Blitz", true, false],
    ["Zobrist Complete", false, false],
    ["Club (Planned)", false, true],
  ]);
  const first = panel?.search;
  cloudButton().split?.onOpen();
  await settle();
  expect(panel?.search).toBe(first);
  await pickCollection("Blitz");
  expect(searching()).toBe("blitz");
  expect(panel?.search).not.toBe(first);

  await clickCloud();
  expect(cloudButton().split?.title).toBe("Search this position in Blitz");
  await clickCloud();
  expect(searching()).toBe("blitz");

  panel?.choose();
  await settle();
  expect(panel).toMatchObject({
    shown: true,
    search: undefined,
    revoked: false,
  });
  expect(cloudEntries().map(({ checked }) => checked)).toEqual([
    false,
    false,
    false,
  ]);
});

test("Cloud takes the only playable collection and asks when there are several", async () => {
  collections = [
    { id: "archive", name: "Zobrist Complete (Planned)" },
    { id: "rapid", name: "Rapid" },
  ];
  await settle();
  expect(cloudButton().split).toMatchObject({
    title: "Search this position in Rapid",
    opensMenu: false,
  });

  collections = [
    { id: "blitz", name: "Blitz" },
    { id: "rapid", name: "Rapid" },
  ];
  await settle();
  expect(cloudButton().split).toMatchObject({
    title: "Choose a Zobrist Cloud collection to search",
    opensMenu: true,
  });
  await choose("View", "Cloud");
  expect(panel).toMatchObject({
    shown: true,
    search: undefined,
    revoked: false,
  });
  panel?.choose("rapid");
  await settle();
  expect(searching()).toBe("rapid");
});

test("an account without collections is told so and never searches", async () => {
  collections = [];
  await settle();
  expect(cloudEntries().map(({ name, disabled }) => [name, disabled])).toEqual([
    ["No Zobrist Cloud collections are available", true],
  ]);
  await clickCloud();
  expect(panel).toMatchObject({ shown: true, search: undefined });
});

test("a revoked choice asks again, and a grant that returns does not resume the search", async () => {
  await settle();
  await pickCollection("Blitz");
  collections = grants.slice(1);
  await settle();
  expect(panel).toMatchObject({
    shown: true,
    search: undefined,
    revoked: true,
  });
  expect(cloudEntries().map(({ name, checked }) => [name, checked])).toEqual([
    ["Zobrist Complete", false],
    ["Club (Planned)", false],
  ]);

  collections = grants;
  await settle();
  expect(panel).toMatchObject({
    shown: true,
    search: undefined,
    revoked: false,
  });

  collections = grants.slice(1);
  await settle();
  await clickCloud();
  expect(cloudButton().split).toMatchObject({
    title: "Choose a Zobrist Cloud collection to search",
    opensMenu: true,
  });
  await choose("View", "Cloud");
  expect(panel).toMatchObject({
    shown: true,
    search: undefined,
    revoked: true,
  });
  await pickCollection("Zobrist Complete");
  expect(searching()).toBe("archive");
  expect(panel?.revoked).toBe(false);
});

test("a search stays with its board, and pages, PGN text or another game never start one", async () => {
  await settle();
  await pickCollection("Blitz");
  const search = panel?.search;
  for (const name of ["My analyses", "User", "Settings"]) {
    await press(name);
    expect(searching()).toBeUndefined();
    expect(panel?.search).toBe(search);
  }
  await press("New game");
  expect(panel?.shown).toBe(true);
  expect(panel?.search).toBe(search);

  await press("PGN");
  expect(panel).toBeUndefined();
  expect(cloudButton().disabled).toBe(true);
  expect(cloudEntries().map(({ disabled }) => disabled)).toEqual([
    true,
    true,
    true,
  ]);
  await press("PGN");
  expect(panel).toMatchObject({
    shown: true,
    search: undefined,
    revoked: false,
  });
  await clickCloud();
  expect(cloudButton().split?.title).toBe("Search this position in Blitz");

  await press("New analysis");
  expect(panel).toMatchObject({ shown: false, search: undefined });
  expect(cloudButton().split?.title).toBe(
    "Search this position in Zobrist Complete",
  );
  await pickCollection("Blitz");
  await press("My analyses");
  await press("Cup v2");
  expect(panel).toMatchObject({ shown: false, search: undefined });
  expect(cloudButton().split?.title).toBe(
    "Search this position in Zobrist Complete",
  );
});

test("navigation over the board keeps move keys from Cloud without ending its search", async () => {
  openWindow(820);
  const cloud = vi.fn();
  document.addEventListener("keydown", cloud, true);
  await settle();
  await choose("View", "Cloud");
  await press("Open the icon bar");
  expect(workspace()?.panel?.content).toBe("Cloud listens");
  for (const key of ["Home", "ArrowLeft", "ArrowRight", "End"]) pressKey(key);
  expect(cloud).not.toHaveBeenCalled();
  const tab = pressKey("Tab");
  expect(cloud).toHaveBeenCalledExactlyOnceWith(tab);
  expect(tab.preventDefault).not.toHaveBeenCalled();
  pressKey("Escape");
  await settle();
  expect(named("Close navigation")).toHaveLength(0);
  expect(workspace()?.panel?.content).toBe("Cloud listens");
  const step = pressKey("ArrowLeft");
  expect(cloud).toHaveBeenCalledTimes(2);
  expect(cloud).toHaveBeenLastCalledWith(step);
});

test("on a phone the navigation closes on a choice, a press beside it or Escape", async () => {
  openWindow(390);
  await settle();
  const open = () => named("Close navigation").length === 1;
  const inert = () =>
    parts(page)
      .filter(({ props }) => props.inert)
      .map(nameOf);
  expect(open()).toBe(false);
  await press("Open the icon bar");
  expect(open()).toBe(true);
  expect(focus).toBe("My analyses");
  expect(workspace()?.focused).toBe(false);
  expect(inert()).toEqual(["Analysis"]);
  await press("User");
  expect(open()).toBe(false);
  expect(headings()).toEqual(["User"]);
  expect(inert()).toEqual([]);
  await press("Open the icon bar");
  expect(inert()).toEqual(["User"]);
  await press("Close navigation");
  await press("New game");
  await press("Open the icon bar");
  await press("Close navigation");
  expect(open()).toBe(false);
  await press("Open the icon bar");
  focus = undefined;
  const escapeKey = {
    key: "Escape",
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
  for (const hear of [...keys]) hear(escapeKey);
  expect(focus).toMatch(/the icon bar$/);
  await settle();
  expect(open()).toBe(false);
  expect(escapeKey.stopPropagation).toHaveBeenCalledOnce();
  expect(workspace()?.focused).toBe(true);
  expect(keys.size).toBe(0);
  edit();
  await press("Open the icon bar");
  expect(inert()).toEqual([expect.stringContaining("Open a saved analysis")]);
});
