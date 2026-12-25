import {
  ChevronDown,
  ChevronRight,
  Database,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  History,
  PanelRight,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Answered,
  type App,
  type FileOptions,
  type PageApp,
} from "../../component";
import styles from "../../controls/CollectionPage.module.css";
import page from "../../controls/DocumentPage.module.css";
import { FileGroup } from "../../controls/FileGroup";
import { ColumnChooser, useGameColumns } from "../../controls/GameColumns";
import { Menu, type MenuPoint } from "../../controls/Menu";
import { searchText } from "../../controls/searchText";
import type { CollectionEntry } from "../../generated/CollectionEntry";
import type { CollectionRequest } from "../../generated/CollectionRequest";
import type { FileCollection } from "../../generated/FileCollection";
import type { GameRow } from "../../generated/GameRow";
import type { PgnFile } from "../../generated/PgnFile";
import type { PgnFileAnswer } from "../../generated/PgnFileAnswer";
import type { RefusalReason } from "../../generated/RefusalReason";
import { ask, errorText } from "../../ipc";
import { EarlierStates, FileConfirmation } from "./EarlierStates";
import view from "./FilesPage.module.css";
import {
  ChosenGameActions,
  firstView,
  GameFilters,
  GameList,
  GamePages,
  gamesInView,
  useChosenGames,
} from "./GameList";
import { fileWasOpened } from "./RecentFiles";

const { button, recovery, tree, entryButton, pathText, line, refusal } = styles;
const { document: documentPage, bar, divider, title, total, trigger } = page;
const {
  browser,
  path: fullPath,
  row,
  collapse,
  location,
  collection,
  collectionTools,
  search: searchField,
  contents,
} = view;

type Selection =
  | { kind: "Opening" }
  | { kind: "Unreadable"; message: string }
  | { kind: "Folder"; children: CollectionEntry[] }
  | { kind: "File"; file: PgnFile };

type Document = {
  views: number;
  entry: CollectionEntry;
  selection: Selection;
  request: number;
  register: boolean;
};

type Kept = {
  fileCollection: FileCollection | null;
  folderEntries: Map<string, CollectionEntry[]>;
  selectionError: string | null;
};

let kept: Kept = {
  fileCollection: null,
  folderEntries: new Map(),
  selectionError: null,
};
const documents = new Map<string, Document>();
let lastDocument: Document | undefined;
const pagesInTheWindow = new Set<() => void>();
let collectionRequest = 0;

function keep(change: Partial<Kept>) {
  kept = { ...kept, ...change };
  for (const hear of pagesInTheWindow) {
    hear();
  }
}

function subscribe(hear: () => void) {
  pagesInTheWindow.add(hear);
  return () => {
    pagesInTheWindow.delete(hear);
  };
}

const refusals: Record<RefusalReason, string> = {
  cannotRead: "This file cannot be opened.",
  existsAlready: "This file exists already.",
  cannotCreate: "This file cannot be created.",
  oneFileAtATime: "Drop one PGN file at a time.",
  notPgn: "Drop a file with the .pgn extension.",
};

function refusalText(answer: Extract<PgnFileAnswer, { type: "Refusal" }>) {
  const reason = refusals[answer.reason];
  return answer.system === null ? reason : `${reason} ${answer.system}`;
}

async function loadCollection(
  type: "GetFileCollection" | "RecoverFileCollection" = "GetFileCollection",
) {
  const request = ++collectionRequest;
  try {
    const { collection } = await ask({ type });
    if (request === collectionRequest) {
      const selectionError =
        collection.type === "Unavailable" &&
        collection.message === kept.selectionError
          ? null
          : kept.selectionError;
      keep({ fileCollection: collection, selectionError });
    }
  } catch (error) {
    if (request === collectionRequest) {
      keep({
        fileCollection: {
          type: "Unavailable",
          message: errorText(error),
          recoverable: false,
        },
      });
    }
  }
}

/** A background open must never redirect Save on a board without a file. */
export function fileOfThePage() {
  const selected = lastDocument?.selection;
  return selected?.kind === "File" ? selected.file.path : undefined;
}

