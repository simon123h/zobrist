import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { basicColumns, GameRows, selectGames } from "../../controls/GameRows";
import { firstPage } from "../../controls/gameQuery";
import type { GameRow } from "../../generated/GameRow";
import { ask } from "../../ipc";
import { DatabaseGames } from "./DatabaseGames";
import { activeFilters } from "./FilterGames";
import { withoutNames } from "./PreparePlayer";

const path = "Club.zobrist";

// Static rendering runs no effects, so the query and its answer arrive as initial state.
// Every other state survives until the next render of the same test.
const shown = vi.hoisted(() => ({
  query: undefined as unknown,
  answer: undefined as unknown,
  states: [] as unknown[],
  next: 0,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const index = shown.next++;
    if (index === shown.states.length)
      shown.states.push(
        initial === firstPage
          ? shown.query
          : initial === null
            ? shown.answer
            : initial,
      );
    return [
      shown.states[index],
      (value: unknown) => {
        shown.states[index] = value;
      },
    ];
  },
}));
vi.mock("../../ipc", async (original) => ({
  ...(await original<typeof import("../../ipc")>()),
  ask: vi.fn(),
}));
vi.mock("../../controls/GameRows", async (original) => {
  const rows = await original<typeof import("../../controls/GameRows")>();
  return { ...rows, GameRows: vi.fn(rows.GameRows) };
});

class Item {
  constructor(readonly data: { "text/plain": Promise<Blob> }) {}
}
const write = vi.fn<(items: Item[]) => Promise<void>>();
const writeText = vi.fn<(text: string) => Promise<void>>();
const created = vi.fn<(path: string) => void>();

beforeEach(() => {
  shown.states.length = 0;
  created.mockReset();
  write.mockReset().mockResolvedValue(undefined);
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { write, writeText } });
  vi.stubGlobal("ClipboardItem", Item);
  vi.mocked(ask).mockReset();
});

afterEach(() => vi.unstubAllGlobals());

function render() {
  shown.next = 0;
  return renderToStaticMarkup(
    <DatabaseGames
      path={path}
      card={{ title: "Club", uses: [], favorite: false, searches: [] }}
      busy={false}
      saveCard={vi.fn()}
      open={vi.fn()}
      openLine={vi.fn()}
      created={created}
      openDatabase={vi.fn()}
      train={vi.fn()}
    />,
  );
}

function row(number: number, white: string, black: string): GameRow {
  return { number, white, black, result: "*", date: "?", event: "Cup" };
}

test("the sort marker stays with the visible rows while another order loads", () => {
  shown.query = { ...firstPage, sort: "Black" };
  shown.answer = {
    path,
    refresh: 0,
    query: { ...firstPage, sort: "White", descending: true },
    page: {
      type: "ListDatabaseGames",
      total: 2,
      rows: [row(7, "Cora", "David"), row(3, "Ada", "Ben")],
    },
  };
  const table = render();
  expect(table).toContain('aria-busy="true"');
  expect(table).toMatch(/Preview game 7.*Preview game 3/);
  expect(table).toMatch(
    /aria-sort="descending"><button[^>]*aria-label="White">White<span aria-hidden="true">▾<\/span>/,
  );
  expect(table).toContain('aria-label="Black">Black</button>');
});

test.each([
  [{}, {}, []],
  [
    { player: "Ada" },
    { results: ["0-1", "1-0"] },
    ["Player: Ada", "1-0 or 0-1"],
  ],
  [
    { player: "Ada" },
    { players: ["Ada", "Ben"], tournament: "Cup" },
    ["Player is Ada", "Player is Ben", "Tournament is Cup", "Player: Ada"],
  ],
  [
    {},
    { white_player: "Ada", black_player: "Ben" },
    ["White is Ada", "Black is Ben"],
  ],
  [{}, { since: 1990, until: 2000 }, ["Year 1990–2000"]],
  [{}, { white: "Ada", until: 0 }, ["White: Ada", "Year through 0"]],
  [
    { event: "Cup" },
    { opponent: "Ben", black: "Cora", since: 2025, until: 2025 },
    ["Opponent: Ben", "Black: Cora", "Event: Cup", "Year 2025"],
  ],
  [
    {},
    { eco_from: "B9", elo_from: 2500, elo_of: "One" as const },
    ["ECO from B9", "Elo from 2500, at least one player"],
  ],
])("names the active filters in %j and %j", (basic, extra, names) => {
  const query = {
    ...firstPage,
    ...basic,
    extra: { ...firstPage.extra, ...extra },
    page: 3,
  };
  const active = activeFilters(query);
  expect(active.map(({ text }) => text)).toEqual(names);
  for (const { text, without } of active) {
    expect(without.page).toBe(1);
    expect(activeFilters(without).map((left) => left.text)).toEqual(
      names.filter((name) => name !== text),
    );
  }
});

