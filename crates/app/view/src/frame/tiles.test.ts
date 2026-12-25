import { expect, test } from "vitest";
import {
  addTile,
  arrange,
  closeTile,
  compareTiles,
  evenOut,
  kinds,
  layOutAutomatically,
  mayAdd,
  readTiling,
  resizeAtGap,
  startTiling,
  type TileKind,
  type Tiling,
  type Tree,
  tileMoveAt,
  tileMoves,
} from "./tiles";

/** The tile area of a window of 1280 by 800 pixels. */
const page = { width: 1072, height: 720 };
const high = { width: 1072, height: 1200 };
const narrow = { width: 560, height: 720 };

const drawn = (tiling: Tiling, on = page) => arrange(tiling, on, 6);

const add = (tiling: Tiling, ...kinds: TileKind[]) =>
  kinds.reduce((each, kind) => addTile(each, kind, drawn(each)), tiling);
const close = (tiling: Tiling, ...names: string[]) =>
  names.reduce((each, name) => closeTile(each, name, drawn(each)), tiling);
const noTiles = close(startTiling, "Board", "Notation");

test("saved custom layouts restore numbered references and relative divider positions", () => {
  const saved = readTiling({
    layout: "Custom",
    tiles: [
      { kind: "Board", name: "Board" },
      { kind: "Database", name: "Database 2", comparison: true },
    ],
    tree: {
      direction: "row",
      parts: [
        { share: 0.6, tree: "Database 2" },
        { share: 0.4, tree: "Board" },
      ],
    },
  });
  if (!saved) throw new Error("Missing saved layout");
  expect(saved.layout).toBe("Custom");
  expect(saved.tiles[1]?.comparison).toBe(true);
  expect(drawn(saved).rectangles).toEqual({
    "Database 2": { x: 6, y: 6, width: 632, height: 708 },
    Board: { x: 644, y: 6, width: 422, height: 708 },
  });
  expect(drawn(saved, narrow).rectangles).toEqual({
    "Database 2": { x: 6, y: 6, width: 312, height: 708 },
    Board: { x: 324, y: 6, width: 230, height: 708 },
  });
});

test("a saved layout requires valid tiles and exactly one leaf per tile", () => {
  const board = { kind: "Board", name: "Board" };
  const notation = { kind: "Notation", name: "Notation" };
  const saved = { layout: "Custom", tiles: [board, notation] };
  const left = { share: 0.5, tree: "Board" };
  const right = { share: 0.5, tree: "Notation" };
  const row = (...parts: unknown[]) => ({ direction: "row", parts });
  for (const tree of [
    undefined,
    "Board",
    row(left),
    row(left, left),
    row(left, { ...right, tree: "Engine" }),
    row(left, { ...right, share: -1 }),
    row(left, { ...right, share: 0.4 }),
    row(left, { ...right, share: "0.5" }),
    { direction: "diagonal", parts: [left, right] },
  ])
    expect(readTiling({ ...saved, tree })).toBeUndefined();
  for (const tile of [
    board,
    { ...notation, comparison: true },
    { ...notation, manual: true },
    { kind: "Other", name: "Notation" },
    { kind: "Board", name: "Notation" },
    { kind: "Database", name: "Database 11" },
    { kind: "__proto__", name: "__proto__" },
  ])
    expect(
      readTiling({ ...saved, tiles: [board, tile], tree: row(left, right) }),
    ).toBeUndefined();
  expect(readTiling(noTiles)).toBeUndefined();
  expect(readTiling({ ...startTiling, layout: "Compare" })).toBeUndefined();
  expect(readTiling({ ...startTiling, layout: "Unknown" })).toBeUndefined();
});

const destinations = (tiling: Tiling, name: string, on = page) =>
  tileMoves(tiling, name, { ...on, gap: 6 });

test("moving an engine over and then beside a reference keeps the tiles and the notation in place", () => {
  const initial = add(startTiling, "Engine", "Database");
  const over = destinations(initial, "Engine").find(
    (move) => move.target === "Database" && move.side === "above",
  );
  if (!over) throw new Error("Missing edge above the database");
  expect(over.result.tiles).toBe(initial.tiles);
  expect(over.result.layout).toBe("Custom");
  expect(drawn(over.result).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 485, height: 708 },
    Notation: { x: 497, y: 6, width: 569, height: 386 },
    Engine: { x: 497, y: 398, width: 569, height: 155 },
    Database: { x: 497, y: 559, width: 569, height: 155 },
  });
  const beside = destinations(over.result, "Engine").find(
    (move) => move.target === "Database" && move.side === "right",
  );
  if (!beside) throw new Error("Missing right edge of the database");
  expect(beside.result.tiles).toBe(initial.tiles);
  expect(drawn(beside.result).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 485, height: 708 },
    Notation: { x: 497, y: 6, width: 569, height: 386 },
    Database: { x: 497, y: 398, width: 282, height: 316 },
    Engine: { x: 785, y: 398, width: 281, height: 316 },
  });
});

test("a move within a split preserves custom sizes and ignores the current edge", () => {
  const original = custom(startTiling);
  const moves = destinations(original, "Notation");
  expect(moves.map(({ target, side }) => [target, side])).toEqual([
    ["Board", "left"],
    ["Board", "above"],
    ["Board", "below"],
  ]);
  const [left] = moves;
  if (!left) throw new Error("Missing left edge");
  expect(drawn(left.result).rectangles).toEqual({
    Notation: { x: 6, y: 6, width: 469, height: 708 },
    Board: { x: 481, y: 6, width: 585, height: 708 },
  });
});

