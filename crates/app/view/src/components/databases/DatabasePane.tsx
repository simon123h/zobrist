import {
  BookOpen,
  ChevronLeft,
  Columns2,
  Database,
  List,
  TriangleAlert,
} from "lucide-react";
import {
  use,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Answered,
  type App,
  BoardIdentity,
  type DatabaseControls,
  FaceIdentity,
  type Game,
} from "../../component";
import { CloudButton, isPlanned } from "../../controls/CloudCatalog";
import { ContinuationTable } from "../../controls/ContinuationTable";
import type { MenuEntries } from "../../controls/Menu";
import { ToolbarButton } from "../../controls/ToolbarButton";
import type { DatabasePositionAnswer } from "../../generated/DatabasePositionAnswer";
import type { DatabasePositionQuery } from "../../generated/DatabasePositionQuery";
import type { ExplorerDatabase } from "../../generated/ExplorerDatabase";
import type { MoveSquares } from "../../generated/MoveSquares";
import { errorText } from "../../ipc";
import { CloudPane } from "./CloudPane";
import { Comparison, MatchingGames } from "./Comparison";
import { pageSize } from "./DatabaseGames";
import styles from "./DatabasePane.module.css";
import {
  addDatabaseVariation,
  loadDatabases,
  openPositionGame,
  useDatabases,
} from "./DatabasesPage";
import { ExplorerPane } from "./ExplorerPane";
import { isRepertoireFor } from "./Library";
import { LineCheck } from "./LineCheck";
import { MovesAndGames } from "./MovesAndGames";
import {
  cloudAt,
  cloudDestination,
  cloudMessages,
  cloudSession,
  explorerAt,
  explorerSources,
  pickCloud,
  positionSearch,
  type Years,
} from "./positionSearch";
import { YearFilter } from "./YearFilter";

const { title } = styles;
const { panel, heading, tabs, content, message, refusal, paging } = styles;
const { gamesArea } = styles;
type Tab = "Moves" | "Games";

/** The tiles that the Cloud button opened. A tile of a copied layout is not one of them. */
const cloudPanels = new WeakSet<object>();

