import { expect, test } from "vitest";
import type { DatabaseGame } from "../generated/DatabaseGame";
import type { NotationMove } from "../generated/NotationMove";
import {
  type Block,
  defaultSettings,
  diagramPieces,
  gameBlocks,
  type Line,
  paginate,
  readSettings,
} from "./printedGame";

const start = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

function move(
  text: string,
  place: number[],
  more: Partial<NotationMove> = {},
): NotationMove {
  return {
    text,
    place,
    number: Math.ceil(place.length / 2),
    side: place.length % 2 ? "white" : "black",
    inVariation: place.some(Boolean),
    hasNextMove: true,
    commentsBefore: [],
    commentsAfter: [],
    symbols: [],
    moveSymbol: null,
    positionSymbol: null,
    variations: [],
    ...more,
  };
}

const game: DatabaseGame = {
  number: 12,
  tags: [
    { name: "Event", value: "Harbour Open" },
    { name: "Site", value: "?" },
    { name: "Date", value: "2024.05.??" },
    { name: "Round", value: "3" },
    { name: "White", value: "Ada" },
    { name: "WhiteElo", value: "2310" },
    { name: "Black", value: "Ben" },
    { name: "BlackElo", value: "" },
  ],
  result: "draw",
  setUp: false,
  fen: start,
  startComments: [],
  notation: [
    move("e4", [0], { symbols: ["!", "="], commentsBefore: ["Best."] }),
    move("e5", [0, 0], {
      variations: [
        [
          move("c5", [0, 1], {
            variations: [[move("e6", [0, 2]), move("d4", [0, 2, 0])]],
          }),
          move("Nf3", [0, 1, 0]),
        ],
        [move("c6", [0, 3], { commentsAfter: ["Solid."] })],
      ],
    }),
    move("Nf3", [0, 0, 0]),
    move("Nc6", [0, 0, 0, 0]),
  ],
  diagrams: [{ place: [0, 0, 0], before: false, fen: "8/8/8/8/8/8/8/K1k5 b" }],
};

function lines(blocks: Block[]) {
  return blocks.map((block) =>
    block.kind === "diagram"
      ? `diagram: ${block.fen}`
      : `${block.kind}: ${block.words.map(({ text }) => text).join(" ")}`,
  );
}

test("a printed game keeps its comments, symbols and variations in reading order", () => {
  expect(lines(gameBlocks(game, defaultSettings))).toEqual([
    "players: Ada (2310) – Ben ½–½",
    "event: Harbour Open · Round 3 · 2024.05",
    "moves: Best. 1.\u00a0e4!\u00a0= e5",
    "variation: [1...\u00a0c5 (1...\u00a0e6 2.\u00a0d4) 2.\u00a0Nf3]",
    "variation: [1...\u00a0c6 Solid.]",
    "moves: 2.\u00a0Nf3",
    "diagram: 8/8/8/8/8/8/8/K1k5 b",
    "moves: 2...\u00a0Nc6 ½–½",
  ]);
});

test("comments, variations and marked diagrams can be left out", () => {
  expect(
    lines(
      gameBlocks(game, {
        comments: false,
        variations: false,
        startDiagram: true,
        markedDiagrams: false,
      }),
    ),
  ).toEqual([
    "players: Ada (2310) – Ben ½–½",
    "event: Harbour Open · Round 3 · 2024.05",
    "moves: 1.\u00a0e4!\u00a0= e5 2.\u00a0Nf3 Nc6 ½–½",
  ]);
});

test("a set-up position is drawn once and an unnamed game gets its number", () => {
  const fen = "8/8/8/4k3/8/4K3/4P3/8 w - - 0 1";
  const study: DatabaseGame = {
    ...game,
    tags: [{ name: "Black", value: "?" }],
    result: "unknown",
    setUp: true,
    fen,
    startComments: ["Who wins?"],
    notation: [],
    diagrams: [{ place: [], before: false, fen }],
  };
  expect(lines(gameBlocks(study, defaultSettings))).toEqual([
    "players: Game 12",
    `diagram: ${fen}`,
    "moves: Who wins?",
  ]);
});