test("a move cannot target itself, a closed tile, or an edge that needs more room", () => {
  const initial = add(startTiling, "Database", "Engine");
  expect(
    destinations(initial, "Engine", narrow)
      .filter((move) => move.target === "Database")
      .map((move) => move.side),
  ).toEqual(["above", "below"]);
  expect(destinations(initial, "Database 2")).toEqual([]);
  expect(destinations(close(startTiling, "Notation"), "Board")).toEqual([]);
});

test("the pointer chooses the nearest edge that the tile can move to, from every place on another tile", () => {
  const initial = add(startTiling, "Database", "Engine");
  const moves = destinations(initial, "Engine");
  const hit = (x: number, y: number) =>
    tileMoveAt(moves, drawn(initial), page, "Engine", x, y);
  expect(hit(770, 399)?.side).toBe("above");
  expect(hit(770, 713)?.side).toBe("below");
  expect(hit(498, 520)?.side).toBe("left");
  expect(hit(1065, 520)?.side).toBe("right");
  // The middle of a tile.
  expect(hit(770, 530)).toMatchObject({ target: "Database", side: "above" });
  // The gap between two tiles belongs to the nearer one, so no place between them is lost.
  expect(hit(770, 393)).toMatchObject({ target: "Notation", side: "below" });
  expect(hit(770, 396)).toMatchObject({ target: "Database", side: "above" });
  expect(hit(1040, 520)).toMatchObject({ target: "Database", side: "right" });
  // The tile itself takes no drop, so it stays.
  expect(hit(200, 620)).toBeUndefined();
  // The left edge needs more room than this page has.
  expect(
    tileMoveAt(
      destinations(initial, "Engine", narrow),
      drawn(initial, narrow),
      narrow,
      "Engine",
      530,
      520,
    ),
  ).toMatchObject({ target: "Database", side: "above" });
});

test("an engine dropped on the lower part of the engine above it moves beside it", () => {
  // The lower edge of the first engine is where the second one stands already.
  const engines = readTiling({
    ...add(startTiling, "Engine", "Engine"),
    layout: "Custom",
    tree: column([
      [
        0.6,
        row([
          [0.5, "Board"],
          [0.5, "Notation"],
        ]),
      ],
      [0.2, "Engine"],
      [0.2, "Engine 2"],
    ]),
  });
  if (!engines) throw new Error("Missing layout");
  const { Engine: upper } = drawn(engines).rectangles;
  if (!upper) throw new Error("Missing engine");
  const moves = destinations(engines, "Engine 2");
  const hit = (across: number, down: number) =>
    tileMoveAt(
      moves,
      drawn(engines),
      page,
      "Engine 2",
      upper.x + across * upper.width,
      upper.y + down * upper.height,
    );
  expect(hit(0.75, 0.9)).toMatchObject({ target: "Engine", side: "right" });
  expect(hit(0.25, 0.9)).toMatchObject({ target: "Engine", side: "left" });
  expect(hit(0.5, 0.2)).toMatchObject({ target: "Engine", side: "above" });
});

test("a tile dropped at the edge of the page spans the page, at most a third of it high", () => {
  const initial = add(startTiling, "Engine", "Database");
  const moves = destinations(initial, "Database");
  const hit = (x: number, y: number) =>
    tileMoveAt(moves, drawn(initial), page, "Database", x, y);
  const bottom = hit(200, 700);
  expect(bottom).toMatchObject({ target: undefined, side: "below" });
  if (!bottom) throw new Error("Missing edge of the page");
  const { Database, Engine } = drawn(bottom.result).rectangles;
  expect(Database).toEqual({ x: 6, y: 480, width: 1060, height: 234 });
  expect(bottom.preview).toEqual(Database);
  expect(Engine?.width).toBe(485);
  expect(hit(200, 10)).toMatchObject({ target: undefined, side: "above" });
  expect(hit(10, 300)).toMatchObject({ target: undefined, side: "left" });
  expect(hit(1060, 200)).toMatchObject({ target: undefined, side: "right" });
  expect(hit(200, 670)?.target).toBe("Engine");
  // A tile that spans the page already changes only its place, not its size.
  const top = destinations(bottom.result, "Database").find(
    (move) => move.target === undefined && move.side === "above",
  );
  expect(top?.preview).toEqual({ x: 6, y: 6, width: 1060, height: 234 });
  expect(
    destinations(bottom.result, "Database").some(
      (move) => move.target === undefined && move.side === "below",
    ),
  ).toBe(false);
});

test("a tile reaches the lower edge of the page through itself, but not the edges beside its grip", () => {
  const initial = add(startTiling, "Engine", "Database");
  const hit = (name: string, x: number, y: number) =>
    tileMoveAt(destinations(initial, name), drawn(initial), page, name, x, y);
  expect(hit("Database", 800, 710)).toMatchObject({
    target: undefined,
    side: "below",
  });
  expect(hit("Database", 1060, 500)).toBeUndefined();
  expect(hit("Notation", 800, 10)).toBeUndefined();
});

test("with two tiles only the other tile offers its edges, because each spans the page", () => {
  expect(
    destinations(startTiling, "Notation").map(({ target }) => target),
  ).toEqual(["Board", "Board", "Board"]);
});

