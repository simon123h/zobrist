import { ArrowLeft, ChevronRight, FolderOpen, Link2, X } from "lucide-react";
import {
  Suspense,
  use,
  useActionState,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BoardSettingsForm } from "../board/BoardSettings";
import { openSetup } from "../board/positionSetup";
import {
  type Change,
  openTab,
  pastedText,
  type Tab,
  type TabKey,
  tabName,
} from "../board/tabs";
import {
  Answered,
  type Component,
  type FileOptions,
  type ImportChoice,
  type PageApp,
  Site,
} from "../component";
import type { PageName } from "../components/list";
import formStyles from "../controls/CollectionPage.module.css";
import { StartGame, Today } from "../controls/FilesStart";
import { opensGameInBackground } from "../controls/GameRows";
import { IconButton } from "../controls/IconButton";
import { ask, errorText } from "../ipc";
import { Feedback } from "./Feedback";
import { FilesToolbar, type Panel } from "./FilesToolbar";
import { ImportPage } from "./ImportPage";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { LibrarySettings } from "./LibrarySettings";
import styles from "./PageArea.module.css";
import { SettingsCategories } from "./SettingsCategories";
import { SidebarSettings } from "./SidebarSettings";
import { TablebaseSettings } from "./TablebaseSettings";
import { ThemeSettings } from "./Theme";

const { overview, start, groups, empty, panel, dismiss } = styles;
const {
  area,
  back,
  heading,
  versionLine,
  about,
  gameLink,
  pasteForm,
  home,
  linkForm,
  boards,
  boardNumber,
  unsaved,
} = styles;
const { toolbar, button, line, refusal } = formStyles;

const version = ask({ type: "Version" });
// The request can fail before a page that shows the version is open to handle it.
version.catch(() => {});

function VersionLine() {
  return <p className={versionLine}>zobrist {use(version).version}</p>;
}

function Settings({
  onAccountChange,
  onTablebaseFilesChange,
}: {
  onAccountChange: () => void;
  onTablebaseFilesChange: () => void;
}) {
  const answered = use(Answered);
  const controls = {
    "Board appearance": <BoardSettingsForm />,
    Theme: <ThemeSettings />,
    Sidebar: <SidebarSettings />,
    "Keyboard shortcuts": <KeyboardShortcuts />,
    ...(answered("LocalLibrary") && {
      "Local library": <LibrarySettings onAccountChange={onAccountChange} />,
    }),
    ...(answered("TablebaseFiles") && {
      "Endgame tablebases": (
        <TablebaseSettings onChange={onTablebaseFilesChange} />
      ),
    }),
    ...use(Site)?.settings,
    About: (
      <section className={about} aria-label="About">
        <h2>About</h2>
        <Suspense>
          <VersionLine />
        </Suspense>
      </section>
    ),
  };

  return <SettingsCategories controls={controls} />;
}

/** A component with a page, and the handle that the frame made for it. */
export type Listed = {
  component: Extract<Component, { page: object }> & { name: PageName };
  app: PageApp;
};

/** The files themselves, or one part of the Import page. */
export type FilesRequest = "Overview" | ImportChoice;

type Props = {
  page: PageName;
  onAccountChange?: () => void;
  onTablebaseFilesChange?: () => void;
  active?: boolean;
  column?: 1 | 3 | undefined;
  stacked?: boolean;
  tabKey?: TabKey | undefined;
  onBack?: (() => void) | undefined;
  onActivate?: (() => void) | undefined;
  documentPath?: string;
  tabs: readonly Tab[];
  /** The board to continue on Files. */
  lastBoard?: Tab | undefined;
  change: (change: Change) => void;
  pages: readonly Listed[];
  /** What Files shows as soon as it is in view. */
  filesRequest?: FilesRequest | undefined;
  onFilesShown?: (() => void) | undefined;
};

type FormProps = Pick<Props, "change"> & {
  visible: boolean;
  close: () => void;
};

// Returning to a hidden draft must not give an earlier submission focus again.
function useForeground(visible: boolean) {
  const foreground = useRef(false);
  useLayoutEffect(() => {
    if (!visible) return;
    return () => {
      foreground.current = false;
    };
  }, [visible]);
  return foreground;
}

