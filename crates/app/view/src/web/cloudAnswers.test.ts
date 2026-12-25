import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DesktopRequest } from "../generated/DesktopRequest";
import { answerWhileSignedIn } from "./answers";
import { client } from "./api";
import { cloudAnswers } from "./cloudAnswers";
import { type Games, openGames } from "./games";
import { invoke } from "./invoke";
import program from "./rust/zobrist_browser_bg.wasm?url&inline";

type Rust = typeof import("./rust/zobrist_browser");

// The browser fetches the program from the server. The test gives it the same file.
vi.mock("./rust/zobrist_browser", async (original) => {
  const rust = await original<Rust>();
  const file = await fetch(program);
  const module = await WebAssembly.compile(await file.arrayBuffer());
  return { ...rust, default: async () => rust.initSync({ module }) };
});

const start = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const afterE4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";

const club = { id: "club", name: "Club games" };
const archive = { id: "archive", name: "Archive", description: "Many games" };
const me = { id: "ada", state: "active", collections: [club, archive] };
const row = {
  number: 7,
  white: "Ada",
  black: "Bo",
  result: "1-0",
  event: "Club",
  year: 2020,
  ply: 4,
};
const counts = { games: 201, white: 100, draws: 1, black: 100 };
const matches = {
  fen: start,
  total: 201,
  moves: [{ san: "e4", fen: afterE4, ...counts }],
  games: [row],
};
// The knights go back, so this game reaches the starting position again.
const knights = "1. Nf3 Nf6 2. Ng1 Ng8 3. e4 *";
const listed = { ...row, pgn: knights, positions: [] };
const pawn = "8/4P3/8/8/8/8/k7/4K3 w - - 0 1";

const fetched = vi.fn<(path: string, options: RequestInit) => unknown>();
const expired = vi.fn();
const searched = vi.fn();
let games: Games;
let signOut: () => void;
let signedOut: AbortController;

function reply(body: unknown, status = 200) {
  fetched.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
}
/** An answer that comes when the test says so. */
function later() {
  let resolve: (response: Response) => void = () => {};
  fetched.mockReturnValueOnce(
    new Promise<Response>((settle) => {
      resolve = settle;
    }),
  );
  return (body: unknown) => resolve(new Response(JSON.stringify(body)));
}
const paths = () => fetched.mock.calls.map(([path]) => path);
const ask = (request: DesktopRequest) => invoke("answer", { request });
const connect = () => ask({ type: "ConnectCloud" });
const search = (more = {}) =>
  ask({
    type: "SearchCloudPosition",
    game: 1,
    revision: 0,
    collection: "club",
    page: 1,
    ...more,
  });
const prepare = (more = {}) =>
  ask({
    type: "PrepareCloudGame",
    game: 1,
    revision: 0,
    collection: "club",
    number: 7,
    ply: 4,
    ...more,
  });
/** Moves the board on from the starting position. */
const playE4 = () =>
  games.answers.PlayMove({
    type: "PlayMove",
    game: 1,
    from: "e2",
    to: "e4",
    promotion: null,
  });
const accept = (ticket: number) => ask({ type: "AcceptCloudGame", ticket });
const refused = (type: string, refusal: string) => ({
  type,
  answer: { type: "Refused", refusal },
});

beforeEach(async () => {
  games = await openGames(vi.fn());
  games.answers.NewGame({ type: "NewGame" });
  vi.stubGlobal("fetch", fetched);
  signedOut = new AbortController();
  signOut = answerWhileSignedIn(
    cloudAnswers({
      api: client("secret", expired),
      boards: games,
      signedOut: signedOut.signal,
      searched,
    }),
  );
  reply(me);
  await connect();
  fetched.mockClear();
});

