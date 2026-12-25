import type { DatabaseGame } from "../generated/DatabaseGame";
import type { GameResult } from "../generated/GameResult";
import type { NotationMove } from "../generated/NotationMove";
import type { Paper } from "../generated/Paper";

/** Millimetres. */
export const papers: Record<Paper, { width: number; height: number }> = {
  A4: { width: 210, height: 297 },
  A5: { width: 148, height: 210 },
  Letter: { width: 215.9, height: 279.4 },
};
export const margins = { Narrow: 12, Normal: 18, Wide: 26 };
export const diagramSizes = { Small: 36, Medium: 48, Large: 62 };
export const fontSizes = { min: 8, max: 13 };

export type PrintSettings = {
  paper: Paper;
  margin: keyof typeof margins;
  twoColumns: boolean;
  newPage: boolean;
  startDiagram: boolean;
  markedDiagrams: boolean;
  diagramSize: keyof typeof diagramSizes;
  coordinates: boolean;
  boardColours: boolean;
  serif: boolean;
  fontSize: number;
  comments: boolean;
  variations: boolean;
  pageNumbers: boolean;
};

export const defaultSettings: PrintSettings = {
  paper: "A4",
  margin: "Normal",
  twoColumns: true,
  newPage: false,
  startDiagram: true,
  markedDiagrams: true,
  diagramSize: "Medium",
  coordinates: true,
  boardColours: false,
  serif: false,
  fontSize: 10,
  comments: true,
  variations: true,
  pageNumbers: true,
};

/** The stored settings. A value that this version does not know falls back to its default. */
export function readSettings(stored: string | null): PrintSettings {
  let saved: unknown;
  try {
    saved = JSON.parse(stored ?? "{}");
  } catch {
    return defaultSettings;
  }
  if (typeof saved !== "object" || saved === null) return defaultSettings;
  const values = new Map<string, unknown>(Object.entries(saved));
  const flag = (key: keyof PrintSettings, fallback: boolean) => {
    const value = values.get(key);
    return typeof value === "boolean" ? value : fallback;
  };
  const choice = <Name extends string>(
    key: keyof PrintSettings,
    names: Record<Name, unknown>,
    fallback: Name,
  ) => {
    const value = values.get(key);
    return namesOf(names).find((name) => name === value) ?? fallback;
  };
  const size = values.get("fontSize");
  const initial = defaultSettings;
  return {
    paper: choice("paper", papers, initial.paper),
    margin: choice("margin", margins, initial.margin),
    twoColumns: flag("twoColumns", initial.twoColumns),
    newPage: flag("newPage", initial.newPage),
    startDiagram: flag("startDiagram", initial.startDiagram),
    markedDiagrams: flag("markedDiagrams", initial.markedDiagrams),
    diagramSize: choice("diagramSize", diagramSizes, initial.diagramSize),
    coordinates: flag("coordinates", initial.coordinates),
    boardColours: flag("boardColours", initial.boardColours),
    serif: flag("serif", initial.serif),
    fontSize:
      typeof size === "number" && size >= fontSizes.min && size <= fontSizes.max
        ? size
        : initial.fontSize,
    comments: flag("comments", initial.comments),
    variations: flag("variations", initial.variations),
    pageNumbers: flag("pageNumbers", initial.pageNumbers),
  };
}

export function namesOf<Name extends string>(record: Record<Name, unknown>) {
  return Object.keys(record) as Name[];
}

/** Text that stays on one line. A glued word continues the one before it without a space. */
export type Word = { text: string; strong?: true; glued?: true };
export type Block =
  | { kind: "players" | "event" | "moves" | "variation"; words: Word[] }
  | { kind: "diagram"; fen: string };

const results: Record<GameResult, string> = {
  whiteWin: "1–0",
  blackWin: "0–1",
  draw: "½–½",
  unknown: "",
};
const longestWord = 24;

function wordsOf(text: string): Word[] {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((word) => {
      const letters = Array.from(word);
      const words: Word[] = [];
      for (let start = 0; start < letters.length; start += longestWord)
        words.push({
          text: letters.slice(start, start + longestWord).join(""),
          ...(start > 0 && { glued: true as const }),
        });
      return words;
    });
}

/** Cuts a word that is too wide for its column at every letter, so that it can break anywhere. */
export function lettersOf(word: Word): Word[] {
  return Array.from(word.text, (text, index) =>
    index ? { ...word, text, glued: true } : { ...word, text },
  );
}

function moveText(move: NotationMove, numbered: boolean) {
  const number =
    move.side === "white"
      ? `${move.number}.\u00a0`
      : numbered
        ? `${move.number}...\u00a0`
        : "";
  const symbols = move.symbols
    .map((symbol) => (/^[!?]+$/.test(symbol) ? symbol : `\u00a0${symbol}`))
    .join("");
  return number + move.text + symbols;
}

