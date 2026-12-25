import { afterEach, expect, test, vi } from "vitest";
import {
  analysisAddress,
  appAddress,
  chessComGame,
  lichessGame,
} from "./games";

const pgn = `[Event "Rated game"]
[Date "2026.02.03"]
[White "RookExample"]
[Black "CedarExample"]
[Result "1-0"]

1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0
`;
const found = {
  white: "RookExample",
  black: "CedarExample",
  result: "1-0",
  date: "2026.02.03",
  pgn,
};

/** Answers each address once and fails for every other request. */
function answer(answers: Record<string, () => Response>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (address) => {
    const response = answers[String(address)];
    if (!response) throw new TypeError(`No answer for ${address}`);
    return response();
  });
}

afterEach(() => vi.restoreAllMocks());

test("a Lichess game comes from its public export without the player's cookies", async () => {
  const request = answer({
    "https://lichess.org/game/export/abCD1234": () => new Response(pgn),
  });
  await expect(lichessGame("abCD1234")).resolves.toEqual(found);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });
});

test("a game that is still running or was aborted is refused", async () => {
  answer({
    "https://lichess.org/game/export/abCD1234": () =>
      new Response(pgn.replaceAll("1-0", "*")),
  });
  await expect(lichessGame("abCD1234")).rejects.toThrow(
    "This game has no result yet. Come back when it is over.",
  );
});

test("a variant is refused, and a standard game from a set position is not", async () => {
  let variant = "Atomic";
  answer({
    "https://lichess.org/game/export/abCD1234": () =>
      new Response(`[Variant "${variant}"]\n${pgn}`),
  });
  await expect(lichessGame("abCD1234")).rejects.toThrow(
    "Zobrist opens only standard chess games.",
  );
  variant = "From Position";
  await expect(lichessGame("abCD1234")).resolves.toMatchObject({
    white: "RookExample",
  });
});

test("a page without a game and a pause of the site have their own reasons", async () => {
  answer({});
  await expect(lichessGame("abCD1234")).rejects.toThrow(
    "Could not get a game from this page. Open a finished game and try again.",
  );
  answer({
    "https://lichess.org/game/export/abCD1234": () =>
      new Response("", { status: 429 }),
  });
  await expect(lichessGame("abCD1234")).rejects.toThrow(
    "Too many requests. Try again in a minute.",
  );
});

const player = "https://api.chess.com/pub/player/rookexample/games";
const uuid = "0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b";

function month(...numbers: number[]) {
  return () =>
    Response.json({
      games: numbers.map((number) => ({
        url: `https://www.chess.com/game/live/${number}`,
        uuid: number === 11 ? uuid : `other-${number}`,
        pgn: pgn.replace("Rated game", `Game ${number}`),
      })),
    });
}

function archives(...names: string[]) {
  return () =>
    Response.json({ archives: names.map((name) => `${player}/${name}`) });
}

test("without a game on the page, Chess.com gives the newest one", async () => {
  answer({
    [`${player}/archives`]: archives("2026/01", "2026/02"),
    [`${player}/2026/02`]: month(21, 22),
  });
  await expect(chessComGame("RookExample")).resolves.toMatchObject({
    white: "RookExample",
    pgn: expect.stringContaining('[Event "Game 22"]'),
  });
});

test("the Chess.com game of the page is found by number or UUID in the last three months", async () => {
  const request = answer({
    [`${player}/archives`]: archives(
      "2025/11",
      "2025/12",
      "2026/01",
      "2026/02",
    ),
    [`${player}/2025/12`]: month(11, 12),
    [`${player}/2026/01`]: month(13),
    [`${player}/2026/02`]: month(21, 22),
  });
  for (const id of ["11", "live/11", uuid, `live/${uuid}`])
    await expect(chessComGame("RookExample", id)).resolves.toMatchObject({
      pgn: expect.stringContaining('[Event "Game 11"]'),
    });
  request.mockClear();
  // 1 is the end of 11 and 21, but no game has this number.
  await expect(chessComGame("RookExample", "1")).rejects.toThrow(
    "This game is not among the latest games of RookExample. A game appears a few minutes after its end.",
  );
  expect(request).toHaveBeenCalledTimes(4);
});

test("a daily game is not mistaken for the live game with the same number", async () => {
  const game = (kind: string) => ({
    url: `https://www.chess.com/game/${kind}/42`,
    uuid: `${kind}-42`,
    pgn: pgn.replace("Rated game", kind),
  });
  answer({
    [`${player}/archives`]: archives("2026/02"),
    [`${player}/2026/02`]: () =>
      Response.json({ games: [game("live"), game("daily")] }),
  });
  for (const kind of ["live", "daily"])
    await expect(
      chessComGame("RookExample", `${kind}/42`),
    ).resolves.toMatchObject({
      pgn: expect.stringContaining(`[Event "${kind}"]`),
    });
});

test("an unknown player, a player without games and a failure are told apart", async () => {
  answer({
    [`${player}/archives`]: () => Response.json({}, { status: 404 }),
  });
  await expect(chessComGame("RookExample")).rejects.toThrow(
    "Chess.com knows no player “RookExample”.",
  );
  answer({ [`${player}/archives`]: archives() });
  await expect(chessComGame("RookExample")).rejects.toThrow(
    "RookExample has no finished games.",
  );
  answer({});
  await expect(chessComGame("RookExample")).rejects.toThrow(
    "Chess.com does not answer. Try again later.",
  );
});

test("the game goes behind the # of the address, which no server sees", () => {
  const address = new URL(
    analysisAddress({ ...found, white: "Rook & Co", pgn: "1. e4+ #1 *" }),
  );
  expect(address.origin + address.pathname + address.search).toBe(
    "https://zobrist.app/",
  );
  expect(
    Object.fromEntries(new URLSearchParams(address.hash.slice(1))),
  ).toEqual({ title: "Rook & Co vs CedarExample", pgn: "1. e4+ #1 *" });
});

test("the desktop app gets the address of the Lichess game, not the game", () => {
  expect(appAddress("abCD1234")).toBe(
    "zobrist://game?link=https%3A%2F%2Flichess.org%2FabCD1234",
  );
});
