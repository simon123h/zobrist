import { useEffect, useRef, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import {
  type DatabaseControls,
  FaceIdentity,
  type Game,
} from "../../component";
import type { GameLine } from "../../controls/GameRows";
import type { MenuEntries } from "../../controls/Menu";
import type { ExplorerAnswer } from "../../generated/ExplorerAnswer";
import { DatabasePane, DatabaseTools } from "./DatabasePane";
import { databases } from "./index";
import { explore, positionSearch } from "./positionSearch";

const ask = vi.hoisted(() => vi.fn());
const toolbar = vi.hoisted(() =>
  vi.fn<(_: { optionsLabel: string; entries: MenuEntries }) => null>(
    () => null,
  ),
);
const gameLine = vi.hoisted(() => vi.fn<typeof GameLine>());
vi.mock("../../ipc", () => ({ ask, errorText: String }));
// Static rendering takes no clicks, so the tests open rows through their props.
vi.mock("../../controls/GameRows", async (original) => {
  const rows = await original<typeof import("../../controls/GameRows")>();
  gameLine.mockImplementation(rows.GameLine);
  return { ...rows, GameLine: gameLine };
});
vi.mock("../../controls/ToolbarButton", () => ({ ToolbarButton: toolbar }));
vi.mock("./DatabasesPage", () => ({
  loadDatabases: vi.fn(),
  useDatabases: () => ({ entries: [] }),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useSyncExternalStore: (_: unknown, current: () => unknown) => current(),
    useState: vi.fn(react.useState),
    useEffect: vi.fn(react.useEffect),
    useRef: vi.fn(react.useRef),
  };
});

const found: ExplorerAnswer = {
  type: "Found",
  counts: { games: 2000, white: 900, draws: 600, black: 500 },
  games: [],
  moves: [
    {
      san: "e4",
      play: { from: "e2", to: "e4", promotion: null },
      counts: { games: 1000, white: 420, draws: 350, black: 230 },
    },
  ],
};

function render(face: object, answer: ExplorerAnswer | undefined) {
  vi.mocked(useState)
    .mockReturnValueOnce([false, vi.fn()])
    .mockReturnValueOnce([answer, vi.fn()]);
  return renderToStaticMarkup(
    <FaceIdentity value={face}>
      <DatabasePane
        app={{ openOnBoard: vi.fn(), tell: vi.fn() }}
        game={{
          id: 1,
          picture: { revision: 3 } as Game["picture"],
          edit: vi.fn(),
          draw: vi.fn(),
        }}
      />
    </FaceIdentity>,
  );
}

/** Draws the database tools of one board and returns the actions of one of their menus. */
function actions(
  menu: "Database options" | "Cloud options",
  controls: Pick<DatabaseControls, "addReference" | "references">,
) {
  toolbar.mockClear();
  renderToStaticMarkup(
    <DatabaseTools
      comparisonTarget={undefined}
      showComparison={undefined}
      closeComparison={undefined}
      {...controls}
    />,
  );
  const drawn = toolbar.mock.calls.find(
    ([{ optionsLabel }]) => optionsLabel === menu,
  );
  return (drawn?.[0].entries ?? []).flatMap((entry) =>
    "run" in entry ? [entry] : [],
  );
}

function lichess(controls: Parameters<typeof actions>[1], source: string) {
  const action = actions("Cloud options", controls).find(
    ({ name }) => name === `Lichess ${source}`,
  );
  if (!action) throw new Error(source);
  return action;
}

test("both Lichess references open without a local collection and stay independent", () => {
  const masters = {};
  const online = {};
  const addReference = vi
    .fn()
    .mockReturnValueOnce(masters)
    .mockReturnValueOnce(online);
  expect(
    actions("Database options", { addReference }).map(({ name }) => name),
  ).toEqual(["Choose comparison sources…", "Add a database in Files"]);
  for (const source of ["Masters", "Online"]) {
    const action = lichess({ addReference }, source);
    expect(action.disabled).toBe(false);
    action.run();
  }
  expect(positionSearch(masters).explorer()).toBe("Masters");
  expect(positionSearch(online).explorer()).toBe("Online");
  const board = {};
  databases.beside.copySelection(online, board);
  expect(positionSearch(board).explorer()).toBeUndefined();

  const table = render(masters, found);
  expect(table).toContain('aria-label="Lichess Masters"');
  // The bar above the board chooses the source, so the tile only names it.
  expect(table).toContain(">Lichess Masters</strong>");
  expect(table).not.toContain("<select");
  expect(table).toContain('aria-label="Play e4"');
  expect(table).toContain(
    'title="50.0% of games at this position"><button type="button" aria-label="Show examples after e4">1,000',
  );
  expect(table).toContain('title="420">42%');
  expect(table).toContain('title="350">35%');
  expect(table).toContain('title="230">23%');
  expect(table).toContain("2,000");
  expect(table).toContain('aria-label="Games" aria-pressed="false"');
  expect(
    render(online, { type: "Refused", reason: "Lichess is busy." }),
  ).toContain("Retry");
  expect(
    render(online, {
      type: "Found",
      counts: { games: 0, white: 0, draws: 0, black: 0 },
      games: [],
      moves: [],
    }),
  ).toContain("No games match this position.");
});

test("a player without a usable Lichess connection gets a way to sign in, not Retry", () => {
  const face = {};
  positionSearch(face).setExplorer("Masters");
  const missing = render(face, { type: "SignInNeeded", expired: false });
  expect(missing).toContain("Sign in with Lichess</button>");
  expect(missing).toContain("This also lets Zobrist read your studies.");
  expect(missing).not.toContain("Retry");
  // A new sign-in needs the old connection out of the way, which only User can do.
  const expired = render(face, { type: "SignInNeeded", expired: true });
  expect(expired).toContain("Open User</button>");
  expect(expired).not.toContain("Sign in with Lichess");
  expect(expired).not.toContain("Retry");
});

test("repeating a Lichess action reveals its open pane and keeps the filters", () => {
  const pane = () => ({ tile: {}, reveal: vi.fn(), close: vi.fn() });
  const [local, masters, compared] = [pane(), pane(), pane()];
  const view = positionSearch(masters.tile);
  view.setExplorer("Masters");
  view.filterYears({ since: 1998 }, ["lichess:Masters"]);
  // A pane that became a comparison no longer shows the source on its own.
  positionSearch(compared.tile).setExplorer("Online");
  positionSearch(compared.tile).compare(["lichess:Online"]);
  const references = [local, compared, masters];

  const addReference = vi.fn(() => ({}));
  lichess({ addReference, references }, "Masters").run();
  expect(masters.reveal).toHaveBeenCalledOnce();
  expect(addReference).not.toHaveBeenCalled();
  expect(view.explorer()).toBe("Masters");
  expect(view.years("lichess:Masters")).toEqual({ since: 1998 });

  // A full page still leads to the open pane but has no room for the other source.
  const full = { addReference: undefined, references };
  expect(lichess(full, "Masters").disabled).toBe(false);
  expect(lichess(full, "Online").disabled).toBe(true);

  lichess({ addReference, references }, "Online").run();
  expect(addReference).toHaveBeenCalledOnce();
  for (const { reveal } of [local, compared])
    expect(reveal).not.toHaveBeenCalled();
  expect(positionSearch(compared.tile).comparing()).toEqual(["lichess:Online"]);
});

test("Moves shows the sample games from the same answer and opens one by its id", () => {
  ask.mockReset().mockResolvedValue({
    answer: { type: "Refused", reason: "Lichess is busy." },
  });
  gameLine.mockClear();
  const face = {};
  positionSearch(face).setExplorer("Masters");
  const sampled: ExplorerAnswer = {
    ...found,
    games: Array.from({ length: 8 }, (_, index) => ({
      id: `Master0${index + 1}`,
      san: "e4",
      white: `Ada ${index + 1}`,
      black: "Ben",
      result: "1-0",
      date: "2024",
      event: "Synthetic Open",
      recent: false,
    })),
  };
  const pane = render(face, sampled);
  expect(pane).toContain('aria-label="Play e4"');
  expect(pane).toContain('aria-label="Lichess sample games"');
  expect(pane.indexOf('aria-label="Lichess continuations"')).toBeLessThan(
    pane.indexOf('aria-label="Lichess sample games"'),
  );
  expect(pane).toContain("Sample · 8 games");
  expect(pane).toContain("Ada 8");
  expect(pane.indexOf('aria-label="Resize moves and games"')).toBeLessThan(
    pane.indexOf('aria-label="Lichess sample games"'),
  );
  expect(ask).not.toHaveBeenCalled();

  gameLine.mock.calls[1]?.[0].open(false);
  expect(ask.mock.calls).toEqual([
    [
      {
        type: "OpenExplorerGame",
        game: 1,
        revision: 3,
        source: "Masters",
        id: "Master02",
      },
    ],
  ]);

  const ended = render(face, { ...sampled, moves: [] });
  expect(ended).toContain("No continuations");
  expect(ended).toContain("Ada 1");
  const refused: ExplorerAnswer = {
    type: "Refused",
    reason: "Lichess is busy.",
  };
  const none: ExplorerAnswer = {
    ...sampled,
    counts: { games: 0, white: 0, draws: 0, black: 0 },
  };
  for (const missing of [undefined, refused, none])
    expect(render(face, missing)).not.toContain("Lichess sample games");
});

test.each(["debouncing", "queued"])(
  "a fading tile sends no request while %s",
  async (phase) => {
    vi.useFakeTimers();
    ask.mockReset();
    let release = () => {};
    try {
      if (phase === "queued") {
        ask.mockReturnValueOnce(
          new Promise((resolve) => {
            release = () => resolve({ answer: found });
          }),
        );
        explore({ game: 2, revision: 0, source: "Online" }, vi.fn());
        await vi.advanceTimersByTimeAsync(350);
        expect(ask).toHaveBeenCalledOnce();
        ask.mockClear();
      }
      ask.mockResolvedValueOnce({ answer: found });
      const face = {};
      positionSearch(face).setExplorer("Masters");
      let closing = false;
      const pending = {
        closest: (selector: string) =>
          closing && selector === "section[inert]" ? {} : null,
      };
      vi.mocked(useRef).mockReturnValueOnce({ current: pending });
      vi.mocked(useEffect).mockImplementationOnce((run) => {
        run();
      });
      expect(render(face, undefined)).toContain("Looking up this position");
      await vi.advanceTimersByTimeAsync(phase === "queued" ? 370 : 250);
      closing = true;
      release();
      await vi.advanceTimersByTimeAsync(110);
      expect(ask).not.toHaveBeenCalled();
    } finally {
      ask.mockReset();
      vi.useRealTimers();
    }
  },
);

test("board walks debounce lookups and only current tiles receive answers", async () => {
  vi.useFakeTimers();
  try {
    const query = { game: 1, revision: 0, source: "Masters" } as const;
    const show = vi.fn();
    let finish = (_value: unknown) => {};
    ask
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ answer: found });
    const skip = explore(query, show);
    await vi.advanceTimersByTimeAsync(200);
    skip();
    expect(ask).not.toHaveBeenCalled();
    const leave = explore({ ...query, revision: 1 }, show);
    await vi.advanceTimersByTimeAsync(350);
    expect(ask).toHaveBeenCalledWith({
      type: "LookupExplorer",
      game: 1,
      revision: 1,
      source: "Masters",
    });
    leave();
    const close = explore({ ...query, revision: 2 }, show);
    explore({ ...query, game: 2, source: "Online" }, show);
    await vi.advanceTimersByTimeAsync(350);
    expect(ask).toHaveBeenCalledOnce();
    close();
    finish({ answer: { type: "Refused", reason: "Old position" } });
    await vi.runAllTimersAsync();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask).toHaveBeenLastCalledWith({
      type: "LookupExplorer",
      game: 2,
      revision: 0,
      source: "Online",
    });
    expect(show).toHaveBeenCalledExactlyOnceWith(found);
  } finally {
    vi.useRealTimers();
  }
});

