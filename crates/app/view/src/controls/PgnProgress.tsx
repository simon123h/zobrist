import { useEffect, useState } from "react";
import type { Response } from "../generated/Response";
import { ask, errorText } from "../ipc";
import collection from "./CollectionPage.module.css";
import styles from "./PgnProgress.module.css";

const { button } = collection;
const { controls, diagnostic } = styles;
type Counts = Extract<Response, { type: "PollDatabaseImport" }>;

export function PgnProgress({ destination }: { destination: string }) {
  const [counts, update] = useState<Counts>();
  const [stopping, stop] = useState<"Stopping…" | "Finishing…" | null>(null);
  const [error, showError] = useState("");

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const answer = await ask({ type: "PollDatabaseImport", destination });
        if (active && answer.running) update(answer);
      } catch (cause) {
        if (active) showError(errorText(cause));
      }
      if (active) timer = setTimeout(poll, 500);
    }
    update(undefined);
    stop(null);
    showError("");
    timer = setTimeout(poll, 150);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [destination]);

  async function cancel() {
    stop("Stopping…");
    try {
      const { abandoned } = await ask({
        type: "CancelDatabaseImport",
        destination,
      });
      if (!abandoned) stop("Finishing…");
    } catch (cause) {
      stop(null);
      showError(errorText(cause));
    }
  }

  if (!counts && !error) return null;
  return (
    <div className={controls}>
      {counts && (
        <>
          <span>
            {counts.games.toLocaleString("en")}{" "}
            {counts.games === 1 ? "game" : "games"} read
          </span>
          {counts.firstProblem && (
            <span className={diagnostic} title={counts.firstProblem}>
              {counts.problems.toLocaleString("en")}{" "}
              {counts.problems === 1 ? "problem" : "problems"} ·{" "}
              {counts.firstProblem}
            </span>
          )}
          <button
            type="button"
            className={button}
            disabled={stopping !== null}
            onClick={() => void cancel()}
          >
            {stopping ?? "Cancel import"}
          </button>
        </>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
