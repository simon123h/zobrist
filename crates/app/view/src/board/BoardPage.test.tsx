import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ask } from "../ipc";
import { BoardMenus } from "./BoardMenus";
import { BoardPage, type Tiles } from "./BoardPage";
import type { Tab } from "./tabs";

vi.mock("./BoardSettings", () => ({
  useHighlightedRepertoire: () => false,
  useRatedMoves: () => "none",
}));
vi.mock("../ipc", async (original) => ({
  ...(await original<typeof import("../ipc")>()),
  ask: vi.fn(),
}));
vi.mock("./BoardMenus", async (original) => {
  const view = await original<typeof import("./BoardMenus")>();
  return { ...view, BoardMenus: vi.fn(view.BoardMenus) };
});

// Keep the result of a menu action for the next static render.
const state: unknown[] = [];
let nextState = 0;
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const index = nextState++;
    if (index === state.length) state.push(initial);
    return [
      state[index],
      (value: unknown) => {
        state[index] = value;
      },
    ];
  },
}));

const tab: Tab = {
  game: 7,
  picture: {
    place: [0],
    tags: [{ name: "White", value: "Ada" }],
    notation: [],
    legalMoves: [],
    fen: "8/8/8/8/8/8/4k3/7K w - - 0 1",
  } as Partial<Tab["picture"]> as Tab["picture"],
  bottomSide: "white",
  gameData: "closed",
  sequence: { position: 25, total: 99, open: vi.fn() },
};
class Item {
  constructor(readonly data: { "text/plain": Promise<Blob> }) {}
}
const write = vi.fn<(items: Item[]) => Promise<void>>();

beforeEach(() => {
  state.length = 0;
  write.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { write } });
  vi.stubGlobal("ClipboardItem", Item);
  vi.mocked(ask)
    .mockReset()
    .mockResolvedValue({ type: "GamePgn", text: "1. e4 *" });
});

afterEach(() => vi.unstubAllGlobals());

function render(current = tab, layer: Tiles["layer"] = () => null) {
  nextState = 0;
  return renderToStaticMarkup(
    <BoardPage
      tab={current}
      boards={{
        change: vi.fn(),
        now: () => current,
        selected: () => current.game,
        recentGames: () => [],
        protectCopy: vi.fn(),
        saveTarget: vi.fn(),
        app: { openOnBoard: vi.fn(), tell: vi.fn() },
      }}
      tiles={{
        view: [],
        layout: [],
        layer,
        restore: undefined,
        showEvaluation: undefined,
        analysis: { targets: [], add: undefined, close: vi.fn() },
        databases: {
          comparisonTarget: undefined,
          showComparison: undefined,
          closeComparison: undefined,
          addReference: undefined,
        },
      }}
      faces={[]}
      side={undefined}
      focused
    />,
  );
}

function copy(name: "Copy FEN" | "Copy PGN") {
  const menus = vi.mocked(BoardMenus).mock.lastCall?.[0].menus;
  const edit = menus?.find((menu) => menu.name === "Edit");
  const action = edit?.entries.find(
    (entry) => "run" in entry && entry.name === name,
  );
  if (!action || !("run" in action) || action.disabled) throw new Error(name);
  return action.run();
}

test("the result list identifies the game between navigation buttons", () => {
  const page = render();
  expect(page).toContain('aria-label="Game list"');
  expect(page).toContain('aria-label="Previous game"');
  expect(page).toContain(
    'aria-live="polite" aria-atomic="true">Game 25 of 99</span>',
  );
  expect(page).toContain('aria-label="Next game"');
  expect(render({ ...tab, sequence: undefined })).not.toContain(
    'aria-label="Game list"',
  );
});

/** The accessible names and texts of the player rows, from the top of the board down. */
function playerRows(
  picture: Partial<Tab["picture"]>,
  bottomSide: Tab["bottomSide"] = "white",
) {
  const page = render(
    { ...tab, bottomSide, picture: { ...tab.picture, ...picture } },
    (contents) => contents["Board"]?.content,
  );
  const [top = "", bottom = ""] = page
    .split(/(?=<span[^>]*aria-label="(?:White|Black) player")/)
    .slice(1);
  return [top, bottom.split("<nav")[0] ?? ""].map((row) =>
    [...row.matchAll(/<span[^>]*?(?:aria-label="([^"]+)"[^>]*)?>([^<]*)/g)].map(
      ([, name, text]) => (name && text ? `${name} | ${text}` : name || text),
    ),
  );
}

const players = [
  { name: "White", value: "Alex" },
  { name: "WhiteTitle", value: "IM" },
  { name: "WhiteFed", value: "GER" },
  { name: "WhiteElo", value: "2446" },
  { name: "Black", value: "Sam" },
  { name: "BlackTitle", value: "GM" },
  { name: "BlackFed", value: "NED" },
  { name: "BlackElo", value: "2558" },
];

test("each player row names the player with title, federation and rating, and follows the board when it turns", () => {
  const white = ["White player", "IM", "Alex", "GER | 🇩🇪", "2446"];
  const black = ["Black player", "GM", "Sam", "NED | 🇳🇱", "2558"];
  expect(playerRows({ tags: players })).toEqual([black, white]);
  expect(playerRows({ tags: players }, "black")).toEqual([white, black]);
});