test("a word that is wider than a column can break", () => {
  const long: DatabaseGame = {
    ...game,
    notation: [],
    diagrams: [],
    startComments: ["abcdefghijklmnopqrstuvwxyz end"],
  };
  expect(gameBlocks(long, defaultSettings).at(-1)).toEqual({
    kind: "moves",
    words: [
      { text: "abcdefghijklmnopqrstuvwx" },
      { text: "yz", glued: true },
      { text: "end" },
    ],
  });
});

test("a diagram places the pieces from the eighth rank down", () => {
  expect(diagramPieces("r6k/8/8/8/8/8/8/3QK3 w - - 0 1")).toEqual([
    { name: "bR", file: 0, row: 0 },
    { name: "bK", file: 7, row: 0 },
    { name: "wQ", file: 3, row: 7 },
    { name: "wK", file: 4, row: 7 },
  ]);
});

test("stored print settings survive, and unknown values fall back", () => {
  const chosen = { ...defaultSettings, paper: "Letter", fontSize: 12.5 };
  expect(readSettings(JSON.stringify(chosen))).toEqual(chosen);
  expect(
    readSettings(
      '{"paper":"A3","fontSize":400,"twoColumns":"no","serif":true}',
    ),
  ).toEqual({ ...defaultSettings, serif: true });
  for (const damaged of [null, "{", "null", "[]"])
    expect(readSettings(damaged)).toEqual(defaultSettings);
});

/** Lines of ten units each, one below the other. */
function column(...blocks: [Line["kind"], number][]) {
  const lines: Line[] = [];
  for (const [block, [kind, count]] of blocks.entries())
    for (let line = 0; line < count; line += 1)
      lines.push({ block, kind, top: lines.length * 10, height: 10 });
  return lines;
}

function placed(lines: Line[], area: Parameters<typeof paginate>[1]) {
  return paginate(lines, area).map((page) =>
    page.map(({ line, column, top }) => [line.top / 10, column, top]),
  );
}

test("a paragraph breaks into the next column and then onto the next page", () => {
  const area = { height: 30, columns: 2, newPage: false };
  expect(placed(column(["moves", 8]), area)).toEqual([
    [
      [0, 0, 0],
      [1, 0, 10],
      [2, 0, 20],
      [3, 1, 0],
      [4, 1, 10],
      [5, 1, 20],
    ],
    [
      [6, 0, 0],
      [7, 0, 10],
    ],
  ]);
});

test("a heading moves on with its first lines and no last line stands alone", () => {
  const area = { height: 40, columns: 1, newPage: false };
  const heading = column(
    ["moves", 2],
    ["players", 1],
    ["event", 1],
    ["moves", 2],
  );
  expect(placed(heading, area)).toEqual([
    [
      [0, 0, 0],
      [1, 0, 10],
    ],
    [
      [2, 0, 0],
      [3, 0, 10],
      [4, 0, 20],
      [5, 0, 30],
    ],
  ]);
  expect(placed(column(["moves", 5]), area)).toEqual([
    [
      [0, 0, 0],
      [1, 0, 10],
      [2, 0, 20],
    ],
    [
      [3, 0, 0],
      [4, 0, 10],
    ],
  ]);
});

test("each game can start a page, and a heading higher than the page still prints", () => {
  const games = column(
    ["players", 1],
    ["moves", 1],
    ["players", 1],
    ["moves", 1],
  );
  expect(placed(games, { height: 90, columns: 2, newPage: true })).toEqual([
    [
      [0, 0, 0],
      [1, 0, 10],
    ],
    [
      [2, 0, 0],
      [3, 0, 10],
    ],
  ]);
  expect(
    placed(column(["players", 3]), { height: 20, columns: 1, newPage: true }),
  ).toEqual([
    [
      [0, 0, 0],
      [1, 0, 10],
    ],
    [[2, 0, 0]],
  ]);
  expect(paginate([], { height: 20, columns: 1, newPage: true })).toEqual([]);
});

test("each game starts a page even when the game before it has only a heading", () => {
  const games = column(["players", 1], ["event", 1], ["players", 2]);
  expect(placed(games, { height: 90, columns: 1, newPage: true })).toEqual([
    [
      [0, 0, 0],
      [1, 0, 10],
    ],
    [
      [2, 0, 0],
      [3, 0, 10],
    ],
  ]);
});
