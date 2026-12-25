import {
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Database,
  Eye,
  Maximize,
  X,
} from "lucide-react";
import {
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type App, FaceIdentity, type Game } from "../../component";
import { useBoardEntries } from "../../controls/GameActions";
import { GamePreview } from "../../controls/GamePreview";
import { GameLine } from "../../controls/GameRows";
import { firstPage } from "../../controls/gameQuery";
import { ReferenceGame, referenceResult } from "../../controls/ReferenceGame";
import type { ComparisonGame } from "../../generated/ComparisonGame";
import type { DatabaseComparisonAnswer } from "../../generated/DatabaseComparisonAnswer";
import type { DatabaseComparisonQuery } from "../../generated/DatabaseComparisonQuery";
import type { DatabaseEntry } from "../../generated/DatabaseEntry";
import { errorText } from "../../ipc";
import { CloudChoices } from "./CloudPane";
import styles from "./Comparison.module.css";
import { Choices } from "./DatabaseChoices";
import { DatabaseGames, pageSize } from "./DatabaseGames";
import {
  databaseCreated,
  openDatabaseGame,
  openOpeningLine,
  openPositionGame,
  saveCard,
  useDatabases,
} from "./DatabasesPage";
import { ExplorerComparison } from "./ExplorerComparison";
import { blankCard } from "./Library";
import {
  cloudAt,
  cloudSession,
  cloudSource,
  explorerAt,
  explorerKey,
  explorerSources,
  positionSearch,
} from "./positionSearch";
import { YearFilter } from "./YearFilter";

const {
  panel,
  matrix,
  results,
  toolbar,
  single,
  gameTools,
  list,
  actions,
  scroll,
  title,
  muted,
  count,
  share,
  bar,
  moveName,
  sources,
  games,
  players: playerButton,
  filter,
  alert,
  message,
  whole,
  boardOnly,
  pageButtons,
  heading,
  columnTitle,
} = styles;

type Props = {
  game: Game;
  app: App;
  entries: DatabaseEntry[];
  paths: string[];
  reference: string;
  selection: { path: string; san: string } | undefined;
};

const columns = ["Next", "Result", "Date", "Event", "Sources"] as const;
type Column = (typeof columns)[number];

