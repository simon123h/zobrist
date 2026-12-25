import { useState } from "react";
import styles from "../frame/Frame.module.css";
import pageStyles from "./pages.module.css";

const { closeQuestion, closeAnswers } = styles;
const { answers } = pageStyles;

type Props = {
  /** How many open games have changes that the server does not have. */
  unsaved: number;
  /** Saves these games. Resolves to the reason when one of them was not saved. */
  save: () => Promise<string | undefined>;
  signOut: () => void;
  stay: () => void;
};

/** Signing out removes the open games from the browser, so unsaved ones need an answer first. */
export function SignOutQuestion({ unsaved, save, signOut, stay }: Props) {
  const [busy, setBusy] = useState<"saving" | "leaving">();
  const [problem, setProblem] = useState<string>();
  const games = unsaved === 1 ? "1 game" : `${unsaved} games`;
  async function saveFirst() {
    setBusy("saving");
    setProblem(undefined);
    const reason = await save();
    if (reason === undefined) return signOut();
    setProblem(reason);
    setBusy(undefined);
  }
  return (
    <dialog
      className={closeQuestion}
      aria-labelledby="sign-out-message"
      aria-describedby="sign-out-reason"
      data-block-file-drop=""
      ref={(dialog) => {
        if (dialog && !dialog.open) dialog.showModal();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) stay();
      }}
    >
      <h2 id="sign-out-message">Save {games} before you sign out?</h2>
      <p id="sign-out-reason">
        Signing out removes your open games from this browser.
      </p>
      {problem && <p role="alert">{problem} You are still signed in.</p>}
      <div className={`${closeAnswers} ${answers}`}>
        <button
          type="button"
          className="actionButton"
          disabled={!!busy}
          onClick={stay}
        >
          Cancel
        </button>
        <button
          type="button"
          className="actionButton"
          disabled={!!busy}
          onClick={() => {
            setBusy("leaving");
            signOut();
          }}
        >
          Discard and sign out
        </button>
        <button
          type="button"
          className="actionButton mainButton"
          disabled={!!busy}
          onClick={() => void saveFirst()}
        >
          {busy === "saving" ? "Saving…" : "Save and sign out"}
        </button>
      </div>
    </dialog>
  );
}
