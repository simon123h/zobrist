import { Eye, GitBranch } from "lucide-react";
import {
  type ReactNode,
  use,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  acceptsBoardShortcut,
  BoardIdentity,
  type Game,
  isSaveKey,
} from "../component";
import type { GameResult } from "../generated/GameResult";
import type { MoveAction } from "../generated/MoveAction";
import type { NotationMove } from "../generated/NotationMove";
import { CommentText } from "./CitedGames";
import controls from "./CollectionPage.module.css";
import { Menu, type MenuAction, type MenuPoint } from "./Menu";
import { symbols, variationTools } from "./moveTools";
import styles from "./Notation.module.css";
import {
  annotationShortcut,
  changeNotationView,
  containsSelection,
  currentMove,
  hasVariations,
  type NotationView,
  type SymbolKey,
  trainingLine,
  useNotationView,
} from "./notationView";

const {
  notation,
  line,
  step,
  moveNumber,
  moveText,
  comment,
  variation,
  recordedValues,
  notationScroller,
  heading,
  headline,
  context,
  openingOnBoard,
  result,
  empty,
  commentTools,
  commentField,
  commit,
  problem,
  displayTools,
  branchCount,
  timeFields,
  quickTimes,
} = styles;

type MoveMenu = {
  move: NotationMove;
  point: MenuPoint;
  button: HTMLButtonElement;
  revision: number;
  editRevision: number;
  submenu: string | null;
  /** Opened with the key of a symbol, the menu holds only the symbols of that kind. */
  symbols?: SymbolKey;
};

type CommentSide = "before" | "after";
type Comments = {
  place: number[];
  side: CommentSide;
  label: string;
  texts: string[];
};
type Draft = Comments & {
  index: number;
  editRevision: number;
  text: { current: string };
};

type Editor = { draft: Draft; saving?: boolean; error?: string };
// A save can finish after the tile was closed, even after it was opened again.
const editors = new WeakMap<object, Editor>();
const listeners = new Set<() => void>();

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function changeEditor(board: object, editor: Editor | null) {
  if (editor) editors.set(board, editor);
  else editors.delete(board);
  for (const notify of listeners) notify();
}

export function hasDraft(board: object, changedOnly = false) {
  const draft = editors.get(board)?.draft;
  return (
    !!draft &&
    (!changedOnly || draft.text.current !== (draft.texts[draft.index] ?? ""))
  );
}

/** The edit that saves the comment being written on this board, if there is anything to save. */
export function commentEdit(board: object) {
  const editor = editors.get(board);
  if (!editor || editor.saving) return undefined;
  const { place, side, index, editRevision, texts } = editor.draft;
  const text = editor.draft.text.current.trim();
  if (text === (texts[index] ?? "")) return undefined;
  const type = side === "before" ? "SetCommentBefore" : "SetComment";
  return { place, editRevision, action: { type, index, text } } as const;
}

function moveComments(move: NotationMove, side: CommentSide): Comments {
  return {
    place: move.place,
    side,
    label: `${side} ${moveLabel(move)}`,
    texts: side === "before" ? move.commentsBefore : move.commentsAfter,
  };
}

function commentLabel({ label, texts }: Comments, index: number) {
  return texts.length > 1
    ? `${label} (${index + 1} of ${texts.length})`
    : label;
}

export function moveLabel(move: NotationMove) {
  return `${move.number}${move.side === "white" ? "." : "..."} ${move.text}`;
}

const keySymbolLabels: Record<SymbolKey, string> = {
  "!": "! Good move",
  "?": "? Mistake",
  "=": "= Equal position",
};

function symbolEntries<Sign extends string>(
  choices: readonly (readonly [Sign, string])[],
  current: Sign | null,
  set: (symbol: Sign | null) => void,
): MenuAction[] {
  return choices.map(([sign, name]) => ({
    sign,
    name,
    checked: sign === current,
    disabled: false,
    run: () => set(sign === current ? null : sign),
  }));
}

type EditedGame = Pick<Game, "picture" | "edit">;

