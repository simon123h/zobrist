import { components } from "../components/list";

type Size = { readonly width: number; readonly height: number };
export type Rectangle = Size & { readonly x: number; readonly y: number };

type Kind = { limit: number; zone: "Board" | "Notation"; minimum: Size };

export const faces = components.filter((component) => "beside" in component);
const ofComponents = faces.map((component) => component.beside.tile);
export type TileKind = "Board" | (typeof ofComponents)[number]["name"];

/**
 * The kinds of tiles: the board, which is no component, and one kind for each component with
 * a face, in the order of the list. A zone has the name of its main tile, and in the automatic
 * layout the tiles of a zone stand in the order of the kinds.
 */
export const kinds = Object.fromEntries<Kind>([
  ["Board", { limit: 1, zone: "Board", minimum: { width: 230, height: 270 } }],
  ...ofComponents.map(({ name, ...kind }) => [name, kind] as const),
  // Object.fromEntries forgets which keys it got.
]) as Readonly<Record<TileKind, Kind>>;
const kindOrder = Object.keys(kinds) as TileKind[];
const pageLimit = 10;

/** The name is the identity of a tile: no two open tiles share one. */
export type Tile = {
  readonly name: string;
  readonly kind: TileKind;
  /** The reference face that Compare reuses, even after a manual resize. */
  readonly comparison?: true;
};

type Direction = "row" | "column";
type Split<Along extends Direction> = {
  readonly direction: Along;
  readonly parts: readonly [Part<Along>, Part<Along>, ...Part<Along>[]];
};
type Part<Along extends Direction> = {
  readonly share: number;
  readonly tree: string | Split<Along extends "row" ? "column" : "row">;
};
/**
 * A leaf is the name of a tile. A split has two or more parts, its shares add up to one, and
 * no part of it is a split in the same direction.
 */
export type Tree = string | Split<"row"> | Split<"column">;

export type Tiling = {
  /** In the order in which they were added. */
  readonly tiles: readonly Tile[];
  readonly tree: Tree | undefined;
  readonly layout: "Automatic" | "Compare" | "Custom";
};

/** The gap between two parts of one split, as it is drawn. */
export type Gap = Rectangle & {
  /** The way from the root to the split: the place of a part at each step. */
  readonly split: readonly number[];
  /** The gap follows this part of the split. */
  readonly after: number;
  readonly direction: Direction;
  /** The drawn sizes of the parts of the split, along its direction. */
  readonly sizes: readonly number[];
  /** How far the gap moves to the start and to the end before a tile is at its minimum. */
  readonly back: number;
  readonly forward: number;
  /** Preserve the other split's responsive shares when the first drag makes Compare custom. */
  readonly comparisonTree?: Tree;
};

export type Arrangement = {
  /** The smallest page that holds every tile at its minimum size. */
  readonly needs: Size;
  readonly rectangles: Readonly<Record<string, Rectangle>>;
  readonly gaps: readonly Gap[];
  /** The tree with the shares that are drawn. A minimum can hold a part above its share. */
  readonly tree: Tree | undefined;
};

type LoosePart = { readonly share: number; readonly tree: Tree | undefined };

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

const lengthAlong = (direction: Direction) =>
  direction === "row" ? "width" : "height";

/**
 * What an add or a close in a custom layout takes from the page: the size of the tile that
 * it splits or closes, and the gap between two tiles. A share is a part of the pixels of the
 * tiles alone, so a split that gets or loses a gap keeps its other parts in place only when
 * its shares count that gap.
 */
type Touched = { readonly size: Size; readonly gap: number };

function touchedOn({ rectangles, gaps }: Arrangement, name: string): Touched {
  const [between] = gaps;
  return {
    size: rectangles[name] ?? { width: 0, height: 0 },
    gap: between?.[lengthAlong(between.direction)] ?? 0,
  };
}

/** The share of a part of `length` pixels when it and its split get `pixels` more. */
const stretched = (share: number, length: number, pixels: number) =>
  length > 0 ? (share * (length + pixels)) / length : share;

