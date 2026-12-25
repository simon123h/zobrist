import { type ReactNode, use, useLayoutEffect, useRef, useState } from "react";
import { Answered } from "../component";
import type { DesktopRequest } from "../generated/DesktopRequest";
import type { GameRow } from "../generated/GameRow";
import {
  Menu,
  type MenuAction,
  type MenuGroup,
  type MenuPoint,
  type Submenu,
} from "./Menu";

export type GameSelection = {
  anchor: number;
  current: number | undefined;
  numbers: ReadonlySet<number>;
};

type Modifiers = { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean };

export function opensGameInBackground({
  button,
  ctrlKey,
  metaKey,
  target,
}: Pick<MouseEvent, "button" | "ctrlKey" | "metaKey" | "target">) {
  if (button !== 1 && !(button === 0 && (ctrlKey || metaKey))) return false;
  if (!(target instanceof Element)) return false;
  const row = target.closest("[data-game-line]");
  if (!row) return false;
  if (button === 1) return true;
  // Standalone collections reserve Ctrl/Cmd for multiple selection.
  if (row.getAttribute("data-game-line") !== "open") return false;
  const control = target.closest("button");
  return !control || control === row || control.hasAttribute("data-open-game");
}

export function selectGames(
  rows: GameRow[],
  selection: GameSelection | undefined,
  number: number,
  { ctrlKey, metaKey, shiftKey }: Modifiers,
): GameSelection {
  const toggle = ctrlKey || metaKey;
  const numbers = new Set(toggle ? selection?.numbers : undefined);
  if (shiftKey && selection) {
    const start = rows.findIndex((row) => row.number === selection.anchor);
    const end = rows.findIndex((row) => row.number === number);
    for (const row of rows.slice(
      Math.min(start, end),
      Math.max(start, end) + 1,
    ))
      numbers.add(row.number);
    return { anchor: selection.anchor, current: number, numbers };
  }
  if (toggle && numbers.delete(number))
    return { anchor: number, current: [...numbers].at(-1), numbers };
  numbers.add(number);
  return { anchor: number, current: number, numbers };
}

/** The rows an action on this game takes, in display order: the selection, or only a row outside it. */
export function gamesFor(
  rows: GameRow[],
  selection: GameSelection | undefined,
  number: number,
) {
  const numbers = selection?.numbers.has(number)
    ? selection.numbers
    : new Set([number]);
  return rows.filter((row) => numbers.has(row.number));
}

/** Copies the rows as a table, for a spreadsheet. */
export async function copyRows(
  rows: GameRow[],
  columns: readonly GameColumn[],
) {
  await navigator.clipboard.writeText(
    rows
      .map((row) =>
        [row.number, ...columns.map((column) => row[column] ?? "–")].join("\t"),
      )
      .join("\n"),
  );
  return rows.length === 1 ? "Copied row" : `Copied ${rows.length} rows`;
}

/** Each action with a request that no other action sends. */
const gameActions = [
  ["Copy", "Copy game", "Copy selected games", "UseDatabaseGames"],
  ["Export", "Export game…", "Export selected games…", "PickPgnPath"],
  ["Print", "Print game…", "Print selected games…", "ReadDatabaseGames"],
  [
    "Train",
    "Train with game…",
    "Train with selected games…",
    "PickNewDatabasePath",
  ],
  [
    "Analyse",
    "Analyse game…",
    "Analyse selected games…",
    "AnalyseDatabaseGames",
  ],
] as const satisfies [string, string, string, DesktopRequest["type"]][];
export type GameAction = (typeof gameActions)[number][0];

/** What a menu offers for the selected games, or for a single game outside the selection. */
export function gameEntries({
  selected,
  answered,
  boards = [],
  act,
  copy,
}: {
  selected: boolean;
  answered: (type: DesktopRequest["type"]) => boolean;
  boards?: (MenuAction | Submenu)[] | undefined;
  act?: (action: GameAction) => void;
  copy?: () => void;
}): (MenuAction | Submenu)[] {
  return [
    ...boards,
    ...(act
      ? gameActions
          .filter(([, , , needed]) => answered(needed))
          .map(([action, one, several]) => ({
            name: selected ? several : one,
            disabled: false,
            run: () => act(action),
          }))
      : []),
    ...(copy
      ? [
          {
            name: selected ? "Copy selected rows" : "Copy row",
            shortcut: "Ctrl+C",
            disabled: false,
            run: copy,
          },
        ]
      : []),
  ];
}

/** A column after the number, which every list shows because its cell opens the game. */
export type GameColumn = Exclude<keyof GameRow, "number">;
export const basicColumns = [
  "white",
  "black",
  "result",
  "date",
  "event",
] as const satisfies readonly GameColumn[];

type Props = {
  rows: GameRow[];
  /** Draws the last column, which can hold more than its text. */
  renderLast?: (row: GameRow, text: string) => ReactNode;
  columns?: readonly GameColumn[];
  /** A last column that the games themselves do not hold. */
  lastColumn?: ((number: number) => string) | undefined;
  inactive?: boolean;
  selectBeforeOpen?: boolean;
  open: (number: number, background?: boolean) => void;
  browse?:
    | {
        selection: GameSelection | undefined;
        select: (next: GameSelection) => void;
        copy: (number: number) => void;
        act?: (number: number, action: GameAction) => void;
        /** The first entries for a game, like those that insert or cite it on an open board. */
        boards?: (number: number) => (MenuAction | Submenu)[];
        /** More entries for the menu of a game. */
        group?: ((number: number) => MenuGroup) | undefined;
        showPreview?: () => void;
      }
    | undefined;
};

