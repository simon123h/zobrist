import { Copy } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import styles from "./Feedback.module.css";
import { FeedbackSteps, noSteps } from "./FeedbackSteps";

const {
  feedback,
  note,
  field,
  details,
  actions,
  recordedSteps,
  copied,
  refusal,
} = styles;

export function Feedback({
  version: answer,
}: {
  version: Promise<{ version: string }>;
}) {
  const [message, setMessage] = useState("");
  const [detailed, setDetailed] = useState(false);
  const [version, setVersion] = useState<string | null>();
  const [result, setResult] = useState<"copied" | "refused">();
  const { recording, setRecording } = useContext(FeedbackSteps);
  const { active, steps } = recording;
  // Clearing and starting again replace the list, so a choice of the old list no longer counts.
  const [included, include] = useState<typeof steps>();
  const toggle = useRef<HTMLButtonElement>(null);
  const latestCopy = useRef(0);
  const preview = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  useEffect(() => {
    void answer.then(
      ({ version }) => setVersion(version),
      () => setVersion(null),
    );
  }, [answer]);

  useEffect(() => {
    if (!included || included === steps) return;
    latestCopy.current++;
    setResult(undefined);
    include(undefined);
  }, [included, steps]);

  const lines = steps.map((step, index) => `${index + 1}. ${step}`);
  const report = !message.trim()
    ? ""
    : [
        message,
        detailed &&
          `Technical details\nApp: Zobrist desktop\nVersion: ${version}`,
        included === steps && `Recorded steps\n${lines.join("\n")}`,
      ]
        .filter(Boolean)
        .join("\n\n");

  function forgetCopy() {
    latestCopy.current++;
    setResult(undefined);
  }

  async function copy() {
    const request = ++latestCopy.current;
    setResult(undefined);
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([report], { type: "text/plain" }),
        }),
      ]);
      if (request === latestCopy.current) setResult("copied");
    } catch {
      if (request !== latestCopy.current) return;
      setResult("refused");
      preview.current?.focus();
      preview.current?.select();
    }
  }

  return (
    <section className={feedback} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Beta feedback</h2>
      <p className={note}>
        Write your feedback, check the preview, then copy it. Copying puts it on
        your clipboard only. You choose where to paste it, and Zobrist sends
        nothing.
      </p>
      <div className={field}>
        <p id={`${id}-recording`} className={note} aria-live="polite">
          {active
            ? `Recording. Repeat the problem, then return here to stop. Steps so far: ${steps.length}.`
            : steps.length > 0
              ? `Steps recorded: ${steps.length}. Recording again starts over.`
              : "Optional: record steps while you repeat a problem. This notes only when you open Files, a board or Settings, keeps the last 20 and stays in this window."}
        </p>
        <div className={actions}>
          <button
            ref={toggle}
            type="button"
            className="actionButton"
            aria-describedby={`${id}-recording`}
            onClick={() =>
              setRecording(
                active
                  ? (current) => ({ ...current, active: false })
                  : { active: true, steps: [] },
              )
            }
          >
            {active ? "Stop recording" : "Record steps"}
          </button>
          {(active || steps.length > 0) && (
            <button
              type="button"
              className="actionButton"
              onClick={() => {
                // This button goes away with the steps and must not take the focus with it.
                flushSync(() => setRecording(noSteps));
                toggle.current?.focus();
              }}
            >
              Clear steps
            </button>
          )}
        </div>
        {steps.length > 0 && (
          <details className={recordedSteps}>
            <summary>Recorded steps</summary>
            <ol>
              {lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ol>
          </details>
        )}
      </div>
      <div className={field}>
        <label htmlFor={`${id}-message`}>Your feedback</label>
        <textarea
          id={`${id}-message`}
          aria-describedby={`${id}-warning`}
          placeholder="What happened, and what did you expect?"
          autoComplete="off"
          spellCheck={false}
          value={message}
          onChange={(event) => {
            forgetCopy();
            setMessage(event.currentTarget.value);
          }}
        />
        <p id={`${id}-warning`} className={note}>
          Leave out passwords, access codes, private games and anything else you
          would not share.
        </p>
      </div>
      <div className={details}>
        <input
          id={`${id}-details`}
          type="checkbox"
          aria-describedby={`${id}-contents`}
          checked={detailed}
          disabled={!version}
          onChange={(event) => {
            forgetCopy();
            setDetailed(event.currentTarget.checked);
          }}
        />
        <label htmlFor={`${id}-details`}>Include technical details</label>
        <p id={`${id}-contents`} className={note}>
          {version === null
            ? "Technical details are unavailable. You can still copy your message."
            : "Adds only the app name and version."}
        </p>
      </div>
      {!active && steps.length > 0 && (
        <div className={details}>
          <input
            id={`${id}-steps`}
            type="checkbox"
            aria-describedby={`${id}-order`}
            checked={included === steps}
            onChange={(event) => {
              forgetCopy();
              include(event.currentTarget.checked ? steps : undefined);
            }}
          />
          <label htmlFor={`${id}-steps`}>Include recorded steps</label>
          <p id={`${id}-order`} className={note}>
            Adds the recorded steps, oldest first. Check them in the preview.
          </p>
        </div>
      )}
      <div className={field}>
        <label htmlFor={`${id}-preview`}>Preview</label>
        <textarea
          id={`${id}-preview`}
          ref={preview}
          readOnly
          placeholder="The exact text to copy appears here."
          autoComplete="off"
          spellCheck={false}
          value={report}
        />
      </div>
      <div className={actions}>
        <button
          type="button"
          className="actionButton"
          disabled={!report}
          onClick={copy}
        >
          <Copy aria-hidden="true" />
          Copy feedback
        </button>
        <p role="status" className={copied}>
          {result === "copied" &&
            "Copied to your clipboard. Paste it where you want to share it."}
        </p>
      </div>
      {result === "refused" && (
        <p role="alert" className={refusal}>
          Could not copy your feedback to the clipboard. The preview is
          selected. Copy it with your usual keyboard shortcut.
        </p>
      )}
    </section>
  );
}
