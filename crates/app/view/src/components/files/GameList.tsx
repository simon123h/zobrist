import { ChevronLeft, ChevronRight, Trash2 } from "lucide-react";
import { use, useLayoutEffect, useRef, useState } from "react";
import { Answered } from "../../component";
import { AnalyseGames } from "../../controls/AnalyseGames";
import styles from "../../controls/CollectionPage.module.css";
import page from "../../controls/DocumentPage.module.css";
import {
  GameActions,
  runGameAction,
  useBoardEntries,
} from "../../controls/GameActions";
import { columnRoom, type useGameColumns } from "../../controls/GameColumns";
import { GamePreview } from "../../controls/GamePreview";
import {
  basicColumns,
  copyRows,
  type GameAction,
  GameRows,
  type GameSelection,
  gameEntries,
  gamesFor,
} from "../../controls/GameRows";
import { PrintGames } from "../../controls/PrintGames";
import { searchText } from "../../controls/searchText";
import type { GameRow } from "../../generated/GameRow";
import { errorText } from "../../ipc";
import view from "./FilesPage.module.css";

const { numberColumn, list, gameActions, deleteGame, line } = styles;
const {
  find,
  pages,
  trigger,
  tableWidth,
  table: tableArea,
  sort: sortButton,
} = page;
const { games } = view;
const numberHeading = {
  key: "number",
  title: "Number",
  width: numberColumn,
} as const;
/** The optional columns are for reading only, as in a database. */
const sortedColumns = ["number", ...basicColumns] as const;

type GameView = {
  search: string;
  result: string;
  sort: (typeof sortedColumns)[number];
  descending: boolean;
  page: number;
};

export const firstView: GameView = {
  search: "",
  result: "",
  sort: "number",
  descending: false,
  page: 1,
};
const pageSize = 100;
const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export function gamesInView(
  rows: GameRow[],
  { search, result, sort, descending }: Omit<GameView, "page">,
) {
  const words = searchText(search)
    .split(/[\s,]+/)
    .filter(Boolean);
  const matches =
    !words.length && !result
      ? rows
      : rows.filter((row) => {
          if (result && row.result !== result) return false;
          if (!words.length) return true;
          const text = searchText(
            `${row.white} ${row.black} ${row.date} ${row.event}`,
          );
          return words.every((word) => text.includes(word));
        });
  if (sort === "number") return descending ? matches.toReversed() : matches;
  return matches.toSorted((left, right) => {
    const order = byName.compare(left[sort], right[sort]);
    return descending ? -order : order;
  });
}

type ViewProps = {
  matches: GameRow[];
  query: GameView;
  onChange: (query: GameView) => void;
};

/** Stands in the bar of the page, after the name of the file. */
export function GameFilters({
  matches,
  query,
  onChange,
  onOpen,
}: ViewProps & { onOpen: (number: number) => void }) {
  const { search, result } = query;
  const field = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        type="search"
        ref={field}
        className={find}
        aria-label="Search games"
        placeholder="Player, event or date"
        spellCheck={false}
        value={search}
        onChange={(event) =>
          onChange({ ...query, search: event.target.value, page: 1 })
        }
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            matches.length === 1 &&
            matches[0] &&
            !event.nativeEvent.isComposing
          )
            onOpen(matches[0].number);
        }}
      />
      <select
        className={find}
        aria-label="Filter by result"
        value={result}
        onChange={(event) =>
          onChange({ ...query, result: event.target.value, page: 1 })
        }
      >
        <option value="">All results</option>
        <option value="1-0">1-0</option>
        <option value="0-1">0-1</option>
        <option value="1/2-1/2">1/2-1/2</option>
        <option value="*">*</option>
      </select>
      {(search || result) && (
        <button
          type="button"
          className={trigger}
          onClick={() => {
            onChange({ ...query, search: "", result: "", page: 1 });
            field.current?.focus();
          }}
        >
          Clear filters
        </button>
      )}
    </>
  );
}

function pageOf(matches: GameRow[], query: GameView) {
  const page = Math.min(query.page, Math.ceil(matches.length / pageSize) || 1);
  const offset = (page - 1) * pageSize;
  return { page, offset, visible: matches.slice(offset, offset + pageSize) };
}