/**
 * Every split is built here, so no function returns a tree that breaks a rule. Drops a part
 * without a tree, takes the parts of a part in the same direction in, and returns the tree of
 * a single part in place of a split. With `touched`, a part that is taken in is as long as
 * the touched tile, and the gaps between its parts come out of that length.
 */
function split(
  direction: Direction,
  loose: readonly LoosePart[],
  touched?: Touched,
): Tree | undefined {
  const parts = loose.flatMap(({ share, tree }) => {
    if (tree === undefined) return [];
    if (typeof tree === "string" || tree.direction !== direction)
      return [{ share, tree }];
    const kept = touched
      ? stretched(
          share,
          touched.size[lengthAlong(direction)],
          -touched.gap * (tree.parts.length - 1),
        )
      : share;
    return tree.parts.map((inner): { share: number; tree: Tree } => ({
      share: kept * inner.share,
      tree: inner.tree,
    }));
  });
  const [first, second] = parts;
  if (first === undefined || second === undefined) return first?.tree;
  const total = sum(parts.map(({ share }) => share));
  return {
    direction,
    parts: parts.map(({ share, tree }) => ({ share: share / total, tree })),
    // The type checker cannot see that the steps above leave two or more parts in other directions.
  } as unknown as Tree;
}

const equalParts = (
  direction: Direction,
  trees: readonly (Tree | undefined)[],
) =>
  split(
    direction,
    trees.map((tree) => ({ share: 1, tree })),
  );

/** Rows of `columns` tiles under each other. A remainder stands in the first row. */
function grid(names: readonly string[], columns: number) {
  const first = names.length % columns || columns;
  const rows = [names.slice(0, first)];
  for (let start = first; start < names.length; start += columns)
    rows.push(names.slice(start, start + columns));
  return equalParts(
    "column",
    rows.map((row) => equalParts("row", row)),
  );
}

function automatic(tiles: readonly Tile[]): Tiling {
  const inKindOrder = tiles.toSorted(
    (one, other) => kindOrder.indexOf(one.kind) - kindOrder.indexOf(other.kind),
  );
  const others = (zone: Kind["zone"]) =>
    inKindOrder
      .filter(({ kind }) => kinds[kind].zone === zone && kind !== zone)
      .map(({ name }) => name);
  const board = tiles.find(({ kind }) => kind === "Board")?.name;
  const notation = tiles.find(({ kind }) => kind === "Notation")?.name;
  const comments = tiles.find(({ kind }) => kind === "Comments")?.name;
  const underBoard = others("Board");
  // The comments stand directly under the notation, and the two are one block. Without the
  // notation they are the first tile of its zone.
  const notationBlock =
    notation &&
    split("column", [
      { share: 0.78, tree: notation },
      { share: 0.22, tree: comments },
    ]);
  const databases = others("Notation").filter((name) => name !== comments);
  const byNotation =
    notation === undefined && comments !== undefined
      ? [comments, ...databases]
      : databases;
  const stack = (names: readonly string[]) => equalParts("column", names);
  const block = (names: readonly string[]) =>
    names.length <= 4 ? stack(names) : grid(names, 2);
  const square = (names: readonly string[]) =>
    grid(names, Math.ceil(Math.sqrt(names.length)));
  const rightZoneIsEmpty = notation === undefined && byNotation.length === 0;

  let leftZone: Tree | undefined;
  if (board === undefined)
    leftZone = rightZoneIsEmpty ? square(underBoard) : block(underBoard);
  else if (rightZoneIsEmpty)
    leftZone = split("row", [
      { share: 0.6, tree: board },
      { share: 0.4, tree: block(underBoard) },
    ]);
  else {
    const rows =
      underBoard.length <= 2
        ? underBoard.length
        : Math.ceil(underBoard.length / 2);
    const share = rows * (rows <= 2 ? 0.18 : rows === 3 ? 0.16 : 0.14);
    leftZone = split("column", [
      { share: 1 - share, tree: board },
      {
        share,
        tree: underBoard.length <= 2 ? stack(underBoard) : grid(underBoard, 2),
      },
    ]);
  }

  let columns: LoosePart[];
  const leftShare = board === undefined ? 0.4 : 0.46;
  const beside = (rightZone: Tree | undefined) => [
    { share: leftShare, tree: leftZone },
    { share: 1 - leftShare, tree: rightZone },
  ];
  if (notation === undefined)
    columns = beside(
      leftZone === undefined
        ? square(byNotation)
        : byNotation.length <= 3
          ? stack(byNotation)
          : grid(byNotation, 2),
    );
  else if (leftZone === undefined)
    columns = [
      { share: 0.4, tree: notationBlock },
      { share: 0.6, tree: block(byNotation) },
    ];
  else if (byNotation.length <= 1)
    columns = beside(
      split("column", [
        { share: 0.55, tree: notationBlock },
        { share: 0.45, tree: byNotation[0] },
      ]),
    );
  else if (byNotation.length === 2)
    columns = beside(
      split("column", [
        { share: 0.5, tree: notationBlock },
        { share: 0.5, tree: equalParts("row", byNotation) },
      ]),
    );
  else if (byNotation.length <= 5)
    columns = [
      { share: 0.38, tree: leftZone },
      { share: 0.27, tree: notationBlock },
      { share: 0.35, tree: stack(byNotation) },
    ];
  else {
    const half = Math.ceil(byNotation.length / 2);
    columns = [
      { share: 0.32, tree: leftZone },
      { share: 0.2, tree: notationBlock },
      { share: 0.24, tree: stack(byNotation.slice(0, half)) },
      { share: 0.24, tree: stack(byNotation.slice(half)) },
    ];
  }
  return { tiles, tree: split("row", columns), layout: "Automatic" };
}

