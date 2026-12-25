import { useEffect, useState } from "react";
import styles from "../controls/GuidedTour.module.css";
import { ask } from "../ipc";
import { phoneWelcome } from "./tourSteps";

const { choice, answers } = styles;

/** What a new player reads first in the phone view, which has no room for the guided tour. */
export function PhoneWelcome() {
  const [isNew, setNew] = useState(false);
  useEffect(() => {
    void ask({ type: "IsNewPlayer" }).then((player) => setNew(player.new));
  }, []);
  if (!isNew) return null;
  return (
    <dialog
      className={choice}
      aria-labelledby="phone-welcome"
      ref={(dialog) => {
        if (dialog && !dialog.open) dialog.showModal();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onClose={() => {
        setNew(false);
        void ask({ type: "EndWelcome" });
      }}
    >
      <h2 id="phone-welcome">{phoneWelcome.title}</h2>
      {phoneWelcome.sentences.map((sentence) => (
        <p key={sentence}>{sentence}</p>
      ))}
      <div className={answers}>
        <button
          type="button"
          className="actionButton mainButton"
          onClick={({ currentTarget }) =>
            currentTarget.closest("dialog")?.close()
          }
        >
          Start
        </button>
      </div>
    </dialog>
  );
}
