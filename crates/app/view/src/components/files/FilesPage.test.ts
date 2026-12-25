import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { Answered, type PageApp } from "../../component";
import type { GamePicture } from "../../generated/GamePicture";
import type { Response } from "../../generated/Response";
import { ask } from "../../ipc";
import { FileConfirmation } from "./EarlierStates";
import {
  collectionEntries,
  openGame,
  openListed,
  openPgnPath,
  readFileAgain,
} from "./FilesPage";
import { firstView, gamesInView } from "./GameList";
import { files } from "./index";

vi.mock("../../ipc", () => ({
  ask: vi.fn(),
  errorText: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
}));

const app = {
  openDocument: vi.fn(),
  closeDocument: vi.fn(),
  renameDocument: vi.fn(),
  followSelection: vi.fn(() => (): boolean => true),
  showPage: vi.fn(),
  openOnBoard: vi.fn(),
  tell: vi.fn(),
} satisfies PageApp;

const renderPage = (documentPath?: string) =>
  renderToStaticMarkup(
    createElement(files.page.view, {
      app,
      ...(documentPath && { documentPath }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(ask).mockReset();
});

test("a prepared restore waits for its own file tab before asking for confirmation", () => {
  const confirmation = (active: boolean) =>
    renderToStaticMarkup(
      createElement(FileConfirmation, {
        active,
        question: "Restore State 3?",
        action: "Restore",
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
  expect(confirmation(false)).toBe("");
  expect(confirmation(true)).toContain("Restore State 3?");
});

// Files hands a picture on and reads none of its fields.
const picture = {
  fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
} as GamePicture;
const pictureAfterE4 = {
  fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
} as GamePicture;

test("cancelling the folder picker leaves the page and its selection in place", async () => {
  vi.mocked(ask).mockResolvedValueOnce({ type: "PickPgnPath", path: null });
  await openPgnPath("Folder", app);
  expect(app.openDocument).not.toHaveBeenCalled();
  expect(app.showPage).not.toHaveBeenCalled();
  expect(vi.mocked(ask).mock.calls).toEqual([
    [{ type: "PickPgnPath", choice: "Folder", folder: null }],
  ]);
});

test("a fresh Files view starts collapsed after another view opens a folder", async () => {
  const entry = { kind: "Folder", name: "Club", path: "/Club" } as const;
  const child = {
    kind: "File",
    name: "Open.pgn",
    path: "/Club/Open.pgn",
  } as const;
  vi.mocked(ask)
    .mockResolvedValueOnce({ type: "PickPgnPath", path: entry.path })
    .mockResolvedValueOnce({
      type: "AddPgnPath",
      answer: {
        type: "Folder",
        entry,
        entries: [entry],
        children: [child],
      },
    })
    .mockResolvedValueOnce({
      type: "GetFileCollection",
      collection: { type: "Ready", entries: [entry] },
    });
  await openPgnPath("Folder", app);
  expect(renderPage()).toContain("Club");
  expect(renderPage()).not.toContain("Open.pgn");
});

test("opening a PGN row in the background leaves the game list in front", async () => {
  vi.mocked(ask).mockResolvedValueOnce({
    type: "OpenGame",
    answer: { type: "Game", game: 12, picture },
  });
  await openGame("/league.pgn", 107, app.openOnBoard, true);
  expect(vi.mocked(ask).mock.calls).toEqual([
    [{ type: "OpenGame", path: "/league.pgn", number: 107 }],
  ]);
  expect(app.openOnBoard.mock.calls).toEqual([
    [{ game: 12, picture, background: true }],
  ]);
});

test("a game of a file goes on a board, also a game that is open already", async () => {
  const openOnBoard = vi.fn();
  vi.mocked(ask).mockResolvedValueOnce({
    type: "OpenGame",
    answer: { type: "Game", game: 7, picture: pictureAfterE4 },
  });

  expect(await openGame("/games/club.pgn", 2, openOnBoard)).toBe(true);

  expect(vi.mocked(ask).mock.calls).toEqual([
    [{ type: "OpenGame", path: "/games/club.pgn", number: 2 }],
  ]);
  expect(openOnBoard.mock.calls).toEqual([
    [{ game: 7, picture: pictureAfterE4 }],
  ]);

  // Rust answers with the open game that exists.
  vi.mocked(ask).mockResolvedValueOnce({
    type: "OpenGame",
    answer: { type: "Game", game: 3, picture },
  });
  expect(await openGame("/games/club.pgn", 1, openOnBoard)).toBe(true);
  expect(openOnBoard.mock.calls).toEqual([
    [{ game: 7, picture: pictureAfterE4 }],
    [{ game: 3, picture }],
  ]);
});

test("a game that Rust does not open goes on no board", async () => {
  const openOnBoard = vi.fn();
  vi.mocked(ask).mockResolvedValueOnce({
    type: "OpenGame",
    answer: { type: "Refusal", reason: "noSuchGame", system: null },
  });

  expect(await openGame("/games/club.pgn", 9, openOnBoard)).toBe(false);
  expect(openOnBoard).not.toHaveBeenCalled();
});

const games = [
  {
    number: 1,
    white: "Ada",
    black: "Bo",
    date: "2025.02.01",
    event: "Club 10",
    result: "1-0",
  },
  {
    number: 2,
    white: "Bo",
    black: "Ada",
    date: "2024.01.01",
    event: "Club 2",
    result: "0-1",
  },
  {
    number: 3,
    white: "Leo",
    black: "Ada",
    date: "2024.01.01",
    event: "Open",
    result: "1/2-1/2",
  },
];

test("the unified picker and a listed PGN open independent documents, refreshed by path", async () => {
  const first = {
    kind: "File",
    name: "First.pgn",
    path: "/games/First.pgn",
  } as const;
  const next = {
    kind: "File",
    name: "Next.pgn",
    path: "/games/Next.pgn",
  } as const;
  vi.mocked(ask)
    .mockResolvedValueOnce({
      type: "AddPgnPath",
      answer: {
        type: "File",
        entry: first,
        entries: [first, next],
        parent: null,
        file: { path: first.path, rows: games, problems: 0 },
      },
    })
    .mockResolvedValueOnce({
      type: "GetFileCollection",
      collection: { type: "Ready", entries: [first, next] },
    });
  await files.page.openPgn(first.path, app);
  expect(vi.mocked(ask).mock.calls[0]).toEqual([
    { type: "AddPgnPath", choice: "File", path: first.path, folder: null },
  ]);
  vi.mocked(ask).mockResolvedValueOnce({
    type: "OpenListedPgnFile",
    answer: { type: "File", path: next.path, rows: [], problems: 0 },
  });
  await openListed(next, app, true);
  expect(app.openDocument.mock.calls).toEqual([
    [first.path, "First.pgn", false],
    [next.path, "Next.pgn", true],
  ]);
  expect(renderPage()).toContain("First.pgn");
  expect(renderPage()).toContain("Next.pgn");
  expect(renderPage()).not.toContain("PGN games");
  expect(renderPage()).not.toContain("Search files");
  expect(renderPage(first.path)).toContain("Club 10");
  expect(renderPage(next.path)).toContain("This PGN is empty");
  vi.mocked(ask).mockResolvedValueOnce({
    type: "OpenPgnFile",
    answer: {
      type: "File",
      path: next.path,
      rows: games.slice(2),
      problems: 0,
    },
  });
  await readFileAgain(next.path);
  expect(vi.mocked(ask).mock.calls.at(-1)).toEqual([
    { type: "OpenPgnFile", path: next.path },
  ]);
  expect(renderPage(next.path)).toContain("Leo");
  expect(renderPage(next.path)).not.toContain("Club 10");
  expect(renderPage(first.path)).toContain("Club 10");
});

test("games match a player on either side, event and date together, keeping PGN numbers", () => {
  const view = { ...firstView, search: "  ADA   2024 " };
  expect(gamesInView(games, view).map((row) => row.number)).toEqual([2, 3]);
  expect(gamesInView(games, { ...view, result: "0-1" })).toEqual([games[1]]);
  expect(gamesInView(games, { ...view, search: "club 2025" })).toEqual([
    games[0],
  ]);
  expect(gamesInView(games, { ...view, result: "1-0" })).toEqual([]);
});

test("searches for games and files ignore accents", () => {
  const row = games[0];
  if (!row) throw new Error("no game");
  const accented = { ...row, white: "Sørensen", event: "Kraków Open" };
  const view = { ...firstView, search: "krakow soren" };
  expect(gamesInView([accented], view)).toEqual([accented]);
  const file = {
    kind: "File",
    path: "/partien/Mu\u0308ller.pgn",
    name: "Mu\u0308ller.pgn",
  } as const;
  for (const search of ["muller", "MÜLLER"])
    expect(collectionEntries([file], search, "")).toEqual([file]);
});

test("a search for games ignores commas and the order of names", () => {
  const row = games[0];
  if (!row) throw new Error("no game");
  const game = { ...row, white: "Yılmaz, Işıl", event: "Club Open" };
  for (const search of ["isil yilmaz", "Işıl, Yılmaz", "isil,yilmaz", ", isil"])
    expect(gamesInView([game], { ...firstView, search })).toEqual([game]);
  expect(gamesInView([game], { ...firstView, search: "isil, tom" })).toEqual(
    [],
  );
});

test("a late list read cannot replace a newer PGN or take focus from another file", async () => {
  const first = {
    kind: "File",
    path: "/league/First.pgn",
    name: "First.pgn",
  } as const;
  const other = {
    kind: "File",
    path: "/club/First.pgn",
    name: "First.pgn",
  } as const;
  let finish = (_answer: Response) => {};
  const late = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  vi.mocked(ask)
    .mockReturnValueOnce(late)
    .mockResolvedValueOnce({
      type: "OpenListedPgnFile",
      answer: {
        type: "File",
        path: other.path,
        rows: games.slice(2),
        problems: 0,
      },
    })
    .mockResolvedValueOnce({
      type: "OpenPgnFile",
      answer: {
        type: "File",
        path: first.path,
        rows: games.slice(0, 1),
        problems: 0,
      },
    });
  const opening = openListed(first, app);
  expect(renderPage(first.path)).toContain("Opening…");
  await openListed(other, app);
  await readFileAgain(first.path);
  finish({
    type: "OpenListedPgnFile",
    answer: { type: "File", path: first.path, rows: [], problems: 0 },
  });
  await opening;
  expect(app.openDocument.mock.calls).toEqual([
    ["/league/First.pgn", "First.pgn", false],
    ["/club/First.pgn", "First.pgn", false],
  ]);
  expect(renderPage(first.path)).toContain("Club 10");
  expect(renderPage(other.path)).toContain("Leo");
  expect(renderPage(other.path)).not.toContain("Club 10");
});

test("a late drop opens in the background without interrupting a different board", async () => {
  const entry = { kind: "File", name: "Slow.pgn", path: "/Slow.pgn" } as const;
  const collection: Response = {
    type: "GetFileCollection",
    collection: { type: "Ready", entries: [entry] },
  };
  app.followSelection
    .mockReturnValueOnce(() => false)
    .mockReturnValueOnce(() => false);
  vi.mocked(ask)
    .mockResolvedValueOnce({
      type: "DropPgnPaths",
      answer: {
        type: "File",
        entry,
        entries: [entry],
        parent: null,
        file: { path: entry.path, rows: games, problems: 0 },
      },
    })
    .mockResolvedValueOnce(collection)
    .mockResolvedValueOnce({
      type: "DropPgnPaths",
      answer: { type: "Refusal", reason: "oneFileAtATime", system: null },
    })
    .mockResolvedValueOnce(collection);
  await openPgnPath({ paths: [entry.path] }, app);
  await openPgnPath({ paths: [entry.path, "/other.pgn"] }, app);
  expect(app.openDocument).toHaveBeenCalledWith(entry.path, entry.name, true);
  expect(app.showPage).not.toHaveBeenCalled();
});

test("dropping a PGN uses the returned document and a refused drop leaves it open", async () => {
  const entry = {
    kind: "File",
    path: "/games/Dropped.PGN",
    name: "Dropped.PGN",
  } as const;
  const collection: Response = {
    type: "GetFileCollection",
    collection: { type: "Ready", entries: [entry] },
  };
  vi.mocked(ask)
    .mockResolvedValueOnce({
      type: "DropPgnPaths",
      answer: {
        type: "File",
        entry,
        entries: [entry],
        parent: null,
        file: { path: entry.path, rows: games, problems: 0 },
      },
    })
    .mockResolvedValueOnce(collection)
    .mockResolvedValueOnce({
      type: "DropPgnPaths",
      answer: { type: "Refusal", reason: "oneFileAtATime", system: null },
    })
    .mockResolvedValueOnce(collection);
  await openPgnPath({ paths: [entry.path] }, app);
  await openPgnPath({ paths: [entry.path, "/games/Other.pgn"] }, app);
  expect(app.openDocument.mock.calls).toEqual([
    [entry.path, entry.name, false],
  ]);
  expect(app.showPage).toHaveBeenCalledOnce();
  expect(renderPage()).toContain("Drop one PGN file at a time.");
  expect(renderPage(entry.path)).toContain("Club 10");
  expect(renderPage(entry.path)).toContain("Convert to database…");
});

test("a damaged PGN still offers earlier states and can register after recovery", async () => {
  const entry = {
    kind: "File",
    path: "/games/Recovery.pgn",
    name: "Recovery.pgn",
  } as const;
  vi.mocked(ask)
    .mockResolvedValueOnce({
      type: "AddPgnPath",
      answer: { type: "Refusal", reason: "cannotRead", system: null },
    })
    .mockResolvedValueOnce({
      type: "GetFileCollection",
      collection: { type: "Ready", entries: [] },
    })
    .mockResolvedValueOnce({
      type: "AddPgnPath",
      answer: {
        type: "File",
        entry,
        entries: [entry],
        parent: null,
        file: { path: entry.path, rows: games, problems: 0 },
      },
    })
    .mockResolvedValueOnce({
      type: "GetFileCollection",
      collection: { type: "Ready", entries: [entry] },
    });
  await files.page.openPgn(entry.path, app);
  expect(renderPage(entry.path)).toContain("This file cannot be opened.");
  expect(renderPage(entry.path)).toContain("Earlier states");
  await readFileAgain(entry.path);
  expect(vi.mocked(ask).mock.calls[2]).toEqual([
    { type: "AddPgnPath", choice: "File", path: entry.path, folder: null },
  ]);
  expect(renderPage(entry.path)).toContain("Club 10");
  expect(renderPage()).toContain("Recovery.pgn");
  expect(app.openDocument).toHaveBeenCalledOnce();
});

test("a picked PGN is registered under the same name as a file opened in Files", async () => {
  const picked = "C:\\Games\\Chess.pgn";
  const entry = { kind: "File", path: picked, name: "Chess.pgn" } as const;
  vi.mocked(ask)
    .mockResolvedValueOnce({
      type: "AddPgnPath",
      answer: {
        type: "File",
        entry,
        entries: [entry],
        parent: null,
        file: { path: picked, rows: games, problems: 0 },
      },
    })
    .mockResolvedValueOnce({
      type: "GetFileCollection",
      collection: { type: "Ready", entries: [entry] },
    })
    .mockImplementation(async (request) => {
      if (request.type !== "OpenPgnFile") throw new Error("Unexpected request");
      return {
        type: "OpenPgnFile",
        answer: { type: "File", path: request.path, rows: games, problems: 0 },
      };
    });
  await files.hears.gamesWritten({
    path: "\\\\?\\C:\\Games\\Chess.pgn",
    picked,
  });
  expect(vi.mocked(ask).mock.calls[0]).toEqual([
    { type: "AddPgnPath", choice: "File", path: picked, folder: null },
  ]);
  expect(renderPage()).toContain("Chess.pgn");
  expect(app.openDocument).not.toHaveBeenCalled();
});

test("a save reported at a canonical path refreshes the PGN opened through its alias", async () => {
  const entry = {
    kind: "File",
    path: "C:\\Games\\Chess.pgn",
    name: "Chess.pgn",
  } as const;
  vi.mocked(ask).mockResolvedValueOnce({
    type: "OpenListedPgnFile",
    answer: { type: "File", path: entry.path, rows: [], problems: 0 },
  });
  await openListed(entry, app);
  vi.mocked(ask).mockImplementation(async (request) => {
    if (request.type !== "OpenPgnFile") throw new Error("Unexpected request");
    return {
      type: "OpenPgnFile",
      answer: { type: "File", path: request.path, rows: games, problems: 0 },
    };
  });
  await files.hears.gamesWritten({ path: "\\\\?\\C:\\Games\\Chess.pgn" });
  expect(vi.mocked(ask)).toHaveBeenCalledWith({
    type: "OpenPgnFile",
    path: entry.path,
  });
  expect(renderPage(entry.path)).toContain("Club 10");
  expect(app.openDocument).toHaveBeenCalledOnce();
});

test("a save into a new file appears in the folder that is open", async () => {
  const folder = { kind: "Folder", name: "Cups", path: "/Cups" } as const;
  const saved = {
    kind: "File",
    name: "New.pgn",
    path: "/Cups/New.pgn",
  } as const;
  vi.mocked(ask).mockResolvedValueOnce({ type: "ReadPgnFolder", entries: [] });
  await openListed(folder, app);
  expect(renderPage(folder.path)).toContain("No PGN files or folders here.");
  vi.mocked(ask).mockImplementation(async (request) => {
    if (request.type === "ReadPgnFolder")
      return { type: "ReadPgnFolder", entries: [saved] };
    throw new Error("Not asked here");
  });
  await files.hears.gamesWritten({ path: saved.path });
  expect(renderPage(folder.path)).toContain("New.pgn");
});

test("a save elsewhere leaves the list of a folder that cannot be read again", async () => {
  const folder = { kind: "Folder", name: "Drive", path: "/Drive" } as const;
  const kept = {
    kind: "File",
    name: "Kept.pgn",
    path: "/Drive/Kept.pgn",
  } as const;
  vi.mocked(ask).mockResolvedValueOnce({
    type: "ReadPgnFolder",
    entries: [kept],
  });
  await openListed(folder, app);
  vi.mocked(ask).mockRejectedValue(new Error("The drive is gone"));
  await files.hears.gamesWritten({ path: "/elsewhere/New.pgn" });
  expect(renderPage(folder.path)).toContain("Kept.pgn");
});

test("where files are not on the disk a search looks at the names alone", () => {
  const entry = (id: string, name: string) =>
    ({ kind: "File", name, path: `/${id.repeat(16)}/x.pgn` }) as const;
  const sicilian = entry("be", "Sicilian");
  const london = entry("77", "London 1/2");
  const found = (search: string) =>
    collectionEntries([sicilian, london], search, "", false);
  expect(found("be")).toEqual([]);
  expect(found("pgn")).toEqual([]);
  expect(found("1/2")).toEqual([london]);
  expect(found("SICIL")).toEqual([sicilian]);
});

test("a natural sort leaves equal rows in file order and the original list untouched", () => {
  expect(
    gamesInView(games, { ...firstView, sort: "event" }).map(
      (row) => row.number,
    ),
  ).toEqual([2, 1, 3]);
  expect(
    gamesInView(games, { ...firstView, sort: "date" }).map((row) => row.number),
  ).toEqual([2, 3, 1]);
  expect(
    gamesInView(games, { ...firstView, sort: "black", descending: true }).map(
      (row) => row.number,
    ),
  ).toEqual([1, 2, 3]);
  expect(
    gamesInView(games, { ...firstView, descending: true }).map(
      (row) => row.number,
    ),
  ).toEqual([3, 2, 1]);
  expect(games.map((row) => row.number)).toEqual([1, 2, 3]);
});

test("files and folders keep their order until the player sorts them by name", () => {
  const root = { kind: "Folder", path: "/league", name: "league" } as const;
  const other = {
    kind: "File",
    path: "/other.pgn",
    name: "other.pgn",
  } as const;
  expect(collectionEntries([other, root], "", "")).toEqual([other, root]);
  expect(collectionEntries([other, root], "", "ascending")).toEqual([
    root,
    other,
  ]);
});

test("a file and a folder show no control that nothing can answer", async () => {
  const folder = { kind: "Folder", name: "Saved", path: "/Saved" } as const;
  const file = { kind: "File", name: "Cup", path: "/Saved/Cup.pgn" } as const;
  vi.mocked(ask)
    .mockResolvedValueOnce({ type: "ReadPgnFolder", entries: [file] })
    .mockResolvedValueOnce({
      type: "OpenListedPgnFile",
      answer: {
        type: "File",
        path: file.path,
        rows: games.slice(0, 1),
        problems: 0,
        version: "1",
      },
    });
  await openListed(folder, app);
  await openListed(file, app);
  const labels = (documentPath: string, answered: boolean) => {
    const page = renderToStaticMarkup(
      createElement(
        Answered,
        { value: () => answered },
        createElement(files.page.view, { app, documentPath }),
      ),
    );
    return [
      "New PGN…",
      "Convert to database…",
      "Delete game 1",
      "Refresh",
      documentPath,
    ].filter((label) => page.includes(label));
  };
  expect(labels(folder.path, true)).toEqual([
    "New PGN…",
    "Refresh",
    folder.path,
  ]);
  expect(labels(folder.path, false)).toEqual(["Refresh"]);
  expect(labels(file.path, true)).toEqual([
    "Convert to database…",
    "Delete game 1",
    "Refresh",
    file.path,
  ]);
  expect(labels(file.path, false)).toEqual(["Refresh"]);
});