export function DatabaseTools({
  comparisonTarget,
  showComparison,
  closeComparison: closeTile,
  addReference,
  references,
}: DatabaseControls) {
  const answered = use(Answered);
  const { entries, error } = useDatabases(false);
  // A tile changes its source without drawing these tools, so the Cloud menu draws them when it opens.
  const [, setOpened] = useState(0);
  const target = comparisonTarget && positionSearch(comparisonTarget);
  const comparing = useSyncExternalStore(
    target?.subscribe ?? idle,
    target?.comparing ?? inactive,
  );
  const closeComparison = comparing ? closeTile : undefined;
  const cloudPanel = references?.find(
    ({ tile }) => cloudPanels.has(tile) || !answered("SearchDatabasePosition"),
  );
  const cloud = cloudPanel && positionSearch(cloudPanel.tile);
  // The panel can turn into a comparison and back.
  const showsCloud =
    useSyncExternalStore(
      cloud?.subscribe ?? idle,
      cloud?.remote ?? inactive,
    ) === "Cloud";
  const board = use(BoardIdentity);
  const session = useSyncExternalStore(
    cloudSession.subscribe,
    cloudSession.current,
  );
  const scope = useSyncExternalStore(
    cloud?.subscribe ?? idle,
    cloud?.cloud ?? inactive,
  );
  const collections = session.type === "Connected" ? session.collections : [];
  const destination = cloudDestination(board);
  const mustChoose =
    !showsCloud &&
    !destination &&
    collections.some((entry) => !isPlanned(entry));
  const cloudFull = !cloudPanel && !addReference;
  function openCloud(show: (view: ReturnType<typeof positionSearch>) => void) {
    cloudPanel?.reveal();
    const target = cloudPanel?.tile ?? addReference?.();
    if (!target) return;
    cloudPanels.add(target);
    show(positionSearch(target));
  }
  const lichessPanel = (source: ExplorerDatabase) =>
    references?.find(({ tile }) => positionSearch(tile).explorer() === source);
  const otherEntries: MenuEntries = answered("LookupExplorer")
    ? [
        { separator: "explorer" },
        ...explorerSources.map((source) => ({
          name: `Lichess ${source}`,
          disabled: !addReference && !lichessPanel(source),
          run: () => {
            const open = lichessPanel(source);
            if (open) return open.reveal();
            const target = addReference?.();
            if (target) positionSearch(target).setExplorer(source);
          },
        })),
      ]
    : [];
  const cloudEntries: MenuEntries = collections.length
    ? collections.map((entry) => ({
        name: entry.name,
        checked:
          entry.id === (showsCloud ? scope?.collection : destination?.id),
        disabled: isPlanned(entry) || cloudFull,
        run: () => {
          pickCloud(board, entry.id);
          openCloud((view) => view.setCloud(entry.id));
        },
      }))
    : [
        {
          name:
            session.type === "Refused"
              ? cloudMessages[session.refusal]
              : session.type === "Connected"
                ? "No Zobrist Cloud collections are available"
                : "Connecting to Zobrist Cloud…",
          disabled: true,
          run: () => {},
        },
      ];
  return (
    <>
      {answered("CompareDatabasePosition") && (
        <ToolbarButton
          icon={Database}
          label={closeComparison ? "Close comparison" : "Compare"}
          title={
            closeComparison
              ? "Close database comparison"
              : "Compare databases at this position"
          }
          active={Boolean(closeComparison)}
          run={closeComparison ?? showComparison}
          optionsLabel="Database options"
          onOpen={loadDatabases}
          entries={[
            {
              name: "Choose comparison sources…",
              disabled: !showComparison,
              run: () => {
                const target = showComparison?.();
                if (target) positionSearch(target).requestSources(true);
              },
            },
            { separator: "references" },
            ...(entries?.length
              ? entries.map(({ name, path }) => ({
                  name:
                    entries.some(
                      (other) => other.name === name && other.path !== path,
                    ) ||
                    explorerSources.some(
                      (source) =>
                        `Lichess ${source}` === name.replace(/\.zobrist$/i, ""),
                    )
                      ? path
                      : name.replace(/\.zobrist$/i, ""),
                  disabled: !addReference,
                  run: () => {
                    const target = addReference?.();
                    if (!target) return;
                    const view = positionSearch(target);
                    view.compare(undefined);
                    view.select(path);
                  },
                }))
              : [
                  {
                    name:
                      error?.message ??
                      (entries
                        ? "Add a database in Files"
                        : "Loading databases…"),
                    disabled: true,
                    run: () => {},
                  },
                ]),
          ]}
        />
      )}
      <CloudButton
        active={showsCloud}
        disabled={cloudFull}
        onClick={() => {
          if (cloudPanel && showsCloud) cloudPanel.close();
          else openCloud((view) => view.startCloud(board));
        }}
        split={{
          title: showsCloud
            ? "Close Zobrist Cloud"
            : destination
              ? `Search this position in ${destination.name}`
              : mustChoose
                ? "Choose a Zobrist Cloud collection to search"
                : session.type === "Idle" || session.type === "Connecting"
                  ? "Connect to Zobrist Cloud and search this position"
                  : "Zobrist Cloud",
          entries: [...cloudEntries, ...otherEntries],
          onOpen: () => {
            setOpened((count) => count + 1);
            // Listing the grants sends no position.
            if (cloudSession.current().type === "Idle") cloudSession.connect();
          },
          opensMenu: mustChoose,
        }}
      />
    </>
  );
}

const idle = () => () => {};
const inactive = () => undefined;

export function RepertoireHints({
  game,
  onMoves,
}: {
  game: Game;
  onMoves: (moves: MoveSquares[]) => void;
}) {
  const { entries, cards, versions, error } = useDatabases(true, false);
  const search = positionSearch(use(BoardIdentity));
  const { revision, turn } = game.picture;
  const paths = (entries ?? [])
    .filter(({ path }) => isRepertoireFor(turn, cards[path]))
    .map(({ path }) => path);
  const query = { game: game.id, revision, paths };
  const key = JSON.stringify([query, paths.map((path) => versions.get(path))]);
  const [unavailable, setUnavailable] = useState(false);
  useLayoutEffect(() => {
    setUnavailable(false);
    if (!paths.length) return;
    const cancel = search.repertoire(query, ({ moves, unavailable }) => {
      onMoves(moves);
      setUnavailable(unavailable);
    });
    return () => {
      cancel();
      onMoves([]);
    };
  }, [search, key, onMoves]);
  if (!unavailable && error?.source !== "Page") return null;
  const message = "Some repertoire databases are unavailable.";
  return (
    <span role="status" title={message} aria-label={message}>
      <TriangleAlert size={14} aria-hidden="true" />
    </span>
  );
}

export function DatabasePane({ game, app }: { game: Game; app: App }) {
  const view = positionSearch(use(FaceIdentity));
  const source = useSyncExternalStore(view.subscribe, view.remote);
  const cloudOnly = !use(Answered)("SearchDatabasePosition");
  useEffect(() => {
    // The tile starts at the list of collections, which sends no position.
    if (cloudOnly && source !== "Cloud") view.setCloud();
  }, [cloudOnly, source, view]);
  if (cloudOnly && source !== "Cloud") return null;
  if (source === "Cloud") return <CloudPane game={game} app={app} />;
  if (source)
    return <ExplorerPane key={source} game={game} app={app} source={source} />;
  return <LocalPane game={game} app={app} />;
}