test("each Lichess source keeps its own filters across single and comparison views", () => {
  const face = {};
  const view = positionSearch(face);
  view.filterYears({ since: 1998 });
  view.setExplorer("Online");
  view.filterOnline({
    since: 2020,
    sinceMonth: 2,
    until: 2021,
    untilMonth: 8,
    speeds: ["blitz", "rapid"],
    ratings: [0, 2200],
  });
  expect(render(face, found)).toContain(
    'title="Blitz, Rapid · &lt;1000, 2200–2499 · From 2020-02 · Through 2021-08"',
  );
  view.setExplorer("Masters");
  expect(view.years("lichess:Masters")).toEqual({});
  view.filterYears({ since: 1998, until: 2011 }, ["lichess:Masters"]);
  const masters = render(face, found);
  expect(masters).toContain("1998–2011");
  expect(masters).not.toContain("Online filters");
  view.compare(["lichess:Online", "lichess:Masters"]);
  view.setExplorer("Online");
  expect(view.online().ratings).toEqual([0, 2200]);
  view.filterOnline({});
  expect(view.years("lichess:Masters")).toEqual({ since: 1998, until: 2011 });
  expect(view.years()).toEqual({ since: 1998 });
  expect(positionSearch({}).online()).toEqual({});
});

test("online choices never cause another board to send its position", () => {
  const face = {};
  const view = positionSearch(face);
  view.select("Club.zobrist");
  view.compare(["lichess:Masters", "Club.zobrist", "lichess:Online"]);
  const board = {};
  databases.beside.copySelection(face, board);
  expect(positionSearch(board).comparing()).toEqual(["Club.zobrist"]);
  view.setExplorer("Online");
  expect(view.comparing()).toBeUndefined();
  expect(view.previousComparison()).toEqual([
    "lichess:Masters",
    "Club.zobrist",
    "lichess:Online",
  ]);
  view.select("Club.zobrist");
  expect(view.explorer()).toBeUndefined();
  view.compare(["lichess:Online"]);
  const fresh = {};
  databases.beside.copySelection(face, fresh);
  expect(positionSearch(fresh).comparing()).toBeUndefined();
  expect(positionSearch(fresh).explorer()).toBeUndefined();
});
