import { ArrowRight } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
  App,
  BoardPlace,
  FileOptions,
  Game,
  ImportPlace,
  Notices,
  PageApp,
} from "../../component";
import styles from "../../controls/CollectionPage.module.css";
import documentStyles from "../../controls/DocumentPage.module.css";
import { firstPage } from "../../controls/gameQuery";
import { PgnProgress } from "../../controls/PgnProgress";
import type { CollectionCard } from "../../generated/CollectionCard";
import type { CollectionTag } from "../../generated/CollectionTag";
import type { ComparisonGame } from "../../generated/ComparisonGame";
import type { DatabaseComparisonQuery } from "../../generated/DatabaseComparisonQuery";
import type { DatabaseContinuation } from "../../generated/DatabaseContinuation";
import type { DatabaseEntry } from "../../generated/DatabaseEntry";
import type { DatabaseImport } from "../../generated/DatabaseImport";
import type { DatabaseMember } from "../../generated/DatabaseMember";
import type { DatabasePositionGame } from "../../generated/DatabasePositionGame";
import type { DatabasePositionQuery } from "../../generated/DatabasePositionQuery";
import type { DatabaseVariation } from "../../generated/DatabaseVariation";
import type { DesktopRequest } from "../../generated/DesktopRequest";
import type { GameOrigin } from "../../generated/GameOrigin";
import type { OpeningLine } from "../../generated/OpeningLine";
import type { Side } from "../../generated/Side";
import type { TagEdit } from "../../generated/TagEdit";
import { ask, errorText } from "../../ipc";
import { ChessBaseImport, type Choice } from "./ChessBaseImport";
import { DatabaseBar, DatabaseGames, pageSize } from "./DatabaseGames";
import page from "./DatabasesPage.module.css";
import { activeFilters } from "./FilterGames";
import {
  blankCard,
  type CardChange,
  type Cards,
  displayName,
  groupCollections,
  isRepertoireForBoth,
  Library,
} from "./Library";
import { RepertoireTraining } from "./RepertoireTraining";

const { refresh: pageRefresh } = page;
const { document: documentPage, title, total } = documentStyles;
const { button, line, refusal } = styles;

const {
  archive: archiveForm,
  members: memberList,
  actions,
  primary,
  progress,
  report,
} = page;

type Selection = { path: string } & (
  | { kind: "Checking" }
  | { kind: "Converting" }
  | { kind: "Count"; games: number }
  | {
      kind: "Damaged";
      games: number;
      problems: number;
      firstProblem: string;
    }
  | { kind: "Failed"; message: string }
);

type Archive = {
  source: string;
  members: DatabaseMember[];
  choice?: DatabaseMember;
};
/** An import that leaves the player on the Import page, so it has to say where it went. */
export type LatestImport = { place: ImportPlace; name: string } & (
  | { kind: "Importing"; destination: string }
  | ({ kind: "Saved" } & Omit<DatabaseImport, "entries">)
  | { kind: "Failed"; message: string }
);
type Kept = {
  versions: ReadonlyMap<string, number>;
  entries: DatabaseEntry[] | null;
  cardsLoaded: boolean;
  cards: Cards;
  tags: CollectionTag[];
  message: string | null;
  /** The database that was removed last, until the next action. */
  removed: { path: string; name: string } | null;
  selected: Selection | null;
  error: { source: "Import" | "Page"; message: string } | null;
  activity: "Ready" | "Busy" | { source: string; destination: string };
  /** What became of the latest import on the Import page. */
  latest: LatestImport | null;
  /** The repertoire that another page asked to train, until its page takes it. */
  toTrain: Notices["trainRepertoire"] | null;
};

let kept: Kept = {
  versions: new Map(),
  entries: null,
  cardsLoaded: false,
  cards: {},
  tags: [],
  message: null,
  removed: null,
  selected: null,
  error: null,
  activity: "Ready",
  latest: null,
  toTrain: null,
};
const listeners = new Set<() => void>();

function keep(change: Partial<Kept>) {
  kept = { ...kept, ...change };
  for (const notify of listeners) notify();
}

