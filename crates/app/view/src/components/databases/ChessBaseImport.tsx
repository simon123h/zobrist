import { LoaderCircle } from "lucide-react";
import { useId, useRef, useState } from "react";
import styles from "../../controls/CollectionPage.module.css";
import type { Response } from "../../generated/Response";
import { ask, errorText } from "../../ipc";
import page from "./DatabasesPage.module.css";

const {
  button,
  confirmation,
  confirmationActions,
  confirmButton,
  pathText,
  refusal,
  title,
} = styles;
const { progress, spinner } = page;

type Imported = Extract<Response, { type: "ImportChessBase" }>;
export type Choice = { source: string; destination: string; sample: boolean };
type Stage =
  | { kind: "Confirm"; choice: Choice }
  | { kind: "Running"; choice: Choice; stopping: boolean; error?: string }
  | { kind: "Failed"; message: string }
  | { kind: "Done"; result: Imported };

export function ChessBaseImport({
  choice,
  onDismiss,
  onImported,
}: {
  choice: Choice;
  onDismiss: () => void;
  onImported: (result: Imported) => void;
}) {
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [stage, show] = useState<Stage>({ kind: "Confirm", choice });

  async function start(choice: Choice) {
    show({ kind: "Running", choice, stopping: false });
    try {
      const result = await ask({ type: "ImportChessBase", ...choice });
      show({ kind: "Done", result });
      onImported(result);
    } catch (cause) {
      show({ kind: "Failed", message: errorText(cause) });
    }
  }

  async function cancel() {
    if (stage.kind !== "Running" || stage.stopping) return;
    show({ kind: "Running", choice: stage.choice, stopping: true });
    try {
      const { running } = await ask({
        type: "CancelChessBaseImport",
        destination: stage.choice.destination,
      });
      if (running) return;
      throw new Error("The importer is not running yet. Try Cancel again.");
    } catch (cause) {
      // The import answer can arrive before the cancellation acknowledgement.
      show((current) =>
        current.kind === "Running" && current.choice === stage.choice
          ? { ...current, stopping: false, error: errorText(cause) }
          : current,
      );
    }
  }

  return (
    <dialog
      onClose={onDismiss}
      data-block-file-drop=""
      className={confirmation}
      aria-labelledby={heading}
      ref={(node) => {
        dialog.current = node;
        if (node && !node.open) node.showModal();
      }}
      onCancel={(event) => {
        if (stage.kind === "Running") event.preventDefault();
      }}
    >
      <h2 id={heading} className={title}>
        {stage.kind === "Done" ? "Database added" : "Import ChessBase"}
      </h2>
      {stage.kind === "Failed" && (
        <p className={`${refusal} ${pathText}`} role="alert">
          {stage.message}
        </p>
      )}
      {(stage.kind === "Confirm" || stage.kind === "Running") && (
        <dl className={pathText}>
          <dt>Source</dt>
          <dd>{stage.choice.source}</dd>
          <dt>New database</dt>
          <dd>{stage.choice.destination}</dd>
          <dt>Audit report</dt>
          <dd>{stage.choice.destination}.report.jsonl</dd>
        </dl>
      )}
      {stage.kind === "Confirm" && (
        <>
          <p>
            Keep the companion files beside the source and leave them unchanged
            during import. Missing names or annotations are reported. An
            unreadable game stops the import.
          </p>
          <label>
            <input
              type="checkbox"
              checked={stage.choice.sample}
              onChange={(event) =>
                show({
                  ...stage,
                  choice: { ...stage.choice, sample: event.target.checked },
                })
              }
            />{" "}
            Import only the first 1,000 records
          </label>
        </>
      )}
      {stage.kind === "Running" && (
        <>
          <div className={progress} role="status">
            <LoaderCircle aria-hidden="true" className={spinner} />
            {stage.stopping
              ? "Stopping import…"
              : stage.choice.sample
                ? "Importing up to 1,000 records…"
                : "Importing and checking games…"}
          </div>
          {stage.error && <p role="alert">{stage.error}</p>}
        </>
      )}
      {stage.kind === "Done" && (
        <div role="status">
          <p className={pathText}>{stage.result.path}</p>
          <p>
            Games imported · {stage.result.games.toLocaleString("en")}
            <br />
            Non-game records skipped ·{" "}
            {stage.result.skipped.toLocaleString("en")}
            <br />
            Records with warnings · {stage.result.warnings.toLocaleString("en")}
          </p>
          <p className={pathText}>Audit report · {stage.result.audit}</p>
          {stage.result.cleanup && <p role="alert">{stage.result.cleanup}</p>}
        </div>
      )}
      <div className={confirmationActions}>
        {stage.kind === "Running" ? (
          <button
            type="button"
            className={button}
            disabled={stage.stopping}
            onClick={() => void cancel()}
          >
            Cancel import
          </button>
        ) : (
          <button
            type="button"
            className={button}
            onClick={() => dialog.current?.close()}
          >
            {stage.kind === "Confirm" ? "Cancel" : "Close"}
          </button>
        )}
        {stage.kind === "Confirm" && (
          <button
            type="button"
            className={`${button} ${confirmButton}`}
            onClick={() => void start(stage.choice)}
          >
            Import and add
          </button>
        )}
      </div>
    </dialog>
  );
}