export const startTiling = automatic([
  { name: "Board", kind: "Board" },
  { name: "Notation", kind: "Notation" },
]);

const tileName = (kind: TileKind, number: number) =>
  number === 1 ? kind : `${kind} ${number}`;

function newTile(tiles: readonly Tile[], kind: TileKind): Tile {
  let name = tileName(kind, 1);
  for (let number = 2; tiles.some((tile) => tile.name === name); number += 1)
    name = tileName(kind, number);
  return { name, kind };
}

const tileKinds = new Map(
  kindOrder.flatMap((kind) =>
    Array.from(
      { length: Math.min(pageLimit, kinds[kind].limit) },
      (_, index) => [tileName(kind, index + 1), kind] as const,
    ),
  ),
);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Rebuild the saved tree with fresh face identities. Tile numbers may have gaps after a close. */
export function readTiling(value: unknown): Tiling | undefined {
  if (!record(value)) return;
  const { layout, tiles: stored, tree: root } = value;
  if (layout !== "Automatic" && layout !== "Compare" && layout !== "Custom")
    return;
  if (!Array.isArray(stored) || !stored.length || stored.length > pageLimit)
    return;
  const tiles: Tile[] = [];
  const names = new Set<string>();
  let comparing = false;
  for (const tile of stored) {
    if (!record(tile)) return;
    const { name, comparison, manual, kind: storedKind } = tile;
    if (typeof name !== "string" || names.has(name)) return;
    const kind = tileKinds.get(name);
    if (!kind || kind !== storedKind) return;
    // Layouts saved by earlier versions mark an engine tile that the player added.
    if (
      manual !== undefined &&
      (manual !== true || kind !== "Engine" || comparison !== undefined)
    )
      return;
    if (comparison !== undefined) {
      if (comparison !== true || kind !== "Database" || comparing) return;
      comparing = true;
      tiles.push({ name, kind, comparison });
    } else tiles.push({ name, kind });
    names.add(name);
  }
  if (
    layout === "Compare" &&
    (!comparing || !names.has("Board") || !names.has("Notation"))
  )
    return;

  function branch(
    node: unknown,
    depth: number,
    parent?: Direction,
  ): Tree | undefined {
    if (typeof node === "string") return names.delete(node) ? node : undefined;
    if (!record(node) || depth >= tiles.length) return;
    const { direction, parts } = node;
    if ((direction !== "row" && direction !== "column") || direction === parent)
      return;
    if (!Array.isArray(parts) || parts.length < 2 || parts.length > names.size)
      return;
    const children: LoosePart[] = [];
    let total = 0;
    for (const part of parts) {
      if (!record(part)) return;
      const { share, tree: child } = part;
      if (typeof share !== "number" || !(share > 0 && share < 1)) return;
      const tree = branch(child, depth + 1, direction);
      if (!tree) return;
      total += share;
      children.push({ share, tree });
    }
    return Math.abs(total - 1) < 1e-9 ? split(direction, children) : undefined;
  }
  const tree = branch(root, 1);
  if (!tree || names.size) return;
  return { tiles, tree, layout };
}