export function databaseWritten(path: string) {
  const versions = new Map(kept.versions);
  versions.set(path, (versions.get(path) ?? 0) + 1);
  keep({ versions });
  if (!kept.entries?.some((entry) => entry.path === path)) loadDatabases();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

function run(action: () => Promise<void>, refresh = false) {
  if (kept.activity !== "Ready") return;
  // Rereading the list on return must preserve the saved path of a failed import.
  const importError = kept.error?.source === "Import" ? kept.error : null;
  keep({
    activity: "Busy",
    error: importError,
    message: refresh ? kept.message : null,
    removed: refresh ? kept.removed : null,
  });
  void action()
    .catch((cause: unknown) => {
      if (kept.error?.source !== "Import") {
        keep({ error: { source: "Page", message: errorText(cause) } });
      }
    })
    .finally(() => keep({ activity: "Ready" }));
}

export function openCollection(app: PageApp, path: string, background = false) {
  const name =
    kept.cards[path]?.title ||
    kept.entries?.find((e) => e.path === path)?.name ||
    path;
  // Without a wish for the background, the frame decides where the document opens.
  app.openDocument(
    path,
    name.replace(/\.zobrist$/i, ""),
    background || undefined,
  );
}

async function readLists() {
  const { entries } = await ask({ type: "ListDatabases" });
  try {
    const { cards, tags } = await ask({ type: "LibraryCards" });
    keep({ entries, cards, tags, cardsLoaded: true });
  } catch (error) {
    keep({ cardsLoaded: false });
    throw error;
  }
}

/** Another page read the lists itself, so this store may not know the collection yet. */
export function openDatabase(
  { path, title, background }: Notices["openDatabase"],
  app: PageApp,
) {
  const open = () => app.openDocument(path, title, background);
  if (kept.entries?.some((entry) => entry.path === path)) open();
  else
    void readLists().then(open, (cause: unknown) =>
      keep({ error: { source: "Page", message: errorText(cause) } }),
    );
}

export function trainRepertoire(toTrain: Notices["trainRepertoire"]) {
  keep({ toTrain });
}

export function convertPgn(path: string, app: PageApp) {
  app.showPage();
  if (kept.activity !== "Ready") return;
  run(() =>
    save({ type: "ImportDatabase", source: path }, app, { source: path }),
  );
}

export async function saveCard(path: string, card: CollectionCard) {
  if (!kept.cardsLoaded)
    throw new Error("Reopen Files to load the database settings.");
  if (kept.activity !== "Ready")
    throw new Error("Files is busy. Please retry.");
  keep({ activity: "Busy" });
  try {
    const answer = await ask({ type: "SaveCollectionCard", path, card });
    keep({ cards: answer.cards });
  } finally {
    keep({ activity: "Ready" });
  }
}

let lastChange: Promise<unknown> = Promise.resolve();

/** Saves one change after another, each to the card that the one before it left. */
function changeCard(path: string, change: CardChange) {
  const saved = lastChange.then(() =>
    saveCard(path, change(kept.cards[path] ?? blankCard)),
  );
  lastChange = saved.catch(() => undefined);
  return saved;
}

async function editTags(edit: TagEdit) {
  if (kept.activity !== "Ready")
    throw new Error("Files is busy. Please retry.");
  // A refused tag name must not stay on the page after the next tag edit.
  keep({
    activity: "Busy",
    error: kept.error?.source === "Import" ? kept.error : null,
  });
  try {
    keep({ tags: (await ask({ type: "EditCollectionTags", edit })).tags });
  } finally {
    keep({ activity: "Ready" });
  }
}

export function loadDatabases() {
  run(readLists, true);
}

/** Rust registered a new collection without the player leaving the current games. */
export function databaseCreated(app: App) {
  loadDatabases();
  app.tell("libraryChanged", undefined);
}

export function useDatabases(load = true, aliases = true) {
  const state = useSyncExternalStore(subscribe, () => kept);
  useEffect(() => {
    if (load) loadDatabases();
  }, [load]);
  return useMemo(() => {
    if (!aliases || !state.entries) return state;
    const labels = new Map<string, number>();
    const entries = state.entries.map((entry) => {
      const name = state.cards[entry.path]?.title || entry.name;
      const label = name.replace(/\.zobrist$/i, "");
      labels.set(label, (labels.get(label) ?? 0) + 1);
      return { ...entry, name };
    });
    return {
      ...state,
      entries: entries.map((entry) =>
        (labels.get(entry.name.replace(/\.zobrist$/i, "")) ?? 0) > 1
          ? { ...entry, name: entry.path }
          : entry,
      ),
    };
  }, [state, aliases]);
}

type PositionMatch = {
  ply: number;
  expectedFen: string;
  continuation?: DatabaseContinuation;
};
async function openCopy(path: string, number: number, match?: PositionMatch) {
  const { answer } = await ask({
    type: "OpenDatabaseGame",
    path,
    number,
    ...match,
  });
  if (answer.type === "Refusal") {
    const reason =
      answer.reason === "noSuchGame"
        ? `The database has no game numbered ${number}.`
        : `Game ${number} could not be opened from ${path}.`;
    throw new Error(answer.system ? `${reason} ${answer.system}` : reason);
  }
  return { ...answer, databaseTarget: { path, number, ...match } };
}

export async function openPositionGame(
  query: DatabasePositionQuery | DatabaseComparisonQuery,
  matches: { rows: DatabasePositionGame[] | ComparisonGame[]; total: number },
  fen: string,
  { path, number, ply, expectedFen }: GameOrigin & PositionMatch,
) {
  const { total } = matches;
  const index = matches.rows.findIndex((row) =>
    "origins" in row
      ? row.origins.some(
          (origin) => origin.path === path && origin.number === number,
        )
      : row.number === number,
  );
  const selected = matches.rows[index];
  if (!selected) throw new Error("Select a game in the current results.");
  function match(
    firstPly: number,
    target: PositionMatch = { ply: firstPly, expectedFen: fen },
  ): PositionMatch {
    if (!("path" in query) || !query.san) return target;
    return { ...target, continuation: { fen, ply: firstPly, san: query.san } };
  }
  const opened = await openCopy(
    path,
    number,
    match(selected.ply, { ply, expectedFen }),
  );
  let cached = { page: query.page, rows: matches.rows };
  return {
    ...opened,
    sequence: {
      position: (query.page - 1) * pageSize + index + 1,
      total,
      async open(target: number) {
        const page = Math.ceil(target / pageSize);
        if (page !== cached.page) {
          const { answer } =
            "paths" in query
              ? await ask({
                  type: "CompareDatabasePosition",
                  ...query,
                  page,
                  positionFen: fen,
                })
              : await ask({
                  type: "SearchDatabasePosition",
                  ...query,
                  page,
                  positionFen: fen,
                });
          if (answer.type === "Refused") throw new Error(answer.reason);
          if (answer.total !== total)
            throw new Error("The results changed. Reopen the position search.");
          cached = { page, rows: answer.rows };
        }
        const row = cached.rows[(target - 1) % pageSize];
        const origin =
          row &&
          ("origins" in row ? row.origins[0] : { path, number: row.number });
        if (!row || !origin)
          throw new Error("The game is no longer in these results.");
        return openCopy(origin.path, origin.number, match(row.ply));
      },
    },
  };
}

export async function addDatabaseVariation(
  line: DatabaseVariation,
  board: BoardPlace,
  draw: Game["draw"],
) {
  const { answer } = await ask({ type: "AddDatabaseVariation", ...line });
  switch (answer.type) {
    case "Added":
      draw(answer.picture, board);
      return;
    case "Present":
      return "Already in notation.";
    case "Refused":
      return "Variation no longer available.";
  }
}

export async function openDatabaseGame(
  path: string,
  number: number,
  query = firstPage,
  position = number,
  count?: number,
  match?: PositionMatch,
) {
  const total = count ?? (await ask({ type: "InspectDatabase", path })).games;
  if (total === null)
    throw new Error("The database is being converted. Try again later.");
  const opened = await openCopy(path, number, match);
  return {
    ...opened,
    sequence: {
      position,
      total,
      async open(target: number) {
        if (
          query.sort === "Number" &&
          !query.descending &&
          activeFilters(query).length === 0
        )
          return openCopy(path, target);
        const page = Math.ceil(target / pageSize);
        const result = await ask({
          type: "ListDatabaseGames",
          path,
          query: { ...query, page },
        });
        const row = result.rows[(target - 1) % pageSize];
        if (!row || result.total !== total)
          throw new Error("The database changed. Reopen it in Files.");
        return openCopy(path, row.number);
      },
    },
  };
}

/** A new board with these moves, which stands at their end. */
export async function openOpeningLine(
  { text, plies }: OpeningLine,
  bottomSide: Side,
) {
  const { opened } = await ask({ type: "OpenPgnText", text });
  if (!opened) throw new Error("The line could not be read.");
  const { game } = opened;
  const place = Array<number>(plies).fill(0);
  const { picture } = await ask({ type: "GoTo", game, place });
  return { game, picture: picture ?? opened.picture, bottomSide };
}

export function DatabasesPage({
  app,
  active,
  repertoire = false,
  renderFiles,
}: FileOptions & {
  app: PageApp;
  active: boolean;
}) {
  const state = useDatabases(active, false);
  const { error, activity, cards, tags, message, removed } = state;
  const entries = state.cardsLoaded ? state.entries : null;
  const { tell } = app;
  useEffect(() => {
    if (active && entries) tell("libraryChanged", undefined);
  }, [active, entries, tell]);
  const busy = activity !== "Ready";
  const [chessBase, setChessBase] = useState<Choice>();
  const [archive, setArchive] = useState<Archive | null>(null);
  const [training, train] = useState<Notices["trainRepertoire"]>();
  const { toTrain } = state;
  useEffect(() => {
    if (!repertoire || !toTrain) return;
    train(toTrain);
    keep({ toTrain: null });
  }, [repertoire, toTrain]);

  function compose(sources: string[], name?: string, backup = false) {
    run(async () => {
      const { path: destination } = await ask({
        type: "PickNewDatabasePath",
        backup,
        ...(name && { name }),
      });
      if (!destination) return;
      keep({
        error: null,
        message: backup ? "Saving backup…" : "Creating database…",
      });
      try {
        const { entries, path, games } = await ask({
          type: "ComposeDatabase",
          sources,
          destination,
          backup,
        });
        if (entries) {
          keep({
            entries,
            selected: { kind: "Count", path, games },
            message: null,
          });
          openCollection(app, path);
        } else keep({ message: `Backup saved to ${path}` });
      } catch (cause) {
        keep({
          message: null,
          error: { source: "Import", message: errorText(cause) },
        });
      }
    });
  }

  function add() {
    run(async () => {
      const { file } = await ask({ type: "PickCollectionFile" });
      if (!file) return;
      const source = file.path;
      if (file.kind === "Pgn") {
        app.tell("openPgn", { path: source });
        return;
      }
      if (file.kind === "Zobrist") {
        const { entries } = await ask({ type: "AddDatabase", path: source });
        keep({ entries });
        openCollection(app, source);
        return;
      }
      if (file.kind === "ChessBase") {
        const { path: destination } = await ask({
          type: "PickNewDatabasePath",
        });
        if (destination) setChessBase({ source, destination, sample: false });
        return;
      }
      if (file.kind === "Zip") {
        let members: DatabaseMember[];
        try {
          ({ members } = await ask({
            type: "ListDatabaseMembers",
            path: source,
          }));
        } catch (cause) {
          keep({ error: { source: "Page", message: errorText(cause) } });
          return;
        }
        if (members.length > 1) {
          setArchive({ source, members });
          return;
        }
        const member = members[0];
        return save(
          { type: "ImportDatabase", source, ...(member && { member }) },
          app,
        );
      }
      return save({ type: "ImportDatabase", source }, app);
    });
  }

  function remove(path: string) {
    const entry = entries?.find((entry) => entry.path === path);
    if (!entry) return;
    const name = displayName(entry, cards[path] ?? blankCard);
    run(async () => {
      const { entries } = await ask({ type: "RemoveDatabase", path });
      keep({
        entries,
        ...(kept.selected?.path === path ? { selected: null } : {}),
        error: null,
        removed: { path, name },
      });
      app.closeDocument(path);
    });
  }

  function restore(path: string) {
    run(async () => {
      const { entries } = await ask({ type: "AddDatabase", path });
      keep({ entries, error: null });
    });
  }

  const importing = typeof activity === "object" ? activity : null;
  const picker = archive && (
    <form
      className={archiveForm}
      onSubmit={(event) => {
        event.preventDefault();
        const member = archive.choice;
        if (member)
          run(() =>
            save(
              { type: "ImportDatabase", source: archive.source, member },
              app,
              {},
              () => setArchive(null),
            ),
          );
      }}
    >
      <fieldset disabled={busy}>
        <legend>Choose a PGN to import</legend>
        <p>{archive.source}</p>
        <MemberChoice
          members={archive.members}
          choice={archive.choice}
          choose={(choice) => setArchive({ ...archive, choice })}
        />
        {error && (
          <p className={refusal} role="alert">
            {error.message}
          </p>
        )}
        <div className={actions}>
          <button
            type="submit"
            className={`${button} ${primary}`}
            disabled={!archive.choice}
          >
            Continue…
          </button>
          <button
            type="button"
            className={button}
            onClick={() => setArchive(null)}
          >
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
  const listing = groupCollections(entries ?? [], cards, repertoire);
  const visibleError =
    listing.repertoire && error?.source === "Import" ? null : error;
  const status = (
    <>
      {chessBase && (
        <ChessBaseImport
          choice={chessBase}
          onDismiss={() => setChessBase(undefined)}
          onImported={({ entries, path, games }) => {
            keep({
              entries,
              selected: { kind: "Count", path, games },
              error: null,
              message: null,
            });
            openCollection(app, path, true);
          }}
        />
      )}
      {!listing.repertoire && message && (
        <p className={progress} role="status">
          {message}
        </p>
      )}
      {!listing.repertoire && removed && (
        <div className={progress} role="status">
          <span>
            Removed {removed.name} from Files. The file stays in place.
          </span>
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => restore(removed.path)}
          >
            Undo
          </button>
        </div>
      )}
      {!listing.repertoire && importing && (
        <div className={progress} role="status">
          <span title={importing.source}>{importing.source}</span>
          <ArrowRight aria-label="to" />
          <span title={importing.destination}>{importing.destination}</span>
          <PgnProgress destination={importing.destination} />
        </div>
      )}
      {visibleError && (
        <p className={refusal} role="status">
          {visibleError.message}
        </p>
      )}
    </>
  );
  const content =
    entries && entries.length > 0 ? (
      <Library
        listing={listing}
        entries={entries}
        versions={state.versions}
        cards={cards}
        tags={tags}
        busy={busy}
        inspect={(path, background) => openCollection(app, path, background)}
        change={(path, change) => {
          void changeCard(path, change)
            .then(() => {
              // The player may have left Files before the save finished.
              tell("libraryChanged", undefined);
              const title =
                kept.cards[path]?.title ||
                entries.find((entry) => entry.path === path)?.name;
              if (title)
                app.renameDocument(path, title.replace(/\.zobrist$/i, ""));
            })
            .catch((cause) =>
              keep({
                error: { source: "Page", message: errorText(cause) },
              }),
            );
        }}
        editTags={(edit) => {
          void editTags(edit)
            // The player may have left Files before the save finished.
            .then(() => tell("libraryChanged", undefined))
            .catch((cause) =>
              keep({ error: { source: "Page", message: errorText(cause) } }),
            );
        }}
        remove={remove}
        compose={compose}
        train={(path) => train({ path, games: [] })}
      />
    ) : null;
  const trained =
    listing.repertoire && entries?.find(({ path }) => path === training?.path);
  if (training && trained) {
    const card = cards[trained.path] ?? blankCard;
    return (
      <RepertoireTraining
        key={`${trained.path} ${training.games}`}
        path={trained.path}
        games={training.games}
        name={displayName(trained, card)}
        bothColors={isRepertoireForBoth(card)}
        close={() => train(undefined)}
      />
    );
  }
  return renderFiles
    ? renderFiles({
        open: add,
        create: () => compose([]),
        busy,
        ready: !!entries && !visibleError,
        count: listing.count,
        picker,
        status,
        content,
      })
    : picker || (
        <>
          {status}
          {content}
        </>
      );
}

type PgnSource = Omit<
  Extract<DesktopRequest, { type: "ImportDatabase" }>,
  "destination"
>;
type ImportSource =
  | PgnSource
  | Omit<
      Extract<DesktopRequest, { type: "ImportLichessStudy" }>,
      "destination"
    >;

/** The PGN files of a ZIP file, one of which becomes a database. */
export function MemberChoice({
  members,
  choice,
  choose,
}: {
  members: DatabaseMember[];
  choice: DatabaseMember | undefined;
  choose: (member: DatabaseMember) => void;
}) {
  return (
    <div className={memberList}>
      {members.map((member) => (
        <label key={member.name}>
          <input
            type="radio"
            name="member"
            value={member.name}
            checked={choice === member}
            onChange={() => choose(member)}
          />
          <bdi>{member.name}</bdi>
        </label>
      ))}
    </div>
  );
}

/** Saves the games in the library, or where the player wants them. The name is a suggestion. */
export function importGames(
  place: ImportPlace,
  name: string,
  request: ImportSource,
  { choosePlace }: { choosePlace: boolean },
) {
  run(async () => {
    try {
      const { path: destination } = await ask({
        type: choosePlace ? "PickNewDatabasePath" : "PlaceNewDatabase",
        name,
      });
      if (!destination) return;
      keep({
        activity: { source: name, destination },
        error: null,
        latest: { kind: "Importing", place, name, destination },
      });
      const { entries, ...saved } = await ask({ ...request, destination });
      keep({
        entries,
        selected: imported(saved),
        latest: { kind: "Saved", place, name, ...saved },
      });
    } catch (cause) {
      keep({
        latest: { kind: "Failed", place, name, message: errorText(cause) },
      });
    }
  });
}

function imported({
  path,
  games,
  problems,
  firstProblem,
}: Omit<DatabaseImport, "entries">): Selection {
  return firstProblem === null
    ? { kind: "Count", path, games }
    : { kind: "Damaged", path, games, problems, firstProblem };
}

/** The name of the file that holds the games, for the database that they become. */
export function databaseName(file: string) {
  return (file.split(/[\\/]/).pop() ?? file).replace(
    /\.(pgn(\.zst)?|zip)$/i,
    "",
  );
}

async function save(
  request: PgnSource,
  app: PageApp,
  /** What names the suggested database: a PGN file or a title. */
  suggestion: { source?: string; name?: string } = {},
  onStart?: () => void,
) {
  const { path: destination } = await ask({
    type: "PickNewDatabasePath",
    ...suggestion,
  });
  if (!destination) return;
  onStart?.();
  const origin = request.member
    ? `${request.source} › ${request.member.name}`
    : request.source;
  keep({ activity: { source: origin, destination }, error: null });
  try {
    const { entries, ...saved } = await ask({ ...request, destination });
    keep({ entries, selected: imported(saved) });
    openCollection(app, saved.path);
  } catch (cause) {
    keep({ error: { source: "Import", message: errorText(cause) } });
  }
}

/** Counts the games, and asks again while Rust converts the file of the collection. */
export function followCollection(
  path: string,
  receive: (selection: Selection) => void,
) {
  let active = true;
  let timer: ReturnType<typeof setTimeout>;
  async function read() {
    let selection: Selection;
    try {
      const { games } = await ask({ type: "InspectDatabase", path });
      selection =
        games === null
          ? { kind: "Converting", path }
          : { kind: "Count", path, games };
    } catch (cause) {
      selection = { kind: "Failed", path, message: errorText(cause) };
    }
    if (!active) return;
    receive(selection);
    if (selection.kind === "Converting") timer = setTimeout(read, 500);
  }
  void read();
  return () => {
    active = false;
    clearTimeout(timer);
  };
}

export function DatabaseDocument({
  path,
  app,
  selectBeforeOpen = false,
}: {
  path: string;
  app: PageApp;
  selectBeforeOpen?: boolean;
}) {
  const {
    entries,
    cards,
    activity,
    selected: latest,
    versions,
  } = useDatabases(false, false);
  const [selection, setSelection] = useState<Selection>({
    kind: "Checking",
    path,
  });
  const [manual, checkAgain] = useState(0);
  const refresh = manual + (versions.get(path) ?? 0);
  const [failure, setFailure] = useState("");
  const [opening, setOpening] = useState(false);
  const entry = entries?.find((e) => e.path === path);
  const busy = activity !== "Ready" || opening;
  useEffect(() => {
    return followCollection(path, setSelection);
  }, [path, refresh]);
  const selected =
    latest?.path === path &&
    latest.kind === "Damaged" &&
    selection.kind === "Count"
      ? { ...latest, games: selection.games }
      : selection;
  if (!entry)
    return (
      <div className={documentPage}>
        <p role="status" className={refusal}>
          This database is no longer in Files.
        </p>
      </div>
    );
  async function show(open: () => Promise<Parameters<App["openOnBoard"]>[0]>) {
    if (opening) return;
    setOpening(true);
    setFailure("");
    try {
      app.openOnBoard(await open());
    } catch (cause) {
      setFailure(errorText(cause));
    } finally {
      setOpening(false);
    }
  }
  const heading = (
    <>
      <h2 className={title}>
        <button
          type="button"
          className={pageRefresh}
          title={entry.path}
          disabled={busy}
          onClick={() => checkAgain((value) => value + 1)}
        >
          {cards[entry.path]?.title || entry.name}
        </button>
      </h2>
      {"games" in selected && (
        <span className={total}>
          {selected.games.toLocaleString("en")}{" "}
          {selected.games === 1 ? "game" : "games"}
        </span>
      )}
    </>
  );
  const notices = (
    <>
      {failure && (
        <p role="alert" className={refusal}>
          {failure}
        </p>
      )}
      {selected.kind === "Damaged" && (
        <div role="status" className={report}>
          <p>
            {selected.problems}{" "}
            {selected.problems === 1 ? "problem" : "problems"} during the import
          </p>
          <p>{selected.firstProblem}</p>
        </div>
      )}
      {selected.kind === "Checking" && (
        <p className={line} role="status">
          Checking database…
        </p>
      )}
      {selected.kind === "Converting" && (
        <p className={line} role="status">
          Zobrist is converting this database to its new file format. That
          happens once and takes a few minutes for a large one. The games appear
          here when it is done.
        </p>
      )}
      {selected.kind === "Failed" && (
        <p className={refusal} role="status">
          {selected.message}
        </p>
      )}
    </>
  );
  return (
    <section className={documentPage} aria-label="Selected database">
      {"games" in selected ? (
        <DatabaseGames
          heading={heading}
          selectBeforeOpen={selectBeforeOpen}
          key={entry.path}
          path={entry.path}
          refresh={refresh}
          card={cards[entry.path] ?? blankCard}
          saveCard={(card) => saveCard(entry.path, card)}
          created={() => databaseCreated(app)}
          openDatabase={(path, title) =>
            openDatabase({ path, title, background: false }, app)
          }
          train={(games) =>
            app.tell("trainRepertoire", { path: entry.path, games })
          }
          busy={busy}
          open={(number, query, position, total, background = false) =>
            show(async () => ({
              ...(await openDatabaseGame(path, number, query, position, total)),
              background,
            }))
          }
          openLine={(line, side) => show(() => openOpeningLine(line, side))}
        >
          {notices}
        </DatabaseGames>
      ) : (
        <>
          <DatabaseBar>{heading}</DatabaseBar>
          {notices}
        </>
      )}
    </section>
  );
}
