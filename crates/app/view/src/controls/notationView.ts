import { useSyncExternalStore } from "react";
import type { NotationMove } from "../generated/NotationMove";

export type NotationView = {
  training: boolean;
  folded: boolean;
  expanded?: { revision: number; places: ReadonlySet<string> };
};

const wholeGame: NotationView = { training: false, folded: false };
// The menus of the board change what its notation shows, also while another tab hides both.
const views = new WeakMap<object, NotationView>();
const listeners = new Set<() => void>();

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function changeNotationView(board: object, view: NotationView) {
  views.set(board, view);
  for (const notify of listeners) notify();
}

/** What the notation of a board shows. */
export function useNotationView(board: object) {
  const snapshot = () => views.get(board) ?? wholeGame;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The keys that open the signs of a move or, with `=`, of its position. */
export type SymbolKey = "!" | "?" | "=";

export function annotationShortcut(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "shiftKey"
    | "altKey"
    | "ctrlKey"
    | "metaKey"
    | "isComposing"
    | "repeat"
  >,
): "before" | "after" | SymbolKey | undefined {
  if (event.altKey || event.isComposing || event.repeat) return;
  const key = event.key.toLowerCase();
  // Ctrl+A is the key of ChessBase for a comment.
  const command = event.ctrlKey || event.metaKey;
  if (key === (command ? "a" : "c")) return event.shiftKey ? "before" : "after";
  if (!command && (key === "!" || key === "?" || key === "=")) return key;
  return undefined;
}

export function hasVariations(line: readonly NotationMove[]): boolean {
  return line.some((move) => move.variations.length > 0);
}

export function currentMove(
  line: readonly NotationMove[],
  place: string,
): NotationMove | undefined {
  for (const move of line) {
    if (move.place.join() === place) return move;
    for (const branch of move.variations) {
      const current = currentMove(branch, place);
      if (current) return current;
    }
  }
  return undefined;
}

export function trainingLine(
  moves: readonly NotationMove[],
  place: readonly number[],
  reveal: boolean,
) {
  const path = reveal ? [...place, 0] : place;
  const visible: NotationMove[] = [];
  function visit(line: readonly NotationMove[]) {
    for (const move of line) {
      if (move.place.length > path.length) return;
      if (!move.place.every((choice, index) => choice === path[index])) {
        // A variation replaces this move, including a variation on a first move.
        for (const branch of move.variations) visit(branch);
        return;
      }
      visible.push({
        ...move,
        commentsBefore: [],
        commentsAfter: [],
        symbols: [],
        variations: [],
      });
    }
  }
  visit(moves);
  return visible;
}

export function containsSelection(
  line: readonly NotationMove[],
  current: string,
  editing: string | undefined,
): boolean {
  return line.some((move) => {
    const place = move.place.join();
    return (
      place === current ||
      place === editing ||
      move.variations.some((branch) =>
        containsSelection(branch, current, editing),
      )
    );
  });
}