test("moving the comparison preserves its identity for Compare and reopening", () => {
  const comparison = compareTiles(startTiling);
  if (!comparison) throw new Error("Missing comparison");
  const moved = destinations(comparison, "Database").find(
    (move) => move.target === "Notation" && move.side === "below",
  );
  if (!moved) throw new Error("Missing lower edge");
  expect(moved.result.tiles).toBe(comparison.tiles);
  expect(compareTiles(moved.result)).toEqual(comparison);
  expect(close(moved.result, "Database").tiles).toEqual(startTiling.tiles);
});

test("adding an engine does not create other tiles or displace existing ones", () => {
  expect(add(noTiles, "Engine").tiles).toEqual([
    { name: "Engine", kind: "Engine" },
  ]);
  const twoSources = add(startTiling, "Database", "Database");
  const withEngine = add(twoSources, "Engine");
  expect(withEngine.tiles.map((tile) => tile.name)).toEqual([
    "Board",
    "Notation",
    "Database",
    "Database 2",
    "Engine",
  ]);
  expect(mayAdd(withEngine, "Engine")).toBe(true);
  expect(add(withEngine, "Engine").tiles.at(-1)?.name).toBe("Engine 2");
  const full = add(startTiling, ...Array<TileKind>(8).fill("Database"));
  expect(mayAdd(full, "Engine")).toBe(false);
});

function gapAt(tiling: Tiling, split: number[], after: number, on = page) {
  const gap = drawn(tiling, on).gaps.find(
    (each) => each.split.join() === split.join() && each.after === after,
  );
  if (gap === undefined) throw new Error("The tree has no such gap");
  return gap;
}
/** A custom layout that draws the first part of the root 100 pixels larger. */
const custom = (tiling: Tiling, on = page) =>
  resizeAtGap(tiling, gapAt(tiling, [], 0, on), 100);

type Parts = [share: number, tree: unknown][];
const split = (direction: string) => (parts: Parts) => ({
  direction,
  parts: parts.map(([share, tree]) => ({ share, tree })),
});
const row = split("row");
const column = split("column");
/** A share that a function computed has the noise of a division. */
const rounded = (tree: Tree | undefined): unknown =>
  tree === undefined || typeof tree === "string"
    ? tree
    : {
        direction: tree.direction,
        parts: tree.parts.map((part) => ({
          share: Math.round(part.share * 10000) / 10000,
          tree: rounded(part.tree),
        })),
      };

test("the page starts with the board at 46 percent of the width and the notation beside it", () => {
  expect(startTiling).toEqual({
    tiles: [
      { name: "Board", kind: "Board" },
      { name: "Notation", kind: "Notation" },
    ],
    tree: row([
      [0.46, "Board"],
      [0.54, "Notation"],
    ]),
    layout: "Automatic",
  });
});

test("Compare puts a full-width database below the board and notation without starting an engine", () => {
  const comparison = compareTiles(startTiling);
  if (!comparison) throw new Error("Compare did not fit");
  expect(comparison.layout).toBe("Compare");
  expect(comparison.tiles).toEqual([
    { name: "Board", kind: "Board" },
    { name: "Notation", kind: "Notation" },
    { name: "Database", kind: "Database", comparison: true },
  ]);
  expect(drawn(comparison, { width: 981, height: 760 }).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 425, height: 467 },
    Notation: { x: 437, y: 6, width: 538, height: 467 },
    Database: { x: 6, y: 479, width: 969, height: 275 },
  });
  expect(drawn(comparison, { width: 661, height: 688 }).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 360, height: 449 },
    Notation: { x: 372, y: 6, width: 283, height: 449 },
    Database: { x: 6, y: 461, width: 649, height: 221 },
  });
});

test("Compare restores the board, keeps the other database and reuses its own reference", () => {
  const existing = add(close(startTiling, "Board"), "Database");
  const comparison = compareTiles(existing);
  if (!comparison) throw new Error("Compare did not fit");
  expect(comparison.tiles[1]).toBe(existing.tiles[1]);
  expect(comparison.tiles[2]).toEqual({ name: "Board", kind: "Board" });
  expect(comparison.tiles[3]).toEqual({
    name: "Database 2",
    kind: "Database",
    comparison: true,
  });
  const restored = compareTiles(custom(comparison));
  expect(restored?.tiles[3]).toBe(comparison.tiles[3]);
  expect(restored).toEqual(comparison);
  expect(
    compareTiles(add(startTiling, ...Array<TileKind>(8).fill("Database"))),
  ).toBeUndefined();
});

test("resizing either split in Compare leaves the other gap in place", () => {
  const comparison = compareTiles(startTiling);
  if (!comparison) throw new Error("Compare did not fit");
  const half = { width: 661, height: 688 };
  const taller = resizeAtGap(comparison, gapAt(comparison, [], 0, half), 30);
  expect(taller.layout).toBe("Custom");
  expect(drawn(taller, half).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 360, height: 479 },
    Notation: { x: 372, y: 6, width: 283, height: 479 },
    Database: { x: 6, y: 491, width: 649, height: 191 },
  });
  const wider = resizeAtGap(comparison, gapAt(comparison, [0], 0, half), 30);
  expect(drawn(wider, half).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 390, height: 449 },
    Notation: { x: 402, y: 6, width: 253, height: 449 },
    Database: { x: 6, y: 461, width: 649, height: 221 },
  });
  expect(drawn(close(wider, "Database", "Notation"), half).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 649, height: 676 },
  });
});

