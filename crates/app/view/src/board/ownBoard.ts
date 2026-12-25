import { useSyncExternalStore } from "react";

const key = "zobrist.ownBoard";

function ownBoardChosen() {
  try {
    return window.localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

const listeners = new Set<() => void>();

/** Every open board follows the choice at once. */
export function chooseOwnBoard(chosen: boolean) {
  try {
    if (chosen) window.localStorage.setItem(key, "true");
    else window.localStorage.removeItem(key);
  } catch {
    // When storage is unavailable the boards stay as they are.
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

/** Whether the player tries the board that Zobrist draws itself. */
export function useOwnBoard() {
  return useSyncExternalStore(subscribe, ownBoardChosen, ownBoardChosen);
}
