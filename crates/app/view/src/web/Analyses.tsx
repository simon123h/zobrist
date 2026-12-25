import {
  BookOpen,
  Database,
  Folder,
  History,
  Info,
  type LucideIcon,
  PanelLeft,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import {
  Fragment,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AnalysisWorkspace } from "../board/AnalysisWorkspace";
import menuStyles from "../board/BoardMenus.module.css";
import { BoardSettingsForm, pieceSets } from "../board/BoardSettings";
import type { GameEdit } from "../component";
import { RecordActivity } from "../controls/activityEvents";
import {
  CloudButton,
  creditedArchive,
  isPlanned,
} from "../controls/CloudCatalog";
import { IconButton } from "../controls/IconButton";
import iconButtonStyles from "../controls/IconButton.module.css";
import { Menu } from "../controls/Menu";
import { searchText } from "../controls/searchText";
import { ToolbarButton } from "../controls/ToolbarButton";
import iconBarStyles from "../frame/IconBar.module.css";
import { SettingsCategories } from "../frame/SettingsCategories";
import { ThemeSettings } from "../frame/Theme";
import tabs from "../frame/TopBar.module.css";
import type { GamePicture } from "../generated/GamePicture";
import {
  type Analysis,
  type AnalysisPicture,
  ApiError,
  type User as ApiUser,
  type Client,
  type Draft,
  type Library,
  message,
} from "./api";
import { EnginePanel } from "./EnginePanel";
import type { CloudPanel } from "./References";

const {
  topBar,
  leftPart,
  collapsed: collapsedLeftPart,
  name,
  tabStrip,
  closableTab,
  tabButton,
  dot,
  tabLabel,
  closeButton,
} = tabs;

const { group: menuGroup, title: menuTitle } = menuStyles;
const { iconButton } = iconButtonStyles;

const {
  iconBar,
  collapsed: collapsedIconBar,
  group: pageGroup,
  entry: pageEntry,
  name: pageName,
} = iconBarStyles;

type Page =
  | "Analysis"
  | "My analyses"
  | "Administration"
  | "Feedback"
  | "User"
  | "Settings";
type Destination = { page: Page; icon: LucideIcon };

/** Feedback can be sent without a name, so nobody may see who opened it. */
const recordedPages = {
  "My analyses": "analyses",
  User: "user",
  Settings: "settings",
} as const;

const destinations: readonly (readonly Destination[])[] = [
  [
    { page: "My analyses", icon: Folder },
    { page: "Administration", icon: ShieldCheck },
  ],
  [
    { page: "Feedback", icon: Info },
    { page: "User", icon: User },
    { page: "Settings", icon: Settings },
  ],
];

function isNarrow() {
  return window.innerWidth <= 960;
}

/**
 * Scrolls to a part of the page that just appeared. On a phone a panel opens below the board, or
 * below the notation when the phone is held sideways, and the messages stand above them.
 */
function showOnPhone(part: string) {
  if (window.innerWidth < 760 || window.innerHeight <= 500)
    requestAnimationFrame(() =>
      document.querySelector(part)?.scrollIntoView({ block: "nearest" }),
    );
}

/** The control that opened a page can be gone, so the focus goes to the page. */
function focusPage(section: HTMLElement | null) {
  section?.focus();
}

function focusSearch(field: HTMLInputElement | null) {
  field?.focus();
}

export type Editor = Draft & {
  current?: Analysis;
  conflict?: string;
  saving?: Promise<Analysis>;
  /** The selected move, one choice per ply. Walking the game never changes the draft. */
  place?: number[];
  /** Text the player has entered but Rust has not folded into the PGN yet. */
  pendingComment?: string | undefined;
};

export function hasChanges(editor?: Editor) {
  return (
    !!editor &&
    (editor.pendingComment !== undefined ||
      editor.title !== (editor.current?.title ?? "") ||
      editor.pgn !== (editor.current?.pgn ?? "*"))
  );
}

export function afterConflict(editor: Editor, preview?: Analysis): Editor {
  if (!preview) return { ...editor, conflict: "Your edits are still here." };
  if (hasChanges(editor)) {
    return {
      ...editor,
      conflict: `Version ${preview.version} was not restored. You are viewing your unsaved edits from before the preview.`,
    };
  }
  return {
    ...editor,
    title: preview.title,
    pgn: preview.pgn,
    place: [],
    conflict: `Version ${preview.version} was not restored. Its title and PGN are shown here.`,
  };
}

/** An editor can only show a board drawn from its current PGN. */
type Board = { key: number; pgn: string; picture: GamePicture };

/** The browser owns revisions and has no native file or undo history. */
function gamePicture(
  picture: AnalysisPicture,
  revision: number,
  editRevision: number,
  unsaved: boolean,
): GamePicture {
  return {
    ...picture,
    revision,
    editRevision,
    canUndo: false,
    canRedo: false,
    file: null,
    tablebaseUnavailableReason: null,
    unsaved,
  };
}

/**
 * The collection that the player searched last on the board with this key. Each search is a new
 * object. An inactive one is only remembered for the next click on Cloud.
 */
type CloudChoice = { board: number; collection: string; active: boolean };

type Props = {
  api: Client;
  editor: Editor | undefined;
  edit: (editor?: Editor) => void;
  /** Whether the player sees this view, so that keys never reach a hidden board. */
  shown: boolean;
  onPending: (pending: boolean) => void;
  onClose?: () => void;
  collections: ApiUser["collections"];
  cloud?: (panel: CloudPanel) => ReactNode;
  account: ReactNode;
  feedback: ReactNode;
  /** The page for administrators. Other players have none. */
  administration?: ReactNode;
  /** The settings for the log of what a player uses. A server without it has none. */
  privacy?: ReactNode;
};

export function Analyses({
  api,
  editor,
  edit,
  shown,
  onPending,
  onClose,
  collections,
  cloud,
  account,
  feedback,
  administration,
  privacy,
}: Props) {
  const record = use(RecordActivity);
  const [catalog, setCatalog] = useState(false);
  const [engine, setEngine] = useState(false);
  const [chosen, setChosen] = useState<CloudChoice>();
  const [page, setPage] = useState<Page>("Analysis");
  const onBoard = shown && page === "Analysis";
  const [open, setOpen] = useState(
    () => typeof window !== "undefined" && !isNarrow(),
  );
  const covered = open && isNarrow();
  const toggle = useRef<HTMLDivElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  useEffect(() => {
    const wide = window.matchMedia("(min-width: 961px)");
    const resize = () => setOpen(wide.matches);
    wide.addEventListener("change", resize);
    return () => wide.removeEventListener("change", resize);
  }, []);
  const dismiss = useCallback(() => {
    setOpen(false);
    toggle.current?.querySelector("button")?.focus();
  }, []);
  useEffect(() => {
    if (!covered) return;
    sidebar.current?.querySelector("button")?.focus();
    function guard(event: KeyboardEvent) {
      if (["Home", "ArrowLeft", "ArrowRight", "End"].includes(event.key))
        event.stopPropagation();
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }
    // Cloud captures move keys on the document, and only the window hears them earlier.
    window.addEventListener("keydown", guard, true);
    return () => window.removeEventListener("keydown", guard, true);
  }, [covered, dismiss]);
  const [menu, setMenu] = useState<string>();
  const trigger = useRef<HTMLDivElement>(null);
  function goTo(next: Page) {
    if (next !== page && next in recordedPages)
      record({
        kind: "opened",
        page: recordedPages[next as keyof typeof recordedPages],
      });
    setPage(next);
    if (covered) dismiss();
  }

  const [library, setLibrary] = useState<Library>();
  const [reload, setReload] = useState(0);
  const [listError, setListError] = useState("");
  const listNotice = listError || library?.warning;
  const [search, setSearch] = useState<string>();
  const searchBox = useRef<HTMLElement>(null);
  const term =
    page === "My analyses" ? searchText(search?.trim() ?? "") : undefined;
  const matches = term
    ? library?.items.filter(({ title }) => searchText(title).includes(term))
    : library?.items;
  const recordedTerm = useRef<string>(undefined);
  /** When the player leaves the field, because each letter would be a search otherwise. */
  function recordSearch() {
    if (!term || !matches || recordedTerm.current === term) return;
    recordedTerm.current = term;
    record({ kind: "searched", place: "analyses", found: matches.length > 0 });
  }
  function closeSearch() {
    setSearch(undefined);
    searchBox.current?.querySelector("button")?.focus();
  }
  const [reading, setReading] = useState<{
    id: string;
    version: number | undefined;
  }>();
  const [preview, setPreview] = useState<Analysis>();
  const [error, setError] = useState("");
  const [board, setBoard] = useState<Board>();
  const [raw, setRaw] = useState(false);
  const [queued, setQueued] = useState(false);
  const [pending, setPending] = useState(0);
  const retryComment = useRef(false);
  const refusals = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  // A request can finish after the player types a new title or comment.
  const latest = useRef(editor);
  latest.current = editor;
  const boardNow = useRef(board);
  const boards = useRef(0);
  const turn = useRef<Promise<unknown>>(Promise.resolve());
  const mounted = useRef<AbortController>(undefined);
  const current = editor?.current;
  const saving = !!editor?.saving;
  const busy = !!reading || saving || queued;
  const dirty = hasChanges(editor);
  const pgn = editor?.pgn;
  const text = !!preview || raw;
  const drawn = board?.pgn === pgn ? board : undefined;
  const drawing = pgn !== undefined && !text && !drawn;
  const choice = chosen && chosen.board === drawn?.key ? chosen : undefined;
  const searched = choice?.active ? choice : undefined;
  const playable = collections.filter((entry) => !isPlanned(entry));
  // A revoked choice must not send the position to a collection the player did not choose.
  const destination = choice
    ? playable.find(({ id }) => id === choice.collection)
    : (playable.find(({ id }) => id === creditedArchive) ??
      (playable.length === 1 ? playable[0] : undefined));
  // Leaving the PGN text or regaining the grant would otherwise send the position again.
  if (searched && (text || !destination))
    setChosen({ ...searched, active: false });

  function chooseCloud(collection?: string) {
    if (collection && drawn)
      setChosen({ board: drawn.key, collection, active: true });
    else if (choice) setChosen({ ...choice, active: false });
  }

  function openCloud(collection?: string) {
    chooseCloud(collection);
    if (!catalog) record({ kind: "opened", page: "cloud" });
    setCatalog(true);
    showOnPhone(".cloudPane");
  }

  function toggleCloud() {
    if (catalog) setCatalog(false);
    else openCloud(destination?.id);
  }

  function toggleEngine() {
    record({ kind: "clicked", button: "engine-analysis" });
    setEngine(!engine);
    if (!engine) showOnPhone('[aria-label="Engine analysis"]');
  }

  useEffect(() => {
    onPending(pending > 0 || queued);
  }, [pending, queued, onPending]);
  const picture = useMemo(
    () => drawn && { ...drawn.picture, unsaved: dirty },
    [drawn, dirty],
  );

  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    let active = true;
    setListError("");
    api.analyses().then(
      (result) => {
        if (active) setLibrary(result);
      },
      (error) => {
        if (active) setListError(message(error));
      },
    );
    return () => {
      active = false;
    };
  }, [api, reload]);

  // On session recovery the field can be ahead of the PGN. Keep the picture's
  // original comment as the baseline for typing, blur and save.
  const restoreComment = useCallback((workspace: HTMLDivElement | null) => {
    const pending = latest.current?.pendingComment;
    if (pending === undefined) return;
    const field = workspace?.querySelector("textarea");
    if (field) field.value = pending;
  }, []);

  // Opening a game or editing raw PGN needs a fresh picture from Rust.
  useEffect(() => {
    if (!drawing || pgn === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const place = latest.current?.place ?? [];
    api.editAnalysis(pgn, place, { type: "GoTo", place }, signal).then(
      ({ picture }) => {
        if (signal.aborted) return;
        retryComment.current = latest.current?.pendingComment !== undefined;
        boards.current += 1;
        boardNow.current = {
          key: boards.current,
          pgn,
          picture: gamePicture(picture, 0, 0, hasChanges(latest.current)),
        };
        setBoard(boardNow.current);
        setError("");
      },
      (error) => {
        if (signal.aborted) return;
        // The PGN stays editable when Rust cannot draw it.
        setRaw(true);
        setError(message(error));
      },
    );
    return () => controller.abort();
  }, [api, pgn, drawing]);

  useEffect(() => {
    if (!reading) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { id, version } = reading;
    api.analysis(id, version, signal).then(
      (result) => {
        if (signal.aborted) return;
        setReading(undefined);
        if (version) {
          setPreview(result);
        } else {
          setPreview(undefined);
          setRaw(false);
          boardNow.current = undefined;
          setBoard(undefined);
          setCatalog(false);
          setPage("Analysis");
          edit({ current: result, title: result.title, pgn: result.pgn });
        }
      },
      (error) => {
        if (signal.aborted) return;
        setReading(undefined);
        setError(message(error));
      },
    );
    return () => controller.abort();
  }, [api, reading, edit]);

  // A blur, move and save can arrive together. Each needs the PGN left by the previous step.
  function inTurn<T>(step: (signal: AbortSignal) => T | Promise<T>) {
    const result = turn.current.then(() => {
      const signal = mounted.current?.signal;
      return signal && !signal.aborted ? step(signal) : undefined;
    });
    // A refused board command returns null. A save already in line cannot publish an older PGN.
    turn.current = result.then(
      (answer) => {
        if (answer === null) refusals.current += 1;
      },
      () => {
        refusals.current += 1;
      },
    );
    return result;
  }

  function change(next?: Editor) {
    latest.current = next;
    edit(next);
  }

  function amend(
    changes: Partial<
      Pick<Editor, "title" | "pgn" | "place" | "pendingComment">
    >,
  ) {
    if (latest.current) change({ ...latest.current, ...changes });
  }

  function discard(question: string) {
    return !hasChanges(latest.current) || window.confirm(question);
  }

  /** Only the commands exposed by the shared analysis workspace go to the server. */
  function send(intent: GameEdit, source: Board) {
    if (
      intent.type !== "PlayMove" &&
      intent.type !== "SetComment" &&
      intent.type !== "SetShapes" &&
      intent.type !== "GoTo" &&
      intent.type !== "EditMove"
    )
      return Promise.resolve(null);
    if (intent.type === "SetComment") retryComment.current = false;
    setPending((count) => count + 1);
    return inTurn(async (signal) => {
      const draft = latest.current;
      const from = boardNow.current;
      if (!draft || !from || from.key !== source.key || from.pgn !== draft.pgn)
        return null;
      if (
        intent.type !== "GoTo" &&
        intent.type !== "EditMove" &&
        source.picture.place.join() !== from.picture.place.join()
      )
        return null;
      if (intent.type !== "SetComment" && draft.pendingComment !== undefined) {
        showOnPhone(".alerts");
        return null;
      }
      if (
        intent.type === "EditMove" &&
        (intent.revision !== from.picture.revision ||
          intent.editRevision !== from.picture.editRevision ||
          (intent.action.type !== "PromoteVariation" &&
            intent.action.type !== "DeleteVariation" &&
            intent.action.type !== "DeleteRest"))
      )
        return null;
      try {
        const answer = await api.editAnalysis(
          draft.pgn,
          from.picture.place,
          intent,
          signal,
        );
        const now = latest.current;
        if (
          signal.aborted ||
          boardNow.current !== from ||
          !now ||
          now.pgn !== draft.pgn
        )
          return null;
        // Typing into the old position while a navigation was in flight keeps that position.
        if (
          intent.type !== "SetComment" &&
          now.pendingComment !== undefined &&
          answer.picture.place.join() !== from.picture.place.join()
        )
          return null;
        setError("");
        const walk = intent.type === "GoTo";
        const next = {
          ...now,
          pendingComment:
            intent.type === "SetComment" && now.pendingComment === intent.text
              ? undefined
              : now.pendingComment,
          pgn: walk ? now.pgn : answer.pgn,
          place: answer.picture.place,
        };
        const annotation =
          intent.type === "SetComment" || intent.type === "SetShapes";
        const picture = gamePicture(
          answer.picture,
          from.picture.revision + (annotation ? 0 : 1),
          from.picture.editRevision + (walk ? 0 : 1),
          hasChanges(next),
        );
        boardNow.current = { key: source.key, pgn: next.pgn, picture };
        setBoard(boardNow.current);
        change(next);
        return picture;
      } catch (error) {
        if (intent.type === "SetComment") retryComment.current = true;
        if (!signal.aborted) {
          setError(message(error));
          showOnPhone(".alerts");
        }
        return null;
      }
    })
      .then((picture) => picture ?? null)
      .finally(() => setPending((count) => count - 1));
  }

  function start() {
    record({ kind: "clicked", button: "new-analysis" });
    void inTurn(() => {
      if (!discard("Discard unsaved changes and start a new analysis?")) return;
      boardNow.current = undefined;
      setBoard(undefined);
      setPreview(undefined);
      setRaw(false);
      setError("");
      setCatalog(false);
      goTo("Analysis");
      change({ title: "", pgn: "*" });
    });
  }

  function close() {
    void inTurn(() => {
      if (!discard("Discard unsaved changes?")) return;
      change();
      onClose?.();
      goTo("Analysis");
      setPreview(undefined);
      setError("");
    });
  }

  function read(id: string, version?: number) {
    void inTurn(() => {
      if (
        !version &&
        !discard("Discard unsaved changes and open the latest version?")
      )
        return;
      if (latest.current?.pendingComment !== undefined && version) return;
      setError("");
      setReading({ id, version });
    });
  }

  function submit() {
    form.current?.requestSubmit();
  }

  function save(copy = false) {
    const restored = preview;
    if (
      restored &&
      !window.confirm(
        `Restore version ${restored.version} as a new version?${dirty ? " Unsaved changes will be discarded." : ""}`,
      )
    )
      return;
    const before = refusals.current;
    if (drawn && retryComment.current && editor?.pendingComment !== undefined)
      void send({ type: "SetComment", text: editor.pendingComment }, drawn);
    setQueued(true);
    void inTurn(async () => {
      const draft = latest.current;
      if (
        !draft ||
        refusals.current !== before ||
        draft.pendingComment !== undefined ||
        (!restored && !copy && !hasChanges(draft))
      )
        return;
      const saving = api.save(
        restored ?? draft,
        copy ? undefined : draft.current,
      );
      change({ ...draft, saving });
      setError("");
      try {
        const result = await saving;
        change({
          current: result,
          title: result.title,
          pgn: result.pgn,
          place: restored ? [] : (draft.place ?? []),
        });
        if (restored) {
          boardNow.current = undefined;
          setBoard(undefined);
        }
        setPreview(undefined);
        setReload((count) => count + 1);
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          change(afterConflict(draft, restored));
          setPreview(undefined);
          setReload((count) => count + 1);
        } else {
          change(draft);
          if (error instanceof ApiError && error.status >= 500) {
            const reference = error.reference
              ? ` Reference ${error.reference}.`
              : "";
            setError(
              `We couldn't save your changes. Keep this tab open.${reference}`,
            );
          } else {
            setError(message(error));
          }
        }
      }
    }).finally(() => setQueued(false));
  }

  const retry = text && editor?.pendingComment !== undefined;
  const showsCloud = catalog && !text;
  const mustChoose = !showsCloud && !destination && playable.length > 0;
  const cloudEntries = collections.length
    ? collections.map((entry) => ({
        name: entry.name,
        checked:
          entry.id === (showsCloud ? searched?.collection : destination?.id),
        disabled: isPlanned(entry) || text || !picture,
        run: () => openCloud(entry.id),
      }))
    : [
        {
          name: "No Zobrist Cloud collections are available",
          disabled: true,
          run: () => {},
        },
      ];
  const extra = [
    { name: "My analyses", disabled: false, run: () => goTo("My analyses") },
    {
      name: "Refresh analyses",
      disabled: busy,
      run: () => setReload(reload + 1),
    },
  ];
  const menus = [
    {
      name: "Game",
      entries: [
        { name: "New analysis", disabled: busy, run: start },
        { name: "Close analysis", disabled: busy, run: close },
      ],
    },
    {
      name: "View",
      entries: [
        ...extra,
        {
          name: "Cloud",
          checked: catalog,
          disabled: text || !picture,
          run: toggleCloud,
        },
      ],
    },
  ];
  return (
    <div className="gameFrame" data-navigation={open || undefined}>
      <header className={`${topBar} top`}>
        <div
          className={open ? leftPart : `${leftPart} ${collapsedLeftPart}`}
          ref={toggle}
        >
          <IconButton
            name={open ? "Collapse the icon bar" : "Open the icon bar"}
            icon={PanelLeft}
            onClick={() => setOpen(!open)}
          />
          {open && <span className={name}>zobrist</span>}
        </div>
        <div className={tabStrip}>
          {editor && (
            <div className={closableTab}>
              <button
                type="button"
                className={tabButton}
                aria-current={page === "Analysis" ? "page" : "false"}
                onClick={() => {
                  goTo("Analysis");
                  form.current?.querySelector("input")?.select();
                }}
              >
                {dirty && <span className={dot} title="Unsaved changes" />}
                <span className={tabLabel}>{editor.title || "New game"}</span>
              </button>
              <button
                type="button"
                className={closeButton}
                disabled={busy}
                aria-label="Close analysis"
                onClick={close}
              >
                <X />
              </button>
            </div>
          )}
          <IconButton
            name="New analysis"
            icon={Plus}
            disabled={busy}
            onClick={start}
          />
        </div>
      </header>
      <nav
        ref={sidebar}
        aria-label="Pages"
        className={`desktop ${iconBar} ${open ? "" : collapsedIconBar}`}
      >
        {destinations.map((group) => (
          <div className={pageGroup} key={group[0]?.page}>
            {(administration
              ? group
              : group.filter(({ page }) => page !== "Administration")
            ).map(({ page: next, icon: Icon }) => (
              <button
                key={next}
                type="button"
                className={pageEntry}
                aria-label={next}
                title={open ? undefined : next}
                aria-current={page === next ? "page" : undefined}
                onClick={() => goTo(next)}
              >
                <Icon />
                <span className={pageName}>{next}</span>
              </button>
            ))}
          </div>
        ))}
      </nav>
      {covered && (
        <button
          type="button"
          className="scrim"
          aria-label="Close navigation"
          onClick={dismiss}
        />
      )}
      {page !== "Analysis" && (
        <section
          key={page}
          ref={focusPage}
          tabIndex={-1}
          className="page panel"
          aria-label={page}
          inert={covered}
        >
          <div className="bar">
            <h2>{page}</h2>
            {page === "My analyses" && (
              <>
                <search
                  ref={searchBox}
                  onBlur={(event) => {
                    if (
                      !search &&
                      !event.currentTarget.contains(event.relatedTarget)
                    )
                      setSearch(undefined);
                  }}
                >
                  <button
                    type="button"
                    className={iconButton}
                    aria-label="Search analyses"
                    title="Search analyses"
                    aria-expanded={search !== undefined}
                    onClick={() =>
                      search === undefined ? setSearch("") : closeSearch()
                    }
                  >
                    <Search />
                  </button>
                  {search !== undefined && (
                    <input
                      type="search"
                      aria-label="Search analyses"
                      placeholder="Search analyses"
                      autoComplete="off"
                      ref={focusSearch}
                      value={search}
                      onBlur={recordSearch}
                      onChange={(event) => setSearch(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          closeSearch();
                        }
                      }}
                    />
                  )}
                </search>
                <IconButton
                  name="Refresh analyses"
                  icon={RefreshCw}
                  disabled={busy}
                  onClick={() => setReload(reload + 1)}
                />
              </>
            )}
          </div>
          {page === "My analyses" && (
            <>
              {listNotice && (
                <p className="notice" role="alert">
                  {listNotice}
                </p>
              )}
              {error && (
                <p className="notice" role="alert">
                  {error}
                </p>
              )}
              {reading && (
                <p className="notice" role="status">
                  Opening…
                </p>
              )}
              {!listNotice && !library && (
                <p className="notice" role="status">
                  Loading analyses…
                </p>
              )}
              {!listNotice && library?.items.length === 0 && (
                <p className="notice">No saved analyses.</p>
              )}
              {library?.items.length !== 0 && matches?.length === 0 && (
                <p className="notice" role="status">
                  No matching analyses.
                </p>
              )}
              <div className="rows">
                {matches?.map(({ id, title, version }) => (
                  <button
                    type="button"
                    className="analysisRow"
                    key={id}
                    disabled={busy}
                    aria-current={current?.id === id}
                    title={title}
                    onClick={() => read(id)}
                  >
                    <span className="truncate">{title}</span>{" "}
                    <span>v{version}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {page === "Administration" && administration}
          {page === "Feedback" && feedback}
          {page === "User" && <div className="account">{account}</div>}
          {page === "Settings" && (
            <div className="desktop">
              <SettingsCategories
                controls={{
                  "Board appearance": (
                    <>
                      <BoardSettingsForm moveHints={false} />
                      <p>
                        Authors and licenses of the pieces:
                        {pieceSets.map(([set, name]) => (
                          <Fragment key={set}>
                            {" "}
                            <a
                              href={`/pieces/${set}/LICENSE.txt`}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {name}
                            </a>
                          </Fragment>
                        ))}
                      </p>
                    </>
                  ),
                  Theme: <ThemeSettings />,
                  ...(privacy && { Privacy: privacy }),
                }}
              />
            </div>
          )}
        </section>
      )}
      {editor ? (
        <section
          className="editor panel"
          aria-label="Analysis"
          hidden={page !== "Analysis"}
          inert={covered}
        >
          <div className="bar">
            {menus.map(({ name, entries }) => (
              <div
                className={menuGroup}
                key={name}
                ref={menu === name ? trigger : undefined}
              >
                <button
                  type="button"
                  className={menuTitle}
                  aria-haspopup="menu"
                  aria-expanded={menu === name}
                  onClick={() => setMenu(menu === name ? undefined : name)}
                >
                  {name}
                </button>
                {menu === name && (
                  <Menu
                    name={name}
                    entries={entries}
                    placement={{ titles: trigger }}
                    onClose={(reason) => {
                      if (reason === "dismiss")
                        trigger.current?.querySelector("button")?.focus();
                      setMenu(undefined);
                    }}
                  />
                )}
              </div>
            ))}
            <ToolbarButton
              icon={Database}
              label="Databases"
              active={false}
              run={() => goTo("My analyses")}
              optionsLabel="Database options"
              entries={extra}
            />
            <CloudButton
              active={showsCloud}
              disabled={text || !picture}
              onClick={toggleCloud}
              split={{
                title: showsCloud
                  ? "Close Zobrist Cloud"
                  : destination
                    ? `Search this position in ${destination.name}`
                    : mustChoose
                      ? "Choose a Zobrist Cloud collection to search"
                      : "Zobrist Cloud",
                entries: cloudEntries,
                onOpen: () => {},
                opensMenu: mustChoose,
              }}
            />
            <button
              type="button"
              className="actionButton"
              title="Analyse the position with Stockfish on your device"
              aria-pressed={engine}
              disabled={text || !picture}
              onClick={toggleEngine}
            >
              Engine
            </button>
            <button
              type="button"
              className="actionButton"
              title="Edit the PGN text"
              aria-pressed={raw}
              disabled={busy || !!preview}
              onClick={() =>
                void inTurn(() => {
                  if (raw || latest.current?.pendingComment === undefined)
                    setRaw(!raw);
                })
              }
            >
              PGN
            </button>
          </div>
          {/* Only the title and the PGN text are in the form, so no key in the workspace submits it. */}
          <form
            ref={form}
            className="draft"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && !editor.conflict) save();
            }}
          >
            <label>
              <span className="titleLabel">Title</span>
              <input
                placeholder="Title"
                required
                value={(preview ?? editor).title}
                readOnly={busy || !!preview}
                onChange={(event) => amend({ title: event.target.value })}
              />
            </label>
            {text && (
              <label className="pgn">
                PGN
                <textarea
                  required
                  value={(preview ?? editor).pgn}
                  readOnly={
                    busy || !!preview || editor.pendingComment !== undefined
                  }
                  spellCheck={false}
                  onChange={(event) => {
                    boardNow.current = undefined;
                    setBoard(undefined);
                    amend({ pgn: event.target.value, place: [] });
                  }}
                />
              </label>
            )}
          </form>
          {/* Under Save, because the end of the analysis can stand outside the window. */}
          {(error || editor.conflict || retry) && (
            <div className="alerts">
              {retry && (
                <p role="alert">
                  Return to the board to retry your comment.{" "}
                  {editor.pendingComment}
                </p>
              )}
              {error && (
                <p role="alert">
                  {error}
                  {showsCloud &&
                    editor.pendingComment !== undefined &&
                    " Close Cloud to change your comment."}
                </p>
              )}
              {editor.conflict && (
                <p role="alert">
                  A newer version exists. {editor.conflict} Save a copy or
                  reload the latest version.
                </p>
              )}
            </div>
          )}
          {!text &&
            (drawn && picture ? (
              <div
                ref={restoreComment}
                className="desktop"
                inert={busy}
                onInput={(event) => {
                  const field = event.target;
                  if (!(field instanceof HTMLTextAreaElement)) return;
                  amend({
                    pendingComment:
                      field.value === picture.comment ? undefined : field.value,
                  });
                }}
              >
                <AnalysisWorkspace
                  panel={{
                    shown: catalog,
                    content: cloud?.({
                      boardFen: picture.fen,
                      shown: catalog && onBoard,
                      search: searched,
                      revoked: !!choice && !destination,
                      choose: chooseCloud,
                    }),
                  }}
                  engine={
                    engine && (
                      <EnginePanel pgn={drawn.pgn} place={picture.place} />
                    )
                  }
                  key={drawn.key}
                  picture={picture}
                  edit={(intent) => send(intent, drawn)}
                  onSave={submit}
                  focused={onBoard && !covered && !busy}
                />
              </div>
            ) : (
              <p className="notice" role="status">
                Loading board…
              </p>
            ))}
          {editor.conflict && !text && (
            <details>
              <summary>Unsaved PGN</summary>
              <pre>{editor.pgn}</pre>
            </details>
          )}
          <div className="actions">
            {editor.conflict && current ? (
              <>
                <button
                  type="button"
                  className="actionButton"
                  disabled={busy}
                  onClick={() => read(current.id)}
                >
                  Reload latest
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => save(true)}
                >
                  Save a copy
                </button>
              </>
            ) : (
              <>
                {current && (
                  <label className="history">
                    <History />
                    <select
                      aria-label="Version"
                      disabled={busy || current.version === 1}
                      value={preview?.version ?? current.version}
                      onChange={(event) => {
                        const version = Number(event.target.value);
                        if (version === current.version) {
                          setPreview(undefined);
                          setError("");
                        } else read(current.id, version);
                      }}
                    >
                      {Array.from({ length: current.version }, (_, index) => (
                        <option
                          key={current.version - index}
                          value={current.version - index}
                        >
                          v{current.version - index}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <span role="status">
                  {reading
                    ? "Loading…"
                    : saving || queued
                      ? "Saving…"
                      : preview
                        ? "Read-only preview"
                        : dirty
                          ? "Unsaved changes"
                          : current
                            ? `Saved · v${current.version}`
                            : "New game"}
                </span>
                <button
                  type="button"
                  className="primary"
                  disabled={busy || (!preview && !dirty && !pending)}
                  onClick={submit}
                >
                  {preview ? (
                    <>
                      <History /> Restore version {preview.version}
                    </>
                  ) : (
                    <>
                      <Save /> Save analysis
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        </section>
      ) : (
        <div
          className="empty panel"
          hidden={page !== "Analysis"}
          inert={covered}
        >
          <BookOpen />
          <p>
            Open a saved analysis, choose <strong>Analyse game</strong> in a
            reference game, or start from the first move.
          </p>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={start}
          >
            New analysis
          </button>
          {error && <p role="alert">{error}</p>}
          {reading && <p role="status">Opening…</p>}
        </div>
      )}
    </div>
  );
}