test("preparing against a player drops the filters that name one and keeps the others", () => {
  const { event, page, player, extra } = withoutNames({
    ...firstPage,
    player: "Carlsen",
    event: "Club night",
    page: 3,
    extra: {
      ...firstPage.extra,
      players: ["Carlsen, Magnus"],
      white_player: "Carlsen, Magnus",
      black_player: "Caruana, Fabiano",
      opponent: "Caruana",
      white: "Carlsen",
      black: "Caruana",
      eco_from: "B1",
    },
  });
  expect({ event, page, player, extra }).toEqual({
    event: "Club night",
    page: 1,
    player: null,
    extra: { ...firstPage.extra, eco_from: "B1" },
  });
});

test("names the active annotation filters and removes them one by one", () => {
  const annotations = {
    text: " only move ",
    kinds: [
      "Novelty" as const,
      "Comments" as const,
      "Shapes" as const,
      "Variations" as const,
    ],
    symbols: ["??" as const, "?" as const],
  };
  const active = activeFilters({ ...firstPage, annotations, page: 3 });
  const names = [
    "Comment: only move",
    "With comments",
    "With variations",
    "With arrows or colours",
    "With novelty",
    "Move with ? or ??",
  ];
  expect(active.map(({ text }) => text)).toEqual(names);
  for (const { text, without } of active) {
    expect(without.page).toBe(1);
    expect(activeFilters(without).map((left) => left.text)).toEqual(
      names.filter((name) => name !== text),
    );
  }
});

const side = { queens: "", rooks: "", bishops: "", knights: "", pawns: "" };
const rooks = { ...side, queens: "0", rooks: "1", bishops: "0", knights: "0" };
test.each([
  [{ reversed: true, moves: 4 }, []],
  [{ white: rooks, black: rooks }, ["Rook ending"]],
  [
    { white: { ...rooks, pawns: "3" }, black: rooks },
    ["Rook ending, pawns 3 against any"],
  ],
  [
    { white: rooks, black: rooks, reversed: true, moves: 1 },
    ["Rook ending, or reversed, for 1 move"],
  ],
  [
    { white: { ...side, rooks: "2", pawns: " 3+ " }, moves: 5 },
    ["Material R2 P3+ against any, for 5 moves"],
  ],
  [{ bishops: "Same" as const }, ["Bishops on same colour"]],
])("names the material in %j", (change, names) => {
  const material = { ...firstPage.material, ...change };
  const active = activeFilters({ ...firstPage, material, page: 3 });
  expect(active.map(({ text }) => text)).toEqual(names);
  for (const { without } of active) expect(without).toEqual(firstPage);
});

test.each([
  [{ pieces: " ", exact: true, reversed: true }, []],
  [{ pieces: "8/8/8/8/8/8/8/8 w - - 0 1" }, []],
  [{ pieces: "8/8/8/3N4/8/8/8/8" }, ["Position White Nd5"]],
  [
    { pieces: "6k1/8/4p3/3N4/4P3/8/8/6K1 b - - 0 1", exact: true },
    ["Position White Kg1 Nd5 e4, Black Kg8 e6, no others"],
  ],
  [
    { pieces: "rnbqkbnr/8/8/8/8/8/8/7K", reversed: true },
    ["Position with 9 pieces, or reversed"],
  ],
])("names the pieces on their squares in %j", (change, names) => {
  const position = { ...firstPage.position, ...change };
  const active = activeFilters({ ...firstPage, position, page: 3 });
  expect(active.map(({ text }) => text)).toEqual(names);
  for (const { without } of active) expect(without).toEqual(firstPage);
});

const five = [5, 4, 3, 2, 1].map((number) => row(number, `W${number}`, "B"));

/** Five games in descending order. Game 2 was selected before game 5. */
function selectTwoAndFive() {
  const query = { ...firstPage, descending: true };
  shown.query = query;
  shown.answer = {
    path,
    refresh: 0,
    query,
    page: { type: "ListDatabaseGames", total: 5, rows: five },
  };
  render();
  const second = selectGames(five, undefined, 2, {});
  browse().select(selectGames(five, second, 5, { ctrlKey: true }));
  render();
}

function browse() {
  const props = vi.mocked(GameRows).mock.lastCall?.[0].browse;
  if (!props) throw new Error("The list offers no selection.");
  return props;
}

function answerWith(...answers: object[]) {
  for (const answer of answers)
    vi.mocked(ask).mockResolvedValueOnce(answer as never);
}

