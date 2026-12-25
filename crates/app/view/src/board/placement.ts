import type { Side } from "../generated/Side";
import type { Piece } from "./positionSetup";

/** Which piece stands on which square. A square without a piece has no entry. */
export type Placement = ReadonlyMap<string, Piece>;

const files = "abcdefgh";
const letters: Record<string, Piece["role"]> = {
  k: "king",
  q: "queen",
  r: "rook",
  b: "bishop",
  n: "knight",
  p: "pawn",
};

/** Reads the pieces of a FEN, whether the rest of the FEN follows them or not. */
export function readPlacement(fen: string): Placement {
  const placement = new Map<string, Piece>();
  const [pieces = ""] = fen.split(" ");
  for (const [row, rank] of pieces.split("/").entries()) {
    let column = 0;
    for (const sign of rank) {
      const role = letters[sign.toLowerCase()];
      if (role) {
        const color = sign === sign.toLowerCase() ? "black" : "white";
        placement.set(`${files[column]}${8 - row}`, { color, role });
      }
      column += role ? 1 : Number(sign);
    }
  }
  return placement;
}

/** The place of a square on the screen, counted in squares from the top left corner. */
export function placeOf(square: string, bottomSide: Side) {
  const file = files.indexOf(square.charAt(0));
  const rank = Number(square.charAt(1));
  return bottomSide === "white"
    ? { column: file, row: 8 - rank }
    : { column: 7 - file, row: rank - 1 };
}
