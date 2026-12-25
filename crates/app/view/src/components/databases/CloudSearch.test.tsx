import type { EffectCallback } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { App, DatabaseControls, Game } from "../../component";
import type { GameLine } from "../../controls/GameRows";
import type { MenuEntries } from "../../controls/Menu";
import type { DesktopRequest } from "../../generated/DesktopRequest";

const ask = vi.hoisted(() => vi.fn());
const toolbar = vi.hoisted(() =>
  vi.fn<(_: { entries: MenuEntries }) => null>(() => null),
);
type Listed = { id: string; name: string; description?: string };
const cloudButton = vi.hoisted(() =>
  vi.fn<
    (_: {
      active: boolean;
      onClick: () => void;
      disabled?: boolean;
      split?: {
        title: string;
        entries: MenuEntries;
        onOpen: () => void;
        opensMenu: boolean;
      };
    }) => null
  >(() => null),
);
const cloudCatalog = vi.hoisted(() =>
  vi.fn<
    (_: {
      collections: readonly Listed[];
      onSelect: (id: string) => void;
    }) => null
  >(() => null),
);
const cloudCredit = vi.hoisted(() =>
  vi.fn<
    (_: {
      collection: Listed;
      onOpenLink: (link: "source" | "license") => void;
    }) => null
  >(() => null),
);
// Static rendering runs no effects, so an earlier answer can only arrive as initial state.
const remembered = vi.hoisted(() => ({
  answers: undefined as Map<string, unknown> | undefined,
  search: undefined as unknown,
  marker: null as unknown,
}));
const effects = vi.hoisted(() => [] as EffectCallback[]);
const gameLine = vi.hoisted(() => vi.fn<typeof GameLine>());
vi.mock("../../ipc", () => ({ ask, errorText: String }));
vi.mock("../../controls/ToolbarButton", () => ({ ToolbarButton: toolbar }));
// Static rendering takes no clicks, so the tests press the shared controls through their props.
vi.mock("../../controls/CloudCatalog", async (original) => ({
  ...(await original<typeof import("../../controls/CloudCatalog")>()),
  CloudButton: cloudButton,
  CloudCatalog: cloudCatalog,
  CloudCredit: cloudCredit,
}));
vi.mock("../../controls/GameRows", async (original) => {
  const rows = await original<typeof import("../../controls/GameRows")>();
  gameLine.mockImplementation(rows.GameLine);
  return { ...rows, GameLine: gameLine };
});
vi.mock("./DatabasesPage", () => ({
  loadDatabases: vi.fn(),
  useDatabases: () => ({ entries: [] }),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      if (initial === undefined && remembered.search) {
        // The search is the first state of the pane that starts undefined.
        const { search } = remembered;
        remembered.search = undefined;
        return react.useState(search);
      }
      return react.useState(
        initial instanceof Map && remembered.answers
          ? remembered.answers
          : initial,
      );
    },
    useSyncExternalStore: (_: unknown, current: () => unknown) => current(),
    useRef: (initial: unknown) =>
      react.useRef(initial === null ? remembered.marker : initial),
    useEffect: (run: EffectCallback) => {
      effects.push(run);
    },
  };
});

type Asked = { type: string; [field: string]: unknown };
type Held = {
  request: Asked;
  answered: boolean;
  resolve: (answer: unknown) => void;
  reject: (reason: unknown) => void;
};

const connected = {
  type: "Connected",
  collections: [
    { id: "alpha", name: "Alpha Games" },
    { id: "beta_2", name: "Beta Games" },
  ],
};
const granted = {
  type: "Connected",
  collections: [
    { id: "beta_2", name: "Beta Games" },
    { id: "archive", name: "Zobrist Complete" },
    { id: "gamma", name: "Gamma Games (Planned)" },
  ],
};
const found = {
  type: "Found",
  total: 0,
  page: 1,
  pages: 1,
  moves: [],
  games: [],
};
const expired = { type: "Refused", refusal: "Expired" };
const failed = { type: "Refused", refusal: "Failed" };
const opened = { type: "Opened", game: 9, picture: { revision: 0 } };
const target = {
  game: 1,
  revision: 4,
  collection: "alpha",
  number: 7,
  ply: 12,
};

