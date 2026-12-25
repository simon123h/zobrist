import { Calendar, ChessPawn, Folder } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import mini from "../board/MiniSelection.module.css";
import type { Change } from "../board/tabs";
import { components } from "../components/list";
import { ask, errorText } from "../ipc";
import styles from "./Frame.module.css";

const { picker } = styles;
const { selection } = mini;

export function SplitPicker({
  id,
  side,
  focused,
  change,
  isOpen,
}: {
  id: number;
  side: string;
  focused: boolean;
  change: (action: Change) => void;
  isOpen: () => boolean;
}) {
  const [opening, setOpening] = useState(false);
  const [problem, setProblem] = useState<string>();
  const first = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (focused) first.current?.focus({ preventScroll: true });
  }, [focused]);
  const newBoard = async () => {
    setOpening(true);
    try {
      const { game, picture } = await ask({ type: "NewGame" });
      if (!isOpen()) {
        await ask({ type: "CloseGame", game });
        return;
      }
      change({
        type: "openTab",
        game,
        picture,
        fresh: true,
        target: { page: id },
      });
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setOpening(false);
    }
  };
  const activate = () => {
    if (!focused) change({ type: "showPageTab", id });
  };
  return (
    <main
      className={picker}
      data-pane={side}
      aria-label="Choose a view"
      data-focused={focused || undefined}
      onPointerDownCapture={activate}
      onClickCapture={activate}
      onFocusCapture={activate}
    >
      <div className={selection}>
        <button ref={first} type="button" disabled={opening} onClick={newBoard}>
          <ChessPawn aria-hidden="true" />
          New board
        </button>
        <button
          type="button"
          disabled={opening}
          onClick={() => change({ type: "choosePage", id, page: "Home" })}
        >
          <Folder aria-hidden="true" />
          Files
        </button>
        {components.some(({ name }) => name === "Events") && (
          <button
            type="button"
            disabled={opening}
            onClick={() => change({ type: "choosePage", id, page: "Events" })}
          >
            <Calendar aria-hidden="true" />
            Events
          </button>
        )}
        {problem && <p role="alert">{problem}</p>}
      </div>
    </main>
  );
}
