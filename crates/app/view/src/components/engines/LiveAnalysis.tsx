import { useLayoutEffect, useMemo } from "react";
import type { Game } from "../../component";
import type { GradedMove } from "../../generated/GradedMove";
import { ask, errorText } from "../../ipc";

const pause = 100;

type Listener = {
  onMoves: (moves: GradedMove[]) => void;
  onProblem: (problem: string | undefined) => void;
};

/** The engine that grades the moves of one open game. */
export function liveAnalysis(game: number, { onMoves, onProblem }: Listener) {
  let looking: Promise<unknown> = Promise.resolve();

  /** Reads the grades at this position until they are final. Returns how to end that. */
  function follow(revision: number) {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function look() {
      try {
        const answer = ask({ type: "LiveAnalysis", game, action: "Look" });
        looking = answer.catch(() => {});
        const { analysis } = await answer;
        if (!active) return;
        if (analysis.type === "Failed") {
          onProblem(analysis.message);
          return;
        }
        if (analysis.type === "Stopped") return;
        onProblem(undefined);
        const current = analysis.revision === revision;
        if (current) onMoves(analysis.moves);
        if (!current || !analysis.finished) timer = setTimeout(look, pause);
      } catch (reason) {
        if (active) onProblem(errorText(reason));
      }
    }
    void look();
    return () => {
      active = false;
      clearTimeout(timer);
      onMoves([]);
    };
  }

  /** A look on its way could start the engine again, so the stop waits for it. */
  async function stop() {
    onProblem(undefined);
    await looking;
    await ask({ type: "LiveAnalysis", game, action: "Stop" }).catch(() => {
      // Closing the board can dispose of the game before this request arrives.
    });
  }

  return { follow, stop };
}

export function LiveAnalysis({
  game,
  active,
  onMoves,
  onProblem,
}: Listener & { game: Game; active: boolean }) {
  const { revision } = game.picture;
  const analysis = useMemo(
    () => liveAnalysis(game.id, { onMoves, onProblem }),
    [game.id, onMoves, onProblem],
  );
  useLayoutEffect(
    () => (active ? analysis.follow(revision) : undefined),
    [analysis, active, revision],
  );
  useLayoutEffect(() => () => void analysis.stop(), [analysis]);
  return null;
}
