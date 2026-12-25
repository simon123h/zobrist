import { type Client, message } from "./api";

const LIMIT = 10_000;

export type Draft = {
  text: string;
  state?: "sending" | "sent";
  error?: string;
};

export async function send(
  api: Client,
  text: string,
  setDraft: (draft: Draft) => void,
) {
  setDraft({ text, state: "sending" });
  try {
    await api.sendFeedback(text);
    setDraft({ text: "", state: "sent" });
  } catch (error) {
    setDraft({ text, error: message(error) });
  }
}

/**
 * The caller keeps the whole draft. A look at the board drops this form, and a new one
 * must neither lose the text nor allow changes that the end of a running send would erase.
 */
export function FeedbackForm({
  api,
  draft: { text, state, error },
  setDraft,
}: {
  api: Client;
  draft: Draft;
  setDraft: (draft: Draft) => void;
}) {
  // The server counts characters too, not the two units that JavaScript needs for some of them.
  const length = [...text.trim()].length;
  const tooLong = length > LIMIT;

  return (
    <form
      className="feedback"
      onSubmit={(event) => {
        event.preventDefault();
        void send(api, text, setDraft);
      }}
    >
      <label>
        What does not work, and what do you miss?
        <textarea
          rows={8}
          autoComplete="off"
          value={text}
          readOnly={state === "sending"}
          onChange={(event) => setDraft({ text: event.target.value })}
        />
      </label>
      <p>
        The name and email address of your account are sent with it. Leave out
        passwords and access codes.
      </p>
      {tooLong && (
        <p role="alert">
          Your feedback has {length.toLocaleString("en")} characters. Shorten it
          to {LIMIT.toLocaleString("en")}.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {state === "sent" && <p role="status">Thank you. Your feedback is in.</p>}
      <button
        type="submit"
        className="primary"
        disabled={!length || tooLong || state === "sending"}
      >
        {state === "sending" ? "Sending…" : "Send"}
      </button>
    </form>
  );
}
