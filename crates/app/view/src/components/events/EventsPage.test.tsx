import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { type PageApp, PreviewBoard } from "../../component";
import type { BroadcastGame } from "../../generated/BroadcastGame";
import {
  followBroadcast,
  highestRated,
  moreBroadcasts,
  searchBroadcasts,
  selectBroadcast,
} from "./broadcasts";
import { EventsPage, RoundBoards } from "./EventsPage";

const memorial = {
  id: "memorial",
  name: "Gashimov Memorial",
  location: "Shusha",
  timeControl: "15+10",
  round: { id: "round009", name: "Round 9", live: true, startsAt: null },
};
const masters = {
  ...memorial,
  id: "masters",
  name: "Masters",
  round: { ...memorial.round, id: "round010" },
};
const past = {
  ...memorial,
  id: "past",
  name: "Winter Cup",
  round: { ...memorial.round, id: "round002", live: false },
};
const game: BroadcastGame = {
  white: "Niemann, Hans",
  black: "Sadhwani, Raunak",
  whiteElo: "2694",
  blackElo: "2597",
  whiteClock: "15:26",
  blackClock: "13:35",
  turn: "black",
  fen: "initial",
  result: "*",
  lastMove: null,
  opening: "Sicilian Defense",
  eco: "B90",
  repertoire: null,
  engine: false,
};
const match = {
  ...game,
  white: "Şahbaz",
  opening: "French Defense",
  eco: "C11",
  repertoire: "5...e6",
};
const games = [game, match];
const recent = [
  { eventId: memorial.id, round: memorial.round, snapshot: "A", games },
  {
    eventId: masters.id,
    round: masters.round,
    snapshot: "B",
    games: [match],
  },
];

test("live and past week show one tournament at a time", () => {
  const events = [past, memorial, masters];
  expect(selectBroadcast(events, "Live")).toEqual({
    live: true,
    tabs: [memorial, masters],
    event: memorial,
  });
  expect(selectBroadcast(events, { eventId: "masters" }).event?.name).toBe(
    "Masters",
  );
  expect(selectBroadcast(events, "Past week")).toEqual({
    live: false,
    tabs: [past],
    event: past,
  });
  expect(selectBroadcast([past], "Live").event).toBeUndefined();
});

test("search keeps original game indices and groups openings and players across tournaments", () => {
  const results = searchBroadcasts([memorial, masters, past], recent, "french");
  expect(
    results.map(({ event, matches }) => [
      event.name,
      matches.map(({ snapshot, index }) => [snapshot, index]),
    ]),
  ).toEqual([
    ["Gashimov Memorial", [["A", 1]]],
    ["Masters", [["B", 0]]],
  ]);
  expect(
    searchBroadcasts([memorial, masters, past], recent, " SAHBAZ "),
  ).toHaveLength(2);
  expect(searchBroadcasts([memorial, masters, past], recent, "winter")).toEqual(
    [{ event: past, matches: [] }],
  );
  expect(
    searchBroadcasts([memorial], recent, "B90")[0]?.matches[0]?.index,
  ).toBe(0);
  const tournament = { ...memorial, name: "Tromsø Open" };
  expect(searchBroadcasts([tournament], [], "tromso")).toHaveLength(1);
  const pointed = { ...memorial, name: "كأس مُحَمَّد" };
  expect(searchBroadcasts([pointed], [], "محمد")).toHaveLength(1);
});

test("search finds a player whatever the order of the words, but takes an opening as written", () => {
  const games = [
    { ...match, white: "Yılmaz, Işıl" },
    { ...game, white: "Carlsen, Tom" },
  ];
  const { round } = memorial;
  const loaded = [{ eventId: memorial.id, round, snapshot: "A", games }];
  const found = (text: string) =>
    searchBroadcasts([memorial], loaded, text).flatMap(({ matches }) =>
      matches.map(({ game }) => game.white),
    );
  expect(found("isil yilmaz")).toEqual(["Yılmaz, Işıl"]);
  expect(found("t carlsen")).toEqual(["Carlsen, Tom"]);
  expect(found("french def")).toEqual(["Yılmaz, Işıl"]);
  expect(found("defense french")).toEqual([]);
});