afterEach(() => {
  signOut();
  games.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

test("connecting lists the collections of the account and sends no position", async () => {
  reply(me);
  expect(await connect()).toEqual({
    type: "ConnectCloud",
    answer: { type: "Connected", collections: [club, archive] },
  });
  expect(paths()).toEqual(["/api/me"]);
});

test("a search shows the moves with their squares and one page of games", async () => {
  games.openCopy({
    pgn: `[SetUp "1"]\n[FEN "${pawn}"]\n\n*`,
    place: [],
  });
  reply({
    ...matches,
    moves: [
      { san: "Kd1", fen: start, ...counts },
      { san: "--", fen: start, ...counts },
      { san: "e8=N", fen: start, ...counts },
    ],
  });
  expect(await search({ game: 2, page: 2 })).toEqual({
    type: "SearchCloudPosition",
    answer: {
      type: "Found",
      total: 201,
      page: 2,
      pages: 3,
      moves: [
        { san: "Kd1", play: { from: "e1", to: "d1", promotion: null }, counts },
        {
          san: "e8=N",
          play: { from: "e7", to: "e8", promotion: "knight" },
          counts,
        },
      ],
      games: [row],
    },
  });
  expect(paths()).toEqual([
    `/api/collections/club/position?${new URLSearchParams({ page: "2", fen: pawn })}`,
  ]);
});

test("a position without games still has one page", async () => {
  reply({ ...matches, total: 0, moves: [], games: [] });
  expect(await search()).toMatchObject({
    answer: { type: "Found", total: 0, page: 1, pages: 1 },
  });
});

test("a search of a board that has closed or moved on is not sent", async () => {
  expect(await search({ revision: 1 })).toEqual(
    refused("SearchCloudPosition", "Changed"),
  );
  expect(await search({ game: 2 })).toEqual(
    refused("SearchCloudPosition", "Changed"),
  );
  expect(fetched).not.toHaveBeenCalled();
});

test("an answer for a board that moved on meanwhile is refused", async () => {
  const answer = later();
  const waiting = search();
  playE4();
  answer(matches);
  expect(await waiting).toEqual(refused("SearchCloudPosition", "Changed"));
  expect(searched).not.toHaveBeenCalled();
});

test("the log hears of a search once for each game and collection", async () => {
  games.answers.NewGame({ type: "NewGame" });
  const answers = [
    [{}, 201],
    [{ page: 2 }, 201],
    [{ game: 2 }, 0],
    // A split view asks for both boards in turn, and that starts no new search.
    [{}, 201],
    [{ collection: "archive" }, 201],
  ] as const;
  for (const [more, total] of answers) {
    reply({ ...matches, total });
    await search(more);
  }
  playE4();
  reply({ ...matches, moves: [] });
  expect(await search({ revision: 1 })).toMatchObject({
    answer: { type: "Found" },
  });
  const { searchParams } = new URL(paths().at(-1) ?? "", "https://zobrist.app");
  expect(searchParams.get("fen")).toBe(afterE4);
  expect(searched.mock.calls).toEqual([[true], [false], [true]]);
});

test("a collection that the account does not list is never asked", async () => {
  expect(await search({ collection: "secret" })).toEqual(
    refused("SearchCloudPosition", "CollectionMissing"),
  );
  expect(await prepare({ collection: "secret" })).toEqual(
    refused("PrepareCloudGame", "CollectionMissing"),
  );
  expect(fetched).not.toHaveBeenCalled();
});

test("a collection that the server no longer grants is left out until the next connection", async () => {
  reply({ error: "Collection not found." }, 404);
  const missing = refused("SearchCloudPosition", "CollectionMissing");
  expect(await search()).toEqual(missing);
  expect(await search()).toEqual(missing);
  expect(fetched).toHaveBeenCalledOnce();
  reply(matches);
  expect(await search({ collection: "archive" })).toMatchObject({
    answer: { type: "Found" },
  });
  reply(me);
  await connect();
  reply(matches);
  expect(await search()).toMatchObject({ answer: { type: "Found" } });
});

test.each([
  [1, "Failed"],
  [2, "PageMissing"],
])("a refused page %i reads as %s", async (page, refusal) => {
  reply({ error: "Page out of range." }, 400);
  expect(await search({ page })).toEqual(
    refused("SearchCloudPosition", refusal),
  );
});

test("a lost connection reads as offline and a broken server as failed", async () => {
  fetched.mockRejectedValueOnce(new TypeError("https://private-host.invalid"));
  expect(await search()).toEqual(refused("SearchCloudPosition", "Offline"));
  reply({ error: "Cannot read collection." }, 500);
  expect(await search()).toEqual(refused("SearchCloudPosition", "Failed"));
  fetched.mockResolvedValueOnce(new Response("<h1>Bad gateway</h1>"));
  expect(await search()).toEqual(refused("SearchCloudPosition", "Failed"));
  reply({ ...matches, moves: [{ san: "Ke2", fen: start, ...counts }] });
  expect(await search()).toEqual(refused("SearchCloudPosition", "Failed"));
});

test("one search runs at a time, and one for a position that has gone is never sent", async () => {
  const first = later();
  const running = search();
  const waiting = search({ page: 2 });
  await vi.waitFor(() => expect(fetched).toHaveBeenCalledOnce());
  playE4();
  const latest = search({ revision: 1 });
  reply(matches);
  first(matches);
  expect(await running).toEqual(refused("SearchCloudPosition", "Changed"));
  expect(await waiting).toEqual(refused("SearchCloudPosition", "Changed"));
  await latest;
  expect(fetched).toHaveBeenCalledTimes(2);
  expect(paths()[1]).toContain(
    new URLSearchParams({ fen: afterE4 }).toString(),
  );
});

test("a sign-out ends the running search", async () => {
  fetched.mockImplementationOnce(
    (_, { signal }) =>
      new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason)),
      ),
  );
  const running = search();
  await vi.waitFor(() => expect(fetched).toHaveBeenCalledOnce());
  signedOut.abort();
  expect(await running).toEqual(refused("SearchCloudPosition", "Offline"));
});

