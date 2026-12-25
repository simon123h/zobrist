import type { Grade } from "../generated/Grade";
import type { Side } from "../generated/Side";
import styles from "./SquareMarks.module.css";

const { marks: layer, square: cell, frame, repertoire: known } = styles;

export type SquareMark = {
  square: string;
  grade: Grade | undefined;
  repertoire: boolean;
};

/** Thin frames inside the squares of a board, which lies under them with the same size. */
export function SquareMarks({
  bottomSide,
  marks,
}: {
  bottomSide: Side;
  marks: SquareMark[];
}) {
  return (
    <div className={layer} aria-hidden="true">
      {marks.map(({ square, grade, repertoire }) => {
        const file = "abcdefgh".indexOf(square.charAt(0));
        const rank = Number(square.charAt(1)) - 1;
        const white = bottomSide === "white";
        return (
          <span
            key={square}
            className={cell}
            data-marked-square={square}
            style={{
              left: `${(white ? file : 7 - file) * 12.5}%`,
              top: `${(white ? 7 - rank : rank) * 12.5}%`,
            }}
          >
            {grade && (
              <span
                className={`${frame} ${styles[grade.toLowerCase()]}`}
                data-mark={grade.toLowerCase()}
              />
            )}
            {repertoire && (
              <span className={`${frame} ${known}`} data-mark="repertoire" />
            )}
          </span>
        );
      })}
    </div>
  );
}
