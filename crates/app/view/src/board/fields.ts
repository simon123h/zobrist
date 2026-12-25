import { useEffect } from "react";
import { opensGameInBackground } from "../controls/GameRows";

function isField(
  target: EventTarget | null,
): target is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

/** Whether a key belongs to the text or the choice that the player is editing. */
export function takesKeys(target: EventTarget | null) {
  return (
    isField(target) ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

// The board keeps focus on a mouse press. A button can also receive a click without a
// mouse press. In both cases the field must send its text before the action. A button also gives
// up the focus to a press on the board, or it would take the keys meant for the move played there.
export function useLeaveField(focused: boolean) {
  useEffect(() => {
    if (!focused) return;
    const leaveField = (event: MouseEvent) => {
      if (opensGameInBackground(event)) return;
      const { target } = event;
      const focused = document.activeElement;
      if (
        focused instanceof HTMLElement &&
        focused !== target &&
        (isField(focused) ||
          (target instanceof Element && target.closest("cg-board")))
      )
        focused.blur();
    };
    document.addEventListener("mousedown", leaveField, true);
    document.addEventListener("click", leaveField, true);
    return () => {
      document.removeEventListener("mousedown", leaveField, true);
      document.removeEventListener("click", leaveField, true);
    };
  }, [focused]);
}