/** The recorded evaluation of the current move, then the moves of the game. */
export function NotationFace({
  newGameActions,
  game,
  focused,
  variationMenuOnly = false,
}: {
  game: EditedGame;
  newGameActions?: ReactNode;
  focused: boolean;
  /**
   * For a host that takes only walks and the variation tools. The moves still select and
   * fold. Comments, symbols, times and training are left out with their shortcuts.
   */
  variationMenuOnly?: boolean;
}) {
  const { picture } = game;
  const board = use(BoardIdentity);
  const view = useNotationView(board);
  // A revealed move is hidden again once the board moves or its menus change the view.
  const [preview, setPreview] = useState<object[]>([]);
  const revealed = preview[0] === picture && preview[1] === view;
  const changeView = (next: NotationView) => changeNotationView(board, next);
  const toggleTraining = () =>
    changeView({ ...view, training: !view.training });
  const toggleVariations = () =>
    changeView({ training: false, folded: !view.folded });
  const expanded =
    view.expanded?.revision === picture.editRevision
      ? view.expanded.places
      : undefined;
  const keepExpanded = (answer: Game["picture"]) => {
    if (expanded) {
      changeView({
        ...view,
        expanded: { revision: answer.editRevision, places: expanded },
      });
    }
  };
  const toggleBranch = (key: string) => {
    const places = new Set(expanded);
    if (!places.delete(key)) places.add(key);
    changeView({
      ...view,
      expanded: { revision: picture.editRevision, places },
    });
  };
  const [menu, setMenu] = useState<MoveMenu | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const snapshot = () => editors.get(board);
  const editor = useSyncExternalStore(subscribe, snapshot, snapshot);
  const draft = editor?.draft ?? null;
  const saving = editor?.saving;
  const error = editor?.error;
  const training = view.training && !draft && !variationMenuOnly;
  const visible = training
    ? trainingLine(picture.notation, picture.place, revealed)
    : picture.notation;
  const input = useRef<HTMLTextAreaElement>(null);
  const anchor = useRef<{
    top: number;
    direct: boolean;
    selection?: [number, number];
  } | null>(null);
  const returnTo = useRef<{
    button: HTMLButtonElement | null;
    note: string;
    top: number;
  } | null>(null);
  const startComment = useCallback(
    (comments: Comments, target: HTMLElement, index = 0) => {
      const direct = target.hasAttribute("data-editable");
      anchor.current = { top: target.getBoundingClientRect().top, direct };
      const selection = window.getSelection();
      if (direct && selection?.rangeCount === 1 && !selection.isCollapsed) {
        const range = selection.getRangeAt(0);
        if (
          range.startContainer === target.firstChild &&
          range.endContainer === target.firstChild
        )
          anchor.current.selection = [range.startOffset, range.endOffset];
      }
      changeEditor(board, {
        draft: {
          ...comments,
          index,
          text: { current: comments.texts[index] ?? "" },
          editRevision: picture.editRevision,
        },
      });
    },
    [board, picture.editRevision],
  );
  const staleDraft =
    draft !== null && draft.editRevision !== picture.editRevision;
  useLayoutEffect(() => {
    const field = input.current;
    const pane = scroller.current;
    if (!field || !pane || !draft) return;
    const button = pane.querySelector<HTMLButtonElement>(
      "button[data-editing]",
    );
    if (anchor.current !== null) {
      const target = anchor.current.direct || !button ? field : button;
      pane.scrollTop += target.getBoundingClientRect().top - anchor.current.top;
      field.focus({ preventScroll: true });
      if (anchor.current.selection)
        field.setSelectionRange(...anchor.current.selection);
      anchor.current = null;
    }
    const reveal = () => {
      const viewport = pane.getBoundingClientRect();
      const bounds = field.getBoundingClientRect();
      const row = button?.getBoundingClientRect();
      let top = Math.min(row?.top ?? bounds.top, bounds.top);
      let bottom = Math.max(row?.bottom ?? bounds.bottom, bounds.bottom);
      // Other paragraphs can put the move outside the viewport. Keep the editor visible.
      if (bottom - top > viewport.height) {
        top = bounds.top;
        bottom = bounds.bottom;
      }
      if (top < viewport.top) pane.scrollTop += top - viewport.top;
      else if (bottom > viewport.bottom)
        pane.scrollTop += Math.min(
          top - viewport.top,
          bottom - viewport.bottom,
        );
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(pane);
    observer.observe(field);
    return () => observer.disconnect();
  }, [draft, staleDraft]);
  function cancelComment() {
    changeEditor(board, null);
    const button = scroller.current?.querySelector<HTMLButtonElement>(
      "button[data-editing]",
    );
    if (draft && !staleDraft && input.current)
      returnTo.current = {
        button: button ?? null,
        note: commentKey(draft, draft.index),
        top: input.current.getBoundingClientRect().top,
      };
    if (input.current?.closest("main")?.matches(":focus-within"))
      button?.focus({ preventScroll: true });
  }
  async function saveComment() {
    if (!draft || saving || staleDraft) return;
    const edit = commentEdit(board);
    if (!edit) {
      cancelComment();
      return;
    }
    changeEditor(board, { draft, saving: true });
    try {
      const answer = await game.edit({
        type: "EditMove",
        revision: picture.revision,
        ...edit,
      });
      if (answer) {
        keepExpanded(answer);
        cancelComment();
      } else
        changeEditor(board, {
          draft,
          error:
            "Could not save this PGN comment. Check the text and try again.",
        });
    } catch {
      changeEditor(board, {
        draft,
        error: "Could not save the comment. Try again.",
      });
    }
  }
  const field = draft && (
    <textarea
      key={commentKey(draft, draft.index)}
      ref={input}
      className={commentField}
      aria-label={`Comment ${commentLabel(draft, draft.index)}`}
      placeholder="Add a comment…"
      rows={isParagraph(draft.text.current) ? 5 : 2}
      defaultValue={draft.text.current}
      readOnly={saving || staleDraft}
      onContextMenu={(event) => event.stopPropagation()}
      onChange={(event) => {
        draft.text.current = event.currentTarget.value;
        if (error) changeEditor(board, { draft });
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (!saving) cancelComment();
        } else if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          void saveComment();
        } else if (isSaveKey(event.nativeEvent)) {
          // The board handles the same key and waits for this edit before saving the game.
          void saveComment();
        }
      }}
    />
  );
  const place = picture.place.join();
  const [timePicture, setTimePicture] = useState<Game["picture"]>();
  const timeMove =
    timePicture === picture && currentMove(picture.notation, place);
  useLayoutEffect(() => {
    if (!focused || draft || training || variationMenuOnly) return;
    const annotate = (event: KeyboardEvent) => {
      const key = annotationShortcut(event);
      if (!key || !acceptsBoardShortcut(event)) return;
      // Without a move, Ctrl+A must not select the whole page either.
      if (event.ctrlKey || event.metaKey) event.preventDefault();
      const button = scroller.current?.querySelector<HTMLButtonElement>(
        "button[aria-current]",
      );
      if (!button?.getClientRects().length) return;
      const move = currentMove(picture.notation, place);
      if (!move) return;
      event.preventDefault();
      if (key === "before" || key === "after") {
        startComment(moveComments(move, key), button);
      } else {
        const { left, bottom } = button.getBoundingClientRect();
        setMenu({
          move,
          point: { x: left, y: bottom },
          button,
          revision: picture.revision,
          editRevision: picture.editRevision,
          submenu: null,
          symbols: key,
        });
      }
    };
    document.addEventListener("keydown", annotate);
    return () => document.removeEventListener("keydown", annotate);
  }, [
    focused,
    draft,
    training,
    variationMenuOnly,
    place,
    picture,
    startComment,
  ]);
  useLayoutEffect(() => {
    const pane = scroller.current;
    if (!pane || draft) return;
    const edited = returnTo.current;
    const target =
      edited &&
      (pane.querySelector(`[data-note="${edited.note}"]`) ?? edited.button);
    returnTo.current = null;
    const reveal = () => {
      const viewport = pane.getBoundingClientRect();
      // Replacing a long note changes the scroll range, even when the board stays put.
      if (edited && target && pane.contains(target)) {
        const row = target.getBoundingClientRect();
        const top = Math.max(
          viewport.top,
          Math.min(edited.top, viewport.bottom - row.height),
        );
        pane.scrollTop += row.top - top;
        return;
      }
      if (!place && !revealed) {
        pane.scrollTop = 0;
        return;
      }
      const active = pane.querySelector(
        revealed ? "ol > li:last-child button" : "button[aria-current]",
      );
      if (!active) return;
      const row = active.getBoundingClientRect();
      if (row.top < viewport.top || row.bottom > viewport.bottom) {
        pane.scrollTop +=
          row.top - viewport.top - (viewport.height - row.height) / 2;
      }
    };
    reveal();
    let lastTop = pane.scrollTop;
    let following = true;
    const checkScroll = () => {
      // A taller pane can clamp the offset. Only scrollTop can have fractional pixels.
      const expected = Math.min(lastTop, pane.scrollHeight - pane.clientHeight);
      if (Math.abs(pane.scrollTop - expected) > 1) following = false;
    };
    const observer = new ResizeObserver(() => {
      checkScroll();
      if (!following) return;
      reveal();
      lastTop = pane.scrollTop;
    });
    // Remember a manual scroll even if a later resize makes the whole game fit.
    pane.addEventListener("scroll", checkScroll);
    observer.observe(pane);
    return () => {
      pane.removeEventListener("scroll", checkScroll);
      observer.disconnect();
    };
  }, [place, revealed, training, view.folded, draft]);
  const staleMenu =
    menu !== null &&
    (menu.revision !== picture.revision ||
      menu.editRevision !== picture.editRevision);
  const focusMove = () =>
    scroller.current
      ?.querySelector<HTMLButtonElement>("button[aria-current]")
      ?.focus();
  useLayoutEffect(() => {
    if (staleMenu) {
      setMenu(null);
      focusMove();
    }
  }, [staleMenu]);
  // A frame can run before React replaces the move buttons for this edit.
  const [focusAfterEdit, setFocusAfterEdit] = useState<Game["picture"] | null>(
    null,
  );
  useLayoutEffect(() => {
    if (picture !== focusAfterEdit) return;
    setFocusAfterEdit(null);
    if (
      document.activeElement === document.body ||
      scroller.current?.contains(document.activeElement)
    )
      focusMove();
  }, [picture, focusAfterEdit]);
  const edit = async (action: MoveAction) => {
    if (!menu || staleMenu) return;
    const answer = await game.edit({
      type: "EditMove",
      revision: menu.revision,
      editRevision: menu.editRevision,
      place: menu.move.place,
      action,
    });
    setFocusAfterEdit(answer);
  };
  const moveSymbols = (move: NotationMove) =>
    symbolEntries(symbols.move, move.moveSymbol, (symbol) =>
      edit({ type: "SetMoveSymbol", symbol }),
    );
  const positionSymbols = (move: NotationMove) =>
    symbolEntries(symbols.position, move.positionSymbol, (symbol) =>
      edit({ type: "SetPositionSymbol", symbol }),
    );
  // The dialog shows the times of the current move, so the board goes to the chosen one first.
  const editTimes = async (move: NotationMove) => {
    const answer =
      move.place.join() === place
        ? picture
        : await game.edit({ type: "GoTo", place: move.place });
    if (answer) setTimePicture(answer);
  };
  const closeMenu = () => {
    setMenu(null);
    menu?.button.focus({ preventScroll: true });
  };
  const comments: CommentEditor = {
    draft: staleDraft ? null : draft,
    field,
    onComment:
      draft || training || variationMenuOnly ? undefined : startComment,
  };
  const foldable = variationMenuOnly && hasVariations(picture.notation);
  return (
    <>
      {draft ? (
        <div className={commentTools} data-comment-tools="">
          <strong>{commentLabel(draft, draft.index)}</strong>
          <button
            type="button"
            aria-label="Cancel comment"
            title="Cancel (Esc)"
            disabled={saving}
            onClick={cancelComment}
          >
            Cancel
          </button>
          <button
            type="button"
            aria-label="Save comment"
            className={commit}
            title="Save comment (Enter)"
            disabled={saving || staleDraft}
            onClick={() => void saveComment()}
          >
            Save
          </button>
        </div>
      ) : training ? null : (
        <GameHeading picture={picture} />
      )}
      {error && !staleDraft && (
        <p className={problem} role="alert">
          {error}
        </p>
      )}
      {!draft && !training && picture.evaluation !== undefined && (
        <ul className={recordedValues} aria-label="Recorded move values">
          <li>
            Evaluation <strong>{picture.evaluation}</strong>
          </li>
        </ul>
      )}
      <div className={notationScroller} ref={scroller}>
        {staleDraft && field}
        {staleDraft && (
          <p className={problem} role="alert">
            The game changed. Copy your draft and reopen the comment.
          </p>
        )}
        {!training &&
          picture.notation.length === 0 &&
          picture.startComments.length === 0 &&
          (newGameActions || (
            <p className={empty}>
              {variationMenuOnly
                ? "Play a move on the board."
                : "Play a move or paste a PGN from the Edit menu."}
            </p>
          ))}
        {training && !visible.length && (
          <p className={empty}>
            {picture.turn === "white" ? "White" : "Black"} to move
          </p>
        )}
        <NotationLines
          live={training}
          startComments={training ? [] : picture.startComments}
          result={training ? "unknown" : picture.result}
          moves={visible}
          folds={
            view.folded && !training ? { expanded, toggleBranch } : undefined
          }
          currentPlace={place}
          comments={comments}
          onGoTo={(place) => game.edit({ type: "GoTo", place })}
          onMenu={(move, point, button) => {
            setMenu({
              move,
              point,
              button,
              revision: picture.revision,
              editRevision: picture.editRevision,
              submenu: null,
            });
          }}
        />
      </div>
      {!draft && (training || foldable) && (
        <fieldset className={displayTools} aria-label="Notation display">
          {training ? (
            <>
              <button
                type="button"
                disabled={!picture.hasNextMove}
                onClick={() => setPreview(revealed ? [] : [picture, view])}
                title="Preview the next move without playing it"
              >
                <Eye aria-hidden="true" />
                {picture.hasNextMove
                  ? revealed
                    ? "Hide next"
                    : "Reveal next"
                  : "End of line"}
              </button>
              <button
                type="button"
                title="Show the next moves, the annotations and the result again"
                onClick={toggleTraining}
              >
                Exit training
              </button>
            </>
          ) : (
            <button
              type="button"
              aria-expanded={!view.folded}
              title={
                view.folded
                  ? "Expand all variations"
                  : "Collapse variations outside the current line"
              }
              onClick={toggleVariations}
            >
              <GitBranch aria-hidden="true" />
              Variations
            </button>
          )}
        </fieldset>
      )}
      {timeMove && (
        <MoveTimeDialog
          game={game}
          move={timeMove}
          close={(answer) => {
            if (answer) keepExpanded(answer);
            setTimePicture(undefined);
          }}
        />
      )}
      {menu?.symbols && !staleMenu && (
        <Menu
          name={menu.symbols === "=" ? "Position symbol" : "Move symbol"}
          placement={{ point: menu.point }}
          start={keySymbolLabels[menu.symbols]}
          entries={
            menu.symbols === "="
              ? positionSymbols(menu.move)
              : moveSymbols(menu.move)
          }
          onClose={closeMenu}
        />
      )}
      {menu && !menu.symbols && !staleMenu && (
        <Menu
          name="Move tools"
          placement={{
            point: menu.point,
            submenu: menu.submenu,
            onSubmenu: (submenu) => setMenu({ ...menu, submenu }),
          }}
          entries={[
            ...variationTools(menu.move, (type) => edit({ type })),
            ...(training
              ? [
                  { separator: "display" },
                  {
                    name: "Exit training",
                    disabled: false,
                    run: toggleTraining,
                  },
                ]
              : []),
            ...(training || variationMenuOnly
              ? []
              : [
                  { separator: "symbols" },
                  {
                    name: "Move symbol",
                    text: "!, ?, …",
                    shortcut: "!",
                    entries: moveSymbols(menu.move),
                  },
                  {
                    name: "Position symbol",
                    text: "+-, =, …",
                    shortcut: "=",
                    entries: positionSymbols(menu.move),
                  },
                  { separator: "comment" },
                  ...(["before", "after"] as const).map((side) => {
                    const notes = moveComments(menu.move, side);
                    const name = `${notes.texts.length ? "Edit comment" : "Comment"} ${side}`;
                    const shortcut = side === "before" ? "Shift+C" : "C";
                    if (notes.texts.length > 1 && !draft) {
                      return {
                        name,
                        entries: notes.texts.map((text, index) => ({
                          name: `${index + 1}. ${text.length > 36 ? `${text.slice(0, 36)}…` : text}`,
                          ...(index === 0 && { shortcut }),
                          disabled: false,
                          run: () => startComment(notes, menu.button, index),
                        })),
                      };
                    }
                    return {
                      name,
                      shortcut,
                      disabled: draft !== null,
                      run: () => startComment(notes, menu.button),
                    };
                  }),
                  { separator: "times" },
                  {
                    name: "Move times…",
                    disabled: draft !== null,
                    run: () => void editTimes(menu.move),
                  },
                ]),
          ]}
          onClose={closeMenu}
        />
      )}
    </>
  );
}