function comparisonTree(tiles: readonly Tile[], page?: Size, gap = 0) {
  const upper = tiles.filter((tile) => !tile.comparison);
  const database = tiles.find((tile) => tile.comparison);
  const top = page && page.width < page.height ? 0.67 : 0.63;
  let work = automatic(upper).tree;
  if (page && upper.length === 2) {
    // Leave room for both player rows. On a narrow half of a split keep notation readable.
    const side = Math.round((page.height - 3 * gap) * top) - 42;
    const share = Math.max(
      0.3,
      Math.min(0.56, side / Math.max(1, page.width - 3 * gap)),
    );
    work = split("row", [
      { share, tree: "Board" },
      { share: 1 - share, tree: "Notation" },
    ]);
  }
  return split("column", [
    { share: top, tree: work },
    { share: 1 - top, tree: database?.name },
  ]);
}

/** Reapplying Compare restores its proportions, keeping other open references and tasks. */
export function compareTiles(tiling: Tiling): Tiling | undefined {
  if (!faces.some(({ beside }) => "startComparison" in beside))
    return undefined;
  const tiles = [...tiling.tiles];
  for (const kind of ["Board", "Notation"] as const)
    if (!tiles.some((tile) => tile.kind === kind))
      tiles.push(newTile(tiles, kind));
  if (!tiles.some((tile) => tile.comparison))
    tiles.push({ ...newTile(tiles, "Database"), comparison: true });
  if (tiles.length > pageLimit) return undefined;
  return { tiles, tree: comparisonTree(tiles), layout: "Compare" };
}

export function layOutAutomatically({ tiles }: Tiling): Tiling {
  return automatic(tiles);
}

export function mayAdd({ tiles }: Tiling, kind: TileKind) {
  return (
    // The web app leaves components out of the list, and their kinds of tiles with them.
    kindOrder.includes(kind) &&
    tiles.length < pageLimit &&
    tiles.filter((tile) => tile.kind === kind).length < kinds[kind].limit
  );
}

const namesIn = (tree: Tree): string[] =>
  typeof tree === "string"
    ? [tree]
    : tree.parts.flatMap((part) => namesIn(part.tree));

export const sides = ["left", "right", "above", "below"] as const;
type Side = (typeof sides)[number];
const alongSide = (side: Side) =>
  side === "right" || side === "left" ? "row" : "column";
const beforeTarget = (side: Side) => side === "left" || side === "above";

/** The tree with `name` at one side of the tile `target`, where it takes `share` of the space of both. */
function placedBeside(
  tree: Tree,
  name: string,
  target: string,
  side: Side,
  share: number,
  touched: Touched,
): Tree | undefined {
  if (typeof tree === "string") {
    if (tree !== target) return tree;
    const pair = [
      { share: 1 - share, tree },
      { share, tree: name },
    ];
    return split(alongSide(side), beforeTarget(side) ? pair.reverse() : pair);
  }
  return split(
    tree.direction,
    tree.parts.map((part) => ({
      share: part.share,
      tree: placedBeside(part.tree, name, target, side, share, touched),
    })),
    touched,
  );
}

