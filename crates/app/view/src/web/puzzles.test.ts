import { expect, test, vi } from "vitest";
import type { DesktopRequest } from "../generated/DesktopRequest";
import type { Response } from "../generated/Response";
import { answer } from "./answers";
import { ApiError, type OfferedPuzzles } from "./api";
import { openGames } from "./games";
import {
  browserFiles,
  hashOf,
  type PackageFiles,
  puzzleAnswers,
} from "./puzzles";
import program from "./rust/zobrist_browser_bg.wasm?url&inline";

type Rust = typeof import("./rust/zobrist_browser");

// The browser fetches the program from the server. The test gives it the same file.
vi.mock("./rust/zobrist_browser", async (original) => {
  const rust = await original<Rust>();
  const file = await fetch(program);
  const module = await WebAssembly.compile(await file.arrayBuffer());
  return { ...rust, default: async () => rust.initSync({ module }) };
});

/** White takes the back rank in two moves, after a move of Black. */
const puzzle = (id: string, rating: number) => `[Event "Lichess puzzle"]
[Site "https://lichess.org/training/${id}"]
[Result "*"]
[SetUp "1"]
[FEN "6k1/3r1ppp/8/8/8/8/r4PPP/1R4K1 b - - 0 29"]
[PuzzleRating "${rating}"]
[PuzzleDeviation "76"]

29... Raa7 30. Rb8+ Rd8 31. Rxd8# *

`;

/** A Zstandard frame that holds the text as it is. */
function frame(text: string) {
  const content = new TextEncoder().encode(text);
  const bytes = new Uint8Array(12 + content.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0xfd2fb528, true);
  view.setUint8(4, 0xa0);
  view.setUint32(5, content.length, true);
  const lastBlock = 1;
  const block = (content.length << 3) | lastBlock;
  view.setUint16(9, block & 0xffff, true);
  view.setUint8(11, block >> 16);
  bytes.set(content, 12);
  return bytes.buffer;
}

async function offer(id: string, text: string, version = 1) {
  const file = frame(text);
  const offered: OfferedPuzzles = {
    formatVersion: version,
    id,
    minRating: 1500,
    maxRating: 1999,
    part: 1,
    puzzles: 2,
    bytes: file.byteLength,
    sha256: await hashOf(file),
  };
  return { offered, file };
}
const middle = await offer(
  "1500-1999-1",
  puzzle("00008", 1866) + puzzle("0000D", 1902),
);

async function setUp(served = [middle], denied = false) {
  const kept = new Map<string, ArrayBuffer>();
  const files: PackageFiles = {
    names: async () => [...kept.keys()],
    read: async (sha256) => kept.get(sha256),
    write: async (sha256, bytes) => void kept.set(sha256, bytes),
    remove: async (sha256) => void kept.delete(sha256),
  };
  const api = {
    puzzlePackages: vi.fn(async () => ({
      packages: served.map(({ offered }) => offered),
    })),
    puzzlePackage: vi.fn(
      async (
        sha256: string,
        received: (bytes: number) => void,
        _signal: AbortSignal,
      ) => {
        const found = served.find(({ offered }) => offered.sha256 === sha256);
        if (!found) throw new ApiError(404, "Not found.");
        received(found.file.byteLength);
        return found.file;
      },
    ),
  };
  const games = await openGames(vi.fn());
  const rust = await import("./rust/zobrist_browser");
  /** What the browser keeps, with a result that lost its end. */
  const results: Record<string, string> = {
    "zobrist.training.ada.AAAAAAAAAAAAAAAA": '{"version":1,',
  };
  const storage = new Proxy(results, {
    get: (kept, name) =>
      name === "getItem"
        ? (key: string) => kept[key] ?? null
        : (key: string, value: string) => {
            kept[key] = value;
          },
  }) as unknown as Storage;
  vi.stubGlobal("window", {
    get localStorage() {
      if (denied) throw new Error("The operation is insecure.");
      return storage;
    },
  });
  const { answers, leave } = puzzleAnswers(api, "ada", rust, games, files);
  const ask = <Asked extends DesktopRequest>(request: Asked) =>
    answer({ ...games.answers, ...answers }, request) as Promise<
      Extract<Response, { type: Asked["type"] }>
    >;
  return { ask, api, kept, results, leave };
}