export function Comparison({
  game,
  app,
  entries,
  paths,
  reference,
  selection: selectedMove,
}: Props) {
  const face = use(FaceIdentity);
  const {
    select,
    filterMove,
    compare,
    lookup,
    subscribe,
    ranges,
    filterYears,
    sourcesRequested,
    requestSources,
  } = positionSearch(face);
  const filters = useSyncExternalStore(subscribe, ranges);
  const requested = useSyncExternalStore(subscribe, sourcesRequested);
  const sourceButton = useRef<HTMLButtonElement>(null);
  const [percent, setPercent] = useState(true);
  const [differences, setDifferences] = useState(false);
  const { cards, activity, versions } = useDatabases(false);
  const [sorted, setSorted] = useState<string>();
  const [visible, setVisible] = useState<Column[]>([...columns]);
  const [detail, setDetail] = useState<string>();
  const [all, setAll] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const available = paths.filter(
    (path) =>
      explorerAt(path) ||
      cloudAt(path) ||
      entries.some((entry) => entry.path === path),
  );
  const selected = available.length
    ? available
    : [
        reference,
        ...entries
          .filter((entry) => entry.path !== reference)
          .map((entry) => entry.path),
      ]
        .filter(Boolean)
        .slice(0, 2);
  const mixed =
    !reference || selected.some((path) => explorerAt(path) || cloudAt(path));
  const selection =
    selectedMove && selected.includes(selectedMove.path)
      ? selectedMove
      : undefined;
  const collection = selected.find((path) => path === detail);
  const names = new Map(
    entries.map(({ path, name }) => [
      path,
      explorerSources.some(
        (source) => name.replace(/\.zobrist$/i, "") === `Lichess ${source}`,
      ) || entries.some((other) => other.name === name && other.path !== path)
        ? path
        : name.replace(/\.zobrist$/i, ""),
    ]),
  );
  for (const source of explorerSources)
    names.set(explorerKey(source), `Lichess ${source}`);
  useEffect(() => {
    if (paths.length !== selected.length || paths[0] !== selected[0])
      compare(selected);
    if (!collection && detail) {
      setDetail(undefined);
      setAll(false);
    }
  }, [paths, selected, compare, collection, detail]);
  const options = (
    <Choices
      trigger={sourceButton}
      label="Choose comparison sources"
      opener={
        <>
          <Database />
          <strong>Compare</strong>
          <span className={count}>{selected.length}</span>
          <ChevronDown />
        </>
      }
    >
      {Array.from([...names.keys(), cloudSource], (path) => {
        if (path === cloudSource)
          return (
            <CloudChoices
              key={path}
              app={app}
              selected={selected}
              compare={compare}
            />
          );
        const checked = selected.includes(path);
        return (
          <label
            key={path}
            title={explorerAt(path) ? "Send this position to Lichess" : path}
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={checked && selected.length === 1}
              onChange={() =>
                compare(
                  checked
                    ? selected.filter((other) => other !== path)
                    : [...selected, path],
                )
              }
            />
            <span>{names.get(path)}</span>
          </label>
        );
      })}
    </Choices>
  );
  // Named only after the source menu is built: CloudChoices lists collections there and follows the session.
  const connection = useSyncExternalStore(
    cloudSession.subscribe,
    cloudSession.current,
  );
  for (const path of selected) {
    const cloud = cloudAt(path);
    if (!cloud) continue;
    const granted =
      connection.type === "Connected"
        ? connection.collections.find(({ id }) => id === cloud)
        : undefined;
    names.set(path, granted ? `Cloud · ${granted.name}` : "Zobrist Cloud");
  }
  const editColumns = (
    <Choices label="Game columns" opener={<Columns3 />}>
      {columns.map((column) => (
        <label key={column}>
          <input
            type="checkbox"
            checked={visible.includes(column)}
            onChange={() =>
              setVisible(
                visible.includes(column)
                  ? visible.filter((value) => value !== column)
                  : [...visible, column],
              )
            }
          />
          {column}
        </label>
      ))}
    </Choices>
  );
  const sortedIndex = Math.max(0, selected.indexOf(sorted ?? ""));
  const sourceYears = Object.fromEntries(
    selected.map((path) => [path, filters.get(path) ?? {}]),
  );
  const first = sourceYears[selected[0] ?? ""] ?? {};
  const shared = Object.values(sourceYears).every(
    ({ since, until }) => since === first.since && until === first.until,
  )
    ? first
    : null;
  const positionKey = JSON.stringify([
    game.id,
    game.picture.revision,
    selected,
    sourceYears,
  ]);
  const [position, setPosition] = useState(positionKey);
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [picked, setPicked] = useState(false);
  const [answer, setAnswer] = useState<{
    key: string;
    value: DatabaseComparisonAnswer;
  }>();
  const [failure, setFailure] = useState("");
  const opening = useRef(false);
  const [busy, setBusy] = useState(false);
  if (position !== positionKey) {
    setPosition(positionKey);
    setPage(1);
    setPicked(false);
    setFailure("");
  }
  const full = !!collection || expanded;
  useLayoutEffect(() => {
    if (!requested) return;
    requestSources(false);
    sourceButton.current?.click();
  }, [requested, requestSources]);
  const source = collection ?? selection?.path ?? null;
  const san = collection ? null : (selection?.san ?? null);
  const query: DatabaseComparisonQuery = {
    game: game.id,
    revision: game.picture.revision,
    paths: selected,
    ...(shared ?? { sourceYears }),
    source,
    san,
    page,
  };
  const key = JSON.stringify([
    query,
    retry,
    selected.map((path) => versions.get(path)),
  ]);
  const current = answer?.key === key ? answer.value : undefined;
  const matches = current?.type === "Matches" ? current : undefined;
  useEffect(() => {
    if (all || mixed) return;
    return lookup(query, (value) => setAnswer({ key, value }));
  }, [key, lookup, all, mixed]);

  if (mixed)
    return (
      <ExplorerComparison
        game={game}
        app={app}
        names={names}
        selected={selected}
        options={options}
        versions={versions}
      />
    );

  function showSingle(path = source) {
    if (path) select(path);
    compare(undefined);
  }
  function choose(path?: string) {
    if (path || selection) select(path ?? selection?.path);
    setPage(1);
    setFailure("");
    setPicked(false);
    setDetail(path);
    setAll(false);
    setExpanded(false);
  }
  function filterGames(next?: { path: string; san: string }) {
    setPage(1);
    setFailure("");
    filterMove(
      next && { game: game.id, revision: game.picture.revision, ...next },
    );
    setPicked(!!next);
  }
  async function open(
    path: string,
    number: number,
    ply?: number,
    order = firstPage,
    position = number,
    total?: number,
    inBackground = false,
  ) {
    if (opening.current) return;
    opening.current = true;
    setBusy(true);
    setFailure("");
    try {
      const opened =
        !all && matches && ply !== undefined
          ? await openPositionGame(query, matches, game.picture.fen, {
              path,
              number,
              ply,
              expectedFen: game.picture.fen,
            })
          : await openDatabaseGame(
              path,
              number,
              order,
              position,
              total,
              ply === undefined
                ? undefined
                : { ply, expectedFen: game.picture.fen },
            );
      const background =
        document.activeElement?.matches(
          "input, textarea, [contenteditable=true]",
        ) ?? false;
      app.openOnBoard({
        ...opened,
        source: face,
        background: inBackground || background,
      });
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      opening.current = false;
      setBusy(false);
    }
  }
  const problem =
    current?.type === "Refused" ? (
      <p className={alert} role="alert">
        {current.reason}{" "}
        <button type="button" onClick={() => setRetry(retry + 1)}>
          Retry
        </button>
      </p>
    ) : null;
  const waiting = (
    <p className={message} role="status">
      Searching…
    </p>
  );
  const moves = matches?.moves ?? [];
  const totals = selected.map((_, index) =>
    moves.reduce((sum, move) => sum + (move.cells[index]?.games ?? 0), 0),
  );
  const difference = (move: (typeof moves)[number]) => {
    const left = totals[0],
      right = totals[1];
    if (!left || !right) return undefined;
    return (
      100 *
      ((move.cells[1]?.games ?? 0) / right - (move.cells[0]?.games ?? 0) / left)
    );
  };
  const showDelta = selected.length === 2 && differences;
  const deltaTitle =
    selected.length === 2
      ? `Move share in ${names.get(selected[1] ?? "")} minus ${names.get(selected[0] ?? "")}, in percentage points`
      : "";
  const ordered = moves.toSorted(
    (left, right) =>
      (showDelta
        ? Math.abs(difference(right) ?? 0) - Math.abs(difference(left) ?? 0)
        : 0) ||
      (right.cells[sortedIndex]?.games ?? 0) -
        (left.cells[sortedIndex]?.games ?? 0) ||
      left.san.localeCompare(right.san),
  );
  const total = matches?.total;
  const rows = matches?.rows ?? [];
  const filtered = !collection && selection;
  return (
    <section className={panel} aria-label="Database comparison">
      <div className={toolbar} data-full={full} data-picked={picked}>
        {options}
        {!full && (
          <div className={actions}>
            <button
              type="button"
              aria-label="Show percentages"
              title="Share of games with a next move"
              aria-pressed={percent}
              onClick={() => setPercent(true)}
            >
              %
            </button>
            <button
              type="button"
              aria-label="Show counts"
              title="Number of games"
              aria-pressed={!percent}
              onClick={() => setPercent(false)}
            >
              #
            </button>
            {selected.length === 2 && (
              <button
                type="button"
                aria-pressed={differences}
                aria-label="Compare move shares"
                title={deltaTitle}
                onClick={() => setDifferences(!differences)}
              >
                Δ
              </button>
            )}
            <button
              type="button"
              className={boardOnly}
              onClick={() => setExpanded(true)}
            >
              Games
            </button>
          </div>
        )}
        <div className={gameTools}>
          {full || picked ? (
            <button
              type="button"
              className={full ? title : boardOnly}
              aria-label="Back to comparison"
              title="Back to comparison"
              onClick={() => choose()}
            >
              <ChevronLeft />
              <span>Compare</span>
            </button>
          ) : null}
          {collection ? (
            <strong className={title} title={collection}>
              {names.get(collection)}
            </strong>
          ) : (
            <button
              type="button"
              className={title}
              onClick={() => setExpanded(!expanded)}
            >
              <BookOpen />
              Games
            </button>
          )}
          {!all && total !== undefined && (
            <span className={count} aria-live="polite">
              {total.toLocaleString("en")}
            </span>
          )}
          {filtered && (
            <button
              className={filter}
              type="button"
              aria-label="Clear move filter"
              title="Clear move filter"
              onClick={() => filterGames()}
            >
              <span>
                {names.get(filtered.path)} · {filtered.san}
              </span>
              <X />
            </button>
          )}
          {!filtered && !collection && (
            <span className={muted}>All sources</span>
          )}
          <div className={actions}>
            {collection && (
              <>
                <button
                  type="button"
                  aria-pressed={!all}
                  onClick={() => setAll(false)}
                >
                  Position
                </button>
                <button
                  type="button"
                  aria-pressed={all}
                  onClick={() => setAll(true)}
                >
                  All
                </button>
              </>
            )}
            {full && !all && editColumns}
            {!full && (
              <button
                type="button"
                aria-label="Expand games"
                title="Expand games"
                onClick={() => setExpanded(true)}
              >
                <Maximize />
              </button>
            )}
          </div>
        </div>

        {!all && (
          <YearFilter
            range={source ? (sourceYears[source] ?? {}) : shared}
            combined={!source && selected.length > 1}
            apply={(next) => filterYears(next, source ? [source] : selected)}
          />
        )}
        <button
          type="button"
          className={single}
          aria-label="Single database"
          title="Switch to single database"
          onClick={() => showSingle()}
        >
          <Database aria-hidden="true" />
          <span>Single</span>
        </button>
      </div>
      <div className={whole} data-full={full} data-picked={picked}>
        {!full && (
          <div className={matrix}>
            <div className={scroll}>
              {problem ??
                (!matches ? (
                  waiting
                ) : (
                  <table aria-label="Move comparison">
                    <thead>
                      <tr>
                        <th scope="col">Move</th>
                        {selected.map((path, index) => (
                          <th
                            key={path}
                            scope="col"
                            aria-sort={
                              !showDelta && index === sortedIndex
                                ? "descending"
                                : undefined
                            }
                          >
                            <div className={columnTitle}>
                              <button
                                type="button"
                                className={heading}
                                title={`Open in Single · ${path}`}
                                onClick={() => showSingle(path)}
                              >
                                {names.get(path)}
                              </button>
                              <button
                                type="button"
                                aria-label={`Show games from ${names.get(path)}`}
                                title={`Show games from ${names.get(path)}`}
                                onClick={() => choose(path)}
                              >
                                <BookOpen aria-hidden="true" />
                              </button>
                            </div>
                            <YearFilter
                              column={names.get(path) ?? path}
                              range={sourceYears[path] ?? {}}
                              apply={(next) => filterYears(next, [path])}
                            />
                            <button
                              type="button"
                              title="Sort by games with a next move"
                              aria-label={`Sort by ${names.get(path)}`}
                              onClick={() => {
                                setDifferences(false);
                                setSorted(path);
                              }}
                            >
                              n = {totals[index]?.toLocaleString("en")}
                              {!showDelta && index === sortedIndex && (
                                <ChevronDown />
                              )}
                            </button>
                          </th>
                        ))}
                        {showDelta && (
                          <th
                            scope="col"
                            title={deltaTitle}
                            aria-label={deltaTitle}
                            aria-sort="other"
                          >
                            Δ pp <ChevronDown size={12} />
                          </th>
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {!moves.length && (
                        <tr>
                          <td colSpan={selected.length + (showDelta ? 2 : 1)}>
                            <p className={message}>
                              {total
                                ? "All matching games end here."
                                : "No games match this position."}
                            </p>
                          </td>
                        </tr>
                      )}
                      {ordered.map((move) => (
                        <tr key={move.san}>
                          <td>
                            <button
                              type="button"
                              className={moveName}
                              disabled={!move.play}
                              aria-label={`Play ${move.san}`}
                              onClick={() => {
                                if (move.play)
                                  void game
                                    .edit({ type: "PlayMove", ...move.play })
                                    .catch((error) =>
                                      setFailure(errorText(error)),
                                    );
                              }}
                            >
                              {move.san}
                            </button>
                          </td>
                          {selected.map((path, index) => {
                            const games = move.cells[index]?.games ?? 0;
                            const played = totals[index] ?? 0;
                            const ratio = played ? (games * 100) / played : 0;
                            const active =
                              selection?.path === path &&
                              selection.san === move.san;
                            return (
                              <td key={path}>
                                <button
                                  type="button"
                                  className={share}
                                  disabled={!games}
                                  title={`${games.toLocaleString("en")} of ${played.toLocaleString("en")} ${played === 1 ? "game" : "games"} with a next move`}
                                  aria-label={`${names.get(path)}, ${move.san}, ${games} ${games === 1 ? "game" : "games"}`}
                                  aria-pressed={active}
                                  onClick={() =>
                                    filterGames(
                                      active
                                        ? undefined
                                        : { path, san: move.san },
                                    )
                                  }
                                >
                                  <span
                                    className={bar}
                                    style={{ width: `${ratio}%` }}
                                  />
                                  <span>
                                    {!played && percent
                                      ? "–"
                                      : percent
                                        ? ratio > 0 && ratio < 1
                                          ? "<1%"
                                          : `${Math.round(ratio)}%`
                                        : games.toLocaleString("en")}
                                  </span>
                                </button>
                              </td>
                            );
                          })}
                          {showDelta && (
                            <td title={deltaTitle}>
                              {difference(move)?.toLocaleString("en", {
                                maximumFractionDigits: 1,
                                minimumFractionDigits: 1,
                                signDisplay: "exceptZero",
                              }) ?? "–"}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ))}
            </div>
          </div>
        )}
        <div className={results}>
          {failure && (
            <p className={alert} role="alert">
              {failure}
            </p>
          )}
          <div className={list} key={JSON.stringify([source, san, page, all])}>
            {all && collection ? (
              <DatabaseGames
                path={collection}
                refresh={versions.get(collection) ?? 0}
                card={cards[collection] ?? blankCard}
                saveCard={(card) => saveCard(collection, card)}
                created={() => databaseCreated(app)}
                openDatabase={(path, title) =>
                  app.tell("openDatabase", { path, title, background: false })
                }
                train={(games) =>
                  app.tell("trainRepertoire", { path: collection, games })
                }
                busy={busy || activity !== "Ready"}
                open={(number, order, position, total, background) =>
                  void open(
                    collection,
                    number,
                    undefined,
                    order,
                    position,
                    total,
                    background,
                  )
                }
                openLine={(line, side) =>
                  void openOpeningLine(line, side).then(
                    app.openOnBoard,
                    (cause) => setFailure(errorText(cause)),
                  )
                }
              />
            ) : problem ? (
              full || picked ? (
                problem
              ) : null
            ) : !matches ? (
              waiting
            ) : !rows.length ? (
              <p className={message}>No games match this position.</p>
            ) : (
              <MatchingGames
                rows={rows}
                names={names}
                drill={choose}
                busy={busy}
                open={(path, number, ply, background) =>
                  void open(
                    path,
                    number,
                    ply,
                    firstPage,
                    number,
                    undefined,
                    background,
                  )
                }
                visible={full ? visible : ["Next", "Result", "Sources"]}
                full={full}
              />
            )}
          </div>
          {!all && total !== undefined && (page > 1 || total > pageSize) && (
            <div className={pageButtons}>
              <button
                type="button"
                aria-label="Previous page"
                disabled={page === 1}
                onClick={() => setPage(page - 1)}
              >
                <ChevronLeft />
              </button>
              {(page - 1) * pageSize + 1}–{(page - 1) * pageSize + rows.length}{" "}
              of {total.toLocaleString("en")}
              <button
                type="button"
                aria-label="Next page"
                disabled={page * pageSize >= total}
                onClick={() => setPage(page + 1)}
              >
                <ChevronRight />
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export function MatchingGames({
  rows,
  names,
  drill,
  busy,
  open,
  insert,
  visible = ["Result", "Date", "Event"],
  full,
}: {
  rows: ComparisonGame[];
  names?: Map<string, string>;
  drill?: (path: string) => void;
  busy: boolean;
  open: (
    path: string,
    number: number,
    ply: number,
    background: boolean,
  ) => void;
  insert?:
    | ((
        path: string,
        number: number,
        ply: number,
        moves: string[],
      ) => Promise<string | undefined>)
    | undefined;
  visible?: Column[];
  full?: boolean;
}) {
  const enabled = columns.filter((column) => visible.includes(column));
  const [picked, setPicked] = useState<{
    path: string;
    number: number;
    reveal: boolean;
  }>();
  const [hidden, hide] = useState(true);
  const [outcome, setOutcome] = useState<{ done?: string; failure?: string }>(
    {},
  );
  const boardEntries = useBoardEntries(async (work) => {
    setOutcome({});
    try {
      setOutcome({ done: await work() });
    } catch (error) {
      setOutcome({ failure: errorText(error) });
    }
  });
  useEffect(() => {
    if (!outcome.done) return;
    const timer = window.setTimeout(() => setOutcome({}), 1800);
    return () => window.clearTimeout(timer);
  }, [outcome]);
  const selected =
    rows.find(
      ({ origins }) =>
        picked &&
        origins[0]?.path === picked.path &&
        origins[0].number === picked.number,
    ) ?? rows[0];
  const origin = selected?.origins[0];
  const focused = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!picked || !focused.current) return;
    focused.current.focus({ preventScroll: true });
    // Keep the cell under the pointer between the clicks of a double-click.
    if (picked.reveal)
      focused.current.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [picked]);
  return (
    <>
      {outcome.done && (
        <p className={message} role="status">
          {outcome.done}
        </p>
      )}
      {outcome.failure && (
        <p className={alert} role="alert">
          {outcome.failure}
        </p>
      )}
      <GamePreview
        game={
          selected && origin && !hidden
            ? {
                ...origin,
                title: `${selected.row.white} – ${selected.row.black}`,
                initialPly: selected.ply,
              }
            : undefined
        }
        onClose={() => hide(true)}
        onInsert={
          insert && selected && origin
            ? (moves) => insert(origin.path, origin.number, selected.ply, moves)
            : undefined
        }
      >
        <div className={scroll}>
          <table className={games} aria-label="Matching games">
            <thead>
              <tr>
                {!names && <th scope="col">#</th>}
                {full ? (
                  <>
                    <th scope="col">White</th>
                    <th scope="col">Black</th>
                  </>
                ) : (
                  <th scope="col">Players</th>
                )}
                <th scope="col" aria-label="Preview" />
                {enabled.map((column) => (
                  <th key={column} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((entry, index) => {
                const { row, origins, san, ply } = entry;
                const primary = origins[0];
                if (!primary) return null;
                function preview() {
                  if (!primary) return;
                  setPicked({ ...primary, reveal: true });
                  hide(false);
                }
                const match = { ...row, ...primary, ply };
                function openMatch(target: typeof match, background = false) {
                  if (!busy)
                    open(target.path, target.number, target.ply, background);
                }
                const players = `${row.white} – ${row.black}`;
                const fields: Record<Column, ReactNode> = {
                  Next: san ?? "–",
                  Result: referenceResult(row.result),
                  Date: row.date,
                  Event: row.event,
                  Sources: (
                    <div className={sources}>
                      {origins.map(({ path, number }) => (
                        <button
                          type="button"
                          key={path}
                          title={`${path} · #${number}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            drill?.(path);
                          }}
                        >
                          {names?.get(path)}
                        </button>
                      ))}
                    </div>
                  ),
                };
                return (
                  <GameLine
                    key={JSON.stringify([primary.path, primary.number])}
                    row={{
                      selected: entry === selected,
                      select: () => setPicked({ ...primary, reveal: false }),
                      preview,
                      boards: boardEntries({
                        path: primary.path,
                        number: primary.number,
                      }),
                    }}
                    open={(background) => openMatch(match, background)}
                  >
                    {!names && <td>{row.number}</td>}
                    <td>
                      <ReferenceGame
                        game={match}
                        busy={busy}
                        open={openMatch}
                        browse={{
                          className: playerButton,
                          display: !names ? "single" : full ? "white" : "pair",
                          selected: entry === selected,
                          focused,
                          step: (offset) => {
                            const next = rows[index + offset]?.origins[0];
                            if (next) setPicked({ ...next, reveal: true });
                          },
                        }}
                      />
                    </td>
                    {full && <td>{row.black}</td>}
                    <td>
                      <button
                        type="button"
                        title="Preview game"
                        aria-label={`Preview ${players}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          preview();
                        }}
                      >
                        <Eye size={14} aria-hidden="true" />
                      </button>
                    </td>
                    {enabled.map((column) => (
                      <td key={column}>{fields[column]}</td>
                    ))}
                  </GameLine>
                );
              })}
            </tbody>
          </table>
        </div>
      </GamePreview>
    </>
  );
}