export function GameLine({
  children,
  open,
  button,
  row,
}: {
  button?: { title: string; disabled: boolean; "aria-label"?: string };
  row?:
    | {
        selected: boolean;
        inPane?: boolean;
        select: (event: Modifiers) => void;
        copy?: () => void;
        act?: (action: GameAction) => void;
        boards?: (MenuAction | Submenu)[] | undefined;
        group?: MenuGroup | undefined;
        preview?: () => void;
      }
    | undefined;
  children: ReactNode;
  open: (background: boolean) => void;
}) {
  const answered = use(Answered);
  const [menu, setMenu] = useState<{
    point: MenuPoint;
    trigger: HTMLElement;
    submenu?: string | null;
  }>();
  const Element = button ? "button" : "tr";
  return (
    <>
      <Element
        {...(button && { type: "button" as const, ...button })}
        data-game-line={row && !row.inPane ? "select" : "open"}
        aria-selected={row?.selected}
        onClick={(event) => {
          if (row?.inPane && (event.ctrlKey || event.metaKey)) open(true);
          else if (row) row.select(event);
          else open(event.ctrlKey || event.metaKey);
        }}
        onDoubleClick={(event) => {
          if (row && !event.ctrlKey && !event.metaKey && !event.shiftKey)
            open(false);
        }}
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault();
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          event.stopPropagation();
          open(true);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (button?.disabled) return;
          const trigger =
            event.currentTarget.querySelector("button") ?? event.currentTarget;
          const bounds = trigger.getBoundingClientRect();
          setMenu({
            trigger,
            point: event.clientX
              ? { x: event.clientX, y: event.clientY }
              : { x: bounds.left, y: bounds.bottom },
          });
        }}
      >
        {children}
      </Element>
      {menu && (
        <Menu
          name="Game actions"
          placement={{
            point: menu.point,
            submenu: menu.submenu ?? null,
            onSubmenu: (submenu) => setMenu({ ...menu, submenu }),
          }}
          entries={[
            ...(row?.preview
              ? [{ name: "Preview game", disabled: false, run: row.preview }]
              : []),
            {
              name: row?.inPane ? "Open game" : "Open in new tab",
              disabled: false,
              run: () => open(false),
            },
            {
              name: "Open in background tab",
              disabled: false,
              run: () => open(true),
            },
            ...(row ? gameEntries({ ...row, answered }) : []),
            ...(row?.group ? [row.group] : []),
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

export function GameRows({
  rows,
  open,
  renderLast,
  columns = basicColumns,
  lastColumn,
  inactive,
  browse,
  selectBeforeOpen,
}: Props) {
  const [picked, pick] = useState<GameSelection>();
  const single = selectBeforeOpen && !browse;
  const selection = single ? picked : browse?.selection;
  const focused = useRef<HTMLButtonElement>(null);
  const selected = selection?.current ?? selection?.anchor;
  const current = rows.some((row) => row.number === selected)
    ? selected
    : rows[0]?.number;
  useLayoutEffect(() => {
    if (!selection || !focused.current) return;
    focused.current.focus({ preventScroll: true });
    focused.current.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selection]);
  return (
    <tbody inert={inactive}>
      {rows.map((row, index) => (
        <GameLine
          key={row.number}
          open={(background) => open(row.number, background)}
          row={
            single
              ? {
                  inPane: true,
                  selected: picked?.current === row.number,
                  select: () =>
                    pick(selectGames(rows, undefined, row.number, {})),
                }
              : browse && {
                  inPane: !!selectBeforeOpen,
                  selected: selection?.numbers.has(row.number) ?? false,
                  select: (event) =>
                    browse.select(
                      selectGames(rows, selection, row.number, event),
                    ),
                  copy: () => browse.copy(row.number),
                  ...(browse.act && {
                    act: (action) => browse.act?.(row.number, action),
                  }),
                  boards: browse.boards?.(row.number),
                  group: browse.group?.(row.number),
                  preview: () => {
                    browse.select(selectGames(rows, selection, row.number, {}));
                    browse.showPreview?.();
                  },
                }
          }
        >
          <td>
            <button
              type="button"
              data-open-game={browse && !selectBeforeOpen ? undefined : ""}
              aria-label={`${browse ? "Preview" : "Open"} game ${row.number}`}
              ref={
                (single || browse) && current === row.number
                  ? focused
                  : undefined
              }
              tabIndex={
                single || browse ? (current === row.number ? 0 : -1) : undefined
              }
              onKeyDown={(event) => {
                if ((!browse && !single) || event.altKey) return;
                const key = event.key;
                if (key === "Enter") {
                  if (!event.repeat)
                    open(
                      row.number,
                      !!selectBeforeOpen && (event.ctrlKey || event.metaKey),
                    );
                } else if (
                  browse &&
                  (event.ctrlKey || event.metaKey) &&
                  key.toLowerCase() === "c"
                ) {
                  browse.copy(row.number);
                } else if (key === "ArrowUp" || key === "ArrowDown") {
                  const next = rows[index + (key === "ArrowUp" ? -1 : 1)];
                  if (next && single)
                    pick(selectGames(rows, undefined, next.number, {}));
                  else if (next && browse)
                    browse.select(
                      selectGames(rows, selection, next.number, {
                        shiftKey: event.shiftKey,
                      }),
                    );
                } else return;
                event.preventDefault();
                event.stopPropagation();
              }}
            >
              {row.number}
            </button>
          </td>
          {columns.map((column) => (
            <td key={column}>
              {column === columns.at(-1) && renderLast
                ? renderLast(row, row[column] ?? "–")
                : (row[column] ?? "–")}
            </td>
          ))}
          {lastColumn && <td>{lastColumn(row.number)}</td>}
        </GameLine>
      ))}
    </tbody>
  );
}
