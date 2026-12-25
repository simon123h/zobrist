import { use, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { Answered, takeLichessTurn } from "../../component";
import type { CloudAnswer } from "../../generated/CloudAnswer";
import type { CloudEngine } from "../../generated/CloudEngine";
import { ask } from "../../ipc";

export const cloudEngines = {
  Lichess: {
    name: "Lichess Engine",
    service: "Lichess Cloud",
    lines: 5,
    about: [
      "Lichess has saved evaluations for some standard chess positions. Use a local engine to analyse any position or work offline.",
      "Lichess Engine automatically sends each position (FEN) on the board to Lichess while it runs. Show Lichess line does the same during local analysis. That choice stays on until you turn it off or close the board.",
    ],
  },
  ChessDB: {
    name: "ChessDB",
    service: "ChessDB",
    lines: 5,
    about: [
      "ChessDB (chessdb.cn) has saved evaluations for many standard chess positions. The best line comes with its continuation, the next best moves with their evaluation only. Use a local engine to analyse any position or work offline.",
      "ChessDB automatically sends each position (FEN) on the board to chessdb.cn while it runs. Zobrist only reads stored results. It never asks ChessDB to analyse or learn a position.",
    ],
  },
} satisfies Record<
  CloudEngine,
  { name: string; service: string; lines: number; about: string[] }
>;
export const order: readonly CloudEngine[] = ["Lichess", "ChessDB"];

export function isCloudEngine(engine: string): engine is CloudEngine {
  return order.some((service) => service === engine);
}

export function cloudDisclosure(engine: CloudEngine) {
  return `Automatically sends each position (FEN) on this board to ${engine} until stopped or closed.`;
}

const removedKey = "zobrist.removedCloudEngines";

function readRemoved(): readonly CloudEngine[] {
  try {
    const names = window.localStorage.getItem(removedKey)?.split(",") ?? [];
    return order.filter((engine) => names.includes(engine));
  } catch {
    return [];
  }
}

let removed = readRemoved();
const listeners = new Set<() => void>();

function keep(next: readonly CloudEngine[]) {
  removed = next;
  try {
    const storage = window.localStorage;
    if (next.length) storage.setItem(removedKey, next.join(","));
    else storage.removeItem(removedKey);
  } catch {
    // When storage is unavailable the choice lasts for this session.
  }
  for (const notify of listeners) notify();
}

let tilesWithLichessLine = new WeakMap<object, Set<number>>();

// The tile numbers of a board whose player chose Show Lichess line, open or closed.
export function lichessLineTiles(board: object) {
  let tiles = tilesWithLichessLine.get(board);
  if (!tiles) {
    tiles = new Set();
    tilesWithLichessLine.set(board, tiles);
  }
  return tiles;
}

export function removeCloud(engine: CloudEngine) {
  // A closed tile cannot hear the removal, so every board forgets Show Lichess line here.
  if (engine === "Lichess") tilesWithLichessLine = new WeakMap();
  keep(order.filter((other) => other === engine || removed.includes(other)));
}

export function restoreCloud(engine: CloudEngine) {
  keep(removed.filter((other) => other !== engine));
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

export function useCloudEngines() {
  const answered = use(Answered)("LookupCloud");
  const off = useSyncExternalStore(
    subscribe,
    () => removed,
    () => removed,
  );
  return {
    removed: off,
    available: order.filter((engine) => answered && !off.includes(engine)),
  };
}

// All boards share Rust's non-queuing, two-second guard for each provider. Wait from
// completion because the view cannot see when the blocking HTTP request actually began.
const lanes: Record<CloudEngine, { free: Promise<void>; next: number }> = {
  Lichess: { free: Promise.resolve(), next: 0 },
  ChessDB: { free: Promise.resolve(), next: 0 },
};
export function lookupPosition(
  provider: CloudEngine,
  game: number,
  revision: number,
  show: (answer: CloudAnswer) => void,
) {
  const lane = lanes[provider];
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => {
    lane.free = lane.free.then(async () => {
      if (signal.aborted) return;
      const delay = lane.next - performance.now();
      if (delay > 0)
        await new Promise<void>((resolve) => {
          const waiting = setTimeout(resolve, delay);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(waiting);
              resolve();
            },
            { once: true },
          );
        });
      const lookup = async () => {
        if (signal.aborted) return;
        let result: CloudAnswer;
        try {
          const { answer } = await ask({
            type: "LookupCloud",
            game,
            revision,
            provider,
          });
          result = answer;
        } catch {
          result = {
            type: "Refused",
            reason: `${cloudEngines[provider].service} is unavailable. Try again later.`,
          };
        }
        lane.next = performance.now() + 2050;
        if (!signal.aborted) show(result);
      };
      // Take the turn after the delay, which would otherwise hold up explorer lookups.
      await (provider === "Lichess" ? takeLichessTurn(lookup) : lookup());
    });
  }, 400);
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}

// An answer belongs to one provider, board and position. Anything else is a late reply.
export function useCloudLookup(
  provider: CloudEngine | undefined,
  game: number,
  revision: number,
) {
  const [result, setResult] = useState<{
    provider: CloudEngine;
    game: number;
    revision: number;
    answer: CloudAnswer;
  }>();
  useLayoutEffect(() => {
    if (!provider) return;
    setResult(undefined);
    return lookupPosition(provider, game, revision, (answer) =>
      setResult({ provider, game, revision, answer }),
    );
  }, [provider, game, revision]);
  return provider &&
    result?.provider === provider &&
    result.game === game &&
    result.revision === revision
    ? result.answer
    : undefined;
}