test("an ended session signs the player out and asks nothing more", async () => {
  reply({ error: "Unauthorized" }, 401);
  expect(await search()).toEqual(refused("SearchCloudPosition", "Expired"));
  expect(expired).toHaveBeenCalledOnce();
  expect(await search()).toEqual(refused("SearchCloudPosition", "Expired"));
  expect(await prepare()).toEqual(refused("PrepareCloudGame", "Expired"));
  expect(fetched).toHaveBeenCalledOnce();
});

test.each([
  ["waiting", "Waiting"],
  ["blocked", "Blocked"],
])("a %s account lists nothing", async (state, refusal) => {
  reply({ ...me, state });
  expect(await connect()).toEqual(refused("ConnectCloud", refusal));
  expect(await search()).toEqual(refused("SearchCloudPosition", "Expired"));
});

test("a listed game opens as a copy at the matching position", async () => {
  reply(listed);
  expect(await prepare()).toEqual({
    type: "PrepareCloudGame",
    answer: { type: "Ready", ticket: 1 },
  });
  expect(paths()).toEqual(["/api/collections/club/games/7"]);
  expect(games.numbers()).toEqual([1]);
  expect(await accept(1)).toMatchObject({
    type: "AcceptCloudGame",
    answer: {
      type: "Opened",
      game: 2,
      picture: {
        place: [0, 0, 0, 0],
        hasNextMove: true,
        file: null,
        unsaved: false,
        canSaveCopy: true,
      },
    },
  });
  // A second click on the same answer opens nothing.
  expect(await accept(1)).toEqual(refused("AcceptCloudGame", "Changed"));
  expect(games.numbers()).toEqual([1, 2]);
});

test("an earlier game cannot open after a later one", async () => {
  const first = later();
  const earlier = prepare();
  reply({ ...listed, pgn: "1. d4 *" });
  expect(await prepare({ number: 8, ply: 0 })).toMatchObject({
    answer: { ticket: 2 },
  });
  first(listed);
  expect(await earlier).toEqual(refused("PrepareCloudGame", "Changed"));
  expect(await accept(1)).toEqual(refused("AcceptCloudGame", "Changed"));
  expect(await accept(2)).toMatchObject({ answer: { type: "Opened" } });
  expect(games.text(2)?.pgn).toContain("1. d4 *");
});

test("a prepared game does not open once the board moved on", async () => {
  reply(listed);
  await prepare();
  playE4();
  expect(await accept(1)).toEqual(refused("AcceptCloudGame", "Changed"));
  expect(games.numbers()).toEqual([1]);
});

test("a game that is gone, elsewhere or unreadable says why", async () => {
  reply({ error: "Game not found." }, 404);
  expect(await prepare()).toEqual(refused("PrepareCloudGame", "GameMissing"));
  reply(listed);
  expect(await prepare({ ply: 3 })).toEqual(
    refused("PrepareCloudGame", "Mismatch"),
  );
  reply({ ...listed, pgn: "1. Ke2 *" });
  expect(await prepare()).toEqual(refused("PrepareCloudGame", "Failed"));
  reply({ error: "Collection not found." }, 404);
  expect(await prepare()).toEqual(
    refused("PrepareCloudGame", "CollectionMissing"),
  );
});

test("the credit opens its page beside the app", async () => {
  const open = vi.fn();
  vi.stubGlobal("window", { open });
  expect(await ask({ type: "OpenCloudCredit", link: "license" })).toEqual({
    type: "OpenCloudCredit",
    opened: true,
  });
  expect(open).toHaveBeenCalledExactlyOnceWith(
    "https://creativecommons.org/licenses/by-nc/4.0/",
    "_blank",
    "noopener,noreferrer",
  );
});
