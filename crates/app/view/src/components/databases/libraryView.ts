import { useSyncExternalStore } from "react";

const key = "zobrist.libraryView";

export type LibraryView = "Tiles" | "List";

export function readView(stored: string | null): LibraryView {
  return stored === "List" ? "List" : "Tiles";
}

function load() {
  try {
    return readView(window.localStorage.getItem(key));
  } catch {
    return readView(null);
  }
}

let view = load();
const listeners = new Set<() => void>();

export function chooseView(next: LibraryView) {
  view = next;
  try {
    window.localStorage.setItem(key, next);
  } catch {
    // When storage is unavailable the choice lasts for this session.
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

export function useLibraryView() {
  return useSyncExternalStore(subscribe, () => view);
}