test("a late result cannot replace another round or restart its refresh", async () => {
  vi.useFakeTimers();
  try {
    let finish = (_value: string) => {};
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const load = vi
      .fn()
      .mockResolvedValueOnce("First position")
      .mockReturnValueOnce(pending);
    const show = vi.fn();
    const stop = followBroadcast(load, show, vi.fn(), 30000);
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledWith("First position");
    await vi.advanceTimersByTimeAsync(30000);
    stop();
    finish("Previous round");
    await vi.advanceTimersByTimeAsync(60000);
    expect(show).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test("boards show players above and below each position and offer a book link only for the matching game", () => {
  const markup = renderToStaticMarkup(
    <PreviewBoard value={({ fen }) => <span>{fen}</span>}>
      <RoundBoards games={games} open={vi.fn()} save={vi.fn()} />
    </PreviewBoard>,
  );
  expect(markup).toMatch(/>Sadhwani<.*>initial<.*>Niemann</);
  expect(markup).toContain("15:26");
  expect(markup.match(/Your repertoire/g)).toHaveLength(1);
  expect(markup.match(/aria-label="Save game to database…"/g)).toHaveLength(2);
});

test("the first row holds Live, Past week and the search, and no title of its own", () => {
  const page = renderToStaticMarkup(<EventsPage app={{} as PageApp} />);
  const row = page.slice(0, page.indexOf("<section"));
  expect(
    [...row.matchAll(/aria-label="([^"]+)"/g)].map(([, name]) => name),
  ).toEqual(["Live", "Past week", "Event, player or opening"]);
  expect(row.replace(/<[^>]+>/g, "")).toBe("LivePast week");
});

test("search beyond the last ten rounds reaches new tournaments without fetching evicted games again", () => {
  const events = Array.from({ length: 15 }, (_, index) => ({
    ...memorial,
    id: String(index + 1),
    round: { ...memorial.round, id: String(index + 1) },
  }));
  const loaded = events.map((item) => ({
    eventId: item.id,
    round: item.round,
    snapshot: item.id,
    games: [],
  }));
  const first = loaded.slice(0, 10);
  expect(
    moreBroadcasts(events, first, undefined).map((item) => item.id),
  ).toEqual(["11", "12", "13"]);
  expect(
    moreBroadcasts(events, loaded.slice(3, 13), "13").map((item) => item.id),
  ).toEqual(["14", "15"]);
  expect(moreBroadcasts(events, loaded.slice(5, 15), "15")).toEqual([]);
});

test("the highest rated running game leads, and a finished or unrated one does not", () => {
  const rated = (white: string, whiteElo: string, blackElo: string) => ({
    ...game,
    white,
    whiteElo,
    blackElo,
  });
  const club = rated("Club", "1900", "1850");
  const top = rated("Top", "2780", "2701");
  const half = rated("Half", "2830", "");
  const over = { ...rated("Over", "2850", "2840"), result: "1-0" };
  expect(highestRated([club, half, over, top])).toBe(top);
  expect(highestRated([over])).toBeUndefined();
  expect(highestRated([rated("New", "", "")])?.white).toBe("New");
});

test("a game between people leads over a higher rated engine game", () => {
  const people = { ...game, whiteElo: "1900", blackElo: "1850" };
  const engines = {
    ...game,
    whiteElo: "3636",
    blackElo: "3631",
    engine: true,
  };
  const weaker = { ...engines, whiteElo: "3100" };
  expect(highestRated([engines, people])).toBe(people);
  expect(highestRated([people, engines])).toBe(people);
  expect(highestRated([weaker, engines])).toBe(engines);
  expect(highestRated([engines, { ...people, result: "1-0" }])).toBe(engines);
});