/** In a custom layout a new tile splits one tile that is there, or stands at an edge of the page. */
function placedInCustom(
  tile: Tile,
  others: readonly Tile[],
  drawn: Arrangement,
): Tree | undefined {
  const { tree, rectangles } = drawn;
  const [first] = others;
  if (tree === undefined || first === undefined) return tile.name;
  const columns =
    typeof tree !== "string" && tree.direction === "row" ? tree.parts : [];
  if (tile.kind === "Board")
    return split("row", [
      { share: columns.length ? 0.4 : 0.42, tree: tile.name },
      { share: columns.length ? 0.6 : 0.58, tree },
    ]);
  if (tile.kind === "Notation") {
    const boardColumn = columns.findIndex((part) =>
      namesIn(part.tree).includes("Board"),
    );
    if (boardColumn < 0)
      return split("row", [
        { share: 0.7, tree },
        { share: 0.3, tree: tile.name },
      ]);
    return split(
      "row",
      columns.flatMap((part, place): LoosePart[] => [
        { share: part.share * 0.72, tree: part.tree },
        ...(place === boardColumn ? [{ share: 0.28, tree: tile.name }] : []),
      ]),
    );
  }
  const area = ({ name }: Tile) => {
    const rectangle = rectangles[name];
    return rectangle ? rectangle.width * rectangle.height : 0;
  };
  const largest = (tiles: readonly Tile[]) =>
    tiles.reduce<Tile | undefined>(
      (best, each) =>
        best === undefined || area(each) > area(best) ? each : best,
      undefined,
    );
  const beside = (target: Tile, side: "right" | "below", share: number) =>
    placedBeside(
      tree,
      tile.name,
      target.name,
      side,
      share,
      touchedOn(drawn, target.name),
    );
  const { zone, minimum } = kinds[tile.kind];
  const ofZone = others.filter(
    ({ kind }) => kinds[kind].zone === zone && kind !== zone,
  );
  const ofKind = ofZone.filter(({ kind }) => kind === tile.kind);
  const fellow = largest(ofKind.length ? ofKind : ofZone);
  if (fellow !== undefined) {
    const rectangle = rectangles[fellow.name];
    const ofFellow = kinds[fellow.kind].minimum;
    const twoHeights = ofFellow.height + minimum.height;
    const tooLowForBoth =
      rectangle !== undefined &&
      rectangle.height < twoHeights * 1.2 &&
      rectangle.height / twoHeights <
        rectangle.width / (ofFellow.width + minimum.width);
    return beside(fellow, tooLowForBoth ? "right" : "below", 0.5);
  }
  const main = others.find(({ kind }) => kind === zone);
  return beside(
    main ?? largest(others) ?? first,
    "below",
    main === undefined ? 0.4 : zone === "Board" ? 0.26 : 0.45,
  );
}

/** `drawn` is the tiling as the page shows it. A custom layout starts from its sizes. */
export function addTile(
  tiling: Tiling,
  kind: TileKind,
  drawn: Arrangement,
): Tiling {
  const tile = newTile(tiling.tiles, kind);
  const tiles = [...tiling.tiles, tile];
  return tiling.layout === "Automatic"
    ? automatic(tiles)
    : {
        tiles,
        tree: placedInCustom(tile, tiling.tiles, drawn),
        layout: "Custom",
      };
}

/**
 * The space of a closed tile and of the gap beside it goes to the part before it, or to the
 * part after it when it was the first.
 */
function without(
  tree: Tree,
  name: string,
  touched: Touched,
  target?: string,
): Tree | undefined {
  if (typeof tree === "string") return tree === name ? undefined : tree;
  const closed = tree.parts.findIndex((part) => part.tree === name);
  const freed = stretched(
    tree.parts[closed]?.share ?? 0,
    touched.size[lengthAlong(tree.direction)],
    touched.gap,
  );
  // When moving next to a sibling, give that sibling the room we will split again.
  const sibling = tree.parts.findIndex((part) => part.tree === target);
  const heir = sibling >= 0 ? sibling : closed === 0 ? 1 : closed - 1;
  return split(
    tree.direction,
    tree.parts.map((part, place) =>
      place === closed
        ? { share: 0, tree: undefined }
        : {
            share: part.share + (place === heir ? freed : 0),
            tree: without(part.tree, name, touched, target),
          },
    ),
    touched,
  );
}