const usualTimes = [
  ["30 s", "0:00:30"],
  ["1 min", "0:01:00"],
  ["2 min", "0:02:00"],
  ["5 min", "0:05:00"],
  ["10 min", "0:10:00"],
  ["20 min", "0:20:00"],
] as const;

function MoveTimeDialog({
  game,
  move,
  close,
}: {
  game: EditedGame;
  move: NotationMove;
  close: (answer?: Game["picture"]) => void;
}) {
  const { picture } = game;
  const {
    confirmation,
    title,
    line: hint,
    refusal,
    confirmationActions,
    button,
    confirmButton,
  } = controls;
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<
    "editing" | "saving" | "refused" | "failed"
  >("editing");
  const saving = status === "saving";
  const [elapsed, setElapsed] = useState(picture.elapsed?.time ?? "");
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function save(form: HTMLFormElement) {
    if (saving) return;
    const values = new FormData(form);
    setStatus("saving");
    try {
      const answer = await game.edit({
        type: "EditMove",
        place: picture.place,
        revision: picture.revision,
        editRevision: picture.editRevision,
        action: {
          type: "SetMoveTimes",
          clock: String(values.get("clock")),
          elapsed: String(values.get("elapsed")),
        },
      });
      if (answer) close(answer);
      else setStatus("refused");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <dialog
      ref={dialog}
      className={confirmation}
      data-block-file-drop
      aria-label="Move times"
      onContextMenu={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isSaveKey(event.nativeEvent)) event.preventDefault();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) close();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save(event.currentTarget);
        }}
        onChange={() => setStatus("editing")}
      >
        <h2 className={title}>Move times · {moveLabel(move)}</h2>
        <p className={hint}>
          Write 5:30 or 1:05:30. An empty field clears the time.
        </p>
        <div className={timeFields}>
          <label>
            Time spent
            <input
              name="elapsed"
              value={elapsed}
              onChange={(event) => setElapsed(event.target.value)}
              placeholder="5:30"
              autoComplete="off"
              readOnly={saving}
            />
          </label>
          <div className={quickTimes}>
            {usualTimes.map(([name, time]) => (
              <button
                key={time}
                type="button"
                className={button}
                aria-pressed={elapsed === time}
                disabled={saving}
                onClick={() => {
                  setElapsed(time);
                  setStatus("editing");
                }}
              >
                {name}
              </button>
            ))}
          </div>
          <label>
            Remaining time
            <input
              name="clock"
              defaultValue={picture.clock?.time}
              placeholder="1:05:30"
              autoComplete="off"
              readOnly={saving}
            />
          </label>
        </div>
        {(status === "refused" || status === "failed") && (
          <p role="alert" className={refusal}>
            {status === "refused"
              ? "Check both times. Write minutes and seconds as 5:30, or hours too as 1:05:30."
              : "Could not save the move times. Try again."}
          </p>
        )}
        <div className={confirmationActions}>
          <button
            type="button"
            className={button}
            disabled={saving}
            onClick={() => close()}
          >
            Cancel
          </button>
          <button
            type="submit"
            className={`${button} ${confirmButton}`}
            disabled={saving}
          >
            Save
          </button>
        </div>
      </form>
    </dialog>
  );
}

