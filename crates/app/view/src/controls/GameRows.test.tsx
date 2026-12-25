import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { Answered } from "../component";
import { GameRows, gamesFor, selectGames } from "./GameRows";
import { Menu } from "./Menu";

// Static rendering handles no events, so an open menu arrives as initial state.
const shown = vi.hoisted(() => ({ menu: undefined as unknown }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => react.useState(initial ?? shown.menu),
  };
});
vi.mock("./Menu", () => ({ Menu: vi.fn(() => null) }));

afterEach(() => {
  shown.menu = undefined;
  vi.mocked(Menu).mockClear();
});

const rows = [4, 17, 8, 1].map((number) => ({
  number,
  white: "Ada",
  black: "Ben",
  result: "*",
  event: "Cup",
  date: "?",
}));

test("extends the selection in display order, also when the range shrinks or reverses", () => {
  const first = selectGames(rows, undefined, 17, {});
  const down = selectGames(rows, first, 1, { shiftKey: true });
  expect([...down.numbers]).toEqual([17, 8, 1]);
  expect(down.current).toBe(1);
  const up = selectGames(rows, down, 4, { shiftKey: true });
  expect([...up.numbers]).toEqual([4, 17]);
  expect(up.current).toBe(4);
  expect(up.anchor).toBe(17);
});

test("Ctrl and Cmd toggle rows without losing independent selections", () => {
  const first = selectGames(rows, undefined, 4, { ctrlKey: true });
  const second = selectGames(rows, first, 8, { metaKey: true });
  expect([...second.numbers]).toEqual([4, 8]);
  const range = selectGames(rows, second, 1, { ctrlKey: true, shiftKey: true });
  expect([...range.numbers]).toEqual([4, 8, 1]);
  const removed = selectGames(rows, second, 8, { ctrlKey: true });
  expect(removed.current).toBe(4);
  expect([...removed.numbers]).toEqual([4]);
  const none = selectGames(rows, removed, 4, { metaKey: true });
  expect(none.numbers.size).toBe(0);
  expect(none.current).toBeUndefined();
  expect([...second.numbers]).toEqual([4, 8]);
});

test("an action takes the selection in display order, or only a row outside it", () => {
  const first = selectGames(rows, undefined, 1, {});
  const selection = selectGames(rows, first, 17, { ctrlKey: true });
  expect([...selection.numbers]).toEqual([1, 17]);
  const taken = (number: number) =>
    gamesFor(rows, selection, number).map((row) => row.number);
  expect(taken(1)).toEqual([17, 1]);
  expect(taken(17)).toEqual([17, 1]);
  expect(taken(8)).toEqual([8]);
  expect(gamesFor(rows, undefined, 4).map((row) => row.number)).toEqual([4]);
});

test("the menu names the games it acts on and leaves the selection alone", () => {
  shown.menu = { point: { x: 0, y: 0 } };
  const select = vi.fn();
  const act = vi.fn();
  renderToStaticMarkup(
    <GameRows
      rows={rows}
      open={vi.fn()}
      browse={{
        selection: selectGames(rows, undefined, 17, {}),
        select,
        copy: vi.fn(),
        act,
      }}
    />,
  );
  const menus = vi
    .mocked(Menu)
    .mock.calls.map(([{ entries }]) =>
      entries.flatMap((entry) => ("run" in entry ? [entry] : [])),
    );
  expect(menus[0]?.map((entry) => entry.name)).toEqual([
    "Preview game",
    "Open in new tab",
    "Open in background tab",
    "Copy game",
    "Export game…",
    "Print game…",
    "Train with game…",
    "Analyse game…",
    "Copy row",
  ]);
  const selected = menus[1]?.slice(3);
  expect(selected?.map((entry) => entry.name)).toEqual([
    "Copy selected games",
    "Export selected games…",
    "Print selected games…",
    "Train with selected games…",
    "Analyse selected games…",
    "Copy selected rows",
  ]);
  for (const entry of selected?.slice(0, 5) ?? []) entry.run();
  expect(act.mock.calls).toEqual([
    [17, "Copy"],
    [17, "Export"],
    [17, "Print"],
    [17, "Train"],
    [17, "Analyse"],
  ]);
  expect(select).not.toHaveBeenCalled();
});

test("a list without a selection offers no game actions", () => {
  shown.menu = { point: { x: 0, y: 0 } };
  renderToStaticMarkup(<GameRows rows={rows.slice(0, 1)} open={vi.fn()} />);
  const [menu] = vi.mocked(Menu).mock.calls;
  expect(
    menu?.[0].entries.map((entry) => "name" in entry && entry.name),
  ).toEqual(["Open in new tab", "Open in background tab"]);
});

test("a split PGN list selects a row before opening it", () => {
  const html = renderToStaticMarkup(
    <GameRows rows={rows} open={vi.fn()} selectBeforeOpen />,
  );
  expect(html.match(/aria-selected="false"/g)).toHaveLength(4);
  expect(html.match(/tabindex="0"/gi)).toHaveLength(1);
  expect(html).toContain('data-game-line="open"');
});

test("only a browsing list offers row previews with a single keyboard stop", () => {
  const open = vi.fn();
  const other = renderToStaticMarkup(<GameRows rows={rows} open={open} />);
  expect(other).toContain('aria-label="Open game 17"');
  expect(other).not.toContain("aria-selected");
  const table = renderToStaticMarkup(
    <GameRows
      rows={rows}
      open={open}
      browse={{
        selection: selectGames(rows, undefined, 17, {}),
        select: vi.fn(),
        copy: vi.fn(),
        act: vi.fn(),
      }}
    />,
  );
  expect(table).toContain('aria-label="Preview game 17"');
  expect(table.match(/aria-selected="true"/g)).toHaveLength(1);
  expect(table.match(/tabindex="0"/gi)).toHaveLength(1);
  expect(open).not.toHaveBeenCalled();
});

test("the menu offers no action that nothing can answer", () => {
  shown.menu = { point: { x: 0, y: 0 } };
  renderToStaticMarkup(
    <Answered value={(type) => type === "UseDatabaseGames"}>
      <GameRows
        rows={rows.slice(0, 1)}
        open={vi.fn()}
        browse={{
          selection: undefined,
          select: vi.fn(),
          copy: vi.fn(),
          act: vi.fn(),
        }}
      />
    </Answered>,
  );
  const entries = vi.mocked(Menu).mock.calls[0]?.[0].entries ?? [];
  expect(
    entries.flatMap((entry) => ("run" in entry ? [entry.name] : [])),
  ).toEqual([
    "Preview game",
    "Open in new tab",
    "Open in background tab",
    "Copy game",
    "Copy row",
  ]);
});