const { id } = middle.offered;
const downloaded = { type: "DownloadPuzzlePackage", downloaded: true };

test("a downloaded package is solved, and the browser keeps its first try", async () => {
  const { ask, results } = await setUp();
  const listed = {
    id,
    minRating: 1500,
    maxRating: 1999,
    part: 1,
    puzzles: 2,
    bytes: middle.offered.bytes,
  };
  expect(await ask({ type: "ListPuzzlePackages" })).toEqual({
    type: "ListPuzzlePackages",
    packages: [{ ...listed, downloaded: false }],
  });
  expect(await ask({ type: "DownloadPuzzlePackage", id })).toEqual(downloaded);
  expect((await ask({ type: "ListPuzzlePackages" })).packages).toEqual([
    { ...listed, downloaded: true },
  ]);
  const { puzzles } = await ask({
    type: "ListPackagePuzzles",
    id,
    from: 1,
    all: false,
  });
  expect(puzzles.map(({ number, rating }) => [number, rating])).toEqual([
    [1, 1866],
    [2, 1902],
  ]);

  const check = { from: "b1", to: "b8", promotion: null };
  const mate = { from: "b8", to: "d8", promotion: null };
  const question = { type: "AnswerPackagePuzzle", id, number: 1 } as const;
  const reply = await ask({
    ...question,
    found: [],
    played: check,
    missed: false,
  });
  expect(reply.answer).toMatchObject({ type: "Reply", notation: "30. Rb8+" });
  expect(Object.keys(results)).toHaveLength(1);
  const end = await ask({
    ...question,
    found: [check],
    played: mate,
    missed: false,
  });
  expect(end.answer).toMatchObject({
    type: "Solved",
    solution: "30. Rb8+ Rd8 31. Rxd8#",
  });
  expect(JSON.parse(Object.values(results)[1] ?? "")).toEqual({
    version: 1,
    type: "puzzle",
    position: "6k1/r2r1ppp/8/8/8/8/5PPP/1R4K1 w - -",
    at: expect.any(Number),
    solved: true,
    lichess: { id: "00008", rating: 1866, deviation: 76 },
  });
  const left = await ask({
    type: "ListPackagePuzzles",
    id,
    from: 1,
    all: false,
  });
  expect(left.known).toBe(1);
  expect(left.puzzles.map(({ number }) => number)).toEqual([2]);
});

test("a browser that denies its storage counts the results until the page is closed", async () => {
  const { ask } = await setUp([middle], true);
  await ask({ type: "DownloadPuzzlePackage", id });
  await ask({
    type: "AnswerPackagePuzzle",
    id,
    number: 1,
    found: [{ from: "b1", to: "b8", promotion: null }],
    played: { from: "b8", to: "d8", promotion: null },
    missed: false,
  });
  const left = await ask({
    type: "ListPackagePuzzles",
    id,
    from: 1,
    all: false,
  });
  expect(left.known).toBe(1);
});

test("a puzzle opens on a board after the move of the opponent", async () => {
  const { ask } = await setUp();
  await ask({ type: "DownloadPuzzlePackage", id });
  const { answer } = await ask({ type: "OpenPackagePuzzle", id, number: 2 });
  expect(answer).toMatchObject({
    type: "Game",
    picture: {
      place: [0],
      fen: "6k1/r2r1ppp/8/8/8/8/5PPP/1R4K1 w - - 1 30",
      unsaved: false,
    },
  });
});

test("a damaged download is refused and not kept", async () => {
  const { ask, api, kept } = await setUp();
  api.puzzlePackage.mockResolvedValueOnce(new ArrayBuffer(8));
  await expect(ask({ type: "DownloadPuzzlePackage", id })).rejects.toThrow(
    "The package arrived damaged. Download it again.",
  );
  expect(kept.size).toBe(0);
  expect(await ask({ type: "DownloadPuzzlePackage", id })).toEqual(downloaded);
});

