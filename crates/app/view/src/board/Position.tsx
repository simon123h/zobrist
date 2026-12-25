import type { MoveSquares } from "../generated/MoveSquares";
import type { Side } from "../generated/Side";
import { Drawings } from "./Drawings";
import styles from "./Position.module.css";
import { placeOf, readPlacement } from "./placement";
import type { Shapes } from "./tabs";

const { field, onSquare, lastMoveMark, ranks, files, outside } = styles;

function at(square: string, bottomSide: Side) {
  const { column, row } = placeOf(square, bottomSide);
  return { translate: `${column * 100}% ${row * 100}%` };
}

function Coordinates({
  bottomSide,
  onFrame,
}: {
  bottomSide: Side;
  onFrame: boolean;
}) {
  const fromLeft = [..."abcdefgh"];
  const fromTop = [..."87654321"];
  if (bottomSide === "black") {
    fromLeft.reverse();
    fromTop.reverse();
  }
  const place = onFrame ? outside : "";
  return (
    <>
      <div className={`${ranks} ${place}`} data-coordinates="ranks">
        {fromTop.map((rank) => (
          <span key={rank}>{rank}</span>
        ))}
      </div>
      <div className={`${files} ${place}`} data-coordinates="files">
        {fromLeft.map((file) => (
          <span key={file}>{file}</span>
        ))}
      </div>
    </>
  );
}

/** Draws a position without taking any input. */
export function Position({
  fen,
  bottomSide,
  lastMove,
  drawn,
  framed = false,
}: {
  fen: string;
  bottomSide: Side;
  lastMove: MoveSquares | null;
  drawn?: Shapes | undefined;
  /** Puts the coordinates beside the squares, where a frame has room for them. */
  framed?: boolean;
}) {
  return (
    <div className={field} data-chessboard={bottomSide}>
      {lastMove &&
        [lastMove.from, lastMove.to].map((square) => (
          <span
            key={square}
            className={`${onSquare} ${lastMoveMark}`}
            style={at(square, bottomSide)}
            data-square={square}
            data-mark="last"
          />
        ))}
      {[...readPlacement(fen)].map(([square, { color, role }]) => (
        <span
          key={square}
          className={onSquare}
          style={at(square, bottomSide)}
          data-square={square}
          data-piece={`${color} ${role}`}
        />
      ))}
      {drawn && <Drawings shapes={drawn} bottomSide={bottomSide} />}
      <Coordinates bottomSide={bottomSide} onFrame={framed} />
    </div>
  );
}
