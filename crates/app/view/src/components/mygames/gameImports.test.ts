import { beforeEach, expect, test, vi } from "vitest";
import {
  cancelChessComImport,
  chessComImport,
  chessComSource,
  downloadLichessGames,
  importChessComGames,
  importLichessGames,
  importReport,
  lichessDownload,
  lichessImport,
  openImported,
} from "./gameImports";

const ask = vi.hoisted(() => vi.fn());
vi.mock("../../ipc", () => ({
  ask,
  errorText: (error: Error) => error.message,
}));
const app = { tell: vi.fn() };
const path = "/data/Databases/Chess.com rookexample.zobrist";
const march = {
  type: "ImportChessComGames",
  name: "rookexample",
  month: "2026-03",
};
const startMarch = () => importChessComGames("rookexample", "2026-03", app);

/** An answer that the test gives later. */
function held() {
  let answer: (value: unknown) => void = () => {};
  let refuse: (reason: Error) => void = () => {};
  const promise = new Promise<unknown>((resolve, reject) => {
    answer = resolve;
    refuse = reject;
  });
  ask.mockReturnValueOnce(promise);
  return { answer, refuse };
}

beforeEach(() => {
  ask.mockReset();
  app.tell.mockReset();
});

test("the report names what was added, what was known and what was left out", () => {
  const rook = "/data/Lichess RookExample.zobrist";
  expect(importReport({ added: 2, skipped: 1, leftOut: 1, path: rook })).toBe(
    "Added 2 games to Lichess RookExample. Skipped 1 game already in the database. Left out 1 game that Zobrist could not read, such as a chess variant.",
  );
  expect(
    importReport({
      added: 1,
      skipped: 0,
      leftOut: 0,
      path: "C:\\data\\Lichess RookExample.zobrist",
    }),
  ).toBe("Added 1 game to Lichess RookExample.");
  expect(importReport({ added: 0, skipped: 3, leftOut: 0, path: rook })).toBe(
    "No new games. Skipped 3 games already in the database.",
  );
  expect(importReport({ added: 0, skipped: 0, leftOut: 0, path: rook })).toBe(
    "No new games.",
  );
});

test("saving a Chess.com username requests no games, and the next read waits for it", async () => {
  const save = { type: "SaveChessComSource", name: "RookExample" } as const;
  const saving = held();
  const saved = chessComSource.change(save);
  ask.mockResolvedValueOnce({ name: "rookexample" });
  const read = chessComSource.read();
  await new Promise((resolve) => setTimeout(resolve));
  expect(ask.mock.calls).toEqual([[save]]);
  saving.answer({ name: "rookexample" });
  expect(await saved).toBe("rookexample");
  expect(await read).toBe("rookexample");
  expect(ask.mock.calls).toEqual([[save], [{ type: "ChessComSource" }]]);
});

test("a refused change of the Chess.com username leaves the saved one readable", async () => {
  ask.mockRejectedValueOnce(new Error("Wait for the import."));
  await expect(
    chessComSource.change({
      type: "RemoveChessComSource",
      name: "rookexample",
    }),
  ).rejects.toThrow("Wait for the import.");
  ask.mockResolvedValueOnce({ name: "rookexample" });
  expect(await chessComSource.read()).toBe("rookexample");
});

test("a month is requested once, and a repeated import adds nothing", async () => {
  const first = held();
  const running = startMarch();
  await startMarch();
  expect(ask.mock.calls).toEqual([[march]]);
  expect(chessComImport.current()).toEqual({
    name: "rookexample",
    month: "2026-03",
    busy: true,
    cancelling: false,
    failed: false,
    message: "Importing games…",
  });
  first.answer({ added: 2, skipped: 0, leftOut: 0, path });
  await running;
  expect(chessComImport.current()).toMatchObject({
    busy: false,
    failed: false,
    message: "Added 2 games to Chess.com rookexample.",
  });
  expect(app.tell.mock.calls).toEqual([
    ["databaseWritten", { path }],
    ["libraryChanged", undefined],
  ]);

  app.tell.mockReset();
  ask.mockResolvedValueOnce({ added: 0, skipped: 2, leftOut: 0, path });
  await startMarch();
  expect(chessComImport.current()?.message).toBe(
    "No new games. Skipped 2 games already in the database.",
  );
  expect(app.tell.mock.calls).toEqual([["libraryChanged", undefined]]);
});