test("copies the PGN of the selected games in the order of the list", async () => {
  selectTwoAndFive();
  answerWith({ type: "UseDatabaseGames", text: "game 5\n\ngame 2\n" });
  await browse().act?.(2, "Copy");
  expect(vi.mocked(ask).mock.calls).toEqual([
    [
      {
        type: "UseDatabaseGames",
        path,
        numbers: [5, 2],
        action: { type: "Copy" },
      },
    ],
  ]);
  const text = await write.mock.lastCall?.[0][0]?.data["text/plain"];
  expect(await text?.text()).toBe("game 5\n\ngame 2\n");
  expect(render()).toContain('<span role="status">Copied 2 games</span>');
});

test("an action on a row outside the selection takes only that row and keeps the selection", async () => {
  selectTwoAndFive();
  answerWith({ type: "UseDatabaseGames", text: "game 3\n" });
  await browse().act?.(3, "Copy");
  expect(vi.mocked(ask).mock.lastCall?.[0]).toMatchObject({ numbers: [3] });
  const page = render();
  expect(page).toContain("Copied 1 game<");
  expect([...(browse().selection?.numbers ?? [])]).toEqual([2, 5]);
});

test("copying rows still gives the columns of the table", async () => {
  selectTwoAndFive();
  await browse().copy(2);
  expect(writeText).toHaveBeenCalledWith(
    "5\tW5\tB\t*\t?\tCup\n2\tW2\tB\t*\t?\tCup",
  );
  expect(ask).not.toHaveBeenCalled();
});

test("shows and copies the chosen columns in the order of the table", async () => {
  selectTwoAndFive();
  shown.states[shown.states.indexOf(basicColumns)] = ["eco", "white"];
  const table = render();
  expect(
    [...table.matchAll(/<th [^>]*>(?:<button[^>]*>)?([^<]*)/g)].map(
      ([, title]) => title,
    ),
  ).toEqual(["#", "White", "ECO"]);
  expect(table).toContain("</button></td><td>W5</td><td>–</td></tr>");
  await browse().copy(2);
  expect(writeText).toHaveBeenCalledWith("5\tW5\t–\n2\tW2\t–");
});

test.each([
  ["Export", { type: "PickPgnPath", choice: "New", folder: null }],
  ["Train", { type: "PickNewDatabasePath" }],
] as const)(
  "a cancelled dialog ends %s without writing",
  async (action, dialog) => {
    selectTwoAndFive();
    answerWith({ type: dialog.type, path: null });
    await browse().act?.(5, action);
    expect(vi.mocked(ask).mock.calls).toEqual([[dialog]]);
    expect(created).not.toHaveBeenCalled();
    expect(render()).toContain('<span role="status">2 selected</span>');
  },
);

test("exports to the chosen PGN and leaves the list of databases alone", async () => {
  selectTwoAndFive();
  answerWith(
    { type: "PickPgnPath", path: "/games/Two.pgn" },
    { type: "UseDatabaseGames", text: null },
  );
  await browse().act?.(5, "Export");
  expect(vi.mocked(ask).mock.lastCall?.[0]).toEqual({
    type: "UseDatabaseGames",
    path,
    numbers: [5, 2],
    action: { type: "Export", destination: "/games/Two.pgn" },
  });
  expect(created).not.toHaveBeenCalled();
  expect(render()).toContain("Exported 2 games");
});

test("a new training collection is announced to the list of databases", async () => {
  selectTwoAndFive();
  answerWith(
    { type: "PickNewDatabasePath", path: "/games/Drill.zobrist" },
    { type: "UseDatabaseGames", text: null },
  );
  await browse().act?.(5, "Train");
  expect(vi.mocked(ask).mock.lastCall?.[0]).toEqual({
    type: "UseDatabaseGames",
    path,
    numbers: [5, 2],
    action: { type: "Train", destination: "/games/Drill.zobrist" },
  });
  expect(created.mock.calls).toEqual([["/games/Drill.zobrist"]]);
  expect(render()).toContain("Created a training database with 2 games");
});

test("a refused destination shows the reason and announces nothing", async () => {
  selectTwoAndFive();
  answerWith({ type: "PickNewDatabasePath", path: "/games/Drill.zobrist" });
  vi.mocked(ask).mockRejectedValueOnce(
    "A file already exists at /games/Drill.zobrist. Choose a new file.",
  );
  await browse().act?.(5, "Train");
  expect(created).not.toHaveBeenCalled();
  expect(render()).toMatch(
    /role="alert"[^>]*>A file already exists at \/games\/Drill\.zobrist\. Choose a new file\.</,
  );
});

test("a PGN that cannot be read is reported instead of a refused clipboard", async () => {
  selectTwoAndFive();
  vi.mocked(ask).mockRejectedValueOnce("File unavailable");
  write.mockRejectedValue(new Error("NotAllowedError"));
  await browse().act?.(5, "Copy");
  const page = render();
  expect(page).toMatch(/role="alert"[^>]*>File unavailable</);
  expect(page).not.toContain("Copied");
});
