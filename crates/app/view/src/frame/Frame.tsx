import { X } from "lucide-react";
import {
  type PointerEvent,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { BoardPage, type Boards } from "../board/BoardPage";
import { boardSession } from "../board/boardSession";
import {
  activePair,
  apply,
  type Change,
  canGoBack,
  closeTab,
  documentKey,
  focusOf,
  gameOf,
  lastBoard,
  openTab,
  pairOf,
  receivingBoards,
  type Shown,
  sameTab,
  stripOf,
  type Tab,
  type TabKey,
  tabName,
  tabOrigin,
} from "../board/tabs";
import {
  AccountRevision,
  type App,
  BoardIdentity,
  type Component,
  isSaveKey,
  LibraryRevision,
  type Notices,
  ReceivingBoards,
  TablebaseFilesRevision,
} from "../component";
import { components, type PageName } from "../components/list";
import { opensGameInBackground } from "../controls/GameRows";
import { GuidedTour } from "../controls/GuidedTour";
import type { MenuAction } from "../controls/Menu";
import { answersOnTheirWay, ask } from "../ipc";
import { Assistant } from "./Assistant";
import { addStep, FeedbackSteps, noSteps, visitOf } from "./FeedbackSteps";
import styles from "./Frame.module.css";
import { IconBar } from "./IconBar";
import { type FilesRequest, type Listed, PageArea } from "./PageArea";
import { usePaneChanges } from "./PaneChanges";
import { sidebarOpensAtStart } from "./SidebarSettings";
import { SplitPicker } from "./SplitPicker";
import { copyTiles, useTiles } from "./TileLayer";
import { type DropTarget, TopBar } from "./TopBar";
import { faces, type Tile } from "./tiles";
import { samplePgn, steps, welcome } from "./tourSteps";

declare global {
  interface WindowEventMap {
    "zobrist-file-drop": CustomEvent<Notices["pathsDropped"]>;
    "zobrist-game-link": Event;
  }
}

const {
  frame,
  startup,
  waiting: waitingLine,
  closeQuestion,
  closeAnswers,
  problem: problemLine,
  workspaceArea,
  closePane,
  divider,
  target,
} = styles;

const listedComponents: readonly Component[] = components;

type Workspace = { compare: boolean };
/** What a drag carries: an open tab, or a page from the icon bar. */
type Dragged =
  | { type: "placeTab"; key: TabKey }
  | { type: "placePage"; page: PageName };

function faceOf(tile: Tile): Component["beside"] {
  return faces.find(({ beside }) => beside.tile.name === tile.kind)?.beside;
}

function newWorkspace(compare: boolean, previous?: Workspace): Workspace {
  const workspace = { compare };
  copyTiles(previous, workspace, (from, to) =>
    faceOf(to)?.copySelection?.(from, to),
  );
  return workspace;
}

function BoardWorkspace({
  tab,
  boards,
  workspace,
  side,
  focused,
  splitAction,
  onBack,
  afterSave,
  onCompare,
}: {
  tab: Tab;
  boards: Boards;
  workspace: Workspace;
  side: "left" | "right" | "top" | "bottom" | undefined;
  onBack: (() => void) | undefined;
  afterSave: (() => void) | undefined;
  focused: boolean;
  splitAction: MenuAction;
  onCompare: () => void;
}) {
  const compare = workspace.compare;
  const app = useMemo<App>(
    () => ({
      ...boards.app,
      openOnBoard: (opened) =>
        boards.change({ ...opened, type: "openTab", origin: tab.game }),
    }),
    [boards, tab.game],
  );
  const tiles = useTiles(
    (tile) => faceOf(tile)?.copySelection?.(workspace, tile),
    workspace,
    compare,
    (tile) => {
      if (!side) onCompare();
      faceOf(tile)?.startComparison?.(tile);
    },
  );
  return (
    <BoardIdentity value={workspace}>
      <BoardPage
        tab={tab}
        boards={{ ...boards, app, afterSave }}
        side={side}
        focused={focused}
        onBack={onBack}
        tiles={{
          ...tiles,
          layout: [splitAction, { separator: "tiles" }, ...tiles.layout],
        }}
        faces={faces}
      />
    </BoardIdentity>
  );
}

/** The guided tour in tabs of its own, which are open only as long as the tour. */
function Tour({
  now,
  change,
  newPlayer,
  onClose,
}: {
  now: () => Shown;
  change: (change: Change) => void;
  newPlayer: boolean;
  onClose: () => void;
}) {
  const [before] = useState(() => focusOf(now()));
  const files = useRef<number>(undefined);
  const sample = useRef<Promise<number | undefined>>(undefined);
  const shown = useRef<"Files" | "Sample game">(undefined);
  async function openSample() {
    const { opened } = await ask({ type: "OpenPgnText", text: samplePgn });
    if (!opened) return;
    const { game, picture } = opened;
    change({ type: "openTab", game, picture, sample: true, background: true });
    return game;
  }
  function showFiles() {
    if (files.current !== undefined) {
      change({ type: "showPageTab", id: files.current });
      return;
    }
    // The page in view stays as it is, because it can hold an open list or a search.
    change({ type: "openPage", page: "Home", foreground: true });
    files.current = now().shownPage;
  }
  async function show({ scene }: (typeof steps)[number]) {
    if (shown.current === scene) return;
    shown.current = scene;
    if (scene === "Files") {
      showFiles();
      return;
    }
    sample.current ??= openSample();
    const game = await sample.current;
    // The player can go back or leave while the game opens.
    if (game !== undefined && shown.current === scene)
      change({ type: "showTab", game });
  }
  async function close() {
    shown.current = undefined;
    onClose();
    if (files.current === undefined) return;
    // Closing the sample game in view would show the board beside it.
    showFiles();
    const game = await sample.current;
    if (game !== undefined) closeTab(game, change);
    change({ type: "closePage", id: files.current });
    if (!before) return;
    if ("board" in before) change({ type: "showTab", game: before.board });
    else if ("page" in before) change({ type: "showPageTab", id: before.page });
    else {
      const document = now().documents?.find(
        (each) => documentKey(each) === before.document,
      );
      if (document) change({ type: "openDocument", document });
    }
  }
  return (
    <GuidedTour
      steps={steps}
      show={show}
      welcome={newPlayer ? welcome : undefined}
      onClose={close}
    />
  );
}

export function Frame() {
  const [shown, setShown] = useState<Shown>();
  const [accounts, updateAccounts] = useState(0);
  const [library, updateLibrary] = useState(0);
  const [tablebaseFiles, updateTablebaseFiles] = useState(0);
  const [problem, setProblem] = useState<string>();
  const [waiting, setWaiting] = useState<string | null>(null);
  const [checkpointProblem, setCheckpointProblem] = useState<string>();
  const draftDialog = useRef<HTMLDialogElement | null>(null);
  const [draftQuestion, setDraftQuestion] = useState<{
    game: number;
    discard: () => void;
  }>();
  const [iconBarOpen, setIconBarOpen] = useState(sidebarOpensAtStart);
  const [recording, setRecording] = useState(noSteps);
  // Absent until the first opening, so that the app reads no key before.
  const [assistantOpen, setAssistantOpen] = useState<boolean>();
  const [tour, setTour] = useState<"For a new player" | "From the menu">();
  const workspaces = useMemo(() => new Map<number, Workspace>(), []);
  // A page tab keeps every page it showed, so a page that returns to it keeps its place.
  const visited = useMemo(() => new Map<number, Set<PageName>>(), []);
  const surface = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<DropTarget>();
  // A save or a close reads changes that React may not have drawn yet.
  const newest = useRef<Shown>({ tabs: [], page: "Home", shownTab: undefined });
  const session = useMemo(
    () => boardSession(() => newest.current, setCheckpointProblem),
    [],
  );
  const change = useCallback(
    (next: Change) => {
      const before = newest.current;
      if (
        (next.type === "openDocument" || next.type === "openTab") &&
        !next.background &&
        document.querySelector("dialog[open][data-block-file-drop]")
      ) {
        next = { ...next, background: true };
      }
      newest.current = apply(before, next);
      if (next.type === "RestoreBoards") {
        for (const { game } of next.boards)
          workspaces.set(game, newWorkspace(false));
      } else if (next.type === "closeTab") {
        workspaces.delete(next.game);
      } else if (
        next.type === "placePage" ||
        next.type === "placeTab" ||
        next.type === "backInTab"
      ) {
        for (const game of workspaces.keys()) {
          if (!newest.current.tabs.some((tab) => tab.game === game))
            workspaces.delete(game);
        }
      } else if (next.type === "openTab" && !workspaces.has(next.game)) {
        const origin = tabOrigin(before, next);
        const previous =
          origin === undefined ? undefined : workspaces.get(origin);
        if (next.replace !== undefined && previous) {
          workspaces.delete(next.replace);
          workspaces.set(next.game, previous);
        } else {
          const workspace = newWorkspace(next.source !== undefined, previous);
          const source = next.source ?? previous;
          if (source) {
            for (const { beside } of listedComponents)
              beside?.copySelection?.(source, workspace);
          }
          workspaces.set(next.game, workspace);
        }
      }
      const open = newest.current.pages ?? [];
      for (const id of visited.keys())
        if (!open.some((tab) => tab.id === id)) visited.delete(id);
      for (const { id, page, picker } of open)
        if (!picker) visited.set(id, (visited.get(id) ?? new Set()).add(page));
      setShown(newest.current);
      const step = visitOf(next, before, newest.current);
      if (step) setRecording(addStep(step));
      session.changed(before, next);
    },
    [session, workspaces, visited],
  );
  const [filesRequest, setFilesRequest] = useState<FilesRequest>();
  const filesShown = useCallback(() => setFilesRequest(undefined), []);
  const { tell, app, pages } = useMemo(() => {
    const heard: {
      [Notice in keyof Notices]?: (detail: Notices[Notice]) => void;
    } = {
      accountsChanged: () => updateAccounts((revision) => revision + 1),
      libraryChanged: () => updateLibrary((revision) => revision + 1),
      databaseWritten: () => updateLibrary((revision) => revision + 1),
      openPgn: ({ path }) => {
        for (const { component, app } of pages)
          component.page.openPgn?.(path, app);
      },
      trainRepertoire: () =>
        change({ type: "showPage", page: "Opening repertoire" }),
      openImport: (choice) => {
        setFilesRequest(choice);
        change({ type: "showPage", page: "Home" });
      },
      deletedGame: (file) => change({ type: "deletedGame", ...file }),
      gameFileChanged: (changed) =>
        change({ type: "updateGameFile", ...changed }),
    };
    const openOnBoard: App["openOnBoard"] = (opened) =>
      change({ ...opened, type: "openTab" });
    const tell: App["tell"] = (notice, detail) => {
      heard[notice]?.(detail);
      for (const { component, app } of pages) {
        component.hears?.[notice]?.(detail, app);
      }
    };
    const app: App = { openOnBoard, tell };
    const pages: readonly Listed[] = components.flatMap((entry) =>
      "page" in entry
        ? [
            {
              component: entry,
              app: {
                ...app,
                showPage: () =>
                  change({
                    type: "showPage",
                    page:
                      entry.name === "Files" || entry.name === "Databases"
                        ? "Home"
                        : entry.name,
                  }),
                openDocument: (
                  path: string,
                  title: string,
                  background?: boolean,
                ) =>
                  change({
                    type: "openDocument",
                    document: { page: entry.name, path, title },
                    background:
                      background ??
                      (entry.name === "Databases" &&
                        (newest.current.shownTab !== undefined ||
                          newest.current.page !== "Home")),
                  }),
                followSelection: () => {
                  const { page, documentPath, shownTab, shownPage } =
                    newest.current;
                  return () =>
                    page === newest.current.page &&
                    documentPath === newest.current.documentPath &&
                    shownPage === newest.current.shownPage &&
                    shownTab === newest.current.shownTab &&
                    !document.querySelector(
                      "dialog[open][data-block-file-drop]",
                    );
                },
                renameDocument: (path: string, title: string) => {
                  for (const tab of newest.current.documents ?? [])
                    if (tab.path === path && tab.title !== title)
                      change({
                        type: "openDocument",
                        document: { ...tab, title },
                        background: true,
                      });
                },
                closeDocument: (path: string) => {
                  for (const tab of newest.current.documents ?? [])
                    if (tab.path === path)
                      change({ type: "closeDocument", path: documentKey(tab) });
                },
              },
            },
          ]
        : [],
    );
    return { tell, app, pages };
  }, [change]);
  const hasDraft = useCallback(
    (game: number, changedOnly = false) => {
      const board = workspaces.get(game);
      return (
        !!board &&
        listedComponents.some(({ beside }) =>
          beside?.hasDraft?.(board, changedOnly),
        )
      );
    },
    [workspaces],
  );
  const boards = useMemo<Boards>(
    () => ({
      change,
      now: (game) => newest.current.tabs.find((each) => each.game === game),
      selected: () => newest.current.shownTab,
      recentGames: () => newest.current.recentGames ?? [],
      protectCopy: (game) =>
        newest.current.asksToClose === game || hasDraft(game),
      saveTarget: () =>
        listedComponents
          .find(({ saveTarget }) => saveTarget !== undefined)
          ?.saveTarget?.(),
      app,
    }),
    [change, app, hasDraft],
  );
  const restoreFocus = useRef<HTMLElement | null>(null);
  const {
    edit,
    prompt,
    close: closeBoard,
    afterSave,
  } = usePaneChanges(newest, boards, hasDraft, restoreFocus);
  const restoring = useRef<Promise<boolean> | undefined>(undefined);
  const restore = useCallback(() => {
    if (restoring.current !== undefined) return;
    setProblem(undefined);
    restoring.current = ask({ type: "RestoreBoards" }).then(
      (answer) => {
        change(answer);
        setProblem(answer.warning);
        void ask({ type: "IsNewPlayer" }).then(
          (player) => player.new && setTour("For a new player"),
        );
        return true;
      },
      (error: unknown) => {
        setProblem(`Could not reopen your boards. ${String(error)}`);
        restoring.current = undefined;
        return false;
      },
    );
  }, [change]);

  useLayoutEffect(() => {
    let closing: AbortController | undefined;
    const leaveFocusedField = () => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement) focused.blur();
    };
    const onDrop = async (event: CustomEvent<Notices["pathsDropped"]>) => {
      if (!(await restoring.current) || document.body.inert) return;
      // Native drops bypass the browser's modal focus restrictions.
      if (document.querySelector("dialog[open][data-block-file-drop]")) return;
      leaveFocusedField();
      // Leave the board before reading, so the reply cannot unmount a new edit.
      change({ type: "showPage", page: "Home" });
      tell("pathsDropped", event.detail);
    };
    const openSentGames = async () => {
      while ((await restoring.current) && !document.body.inert) {
        const { link } = await ask({ type: "TakeGameLink" });
        if (link === null) return;
        setProblem(undefined);
        const { answer } = await ask({ type: "OpenGameLink", link });
        if (answer.type === "Refused") {
          setProblem(`Could not open the game from the link. ${answer.reason}`);
          continue;
        }
        leaveFocusedField();
        change({
          type: "openTab",
          game: answer.game,
          picture: answer.picture,
        });
      }
    };
    // One download at a time, or an older game that arrives late would cover the newest.
    let sentGames = Promise.resolve();
    const onGameLink = () => {
      sentGames = sentGames.then(openSentGames, openSentGames);
    };
    const close = async (discard: boolean) => {
      if (closing) {
        closing.abort();
        return;
      }
      closing = new AbortController();
      leaveFocusedField();
      document.body.inert = true;
      // Document shortcuts and an unfinished drag can still receive events outside the inert body.
      const input = new AbortController();
      for (const type of ["keydown", "mouseup", "touchend"]) {
        window.addEventListener(type, (event) => event.stopPropagation(), {
          capture: true,
          signal: input.signal,
        });
      }
      try {
        if (await restoring.current) {
          const drafts = discard
            ? []
            : newest.current.tabs.filter(({ game }) => hasDraft(game, true));
          // A confirmed comment can still be waiting for its answer from Rust.
          const pending = drafts.flatMap(
            ({ game }) => answersOnTheirWay(game) ?? [],
          );
          if (pending.length) {
            setWaiting("Waiting for board changes before quitting…");
            await Promise.all(pending);
            setWaiting(null);
          }
          const draft = drafts.find(({ game }) => hasDraft(game, true));
          if (draft) {
            setDraftQuestion({
              game: draft.game,
              discard: () => {
                setDraftQuestion(undefined);
                void close(true);
              },
            });
          } else {
            await session.quit(closing.signal, setWaiting);
            return;
          }
        }
      } catch (error) {
        setProblem(
          `Could not save your boards before quitting. ${String(error)}`,
        );
      }
      setWaiting(null);
      closing = undefined;
      document.body.inert = false;
      input.abort();
    };
    const requestQuit = () => {
      if (!draftDialog.current?.open) void close(false);
    };
    window.addEventListener("zobrist-close-requested", requestQuit);
    window.addEventListener("zobrist-file-drop", onDrop);
    window.addEventListener("zobrist-game-link", onGameLink);
    restore();
    onGameLink();
    return () => {
      window.removeEventListener("zobrist-close-requested", requestQuit);
      window.removeEventListener("zobrist-file-drop", onDrop);
      window.removeEventListener("zobrist-game-link", onGameLink);
      session.cancel();
    };
  }, [change, hasDraft, restore, session, tell]);

  const rememberFocus = useCallback(() => {
    if (newest.current.asksToClose !== undefined) return;
    const field = document.activeElement;
    restoreFocus.current = field instanceof HTMLElement ? field : null;
  }, []);
  const requestClose = useCallback(
    (key: TabKey) => {
      if ("document" in key) {
        change({ type: "closeDocument", path: key.document });
        return;
      }
      if ("page" in key) {
        change({ type: "closePage", id: key.page });
        return;
      }
      if (newest.current.asksToClose !== undefined) return;
      const game = key.board;
      const board = document.querySelector(`main[data-game="${game}"]`);
      if (!board?.contains(restoreFocus.current)) restoreFocus.current = null;
      restoreFocus.current?.blur();
      closeBoard(game);
    },
    [change, closeBoard],
  );

  useLayoutEffect(() => {
    const game = shown?.shownTab;
    if (
      game !== undefined &&
      document.activeElement?.closest("main[data-document], main[data-section]")
    ) {
      surface.current
        ?.querySelector<HTMLElement>(`main[data-game="${game}"]`)
        ?.focus({ preventScroll: true });
    }
  }, [shown?.shownTab]);

  useLayoutEffect(() => {
    function closeActive(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.isComposing &&
        !document.querySelector("dialog[open], [role=menu], :popover-open")
      ) {
        const state = newest.current;
        const active = activePair(state);
        const picker = state.pages?.find(
          (tab) =>
            tab.picker && active && pairOf(state, { page: tab.id }) === active,
        );
        if (picker) {
          event.preventDefault();
          requestClose({ page: picker.id });
        }
        return;
      }
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.shiftKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== "w"
      )
        return;
      event.preventDefault();
      if (
        event.repeat ||
        event.isComposing ||
        document.body.inert ||
        document.querySelector("dialog[open], [role=menu]")
      )
        return;
      const key = focusOf(newest.current);
      rememberFocus();
      if (key) requestClose(key);
    }
    window.addEventListener("keydown", closeActive);
    return () => window.removeEventListener("keydown", closeActive);
  }, [rememberFocus, requestClose]);

  if (shown === undefined) {
    return (
      <main className={startup}>
        {problem === undefined ? (
          <p role="status">Opening boards…</p>
        ) : (
          <>
            <p role="alert">{problem}</p>
            <button type="button" onClick={restore}>
              Retry
            </button>
          </>
        )}
      </main>
    );
  }
  const { tabs, page, shownTab, documents = [], pages: pageTabs = [] } = shown;
  const shownBoard = tabs.find(({ game }) => game === shownTab);
  const focus = focusOf(shown);
  const pair = activePair(shown);
  const share = pair?.share ?? 50;
  const stacked = !!pair?.stacked;
  const sides = stacked
    ? (["top", "bottom"] as const)
    : (["left", "right"] as const);
  const tracks = pair
    ? `minmax(0, ${share}fr) var(--analysis-label-gap) minmax(0, ${100 - share}fr)`
    : undefined;
  const backFor = (key: TabKey) =>
    canGoBack(shown, key) ? () => edit({ type: "backInTab", key }) : undefined;
  const panes = pair ? [pair.left, pair.right] : focus ? [focus] : [];
  /** Where a tab shows: in view or not, and in a pair its column and how a press gives it the focus. */
  const paneOf = (key: TabKey, activate: Change) => {
    const place = panes.findIndex((pane) => sameTab(pane, key));
    const column = pair && place >= 0 ? (place === 0 ? 1 : 3) : undefined;
    return {
      active: place >= 0,
      column,
      stacked,
      tabKey: pairOf(shown, key) || canGoBack(shown, key) ? key : undefined,
      onBack: backFor(key),
      onActivate:
        column && !sameTab(focus, key) ? () => change(activate) : undefined,
    } as const;
  };
  const listProps = {
    tabs,
    lastBoard: lastBoard(shown),
    change,
    pages,
    onAccountChange: () => tell("accountsChanged", undefined),
    onTablebaseFilesChange: () =>
      updateTablebaseFiles((revision) => revision + 1),
    filesRequest,
    onFilesShown: filesShown,
  } as const;
  const receiving = {
    boards: receivingBoards(shown).map(({ tab, name }) => ({
      ...gameOf(tab, change),
      name,
    })),
    databaseWritten: (path: string) => tell("databaseWritten", { path }),
  };
  const filesTab = pageTabs.find((tab) => tab.id === shown.startPage);
  /** The page takes the open picker of the pair in view, or else a tab of its own. */
  const showPage = (chosen: PageName) => {
    const picker = pageTabs.find(
      (tab) => tab.picker && pair && pairOf(shown, { page: tab.id }) === pair,
    );
    if (picker) change({ type: "choosePage", id: picker.id, page: chosen });
    else change({ type: "showPage", page: chosen });
  };
  const splitAction: MenuAction = {
    name: pair ? "Single view" : "Split view",
    disabled: false,
    run: () => change({ type: "toggleSplit" }),
  };
  const openBoard = () => openTab(change);
  const toggleIconBar = () => setIconBarOpen(!iconBarOpen);
  const order = stripOf(shown).flatMap((entry) =>
    "left" in entry ? [entry.left, entry.right] : [entry],
  );
  /** The drop that the pointer asks for, when it changes the tabs. */
  const dropAt = (dragged: Dragged, { clientX, clientY }: PointerEvent) => {
    const bounds = surface.current?.getBoundingClientRect();
    let target: DropTarget | undefined;
    if (
      bounds &&
      clientX >= bounds.left &&
      clientX <= bounds.right &&
      clientY >= bounds.top &&
      clientY <= bounds.bottom
    ) {
      target = {
        side: stacked
          ? clientY < bounds.top + (bounds.height * share) / 100
            ? 0
            : 1
          : clientX < bounds.left + (bounds.width * share) / 100
            ? 0
            : 1,
      };
    } else {
      const pointed = document.elementFromPoint(clientX, clientY);
      const tab = pointed?.closest<HTMLElement>("[data-strip-tab]");
      if (
        !tab &&
        dragged.type === "placePage" &&
        pointed?.closest("[data-new-tab-target]")
      ) {
        const placed: Change = {
          type: "openPage",
          page: dragged.page,
          foreground: true,
        };
        return {
          target: { newTab: true, side: 0 } satisfies DropTarget,
          placed,
        };
      }
      const place = tab?.getAttribute("data-strip-tab");
      const beside = order[Number(place)];
      if (tab && (beside || (!focus && place === "start"))) {
        const { left, width } = tab.getBoundingClientRect();
        const pairBeside = pairOf(shown, beside);
        const first = pairBeside
          ? sameTab(pairBeside.left, beside)
          : clientX < left + width / 2;
        target = { ...(beside && { beside }), side: first ? 0 : 1 };
      }
    }
    if (!target) return;
    const placed: Change = { ...dragged, ...target };
    return apply(shown, placed) === shown ? undefined : { target, placed };
  };
  const dragOver = (dragged: Dragged, event: PointerEvent) =>
    setDrop(dropAt(dragged, event)?.target);
  const dropOn = (dragged: Dragged, event: PointerEvent) => {
    const found = dropAt(dragged, event);
    setDrop(undefined);
    if (found) edit(found.placed);
  };
  const cancelDrag = () => setDrop(undefined);
  // A drop on a tab of the strip that is not in view changes no pane here.
  const dropInView =
    drop &&
    !drop.newTab &&
    (!drop.beside || panes.some((pane) => sameTab(pane, drop.beside)));
  const resize = (position: number) =>
    pair && change({ type: "resizePair", key: pair.left, share: position });

  return (
    <div className={frame}>
      {prompt}
      {draftQuestion && (
        <dialog
          className={closeQuestion}
          aria-labelledby="draft-message"
          data-block-file-drop=""
          ref={(dialog) => {
            draftDialog.current = dialog;
            if (dialog && !dialog.open) dialog.showModal();
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (isSaveKey(event.nativeEvent)) event.preventDefault();
          }}
          onCancel={() => setDraftQuestion(undefined)}
        >
          <p id="draft-message">
            Quit and discard unfinished comments on all boards? If Notation is
            closed, reopen it from View.
          </p>
          <div className={closeAnswers}>
            <button
              type="button"
              className="actionButton"
              onClick={() => {
                setDraftQuestion(undefined);
                change({ type: "showTab", game: draftQuestion.game });
              }}
            >
              Keep editing
            </button>
            <button
              type="button"
              className="actionButton"
              onClick={draftQuestion.discard}
            >
              Discard and quit
            </button>
          </div>
        </dialog>
      )}
      {waiting && (
        <dialog
          className={waitingLine}
          aria-labelledby="closing-message"
          ref={(dialog) => {
            if (dialog && !dialog.open) dialog.showModal();
          }}
          onCancel={(event) => event.preventDefault()}
        >
          <p role="status" id="closing-message">
            {waiting}
          </p>
        </dialog>
      )}
      {tour && (
        <Tour
          now={() => newest.current}
          change={change}
          newPlayer={tour === "For a new player"}
          onClose={() => {
            setTour(undefined);
            if (tour === "For a new player") void ask({ type: "EndWelcome" });
          }}
        />
      )}
      {(problem || checkpointProblem) && (
        <p role="alert" className={problemLine}>
          {[problem, checkpointProblem].filter(Boolean).join(" ")}
        </p>
      )}
      <TopBar
        shown={shown}
        iconBarOpen={iconBarOpen}
        onToggleIconBar={toggleIconBar}
        splitAction={splitAction}
        dropTarget={drop}
        change={edit}
        onClose={requestClose}
        onDragTab={(key, event) => dragOver({ type: "placeTab", key }, event)}
        onDropTab={(key, event) => dropOn({ type: "placeTab", key }, event)}
        onCancelDrag={cancelDrag}
        onOpenTab={openBoard}
        onOpenFiles={() => {
          flushSync(() => showPage("Home"));
          // The keyboard goes on from the control that opens files. Of two Files panes,
          // the first in the document need not be the one with the focus.
          surface.current
            ?.querySelector<HTMLElement>(
              'main[data-files]:not([hidden]):is([data-focused], :not([data-pane])) [role="toolbar"] [aria-haspopup="menu"]',
            )
            ?.focus();
        }}
        onShowTour={() => setTour("From the menu")}
        onBeforeTabPress={rememberFocus}
      />
      <IconBar
        open={iconBarOpen}
        recording={recording.active}
        currentPage={
          shownTab === undefined &&
          !pageTabs.some((tab) => tab.picker && tab.id === shown.shownPage)
            ? page
            : undefined
        }
        assistantOpen={!!assistantOpen}
        onAssistant={() => setAssistantOpen(!assistantOpen)}
        onChoose={(chosen) => {
          if (chosen === "Home") setFilesRequest("Overview");
          showPage(chosen);
        }}
        onOpen={(chosen) => change({ type: "openPage", page: chosen })}
        onDrag={(dragged, event) =>
          dragOver({ type: "placePage", page: dragged }, event)
        }
        onDrop={(dragged, event) =>
          dropOn({ type: "placePage", page: dragged }, event)
        }
        onCancelDrag={cancelDrag}
      />
      <div
        ref={surface}
        className={workspaceArea}
        onPointerDownCapture={(event) => {
          if (!opensGameInBackground(event)) return;
          // Leave click and auxclick to the row without activating its pane
          // or sending a mousedown that blurs the current editor first.
          event.stopPropagation();
          event.preventDefault();
        }}
        style={{
          gridTemplateColumns: stacked ? undefined : tracks,
          gridTemplateRows: stacked ? tracks : undefined,
        }}
      >
        <AccountRevision value={accounts}>
          <LibraryRevision value={library}>
            <ReceivingBoards value={receiving}>
              <PageArea
                {...listProps}
                {...(filesTab?.page === "Home" && focus
                  ? paneOf(
                      { page: filesTab.id },
                      { type: "showPageTab", id: filesTab.id },
                    )
                  : { active: !focus })}
                page="Home"
              />
              {pageTabs.flatMap((tab) => {
                const pane = paneOf(
                  { page: tab.id },
                  { type: "showPageTab", id: tab.id },
                );
                if (tab.picker) {
                  if (!pane.column) return [];
                  return [
                    <SplitPicker
                      key={`picker-${tab.id}`}
                      id={tab.id}
                      focused={sameTab(focus, { page: tab.id })}
                      side={sides[pane.column === 1 ? 0 : 1]}
                      change={change}
                      isOpen={() =>
                        !!newest.current.pages?.some(
                          (each) => each.id === tab.id && each.picker,
                        )
                      }
                    />,
                  ];
                }
                return [...(visited.get(tab.id) ?? [tab.page])].map(
                  (each) =>
                    (each !== "Home" || tab !== filesTab) && (
                      <FeedbackSteps
                        key={`${tab.id} ${each}`}
                        value={{ recording, setRecording }}
                      >
                        <PageArea
                          {...listProps}
                          {...(tab.page === each ? pane : { active: false })}
                          page={each}
                        />
                      </FeedbackSteps>
                    ),
                );
              })}
              {documents.map((document) => (
                <PageArea
                  key={documentKey(document)}
                  {...listProps}
                  {...paneOf(
                    { document: documentKey(document) },
                    { type: "openDocument", document },
                  )}
                  documentPath={document.path}
                  page={document.page}
                />
              ))}
              <TablebaseFilesRevision value={tablebaseFiles}>
                {panes.map((pane, index) => {
                  if (!("board" in pane)) return null;
                  const board = tabs.find((item) => item.game === pane.board);
                  const workspace = workspaces.get(pane.board);
                  return (
                    board &&
                    workspace && (
                      <BoardWorkspace
                        key={pane.board}
                        tab={board}
                        workspace={workspace}
                        side={pair ? sides[index] : undefined}
                        onBack={backFor(pane)}
                        afterSave={afterSave(board.game)}
                        focused={pane.board === shownTab}
                        boards={boards}
                        splitAction={splitAction}
                        onCompare={() => setIconBarOpen(false)}
                      />
                    )
                  );
                })}
              </TablebaseFilesRevision>
            </ReceivingBoards>
          </LibraryRevision>
        </AccountRevision>
        {pair &&
          panes.map((pane, index) => (
            <button
              type="button"
              className={closePane}
              key={sides[index]}
              data-corner={sides[index]}
              aria-label={`Close ${sides[index]} view`}
              title={`Close ${sides[index]} view`}
              onPointerDown={rememberFocus}
              onClick={() => requestClose(pane)}
            >
              <X aria-hidden="true" />
            </button>
          ))}
        {pair && (
          <input
            type="range"
            min={25}
            max={75}
            value={share}
            className={divider}
            aria-label="Pane divider"
            aria-orientation={stacked ? "vertical" : "horizontal"}
            aria-valuetext={`${stacked ? "Top" : "Left"} pane ${Math.round(share)}%`}
            title="Drag to resize. Double-click to even out."
            onChange={(event) => resize(event.currentTarget.valueAsNumber)}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId))
                return;
              const bounds = surface.current?.getBoundingClientRect();
              if (bounds)
                resize(
                  stacked
                    ? (100 * (event.clientY - bounds.top)) / bounds.height
                    : (100 * (event.clientX - bounds.left)) / bounds.width,
                );
            }}
            onDoubleClick={() => resize(50)}
          />
        )}
        {drop && dropInView && (
          <div
            className={target}
            style={
              stacked
                ? {
                    top: drop.side === 0 ? 0 : `${share}%`,
                    bottom: drop.side === 1 ? 0 : `${100 - share}%`,
                    left: 0,
                    right: 0,
                  }
                : {
                    left: drop.side === 0 ? 0 : `${share}%`,
                    right: drop.side === 1 ? 0 : `${100 - share}%`,
                  }
            }
          >
            {pair
              ? `Replace ${sides[drop.side]} view`
              : drop.side === 0
                ? "Place on left"
                : "Place on right"}
          </div>
        )}
      </div>
      {assistantOpen !== undefined && (
        <Assistant
          open={assistantOpen}
          board={
            shownBoard && {
              game: shownBoard.game,
              name: tabName(shownBoard.picture),
            }
          }
          onClose={() => {
            setAssistantOpen(false);
            document
              .querySelector<HTMLElement>('nav [aria-haspopup="dialog"]')
              ?.focus();
          }}
        />
      )}
    </div>
  );
}