/** The parts of a printed game from top to bottom. */
export function gameBlocks(
  game: DatabaseGame,
  settings: Pick<
    PrintSettings,
    "comments" | "variations" | "startDiagram" | "markedDiagrams"
  >,
): Block[] {
  const tag = (name: string) => {
    const value =
      game.tags.find((entry) => entry.name === name)?.value.trim() ?? "";
    return /^[?.\-*\s]*$/.test(value) ? "" : value;
  };
  const player = (name: "White" | "Black") => {
    const rating = tag(`${name}Elo`);
    return tag(name) + (tag(name) && rating ? ` (${rating})` : "");
  };
  const players = [player("White"), player("Black")]
    .filter(Boolean)
    .join(" – ");
  const result = results[game.result];
  const event = [
    tag("Event"),
    tag("Site"),
    tag("Round") && `Round ${tag("Round")}`,
    tag("Date").replace(/(\.\?+)+$/, ""),
    tag("ECO"),
    tag("Annotator") && `Annotated by ${tag("Annotator")}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const blocks: Block[] = [
    {
      kind: "players",
      words: wordsOf(`${players || `Game ${game.number}`} ${result}`),
    },
  ];
  if (event) blocks.push({ kind: "event", words: wordsOf(event) });

  let shown = "";
  function draw(fen: string) {
    // An annotator often marks the starting position that is already drawn.
    if (fen !== shown) blocks.push({ kind: "diagram", fen });
    shown = fen;
  }
  const marked = (place: number[], before: boolean) => {
    if (!settings.markedDiagrams) return;
    const key = place.join();
    return game.diagrams.find(
      (diagram) => diagram.before === before && diagram.place.join() === key,
    )?.fen;
  };

  function write(kind: "moves" | "variation", words: Word[]) {
    const last = blocks.at(-1);
    if (last?.kind === kind) last.words.push(...words);
    else blocks.push({ kind, words: [...words] });
  }

  /** A variation of the main line gets its own paragraph. A deeper one stays in it. */
  function writeLine(moves: NotationMove[], depth: number) {
    const kind = depth ? "variation" : "moves";
    let numbered = true;
    for (const [index, move] of moves.entries()) {
      const before = marked(move.place, true);
      if (before !== undefined) {
        draw(before);
        numbered = true;
      }
      if (settings.comments && move.commentsBefore.length) {
        write(kind, wordsOf(move.commentsBefore.join(" ")));
        numbered = true;
      }
      const opening = depth && index === 0 ? (depth === 1 ? "[" : "(") : "";
      const text = opening + moveText(move, numbered);
      write(kind, [depth ? { text } : { text, strong: true }]);
      numbered = false;
      if (settings.comments && move.commentsAfter.length) {
        write(kind, wordsOf(move.commentsAfter.join(" ")));
        numbered = true;
      }
      const after = marked(move.place, false);
      if (after !== undefined) {
        draw(after);
        numbered = true;
      }
      if (settings.variations && move.variations.length) {
        for (const variation of move.variations) {
          if (depth === 0) blocks.push({ kind: "variation", words: [] });
          writeLine(variation, depth + 1);
        }
        numbered = true;
      }
    }
    if (depth) {
      const closing = depth === 1 ? "]" : ")";
      const last = blocks.at(-1);
      const word = last?.kind === "variation" ? last.words.at(-1) : undefined;
      if (word) word.text += closing;
      else write("variation", [{ text: closing }]);
    }
  }

  if (settings.startDiagram && game.setUp) draw(game.fen);
  const start = marked([], false);
  if (settings.comments && game.startComments.length)
    write("moves", wordsOf(game.startComments.join(" ")));
  if (start !== undefined) draw(start);
  writeLine(game.notation, 0);
  if (result && game.notation.length)
    write("moves", [{ text: result, strong: true }]);
  return blocks.filter(
    (block) => block.kind === "diagram" || block.words.length,
  );
}

/** A line of text or a diagram where it stands in one endless column. */
export type Line = {
  /** The number of its block. */
  block: number;
  kind: Block["kind"];
  top: number;
  height: number;
};

/**
 * Cuts one endless column into the columns of the pages. A heading stays with what follows it, and
 * no single line of a paragraph stands alone at the end or the start of a column.
 */
export function paginate<Item extends Line>(
  lines: readonly Item[],
  area: { height: number; columns: number; newPage: boolean },
) {
  const pages: { line: Item; column: number; top: number }[][] = [];
  let column = area.columns;
  let columnTop = 0;
  function startColumn(top: number) {
    column += 1;
    columnTop = top;
    if (column >= area.columns) {
      column = 0;
      pages.push([]);
    }
  }
  const staysWithNext = (index: number) => {
    const line = lines[index];
    const next = lines[index + 1];
    if (!line || !next) return false;
    if (next.kind === "players" && next.block !== line.block) return false;
    if (line.kind === "players" || line.kind === "event") return true;
    return (
      line.block === next.block &&
      (lines[index - 1]?.block !== line.block ||
        lines[index + 2]?.block !== line.block)
    );
  };
  for (let index = 0; index < lines.length; ) {
    let end = index;
    while (staysWithNext(end)) end += 1;
    const group = lines.slice(index, end + 1);
    const [first] = group;
    const last = group.at(-1);
    if (!first || !last) break;
    if (
      pages.length === 0 ||
      (area.newPage &&
        first.kind === "players" &&
        lines[index - 1]?.block !== first.block)
    ) {
      column = area.columns;
      startColumn(first.top);
    } else if (last.top + last.height - columnTop > area.height)
      startColumn(first.top);
    for (const line of group) {
      // Only a group that is higher than the column breaks here.
      if (
        line.top > columnTop &&
        line.top + line.height - columnTop > area.height
      )
        startColumn(line.top);
      pages.at(-1)?.push({ line, column, top: line.top - columnTop });
    }
    index = end + 1;
  }
  return pages;
}

const pieceNames: Record<string, string> = {
  p: "P",
  n: "N",
  b: "B",
  r: "R",
  q: "Q",
  k: "K",
};

/** The pieces of a FEN with the names of their picture files, counted from a8. */
export function diagramPieces(fen: string) {
  const pieces: { name: string; file: number; row: number }[] = [];
  const [placement = ""] = fen.split(" ");
  for (const [row, rank] of placement.split("/").entries()) {
    let file = 0;
    for (const letter of rank) {
      const name = pieceNames[letter.toLowerCase()];
      if (name === undefined) file += Number(letter);
      else {
        const colour = letter === letter.toLowerCase() ? "b" : "w";
        pieces.push({ name: colour + name, file, row });
        file += 1;
      }
    }
  }
  return pieces;
}
