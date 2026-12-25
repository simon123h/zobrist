import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Boards } from "../board/BoardPage";
import {
  apply,
  type Change,
  closeOrAsk,
  closeTab,
  focusOf,
  type Shown,
  sameTab,
  save,
  savesInPlace,
  settleBoard,
  type Tab,
  tabName,
  tellSaved,
} from "../board/tabs";
import { isSaveKey } from "../component";
import { ask } from "../ipc";
import styles from "./Frame.module.css";

const { closeQuestion, closeAnswers } = styles;

export function hasUnappliedInput(tab: Tab) {
  const { panel, picture, pasteDraft } = tab;
  if (panel?.type === "paste") return !!panel.text.trim();
  if (panel?.type === "setup") {
    const { pending, raw, position } = panel.draft;
    if (pending || raw || position.fen !== picture.fen) return true;
  }
  return !!pasteDraft?.trim();
}

type Replacement = Extract<
  Change,
  { type: "placeTab" | "placePage" | "backInTab" }
>;

type PendingReplacement = {
  game: number;
  finish: (afterSaveAs?: boolean) => void;
};

/**
 * Asks before a board goes away with changes. A close names its tab, and navigation or a drop
 * can retire a board without activating its tab first.
 */
export function usePaneChanges(
  newest: RefObject<Shown>,
  boards: Boards,
  hasTileDraft: (game: number) => boolean,
  restoreFocus: RefObject<HTMLElement | null>,
) {
  const [question, setQuestion] = useState<PendingReplacement>();
  const [saveAs, setSaveAs] = useState<PendingReplacement>();
  const [saving, setSaving] = useState(false);
  const pending = useRef(0);
  const { change, now } = boards;
  const hasDraft = useCallback(
    (game: number) => {
      const tab = now(game);
      return (tab && hasUnappliedInput(tab)) || hasTileDraft(game);
    },
    [now, hasTileDraft],
  );
  const close = useCallback(
    (game: number) => void closeOrAsk(game, now, change, () => hasDraft(game)),
    [now, change, hasDraft],
  );
  const destinationOpen = saveAs && now(saveAs.game)?.gameData === "openToSave";
  useLayoutEffect(() => {
    if (saveAs && !destinationOpen) setSaveAs(undefined);
  }, [saveAs, destinationOpen]);
  function replace(action: Replacement) {
    if (question || saveAs) return;
    const request = ++pending.current;
    const before = newest.current;
    const after = apply(before, action);
    const removed = before.tabs.find(
      (tab) => !after.tabs.some((each) => each.game === tab.game),
    );
    if (!removed) {
      change(action);
      return;
    }
    if (before.asksToClose !== undefined) return;
    const { game } = removed;
    const stillHere = (afterSaveAs = false) => {
      const current = newest.current;
      return (
        pending.current === request &&
        !document.body.inert &&
        sameTab(
          afterSaveAs ? { board: game } : focusOf(before),
          focusOf(current),
        ) &&
        current.asksToClose === undefined &&
        now(game) &&
        !apply(current, action).tabs.some((tab) => tab.game === game)
      );
    };
    const finish = (afterSaveAs = false) => {
      setQuestion(undefined);
      if (!stillHere(afterSaveAs)) return;
      change(action);
      void ask({ type: "CloseGame", game });
    };
    async function check() {
      await settleBoard(game, now);
      if (!stillHere()) return;
      if (now(game)?.picture.unsaved || hasDraft(game))
        setQuestion({ game, finish });
      else finish();
    }
    void check();
  }
  const hasPlace = (game: number) => {
    const picture = now(game)?.picture;
    return !!picture && savesInPlace(picture);
  };
  async function saveInPlace(game: number) {
    const saved = await save(game, "Save", undefined, now, change);
    const picture = saved ? now(game)?.picture : undefined;
    if (picture) tellSaved(boards.app, picture);
    return saved;
  }
  const cancel = () => setQuestion(undefined);
  const saveFirst = async () => {
    if (!question || saving) return;
    const { game, finish } = question;
    if (hasDraft(game) || !hasPlace(game)) {
      cancel();
      change({ type: "showTab", game });
      if (!hasDraft(game)) {
        setSaveAs(question);
        change({ type: "setGameData", game, gameData: "openToSave" });
      }
      return;
    }
    setSaving(true);
    try {
      if (await saveInPlace(game)) {
        if (!now(game)?.picture.unsaved && !hasDraft(game)) finish();
      } else {
        cancel();
        change({ type: "showTab", game });
      }
    } finally {
      setSaving(false);
    }
  };
  const closeDialog = useRef<HTMLDialogElement | null>(null);
  const keepTab = () => {
    // The page takes no focus while the dialog makes it inert.
    closeDialog.current?.close();
    const { asksToClose, shownTab } = newest.current;
    change({ type: "keepTab" });
    if (asksToClose === shownTab)
      restoreFocus.current?.focus({ preventScroll: true });
    restoreFocus.current = null;
  };
  const closeSaved = (game: number) => {
    const tab = now(game);
    if (
      tab &&
      !tab.picture.unsaved &&
      !tab.saveWarning &&
      !hasDraft(game) &&
      !document.body.inert
    )
      closeTab(game, change);
    else {
      change({ type: "keepTab" });
      if (tab?.saveWarning) change({ type: "showTab", game });
    }
  };
  const saveAndClose = async (game: number) => {
    if (saving) return;
    if (hasDraft(game) || !hasPlace(game)) {
      keepTab();
      change({ type: "showTab", game });
      if (!hasDraft(game)) {
        change({ type: "setGameData", game, gameData: "openToSave" });
        change({ type: "closeAfterSave", game });
      }
      return;
    }
    setSaving(true);
    try {
      if (await saveInPlace(game)) closeSaved(game);
      else {
        keepTab();
        change({ type: "showTab", game });
      }
    } finally {
      setSaving(false);
    }
  };
  const closing = newest.current.tabs.find(
    ({ game }) => game === newest.current.asksToClose,
  );
  const closePrompt = closing && (
    <dialog
      key={closing.game}
      className={closeQuestion}
      aria-labelledby="close-message"
      aria-describedby="close-reason"
      data-block-file-drop=""
      ref={(dialog) => {
        closeDialog.current = dialog;
        if (dialog && !dialog.open) dialog.showModal();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isSaveKey(event.nativeEvent)) event.preventDefault();
        if (event.key !== "Tab") return;
        // Past its last button, Tab would leave the page for the window.
        const buttons = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            "button:enabled",
          ),
        ];
        const edge = event.shiftKey ? buttons[0] : buttons.at(-1);
        if (edge && document.activeElement !== edge) return;
        event.preventDefault();
        (event.shiftKey ? buttons.at(-1) : buttons[0])?.focus();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) keepTab();
      }}
    >
      <h2 id="close-message">
        {hasDraft(closing.game)
          ? "Discard unfinished changes to "
          : "Save changes to "}
        {tabName(closing.picture)}?
      </h2>
      <p id="close-reason">
        Board {newest.current.tabs.indexOf(closing) + 1}{" "}
        {hasDraft(closing.game)
          ? "has an unfinished entry. Finish it before you save the game."
          : "has unsaved changes."}
      </p>
      <div className={closeAnswers}>
        <button
          type="button"
          className="actionButton"
          disabled={saving}
          onClick={keepTab}
        >
          Cancel
        </button>
        <button
          type="button"
          className="actionButton"
          disabled={saving}
          onClick={() => closeTab(closing.game, change)}
        >
          Discard
        </button>
        <button
          type="button"
          className="actionButton mainButton"
          disabled={saving}
          onClick={() => saveAndClose(closing.game)}
        >
          {hasDraft(closing.game) ? "Keep editing" : "Save"}
        </button>
      </div>
    </dialog>
  );
  const replacePrompt = question && (
    <dialog
      className={closeQuestion}
      aria-labelledby="replace-message"
      data-block-file-drop=""
      ref={(dialog) => {
        if (dialog && !dialog.open) dialog.showModal();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isSaveKey(event.nativeEvent)) event.preventDefault();
      }}
      onCancel={(event) => {
        if (saving) event.preventDefault();
        else cancel();
      }}
    >
      <p id="replace-message">
        Board{" "}
        {newest.current.tabs.findIndex((tab) => tab.game === question.game) + 1}{" "}
        has unsaved changes.
      </p>
      <div className={closeAnswers}>
        <button
          type="button"
          className="actionButton"
          disabled={saving}
          onClick={cancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="actionButton"
          disabled={saving}
          onClick={() => question.finish()}
        >
          Discard
        </button>
        <button
          type="button"
          className="actionButton mainButton"
          disabled={saving}
          onClick={saveFirst}
        >
          {hasDraft(question.game)
            ? "Keep editing"
            : hasPlace(question.game)
              ? "Save"
              : "Save…"}
        </button>
      </div>
    </dialog>
  );
  return {
    prompt: closePrompt ?? replacePrompt,
    close,
    afterSave: (game: number) => {
      if (newest.current.closesAfterSave === game)
        return () => {
          if (newest.current.closesAfterSave === game) closeSaved(game);
        };
      if (saveAs?.game !== game) return;
      return () => {
        if (!now(game)?.picture.unsaved && !hasDraft(game)) saveAs.finish(true);
      };
    },
    edit: (action: Change) => {
      if (
        action.type === "placePage" ||
        action.type === "placeTab" ||
        action.type === "backInTab"
      )
        replace(action);
      else change(action);
    },
  };
}
