import type { ReactNode } from "react";
import { ask, errorText } from "../ipc";
import { PositionSetupPanel } from "./PositionSetupPanel";
import styles from "./PositionTools.module.css";
import type { SetupEdit } from "./positionSetup";
import {
  applyPosition,
  type Change,
  type PositionPanelState,
  pastedText,
  type Tab,
} from "./tabs";

const { actions, pastePanel, pgnField, problem, textButton } = styles;

function focusPaste(field: HTMLTextAreaElement | null) {
  field?.focus();
}

/** The panel of a mode of the board, in place of the tool row and the faces. */
export function PositionPanel({
  tab,
  now,
  change,
  onEditSetup,
}: {
  tab: Tab;
  now: (game: number) => Tab | undefined;
  change: (change: Change) => void;
  onEditSetup: (edit: SetupEdit) => void;
}) {
  const { game, panel } = tab;
  const setPanel = (next: PositionPanelState | undefined) =>
    change({ type: "setPanel", game, panel: next });
  let controls: ReactNode = null;
  if (panel?.type === "setup") {
    controls = (
      <PositionSetupPanel
        setup={panel.draft}
        refused={panel.status === "refused"}
        onChoose={(tool) =>
          setPanel({ ...panel, draft: { ...panel.draft, tool } })
        }
        onEdit={onEditSetup}
        onCancel={() => setPanel(undefined)}
        onUse={async () => {
          setPanel({ ...panel, status: "pending" });
          const description = await (panel.draft.pending ?? panel.draft);
          if (
            !(await applyPosition(game, description.position.fen, now, change))
          ) {
            setPanel({
              type: "setup",
              draft: { ...description, tool: panel.draft.tool },
              status: "refused",
            });
          } else {
            setPanel(undefined);
          }
        }}
      />
    );
  } else if (panel?.type === "paste") {
    const { combined, text } = panel;
    // Only the first field can identify a FEN. A PGN may itself contain a FEN tag.
    const firstField = text.trim().split(/\s/, 1)[0] ?? "";
    const position =
      combined &&
      !/^[{[;]/.test(firstField) &&
      firstField.split("/").length === 8;
    const submit = async () => {
      setPanel({ ...panel, status: "pending" });
      const refuse = (problem: string) =>
        setPanel({ ...panel, status: "refused", problem });
      try {
        if (position) {
          if (await applyPosition(game, text.trim(), now, change))
            setPanel(undefined);
          else refuse("This FEN does not describe a legal position.");
          return;
        }
        const { opened, further } = await ask({ type: "OpenPgnText", text });
        if (!opened) {
          refuse(
            combined
              ? "Enter a PGN game or a legal FEN position."
              : "This text holds no game.",
          );
          return;
        }
        if (combined && opened.problem) {
          await ask({ type: "CloseGame", game: opened.game });
          // The reader normally opens the valid prefix. This field keeps the original text instead.
          refuse(opened.problem.replace(/, \d+ moves? kept$/, ""));
          return;
        }
        setPanel(undefined);
        change({
          type: "openTab",
          origin: game,
          game: opened.game,
          picture: opened.picture,
          openingProblem: opened.problem,
          pasted: pastedText(text, further),
        });
      } catch (error) {
        refuse(errorText(error));
      }
    };
    controls = (
      <div className={pastePanel}>
        <label>
          {combined ? "PGN or FEN" : "PGN text"}
          <textarea
            ref={combined ? focusPaste : undefined}
            className={pgnField}
            value={panel.text}
            spellCheck={false}
            onChange={({ currentTarget }) =>
              setPanel({
                type: "paste",
                text: currentTarget.value,
                ...(combined && { combined }),
              })
            }
          />
        </label>
        {panel.status === "refused" && (
          <p className={problem} role="alert">
            {panel.problem}
          </p>
        )}
        <div className={actions}>
          <button type="button" className={textButton} onClick={submit}>
            {position ? "Use position" : "Open as new game"}
          </button>
          <button
            type="button"
            className={textButton}
            onClick={() => setPanel(undefined)}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }
  return controls;
}
