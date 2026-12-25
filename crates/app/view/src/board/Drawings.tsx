import type { MoveSquares } from "../generated/MoveSquares";
import type { Side } from "../generated/Side";
import styles from "./Position.module.css";
import { placeOf } from "./placement";
import type { Shapes } from "./tabs";

const { drawings } = styles;

/** Lengths of a drawing, in squares. */
const circle = { radius: 0.46, line: 0.06 };
const arrow = { start: 0.36, shaft: 0.075, head: 0.25, headLength: 0.4 };

function middle(square: string, bottomSide: Side) {
  const { column, row } = placeOf(square, bottomSide);
  return { x: column + 0.5, y: row + 0.5 };
}

function lengthOf({ from, to }: MoveSquares) {
  const start = middle(from, "white");
  const end = middle(to, "white");
  return Math.hypot(end.x - start.x, end.y - start.y);
}

/** The outline of an arrow in one piece. It starts beside the piece that it belongs to. */
function arrowOutline(arrowSquares: MoveSquares, bottomSide: Side) {
  const start = middle(arrowSquares.from, bottomSide);
  const end = middle(arrowSquares.to, bottomSide);
  const length = lengthOf(arrowSquares);
  const along = {
    x: (end.x - start.x) / length,
    y: (end.y - start.y) / length,
  };
  const corner = (distance: number, aside: number) =>
    [
      start.x + along.x * distance - along.y * aside,
      start.y + along.y * distance + along.x * aside,
    ]
      .map((value) => value.toFixed(3))
      .join(",");
  const neck = length - arrow.headLength;
  return [
    corner(arrow.start, -arrow.shaft),
    corner(neck, -arrow.shaft),
    corner(neck, -arrow.head),
    corner(length, 0),
    corner(neck, arrow.head),
    corner(neck, arrow.shaft),
    corner(arrow.start, arrow.shaft),
  ].join(" ");
}

/** The circles and arrows on a position. */
export function Drawings({
  shapes: { squares, arrows },
  bottomSide,
}: {
  shapes: Shapes;
  bottomSide: Side;
}) {
  // A short arrow lies on top of a longer one, so both can be seen on the same line.
  const longFirst = arrows.toSorted((a, b) => lengthOf(b) - lengthOf(a));
  return (
    <svg className={drawings} viewBox="0 0 8 8" aria-hidden="true">
      {squares.map(({ color, square }) => {
        const { x, y } = middle(square, bottomSide);
        return (
          <circle
            key={`${color} ${square}`}
            data-drawing={`${color} ${square}`}
            cx={x}
            cy={y}
            r={circle.radius}
            fill="none"
            stroke={`var(--board-drawing-${color})`}
            strokeWidth={circle.line}
          />
        );
      })}
      {longFirst.map(({ color, from, to }) => (
        <polygon
          key={`${color} ${from}-${to}`}
          data-drawing={`${color} ${from}-${to}`}
          points={arrowOutline({ from, to }, bottomSide)}
          fill={`var(--board-drawing-${color})`}
        />
      ))}
    </svg>
  );
}