test("a second tile of a kind gets a number, and a new tile takes the lowest free number", () => {
  const three = add(startTiling, "Engine", "Engine", "Engine");

  expect(three.tiles.map(({ name }) => name)).toEqual([
    "Board",
    "Notation",
    "Engine",
    "Engine 2",
    "Engine 3",
  ]);
  expect(add(close(three, "Engine 2"), "Engine").tiles).toEqual([
    { name: "Board", kind: "Board" },
    { name: "Notation", kind: "Notation" },
    { name: "Engine", kind: "Engine" },
    { name: "Engine 3", kind: "Engine" },
    { name: "Engine 2", kind: "Engine" },
  ]);
});

test("board and notation open once, and the page holds ten tiles", () => {
  expect(mayAdd(startTiling, "Board")).toBe(false);
  expect(mayAdd(startTiling, "Notation")).toBe(false);
  expect(mayAdd(startTiling, "Engine")).toBe(true);
  expect(mayAdd(close(startTiling, "Board"), "Board")).toBe(true);

  const ten = add(close(startTiling, "Board"), ...Array(9).fill("Database"));
  expect(ten.tiles.length).toBe(10);
  expect(mayAdd(ten, "Board")).toBe(false);
  expect(mayAdd(ten, "Engine")).toBe(false);
  expect(mayAdd(ten, "Database")).toBe(false);
  expect(mayAdd(ten, "Endgame tablebase")).toBe(false);
});

test("the kinds are the board and one kind from the entry of each component with a face", () => {
  expect(kinds).toEqual({
    Board: {
      limit: 1,
      zone: "Board",
      minimum: { width: 230, height: 270 },
    },
    Database: {
      limit: Number.POSITIVE_INFINITY,
      zone: "Notation",
      minimum: { width: 270, height: 150 },
    },
    Notation: {
      limit: 1,
      zone: "Notation",
      minimum: { width: 230, height: 170 },
    },
    Engine: {
      limit: Number.POSITIVE_INFINITY,
      zone: "Board",
      minimum: { width: 270, height: 124 },
    },
    "Evaluation graph": {
      limit: 1,
      zone: "Board",
      minimum: { width: 270, height: 136 },
    },
    Comments: {
      limit: 1,
      zone: "Notation",
      minimum: { width: 230, height: 120 },
    },
    "Endgame tablebase": {
      limit: 1,
      zone: "Board",
      minimum: { width: 210, height: 110 },
    },
  });
});

test("comments and the tablebase open once, engines and databases as often as the page has room", () => {
  const all = add(
    startTiling,
    "Engine",
    "Comments",
    "Endgame tablebase",
    "Database",
  );

  expect(mayAdd(startTiling, "Engine")).toBe(true);
  expect(mayAdd(startTiling, "Comments")).toBe(true);
  expect(mayAdd(startTiling, "Endgame tablebase")).toBe(true);
  expect(mayAdd(all, "Engine")).toBe(true);
  const full = add(all, "Engine", "Engine", "Engine", "Engine");
  expect(mayAdd(full, "Engine")).toBe(false);
  const restored = readTiling(full);
  expect(restored?.tiles).toEqual(full.tiles);
  expect(rounded(restored?.tree)).toEqual(rounded(full.tree));
  expect(mayAdd(all, "Comments")).toBe(false);
  expect(mayAdd(all, "Endgame tablebase")).toBe(false);
  expect(mayAdd(all, "Database")).toBe(true);
});

test("one tile under the board takes 18 percent of the height", () => {
  expect(rounded(add(startTiling, "Engine").tree)).toEqual(
    row([
      [
        0.46,
        column([
          [0.82, "Board"],
          [0.18, "Engine"],
        ]),
      ],
      [0.54, "Notation"],
    ]),
  );
});

test("two tiles under the board stack with 18 percent each, engines first", () => {
  const tiling = add(startTiling, "Endgame tablebase", "Engine");

  expect(rounded(tiling.tree)).toEqual(
    row([
      [
        0.46,
        column([
          [0.64, "Board"],
          [0.18, "Engine"],
          [0.18, "Endgame tablebase"],
        ]),
      ],
      [0.54, "Notation"],
    ]),
  );
});

test("three tiles under the board stand in rows of two, and the single one takes the first row", () => {
  const tiling = add(startTiling, "Endgame tablebase", "Engine", "Engine");

  expect(rounded(tiling.tree)).toEqual(
    row([
      [
        0.46,
        column([
          [0.64, "Board"],
          [0.18, "Engine"],
          [
            0.18,
            row([
              [0.5, "Engine 2"],
              [0.5, "Endgame tablebase"],
            ]),
          ],
        ]),
      ],
      [0.54, "Notation"],
    ]),
  );
});

test("three rows under the board take 16 percent each, and four rows 14 percent", () => {
  const pair = (left: string, right: string) =>
    row([
      [0.5, left],
      [0.5, right],
    ]);
  const five = add(startTiling, ...Array(5).fill("Engine"));
  const seven = add(five, "Engine", "Engine");

  expect(rounded(five.tree)).toEqual(
    row([
      [
        0.46,
        column([
          [0.52, "Board"],
          [0.16, "Engine"],
          [0.16, pair("Engine 2", "Engine 3")],
          [0.16, pair("Engine 4", "Engine 5")],
        ]),
      ],
      [0.54, "Notation"],
    ]),
  );
  expect(rounded(seven.tree)).toEqual(
    row([
      [
        0.46,
        column([
          [0.44, "Board"],
          [0.14, "Engine"],
          [0.14, pair("Engine 2", "Engine 3")],
          [0.14, pair("Engine 4", "Engine 5")],
          [0.14, pair("Engine 6", "Engine 7")],
        ]),
      ],
      [0.54, "Notation"],
    ]),
  );
});