function GameLinkForm({ change, close, visible }: FormProps) {
  const [link, setLink] = useState("");
  const foreground = useForeground(visible);
  const [reason, submit, pending] = useActionState(async () => {
    foreground.current = true;
    const { answer } = await ask({ type: "OpenGameLink", link });
    if (answer.type === "Refused") {
      return answer.reason;
    }
    change({
      type: "openTab",
      game: answer.game,
      picture: answer.picture,
      background: !foreground.current,
    });
    if (foreground.current) close();
    return undefined;
  }, undefined);

  return (
    <section className={linkForm} aria-label="Lichess">
      <h2>Lichess</h2>
      <form className={toolbar} action={submit}>
        <Link2 aria-hidden="true" />
        <input
          className={gameLink}
          type="text"
          inputMode="url"
          ref={focusField}
          aria-label="Lichess game link"
          placeholder="Paste a Lichess game link"
          autoComplete="off"
          spellCheck={false}
          value={link}
          onChange={(event) => setLink(event.target.value)}
          disabled={pending}
        />
        <button type="submit" className={button} disabled={pending}>
          Open game link
        </button>
      </form>
      {(pending || reason !== undefined) && (
        <p className={pending ? line : `${line} ${refusal}`} role="status">
          {pending ? "Opening game…" : reason}
        </p>
      )}
    </section>
  );
}

