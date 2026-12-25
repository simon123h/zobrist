import type { EffectCallback } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { FaceIdentity, type Game } from "../../component";
import type { GameLine } from "../../controls/GameRows";
import type { DatabasePositionAnswer } from "../../generated/DatabasePositionAnswer";
import { DatabasePane, RepertoireHints } from "./DatabasePane";
import { positionSearch } from "./positionSearch";

const ask = vi.hoisted(() => vi.fn());
const layouts = vi.hoisted(() => [] as EffectCallback[]);
const effects = vi.hoisted(() => [] as EffectCallback[]);
const openPositionGame = vi.hoisted(() => vi.fn());
const gameLine = vi.hoisted(() => vi.fn<typeof GameLine>());
// Static rendering cannot wait for a search, so its answer arrives as initial state.
const remembered = vi.hoisted(() => ({
  answer: undefined as DatabasePositionAnswer | undefined,
}));
vi.mock("../../ipc", () => ({ ask, errorText: String }));
// Static rendering takes no clicks, so the tests open rows through their props.
vi.mock("../../controls/GameRows", async (original) => {
  const rows = await original<typeof import("../../controls/GameRows")>();
  gameLine.mockImplementation(rows.GameLine);
  return { ...rows, GameLine: gameLine };
});
vi.mock("./DatabasesPage", () => ({
  openPositionGame,
  useDatabases: () => ({
    versions: new Map(),
    cards: {
      "Mega.zobrist": { uses: ["Reference"] },
      "Corr.zobrist": { uses: ["BlackRepertoire"] },
      "Club.zobrist": { uses: ["WhiteRepertoire"] },
      "Lines.zobrist": { uses: ["WhiteRepertoire", "BlackRepertoire"] },
      "Removed.zobrist": { uses: ["WhiteRepertoire"] },
    },
    entries: [
      "Mega.zobrist",
      "Corr.zobrist",
      "Club.zobrist",
      "Lines.zobrist",
    ].map((path) => ({
      name: path,
      path,
    })),
  }),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) =>
      react.useState(
        (initial as { type?: string } | undefined)?.type === "Pending"
          ? (remembered.answer ?? initial)
          : initial,
      ),
    useSyncExternalStore: (_: unknown, current: () => unknown) => current(),
    useEffect: (run: EffectCallback) => effects.push(run),
    useLayoutEffect: (run: EffectCallback) => layouts.push(run),
  };
});

beforeEach(() => {
  layouts.length = 0;
  remembered.answer = undefined;
  gameLine.mockClear();
  openPositionGame.mockReset().mockResolvedValue({});
  ask.mockReset().mockResolvedValue({
    answer: { type: "Matches", total: 0, moves: [], rows: [] },
  });
});

test("hints query registered sources for the moving side and ignore old answers", async () => {
  const onMoves = vi.fn();
  function show(turn: "white" | "black", revision: number) {
    renderToStaticMarkup(
      <RepertoireHints
        game={{
          id: 7,
          picture: { revision, turn } as Game["picture"],
          edit: vi.fn(),
          draw: vi.fn(),
        }}
        onMoves={onMoves}
      />,
    );
    return layouts.pop()?.();
  }
  let finish = (_: unknown) => {};
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  ask.mockReturnValueOnce(pending).mockResolvedValueOnce({
    type: "RepertoireMoves",
    moves: [{ from: "c7", to: "c5" }],
    unavailable: true,
  });
  const leave = show("white", 3);
  await Promise.resolve();
  expect(ask).toHaveBeenLastCalledWith({
    type: "RepertoireMoves",
    game: 7,
    revision: 3,
    paths: ["Club.zobrist", "Lines.zobrist"],
  });
  leave?.();
  const skip = show("black", 4);
  skip?.();
  const disable = show("black", 6);
  await Promise.resolve();
  expect(ask).toHaveBeenCalledTimes(1);
  finish({
    type: "RepertoireMoves",
    moves: [{ from: "e2", to: "e4" }],
    unavailable: false,
  });
  await vi.waitFor(() =>
    expect(onMoves).toHaveBeenLastCalledWith([{ from: "c7", to: "c5" }]),
  );
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask).toHaveBeenLastCalledWith({
    type: "RepertoireMoves",
    game: 7,
    revision: 6,
    paths: ["Corr.zobrist", "Lines.zobrist"],
  });
  disable?.();
  expect(onMoves).toHaveBeenLastCalledWith([]);
});

function render(face: object, revision = 3) {
  effects.length = 0;
  const markup = renderToStaticMarkup(
    <FaceIdentity value={face}>
      <DatabasePane
        app={{ openOnBoard: vi.fn(), tell: vi.fn() }}
        game={{
          id: 7,
          picture: { revision, place: [0], fen: "here" } as Game["picture"],
          edit: vi.fn(),
          draw: vi.fn(),
        }}
      />
    </FaceIdentity>,
  );
  for (const run of effects) run();
  return markup;
}

function matches(total: number, moves = ["Nc6"]): DatabasePositionAnswer {
  return {
    type: "Matches",
    total,
    moves: moves.map((san) => ({
      san,
      play: null,
      games: total,
      whiteScore: null,
      draws: null,
    })),
    rows: Array.from({ length: total }, (_, index) => ({
      number: index + 1,
      ply: 3,
      white: `Ada ${index + 1}`,
      black: "Ben",
      result: "1-0",
      date: "2024.03.01",
      event: "Synthetic Open",
    })),
  };
}