let held: Held[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  toolbar.mockClear();
  cloudButton.mockClear();
  cloudCatalog.mockClear();
  cloudCredit.mockClear();
  gameLine.mockClear();
  remembered.answers = undefined;
  remembered.search = undefined;
  remembered.marker = null;
  effects.length = 0;
  held = [];
  ask.mockReset();
  ask.mockImplementation(
    (request: Asked) =>
      new Promise((resolve, reject) => {
        held.push({
          request,
          answered: false,
          resolve: (answer) => resolve({ answer }),
          reject,
        });
      }),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

function asked(type: string) {
  return held
    .map(({ request }) => request)
    .filter((request) => request.type === type);
}

function next(type: string) {
  const entry = held.find(
    ({ request, answered }) => request.type === type && !answered,
  );
  if (!entry) throw new Error(`No pending ${type}`);
  entry.answered = true;
  return entry;
}

async function wait(milliseconds = 0) {
  await vi.advanceTimersByTimeAsync(milliseconds);
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

async function answer(type: string, value: unknown) {
  next(type).resolve(value);
  await wait();
}

async function connectedSearch(connection: object = connected) {
  const search = await import("./positionSearch");
  search.cloudSession.connect();
  await answer("ConnectCloud", connection);
  return search;
}

test("refusals have fixed messages and cloud keys stay apart from other sources", async () => {
  const search = await import("./positionSearch");
  expect(search.cloudMessages).toEqual({
    Unavailable: "Zobrist Cloud is not set up on this device.",
    SignedOut: "Sign in to Zobrist to use the Cloud databases.",
    Waiting: "Your Zobrist account is waiting for approval.",
    Blocked: "Your Zobrist account is blocked.",
    Offline:
      "Zobrist Cloud could not be reached. Check your connection and try again.",
    Expired: "The Zobrist Cloud session has expired. Reconnect to continue.",
    CollectionMissing: "This collection is no longer available.",
    GameMissing: "This game is no longer in the collection.",
    PageMissing: "This page is no longer available.",
    Mismatch: "This game does not reach the board position at the listed move.",
    Changed: "The board position has changed.",
    Failed: "Zobrist Cloud returned an unexpected answer. Try again later.",
  });
  expect(search.cloudKey("alpha")).toBe("cloud:alpha");
  expect(search.cloudAt("cloud:alpha")).toBe("alpha");
  expect(search.cloudAt("lichess:Masters")).toBeUndefined();
  expect(search.cloudAt("/games/local.pgn")).toBeUndefined();
  expect(search.explorerAt(search.cloudKey("alpha"))).toBeUndefined();
  expect(ask).not.toHaveBeenCalled();
});

type Answers = (type: DesktopRequest["type"]) => boolean;
const everything: Answers = () => true;
/** The web app answers for the Cloud, and for no database on a device or at Lichess. */
const cloudOnly: Answers = (type) => type.includes("Cloud");

/** Draws the database tools of one board and returns its Cloud button. */
async function drawTools(
  controls: Pick<DatabaseControls, "addReference" | "references">,
  board: object = {},
  answered: Answers = everything,
) {
  const { Answered, BoardIdentity } = await import("../../component");
  const { DatabaseTools } = await import("./DatabasePane");
  renderToStaticMarkup(
    <Answered value={answered}>
      <BoardIdentity value={board}>
        <DatabaseTools
          comparisonTarget={undefined}
          showComparison={undefined}
          closeComparison={undefined}
          {...controls}
        />
      </BoardIdentity>
    </Answered>,
  );
  const button = cloudButton.mock.lastCall?.[0];
  if (!button) throw new Error("Cloud button");
  return button;
}

async function drawPane(
  face: object,
  board: object = {},
  answered: Answers = everything,
) {
  const { Answered, BoardIdentity, FaceIdentity } = await import(
    "../../component"
  );
  const { DatabasePane } = await import("./DatabasePane");
  return renderToStaticMarkup(
    <Answered value={answered}>
      <BoardIdentity value={board}>
        <FaceIdentity value={face}>
          <DatabasePane
            game={{ id: 1, picture: { revision: 4 } } as Game}
            app={{} as App}
          />
        </FaceIdentity>
      </BoardIdentity>
    </Answered>,
  );
}

/** Draws the panel and runs its effects, as the browser does for a panel on screen. */
async function showPane(
  face: object,
  board: object = {},
  answered: Answers = everything,
) {
  remembered.marker = { closest: () => null };
  effects.length = 0;
  const pane = await drawPane(face, board, answered);
  for (const run of effects.splice(0)) run();
  return pane;
}

type CloudTools = Awaited<ReturnType<typeof drawTools>>;

function listed({ split }: CloudTools) {
  return (split?.entries ?? []).flatMap((entry) =>
    "run" in entry ? [entry] : [],
  );
}

function pick(tools: CloudTools, name: string) {
  const entry = listed(tools).find((each) => each.name === name);
  if (!entry || entry.disabled) throw new Error(name);
  entry.run();
}

test("the toolbar adds a cloud tile without contacting anything", async () => {
  const search = await import("./positionSearch");
  const face = {};
  const button = await drawTools({
    addReference: vi.fn().mockReturnValue(face),
  });
  const entries = toolbar.mock.calls[0]?.[0].entries ?? [];
  const names = entries.flatMap((entry) =>
    "name" in entry ? [entry.name] : [],
  );
  expect(names).toEqual([
    "Choose comparison sources…",
    "Add a database in Files",
  ]);
  expect(button.active).toBe(false);
  expect(button.disabled).toBe(false);
  button.onClick();
  expect(search.positionSearch(face).cloud()).toEqual({
    collection: undefined,
    page: 1,
  });
  expect(search.cloudSession.current()).toEqual({ type: "Idle" });
  expect(ask).not.toHaveBeenCalled();
});

test("the Cloud button keeps one panel on each board and starts afresh after a close", async () => {
  const search = await import("./positionSearch");
  const local = { tile: {}, reveal: vi.fn(), close: vi.fn() };
  const panel = { tile: {}, reveal: vi.fn(), close: vi.fn() };
  const reopened = { tile: {}, reveal: vi.fn(), close: vi.fn() };
  const addReference = vi
    .fn()
    .mockReturnValueOnce(panel.tile)
    .mockReturnValueOnce(reopened.tile);
  (await drawTools({ addReference, references: [local] })).onClick();
  search.positionSearch(panel.tile).chooseCloud("alpha");

  const open = await drawTools({ addReference, references: [local, panel] });
  expect(open.active).toBe(true);
  open.onClick();
  expect(panel.close).toHaveBeenCalledOnce();
  expect(local.close).not.toHaveBeenCalled();
  expect(addReference).toHaveBeenCalledOnce();

  const closed = await drawTools({ addReference, references: [local] });
  expect(closed.active).toBe(false);
  closed.onClick();
  expect(addReference).toHaveBeenCalledTimes(2);
  expect(search.positionSearch(reopened.tile).cloud()).toEqual({
    collection: undefined,
    page: 1,
  });
  expect(search.positionSearch(local.tile).cloud()).toBeUndefined();

  const otherBoard = await drawTools({
    addReference,
    references: [{ tile: {}, reveal: vi.fn(), close: vi.fn() }],
  });
  expect(otherBoard.active).toBe(false);
  expect(ask).not.toHaveBeenCalled();
});

test("a Cloud panel that became a comparison returns to Cloud instead of getting a twin", async () => {
  const search = await import("./positionSearch");
  const panel = { tile: {}, reveal: vi.fn(), close: vi.fn() };
  const addReference = vi.fn().mockReturnValue(panel.tile);
  (await drawTools({ addReference })).onClick();
  const view = search.positionSearch(panel.tile);
  view.compare(["/games/local.pgn"]);

  // A full page offers no new tile, and the panel is still there to come back to.
  const button = await drawTools({
    addReference: undefined,
    references: [panel],
  });
  expect(button.active).toBe(false);
  expect(button.disabled).toBe(false);
  button.onClick();
  expect(panel.reveal).toHaveBeenCalledOnce();
  expect(panel.close).not.toHaveBeenCalled();
  expect(addReference).toHaveBeenCalledOnce();
  expect(view.cloud()).toEqual({ collection: undefined, page: 1 });
  expect(view.previousComparison()).toEqual(["/games/local.pgn"]);

  expect((await drawTools({ addReference: undefined })).disabled).toBe(true);
});

test("a deliberate click connects once and sends one search to Zobrist Complete", async () => {
  const search = await import("./positionSearch");
  const board = {};
  const tile = {};
  const tools = await drawTools({ addReference: () => tile }, board);
  expect(tools.split?.title).toBe(
    "Connect to Zobrist Cloud and search this position",
  );
  tools.onClick();
  const view = search.positionSearch(tile);
  // Static rendering subscribes nothing. A panel on screen listens to its face.
  view.subscribe(vi.fn());
  expect(await showPane(tile, board)).toContain("Connecting to Zobrist Cloud…");
  await wait(1000);
  expect(ask.mock.calls).toEqual([[{ type: "ConnectCloud" }]]);

  await answer("ConnectCloud", granted);
  expect(view.cloud()).toEqual({ collection: "archive", page: 1 });
  expect(await showPane(tile, board)).toContain("Zobrist Complete");
  await wait(349);
  expect(asked("SearchCloudPosition")).toEqual([]);
  await wait(1);
  await answer("SearchCloudPosition", found);
  await wait(1000);
  expect(ask.mock.calls).toEqual([
    [{ type: "ConnectCloud" }],
    [
      {
        type: "SearchCloudPosition",
        game: 1,
        revision: 4,
        collection: "archive",
        page: 1,
      },
    ],
  ]);

  const close = vi.fn();
  const open = await drawTools(
    { addReference: vi.fn(), references: [{ tile, reveal: vi.fn(), close }] },
    board,
  );
  expect(open.split?.title).toBe("Close Zobrist Cloud");
  open.onClick();
  expect(close).toHaveBeenCalledOnce();

  const next = {};
  const again = await drawTools({ addReference: () => next }, board);
  expect(again.split?.title).toBe("Search this position in Zobrist Complete");
  again.onClick();
  expect(search.positionSearch(next).cloud()).toEqual({
    collection: "archive",
    page: 1,
  });
  expect(asked("ConnectCloud")).toHaveLength(1);
});

test("the arrow lists the grants in server order, sends nothing, and a pick searches once", async () => {
  const search = await import("./positionSearch");
  const board = {};
  const tile = {};
  const addReference = vi.fn(() => tile);
  const tools = await drawTools({ addReference }, board);
  expect(ask).not.toHaveBeenCalled();
  tools.split?.onOpen();
  tools.split?.onOpen();
  expect(listed(await drawTools({ addReference }, board))).toEqual([
    {
      name: "Connecting to Zobrist Cloud…",
      disabled: true,
      run: expect.any(Function),
    },
    { name: "Lichess Masters", disabled: false, run: expect.any(Function) },
    { name: "Lichess Online", disabled: false, run: expect.any(Function) },
  ]);
  await answer("ConnectCloud", granted);

  const ready = await drawTools({ addReference }, board);
  ready.split?.onOpen();
  await wait(1000);
  expect(
    listed(ready).map(({ name, checked, disabled }) => [
      name,
      checked,
      disabled,
    ]),
  ).toEqual([
    ["Beta Games", false, false],
    ["Zobrist Complete", true, false],
    ["Gamma Games (Planned)", false, true],
    ["Lichess Masters", undefined, false],
    ["Lichess Online", undefined, false],
  ]);
  expect(addReference).not.toHaveBeenCalled();
  expect(ask.mock.calls).toEqual([[{ type: "ConnectCloud" }]]);
  const full = await drawTools({ addReference: undefined }, board);
  expect(listed(full).map(({ disabled }) => disabled)).toEqual([
    true,
    true,
    true,
    true,
    true,
  ]);

  pick(ready, "Beta Games");
  expect(search.positionSearch(tile).cloud()).toEqual({
    collection: "beta_2",
    page: 1,
  });
  await showPane(tile, board);
  await wait(350);
  await answer("SearchCloudPosition", found);
  await wait(1000);
  expect(asked("SearchCloudPosition")).toEqual([
    {
      type: "SearchCloudPosition",
      game: 1,
      revision: 4,
      collection: "beta_2",
      page: 1,
    },
  ]);
  const panel = { tile, reveal: vi.fn(), close: vi.fn() };
  const open = await drawTools({ addReference, references: [panel] }, board);
  expect(listed(open).map(({ checked }) => checked)).toEqual([
    true,
    false,
    false,
    undefined,
    undefined,
  ]);
});

/** The rows of the Cloud menu in order, with `---` for a separator and brackets around a disabled one. */
function rows({ split }: CloudTools) {
  return (split?.entries ?? []).map((entry) =>
    "separator" in entry
      ? "---"
      : "disabled" in entry && entry.disabled
        ? `[${entry.name}]`
        : entry.name,
  );
}

test("the Cloud menu lists only the grants and Lichess and never retargets Cloud", async () => {
  const search = await connectedSearch(granted);
  const board = {};
  const [lichess, cloud] = [{}, {}];
  const addReference = vi
    .fn()
    .mockReturnValueOnce(lichess)
    .mockReturnValueOnce(cloud);
  const tools = await drawTools({ addReference }, board);
  expect(rows(tools)).toEqual([
    "Beta Games",
    "Zobrist Complete",
    "[Gamma Games (Planned)]",
    "---",
    "Lichess Masters",
    "Lichess Online",
  ]);
  expect(addReference).not.toHaveBeenCalled();

  pick(tools, "Lichess Online");
  expect(search.positionSearch(lichess).explorer()).toBe("Online");
  const panel = { tile: lichess, reveal: vi.fn(), close: vi.fn() };
  const after = await drawTools({ addReference, references: [panel] }, board);
  expect(after.active).toBe(false);
  expect(after.split?.title).toBe("Search this position in Zobrist Complete");
  await wait(1000);
  expect(ask.mock.calls).toEqual([[{ type: "ConnectCloud" }]]);

  after.onClick();
  await showPane(cloud, board);
  await wait(350);
  await answer("SearchCloudPosition", found);
  await wait(1000);
  expect(
    asked("SearchCloudPosition").map(({ collection }) => collection),
  ).toEqual(["archive"]);
  expect(search.positionSearch(lichess).explorer()).toBe("Online");
});

test("refused Cloud access and a full page leave the other choices of the Cloud menu", async () => {
  await connectedSearch({ type: "Refused", refusal: "Unavailable" });
  expect(rows(await drawTools({ addReference: vi.fn() }))).toEqual([
    "[Zobrist Cloud is not set up on this device.]",
    "---",
    "Lichess Masters",
    "Lichess Online",
  ]);
  const full = await drawTools({ addReference: undefined });
  expect(full.disabled).toBe(true);
  expect(rows(full).slice(2)).toEqual([
    "[Lichess Masters]",
    "[Lichess Online]",
  ]);
  expect(ask.mock.calls).toEqual([[{ type: "ConnectCloud" }]]);
});

test("a choice is reused only on its board, and its revocation asks again instead of moving on", async () => {
  const search = await connectedSearch(granted);
  const board = {};
  pick(await drawTools({ addReference: () => ({}) }, board), "Beta Games");
  expect((await drawTools({ addReference: vi.fn() })).split?.title).toBe(
    "Search this position in Zobrist Complete",
  );

  const tile = {};
  const reopened = await drawTools({ addReference: () => tile }, board);
  expect(reopened.split?.title).toBe("Search this position in Beta Games");
  reopened.onClick();
  const view = search.positionSearch(tile);
  await showPane(tile, board);
  await wait(350);
  expect(asked("SearchCloudPosition")).toHaveLength(1);

  await answer("SearchCloudPosition", {
    type: "Refused",
    refusal: "CollectionMissing",
  });
  await showPane(tile, board);
  expect(view.cloud()).toEqual({ collection: undefined, page: 1 });
  expect(await showPane(tile, board)).toContain("Choose a collection.");

  // Zobrist Complete is still granted, but this board had chosen another collection.
  const later = {};
  const asking = await drawTools({ addReference: () => later }, board);
  expect(asking.split?.opensMenu).toBe(true);
  expect(asking.split?.title).toBe(
    "Choose a Zobrist Cloud collection to search",
  );
  expect(listed(asking).map(({ name, checked }) => [name, checked])).toEqual([
    ["Zobrist Complete", false],
    ["Gamma Games (Planned)", false],
    ["Lichess Masters", undefined],
    ["Lichess Online", undefined],
  ]);
  asking.onClick();
  expect(search.positionSearch(later).cloud()).toEqual({
    collection: undefined,
    page: 1,
  });
  await showPane(later, board);
  await wait(1000);
  expect(asked("SearchCloudPosition")).toHaveLength(1);

  pick(asking, "Zobrist Complete");
  expect((await drawTools({ addReference: vi.fn() }, board)).split?.title).toBe(
    "Search this position in Zobrist Complete",
  );
});

test("a revoked default does not move on to the only collection that is left", async () => {
  await connectedSearch(granted);
  const board = {};
  const tile = {};
  (await drawTools({ addReference: () => tile }, board)).onClick();
  await showPane(tile, board);
  await wait(350);
  await answer("SearchCloudPosition", {
    type: "Refused",
    refusal: "CollectionMissing",
  });
  const { split } = await drawTools({ addReference: vi.fn() }, board);
  expect(split?.opensMenu).toBe(true);
  expect(split?.title).toBe("Choose a Zobrist Cloud collection to search");
  expect(asked("SearchCloudPosition")).toHaveLength(1);
});

test("a choice in the catalog counts for its board until the next connection", async () => {
  const search = await connectedSearch(granted);
  const board = {};
  const tile = {};
  const view = search.positionSearch(tile);
  view.setCloud();
  await drawPane(tile, board);
  cloudCatalog.mock.lastCall?.[0].onSelect("beta_2");
  const title = async () =>
    (await drawTools({ addReference: vi.fn() }, board)).split?.title;
  expect(await title()).toBe("Search this position in Beta Games");

  await showPane(tile, board);
  await wait(350);
  search.cloudSession.connect();
  await answer("ConnectCloud", granted);
  await answer("SearchCloudPosition", found);
  expect(view.cloud()).toEqual({ collection: undefined, page: 1 });
  expect(await showPane(tile, board)).toContain("Choose a collection.");
  await wait(1000);
  expect(await title()).toBe("Search this position in Zobrist Complete");
  expect(asked("SearchCloudPosition")).toHaveLength(1);
});

test("the button takes the only playable collection and asks when there are several", async () => {
  const search = await import("./positionSearch");
  const tile = {};
  (await drawTools({ addReference: () => tile })).onClick();
  search.positionSearch(tile).subscribe(vi.fn());
  await showPane(tile);
  await answer("ConnectCloud", connected);
  expect(await showPane(tile)).toContain("Choose a collection.");

  const controls = { addReference: vi.fn() };
  const several = await drawTools(controls);
  expect(several.split?.opensMenu).toBe(true);
  expect(several.split?.title).toBe(
    "Choose a Zobrist Cloud collection to search",
  );
  expect(listed(several).map(({ checked }) => checked)).toEqual([
    false,
    false,
    undefined,
    undefined,
  ]);

  for (const [collections, title] of [
    [
      [
        { id: "archive", name: "Zobrist Complete (Planned)" },
        { id: "alpha", name: "Alpha Games" },
      ],
      "Search this position in Alpha Games",
    ],
    [[{ id: "gamma", name: "Gamma Games (Planned)" }], "Zobrist Cloud"],
    [[], "Zobrist Cloud"],
  ] as const) {
    search.cloudSession.connect();
    await answer("ConnectCloud", { type: "Connected", collections });
    const { split } = await drawTools(controls);
    expect(split?.opensMenu).toBe(false);
    expect(split?.title).toBe(title);
  }
  await wait(1000);
  expect(asked("SearchCloudPosition")).toEqual([]);
});

test("a click that waits for its grants ends when its panel leaves the screen, changes or is refused", async () => {
  const search = await import("./positionSearch");
  const click = async () => {
    const tile = {};
    (await drawTools({ addReference: () => tile })).onClick();
    const view = search.positionSearch(tile);
    return { view, hide: view.subscribe(vi.fn()) };
  };
  const nothing = { collection: undefined, page: 1 };
  const closed = await click();
  const returned = await click();
  const comparing = await click();
  const waiting = await click();
  search.cloudSession.connect();
  const late = await click();
  closed.hide();
  // Switching back to the board before the grants arrive does not revive its click.
  returned.hide();
  returned.view.subscribe(vi.fn());
  comparing.view.compare(["/games/local.pgn"]);
  await answer("ConnectCloud", granted);
  expect(closed.view.cloud()).toEqual(nothing);
  expect(returned.view.cloud()).toEqual(nothing);
  expect(comparing.view.cloud()).toBeUndefined();
  for (const { view } of [waiting, late])
    expect(view.cloud()).toEqual({ collection: "archive", page: 1 });

  search.cloudSession.connect();
  const refused = await click();
  await answer("ConnectCloud", { type: "Refused", refusal: "Offline" });
  const offline = await click();
  search.cloudSession.connect();
  await answer("ConnectCloud", granted);
  for (const { view } of [closed, returned, waiting, refused, offline])
    expect(view.cloud()).toEqual(nothing);
  await wait(1000);
  expect(asked("SearchCloudPosition")).toEqual([]);
});

test("the panel shows the granted catalog, then the credit beside the results, and goes back", async () => {
  const search = await import("./positionSearch");
  const alpha = { id: "alpha", name: "Alpha Games", description: "By Ada" };
  const planned = { id: "gamma", name: "Gamma Games (Planned)" };
  search.cloudSession.connect();
  await answer("ConnectCloud", {
    type: "Connected",
    collections: [alpha, planned],
  });
  const face = {};
  const view = search.positionSearch(face);
  view.setCloud();

  const catalog = await drawPane(face);
  expect(catalog).toContain("Choose a collection.");
  expect(catalog).not.toContain("Searching Zobrist Cloud…");
  expect(catalog).not.toContain('aria-label="Reference database"');
  const shown = cloudCatalog.mock.lastCall?.[0];
  expect(shown?.collections).toEqual([alpha, planned]);
  expect(cloudCredit).not.toHaveBeenCalled();

  shown?.onSelect("alpha");
  expect(view.cloud()).toEqual({ collection: "alpha", page: 1 });
  const results = await drawPane(face);
  expect(results).toContain("Searching Zobrist Cloud…");
  expect(results).toContain('aria-label="Back to collections"');
  expect(results).toContain("Alpha Games");
  expect(results).toContain('aria-label="About this collection"');
  expect(results).toContain('popover="auto">By Ada</p>');
  const props = cloudCredit.mock.lastCall?.[0];
  expect(props).toEqual({
    collection: alpha,
    compact: true,
    onOpenLink: expect.any(Function),
  });
  ask.mockResolvedValueOnce({ type: "OpenCloudCredit", opened: true });
  props?.onOpenLink("license");
  expect(ask).toHaveBeenLastCalledWith({
    type: "OpenCloudCredit",
    link: "license",
  });

  view.chooseCloud("gamma");
  expect(await drawPane(face)).not.toContain("Searching Zobrist Cloud…");
  view.chooseCloud(undefined);
  expect(await drawPane(face)).toContain("Choose a collection.");
});

test("Moves shows the games from the same Cloud answer and opens one at its ply", async () => {
  const search = await connectedSearch();
  const face = {};
  search.positionSearch(face).setCloud();
  search.positionSearch(face).chooseCloud("alpha");
  const played = {
    ...found,
    total: 120,
    pages: 2,
    moves: [
      {
        san: "Nc6",
        play: { from: "b8", to: "c6", promotion: null },
        counts: { games: 120, white: 60, draws: 40, black: 20 },
      },
    ],
    games: Array.from({ length: 100 }, (_, index) => ({
      number: index + 1,
      white: `Ada ${index + 1}`,
      black: "Ben",
      result: "1-0",
      event: "Synthetic Open",
      year: 2024,
      ply: 3,
    })),
  };
  remembered.search = played;
  const pane = await drawPane(face);
  expect(pane).toContain('aria-label="Play Nc6"');
  expect(pane).toContain('aria-label="Zobrist Cloud games"');
  expect(pane.indexOf('aria-label="Zobrist Cloud"')).toBeLessThan(
    pane.indexOf('aria-label="Zobrist Cloud games"'),
  );
  expect(pane).toContain("100 of 120 games · Page 1 of 2");
  expect(pane).toContain("Ada 100");
  expect(pane).not.toContain("Next</button>");
  expect(ask.mock.calls).toEqual([[{ type: "ConnectCloud" }]]);

  gameLine.mock.calls[1]?.[0].open(false);
  await wait();
  expect(ask.mock.calls).toEqual([
    [{ type: "ConnectCloud" }],
    [
      {
        type: "PrepareCloudGame",
        game: 1,
        revision: 4,
        collection: "alpha",
        number: 2,
        ply: 3,
      },
    ],
  ]);

  remembered.search = { ...played, moves: [] };
  const ended = await drawPane(face);
  expect(ended).toContain("No continuations");
  expect(ended).toContain("Ada 1");
  for (const missing of [undefined, found, failed]) {
    remembered.search = missing;
    expect(await drawPane(face)).not.toContain("Zobrist Cloud games");
  }
});

test("a device without Cloud access gets an explanation and keeps its local tools", async () => {
  const search = await import("./positionSearch");
  search.cloudSession.connect();
  await answer("ConnectCloud", { type: "Refused", refusal: "Unavailable" });
  const face = {};
  search.positionSearch(face).setCloud();
  const pane = await drawPane(face);
  expect(pane).toContain("Zobrist Cloud is not set up on this device.");
  expect(pane).toContain("Start Zobrist with Cloud preview access");
  expect(pane).toContain('aria-label="Compare databases in this tile"');
  expect(cloudCatalog).not.toHaveBeenCalled();

  search.positionSearch(face).select("/games/local.pgn");
  const local = await drawPane(face);
  expect(local).toContain(">Database</strong>");
  expect(local).toContain("Add a database or import a PGN in Files.");
  expect(local).not.toContain("Lichess");
  expect(local).not.toContain("Cloud");
});

test.each([
  ["Waiting", "Your Zobrist account is waiting for approval.", "Check again"],
  ["Blocked", "Your Zobrist account is blocked.", undefined],
])(
  "a tile refused as %s offers only what can help",
  async (refusal, message, action) => {
    const search = await connectedSearch({ type: "Refused", refusal });
    const face = {};
    search.positionSearch(face).setCloud();
    const alert = (await drawPane(face)).match(
      /<p[^>]*role="alert">.*?<\/p>/,
    )?.[0];
    expect(alert).toContain(message);
    expect(alert?.match(/<button[^>]*>([^<]*)</)?.[1]).toBe(action);
  },
);

test("without databases on a device the tools offer only the Cloud and its open tile", async () => {
  await connectedSearch();
  const tile = { tile: {}, reveal: vi.fn(), close: vi.fn() };
  const tools = await drawTools(
    { addReference: undefined, references: [tile] },
    {},
    cloudOnly,
  );
  expect(toolbar).not.toHaveBeenCalled();
  expect(listed(tools).map(({ name }) => name)).toEqual([
    "Alpha Games",
    "Beta Games",
  ]);
  expect(tools.active).toBe(false);
  expect(tools.disabled).toBe(false);
  pick(tools, "Beta Games");
  expect(tile.reveal).toHaveBeenCalledOnce();
});

test("without databases on a device the tile starts at the collections and sends no position", async () => {
  const search = await connectedSearch(granted);
  const face = {};
  expect(await showPane(face, {}, cloudOnly)).toBe("");
  expect(search.positionSearch(face).cloud()).toEqual({
    collection: undefined,
    page: 1,
  });
  const catalog = await showPane(face, {}, cloudOnly);
  expect(catalog).toContain("Choose a collection.");
  expect(catalog).not.toContain("Compare");
  expect(await showPane(face)).toContain("Compare");
  await wait(1000);
  expect(asked("SearchCloudPosition")).toEqual([]);
  expect(asked("SearchDatabasePosition")).toEqual([]);
});

test("a signed-out player gets a sign-in and no error", async () => {
  const search = await connectedSearch({
    type: "Refused",
    refusal: "SignedOut",
  });
  const face = {};
  search.positionSearch(face).setCloud();
  const pane = await drawPane(face);
  expect(pane).toMatch(
    /role="status"><span>Sign in to Zobrist to use the Cloud databases\.<\/span><button[^>]*>Sign in</,
  );
  expect(pane).not.toContain('role="alert"');
});

test("signing in continues the click on Cloud, and signing out ends the choice", async () => {
  const search = await import("./positionSearch");
  const board = {};
  const view = search.positionSearch({});
  view.subscribe(() => {});
  view.startCloud(board);
  search.cloudSession.connect();
  await answer("ConnectCloud", { type: "Refused", refusal: "SignedOut" });
  expect(view.cloud()).toEqual({ collection: undefined, page: 1 });

  search.cloudSession.accountChanged();
  await answer("ConnectCloud", granted);
  expect(view.cloud()).toEqual({ collection: "archive", page: 1 });

  search.cloudSession.accountChanged();
  await answer("ConnectCloud", { type: "Refused", refusal: "SignedOut" });
  expect(view.cloud()).toEqual({ collection: undefined, page: 1 });
});

test("an account that changes during a connection is asked again, and the earlier answer counts for nothing", async () => {
  const search = await import("./positionSearch");
  search.cloudSession.connect();
  const earlier = next("ConnectCloud");
  search.cloudSession.accountChanged();
  await wait();
  expect(asked("ConnectCloud")).toHaveLength(2);
  const refused = { type: "Refused", refusal: "SignedOut" } as const;
  await answer("ConnectCloud", refused);
  expect(search.cloudSession.current()).toEqual(refused);
  earlier.resolve(granted);
  await wait();
  expect(search.cloudSession.current()).toEqual(refused);
});

test("the click on Cloud waits while the player signs in on another page", async () => {
  const search = await import("./positionSearch");
  const view = search.positionSearch({});
  const hide = view.subscribe(() => {});
  view.startCloud({});
  search.cloudSession.connect();
  await answer("ConnectCloud", { type: "Refused", refusal: "SignedOut" });
  hide();
  search.cloudSession.accountChanged();
  await answer("ConnectCloud", granted);
  expect(view.cloud()).toEqual({ collection: "archive", page: 1 });
});

test("a session that ends during a search asks every tile to sign in again", async () => {
  const search = await connectedSearch(granted);
  const face = {};
  search.positionSearch(face).setCloud("archive");
  await showPane(face);
  await wait(350);
  await answer("SearchCloudPosition", {
    type: "Refused",
    refusal: "SignedOut",
  });
  expect(search.cloudSession.current()).toEqual({
    type: "Refused",
    refusal: "SignedOut",
  });
});

test("a comparison offers granted cloud sources and holds back planned ones", async () => {
  const search = await import("./positionSearch");
  const { CloudChoices } = await import("./CloudPane");
  search.cloudSession.connect();
  await answer("ConnectCloud", {
    type: "Connected",
    collections: [
      { id: "alpha", name: "Alpha Games" },
      { id: "gamma", name: "Gamma Games (Planned)" },
    ],
  });
  const choices = renderToStaticMarkup(
    <CloudChoices
      app={{} as App}
      selected={["/games/local.pgn"]}
      compare={vi.fn()}
    />,
  );
  expect(
    [...choices.matchAll(/<input([^>]*)\/><span>([^<]*)</g)].map(
      ([, input, name]) => [name, input?.includes("disabled")],
    ),
  ).toEqual([
    ["Cloud · Alpha Games", false],
    ["Cloud · Gamma Games (Planned)", true],
  ]);
});

test("cloud scope is explicit, per tile and never copied to another board", async () => {
  const search = await import("./positionSearch");
  const { databases } = await import("./index");
  const tile = {};
  const view = search.positionSearch(tile);
  const notified = vi.fn();
  view.subscribe(notified);
  expect(view.cloud()).toBeUndefined();

  view.setExplorer("Masters");
  view.setCloud();
  expect(view.explorer()).toBeUndefined();
  expect(view.cloud()).toEqual({ collection: undefined, page: 1 });
  view.chooseCloud("alpha");
  view.turnCloudPage(3);
  expect(view.cloud()).toEqual({ collection: "alpha", page: 3 });
  view.chooseCloud("beta_2");
  expect(view.cloud()).toEqual({ collection: "beta_2", page: 1 });
  expect(notified).toHaveBeenCalled();
  expect(search.positionSearch({}).cloud()).toBeUndefined();

  const duplicate = {};
  databases.beside.copySelection(tile, duplicate);
  expect(search.positionSearch(duplicate).cloud()).toBeUndefined();
  expect(search.positionSearch(duplicate).comparing()).toBeUndefined();

  view.dropCloud("alpha");
  expect(view.cloud()).toEqual({ collection: "beta_2", page: 1 });
  view.dropCloud("beta_2");
  expect(view.cloud()).toEqual({ collection: undefined, page: 1 });

  view.compare(["/games/local.pgn", "cloud:alpha", "lichess:Masters"]);
  expect(view.cloud()).toBeUndefined();
  const mixed = {};
  databases.beside.copySelection(tile, mixed);
  expect(search.positionSearch(mixed).comparing()).toEqual([
    "/games/local.pgn",
  ]);
  view.dropCloud("alpha");
  expect(view.comparing()).toEqual(["/games/local.pgn", "lichess:Masters"]);

  view.setCloud();
  view.select("/games/local.pgn");
  expect(view.cloud()).toBeUndefined();
  view.setCloud();
  view.setExplorer("Online");
  expect(view.cloud()).toBeUndefined();
  expect(ask).not.toHaveBeenCalled();
});

test("concurrent tiles share one connection request", async () => {
  const search = await import("./positionSearch");
  const notified = vi.fn();
  search.cloudSession.subscribe(notified);
  expect(search.cloudSession.current()).toEqual({ type: "Idle" });
  expect(ask).not.toHaveBeenCalled();

  search.cloudSession.connect();
  search.cloudSession.connect();
  await wait();
  expect(asked("ConnectCloud")).toEqual([{ type: "ConnectCloud" }]);
  expect(search.cloudSession.current()).toEqual({ type: "Connecting" });
  await answer("ConnectCloud", connected);
  expect(search.cloudSession.current()).toEqual(connected);
  expect(search.cloudSession.current()).toBe(search.cloudSession.current());
  expect(notified).toHaveBeenCalled();

  search.cloudSession.connect();
  await wait();
  expect(asked("ConnectCloud")).toHaveLength(2);
  next("ConnectCloud").reject(new Error("https://private-host.invalid"));
  await wait();
  expect(search.cloudSession.current()).toEqual(failed);
});

test("another account gets its own collections and never those of the last one", async () => {
  const search = await import("./positionSearch");
  search.cloudSession.accountChanged();
  expect(ask).not.toHaveBeenCalled();

  search.cloudSession.connect();
  await wait();
  search.cloudSession.accountChanged();
  expect(asked("ConnectCloud")).toHaveLength(2);
  await answer("ConnectCloud", granted);
  expect(search.cloudSession.current()).toEqual({ type: "Connecting" });
  await answer("ConnectCloud", connected);
  expect(search.cloudSession.current()).toEqual(connected);

  const board = {};
  search.pickCloud(board, "alpha");
  expect(search.cloudDestination(board)?.id).toBe("alpha");
  search.cloudSession.accountChanged();
  expect(search.cloudSession.current()).toEqual({ type: "Connecting" });
  await answer("ConnectCloud", connected);
  expect(search.cloudDestination(board)).toBeUndefined();
});

test("cloud searches are debounced, serialized across tiles and latest wins", async () => {
  const search = await connectedSearch();
  const [first, second, third] = [vi.fn(), vi.fn(), vi.fn()];
  const alpha = { game: 1, collection: "alpha", page: 1 };
  const beta = { game: 2, collection: "beta_2", page: 2 };

  const leave = search.searchCloud({ ...alpha, revision: 0 }, vi.fn());
  await wait(349);
  leave();
  search.searchCloud({ ...alpha, revision: 1 }, first);
  await wait(349);
  expect(asked("SearchCloudPosition")).toEqual([]);
  await wait(1);
  expect(asked("SearchCloudPosition")).toEqual([
    { type: "SearchCloudPosition", ...alpha, revision: 1 },
  ]);

  const skip = search.searchCloud({ ...beta, revision: 0 }, second);
  await wait(350);
  skip();
  search.searchCloud({ ...beta, revision: 1 }, third);
  await wait(350);
  expect(asked("SearchCloudPosition")).toHaveLength(1);

  await answer("SearchCloudPosition", found);
  expect(first.mock.calls).toEqual([[found]]);
  expect(asked("SearchCloudPosition")).toEqual([
    { type: "SearchCloudPosition", ...alpha, revision: 1 },
    { type: "SearchCloudPosition", ...beta, revision: 1 },
  ]);
  await answer("SearchCloudPosition", found);
  expect(second).not.toHaveBeenCalled();
  expect(third.mock.calls).toEqual([[found]]);
});

test("a cancelled or inactive cloud search never shows its late answer", async () => {
  const search = await connectedSearch();
  const query = { game: 1, revision: 0, collection: "alpha", page: 1 };
  const [cancelled, inactive, rejected] = [vi.fn(), vi.fn(), vi.fn()];

  const leave = search.searchCloud(query, cancelled);
  await wait(350);
  leave();
  await answer("SearchCloudPosition", found);
  expect(cancelled).not.toHaveBeenCalled();

  let active = true;
  search.searchCloud(query, inactive, () => active);
  await wait(350);
  active = false;
  await answer("SearchCloudPosition", found);
  expect(inactive).not.toHaveBeenCalled();

  search.searchCloud(query, vi.fn(), () => false);
  await wait(350);
  expect(asked("SearchCloudPosition")).toHaveLength(2);

  search.searchCloud(query, rejected);
  await wait(350);
  next("SearchCloudPosition").reject(
    new Error("https://private-host.invalid refused"),
  );
  await wait();
  expect(rejected.mock.calls).toEqual([[failed]]);
  expect(search.cloudSession.current()).toEqual(connected);
});

test("an expired session stops queued searches until an explicit reconnect", async () => {
  const search = await connectedSearch();
  const [first, second, third] = [vi.fn(), vi.fn(), vi.fn()];
  const beta = { game: 2, revision: 0, collection: "beta_2", page: 1 };
  search.searchCloud(
    { game: 1, revision: 0, collection: "alpha", page: 1 },
    first,
  );
  search.searchCloud(beta, second);
  await wait(350);
  expect(asked("SearchCloudPosition")).toHaveLength(1);

  await answer("SearchCloudPosition", expired);
  expect(first.mock.calls).toEqual([[expired]]);
  expect(search.cloudSession.current()).toEqual(expired);
  search.searchCloud(beta, third);
  await wait(350);
  expect(asked("SearchCloudPosition")).toHaveLength(1);
  expect(second).not.toHaveBeenCalled();
  expect(third).not.toHaveBeenCalled();
  expect(asked("ConnectCloud")).toHaveLength(1);

  search.cloudSession.connect();
  await answer("ConnectCloud", connected);
  search.searchCloud(beta, third);
  await wait(350);
  await answer("SearchCloudPosition", found);
  expect(third.mock.calls).toEqual([[found]]);
});

test("a prepare answered after a reconnect is never accepted", async () => {
  const search = await connectedSearch();
  const show = vi.fn();
  search.openCloudGame(target, show, () => true);
  await wait(350);
  expect(asked("PrepareCloudGame")).toHaveLength(1);

  search.cloudSession.connect();
  await answer("ConnectCloud", connected);
  await answer("PrepareCloudGame", { type: "Ready", ticket: 6 });
  expect(asked("AcceptCloudGame")).toEqual([]);
  expect(show).not.toHaveBeenCalledWith(opened);
});

test("a game accepted before a reconnect is closed instead of shown", async () => {
  const search = await connectedSearch();
  const show = vi.fn();
  search.openCloudGame(target, show, () => true);
  await wait(350);
  await answer("PrepareCloudGame", { type: "Ready", ticket: 7 });
  expect(asked("AcceptCloudGame")).toEqual([
    { type: "AcceptCloudGame", ticket: 7 },
  ]);

  search.cloudSession.connect();
  await answer("ConnectCloud", connected);
  await answer("AcceptCloudGame", opened);
  expect(show).not.toHaveBeenCalled();
  expect(asked("CloseGame")).toEqual([{ type: "CloseGame", game: 9 }]);
});

test("a cloud game opens once through prepare and accept", async () => {
  const search = await import("./positionSearch");
  const show = vi.fn();
  search.openCloudGame(target, show);
  search.openCloudGame(target, show);
  await wait(350);
  expect(asked("PrepareCloudGame")).toEqual([
    { type: "PrepareCloudGame", ...target },
  ]);
  expect(asked("AcceptCloudGame")).toEqual([]);

  await answer("PrepareCloudGame", { type: "Ready", ticket: 5 });
  expect(asked("AcceptCloudGame")).toEqual([
    { type: "AcceptCloudGame", ticket: 5 },
  ]);
  search.openCloudGame(target, show);
  await wait();
  expect(asked("PrepareCloudGame")).toHaveLength(1);
  await answer("AcceptCloudGame", opened);
  expect(show.mock.calls).toEqual([[opened]]);

  search.openCloudGame(target, show);
  await wait();
  expect(asked("PrepareCloudGame")).toHaveLength(2);
});

test("a superseded, cancelled, inactive or refused open never accepts", async () => {
  const search = await import("./positionSearch");
  const [older, newer, cancelled, inactive, rejected] = [
    vi.fn(),
    vi.fn(),
    vi.fn(),
    vi.fn(),
    vi.fn(),
  ];
  const mismatch = { type: "Refused", refusal: "Mismatch" };

  search.openCloudGame(target, older);
  search.openCloudGame({ ...target, number: 8 }, newer);
  await wait();
  expect(asked("PrepareCloudGame")).toHaveLength(2);
  await answer("PrepareCloudGame", { type: "Ready", ticket: 1 });
  await answer("PrepareCloudGame", mismatch);
  expect(older).not.toHaveBeenCalled();
  expect(newer.mock.calls).toEqual([[mismatch]]);

  const leave = search.openCloudGame(target, cancelled);
  await wait();
  leave();
  await answer("PrepareCloudGame", { type: "Ready", ticket: 2 });
  expect(cancelled).not.toHaveBeenCalled();

  let active = true;
  search.openCloudGame(target, inactive, () => active);
  await wait();
  active = false;
  await answer("PrepareCloudGame", { type: "Ready", ticket: 3 });
  expect(inactive).not.toHaveBeenCalled();

  search.openCloudGame(target, rejected);
  await wait();
  next("PrepareCloudGame").reject(new Error("https://private-host.invalid"));
  await wait();
  expect(rejected.mock.calls).toEqual([[failed]]);
  expect(asked("AcceptCloudGame")).toEqual([]);

  search.openCloudGame(target, rejected);
  await wait();
  await answer("PrepareCloudGame", expired);
  expect(search.cloudSession.current()).toEqual(expired);
  expect(asked("AcceptCloudGame")).toEqual([]);
});

test("an expired session leaves no cloud move or share in a comparison beside local counts", async () => {
  const search = await connectedSearch();
  const { FaceIdentity } = await import("../../component");
  const { ExplorerComparison } = await import("./ExplorerComparison");
  const board = { game: 1, revision: 4 };
  const [cloud, local] = [search.cloudKey("alpha"), "/games/local.pgn"];
  const names = new Map([
    [cloud, "Alpha Games"],
    [local, "Local Games"],
  ]);
  const key = (path: string) =>
    JSON.stringify([
      board,
      path,
      {},
      undefined,
      ...(path === cloud ? [search.cloudSession.epoch()] : []),
    ]);
  remembered.answers = new Map<string, unknown>([
    [
      cloud,
      {
        key: key(cloud),
        value: {
          ...found,
          total: 4,
          moves: [
            {
              san: "Nf3",
              play: { from: "g1", to: "f3", promotion: null },
              counts: { games: 3, white: 2, draws: 1, black: 0 },
            },
            {
              san: "e4",
              play: { from: "e2", to: "e4", promotion: null },
              counts: { games: 1, white: 0, draws: 0, black: 1 },
            },
          ],
        },
      },
    ],
    [
      local,
      {
        key: key(local),
        value: {
          type: "Matches",
          total: 4,
          moves: [{ san: "e4", play: null, games: 4 }],
        },
      },
    ],
  ]);

  const comparison = (
    <FaceIdentity value={{}}>
      <ExplorerComparison
        game={{ id: 1, picture: { revision: 4 } } as Game}
        app={{} as App}
        names={names}
        selected={[cloud, local]}
        options={null}
        versions={new Map()}
      />
    </FaceIdentity>
  );
  const connected = renderToStaticMarkup(comparison);
  expect(connected).toContain("Play Nf3");
  expect(connected).toContain("<span>25%</span>");

  search.searchCloud({ ...board, collection: "beta_2", page: 1 }, vi.fn());
  await wait(350);
  await answer("SearchCloudPosition", expired);
  expect(search.cloudSession.current()).toEqual(expired);

  const markup = renderToStaticMarkup(comparison);
  expect(markup).toContain('aria-label="Local Games, e4, 4 games"');
  expect(markup).toContain("<span>100%</span>");
  expect(markup).not.toContain("Play Nf3");
  expect(markup).not.toContain("Alpha Games, Nf3");
  expect(markup).not.toContain("Alpha Games, e4, 1 game");
  expect(markup).not.toContain("<span>25%</span>");
});