function openDocument(
  entry: CollectionEntry,
  app: PageApp,
  background = false,
) {
  let tab = documents.get(entry.path);
  if (!tab) {
    tab = {
      entry,
      selection: { kind: "Opening" },
      request: 0,
      register: false,
      views: 0,
    };
    documents.set(entry.path, tab);
  }
  keep({ selectionError: null });
  app.openDocument(entry.path, entry.name, background);
  return tab;
}

function showFolder(tab: Document, children: CollectionEntry[]) {
  tab.selection = { kind: "Folder", children };
  keep({
    folderEntries: new Map(kept.folderEntries).set(tab.entry.path, children),
  });
}

async function readDocument(tab: Document, listed = false) {
  const { entry, register } = tab;
  const { path } = entry;
  const request = ++tab.request;
  const current = () => documents.get(path) === tab && request === tab.request;
  try {
    if (entry.kind === "Folder") {
      const { entries } = await ask({ type: "ReadPgnFolder", path });
      if (current()) showFolder(tab, entries);
      return;
    }
    const { answer } = register
      ? await ask({ type: "AddPgnPath", choice: "File", path, folder: null })
      : await ask({ type: listed ? "OpenListedPgnFile" : "OpenPgnFile", path });
    if (answer.type === "File" && (register || listed)) fileWasOpened();
    if (!current()) return;
    if (answer.type === "Refusal") {
      tab.selection = { kind: "Unreadable", message: refusalText(answer) };
    } else if (answer.type === "File") {
      tab.register = false;
      tab.selection = {
        kind: "File",
        file: "file" in answer ? answer.file : answer,
      };
    }
    keep({});
  } catch (error) {
    if (current()) {
      tab.selection = { kind: "Unreadable", message: errorText(error) };
      keep({});
    }
  } finally {
    if (register) await loadCollection();
  }
}

export async function readFileAgain(path: string) {
  const tab = documents.get(path);
  if (tab) await readDocument(tab);
}

/** A canonical save path can differ from a picker's spelling or a symbolic link. */
export async function gamesWritten({
  path,
  picked,
}: {
  path: string;
  picked?: string;
}) {
  if (picked) {
    try {
      const { answer } = await ask({
        type: "AddPgnPath",
        choice: "File",
        path: picked,
        folder: null,
      });
      if (answer.type === "Refusal") throw new Error(refusalText(answer));
      fileWasOpened();
      await loadCollection();
    } catch (error) {
      keep({
        selectionError: `Game saved. Could not add it to Files. ${errorText(error)}`,
      });
    }
  }
  const saved = documents.get(path);
  if (saved && (!picked || picked === path)) return readDocument(saved);
  // The save can have made a new file in a folder that is open.
  const open = [...documents.values()].filter(
    ({ selection: { kind } }) => kind === "File" || kind === "Folder",
  );
  await Promise.all(
    open.map(async (tab) => {
      const { selection } = tab;
      await readDocument(tab);
      // The player did not ask for this read, so its failure takes no list away.
      if (selection.kind === "Folder" && tab.selection.kind === "Unreadable") {
        tab.selection = selection;
        keep({});
      }
    }),
  );
}

export async function openListed(
  entry: CollectionEntry,
  app: PageApp,
  background = false,
) {
  const tab = openDocument(entry, app, background);
  await readDocument(tab, true);
}

export async function openPgn(path: string, app: PageApp) {
  // Show the tab before the read so a slow answer cannot take focus back from a board.
  const name = path.split(/[\\/]/).at(-1) || path;
  const tab = openDocument({ kind: "File", name, path }, app);
  tab.register = true;
  await readDocument(tab);
}

type DroppedPaths = Pick<
  Extract<CollectionRequest, { type: "DropPgnPaths" }>,
  "paths"
>;

