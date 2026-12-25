import {
  ChevronLeft,
  ChevronRight,
  ListFilter,
  PanelRight,
  Swords,
  X,
} from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Answered } from "../../component";
import { AnalyseGames } from "../../controls/AnalyseGames";
import files from "../../controls/CollectionPage.module.css";
import styles from "../../controls/DocumentPage.module.css";
import {
  GameActions,
  runGameAction,
  useBoardEntries,
} from "../../controls/GameActions";
import {
  ColumnChooser,
  columnRoom,
  useGameColumns,
} from "../../controls/GameColumns";
import { GamePreview } from "../../controls/GamePreview";
import {
  copyRows,
  type GameAction,
  type GameColumn,
  GameRows,
  type GameSelection,
  gameEntries,
  gamesFor,
} from "../../controls/GameRows";
import { firstPage, noFilters } from "../../controls/gameQuery";
import type { MenuGroup } from "../../controls/Menu";
import { PrintGames } from "../../controls/PrintGames";
import type { CollectionCard } from "../../generated/CollectionCard";
import type { DatabaseGameColumn } from "../../generated/DatabaseGameColumn";
import type { DatabaseGameQuery } from "../../generated/DatabaseGameQuery";
import type { OpeningLine } from "../../generated/OpeningLine";
import type { Side } from "../../generated/Side";
import { errorText } from "../../ipc";
import { DatabaseNames, firstNames } from "./DatabaseNames";
import { activeFilters, FilterBar, FilterGames } from "./FilterGames";
import { type GamePage, useGamePage, useNamePage } from "./gamePage";
import { isRepertoire, isRepertoireForBoth } from "./Library";
import { type Prepared, PreparePlayer, withoutNames } from "./PreparePlayer";
import { useRepertoireColors } from "./repertoireColors";

const { table: stylesTable, tableWidth } = styles;
const { bar, trigger, badge, divider, message, pages, views, find } = styles;
const { sort, detail } = styles;
const { numberColumn, refusal } = files;
const { list: listTable } = files;

/** The columns that Rust can sort by. */
const sortedColumns: Partial<Record<GameColumn, DatabaseGameColumn>> = {
  white: "White",
  black: "Black",
  result: "Result",
  date: "Date",
  event: "Event",
};
export const pageSize = 100;

const viewNames = ["Games", "Players", "Tournaments"] as const;

const numberHeading = {
  key: "number",
  title: "#",
  width: numberColumn,
} as const;

type Props = {
  selectBeforeOpen?: boolean;
  refresh?: number;
  /** Stands first in the bar. */
  heading?: ReactNode;
  /** Stands between the bar and the games. */
  children?: ReactNode;
  path: string;
  card: CollectionCard;
  saveCard: (card: CollectionCard) => Promise<void>;
  busy: boolean;
  /** Announces a new collection that Rust has saved and registered. */
  created: (path: string) => void;
  openDatabase: (path: string, title: string) => void;
  /** Goes through the moves of these games of a repertoire. */
  train: (games: number[]) => void;
  open: (
    number: number,
    query: DatabaseGameQuery,
    position: number,
    /** Counted when the game opens if it is not known. */
    total: number | undefined,
    background?: boolean,
  ) => void;
  /** Puts these moves on a new board with this side at the bottom. */
  openLine: (line: OpeningLine, bottomSide: Side) => void;
};

/** The bar of a database. It holds only the heading until the games can be listed. */
export function DatabaseBar({ children }: { children: ReactNode }) {
  return (
    <div role="toolbar" aria-label="Database" className={bar}>
      {children}
    </div>
  );
}

/** Gives the focus back to the button that opened a window. */
function useReturnedFocus(
  open: boolean,
  button: RefObject<HTMLButtonElement | null>,
) {
  useEffect(() => {
    if (!open) return;
    const opener = button.current;
    // Nothing behind the window takes the focus before it is gone.
    return () => opener?.focus();
  }, [open, button]);
}