/** `drawn` is the tiling as the page shows it. A custom layout starts from its sizes. */
export function closeTile(
  tiling: Tiling,
  name: string,
  drawn: Arrangement,
): Tiling {
  const tiles = tiling.tiles.filter((tile) => tile.name !== name);
  return tiling.layout === "Automatic"
    ? automatic(tiles)
    : {
        tiles,
        tree: drawn.tree && without(drawn.tree, name, touchedOn(drawn, name)),
        layout: "Custom",
      };
}

export type TileMove = {
  /** The tile that the moved one lands beside. Without one it lands at the edge of the page. */
  readonly target: string | undefined;
  readonly side: Side;
  readonly result: Tiling;
  readonly preview: Rectangle;
};

/** Reordering siblings in the same row or column keeps even unequal sizes. */
function reordered(
  tree: Tree,
  name: string,
  target: string,
  side: Side,
): Tree | undefined {
  if (typeof tree === "string") return undefined;
  const source = tree.parts.find((part) => part.tree === name);
  if (source) {
    if (tree.direction !== alongSide(side)) return undefined;
    const parts = tree.parts.filter((part) => part !== source);
    const anchor = parts.findIndex((part) => part.tree === target);
    if (anchor < 0) return undefined;
    const place = beforeTarget(side) ? anchor : anchor + 1;
    if (tree.parts[place] === source) return tree;
    parts.splice(place, 0, source);
    return split(tree.direction, parts);
  }
  for (const part of tree.parts) {
    const next = reordered(part.tree, name, target, side);
    if (!next) continue;
    if (next === part.tree) return tree;
    return split(
      tree.direction,
      tree.parts.map((each) =>
        each === part ? { ...each, tree: next } : each,
      ),
    );
  }
  return undefined;
}

/**
 * The tree with `name` along a whole edge of the page. It keeps its size in the other direction
 * up to a third of the page, so a tile that was as high as the page does not fill it.
 */
function placedAtPageEdge(
  drawn: Arrangement,
  name: string,
  side: Side,
  page: Size,
): Tree | undefined {
  const { tree } = drawn;
  if (tree === undefined || typeof tree === "string") return tree;
  const direction = alongSide(side);
  const first = beforeTarget(side);
  const source =
    tree.direction === direction &&
    tree.parts.find((part) => part.tree === name);
  if (source) {
    if (tree.parts.at(first ? 0 : -1) === source) return tree;
    const rest = tree.parts.filter((part) => part !== source);
    return split(direction, first ? [source, ...rest] : [...rest, source]);
  }
  const touched = touchedOn(drawn, name);
  const along = lengthAlong(direction);
  const share = Math.min(1 / 3, touched.size[along] / page[along]);
  const pair = [
    { share: 1 - share, tree: without(tree, name, touched) },
    { share, tree: name },
  ];
  return split(direction, first ? pair.reverse() : pair);
}

/** Only offer drops that change the layout and fit on the current page. */
export function tileMoves(
  tiling: Tiling,
  name: string,
  page: Size & { gap: number },
): TileMove[] {
  const drawn = arrange(tiling, page, page.gap);
  if (!drawn.tree || !drawn.rectangles[name]) return [];
  const moves: TileMove[] = [];
  const offer = (
    target: string | undefined,
    side: Side,
    next: Tree | undefined,
  ) => {
    if (next === drawn.tree) return;
    const result: Tiling = {
      tiles: tiling.tiles,
      tree: next,
      layout: "Custom",
    };
    const { rectangles, needs } = arrange(result, page, page.gap);
    const preview = rectangles[name];
    if (preview && needs.width <= page.width && needs.height <= page.height)
      moves.push({ target, side, result, preview });
  };
  // Beside a single other tile every move spans the page anyway.
  if (tiling.tiles.length > 2)
    for (const side of sides)
      offer(undefined, side, placedAtPageEdge(drawn, name, side, page));
  for (const { name: target } of tiling.tiles) {
    if (target === name) continue;
    const tree = without(drawn.tree, name, touchedOn(drawn, name), target);
    if (!tree) continue;
    const rest = arrange({ ...tiling, tree, layout: "Custom" }, page, page.gap);
    for (const side of sides)
      offer(
        target,
        side,
        reordered(drawn.tree, name, target, side) ??
          placedBeside(tree, name, target, side, 0.5, touchedOn(rest, target)),
      );
  }
  return moves;
}