/** Stands at the end of the bar. */
export function GamePages({ matches, query, onChange }: ViewProps) {
  const { page, offset, visible } = pageOf(matches, query);
  const several = matches.length > pageSize;
  return (
    <>
      <span className={pages} aria-live="polite">
        {several
          ? `${offset + 1}–${offset + visible.length} of ${matches.length}`
          : (query.search || query.result) &&
            (matches.length === 1 ? "1 match" : `${matches.length} matches`)}
      </span>
      {several && (
        <>
          <button
            type="button"
            className={trigger}
            aria-label="Previous page"
            title="Previous page"
            disabled={page === 1}
            onClick={() => onChange({ ...query, page: page - 1 })}
          >
            <ChevronLeft aria-hidden="true" />
          </button>
          <button
            type="button"
            className={trigger}
            aria-label="Next page"
            title="Next page"
            disabled={offset + visible.length >= matches.length}
            onClick={() => onChange({ ...query, page: page + 1 })}
          >
            <ChevronRight aria-hidden="true" />
          </button>
        </>
      )}
    </>
  );
}

/** The games chosen on this page of the list, and what the player can do with them. */
export function useChosenGames({
  path,
  version,
  matches,
  query,
  report,
  created,
  columns,
}: Omit<ViewProps, "onChange"> & {
  path: string;
  /** The version of the file that the rows come from. */
  version: string | undefined;
  /** Tells what happened to the chosen games, or why nothing did. */
  report: (outcome: { done?: string; failure?: string }) => void;
  columns: ReturnType<typeof useGameColumns>;
  /** Announces a new collection that Rust has saved and registered. */
  created: (path: string) => void;
}) {
  const { page, visible } = pageOf(matches, query);
  const [picked, setPicked] = useState<{
    matches: GameRow[];
    page: number;
    selection: GameSelection;
  }>();
  const selection =
    picked?.matches === matches && picked.page === page
      ? picked.selection
      : undefined;
  // Each holds the version its games were chosen in.
  type Chosen = { pgnVersion: string; numbers: number[] };
  const [printed, setPrinted] = useState<Chosen>();
  const [analysed, setAnalysed] = useState<Chosen>();
  async function run(work: () => Promise<string | undefined>) {
    report({});
    try {
      const done = await work();
      if (done) report({ done });
    } catch (error) {
      report({ failure: errorText(error) });
    }
  }
  const boardEntries = useBoardEntries(run);
  const act = (number: number, action: GameAction) =>
    run(async () => {
      if (version === undefined) return;
      const numbers = gamesFor(visible, selection, number).map(
        (row) => row.number,
      );
      if (action === "Print" || action === "Analyse") {
        const open = action === "Print" ? setPrinted : setAnalysed;
        open({ pgnVersion: version, numbers });
        return;
      }
      return runGameAction(
        { path, pgn_version: version, numbers },
        action,
        created,
      );
    });
  return {
    printed,
    closePrinted: () => setPrinted(undefined),
    analysed,
    closeAnalysed: () => setAnalysed(undefined),
    created,
    selection,
    select: (next: GameSelection) =>
      setPicked({ matches, page, selection: next }),
    copy: (number: number) =>
      void run(() =>
        copyRows(
          gamesFor(visible, selection, number),
          columns.visible.map(({ key }) => key),
        ),
      ),
    act: (number: number, action: GameAction) => void act(number, action),
    boards: (number: number) =>
      version !== undefined && gamesFor(visible, selection, number).length === 1
        ? boardEntries({ path, pgn_version: version, number })
        : [],
  };
}

/** Stands in the bar after the filters. */
export function ChosenGameActions({
  chosen: { selection, act, copy, boards },
}: {
  chosen: ReturnType<typeof useChosenGames>;
}) {
  const answered = use(Answered);
  const current = selection?.current;
  return (
    <GameActions
      disabled={!current}
      entries={
        current
          ? gameEntries({
              selected: true,
              answered,
              boards: boards(current),
              act: (action) => act(current, action),
              copy: () => copy(current),
            })
          : []
      }
    />
  );
}