export function DatabaseGames({
  selectBeforeOpen = false,
  heading,
  children,
  path,
  open,
  openLine,
  card,
  saveCard,
  busy,
  created,
  openDatabase,
  train,
  refresh = 0,
}: Props) {
  const [filtering, setFiltering] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);
  useReturnedFocus(filtering, filterButton);
  const [preparing, setPreparing] = useState(false);
  const [prepared, prepare] = useState<Prepared>();
  const prepareButton = useRef<HTMLButtonElement>(null);
  useReturnedFocus(preparing, prepareButton);
  const columns = useGameColumns();
  const { visible } = columns;
  const [picked, setPicked] = useState<{
    page: GamePage;
    selection: GameSelection;
  }>();
  const [previewHidden, hidePreview] = useState(false);
  const [done, setDone] = useState("");
  const [analysing, setAnalysing] = useState<number[]>();
  const [failure, setFailure] = useState("");
  const [printed, setPrinted] = useState<number[]>();
  const [query, setQuery] = useState(firstPage);
  const [view, setView] = useState<(typeof viewNames)[number]>("Games");
  const gamesButton = useRef<HTMLButtonElement>(null);
  const [order, setOrder] = useState(firstNames);
  const nameQuery = useMemo(
    () => (view === "Games" ? null : { ...order, of: view, games: query }),
    [view, order, query],
  );
  const nameAnswer = useNamePage(path, nameQuery, refresh);
  // A list out of view waits, because each reads the whole collection.
  const answer = useGamePage(path, nameQuery ? null : query, refresh);
  const filtered = activeFilters(query).length;
  const result =
    answer?.path === path && answer.refresh === refresh ? answer.page : null;
  const updating = answer?.query !== query;
  const page = typeof result === "string" ? null : result;
  const visibleQuery = page && answer ? answer.query : query;
  const selection = picked?.page === page ? picked.selection : undefined;
  // Keep the pointer over the same cell between the two clicks of a double-click.
  const preview =
    !previewHidden &&
    (page?.rows.find((row) => row.number === selection?.current) ??
      page?.rows[0]);
  const countSelected = selection?.numbers.size ?? 0;
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(""), 1800);
    return () => window.clearTimeout(timer);
  }, [done]);
  const bothColors = isRepertoireForBoth(card);
  const colors = useRepertoireColors(path, bothColors, refresh, setFailure);
  const chosenWith = (number: number) =>
    page ? gamesFor(page.rows, selection, number).map((row) => row.number) : [];
  const answered = use(Answered);
  const lineEntries = (number: number) => {
    if (!isRepertoire(card) || !answered("TrainRepertoire")) return [];
    const numbers = chosenWith(number);
    return [
      {
        name: numbers.length > 1 ? "Train selected lines" : "Train this line",
        disabled: updating,
        run: () => train(numbers),
      },
    ];
  };
  const colorEntries =
    colors &&
    ((number: number): MenuGroup => {
      const numbers = chosenWith(number);
      return {
        group: "Train as",
        entries: colors.choices.map(({ side, name }) => ({
          name,
          checked: numbers.every((number) => colors.sideOf(number) === side),
          disabled: updating,
          run: () => colors.choose(numbers, side),
        })),
      };
    });
  const boardEntries = useBoardEntries(async (work) => {
    setFailure("");
    try {
      setDone(await work());
    } catch (error) {
      setFailure(errorText(error));
    }
  });
  const boards = (number: number) =>
    page && !updating && gamesFor(page.rows, selection, number).length === 1
      ? boardEntries({ path, number })
      : [];
  async function act(number: number, action: GameAction) {
    if (!page || updating) return;
    const numbers = gamesFor(page.rows, selection, number).map(
      (row) => row.number,
    );
    if (action === "Analyse") {
      setAnalysing(numbers);
      return;
    }
    setFailure("");
    if (action === "Print") {
      setPrinted(numbers);
      return;
    }
    try {
      setDone((await runGameAction({ path, numbers }, action, created)) ?? "");
    } catch (error) {
      setFailure(errorText(error));
    }
  }
  async function copy(number: number) {
    if (!page || updating) return;
    try {
      setDone(
        await copyRows(
          gamesFor(page.rows, selection, number),
          visible.map(({ key }) => key),
        ),
      );
    } catch (error) {
      setFailure(errorText(error));
    }
  }
  // The rows stay while the next ones load, except those of the other list.
  const names =
    nameAnswer?.path === path && nameAnswer.query.of === view
      ? nameAnswer
      : null;
  const list = nameQuery
    ? {
        number: order.page,
        answer: names?.page ?? null,
        loading: names?.query !== nameQuery || names.refresh !== refresh,
        turn: (page: number) => setOrder({ ...order, page }),
      }
    : {
        number: query.page,
        answer: result,
        loading: updating,
        turn: (page: number) => setQuery({ ...query, page }),
      };
  const listed = typeof list.answer === "string" ? null : list.answer;
  const hasPages = list.number > 1 || (listed && listed.total > pageSize);
  const noun = view.toLowerCase();

  let status = "";
  if (list.loading) {
    status = `Loading ${noun}…`;
  } else if (!listed) {
    status = list.answer === null ? `Loading ${noun}…` : "";
  } else if (listed.rows.length === 0) {
    status = `No matching ${noun}`;
  } else if (hasPages) {
    const first = (list.number - 1) * pageSize + 1;
    status = `${first}–${first + listed.rows.length - 1} of ${listed.total}`;
  } else if (nameQuery) {
    status = `${listed.total} ${listed.total === 1 ? noun.slice(0, -1) : noun}`;
  } else if (filtered) {
    status = `${listed.total} ${listed.total === 1 ? "match" : "matches"}`;
  }

  function filter(next: DatabaseGameQuery) {
    setQuery(next);
    setOrder({ ...order, page: 1 });
  }
  function choose(name: string) {
    const { extra } = query;
    filter({
      ...query,
      extra:
        view === "Players"
          ? { ...extra, players: [...new Set([...extra.players, name])] }
          : { ...extra, tournament: name },
      page: 1,
    });
    setView("Games");
    // The chosen row goes away with its list.
    gamesButton.current?.focus();
  }

  const selectedEntries = (current: number) => [
    ...gameEntries({
      selected: true,
      answered,
      boards: [...lineEntries(current), ...boards(current)],
      act: (action) => void act(current, action),
      copy: () => void copy(current),
    }),
    ...(colorEntries ? [colorEntries(current)] : []),
  ];

  return (
    <>
      <DatabaseBar>
        {heading}
        {heading && <span className={divider} />}
        <fieldset className={views} aria-label="View">
          {viewNames.map((name) => (
            <button
              key={name}
              type="button"
              ref={name === "Games" ? gamesButton : undefined}
              className={trigger}
              aria-pressed={view === name}
              onClick={() => {
                if (name === view) return;
                setView(name);
                setOrder(firstNames);
              }}
            >
              {name}
            </button>
          ))}
        </fieldset>
        <span className={divider} />
        <button
          type="button"
          ref={filterButton}
          className={trigger}
          aria-haspopup="dialog"
          aria-expanded={filtering}
          onClick={() => setFiltering(true)}
        >
          <ListFilter aria-hidden="true" />
          Filter
          {filtered > 0 && <span className={badge}>{filtered}</span>}
        </button>
        {filtered > 0 && (
          <button
            type="button"
            className={trigger}
            aria-label="Clear filters"
            title="Clear filters"
            onClick={() => {
              filter({ ...query, ...noFilters, page: 1 });
              // This button goes away with the last filter.
              filterButton.current?.focus();
            }}
          >
            <X aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          ref={prepareButton}
          className={trigger}
          aria-haspopup="dialog"
          aria-expanded={preparing}
          title="Prepare against a player"
          onClick={() => {
            const [player, ...others] = query.extra.players;
            if (player && others.length === 0 && player !== prepared?.player)
              prepare({ player, side: "black" });
            setPreparing(true);
          }}
        >
          <Swords aria-hidden="true" />
          Prepare
        </button>
        {nameQuery ? (
          <input
            key={view}
            type="search"
            className={find}
            aria-label={`Find ${noun}`}
            placeholder={`Find ${noun}`}
            value={order.find}
            onChange={(event) =>
              setOrder({ ...order, find: event.target.value, page: 1 })
            }
          />
        ) : (
          <GameActions
            entries={
              selection?.current ? selectedEntries(selection.current) : []
            }
            disabled={updating || !selection?.current}
          />
        )}
        <span role="status">
          {done ||
            (countSelected > 0 && !nameQuery
              ? `${countSelected} selected`
              : "")}
        </span>
        <p aria-live="polite" className={pages}>
          {status}
        </p>
        {hasPages && (
          <>
            <button
              type="button"
              className={trigger}
              aria-label="Previous page"
              title="Previous page"
              disabled={list.loading || !listed || list.number === 1}
              onClick={() => list.turn(list.number - 1)}
            >
              <ChevronLeft aria-hidden="true" />
            </button>
            <button
              type="button"
              className={trigger}
              aria-label="Next page"
              title="Next page"
              disabled={
                list.loading ||
                !listed ||
                list.number * pageSize >= listed.total
              }
              onClick={() => list.turn(list.number + 1)}
            >
              <ChevronRight aria-hidden="true" />
            </button>
          </>
        )}
        {!nameQuery && (
          <>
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
      </DatabaseBar>
      <FilterBar
        query={query}
        card={card}
        apply={(next) => {
          filter(next);
          // The button of a removed filter goes away with it.
          filterButton.current?.focus();
        }}
      />
      {children}
      {printed && (
        <PrintGames
          path={path}
          numbers={printed}
          onClose={() => setPrinted(undefined)}
        />
      )}
      {failure && (
        <p role="alert" className={`${message} ${refusal}`}>
          {failure}
        </p>
      )}
      {typeof list.answer === "string" && !list.loading && (
        <p role="status" className={`${message} ${refusal}`}>
          {list.answer}
        </p>
      )}
      <AnalyseGames
        path={path}
        numbers={analysing}
        onClose={() => setAnalysing(undefined)}
        created={created}
        openDatabase={openDatabase}
      />
      {filtering && (
        <FilterGames
          path={path}
          query={query}
          refresh={refresh}
          card={card}
          saveCard={saveCard}
          busy={busy}
          apply={(next) => {
            filter(next);
            setFiltering(false);
          }}
          onClose={() => setFiltering(false)}
        />
      )}
      {preparing && (
        <PreparePlayer
          path={path}
          query={query}
          refresh={refresh}
          prepared={prepared}
          prepare={prepare}
          showGames={(player, side) => {
            const games = withoutNames(query);
            const chosen =
              side === "white"
                ? { white_player: player }
                : { black_player: player };
            filter({ ...games, extra: { ...games.extra, ...chosen } });
            setView("Games");
            setPreparing(false);
          }}
          openGame={(number) => {
            setPreparing(false);
            open(number, firstPage, number, undefined);
          }}
          openLine={(line, bottomSide) => {
            setPreparing(false);
            openLine(line, bottomSide);
          }}
          onClose={() => setPreparing(false)}
        />
      )}
      {nameQuery ? (
        <DatabaseNames
          key={view}
          order={(listed && names?.query) || nameQuery}
          rows={names && typeof names.page !== "string" ? names.page.rows : []}
          updating={list.loading}
          sortBy={(column) =>
            setOrder({
              ...order,
              sort: column,
              // Names start with A, everything else with the largest value.
              descending:
                order.sort === column ? !order.descending : column !== "Name",
              page: 1,
            })
          }
          choose={choose}
        />
      ) : (
        <GamePreview
          game={
            preview
              ? {
                  path,
                  number: preview.number,
                  title: `${preview.white} – ${preview.black}`,
                }
              : undefined
          }
          onClose={() => hidePreview(true)}
        >
          <div className={tableWidth}>
            <div className={stylesTable}>
              <table
                className={listTable}
                aria-label="Database games"
                aria-busy={updating}
                style={columnRoom(visible.length + (colors ? 1 : 0))}
              >
                <thead onContextMenu={columns.openMenu}>
                  <tr>
                    {[numberHeading, ...visible].map((shownColumn) => {
                      const { key, title, width } = shownColumn;
                      const column =
                        key === "number" ? "Number" : sortedColumns[key];
                      if (!column)
                        return (
                          <th key={key} scope="col" className={width}>
                            {title}
                          </th>
                        );
                      const sorted = visibleQuery.sort === column;
                      return (
                        <th
                          key={key}
                          className={width}
                          scope="col"
                          aria-sort={
                            sorted
                              ? visibleQuery.descending
                                ? "descending"
                                : "ascending"
                              : undefined
                          }
                        >
                          <button
                            type="button"
                            className={sort}
                            aria-label={column}
                            onClick={() =>
                              setQuery({
                                ...query,
                                sort: column,
                                descending:
                                  query.sort === column && !query.descending,
                                page: 1,
                              })
                            }
                          >
                            {title}
                            {sorted && (
                              <span aria-hidden="true">
                                {visibleQuery.descending ? "▾" : "▴"}
                              </span>
                            )}
                          </button>
                        </th>
                      );
                    })}
                    {colors && (
                      <th scope="col" className={detail}>
                        Train as
                      </th>
                    )}
                  </tr>
                </thead>
                <GameRows
                  selectBeforeOpen={selectBeforeOpen}
                  columns={visible.map(({ key }) => key)}
                  lastColumn={colors?.nameOf}
                  inactive={updating}
                  browse={
                    page
                      ? {
                          selection,
                          select: (next) =>
                            setPicked({ page, selection: next }),
                          copy,
                          act,
                          boards: (number) => [
                            ...lineEntries(number),
                            ...boards(number),
                          ],
                          group: colorEntries,
                          showPreview: () => hidePreview(false),
                        }
                      : undefined
                  }
                  rows={page?.rows ?? []}
                  open={(number, background) => {
                    if (!page || updating) return;
                    const index = page.rows.findIndex(
                      (row) => row.number === number,
                    );
                    if (index >= 0)
                      open(
                        number,
                        query,
                        (query.page - 1) * pageSize + index + 1,
                        page.total,
                        background,
                      );
                  }}
                />
              </table>
            </div>
          </div>
        </GamePreview>
      )}
    </>
  );
}