test("one database stands under the notation with 45 percent, and two stand side by side with 50 percent", () => {
  const one = add(startTiling, "Database");

  expect(one.tree).toEqual(
    row([
      [0.46, "Board"],
      [
        0.54,
        column([
          [0.55, "Notation"],
          [0.45, "Database"],
        ]),
      ],
    ]),
  );
  expect(add(one, "Database").tree).toEqual(
    row([
      [0.46, "Board"],
      [
        0.54,
        column([
          [0.5, "Notation"],
          [
            0.5,
            row([
              [0.5, "Database"],
              [0.5, "Database 2"],
            ]),
          ],
        ]),
      ],
    ]),
  );
});

test("three databases stack in a third column, and six in two columns", () => {
  const three = add(startTiling, "Database", "Database", "Database");
  const six = add(three, "Database", "Database", "Database");
  const third = 0.3333;

  expect(rounded(three.tree)).toEqual(
    row([
      [0.38, "Board"],
      [0.27, "Notation"],
      [
        0.35,
        column([
          [third, "Database"],
          [third, "Database 2"],
          [third, "Database 3"],
        ]),
      ],
    ]),
  );
  expect(rounded(six.tree)).toEqual(
    row([
      [0.32, "Board"],
      [0.2, "Notation"],
      [
        0.24,
        column([
          [third, "Database"],
          [third, "Database 2"],
          [third, "Database 3"],
        ]),
      ],
      [
        0.24,
        column([
          [third, "Database 4"],
          [third, "Database 5"],
          [third, "Database 6"],
        ]),
      ],
    ]),
  );
});

test("a zone without its main tile gives its place to its other tiles", () => {
  expect(add(close(startTiling, "Board"), "Engine").tree).toEqual(
    row([
      [0.4, "Engine"],
      [0.6, "Notation"],
    ]),
  );
  expect(
    rounded(add(close(startTiling, "Notation"), "Engine", "Database").tree),
  ).toEqual(
    row([
      [
        0.46,
        column([
          [0.82, "Board"],
          [0.18, "Engine"],
        ]),
      ],
      [0.54, "Database"],
    ]),
  );
  expect(add(noTiles, "Engine", "Database", "Database").tree).toEqual(
    row([
      [0.4, "Engine"],
      [
        0.6,
        column([
          [0.5, "Database"],
          [0.5, "Database 2"],
        ]),
      ],
    ]),
  );
});

test("an empty zone gives its place to the other zone", () => {
  expect(close(startTiling, "Board").tree).toBe("Notation");
  expect(close(startTiling, "Notation").tree).toBe("Board");
  expect(noTiles).toEqual({ tiles: [], tree: undefined, layout: "Automatic" });
});

test("with no notation and no database, the tiles of the board zone stand beside the board with 40 percent", () => {
  const two = add(close(startTiling, "Notation"), "Engine", "Engine");
  const five = add(two, "Engine", "Engine", "Engine");
  const third = 0.3333;

  expect(rounded(two.tree)).toEqual(
    row([
      [0.6, "Board"],
      [
        0.4,
        column([
          [0.5, "Engine"],
          [0.5, "Engine 2"],
        ]),
      ],
    ]),
  );
  expect(rounded(five.tree)).toEqual(
    row([
      [0.6, "Board"],
      [
        0.4,
        column([
          [third, "Engine"],
          [
            third,
            row([
              [0.5, "Engine 2"],
              [0.5, "Engine 3"],
            ]),
          ],
          [
            third,
            row([
              [0.5, "Engine 4"],
              [0.5, "Engine 5"],
            ]),
          ],
        ]),
      ],
    ]),
  );
});

test("with no tile in the left zone, the databases stand beside the notation with 60 percent", () => {
  const tiling = add(close(startTiling, "Board"), "Database", "Database");

  expect(tiling.tree).toEqual(
    row([
      [0.4, "Notation"],
      [
        0.6,
        column([
          [0.5, "Database"],
          [0.5, "Database 2"],
        ]),
      ],
    ]),
  );
});

test("with neither board nor notation, the tiles of a single zone stand in a grid", () => {
  const pair = (left: string, right: string) =>
    row([
      [0.5, left],
      [0.5, right],
    ]);

  expect(add(noTiles, "Engine", "Engine", "Engine").tree).toEqual(
    column([
      [0.5, "Engine"],
      [0.5, pair("Engine 2", "Engine 3")],
    ]),
  );
  expect(add(noTiles, ...Array(4).fill("Database")).tree).toEqual(
    column([
      [0.5, pair("Database", "Database 2")],
      [0.5, pair("Database 3", "Database 4")],
    ]),
  );
});

test("the comments stand directly under the notation with 22 percent of the height of both", () => {
  expect(add(startTiling, "Comments").tree).toEqual(
    row([
      [0.46, "Board"],
      [
        0.54,
        column([
          [0.78, "Notation"],
          [0.22, "Comments"],
        ]),
      ],
    ]),
  );
});

