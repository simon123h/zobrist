import type { CSSProperties, ReactNode } from "react";
import { Divider } from "../../controls/Divider";
import styles from "./DatabasePane.module.css";
import { keepShare, movesRange, useMovesShare } from "./movesShare";

const { split, movesArea } = styles;

/** The moves of a position and its games, beside each other in a wide, low tile. */
export function MovesAndGames({
  moves,
  children,
}: {
  moves: ReactNode;
  /** One element with the class `gamesArea`. */
  children: ReactNode;
}) {
  const share = useMovesShare();
  return (
    <div
      className={split}
      data-below={share.below !== undefined}
      style={
        {
          "--moves-beside": share.beside,
          "--moves-below": share.below,
        } as CSSProperties
      }
    >
      <div className={movesArea}>{moves}</div>
      <Divider
        label="Resize moves and games"
        pane="first"
        range={movesRange}
        onResize={(arrangement, size) =>
          keepShare({ ...share, [arrangement]: size })
        }
        onReset={(arrangement) => {
          const { [arrangement]: _, ...others } = share;
          keepShare(others);
        }}
      />
      {children}
    </div>
  );
}