const readOnly: CommentEditor = {
  draft: null,
  field: null,
  onComment: undefined,
};

/** The comments, moves, variations and result of a game as running text. */
export function NotationLines({
  live = false,
  startComments,
  result: gameResult,
  comments = readOnly,
  ...moves
}: Omit<MovesProps, "comments"> & {
  /** Whether a screen reader announces changes of the text. */
  live?: boolean;
  startComments: string[];
  result: GameResult;
  comments?: CommentEditor;
}) {
  return (
    <>
      <ol className={notation} aria-live={live ? "polite" : undefined}>
        {startComments.length > 0 && (
          <li>
            {renderComments(
              {
                place: [],
                side: "before",
                label: "at the start of the game",
                texts: startComments,
              },
              comments,
            )}
          </li>
        )}
        <Moves {...moves} comments={comments} />
      </ol>
      {scores[gameResult] && (
        <span className={result}>{scores[gameResult]}</span>
      )}
    </>
  );
}

const scores = {
  whiteWin: "1–0",
  blackWin: "0–1",
  draw: "½–½",
  unknown: "",
};

function GameHeading({ picture }: Pick<Game, "picture">) {
  const tag = (name: string) => {
    const text = picture.tags.find((item) => item.name === name)?.value;
    return text && !/^[?.]+$/.test(text) ? text : undefined;
  };
  const white = tag("White");
  const black = tag("Black");
  const opening =
    [tag("Opening"), tag("Variation")].filter(Boolean).join(" · ") || undefined;
  const event = tag("Event");
  const code = tag("ECO");
  const date = tag("Date")?.replace(/(?:\.\?\?)+$/, "");
  const players =
    white || black ? [white ?? "White", black ?? "Black"] : undefined;
  const title = players?.join(" – ") ?? event ?? opening ?? code;
  const onBoard = picture.opening;
  const details = [event, date, code, opening]
    .filter(
      (value) =>
        value &&
        value !== title &&
        value !== onBoard?.code &&
        value !== onBoard?.name,
    )
    .join(" · ");
  if (!title && !details && !onBoard) return null;
  return (
    <div className={heading}>
      {title && (
        <h2 className={headline} title={title}>
          {players ? (
            <>
              <span>{players[0]}</span>
              {" – "}
              <span>{players[1]}</span>
            </>
          ) : (
            title
          )}
        </h2>
      )}
      {details && (
        <div className={context} title={details}>
          {details}
        </div>
      )}
      {onBoard && (
        <p className={openingOnBoard} title={`${onBoard.code} ${onBoard.name}`}>
          <strong>{onBoard.code}</strong> {onBoard.name}
        </p>
      )}
    </div>
  );
}