export async function openPgnPath(
  input: "Folder" | "New" | DroppedPaths,
  app: PageApp,
  folder: string | null = null,
  onFolder?: (path: string) => void,
) {
  const stillHere = app.followSelection();
  try {
    let operation: Extract<
      CollectionRequest,
      { type: "AddPgnPath" | "DropPgnPaths" }
    >;
    if (typeof input === "string") {
      const { path } = await ask({
        type: "PickPgnPath",
        choice: input,
        folder,
      });
      if (path === null) return;
      operation = { type: "AddPgnPath", choice: input, path, folder };
    } else {
      operation = { type: "DropPgnPaths", paths: input.paths };
    }
    const { answer } = await ask(operation);
    if (answer.type === "Refusal") throw new Error(refusalText(answer));
    const tab = openDocument(answer.entry, app, !stillHere());
    ++tab.request;
    tab.register = false;
    if (answer.type === "Folder") {
      showFolder(tab, answer.children);
      onFolder?.(answer.entry.path);
    } else {
      if (input !== "New") fileWasOpened();
      tab.selection = { kind: "File", file: answer.file };
      if (answer.parent) {
        const parent = documents.get(answer.parent.path);
        if (parent) {
          ++parent.request;
          showFolder(parent, answer.parent.entries);
        }
      }
      keep({});
    }
  } catch (error) {
    keep({ selectionError: errorText(error) });
    if (stillHere()) app.showPage();
  }
  await loadCollection();
}

export async function openGame(
  path: string,
  number: number,
  openOnBoard: App["openOnBoard"],
  background?: boolean,
) {
  const { answer } = await ask({ type: "OpenGame", path, number });
  if (answer.type === "Refusal") {
    return false;
  }
  openOnBoard({
    game: answer.game,
    picture: answer.picture,
    ...(background && { background }),
  });
  return true;
}

const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export function collectionEntries(
  entries: CollectionEntry[],
  search: string,
  order: string,
  /** Without a disk, a path holds parts that the player never sees. */
  onDisk = true,
) {
  const term = searchText(search.trim());
  const visible = term
    ? entries.filter(({ path, name }) =>
        searchText(onDisk ? path : name).includes(term),
      )
    : entries;
  return order
    ? visible.toSorted((left, right) =>
        order === "ascending"
          ? byName.compare(left.name, right.name)
          : byName.compare(right.name, left.name),
      )
    : visible;
}

type CollectionProps = {
  app: PageApp;
  items: CollectionEntry[];
  search?: string;
  order: string;
  folder?: boolean;
  expanded?: Map<string, CollectionEntry[]>;
  onExpand?: (path: string, open: boolean) => void;
};

