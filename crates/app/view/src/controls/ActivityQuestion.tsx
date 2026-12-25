import { useId, useLayoutEffect, useRef, useState } from "react";
import { isSaveKey } from "../component";
import styles from "./ActivityQuestion.module.css";

const { dialog, answers } = styles;

/** Goes up with every change to `activityText`, so that an answer says what the player read. */
export const activityTextVersion = 1;
export const activityText =
  "If you agree, Zobrist records which pages you open, which buttons you click, what you do in Zobrist Cloud and the topics you ask the Assistant about, together with your account and on every device you sign in on. The administrator uses it to improve Zobrist and to help you when you ask for support, and can see it for 90 days. It never includes your games, openings, files or opponents, or the text of your searches and conversations. You can turn this off at any time, and Zobrist then deletes what it recorded. Please agree only if you are 16 or older.";

/** Asks once whether Zobrist may log what the player uses. */
export function ActivityQuestion({
  share,
  decline,
}: {
  /** Stores the yes. An error stays on the screen, and the player can answer again. */
  share: () => Promise<void>;
  /** Closing the question counts as a no too. */
  decline: () => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const start = useRef<HTMLHeadingElement>(null);
  const title = useId();
  const text = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const element = modal.current;
    element?.showModal();
    // The question can open while somebody types, and an Enter must not answer it.
    start.current?.focus();
    return () => element?.close();
  }, []);

  async function agree() {
    setBusy(true);
    setError("");
    try {
      await share();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={modal}
      className={dialog}
      data-block-file-drop
      aria-labelledby={title}
      aria-describedby={text}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isSaveKey(event.nativeEvent)) event.preventDefault();
      }}
      onClose={() => {
        // This event also comes after an answer has removed the question.
        if (modal.current) decline();
      }}
    >
      <h2 id={title} ref={start} tabIndex={-1}>
        Help improve Zobrist?
      </h2>
      <p id={text}>{activityText}</p>
      {error && <p role="alert">{error}</p>}
      {/* Both answers look the same, so that neither is suggested. */}
      <div className={answers}>
        <button
          type="button"
          className="actionButton"
          disabled={busy}
          onClick={() => void agree()}
        >
          Share
        </button>
        <button type="button" className="actionButton" onClick={decline}>
          Don't share
        </button>
      </div>
    </dialog>
  );
}