test("the block of notation and comments stands where the notation stands alone", () => {
  const block = column([
    [0.78, "Notation"],
    [0.22, "Comments"],
  ]);
  const one = add(startTiling, "Comments", "Database");
  const two = add(one, "Database");
  const three = add(two, "Database");
  const third = 0.3333;

  expect(rounded(one.tree)).toEqual(
    row([
      [0.46, "Board"],
      [
        0.54,
        column([
          [0.429, "Notation"],
          [0.121, "Comments"],
          [0.45, "Database"],
        ]),
      ],
    ]),
  );
  expect(rounded(two.tree)).toEqual(
    row([
      [0.46, "Board"],
      [
        0.54,
        column([
          [0.39, "Notation"],
          [0.11, "Comments"],
          [
            0.5,
            row([
              [0.5, "Database"],
              [0.5, "Database 2"],
            ]),
          ],
        ]),
      ],
    ]),
  );
  expect(rounded(three.tree)).toEqual(
    row([
      [0.38, "Board"],
      [0.27, block],
      [
        0.35,
        column([
          [third, "Database"],
          [third, "Database 2"],
          [third, "Database 3"],
        ]),
      ],
    ]),
  );
  expect(rounded(close(one, "Board").tree)).toEqual(
    row([
      [0.4, block],
      [0.6, "Database"],
    ]),
  );
});

test("without the notation the comments are a tile of its zone, before the databases", () => {
  const tiling = add(
    close(startTiling, "Notation"),
    "Database",
    "Comments",
    "Engine",
  );

  expect(rounded(tiling.tree)).toEqual(
    row([
      [
        0.46,
        column([
          [0.82, "Board"],
          [0.18, "Engine"],
        ]),
      ],
      [
        0.54,
        column([
          [0.5, "Comments"],
          [0.5, "Database"],
        ]),
      ],
    ]),
  );
  expect(close(tiling, "Database", "Engine").tree).toEqual(
    row([
      [0.46, "Board"],
      [0.54, "Comments"],
    ]),
  );
});

test("the rectangles of the start fill the page with a gap of 6 pixels", () => {
  expect(drawn(startTiling)).toEqual({
    needs: { width: 478, height: 282 },
    rectangles: {
      Board: { x: 6, y: 6, width: 485, height: 708 },
      Notation: { x: 497, y: 6, width: 569, height: 708 },
    },
    gaps: [
      {
        split: [],
        after: 0,
        direction: "row",
        x: 491,
        y: 6,
        width: 6,
        height: 708,
        sizes: [485, 569],
        back: 255,
        forward: 339,
      },
    ],
    tree: row([
      [485 / 1054, "Board"],
      [569 / 1054, "Notation"],
    ]),
  });
});

test("every tile of a nested tree gets one rectangle", () => {
  const tiling = add(startTiling, "Engine", "Database", "Database");

  expect(drawn(tiling).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 485, height: 576 },
    Engine: { x: 6, y: 588, width: 485, height: 126 },
    Notation: { x: 497, y: 6, width: 569, height: 351 },
    Database: { x: 497, y: 363, width: 282, height: 351 },
    "Database 2": { x: 785, y: 363, width: 281, height: 351 },
  });
});

test("no part gets less than its minimum, and the other parts share the rest", () => {
  const tiling = add(startTiling, "Engine");

  expect(drawn(tiling, narrow).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 270, height: 576 },
    Engine: { x: 6, y: 588, width: 270, height: 126 },
    Notation: { x: 282, y: 6, width: 272, height: 708 },
  });
});

test("on a page that is too small the tiles keep their minimum sizes and need more than the page", () => {
  const { needs, rectangles } = drawn(startTiling, { width: 400, height: 200 });

  expect(needs).toEqual({ width: 478, height: 282 });
  expect(rectangles).toEqual({
    Board: { x: 6, y: 6, width: 230, height: 270 },
    Notation: { x: 242, y: 6, width: 230, height: 270 },
  });
});

test("no tile has no rectangle", () => {
  expect(drawn(noTiles)).toEqual({
    needs: { width: 0, height: 0 },
    rectangles: {},
    gaps: [],
    tree: undefined,
  });
});

test("a drag at a gap moves it by the distance and makes the layout custom", () => {
  const resized = resizeAtGap(startTiling, gapAt(startTiling, [], 0), 100);

  expect(resized.layout).toBe("Custom");
  expect(drawn(resized).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 708 },
    Notation: { x: 597, y: 6, width: 469, height: 708 },
  });
});

test("a drag of no distance changes nothing", () => {
  expect(resizeAtGap(startTiling, gapAt(startTiling, [], 0), 0)).toBe(
    startTiling,
  );
});

test("a drag stops where a tile reaches its minimum size", () => {
  const gap = gapAt(startTiling, [], 0);

  expect(drawn(resizeAtGap(startTiling, gap, -1000)).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 230, height: 708 },
    Notation: { x: 242, y: 6, width: 824, height: 708 },
  });
  expect(drawn(resizeAtGap(startTiling, gap, 1000)).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 824, height: 708 },
    Notation: { x: 836, y: 6, width: 230, height: 708 },
  });
});

test("a drag resizes only the two parts beside the gap", () => {
  const tiling = add(startTiling, "Database", "Database", "Database");

  expect(drawn(tiling).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 398, height: 708 },
    Notation: { x: 410, y: 6, width: 283, height: 708 },
    Database: { x: 699, y: 6, width: 367, height: 232 },
    "Database 2": { x: 699, y: 244, width: 367, height: 232 },
    "Database 3": { x: 699, y: 482, width: 367, height: 232 },
  });
  const resized = resizeAtGap(tiling, gapAt(tiling, [], 1), -100);
  expect(drawn(resized).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 398, height: 708 },
    Notation: { x: 410, y: 6, width: 230, height: 708 },
    Database: { x: 646, y: 6, width: 420, height: 232 },
    "Database 2": { x: 646, y: 244, width: 420, height: 232 },
    "Database 3": { x: 646, y: 482, width: 420, height: 232 },
  });
});

