import { useSyncExternalStore } from "react";
import type { Arrangement } from "../../controls/Divider";

const key = "zobrist.movesShare";
/** The room of the moves in percent. */
export const movesRange = [20, 80] as const;

/** An arrangement without a share keeps the sizes that the stylesheet gives. */
export type MovesShare = { [Each in Arrangement]?: number };

export function readShare(stored: string | null): MovesShare {
  let saved: unknown;
  try {
    saved = JSON.parse(stored ?? "null");
  } catch {
    return {};
  }
  if (typeof saved !== "object" || saved === null) return {};
  const [smallest, largest] = movesRange;
  return Object.fromEntries(
    Object.entries(saved).filter(
      ([arrangement, share]) =>
        (arrangement === "beside" || arrangement === "below") &&
        typeof share === "number" &&
        share >= smallest &&
        share <= largest,
    ),
  );
}

function load() {
  try {
    return readShare(window.localStorage.getItem(key));
  } catch {
    return {};
  }
}

let current = load();
const listeners = new Set<() => void>();

export function keepShare(next: MovesShare) {
  current = next;
  try {
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // When storage is unavailable the border stays for this session.
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

/** Every database tile shares the border, so a tile that opens later starts with it. */
export function useMovesShare() {
  return useSyncExternalStore(subscribe, () => current);
}