test("a failed import shows its reason, changes no page and can be started again", async () => {
  ask.mockRejectedValueOnce(new Error("Chess.com did not answer."));
  await startMarch();
  expect(chessComImport.current()).toMatchObject({
    month: "2026-03",
    busy: false,
    failed: true,
    message: "Chess.com did not answer.",
  });
  expect(app.tell).not.toHaveBeenCalled();
  ask.mockResolvedValueOnce({ added: 1, skipped: 0, leftOut: 0, path });
  await startMarch();
  expect(chessComImport.current()).toMatchObject({
    failed: false,
    message: "Added 1 game to Chess.com rookexample.",
  });
});

test("a cancelled import ends at once and its late answer replaces nothing", async () => {
  const pending = held();
  const running = startMarch();
  const cancellation = held();
  const cancelling = cancelChessComImport();
  await cancelChessComImport();
  expect(ask.mock.calls).toEqual([[march], [{ type: "CancelChessComImport" }]]);
  expect(chessComImport.current()).toMatchObject({
    busy: true,
    cancelling: true,
  });
  cancellation.answer({ cancelled: true });
  await cancelling;
  const cancelled = {
    busy: false,
    cancelling: false,
    failed: false,
    message: "Import cancelled. No games were added.",
  };
  expect(chessComImport.current()).toMatchObject(cancelled);
  pending.refuse(new Error("Import cancelled."));
  await running;
  expect(chessComImport.current()).toMatchObject(cancelled);
  expect(app.tell).not.toHaveBeenCalled();
});

test("a cancelled import is no failure when its refusal arrives first", async () => {
  const pending = held();
  const running = startMarch();
  const cancellation = held();
  const cancelling = cancelChessComImport();
  pending.refuse(new Error("Import cancelled."));
  await running;
  cancellation.answer({ cancelled: true });
  await cancelling;
  expect(chessComImport.current()).toMatchObject({
    busy: false,
    failed: false,
    message: "Import cancelled. No games were added.",
  });
});

test("an import that can no longer be cancelled goes on to its report", async () => {
  const pending = held();
  const running = startMarch();
  ask.mockResolvedValueOnce({ cancelled: false });
  await cancelChessComImport();
  expect(chessComImport.current()).toMatchObject({
    busy: true,
    cancelling: false,
    message: "Could not cancel. The import may already be finishing.",
  });
  pending.answer({ added: 2, skipped: 0, leftOut: 0, path });
  await running;
  expect(chessComImport.current()).toMatchObject({
    busy: false,
    message: "Added 2 games to Chess.com rookexample.",
  });
  await cancelChessComImport();
  expect(ask).toHaveBeenCalledTimes(2);
});

test("a Lichess download asks for a PGN file first and tells who shows that file", async () => {
  const download = () =>
    downloadLichessGames("RookExample", "2026-01-01", "2026-01-31", app);
  ask.mockResolvedValueOnce({ path: null });
  await download();
  expect(ask.mock.calls).toEqual([
    [{ type: "PickPgnPath", choice: "File", folder: null }],
  ]);
  expect(lichessDownload.current()).toBeNull();

  ask
    .mockResolvedValueOnce({ path: "/games/study.pgn" })
    .mockResolvedValueOnce({ added: 2, file: "study.pgn", warning: null });
  await download();
  expect(ask.mock.lastCall).toEqual([
    {
      type: "DownloadLichessGames",
      name: "RookExample",
      from: "2026-01-01",
      to: "2026-01-31",
      path: "/games/study.pgn",
    },
  ]);
  expect(lichessDownload.current()).toEqual({
    name: "RookExample",
    busy: false,
    failed: false,
    message: "Added 2 games to study.pgn.",
  });
  expect(app.tell.mock.calls).toEqual([
    ["gamesWritten", { path: "/games/study.pgn" }],
  ]);
});

test("a Lichess import runs once and leads to its database only when it holds games", async () => {
  const rook = "/data/Databases/Lichess RookExample.zobrist";
  const start = () =>
    importLichessGames("RookExample", "2026-03-01", "2026-03-03", app);
  const first = held();
  const running = start();
  await start();
  expect(ask.mock.calls).toEqual([
    [
      {
        type: "ImportLichessGames",
        name: "RookExample",
        from: "2026-03-01",
        to: "2026-03-03",
      },
    ],
  ]);
  first.answer({ added: 0, skipped: 0, leftOut: 0, path: rook });
  await running;
  expect(lichessImport.current()).toEqual({
    name: "RookExample",
    busy: false,
    failed: false,
    message: "No new games.",
  });

  ask.mockResolvedValueOnce({ added: 0, skipped: 3, leftOut: 0, path: rook });
  await start();
  expect(lichessImport.current()?.path).toBe(rook);
  app.tell.mockReset();
  openImported(rook, app);
  expect(app.tell.mock.calls).toEqual([
    [
      "openDatabase",
      { path: rook, title: "Lichess RookExample", background: false },
    ],
  ]);
});