type CommentEditor = {
  draft: Draft | null;
  field: ReactNode;
  onComment:
    | ((comments: Comments, target: HTMLElement, index: number) => void)
    | undefined;
};

function commentKey(comments: Comments, index: number) {
  return `${comments.place.join()}:${comments.side}:${index}`;
}

function isParagraph(text: string) {
  return text.includes("\n") || text.length >= 72;
}

function renderComments(
  comments: Comments,
  { draft, field, onComment }: CommentEditor,
) {
  const { place, side, texts } = comments;
  const editing =
    draft?.side === side && draft.place.join() === place.join()
      ? draft.index
      : undefined;
  if (!texts.length) return editing === 0 ? field : null;
  return texts.flatMap<ReactNode>((text, index) => {
    const key = commentKey(comments, index);
    if (editing === index) return field;
    const note = (
      <span
        key={key}
        className={comment}
        role="note"
        data-note={key}
        data-paragraph={isParagraph(text) || undefined}
        data-editable={onComment && side}
        title={
          onComment &&
          `Double-click to edit comment ${commentLabel(comments, index)}`
        }
        onDoubleClick={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
            return;
          onComment?.(comments, event.currentTarget, index);
        }}
      >
        <CommentText text={text} />
      </span>
    );
    return index === 0 ? note : [" ", note];
  });
}