function LocalPane({ game, app }: { game: Game; app: App }) {
  const { entries, error, versions } = useDatabases();
  const face = use(FaceIdentity);
  const {
    search,
    checkLine,
    select,
    selected,
    subscribe,
    compare,
    comparing,
    previousComparison,
    moveAt,
    years,
    filterYears,
  } = positionSearch(face);
  const range = useSyncExternalStore(subscribe, years);
  const paths = useSyncExternalStore(subscribe, comparing);
  const path = useSyncExternalStore(subscribe, selected);
  const previous = useSyncExternalStore(subscribe, previousComparison);
  const move = useSyncExternalStore(subscribe, () =>
    moveAt(game.id, game.picture.revision),
  );
  const [chosenTab, setTab] = useState<Tab>();
  const source = entries?.find((entry) => entry.path === path) ?? entries?.[0];
  useEffect(() => {
    if (entries) select(source?.path);
  }, [entries, select, source]);
  if (paths) {
    if (chosenTab) setTab(undefined);
    return (
      <Comparison
        game={game}
        app={app}
        entries={entries ?? []}
        paths={paths}
        reference={source?.path ?? ""}
        selection={move}
      />
    );
  }
  if (!entries || !source) {
    return (
      <section className={panel} aria-label="Databases">
        <div className={heading}>
          <strong className={title}>Database</strong>
        </div>
        <p className={error ? refusal : message} role="status">
          {error?.message ??
            (entries
              ? "Add a database or import a PGN in Files."
              : "Loading databases…")}
        </p>
      </section>
    );
  }
  const {
    id,
    picture: { revision },
  } = game;
  const san = move?.path === source.path ? move.san : null;
  const tab = chosenTab ?? (san ? "Games" : "Moves");
  return (
    <section className={panel} aria-label="Databases">
      <div className={heading}>
        <select
          aria-label="Reference database"
          value={source.path}
          title={source.path}
          onChange={(event) => select(event.target.value)}
        >
          {entries.map(({ path, name }) => (
            <option key={path} value={path} title={path}>
              {entries.some(
                (other) => other.name === name && other.path !== path,
              ) ||
              explorerSources.some(
                (source) =>
                  name.replace(/\.zobrist$/i, "") === `Lichess ${source}`,
              )
                ? path
                : name}
            </option>
          ))}
        </select>
        <div className={tabs}>
          {(["Moves", "Games"] as const).map((name) => (
            <button
              type="button"
              key={name}
              title={name}
              aria-label={name}
              aria-pressed={tab === name}
              onClick={() => setTab(name)}
            >
              {name === "Moves" ? (
                <List size={15} aria-hidden="true" />
              ) : (
                <BookOpen size={15} aria-hidden="true" />
              )}
              <span>{name}</span>
            </button>
          ))}
          <YearFilter
            range={range}
            apply={(next) => filterYears(next, [source.path])}
          />
          {previous &&
            (previous.some((key) => explorerAt(key) || cloudAt(key)) ||
              entries.some(({ path }) => previous.includes(path))) && (
              <button
                type="button"
                onClick={() => compare(previous)}
                aria-label="Back to comparison"
                title="Back to comparison"
              >
                <ChevronLeft size={15} aria-hidden="true" />
                <span>Back to Compare</span>
              </button>
            )}
          {!previous?.includes(source.path) && (
            <button
              type="button"
              onClick={() => compare([])}
              aria-label="Compare databases in this tile"
              title="Compare databases at this position"
            >
              <Columns2 size={15} aria-hidden="true" />
              <span>Compare</span>
            </button>
          )}
        </div>
      </div>
      <div
        className={content}
        data-list={tab === "Games"}
        data-split={tab === "Moves"}
      >
        {range.since === undefined && range.until === undefined && (
          <LineCheck
            key={JSON.stringify([
              id,
              revision,
              game.picture.editRevision,
              source.path,
              versions.get(source.path),
            ])}
            query={{
              game: id,
              revision,
              editRevision: game.picture.editRevision,
              path: source.path,
            }}
            source={
              entries.some(
                (other) =>
                  other.name === source.name && other.path !== source.path,
              )
                ? source.path
                : source.name
            }
            hasMove={game.picture.place.length > 0}
            check={checkLine}
          />
        )}
        <Results
          key={JSON.stringify([id, revision, source.path, range])}
          refresh={versions.get(source.path) ?? 0}
          position={{ game: id, revision, path: source.path, san, ...range }}
          game={game}
          search={search}
          tab={tab}
          showGames={() => setTab("Games")}
          onOpened={app.openOnBoard}
        />
      </div>
    </section>
  );
}

