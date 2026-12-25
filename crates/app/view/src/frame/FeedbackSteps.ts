import { createContext, type Dispatch, type SetStateAction } from "react";
import type { Change, Shown } from "../board/tabs";

type Step = "Opened Files" | "Opened a board" | "Opened Settings";
export type Recording = { active: boolean; steps: readonly Step[] };

export const noSteps: Recording = { active: false, steps: [] };

/** The window has one recording, which all its Feedback tabs share. */
export const FeedbackSteps = createContext<{
  recording: Recording;
  setRecording: Dispatch<SetStateAction<Recording>>;
}>({ recording: noSteps, setRecording: () => {} });

function stepAt(shown: Shown): Step | undefined {
  if (shown.shownTab !== undefined) return "Opened a board";
  if (
    shown.documentPath !== undefined ||
    shown.pages?.some((tab) => tab.picker && tab.id === shown.shownPage)
  )
    return undefined;
  if (shown.page === "Home") return "Opened Files";
  return shown.page === "Settings" ? "Opened Settings" : undefined;
}

export function visitOf(
  change: Change,
  before: Shown,
  after: Shown,
): Step | undefined {
  // Restored boards are no choice of the player, and the next game replaces the board in place.
  if (
    change.type === "RestoreBoards" ||
    (change.type === "openTab" && change.replace !== undefined)
  )
    return undefined;
  const step = stepAt(after);
  return step === stepAt(before) && before.shownTab === after.shownTab
    ? undefined
    : step;
}

/** The queued update holds only the step, never the change that led to it. */
export function addStep(step: Step) {
  return (recording: Recording): Recording =>
    recording.active
      ? { ...recording, steps: [...recording.steps, step].slice(-20) }
      : recording;
}