type MovesProps = {
  moves: readonly NotationMove[];
  folds?:
    | {
        expanded: ReadonlySet<string> | undefined;
        toggleBranch: (key: string) => void;
      }
    | undefined;
  currentPlace: string;
  comments: CommentEditor;
  onGoTo: (place: number[]) => void;
  /** Without a menu only the start of each variation is a tab stop. The host steps through a line. */
  onMenu?:
    | ((
        move: NotationMove,
        point: MenuPoint,
        button: HTMLButtonElement,
      ) => void)
    | undefined;
};

function Moves({
  moves,
  folds,
  currentPlace,
  comments,
  onGoTo,
  onMenu,
}: MovesProps) {
  const editing = comments.draft?.place.join();
  return moves.map((move, index) => {
    const key = move.place.join();
    const expanded = folds?.expanded?.has(key) ?? false;
    const selected = folds
      ? move.variations.filter((branch) =>
          containsSelection(branch, currentPlace, editing),
        )
      : move.variations;
    const hidden = move.variations.length - selected.length;
    const branches = expanded ? move.variations : selected;
    const moveBefore = moves[index - 1];
    const editingHere = editing === key;
    const startsVariation = move.inVariation && index === 0;
    const numbered =
      move.side === "white" ||
      moveBefore === undefined ||
      moveBefore.variations.length > 0 ||
      moveBefore.commentsAfter.length > 0 ||
      move.commentsBefore.length > 0;
    const signs = move.symbols
      .map((symbol) =>
        symbols.move.some(([sign]) => sign === symbol) ? symbol : ` ${symbol}`,
      )
      .join("");
    return (
      <li key={key}>
        {renderComments(moveComments(move, "before"), comments)}
        <span className={step}>
          {numbered && (
            <span className={moveNumber}>
              {`${move.number}${move.side === "white" ? "." : "..."}`}
            </span>
          )}
          <button
            type="button"
            className={moveText}
            data-editing={editingHere || undefined}
            aria-current={key === currentPlace ? "true" : undefined}
            tabIndex={onMenu || startsVariation ? undefined : -1}
            onClick={() => onGoTo(move.place)}
            onContextMenu={
              onMenu &&
              ((event) => {
                event.preventDefault();
                event.stopPropagation();
                onMenu(
                  move,
                  { x: event.clientX, y: event.clientY },
                  event.currentTarget,
                );
              })
            }
          >
            {`${move.text}${signs}`}
          </button>
        </span>
        {renderComments(moveComments(move, "after"), comments)}
        {folds && hidden > 0 && (
          <button
            type="button"
            className={branchCount}
            aria-expanded={expanded}
            aria-label={
              expanded
                ? `Collapse variations at ${moveLabel(move)}`
                : `Show variations, ${hidden} hidden at ${moveLabel(move)}`
            }
            title={
              expanded ? "Collapse variations here" : "Expand variations here"
            }
            onClick={() => folds.toggleBranch(key)}
          >
            {expanded ? "−" : "+"}
            {hidden}
          </button>
        )}
        {branches.map((variationMoves) => (
          <span key={variationMoves[0]?.place.join()} className={variation}>
            (
            <ol className={line}>
              <Moves
                moves={variationMoves}
                folds={folds}
                currentPlace={currentPlace}
                comments={comments}
                onGoTo={onGoTo}
                onMenu={onMenu}
              />
            </ol>
            )
          </span>
        ))}
      </li>
    );
  });
}
