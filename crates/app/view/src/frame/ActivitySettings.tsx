import { useState } from "react";
import {
  activityText,
  activityTextVersion as text,
} from "../controls/ActivityQuestion";
import type { ActivityAnswer } from "../controls/activityEvents";
import styles from "./PageArea.module.css";

const { library, privacy, sidebarChoice } = styles;

/** Lets a player change the answer to `ActivityQuestion` and delete the log so far. */
export function ActivitySettings({
  answer,
  unsaved,
  change,
  forget,
}: {
  /** Nothing while the player has not answered. */
  answer: ActivityAnswer | null;
  /** Whether the server could not store yet that the player shares less. */
  unsaved: boolean;
  change: (answer: ActivityAnswer) => Promise<void>;
  forget: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [deleted, setDeleted] = useState(false);
  const shares = answer?.log === "yes";

  async function run(step: () => Promise<void>, deletes = false) {
    setBusy(true);
    setError("");
    setDeleted(false);
    try {
      await step();
      setDeleted(deletes);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`${library} ${privacy}`} aria-label="Privacy">
      <h2>Help improve Zobrist</h2>
      <p>{activityText}</p>
      <label className={sidebarChoice}>
        <input
          type="checkbox"
          checked={shares}
          disabled={busy}
          onChange={({ currentTarget: { checked } }) =>
            void run(() =>
              change(
                // The topics have a switch of their own, so this one leaves them off.
                checked
                  ? { log: "yes", topics: false, text }
                  : { log: "no", text },
              ),
            )
          }
        />
        Share what I use
      </label>
      <label className={sidebarChoice}>
        <input
          type="checkbox"
          checked={shares && answer.topics}
          disabled={busy || !shares}
          onChange={({ currentTarget: { checked } }) =>
            void run(() => change({ log: "yes", topics: checked, text }))
          }
        />
        Also share the topics I ask the Assistant about
      </label>
      {shares && (
        <button
          type="button"
          className="actionButton"
          disabled={busy}
          onClick={() => void run(forget, true)}
        >
          Delete what was recorded
        </button>
      )}
      {unsaved && (
        <p role="alert">
          Zobrist could not save this change yet and tries again every minute.
          Until then it records nothing here, but your other devices may still
          record.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {deleted && <p role="status">Zobrist deleted what it recorded.</p>}
    </section>
  );
}