test.each([
  ["BEN", "🇧🇯"],
  ["CAR", "🇨🇫"],
  ["TPE", "🇹🇼"],
  ["TRI", "🇹🇹"],
])("a player row shows the flag for federation %s", (code, flag) => {
  const [black] = playerRows({ tags: [{ name: "BlackFed", value: code }] });
  expect(black).toEqual(["Black player", "Black", `${code} | ${flag}`]);
});

test("Windows shows the recorded federation codes for unsupported flag emoji", () => {
  vi.stubGlobal("navigator", { platform: "Win32" });
  expect(
    playerRows({
      tags: [
        { name: "WhiteFed", value: "SUI" },
        { name: "BlackFed", value: "ENG" },
      ],
    }),
  ).toEqual([
    ["Black player", "Black", "ENG"],
    ["White player", "White", "SUI"],
  ]);
});

test("a player row leaves out missing details and shows an unknown federation without a flag", () => {
  expect(
    playerRows({
      tags: [
        { name: "White", value: "?" },
        { name: "WhiteTitle", value: "-" },
        { name: "WhiteFed", value: "?" },
        { name: "WhiteElo", value: "" },
        { name: "BlackFed", value: "constructor" },
      ],
    }),
  ).toEqual([
    ["Black player", "Black", "constructor"],
    ["White player", "White"],
  ]);
});

test("each player row shows the recorded times of its own side", () => {
  const times: Partial<Tab["picture"]> = {
    tags: [],
    clock: { side: "black", time: "0:04:56" },
    elapsed: { side: "black", time: "0:00:04" },
    previousClock: { side: "white", time: "0:04:59" },
  };
  const white = ["White player", "White", "White clock 0:04:59 | 0:04:59"];
  const black = [
    "Black player",
    "Black",
    "Black clock 0:04:56 | 0:04:56",
    "Black spent 0:00:04 | spent 0:00:04",
  ];
  expect(playerRows(times)).toEqual([black, white]);
  expect(playerRows(times, "black")).toEqual([white, black]);
  expect(
    playerRows({
      tags: [],
      elapsed: { side: "white", time: "1:27:00" },
      previousElapsed: { side: "black", time: "1:19:00" },
    }),
  ).toEqual([
    ["Black player", "Black", "Black spent 1:19:00 | spent 1:19:00"],
    ["White player", "White", "White spent 1:27:00 | spent 1:27:00"],
  ]);
  expect(playerRows({ tags: [] })).toEqual([
    ["Black player", "Black"],
    ["White player", "White"],
  ]);
});

test.each([
  ["FEN", "8/8/8/8/8/8/4k3/7K w - - 0 1"],
  ["PGN", "1. e4 *"],
] as const)(
  "a refused Copy %s reports the failure on its board until a successful retry",
  async (format, text) => {
    render();
    await copy("Copy FEN");
    expect(render()).toContain("Copied FEN");

    write.mockRejectedValueOnce(new Error("Permission denied"));
    await copy(`Copy ${format}`);
    const page = render();
    expect(page).toContain(
      `role="alert">Could not copy ${format} to the clipboard.</p>`,
    );
    expect(page).not.toContain("Copied ");
    expect(
      render({ ...tab, game: 8, picture: { ...tab.picture } }),
    ).not.toContain('role="alert"');

    render();
    await copy(`Copy ${format}`);
    const retry = render();
    expect(retry).toContain(`Copied ${format}`);
    expect(retry).not.toContain('role="alert"');
    const contents = await write.mock.lastCall?.[0][0]?.data["text/plain"];
    expect(await contents?.text()).toBe(text);
  },
);

test("a missing clipboard still produces a board alert", async () => {
  vi.stubGlobal("navigator", {});
  render();
  await copy("Copy FEN");
  expect(render()).toContain("Could not copy FEN to the clipboard.");
});

test("a PGN export error survives a clipboard refusal before the data is read", async () => {
  vi.mocked(ask).mockResolvedValueOnce({
    type: "GamePgn",
    error: "invalid FEN would discard the move text",
  });
  write.mockRejectedValueOnce(new Error("Permission denied"));
  render();
  await copy("Copy PGN");
  const page = render();
  expect(page).toContain(
    'role="alert">This game cannot be written as PGN. invalid FEN would discard the move text</p>',
  );
  expect(page).not.toContain("Copied PGN");
});

test("an empty PGN export never confirms a copy even if the clipboard resolves", async () => {
  vi.mocked(ask).mockResolvedValueOnce({ type: "GamePgn", text: null });
  render();
  await copy("Copy PGN");
  expect(ask).toHaveBeenCalledWith({ type: "GamePgn", game: 7 });
  const page = render();
  expect(page).toContain("There is no PGN to copy.");
  expect(page).not.toContain("Copied PGN");
});

test("a late clipboard success cannot replace a newer failure", async () => {
  let finish = () => {};
  write.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  render();
  const first = copy("Copy PGN");
  expect(write).toHaveBeenCalledOnce();
  write.mockRejectedValueOnce(new Error("Permission denied"));
  await copy("Copy FEN");
  finish();
  await first;
  const page = render();
  expect(page).toContain("Could not copy FEN to the clipboard.");
  expect(page).not.toContain("Copied PGN");
});