test("evening out gives every part of the split the same share and makes the layout custom", () => {
  const tiling = add(startTiling, "Database", "Database", "Database");
  const even = evenOut(tiling, gapAt(tiling, [], 0));
  const third = 0.3333;

  expect(even.layout).toBe("Custom");
  expect(rounded(even.tree)).toEqual(
    row([
      [third, "Board"],
      [third, "Notation"],
      [
        third,
        column([
          [third, "Database"],
          [third, "Database 2"],
          [third, "Database 3"],
        ]),
      ],
    ]),
  );
  expect(
    drawn(evenOut(startTiling, gapAt(startTiling, [], 0))).rectangles,
  ).toEqual({
    Board: { x: 6, y: 6, width: 527, height: 708 },
    Notation: { x: 539, y: 6, width: 527, height: 708 },
  });
});

test("evening out a split with equal shares changes nothing", () => {
  const tiling = add(startTiling, "Database", "Database");

  expect(evenOut(tiling, gapAt(tiling, [1, 1], 0))).toBe(tiling);
});

test("laying out automatically places a custom layout again by the kinds of its tiles", () => {
  const tiling = add(custom(startTiling), "Engine", "Engine");

  expect(tiling.layout).toBe("Custom");
  const automatic = layOutAutomatically(tiling);
  expect(automatic.layout).toBe("Automatic");
  expect(automatic.tiles).toEqual(tiling.tiles);
  expect(rounded(automatic.tree)).toEqual(
    row([
      [
        0.46,
        column([
          [0.64, "Board"],
          [0.18, "Engine"],
          [0.18, "Engine 2"],
        ]),
      ],
      [0.54, "Notation"],
    ]),
  );
});

test("in a custom layout the first engine stands under the board with 26 percent of its height", () => {
  const tiling = add(custom(startTiling), "Engine");

  expect(tiling.layout).toBe("Custom");
  expect(rounded(tiling.tree)).toEqual(
    row([
      [
        0.555,
        column([
          [0.74, "Board"],
          [0.26, "Engine"],
        ]),
      ],
      [0.445, "Notation"],
    ]),
  );
  expect(drawn(tiling).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 519 },
    Engine: { x: 6, y: 531, width: 585, height: 183 },
    Notation: { x: 597, y: 6, width: 469, height: 708 },
  });
});

test("in a custom layout a new tile stands beside its fellow when the fellow is too low for both", () => {
  const tiling = add(custom(startTiling), "Engine", "Engine");

  expect(drawn(tiling).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 519 },
    Engine: { x: 6, y: 531, width: 290, height: 183 },
    "Engine 2": { x: 302, y: 531, width: 289, height: 183 },
    Notation: { x: 597, y: 6, width: 469, height: 708 },
  });
});

test("in a custom layout a new tile takes the lower half of a fellow that is high enough", () => {
  const start = custom(startTiling, high);
  const one = addTile(start, "Engine", drawn(start, high));
  const two = addTile(one, "Engine", drawn(one, high));

  expect(drawn(one, high).rectangles).toMatchObject({
    Engine: { x: 6, y: 887, width: 585, height: 307 },
  });
  expect(rounded(two.tree)).toEqual(
    row([
      [
        0.555,
        column([
          [0.744, "Board"],
          [0.128, "Engine"],
          [0.128, "Engine 2"],
        ]),
      ],
      [0.445, "Notation"],
    ]),
  );
});

test("in a custom layout a new tile below a tile of a column takes the new gap from that tile alone", () => {
  const start = custom(startTiling, high);
  const one = addTile(start, "Engine", drawn(start, high));
  const two = addTile(one, "Engine", drawn(one, high));

  expect(drawn(one, high).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 875 },
    Engine: { x: 6, y: 887, width: 585, height: 307 },
    Notation: { x: 597, y: 6, width: 469, height: 1188 },
  });
  expect(drawn(two, high).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 875 },
    Engine: { x: 6, y: 887, width: 585, height: 151 },
    "Engine 2": { x: 6, y: 1044, width: 585, height: 150 },
    Notation: { x: 597, y: 6, width: 469, height: 1188 },
  });
});

test("in a custom layout a new tile takes half of the largest tile of its zone when its kind is not open", () => {
  const tiling = add(custom(startTiling), "Engine", "Endgame tablebase");

  expect(drawn(tiling).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 519 },
    Engine: { x: 6, y: 531, width: 290, height: 183 },
    "Endgame tablebase": { x: 302, y: 531, width: 289, height: 183 },
    Notation: { x: 597, y: 6, width: 469, height: 708 },
  });
});

test("in a custom layout the first database stands under the notation with 45 percent", () => {
  expect(rounded(add(custom(startTiling), "Database").tree)).toEqual(
    row([
      [0.555, "Board"],
      [
        0.445,
        column([
          [0.55, "Notation"],
          [0.45, "Database"],
        ]),
      ],
    ]),
  );
});

test("in a custom layout a board that is switched on takes 40 percent at the left of a row", () => {
  const tiling = custom(
    add(close(startTiling, "Board"), "Database", "Database"),
  );

  expect(rounded(add(tiling, "Board").tree)).toEqual(
    row([
      [0.4, "Board"],
      [0.2972, "Notation"],
      [
        0.3028,
        column([
          [0.5, "Database"],
          [0.5, "Database 2"],
        ]),
      ],
    ]),
  );
});