type Props = ViewProps & {
  path: string;
  /** The version of the file that the rows come from. */
  version: string | undefined;
  chosen: ReturnType<typeof useChosenGames>;
  columns: ReturnType<typeof useGameColumns>;
  empty: boolean;
  previewHidden: boolean;
  hidePreview: (hidden: boolean) => void;
  onOpen: (number: number, background?: boolean) => void;
  onDelete: ((row: GameRow) => void) | undefined;
  deleting: boolean;
  selectBeforeOpen?: boolean;
  openDatabase: (path: string, title: string) => void;
};

export function GameList({
  path,
  version,
  chosen,
  columns,
  previewHidden,
  hidePreview,
  empty,
  matches,
  query,
  onChange,
  onOpen,
  onDelete,
  deleting,
  selectBeforeOpen = false,
  openDatabase,
}: Props) {
  const answered = use(Answered);
  const { sort, descending } = query;
  const { page, visible } = pageOf(matches, query);
  const table = useRef<HTMLDivElement>(null);
  const { selection, select, act, copy, boards, printed, analysed } = chosen;
  // Keep the pointer over the same cell between the two clicks of a double-click.
  const preview =
    !previewHidden &&
    (visible.find((row) => row.number === selection?.current) ?? visible[0]);
  const headings = [numberHeading, ...columns.visible];
  const shownPage = useRef(page);
  useLayoutEffect(() => {
    if (shownPage.current === page) return;
    shownPage.current = page;
    if (table.current) table.current.scrollTop = 0;
  }, [page]);

  return (
    <div className={games}>
      {printed && (
        <PrintGames path={path} {...printed} onClose={chosen.closePrinted} />
      )}
      {answered("AnalyseDatabaseGames") && (
        <AnalyseGames
          path={path}
          {...(analysed ?? { numbers: undefined })}
          onClose={chosen.closeAnalysed}
          created={chosen.created}
          openDatabase={openDatabase}
        />
      )}
      <GamePreview
        game={
          preview
            ? {
                path,
                number: preview.number,
                title: `${preview.white} – ${preview.black}`,
                pgnVersion: version,
              }
            : undefined
        }
        onClose={() => hidePreview(true)}
      >
        <div className={tableWidth}>
          <div ref={table} className={tableArea}>
            <table
              className={list}
              aria-label="PGN games"
              style={columnRoom(columns.visible.length)}
            >
              <thead onContextMenu={columns.openMenu}>
                <tr>
                  {headings.map(({ key, title, width }) => {
                    // The last column needs room for the button beside its text.
                    const className =
                      key === headings.at(-1)?.key ? undefined : width;
                    const sortable = sortedColumns.find((name) => name === key);
                    if (!sortable)
                      return (
                        <th scope="col" key={key} className={className}>
                          {title}
                        </th>
                      );
                    return (
                      <th
                        scope="col"
                        key={key}
                        className={className}
                        aria-sort={
                          sort === key
                            ? descending
                              ? "descending"
                              : "ascending"
                            : undefined
                        }
                      >
                        <button
                          type="button"
                          className={sortButton}
                          aria-label={title}
                          title={`Sort by ${title.toLowerCase()}`}
                          onClick={() =>
                            onChange({
                              ...query,
                              sort: sortable,
                              descending: sort === key && !descending,
                              page: 1,
                            })
                          }
                        >
                          {key === "number" ? "#" : title}
                          {sort === key && (
                            <span aria-hidden="true">
                              {descending ? "▾" : "▴"}
                            </span>
                          )}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <GameRows
                selectBeforeOpen={selectBeforeOpen}
                rows={visible}
                open={onOpen}
                browse={{
                  selection,
                  select,
                  act,
                  copy,
                  boards,
                  showPreview: () => hidePreview(false),
                }}
                columns={columns.visible.map(({ key }) => key)}
                renderLast={(row, text) => (
                  <div className={gameActions}>
                    <span title={text}>{text}</span>
                    {onDelete && (
                      <button
                        type="button"
                        className={deleteGame}
                        aria-label={`Delete game ${row.number}`}
                        title={`Delete game ${row.number}`}
                        disabled={deleting}
                        onClick={(event) => {
                          event.stopPropagation();
                          onDelete(row);
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}
              />
            </table>
            {matches.length === 0 && (
              <p className={line}>
                {empty
                  ? "This PGN is empty. Open a new board and save a game here."
                  : "No games match these filters."}
              </p>
            )}
          </div>
        </div>
      </GamePreview>
    </div>
  );
}