test("the menu of a tile lists the local databases and no online source", () => {
  const pane = render({});
  const menu = pane.slice(pane.indexOf("<select"), pane.indexOf("</select>"));
  expect(menu).toContain('aria-label="Reference database"');
  expect(menu.match(/(?<=<option[^>]*>)[^<]+/g)).toEqual([
    "Mega.zobrist",
    "Corr.zobrist",
    "Club.zobrist",
    "Lines.zobrist",
  ]);
  expect(menu).not.toContain("Lichess");
});

test("Moves shows the matching games from the same answer and opens one at its ply", async () => {
  const answer = matches(7);
  remembered.answer = answer;
  const pane = render({});
  await Promise.resolve();
  expect(pane).toContain('aria-label="Moves" aria-pressed="true"');
  expect(pane).toContain('aria-label="Play Nc6"');
  expect(pane).toContain('aria-label="Matching games"');
  expect(pane.indexOf('aria-label="Moves played"')).toBeLessThan(
    pane.indexOf('aria-label="Matching games"'),
  );
  expect(pane).toContain("<span>7 games</span>");
  expect(pane).toContain("Ada 7");
  expect(pane).toContain("2024.03.01");
  expect(pane).not.toContain("Next</button>");

  gameLine.mock.calls[1]?.[0].open(false);
  const search = {
    game: 7,
    revision: 3,
    path: "Mega.zobrist",
    san: null,
    page: 1,
  };
  expect(openPositionGame.mock.calls).toEqual([
    [
      search,
      answer,
      "here",
      { path: "Mega.zobrist", number: 2, ply: 3, expectedFen: "here" },
    ],
  ]);
  expect(ask.mock.calls).toEqual([
    [{ type: "SearchDatabasePosition", ...search }],
  ]);
});

test("Moves shows the games that end here and none beside an empty or refused answer", () => {
  remembered.answer = matches(1, []);
  const ended = render({});
  expect(ended).toContain("All matching games end here.");
  expect(ended).toContain('aria-label="Matching games"');
  expect(ended).toContain("Ada 1");

  remembered.answer = matches(0, []);
  const none = render({});
  expect(none).toContain("No games match this position.");
  expect(none).not.toContain('aria-label="Matching games"');

  remembered.answer = { type: "Refused", reason: "The file has moved." };
  const refused = render({});
  expect(refused).toContain("The file has moved.");
  expect(refused).not.toContain('aria-label="Matching games"');
});

test("Single offers a way back only after leaving a comparison and uses the source's own years", async () => {
  expect(render({})).toContain('aria-label="Compare databases in this tile"');
  const face = {};
  const view = positionSearch(face);
  view.compare(["Mega.zobrist", "Corr.zobrist"]);
  view.select("Corr.zobrist");
  view.filterYears({ since: 2020, until: 2024 });
  view.compare(undefined);

  const single = render(face);
  await Promise.resolve();
  expect(ask).toHaveBeenLastCalledWith({
    type: "SearchDatabasePosition",
    game: 7,
    revision: 3,
    path: "Corr.zobrist",
    since: 2020,
    until: 2024,
    san: null,
    page: 1,
  });
  expect(single).toContain('aria-label="Back to comparison"');
  expect(single).not.toContain('aria-label="Compare databases in this tile"');
});

test("a move filters its own source in Single and the original column on return", async () => {
  const face = {};
  const view = positionSearch(face);
  view.compare(["Mega.zobrist", "Corr.zobrist"]);
  view.filterYears({ since: 2020, until: 2024 }, ["Corr.zobrist"]);
  view.filterMove({ game: 7, revision: 3, path: "Corr.zobrist", san: "d4" });
  view.compare(undefined);

  const single = render(face);
  await vi.waitFor(() =>
    expect(ask).toHaveBeenLastCalledWith({
      type: "SearchDatabasePosition",
      game: 7,
      revision: 3,
      path: "Corr.zobrist",
      since: 2020,
      until: 2024,
      san: "d4",
      page: 1,
    }),
  );
  expect(single).toContain('aria-label="Games" aria-pressed="true"');

  view.select("Mega.zobrist");
  render(face);
  await vi.waitFor(() =>
    expect(ask).toHaveBeenLastCalledWith({
      type: "SearchDatabasePosition",
      game: 7,
      revision: 3,
      path: "Mega.zobrist",
      san: null,
      page: 1,
    }),
  );

  view.compare(view.previousComparison());
  const comparison = render(face);
  await vi.waitFor(() =>
    expect(ask).toHaveBeenLastCalledWith({
      type: "CompareDatabasePosition",
      game: 7,
      revision: 3,
      paths: ["Mega.zobrist", "Corr.zobrist"],
      sourceYears: {
        "Mega.zobrist": {},
        "Corr.zobrist": { since: 2020, until: 2024 },
      },
      source: "Corr.zobrist",
      san: "d4",
      page: 1,
    }),
  );
  expect(comparison).toContain("Corr · d4");
});

test("returning after a collection disappears drops its move from the query", async () => {
  const face = {};
  const view = positionSearch(face);
  view.compare(["Mega.zobrist", "Removed.zobrist"]);
  view.filterMove({ game: 7, revision: 3, path: "Removed.zobrist", san: "d4" });
  view.compare(undefined);
  view.select("Club.zobrist");
  const single = render(face);
  expect(single).toContain('aria-label="Back to comparison"');
  expect(single).toContain('aria-label="Compare databases in this tile"');

  view.compare(view.previousComparison());
  render(face);
  await vi.waitFor(() =>
    expect(ask).toHaveBeenLastCalledWith({
      type: "CompareDatabasePosition",
      game: 7,
      revision: 3,
      paths: ["Mega.zobrist"],
      source: null,
      san: null,
      page: 1,
    }),
  );
});