type Props = {
  refresh: number;
  position: Pick<DatabasePositionQuery, "game" | "revision" | "path" | "san"> &
    Years;
  game: Game;
  search: ReturnType<typeof positionSearch>["search"];
  tab: Tab;
  showGames: () => void;
  onOpened: App["openOnBoard"];
};

function Results({
  position,
  refresh,
  game,
  search,
  tab,
  showGames,
  onOpened,
}: Props) {
  const face = use(FaceIdentity);
  const [query, setQuery] = useState<DatabasePositionQuery>({
    ...position,
    page: 1,
  });
  const [answer, setAnswer] = useState<
    DatabasePositionAnswer | { type: "Pending" }
  >({ type: "Pending" });
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState("");

  useEffect(() => search(query, setAnswer), [query, search, refresh]);

  function select(san: string | null, page = 1) {
    setOpenError("");
    setAnswer({ type: "Pending" });
    setQuery({ ...position, san, page });
  }

  async function open(
    path: string,
    number: number,
    ply: number,
    background: boolean,
  ) {
    if (opening || answer.type !== "Matches") return;
    setOpening(true);
    setOpenError("");
    try {
      const opened = await openPositionGame(query, answer, game.picture.fen, {
        path,
        number,
        ply,
        expectedFen: game.picture.fen,
      });
      onOpened({ ...opened, source: face, background });
    } catch (error) {
      setOpenError(errorText(error));
    } finally {
      setOpening(false);
    }
  }

  if (answer.type === "Pending")
    return (
      <p className={message} role="status">
        Searching…
      </p>
    );
  if (answer.type === "Refused")
    return (
      <p className={refusal} role="alert">
        {answer.reason}{" "}
        <button type="button" onClick={() => select(query.san, query.page)}>
          Retry
        </button>
      </p>
    );
  if (answer.total === 0 && query.san === null) {
    return (
      <p className={message} role="status">
        No games match this position.
      </p>
    );
  }
  const { page, san } = query;
  const first = (page - 1) * pageSize + 1;
  const short = tab === "Moves";
  const { rows } = answer;
  const failure = openError && (
    <p className={refusal} role="alert">
      {openError}
    </p>
  );
  const games = (
    <>
      <div className={paging}>
        {san && (
          <button type="button" onClick={() => select(null)}>
            All games
          </button>
        )}
        <span>
          {san && `${san} · `}
          {rows.length < answer.total &&
            `${first}–${first + rows.length - 1} of `}
          {answer.total.toLocaleString("en")}{" "}
          {answer.total === 1 ? "game" : "games"}
        </span>
        {!short && (page > 1 || answer.total > pageSize) && (
          <>
            <button
              type="button"
              disabled={page === 1}
              onClick={() => select(san, page - 1)}
            >
              Previous
            </button>
            <button
              type="button"
              disabled={page * pageSize >= answer.total}
              onClick={() => select(san, page + 1)}
            >
              Next
            </button>
          </>
        )}
      </div>
      {!short && failure}
      <MatchingGames
        rows={rows.map((row) => ({
          row,
          origins: [{ path: query.path, number: row.number }],
          san: null,
          ply: row.ply,
        }))}
        busy={opening}
        open={open}
        insert={
          san
            ? (path, number, ply, moves) =>
                addDatabaseVariation(
                  {
                    game: query.game,
                    revision: query.revision,
                    path,
                    number,
                    continuation: { fen: game.picture.fen, ply, san },
                    moves,
                  },
                  game.picture,
                  game.draw,
                )
            : undefined
        }
      />
    </>
  );
  if (!short) return games;
  return (
    <>
      {failure}
      {answer.moves.length ? (
        <MovesAndGames
          moves={
            <ContinuationTable
              moves={answer.moves.map(({ play, ...move }) => ({
                ...move,
                play:
                  play &&
                  (() => {
                    void game
                      .edit({ type: "PlayMove", ...play })
                      .catch((error) => setOpenError(errorText(error)));
                  }),
              }))}
              showGames={(san) => {
                if (query.san !== san) select(san);
                showGames();
              }}
            />
          }
        >
          <div className={gamesArea}>{games}</div>
        </MovesAndGames>
      ) : (
        <>
          <p className={message}>All matching games end here.</p>
          <div className={gamesArea}>{games}</div>
        </>
      )}
    </>
  );
}