export function Collection({
  app,
  items,
  search = "",
  order,
  folder = false,
  expanded = new Map<string, CollectionEntry[]>(),
  onExpand,
}: CollectionProps) {
  const answered = use(Answered);
  const converts = answered("ImportDatabase");
  const onDisk = answered("PickPgnPath");
  const [menu, setMenu] = useState<{
    entry: CollectionEntry;
    point: MenuPoint;
    trigger: HTMLElement;
  }>();
  function fileMenu(entry: CollectionEntry) {
    if (entry.kind !== "File") return;
    function show(trigger: HTMLElement, pointer?: MenuPoint) {
      const { left, bottom } = trigger.getBoundingClientRect();
      setMenu({ entry, trigger, point: pointer ?? { x: left, y: bottom } });
    }
    return {
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (
          event.key !== "ContextMenu" &&
          !(event.shiftKey && event.key === "F10")
        )
          return;
        // WebKitGTK can send the keyboard contextmenu to the element under the pointer.
        event.preventDefault();
        if (!event.repeat) show(event.currentTarget);
      },
      onContextMenu(event: MouseEvent<HTMLElement>) {
        event.preventDefault();
        show(
          event.currentTarget,
          event.clientX ? { x: event.clientX, y: event.clientY } : undefined,
        );
      },
    };
  }
  function open(entry: CollectionEntry, background = false) {
    if (entry.kind === "Folder") onExpand?.(entry.path, true);
    void openListed(entry, app, background);
  }
  const entries = (items: CollectionEntry[], nested = false): ReactNode => {
    const visible =
      folder || nested
        ? collectionEntries(items, search, order, onDisk)
        : items;
    if (!visible.length)
      return nested ? null : (
        <p className={line}>No matching files or folders.</p>
      );
    const names = new Map<string, number>();
    for (const { name } of visible) names.set(name, (names.get(name) ?? 0) + 1);
    return (
      <ul
        className={folder ? contents : tree}
        aria-label={folder ? "Folder contents" : undefined}
      >
        {visible.map((entry) => {
          const children = !folder && expanded.get(entry.path);
          const Icon =
            entry.kind === "File" ? FileText : children ? FolderOpen : Folder;
          return (
            <li key={entry.path}>
              <div className={row}>
                {children && (
                  <button
                    className={collapse}
                    type="button"
                    aria-label={`Collapse ${entry.name}`}
                    onClick={() => onExpand?.(entry.path, false)}
                  >
                    <ChevronDown aria-hidden="true" />
                  </button>
                )}
                <button
                  className={entryButton}
                  type="button"
                  title={onDisk ? entry.path : entry.name}
                  onClick={() => open(entry)}
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1) open(entry, true);
                  }}
                  {...fileMenu(entry)}
                >
                  <Icon aria-hidden="true" />
                  <span>{entry.name}</span>
                  {folder && <ChevronRight aria-hidden="true" />}
                  {onDisk && (names.get(entry.name) ?? 0) > 1 && (
                    <span className={location}>{entry.path}</span>
                  )}
                </button>
              </div>
              {children && children.length > 0 && entries(children, true)}
            </li>
          );
        })}
      </ul>
    );
  };
  return (
    <>
      {entries(items)}
      {menu && (
        <Menu
          name="File actions"
          placement={{ point: menu.point }}
          entries={[
            { name: "Open", disabled: false, run: () => open(menu.entry) },
            ...(converts
              ? [
                  {
                    name: "Convert to database…",
                    disabled: false,
                    run: () =>
                      app.tell("convertPgn", { path: menu.entry.path }),
                  },
                ]
              : []),
          ]}
          onClose={(reason) => {
            setMenu(undefined);
            if (reason === "dismiss")
              menu.trigger.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}

function SortCollection({
  order,
  onChange,
}: {
  order: string;
  onChange: (order: string) => void;
}) {
  return (
    <select
      aria-label="Sort files"
      value={order}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">Original order</option>
      <option value="ascending">Name A–Z</option>
      <option value="descending">Name Z–A</option>
    </select>
  );
}

type PageProps = { app: PageApp; active?: boolean };

export function FilesPage({
  app,
  active = true,
  renderFiles,
}: PageProps & FileOptions) {
  const [order, setOrder] = useState("");
  const snapshot = () => kept;
  const { fileCollection, selectionError, folderEntries } =
    useSyncExternalStore(subscribe, snapshot, snapshot);
  const [opened, setOpened] = useState(() => new Set<string>());
  function expand(path: string, open: boolean) {
    setOpened((before) => {
      const next = new Set(before);
      if (open) next.add(path);
      else next.delete(path);
      return next;
    });
  }
  const expanded = new Map<string, CollectionEntry[]>();
  for (const path of opened) {
    const children = folderEntries.get(path);
    if (children) expanded.set(path, children);
  }
  const [recovering, setRecovering] = useState(false);
  useEffect(() => {
    if (active) void loadCollection();
  }, [active]);
  const visible =
    fileCollection?.type === "Ready"
      ? collectionEntries(fileCollection.entries, "", order)
      : [];
  const files = visible.filter((entry) => entry.kind === "File");
  const folders = visible.filter((entry) => entry.kind === "Folder");
  const status = (
    <>
      {selectionError && (
        <p className={`${line} ${refusal}`} role="status">
          {selectionError}
        </p>
      )}
      {fileCollection?.type === "Unavailable" && (
        <div className={recovery}>
          <p className={`${line} ${refusal}`} role="status">
            {fileCollection.message}
          </p>
          {fileCollection.recoverable && (
            <button
              className={button}
              type="button"
              disabled={recovering}
              onClick={async () => {
                setRecovering(true);
                await loadCollection("RecoverFileCollection");
                setRecovering(false);
              }}
            >
              Recover file list
            </button>
          )}
        </div>
      )}
    </>
  );
  const sort = visible.length > 1 && (
    <SortCollection order={order} onChange={setOrder} />
  );
  const content = (
    <section
      className={`${browser} ${collection}`}
      aria-label="Files and folders"
    >
      {status}
      <FileGroup label="PGN files" count={files.length} tools={sort}>
        <Collection items={files} app={app} order={order} />
      </FileGroup>
      <FileGroup
        label="Folders"
        count={folders.length}
        tools={!files.length && sort}
      >
        <Collection
          items={folders}
          expanded={expanded}
          onExpand={expand}
          app={app}
          order={order}
        />
      </FileGroup>
    </section>
  );
  return renderFiles
    ? renderFiles({
        open: () =>
          void openPgnPath("Folder", app, null, (path) => expand(path, true)),
        create: () => void openPgnPath("New", app),
        busy: recovering || fileCollection === null,
        ready: fileCollection?.type === "Ready" && !selectionError,
        count: files.length + folders.length,
        content,
      })
    : content;
}

type DeleteChoice = {
  version: string;
  row: GameRow;
};

export function PgnDocument({
  app,
  active = true,
  documentPath: path,
  selectBeforeOpen = false,
}: PageProps & { documentPath: string; selectBeforeOpen?: boolean }) {
  const answered = use(Answered);
  // A path tells the player nothing where files are not on their disk.
  const onDisk = answered("PickPgnPath");
  const tab = documents.get(path);
  const snapshot = () => tab?.selection;
  const foreground = useRef(0);
  const selected = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [gameView, setGameView] = useState(firstView);
  const [search, setSearch] = useState("");
  const [order, setOrder] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deletion, setDeletion] = useState<DeleteChoice | "pending" | null>(
    null,
  );
  const [message, setMessage] = useState<string>();
  const [previewHidden, hidePreview] = useState(false);
  const [done, setDone] = useState("");
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(""), 1800);
    return () => window.clearTimeout(timer);
  }, [done]);
  useLayoutEffect(() => {
    if (!tab) return;
    documents.set(path, tab);
    tab.views++;
    return () => {
      if (--tab.views > 0) return;
      documents.delete(path);
      if (lastDocument === tab) lastDocument = undefined;
    };
  }, [path, tab]);
  useLayoutEffect(() => {
    if (active) lastDocument = tab;
  }, [active, tab]);
  const file = selected?.kind === "File" ? selected.file : undefined;
  const rows = file?.rows;
  const { search: words, result, sort, descending } = gameView;
  const matches = useMemo(
    () => gamesInView(rows ?? [], { search: words, result, sort, descending }),
    [rows, words, result, sort, descending],
  );
  const version = file?.version;
  const columns = useGameColumns();
  const chosen = useChosenGames({
    columns,
    path,
    version,
    matches,
    query: gameView,
    report: ({ done = "", failure }) => {
      setDone(done);
      setMessage(failure);
    },
    created: (path) => app.tell("databaseWritten", { path }),
  });
  if (!tab || !selected) return null;
  const countSelected = chosen.selection?.numbers.size ?? 0;
  const folder = selected.kind === "Folder" ? selected.children : undefined;
  const historyFile =
    file ??
    (tab.entry.kind === "File" && selected.kind === "Unreadable"
      ? tab.entry
      : null);
  const open = async (number: number, background?: boolean) => {
    setMessage(undefined);
    const request = background ? undefined : ++foreground.current;
    try {
      if (
        !(await openGame(
          path,
          number,
          (opened) => {
            app.openOnBoard(
              request !== undefined && request !== foreground.current
                ? { ...opened, background: true }
                : opened,
            );
          },
          background,
        ))
      )
        await readFileAgain(path);
    } catch (error) {
      setMessage(errorText(error));
    }
  };
  const confirmDelete = async (choice: DeleteChoice) => {
    setDeletion("pending");
    setMessage(undefined);
    try {
      const { answer } = await ask({
        type: "DeletePgnGame",
        path,
        number: choice.row.number,
        version: choice.version,
      });
      if (answer.type === "Refusal") throw new Error(answer.message);
      app.tell("deletedGame", { path, number: choice.row.number });
      for (const changed of answer.tabs) app.tell("gameFileChanged", changed);
      await readFileAgain(path);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setDeletion(null);
    }
  };
  return (
    <section className={`${documentPage} ${browser}`} aria-label="Selection">
      <div
        role="toolbar"
        aria-label={tab.entry.kind === "Folder" ? "Folder" : "PGN file"}
        className={bar}
      >
        <h1 className={title} title={onDisk ? path : tab.entry.name}>
          {tab.entry.name}
        </h1>
        {file && (
          <span className={total}>
            {file.rows.length} {file.rows.length === 1 ? "game" : "games"}
          </span>
        )}
        {folder && (
          <span className={total}>
            {folder.length} {folder.length === 1 ? "item" : "items"}
          </span>
        )}
        <span className={divider} />
        {file && file.rows.length > 0 && (
          <>
            <GameFilters
              matches={matches}
              query={gameView}
              onChange={setGameView}
              onOpen={(number) => void open(number)}
            />
            <ChosenGameActions chosen={chosen} />
            <span className={divider} />
          </>
        )}
        {folder && onDisk && (
          <button
            className={trigger}
            type="button"
            title="Create a PGN in this folder"
            onClick={() => void openPgnPath("New", app, path)}
          >
            <FilePlus2 aria-hidden="true" />
            New PGN…
          </button>
        )}
        {selected.kind !== "Opening" && (
          <button
            type="button"
            className={trigger}
            title={folder ? "Refresh folder" : "Reload games from disk"}
            onClick={() => {
              setMessage(undefined);
              void readFileAgain(path);
            }}
          >
            <RefreshCw aria-hidden="true" />
            Refresh
          </button>
        )}
        {historyFile && (
          <button
            type="button"
            className={trigger}
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(!historyOpen)}
          >
            <History aria-hidden="true" />
            Earlier states
          </button>
        )}
        {file && answered("ImportDatabase") && (
          <button
            type="button"
            className={trigger}
            onClick={() => app.tell("convertPgn", { path })}
          >
            <Database aria-hidden="true" />
            Convert to database…
          </button>
        )}
        {file && (
          <>
            <span role="status">
              {done || (countSelected > 0 && `${countSelected} selected`)}
            </span>
            <GamePages
              matches={matches}
              query={gameView}
              onChange={setGameView}
            />
            <ColumnChooser columns={columns} />
            <button
              type="button"
              className={trigger}
              aria-label="Show preview"
              title={previewHidden ? "Show preview" : "Hide preview"}
              aria-pressed={!previewHidden}
              onClick={() => hidePreview(!previewHidden)}
            >
              <PanelRight aria-hidden="true" />
            </button>
          </>
        )}
      </div>
      {onDisk && <p className={`${pathText} ${fullPath}`}>{path}</p>}
      {selected.kind === "Opening" && (
        <p className={line} role="status">
          Opening…
        </p>
      )}
      {selected.kind === "Unreadable" && (
        <p className={`${line} ${refusal}`} role="status">
          {selected.message}
        </p>
      )}
      {message && (
        <p className={`${line} ${refusal}`} role="status">
          {message}
        </p>
      )}
      {historyOpen && historyFile && (
        <EarlierStates
          active={active}
          file={historyFile}
          onRestored={readFileAgain}
        />
      )}
      {folder &&
        (folder.length === 0 ? (
          <p className={line}>No PGN files or folders here.</p>
        ) : (
          <>
            <div className={collectionTools}>
              <div className={searchField}>
                <Search aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Search files"
                  placeholder="Search files and folders"
                  spellCheck={false}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              <SortCollection order={order} onChange={setOrder} />
            </div>
            <Collection
              items={folder}
              app={app}
              folder
              search={search}
              order={order}
            />
          </>
        ))}
      {file && (
        <>
          {file.problems > 0 && (
            <p className={line} role="status">
              {file.problems === 1
                ? "1 game has a problem."
                : `${file.problems} games have a problem.`}
            </p>
          )}
          <GameList
            path={path}
            version={version}
            previewHidden={previewHidden}
            hidePreview={hidePreview}
            chosen={chosen}
            columns={columns}
            openDatabase={(path, title) =>
              app.tell("openDatabase", { path, title, background: false })
            }
            selectBeforeOpen={selectBeforeOpen}
            empty={file.rows.length === 0}
            matches={matches}
            query={gameView}
            onChange={setGameView}
            onOpen={(number, background) => void open(number, background)}
            deleting={deletion === "pending"}
            onDelete={
              version === undefined || !answered("DeletePgnGame")
                ? undefined
                : (row) => setDeletion({ version, row })
            }
          />
        </>
      )}
      {deletion && deletion !== "pending" && (
        <FileConfirmation
          active={active}
          question={`Delete game ${deletion.row.number} (${deletion.row.white} - ${deletion.row.black}) from ${path}?`}
          action="Delete"
          onCancel={() => setDeletion(null)}
          onConfirm={() => void confirmDelete(deletion)}
        />
      )}
    </section>
  );
}
