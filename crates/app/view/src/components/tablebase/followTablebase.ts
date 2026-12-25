import { use, useEffect, useState, useSyncExternalStore } from "react";
import { TablebaseFilesRevision, takeLichessTurn } from "../../component";
import type { TablebaseAnswer } from "../../generated/TablebaseAnswer";
import { ask } from "../../ipc";

const key = "zobrist.askLichessTablebase";

function readChoice() {
  try {
    return window.localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

// The player agrees once to send positions to Lichess. Every board follows that choice.
let asking = readChoice();
const listeners = new Set<() => void>();

export function askLichess(next: boolean) {
  asking = next;
  try {
    if (next) window.localStorage.setItem(key, "true");
    else window.localStorage.removeItem(key);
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

export function useAskingLichess() {
  return useSyncExternalStore(
    subscribe,
    () => asking,
    () => asking,
  );
}

async function look(
  game: number,
  revision: number,
  online: boolean,
): Promise<TablebaseAnswer> {
  try {
    const { answer } = await ask({
      type: "LookupTablebase",
      game,
      revision,
      online,
    });
    return answer;
  } catch {
    return {
      type: "Refused",
      reason: online
        ? "Lichess tablebase is unavailable. Try again."
        : "The tablebase files are unavailable.",
    };
  }
}

/**
 * Asks the player's files first, then Lichess if the player agreed to that. Lichess waits until
 * the player rests on a position, so stepping through a game sends few of them.
 */
export function lookupTablebase(
  game: number,
  revision: number,
  online: boolean,
  show: (answer: TablebaseAnswer) => void,
) {
  let current = true;
  const rested = new Promise((resolve) => setTimeout(resolve, 300));
  void (async () => {
    const answer = await look(game, revision, false);
    if (!current) return;
    if (!online || answer.type === "Evaluated") {
      show(answer);
      return;
    }
    await rested;
    await takeLichessTurn(async () => {
      if (!current) return;
      const answer = await look(game, revision, true);
      if (current) show(answer);
    });
  })();
  return () => {
    current = false;
  };
}

/** The answer for the position on the board. An answer to an earlier position is never shown. */
export function useTablebase(
  game: number,
  revision: number,
  covered: boolean,
  online: boolean,
) {
  const files = use(TablebaseFilesRevision);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    game: number;
    revision: number;
    answer: TablebaseAnswer;
  }>();
  // A new attempt and a change of the files ask again for the same position.
  useEffect(() => {
    setResult(undefined);
    if (!covered) return;
    return lookupTablebase(game, revision, online, (answer) =>
      setResult({ game, revision, answer }),
    );
  }, [game, revision, covered, online, files, attempt]);
  return {
    answer:
      covered && result?.game === game && result.revision === revision
        ? result.answer
        : undefined,
    retry: () => setAttempt((count) => count + 1),
  };
}
