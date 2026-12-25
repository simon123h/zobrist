import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { changeEditor } from "../controls/Notation";
import { DatabaseList, exportReport, importReport } from "./Databases";
import { wouldLose } from "./games";

vi.mock("../ipc", () => ({
  ask: vi.fn(() => new Promise(() => {})),
  errorText: String,
}));

const idle = {
  databases: [],
  busy: false,
  destination: undefined,
  report: undefined,
  problem: undefined,
  load: async () => {},
  importPgn: async () => {},
  archive: undefined,
  importMember: async () => {},
  closeArchive: () => {},
  searched: undefined,
  search: () => {},
};
const listed = (state: Partial<Parameters<typeof DatabaseList>[0]["state"]>) =>
  renderToStaticMarkup(
    <DatabaseList
      state={{ ...idle, ...state }}
      back={vi.fn()}
      open={vi.fn()}
    />,
  )
    .replace(/<svg.*?<\/svg>/g, "")
    .replace(/<[^>]+>/g, "|")
    .split("|")
    .filter(Boolean);

test("an empty list offers the import, and not while one runs", () => {
  expect(listed({})).toEqual([
    "Databases",
    "There are no databases yet. Import a PGN file to make one. It stays on this device.",
    "Import PGN",
  ]);
  expect(listed({ busy: true })).toEqual(["Databases", "Opening the file…"]);
  expect(listed({ busy: true, destination: "/x/Club.zobrist" })).toEqual([
    "Databases",
    "Importing…",
  ]);
});

test("a database shows its games, and one that cannot be read says so", () => {
  const databases = [
    { name: "Club.zobrist", path: "/x/Club.zobrist", games: 1 },
    { name: "Archive.zobrist", path: "/x/Archive.zobrist", games: 12345 },
    { name: "Old.zobrist", path: "/x/Old.zobrist", games: null },
  ];
  expect(listed({ databases })).toEqual([
    "Databases",
    "Club",
    "1 game",
    "Archive",
    "12,345 games",
    "Old",
    "Cannot be read",
  ]);
});

test("a refused file leaves its reason above the list", () => {
  const problem = "Choose a .pgn, .zip or .pgn.zst file.";
  expect(listed({ problem })).toContain(problem);
});

test("a ZIP with several PGNs asks which one to import", () => {
  const members = [
    { name: "2024/round1.pgn", crc32: 1 },
    { name: "2024/round2.pgn", crc32: 2 },
  ];
  expect(listed({ archive: { source: "/c/League.zip", members } })).toEqual([
    "Databases",
    "This ZIP holds several PGN files. Choose one to import.",
    "Cancel",
    "2024/round1.pgn",
    "2024/round2.pgn",
  ]);
});

test("an import reports its games and the first problem", () => {
  const path = "/data/Zobrist/Databases/Club 2.zobrist";
  expect(
    importReport({ path, games: 3, problems: 0, firstProblem: null }),
  ).toBe("Imported 3 games into Club 2.");
  expect(
    importReport({
      path,
      games: 1,
      problems: 1,
      firstProblem: 'game 1 (Ada - ?): illegal move "Ke3"',
    }),
  ).toBe(
    'Imported 1 game into Club 2. 1 problem, the first in game 1 (Ada - ?): illegal move "Ke3".',
  );
});

test("an export reports a saved file, and not a closed dialog or a shared file", () => {
  expect(exportReport("File", 3)).toBe("Saved 3 games as PGN.");
  expect(exportReport("File", null)).toBeUndefined();
  expect(exportReport("App", 3)).toBeUndefined();
});

test("only entered moves need a question before another game opens", () => {
  const notation = [
    {
      place: [0],
      number: 1,
      side: "white" as const,
      text: "e4",
      inVariation: false,
      hasNextMove: false,
      moveSymbol: null,
      positionSymbol: null,
      commentsBefore: [],
      commentsAfter: [],
      symbols: [],
      variations: [],
    },
  ];
  expect(wouldLose({ unsaved: true, notation }, {})).toBe(true);
  expect(wouldLose({ unsaved: false, notation }, {})).toBe(false);
  expect(wouldLose({ unsaved: true, notation: [] }, {})).toBe(false);
});

test("a comment that is not saved yet needs the same question", () => {
  const board = {};
  const picture = { unsaved: false, notation: [] };
  expect(wouldLose(picture, board)).toBe(false);
  const comments = {
    place: [0],
    side: "after" as const,
    label: "after 1. e4",
    texts: [],
  };
  const draft = { ...comments, index: 0, text: { current: "Better is d4" } };
  changeEditor(board, { draft } as unknown as Parameters<
    typeof changeEditor
  >[1]);
  expect(wouldLose(picture, board)).toBe(true);
  changeEditor(board, null);
  expect(wouldLose(picture, board)).toBe(false);
});