/** How close to the edge of the page, in pixels, a drop goes along the whole edge. */
const pageEdgeReach = 24;

/**
 * The move for a drop of the tile `name` at a point. Close to the edge of the page it goes along
 * that edge. Elsewhere it goes to the nearest edge that the tile under the pointer offers, and a
 * gap belongs to the nearer tile. Over the moving tile itself there is none, so it stays.
 */
export function tileMoveAt(
  moves: readonly TileMove[],
  drawn: Arrangement,
  page: Size,
  name: string,
  x: number,
  y: number,
) {
  const outside = ([, { x: left, y: top, width, height }]: [
    string,
    Rectangle,
  ]) =>
    Math.hypot(
      Math.max(left - x, 0, x - left - width),
      Math.max(top - y, 0, y - top - height),
    );
  const [nearest] = Object.entries(drawn.rectangles).toSorted(
    (one, other) => outside(one) - outside(other),
  );
  if (!nearest) return undefined;
  const [target, rectangle] = nearest;
  const nearestOf = (
    offered: readonly TileMove[],
    { x: left, y: top, width, height }: Rectangle,
    unit: Size,
  ) => {
    const distances = {
      left: (x - left) / unit.width,
      right: (left + width - x) / unit.width,
      above: (y - top) / unit.height,
      below: (top + height - y) / unit.height,
    };
    const [move] = offered.toSorted(
      (one, other) => distances[one.side] - distances[other.side],
    );
    return move && { move, distance: distances[move.side] };
  };
  // The grip is at the upper right of its tile, so at the edges beside it a drag that has
  // hardly begun would already move the tile.
  const atPage = nearestOf(
    moves.filter(
      (move) =>
        move.target === undefined &&
        (target !== name || move.side === "left" || move.side === "below"),
    ),
    { x: 0, y: 0, ...page },
    { width: 1, height: 1 },
  );
  if (atPage && atPage.distance <= pageEdgeReach) return atPage.move;
  return nearestOf(
    moves.filter((move) => move.target === target),
    rectangle,
    rectangle,
  )?.move;
}

function withShares(
  tree: Tree | undefined,
  way: readonly number[],
  share: (place: number) => number,
): Tree | undefined {
  if (tree === undefined || typeof tree === "string") return tree;
  const [step, ...rest] = way;
  return split(
    tree.direction,
    tree.parts.map((part, place) =>
      step === undefined
        ? { share: share(place), tree: part.tree }
        : {
            share: part.share,
            tree:
              place === step ? withShares(part.tree, rest, share) : part.tree,
          },
    ),
  );
}

/**
 * Moves a gap by `distance` pixels, to the start when it is negative, and stops where a tile
 * reaches its minimum size. Only the two parts beside the gap change their size.
 */
export function resizeAtGap(
  tiling: Tiling,
  gap: Gap,
  distance: number,
): Tiling {
  const moved = Math.max(-gap.back, Math.min(gap.forward, distance));
  if (moved === 0) return tiling;
  const size = (place: number) =>
    (gap.sizes[place] ?? 0) +
    (place === gap.after ? moved : place === gap.after + 1 ? -moved : 0);
  return {
    tiles: tiling.tiles,
    tree: withShares(gap.comparisonTree ?? tiling.tree, gap.split, size),
    layout: "Custom",
  };
}

/** Gives every part of the split of a gap the same share. */
export function evenOut(tiling: Tiling, gap: Gap): Tiling {
  const original = gap.comparisonTree ?? tiling.tree;
  const tree = withShares(original, gap.split, () => 1);
  const shares = (of: Tree | undefined): number[] =>
    of === undefined || typeof of === "string"
      ? []
      : of.parts.flatMap((part) => [part.share, ...shares(part.tree)]);
  const before = shares(original);
  return shares(tree).every(
    (share, place) => Math.abs(share - (before[place] ?? 0)) < 1e-6,
  )
    ? tiling
    : { tiles: tiling.tiles, tree, layout: "Custom" };
}

