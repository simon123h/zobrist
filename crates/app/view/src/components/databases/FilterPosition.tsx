import { Eraser } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import type { PositionFilters } from "../../generated/PositionFilters";
import styles from "./FilterGames.module.css";

const { choices, wide, option, board, palette, pieceButton, piece } = styles;

const startPosition = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";
const emptyBoard = " ".repeat(64);
const emptySquare = " ";
const roles = [
  ["K", "king"],
  ["Q", "queen"],
  ["R", "rook"],
  ["B", "bishop"],
  ["N", "knight"],
  ["P", "pawn"],
] as const;
const sides = [
  ["white", "White"],
  ["black", "Black"],
] as const;
/** The letters that a FEN has for the pieces, with their colour and kind. */
const pieces = sides.flatMap(([side]) =>
  roles.map(([letter, role]) => ({
    letter: side === "white" ? letter : letter.toLowerCase(),
    sign: letter,
    side,
    name: `${side} ${role}`,
  })),
);
const eraser = { letter: emptySquare, name: "Eraser" };

/** The letter on each square from a8 to h1, or none while the text is no board. */
function readBoard(text: string) {
  const [placement = ""] = text.trim().split(/\s/);
  if (!placement) return emptyBoard;
  const ranks = placement
    .replaceAll("~", "")
    .split("/")
    .map((rank) =>
      rank.replace(/[1-8]/g, (count) => emptySquare.repeat(Number(count))),
    );
  const whole =
    ranks.length === 8 && ranks.every((rank) => /^[ kqrbnp]{8}$/i.test(rank));
  return whole ? ranks.join("") : undefined;
}

function writeBoard(squares: string) {
  if (squares === emptyBoard) return "";
  const ranks = squares.match(/.{8}/g) ?? [];
  return ranks
    .map((rank) => rank.replace(/ +/g, (gap) => `${gap.length}`))
    .join("/");
}

function squareName(index: number) {
  return `${"abcdefgh"[index % 8]}${8 - Math.floor(index / 8)}`;
}

/** The name of the pieces that games must have had, or none on an empty board. */
export function activePosition({
  pieces: text,
  exact,
  reversed,
}: PositionFilters) {
  const squares = readBoard(text);
  if (squares === emptyBoard) return undefined;
  const count = squares?.replaceAll(emptySquare, "").length ?? 0;
  const placed = sides.flatMap(([side, sideName]) => {
    const own = pieces
      .filter((other) => other.side === side)
      .flatMap(({ letter, sign }) =>
        [...(squares ?? "")].flatMap((found, index) =>
          found === letter
            ? [(sign === "P" ? "" : sign) + squareName(index)]
            : [],
        ),
      );
    return own.length > 0 ? [`${sideName} ${own.join(" ")}`] : [];
  });
  const names = [
    count > 8
      ? `Position with ${count} pieces`
      : `Position ${placed.join(", ")}`,
  ];
  if (exact) names.push("no others");
  if (reversed) names.push("or reversed");
  return names.join(", ");
}

export function PositionFields({
  position,
  change,
}: {
  position: PositionFilters;
  change: (next: Partial<PositionFilters>) => void;
}) {
  const [tool, setTool] = useState("P");
  // One square is in the order of the Tab key. The arrow keys lead to the others.
  const [reached, setReached] = useState(0);
  const squares = readBoard(position.pieces) ?? emptyBoard;

  function put(index: number) {
    const next = squares[index] === tool ? emptySquare : tool;
    change({
      pieces: writeBoard(
        squares.slice(0, index) + next + squares.slice(index + 1),
      ),
    });
  }
  function move(event: KeyboardEvent<HTMLElement>) {
    const file = reached % 8;
    const next = {
      ArrowLeft: file > 0 ? reached - 1 : reached,
      ArrowRight: file < 7 ? reached + 1 : reached,
      ArrowUp: reached > 7 ? reached - 8 : reached,
      ArrowDown: reached < 56 ? reached + 8 : reached,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setReached(next);
    event.currentTarget.querySelectorAll("button")[next]?.focus();
  }

  return (
    <>
      <fieldset
        className={`cg-wrap ${board}`}
        aria-label="Board"
        onKeyDown={move}
      >
        {[...squares].map((letter, index) => {
          const name = squareName(index);
          const placed = pieces.find((other) => other.letter === letter);
          return (
            <button
              key={name}
              type="button"
              aria-label={placed ? `${name}, ${placed.name}` : name}
              data-dark={(index + Math.floor(index / 8)) % 2 === 1 || undefined}
              tabIndex={index === reached ? 0 : -1}
              onFocus={() => setReached(index)}
              onClick={() => put(index)}
            >
              {placed && <span className={`${piece} ${placed.name}`} />}
            </button>
          );
        })}
      </fieldset>
      <div className={palette}>
        <fieldset className="cg-wrap" aria-label="Piece to put on the board">
          {/* The eraser ends the first of two rows. */}
          {[...pieces.slice(0, 6), eraser, ...pieces.slice(6)].map(
            ({ letter, name }) => (
              <button
                key={name}
                type="button"
                className={pieceButton}
                aria-label={name}
                title={name}
                aria-pressed={tool === letter}
                onClick={() => setTool(letter)}
              >
                {letter === eraser.letter ? (
                  <Eraser aria-hidden="true" />
                ) : (
                  <span className={`${piece} ${name}`} />
                )}
              </button>
            ),
          )}
        </fieldset>
        <div className={choices}>
          <button
            type="button"
            onClick={() => change({ pieces: startPosition })}
          >
            Start position
          </button>
          <button type="button" onClick={() => change({ pieces: "" })}>
            Empty board
          </button>
        </div>
        <label className={option}>
          <input
            type="checkbox"
            checked={position.exact}
            onChange={(event) => change({ exact: event.target.checked })}
          />
          No other pieces
        </label>
        <label className={option}>
          <input
            type="checkbox"
            checked={position.reversed}
            onChange={(event) => change({ reversed: event.target.checked })}
          />
          Colours reversed too
        </label>
      </div>
      <label className={wide}>
        FEN
        <input
          type="text"
          spellCheck={false}
          placeholder="Paste a position"
          value={position.pieces}
          onChange={(event) => change({ pieces: event.target.value })}
        />
      </label>
    </>
  );
}
