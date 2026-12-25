import { GitFork } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { acceptsBoardShortcut } from "../component";
import { Menu } from "../controls/Menu";
import type { GamePicture } from "../generated/GamePicture";
import type { Side } from "../generated/Side";
import styles from "./BoardPage.module.css";
import { continuations, placeAfterStep } from "./moveNavigation";
import { MoveNavigation, type Player, PlayerBoard } from "./PlayerBoard";

const { choices } = styles;

function ContinuationPicker({
  moves,
  focused,
  onChoose,
}: {
  moves: ReturnType<typeof continuations>;
  focused: boolean;
  onChoose: (place: number[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!focused) return;
    if (open) {
      picker.current
        ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
        ?.focus();
      return;
    }
    const show = (event: KeyboardEvent) => {
      if (
        event.key !== "ArrowDown" ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        !acceptsBoardShortcut(event) ||
        !picker.current?.getClientRects().length
      )
        return;
      event.preventDefault();
      setOpen(true);
    };
    document.addEventListener("keydown", show);
    return () => document.removeEventListener("keydown", show);
  }, [focused, open]);
  return (
    <div className={choices} ref={picker}>
      <button
        type="button"
        title="Choose continuation (↓)"
        aria-label="Choose continuation"
        aria-keyshortcuts="ArrowDown"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <GitFork aria-hidden="true" />
      </button>
      {open && (
        <Menu
          name="Continuations"
          placement={{ titles: picker }}
          entries={moves.map((move) => {
            const matches = moves.filter((other) => other.text === move.text);
            const suffix =
              matches.length > 1 ? ` (${matches.indexOf(move) + 1})` : "";
            return {
              name: `${move.number}${move.side === "white" ? "." : "..."} ${move.text}${suffix}`,
              disabled: false,
              run: () => onChoose(move.place),
            };
          })}
          onClose={(reason) => {
            if (reason === "dismiss")
              picker.current?.querySelector("button")?.focus();
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function playerOf(picture: GamePicture, side: Side): Player {
  const color = side === "white" ? "White" : "Black";
  const tag = (name: string) =>
    picture.tags.find((item) => item.name === name)?.value;
  return {
    name: tag(color),
    title: tag(`${color}Title`),
    federation: tag(`${color}Fed`),
    elo: tag(`${color}Elo`),
    clock: [picture.clock, picture.previousClock].find(
      (reading) => reading?.side === side,
    )?.time,
    elapsed: [picture.elapsed, picture.previousElapsed].find(
      (reading) => reading?.side === side,
    )?.time,
  };
}

/** The board of a game between its players, with the steps and the choices of its moves. */
export function GameBoard({
  picture,
  bottomSide,
  flip,
  focused,
  asked,
  goTo,
  children,
}: {
  picture: GamePicture;
  bottomSide: Side;
  flip: { name: string; run: () => void };
  focused: boolean;
  /** The place that the player already asked for while the picture shows an earlier one. */
  asked?: number[] | undefined;
  goTo: (place: number[]) => void;
  children: ReactNode;
}) {
  const replies = picture.hasNextMove ? continuations(picture) : [];
  return (
    <PlayerBoard
      bottomSide={bottomSide}
      turn={picture.turn}
      players={{
        white: playerOf(picture, "white"),
        black: playerOf(picture, "black"),
      }}
      hasMoves={picture.place.length > 0 || picture.hasNextMove}
      navigation={
        <MoveNavigation
          flip={flip}
          step={({ key }) => {
            const place = placeAfterStep(key, picture, asked);
            return {
              disabled: !place,
              go: () => {
                if (place) goTo(place);
              },
            };
          }}
        >
          {replies.length > 1 && (
            <ContinuationPicker
              key={`${picture.revision}:${picture.place.join()}`}
              moves={replies}
              focused={focused}
              onChoose={goTo}
            />
          )}
        </MoveNavigation>
      }
    >
      {children}
    </PlayerBoard>
  );
}