/** Shares `total` by the shares of the parts in whole pixels, and no part gets less than its minimum. */
function distribute<Part extends { share: number; minimum: number }>(
  total: number,
  parts: readonly Part[],
) {
  const held = new Set<Part>();
  let sized = parts.map((part) => ({ ...part, size: part.minimum }));
  for (let again = true; again; ) {
    again = false;
    const rest = total - sum([...held].map(({ minimum }) => minimum));
    const open = sum(
      parts.filter((part) => !held.has(part)).map(({ share }) => share),
    );
    sized = parts.map((part) => {
      const size = held.has(part) ? 0 : (rest * part.share) / open;
      if (size >= part.minimum) return { ...part, size };
      again ||= !held.has(part);
      held.add(part);
      return { ...part, size: part.minimum };
    });
  }
  let edge = 0;
  let end = 0;
  return sized.map((part, place) => {
    const start = end;
    edge += part.size;
    end = place === sized.length - 1 ? total : Math.round(edge);
    return { ...part, size: end - start };
  });
}

/**
 * One rectangle for each tile on a page of this size, with `gap` pixels between two tiles and
 * at the edge of the page. A page that is too small for the minimum sizes gets the rectangles
 * of the page that the tiles need.
 */
export function arrange(
  { tiles, tree: stored, layout }: Tiling,
  page: Size,
  gap: number,
): Arrangement {
  const tree = layout === "Compare" ? comparisonTree(tiles, page, gap) : stored;
  const rectangles: Record<string, Rectangle> = {};
  const gaps: Gap[] = [];
  const minimums = new Map(
    tiles.map(({ name, kind }) => [name, kinds[kind].minimum]),
  );
  const least = (of: Tree): Size => {
    if (typeof of === "string")
      return minimums.get(of) ?? { width: 0, height: 0 };
    const sizes = of.parts.map((part) => least(part.tree));
    const widths = sizes.map(({ width }) => width);
    const heights = sizes.map(({ height }) => height);
    const between = gap * (sizes.length - 1);
    return of.direction === "row"
      ? { width: sum(widths) + between, height: Math.max(...heights) }
      : { width: Math.max(...widths), height: sum(heights) + between };
  };
  const place = (
    of: Tree,
    box: Rectangle,
    way: readonly number[],
  ): Tree | undefined => {
    if (typeof of === "string") {
      rectangles[of] = box;
      return of;
    }
    const along = lengthAlong(of.direction);
    const from = of.direction === "row" ? "x" : "y";
    const parts = distribute(
      box[along] - gap * (of.parts.length - 1),
      of.parts.map((part) => ({ ...part, minimum: least(part.tree)[along] })),
    );
    const sizes = parts.map(({ size }) => size);
    let start = box[from];
    let previous: { place: number; room: number } | undefined;
    return split(
      of.direction,
      parts.map(({ tree: part, size, minimum }, index) => {
        if (previous !== undefined)
          gaps.push({
            ...box,
            [from]: start - gap,
            [along]: gap,
            split: way,
            after: previous.place,
            direction: of.direction,
            sizes,
            back: previous.room,
            forward: size - minimum,
            ...(layout === "Compare" && tree ? { comparisonTree: tree } : {}),
          });
        previous = { place: index, room: size - minimum };
        const drawn = place(part, { ...box, [from]: start, [along]: size }, [
          ...way,
          index,
        ]);
        start += size + gap;
        return { share: size, tree: drawn };
      }),
    );
  };
  if (tree === undefined)
    return { needs: { width: 0, height: 0 }, rectangles, gaps, tree };
  const inner = least(tree);
  const needs = {
    width: inner.width + 2 * gap,
    height: inner.height + 2 * gap,
  };
  const drawn = place(
    tree,
    {
      x: gap,
      y: gap,
      width: Math.max(page.width, needs.width) - 2 * gap,
      height: Math.max(page.height, needs.height) - 2 * gap,
    },
    [],
  );
  return { needs, rectangles, gaps, tree: drawn };
}
