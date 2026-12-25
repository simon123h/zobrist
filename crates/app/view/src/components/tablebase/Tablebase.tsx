import { useState } from "react";
import type { Game } from "../../component";
import { errorText } from "../../ipc";
import { askLichess, useAskingLichess, useTablebase } from "./followTablebase";
import styles from "./Tablebase.module.css";

const { panel, controls, refusal, summary, moveList, win, loss } = styles;

const disclosure =
  "Sends each position with up to 7 pieces to the Lichess endgame tablebase until you stop it.";

function tone(outcome: string) {
  return outcome === "Win" ? win : outcome === "Loss" ? loss : undefined;
}

export function Tablebase({ game }: { game: Game }) {
  const { picture } = game;
  const { revision, tablebaseUnavailableReason: unavailable } = picture;
  const asking = useAskingLichess();
  const { answer, retry } = useTablebase(
    game.id,
    revision,
    unavailable === null,
    asking,
  );
  const fromFiles = answer?.type === "Evaluated" && answer.source === "Files";
  const [failed, setFailed] = useState<{ revision: number; reason: string }>();
  const side = picture.turn === "black" ? "Black" : "White";

  return (
    <section aria-label="Lichess endgame tablebase" className={panel}>
      <div className={controls}>
        {(asking || !fromFiles) && (
          <button
            type="button"
            title={asking ? undefined : disclosure}
            onClick={() => askLichess(!asking)}
          >
            {!asking
              ? "Ask Lichess"
              : fromFiles
                ? "Stop asking Lichess"
                : "Stop"}
          </button>
        )}
        {answer?.type === "Evaluated" ? (
          <strong role="status" className={summary}>
            {side} to move: {answer.outcome}
            {answer.distance && ` · ${answer.distance}`}
            {fromFiles && <small> · Your tablebase files</small>}
          </strong>
        ) : (
          <span>
            {asking
              ? (unavailable ??
                (answer ? null : "Asking the Lichess endgame tablebase…"))
              : disclosure}
          </span>
        )}
      </div>
      {answer?.type === "Refused" && (
        <p role="alert" className={refusal}>
          {answer.reason}{" "}
          <button type="button" onClick={retry}>
            Try again
          </button>
        </p>
      )}
      {failed?.revision === revision && (
        <p role="alert" className={refusal}>
          {failed.reason}
        </p>
      )}
      {answer?.type === "Evaluated" && (
        <div className={moveList}>
          <table>
            <thead>
              <tr>
                <th scope="col">Move</th>
                <th scope="col">Outcome for {side}</th>
                <th
                  scope="col"
                  title="Moves to mate. DTZ counts the half-moves to the next capture or pawn move."
                >
                  Distance
                </th>
              </tr>
            </thead>
            <tbody>
              {answer.moves.map(({ san, play, outcome, distance }) => (
                <tr key={san}>
                  <td>
                    <button
                      type="button"
                      aria-label={`Play ${san}`}
                      onClick={() => {
                        setFailed(undefined);
                        void game
                          .edit({ type: "PlayMove", revision, ...play })
                          .catch((reason) =>
                            setFailed({
                              revision,
                              reason: errorText(reason),
                            }),
                          );
                      }}
                    >
                      {san}
                    </button>
                  </td>
                  <td className={tone(outcome)}>{outcome}</td>
                  <td>{distance}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
