import { useState } from "react";
import { Page } from "./Databases";
import styles from "./Phone.module.css";

const { paste } = styles;

/** Takes the text of a game that the player copied elsewhere. */
export function PastePgn({
  back,
  open,
}: {
  back: () => void;
  open: (text: string) => void;
}) {
  const [text, setText] = useState("");
  return (
    <Page
      title="Paste PGN"
      back={back}
      // The keyboard of a phone would cover a button under the text.
      tools={
        <button
          type="button"
          className="actionButton mainButton"
          disabled={!text.trim()}
          onClick={() => open(text)}
        >
          Open game
        </button>
      }
    >
      <textarea
        className={paste}
        aria-label="PGN text"
        placeholder="Paste the text of a game here"
        value={text}
        spellCheck={false}
        autoCapitalize="off"
        onChange={(event) => setText(event.target.value)}
      />
    </Page>
  );
}