export function PasteForm({ change, close, visible }: FormProps) {
  const [text, setText] = useState("");
  const foreground = useForeground(visible);
  const [reason, submit, pending] = useActionState(async () => {
    foreground.current = true;
    const answer = await ask({ type: "OpenPgnText", text }).catch(errorText);
    if (typeof answer === "string") return answer;
    const { opened, further } = answer;
    if (opened === null) return "This text holds no game.";
    change({
      type: "openTab",
      game: opened.game,
      picture: opened.picture,
      openingProblem: opened.problem,
      pasted: pastedText(text, further),
      background: !foreground.current,
    });
    if (foreground.current) close();
    return undefined;
  }, undefined);

  return (
    <form action={submit} className={pasteForm}>
      <textarea
        aria-label="PGN text"
        placeholder="Paste the game in PGN format"
        spellCheck={false}
        ref={focusField}
        value={text}
        disabled={pending}
        onChange={(event) => setText(event.target.value)}
      />
      {reason !== undefined && (
        <p className={`${line} ${refusal}`} role="alert">
          {reason}
        </p>
      )}
      <div className={toolbar}>
        <button type="submit" className={button} disabled={pending}>
          Open as new game
        </button>
        <button
          type="button"
          className={button}
          disabled={pending}
          onClick={close}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function focusField(field: HTMLElement | null) {
  field?.focus();
}

/** Stands in for the databases of the web app, which has no page for them yet. */
function NoDatabases({ renderFiles }: FileOptions) {
  return renderFiles?.({
    open: () => {},
    create: () => {},
    busy: false,
    ready: true,
    count: 0,
    content: null,
  });
}

function FilesOverview({
  change,
  tabs,
  lastBoard,
  pages,
  active,
  filesRequest,
  onFilesShown,
}: Pick<
  Props,
  "change" | "tabs" | "lastBoard" | "pages" | "filesRequest" | "onFilesShown"
> & {
  active: boolean;
}) {
  const [current, show] = useState<Panel>();
  const [importing, setImporting] = useState(false);
  const [source, setSource] = useState<ImportChoice>({
    place: "Lichess",
    part: "Studies",
  });
  // The sidebar and other pages ask before Files is in view.
  useLayoutEffect(() => {
    if (!active || !filesRequest) return;
    if (filesRequest !== "Overview") setSource(filesRequest);
    setImporting(filesRequest !== "Overview");
    onFilesShown?.();
  }, [active, filesRequest, onFilesShown]);
  const databases = pages.find(
    ({ component }) => component.name === "Databases",
  );
  const files = pages.find(({ component }) => component.name === "Files");
  if (!files) return null;
  const Databases = databases?.component.page.view ?? NoDatabases;
  const Files = files.component.page.view;
  const close = () => show(undefined);
  const setup = async () => {
    const { game, picture } = await openTab(change);
    await openSetup(game, picture.fen, change);
  };

  return (
    <Databases
      active={active}
      app={databases?.app ?? files.app}
      renderFiles={(database) => (
        <Files
          active={active}
          app={files.app}
          renderFiles={(pgn) => (
            <>
              {active && !database.picker && (
                <FilesToolbar
                  databases={database}
                  pgn={pgn}
                  show={show}
                  setup={setup}
                  importing={importing}
                  setImporting={setImporting}
                />
              )}
              {importing && !database.picker && (
                <ImportPage
                  pages={pages}
                  active={active}
                  chosen={source}
                  choose={setSource}
                />
              )}
              <div className={overview} hidden={importing && !database.picker}>
                {database.picker}
                <div hidden={!!database.picker}>
                  {current && (
                    <div className={panel}>
                      {current === "paste" ? (
                        <PasteForm
                          change={change}
                          close={close}
                          visible={active && !database.picker}
                        />
                      ) : (
                        <>
                          <button
                            type="button"
                            className={dismiss}
                            aria-label="Close panel"
                            onClick={close}
                          >
                            <X aria-hidden="true" />
                          </button>
                          {current === "link" ? (
                            <GameLinkForm
                              change={change}
                              close={close}
                              visible={active && !database.picker}
                            />
                          ) : (
                            <RecentBoards
                              pages={pages}
                              tabs={tabs}
                              change={change}
                            />
                          )}
                        </>
                      )}
                    </div>
                  )}
                  {database.status}
                  <Start
                    change={change}
                    board={lastBoard}
                    pages={pages}
                    active={active && !importing && !database.picker}
                  />
                  {database.content}
                  <div className={groups}>{pgn.content}</div>
                  {!database.count &&
                    !pgn.count &&
                    !pgn.busy &&
                    database.ready &&
                    pgn.ready && (
                      <div className="emptyState">
                        <FolderOpen aria-hidden="true" />
                        <h2>Open a file to get started</h2>
                        <p>
                          Open a PGN or a database, or drop a PGN anywhere in
                          this window.
                        </p>
                        <div>
                          <button
                            type="button"
                            className="actionButton mainButton"
                            disabled={database.busy}
                            onClick={database.open}
                          >
                            Open a file…
                          </button>
                          <button
                            type="button"
                            className="actionButton"
                            disabled={database.busy}
                            onClick={database.create}
                          >
                            Create a database…
                          </button>
                        </div>
                      </div>
                    )}
                </div>
              </div>
            </>
          )}
        />
      )}
    />
  );
}

const emptyBoard = {
  fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  bottomSide: "white",
  lastMove: null,
} as const;

function Start({
  change,
  board,
  pages,
  active,
}: Pick<Props, "change" | "pages"> & {
  board: Tab | undefined;
  active: boolean;
}) {
  const other = pages.find(({ component }) => component.startGame);
  const OtherGame = other?.component.startGame;
  const empty = (
    <StartGame
      name="New game"
      active={active}
      position={emptyBoard}
      title="Start a new game"
      details={["No game is open."]}
      action="Start"
      run={() => void openTab(change)}
    />
  );
  return (
    <div className={start}>
      {board ? (
        <StartGame
          name="Continue"
          active={active}
          position={{
            fen: board.picture.fen,
            bottomSide: board.bottomSide,
            lastMove: board.picture.lastMove,
          }}
          title={tabName(board.picture)}
          details={[
            "Where you stopped",
            [
              board.picture.opening?.name,
              `Move ${board.picture.fen.split(" ")[5]}`,
            ]
              .filter(Boolean)
              .join(", "),
            ...(board.picture.unsaved ? ["Not saved yet"] : []),
          ]}
          action="Continue"
          run={() => change({ type: "showTab", game: board.game })}
        />
      ) : other && OtherGame ? (
        <OtherGame app={other.app} active={active} otherwise={empty} />
      ) : (
        empty
      )}
      {pages.some(({ component }) => component.today) && (
        <Today>
          {pages.map(
            ({ component: { name, today: Line }, app }) =>
              Line && <Line key={name} app={app} active={active} />,
          )}
        </Today>
      )}
    </div>
  );
}

function RecentBoards({
  change,
  tabs,
  pages,
}: Pick<Props, "change" | "tabs" | "pages">) {
  const onDisk = use(Answered)("PickPgnPath");
  return (
    <div className={home}>
      {tabs.length > 0 && (
        <div>
          <section className={boards} aria-label="Open boards">
            <h2>Open boards</h2>
            <ol>
              {tabs.map(({ game, picture }, index) => (
                <li key={game}>
                  <button
                    type="button"
                    onClick={() => change({ type: "showTab", game })}
                  >
                    <span className={boardNumber}>{index + 1}</span>
                    <div>
                      <span>{tabName(picture)}</span>
                      {picture.unsaved && (
                        <span className={unsaved}>Unsaved</span>
                      )}
                      <small>
                        {picture.file && onDisk
                          ? `${picture.file.path} · #${picture.file.number}`
                          : picture.turn === "white"
                            ? "White to move"
                            : "Black to move"}
                      </small>
                    </div>
                    <ChevronRight aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
      {pages.map(
        ({ component: { name, home: Home }, app }) =>
          Home && <Home key={name} app={app} />,
      )}
    </div>
  );
}

export function PageArea({
  page,
  filesRequest,
  onFilesShown,
  onAccountChange,
  onTablebaseFilesChange,
  change: dispatch,
  pages: available,
  tabs,
  lastBoard,
  active = true,
  column,
  stacked,
  tabKey,
  onBack,
  onActivate,
  documentPath,
}: Props) {
  const site = use(Site);
  const side =
    column &&
    (stacked
      ? column === 1
        ? "top"
        : "bottom"
      : column === 1
        ? "left"
        : "right");
  const pageId = tabKey && "page" in tabKey ? tabKey.page : undefined;
  const listId = tabKey && "document" in tabKey ? tabKey.document : undefined;
  const target = useMemo(
    () =>
      pageId !== undefined
        ? { page: pageId }
        : listId !== undefined
          ? { document: listId }
          : undefined,
    [pageId, listId],
  );
  const change = useCallback(
    (action: Change) =>
      dispatch(
        target && (action.type === "openTab" || action.type === "openDocument")
          ? { ...action, target }
          : action,
      ),
    [dispatch, target],
  );
  const pages = useMemo(() => {
    if (!target) return available;
    const localPages = available.map(
      ({ component, app }): Listed => ({
        component,
        app: {
          ...app,
          tell: (notice, detail) => {
            // The collection picker can hand a PGN to Files after the original click.
            if (notice === "openPgn" && detail && "path" in detail) {
              for (const local of localPages)
                local.component.page.openPgn?.(detail.path, local.app);
              return;
            }
            app.tell(notice, detail);
          },
          openDocument: (path, title, background = false) =>
            change({
              type: "openDocument",
              document: { path, title, page: component.name },
              background,
            }),
          openOnBoard: (opened) => change({ type: "openTab", ...opened }),
        },
      }),
    );
    return localPages;
  }, [available, change, target]);
  const library = page === "Home";
  const repertoire = page === "Opening repertoire";
  const shown = pages.find(
    ({ component }) => component.name === (repertoire ? "Databases" : page),
  );

  return (
    <main
      className={area}
      data-document={documentPath}
      data-section={documentPath ? undefined : page}
      data-files={library || undefined}
      hidden={!active}
      aria-label={side && `${side[0]?.toUpperCase()}${side.slice(1)} pane`}
      data-pane={side}
      onPointerDownCapture={onActivate}
      onClickCapture={(event) => {
        if (onActivate && !opensGameInBackground(event)) onActivate();
      }}
      onFocusCapture={onActivate}
      data-focused={column && !onActivate ? "true" : undefined}
    >
      {onBack && (
        <div className={back}>
          <IconButton name="Back" icon={ArrowLeft} onClick={onBack} />
        </div>
      )}
      {!documentPath && <h1 className={heading}>{library ? "Files" : page}</h1>}
      {library ? (
        <FilesOverview
          change={change}
          pages={pages}
          tabs={tabs}
          lastBoard={lastBoard}
          active={active}
          filesRequest={filesRequest}
          onFilesShown={onFilesShown}
        />
      ) : page === "Settings" ? (
        <Settings
          onAccountChange={() => onAccountChange?.()}
          onTablebaseFilesChange={() => onTablebaseFilesChange?.()}
        />
      ) : page === "Feedback" ? (
        (site?.pages.Feedback ?? <Feedback version={version} />)
      ) : repertoire && shown ? (
        <shown.component.page.view
          app={{
            ...shown.app,
            openDocument: (path, title, background = false) =>
              change({
                type: "openDocument",
                document: { page: "Databases", path, title },
                background,
              }),
          }}
          repertoire
          renderFiles={({ status, content, ready, busy, count }) => (
            <div className={overview}>
              {status}
              {ready && !busy && !count && (
                <p className={empty}>
                  In Files, open the menu next to a database. Under Use as,
                  choose White repertoire, Black repertoire or Repertoire for
                  both colours.
                </p>
              )}
              <div className={groups}>{content}</div>
            </div>
          )}
        />
      ) : (
        shown && (
          <shown.component.page.view
            app={
              documentPath
                ? {
                    ...shown.app,
                    openOnBoard: (opened) =>
                      change({
                        ...opened,
                        type: "openTab",
                        fromDocument: documentPath,
                        background: opened.background || !active,
                      }),
                  }
                : shown.app
            }
            active={active && (!documentPath || !onActivate)}
            selectBeforeOpen={!!tabKey}
            {...(documentPath ? { documentPath } : {})}
          />
        )
      )}
    </main>
  );
}
