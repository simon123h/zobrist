import { useSyncExternalStore } from "react";

const key = "zobrist.engineDisplay";

/** What an engine tile shows besides the depth, the evaluation and the moves. */
export type EngineDisplay = {
  chances: boolean;
  nodes: boolean;
  speed: boolean;
};

const initial: EngineDisplay = { chances: false, nodes: false, speed: true };

export function readDisplay(stored: string | null): EngineDisplay {
  try {
    const value: Partial<Record<string, unknown>> = Object(
      JSON.parse(stored ?? "null"),
    );
    const { chances, nodes, speed } = value;
    return {
      chances: typeof chances === "boolean" ? chances : initial.chances,
      nodes: typeof nodes === "boolean" ? nodes : initial.nodes,
      speed: typeof speed === "boolean" ? speed : initial.speed,
    };
  } catch {
    return initial;
  }
}

function load() {
  try {
    return readDisplay(window.localStorage.getItem(key));
  } catch {
    return initial;
  }
}

// Every engine tile follows the same choice.
let display = load();
const listeners = new Set<() => void>();

export function toggleDisplay(part: keyof EngineDisplay) {
  display = { ...display, [part]: !display[part] };
  try {
    window.localStorage.setItem(key, JSON.stringify(display));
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

export function useEngineDisplay() {
  return useSyncExternalStore(
    subscribe,
    () => display,
    () => display,
  );
}