test("in a custom layout a board that is switched on takes 42 percent when the page is not a row", () => {
  const tiling = close(custom(startTiling), "Board");

  expect(tiling).toEqual({
    tiles: [{ name: "Notation", kind: "Notation" }],
    tree: "Notation",
    layout: "Custom",
  });
  expect(add(tiling, "Board").tree).toEqual(
    row([
      [0.42, "Board"],
      [0.58, "Notation"],
    ]),
  );
});

test("in a custom layout a notation that is switched on stands right of the column that holds the board", () => {
  const tiling = custom(
    add(close(startTiling, "Notation"), "Engine", "Database"),
  );

  expect(rounded(add(tiling, "Notation").tree)).toEqual(
    row([
      [
        0.3996,
        column([
          [0.8205, "Board"],
          [0.1795, "Engine"],
        ]),
      ],
      [0.28, "Notation"],
      [0.3204, "Database"],
    ]),
  );
});

test("in a custom layout a notation that is switched on takes 30 percent at the right edge when no column holds the board", () => {
  const tiling = close(custom(startTiling), "Notation");

  expect(add(tiling, "Notation").tree).toEqual(
    row([
      [0.7, "Board"],
      [0.3, "Notation"],
    ]),
  );
});

test("in a custom layout without board and notation a new tile stands under the largest tile with 40 percent", () => {
  const tiling = close(
    custom(add(startTiling, "Database")),
    "Board",
    "Notation",
  );

  expect(tiling.tree).toBe("Database");
  expect(add(tiling, "Engine").tree).toEqual(
    column([
      [0.6, "Database"],
      [0.4, "Engine"],
    ]),
  );
});

test("in a custom layout a closed tile gives its space to the neighbour before it, or after it when it was first", () => {
  const tiling = resizeAtGap(
    add(startTiling, "Database", "Database", "Database"),
    gapAt(add(startTiling, "Database", "Database", "Database"), [], 0),
    50,
  );
  const besideDatabases = (databases: unknown) =>
    row([
      [0.4275, "Board"],
      [0.2223, "Notation"],
      [0.3502, databases],
    ]);

  expect(rounded(close(tiling, "Database 2").tree)).toEqual(
    besideDatabases(
      column([
        [0.6695, "Database"],
        [0.3305, "Database 3"],
      ]),
    ),
  );
  expect(rounded(close(tiling, "Database").tree)).toEqual(
    besideDatabases(
      column([
        [0.6695, "Database 2"],
        [0.3305, "Database 3"],
      ]),
    ),
  );
  expect(close(tiling, "Database").layout).toBe("Custom");
});

test("in a custom layout a closed tile of a column gives its gap to the same neighbour, and no other tile changes", () => {
  const start = custom(startTiling, high);
  const one = addTile(start, "Engine", drawn(start, high));
  const two = addTile(one, "Engine", drawn(one, high));
  const closed = (name: string) =>
    drawn(closeTile(two, name, drawn(two, high)), high).rectangles;

  expect(closed("Engine 2")).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 875 },
    Engine: { x: 6, y: 887, width: 585, height: 307 },
    Notation: { x: 597, y: 6, width: 469, height: 1188 },
  });
  expect(closed("Engine")).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 1032 },
    "Engine 2": { x: 6, y: 1044, width: 585, height: 150 },
    Notation: { x: 597, y: 6, width: 469, height: 1188 },
  });
});

test("in a custom layout the tiles that a closed tile leaves alone in its column join the row, and no other tile changes", () => {
  const tiling = add(custom(startTiling), "Engine", "Engine");

  expect(drawn(tiling).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 585, height: 519 },
    Engine: { x: 6, y: 531, width: 290, height: 183 },
    "Engine 2": { x: 302, y: 531, width: 289, height: 183 },
    Notation: { x: 597, y: 6, width: 469, height: 708 },
  });
  expect(drawn(close(tiling, "Board")).rectangles).toEqual({
    Engine: { x: 6, y: 6, width: 290, height: 708 },
    "Engine 2": { x: 302, y: 6, width: 289, height: 708 },
    Notation: { x: 597, y: 6, width: 469, height: 708 },
  });
});

test("closing in a custom layout starts from the sizes on the page, so no other gap moves", () => {
  const withEngine = add(startTiling, "Engine");
  const tiling = resizeAtGap(withEngine, gapAt(withEngine, [0], 0, narrow), 10);

  const closed = closeTile(tiling, "Engine", drawn(tiling, narrow));

  expect(rounded(closed.tree)).toEqual(
    row([
      [0.4982, "Board"],
      [0.5018, "Notation"],
    ]),
  );
  expect(drawn(closed, narrow).rectangles).toEqual({
    Board: { x: 6, y: 6, width: 270, height: 708 },
    Notation: { x: 282, y: 6, width: 272, height: 708 },
  });
});

test("closing and reopening engines always reuses free slots in the ten-tile limit", () => {
  let full = add(noTiles, ...Array<TileKind>(10).fill("Engine"));
  for (let iteration = 0; iteration < 12; iteration++) {
    for (const slot of ["Engine", "Engine 5", "Engine 10"]) {
      expect(mayAdd(full, "Engine")).toBe(false);
      full = add(close(full, slot), "Engine");
      expect(full.tiles.at(-1)?.name).toBe(slot);
    }
  }
  expect(readTiling(full)?.tiles).toEqual(full.tiles);
});