test("a stored package that lost bytes asks for a new download", async () => {
  const { ask, kept } = await setUp();
  await ask({ type: "DownloadPuzzlePackage", id });
  kept.set(middle.offered.sha256, new ArrayBuffer(8));
  await expect(ask({ type: "OpenPuzzlePackage", id })).rejects.toThrow(
    "This package is no longer complete. Download it again.",
  );
  expect((await ask({ type: "ListPuzzlePackages" })).packages).toMatchObject([
    { downloaded: false },
  ]);
});

test("a cancelled download keeps nothing", async () => {
  const { ask, api, kept } = await setUp();
  api.puzzlePackage.mockImplementationOnce(
    (_, received, signal) =>
      new Promise((_, refuse) => {
        received(7);
        signal.addEventListener("abort", () => refuse(signal.reason));
      }),
  );
  const answer = ask({ type: "DownloadPuzzlePackage", id });
  await vi.waitFor(async () =>
    expect(await ask({ type: "PollPuzzleDownload" })).toEqual({
      type: "PollPuzzleDownload",
      download: { id, received: 7 },
    }),
  );
  await expect(ask({ type: "DownloadPuzzlePackage", id })).rejects.toThrow(
    "Another package is on its way.",
  );
  await ask({ type: "CancelPuzzleDownload" });
  expect(await answer).toEqual({
    type: "DownloadPuzzlePackage",
    downloaded: false,
  });
  expect(kept.size).toBe(0);
  expect(await ask({ type: "PollPuzzleDownload" })).toMatchObject({
    download: null,
  });
});

test("a new version replaces the package that it had", async () => {
  const served = [middle];
  const { ask, kept } = await setUp(served);
  await ask({ type: "DownloadPuzzlePackage", id });
  const newer = await offer(id, puzzle("00008", 1870));
  served[0] = newer;
  const next = await setUp(served);
  next.kept.set(middle.offered.sha256, middle.file);
  expect(
    (await next.ask({ type: "ListPuzzlePackages" })).packages,
  ).toMatchObject([{ id, downloaded: false }]);
  expect(next.kept.size).toBe(0);
  // This page still has the old list, and the server no longer has the file.
  kept.clear();
  await expect(ask({ type: "DownloadPuzzlePackage", id })).rejects.toThrow();
  expect(await ask({ type: "DownloadPuzzlePackage", id })).toEqual(downloaded);
  expect([...kept.keys()]).toEqual([newer.offered.sha256]);
});

test("a server without packages offers none, and a later format is left out", async () => {
  const { ask, api } = await setUp([
    await offer("0-999-1", puzzle("00008", 900), 2),
  ]);
  expect((await ask({ type: "ListPuzzlePackages" })).packages).toEqual([]);
  const without = await setUp();
  without.api.puzzlePackages.mockRejectedValue(new ApiError(404, "Not found."));
  expect((await without.ask({ type: "ListPuzzlePackages" })).packages).toEqual(
    [],
  );
  expect(api.puzzlePackages).toHaveBeenCalledTimes(1);
});

test("a removed package is gone", async () => {
  const { ask, kept } = await setUp();
  await ask({ type: "DownloadPuzzlePackage", id });
  await ask({ type: "OpenPuzzlePackage", id });
  await ask({ type: "RemovePuzzlePackage", id });
  expect(kept.size).toBe(0);
  await expect(ask({ type: "OpenPuzzlePackage", id })).rejects.toThrow();
});

test("leaving stops a download that is on its way", async () => {
  const { ask, api, kept, leave } = await setUp();
  api.puzzlePackage.mockImplementationOnce(
    (_, _received, signal) =>
      new Promise((_, refuse) => {
        signal.addEventListener("abort", () => refuse(signal.reason));
      }),
  );
  const answer = ask({ type: "DownloadPuzzlePackage", id });
  await vi.waitFor(() => expect(api.puzzlePackage).toHaveBeenCalled());
  leave();
  expect((await answer).downloaded).toBe(false);
  expect(kept.size).toBe(0);
});

test("without storage a package lasts until the page is closed", async () => {
  // Node has no `caches`, like a browser that does not trust the page.
  const files = browserFiles();
  await files.write("a", new ArrayBuffer(8));
  expect(await files.names()).toEqual(["a"]);
  expect((await files.read("a"))?.byteLength).toBe(8);
  await files.remove("a");
  expect(await files.names()).toEqual([]);
});
