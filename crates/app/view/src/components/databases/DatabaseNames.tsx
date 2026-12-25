import { type KeyboardEvent, useRef } from "react";
import files from "../../controls/CollectionPage.module.css";
import styles from "../../controls/DocumentPage.module.css";
import type { DatabaseNameColumn } from "../../generated/DatabaseNameColumn";
import type { DatabaseNameQuery } from "../../generated/DatabaseNameQuery";
import type { DatabaseNameRow } from "../../generated/DatabaseNameRow";

const { table, tableWidth, sort, figure, span } = styles;
const { list } = files;

export type NameOrder = Omit<DatabaseNameQuery, "games" | "of">;
export const firstNames: NameOrder = {
  find: "",
  sort: "Games",
  descending: true,
  page: 1,
};

function columns(of: DatabaseNameQuery["of"]) {
  const players = of === "Players";
  return [
    { key: "Name", title: players ? "Player" : "Tournament", width: undefined },
    { key: "Games", title: "Games", width: figure },
    { key: "Score", title: players ? "Score" : "White score", width: figure },
    {
      key: "Elo",
      title: players ? "Highest Elo" : "Average Elo",
      width: figure,
    },
    { key: "Years", title: "Years", width: span },
  ] satisfies {
    key: DatabaseNameColumn;
    title: string;
    width: string | undefined;
  }[];
}

/** The players or tournaments behind the filters. Choosing one lists its games. */
export function DatabaseNames({
  order,
  rows,
  updating,
  sortBy,
  choose,
}: {
  /** The order of the visible rows. */
  order: Pick<DatabaseNameQuery, "of" | "sort" | "descending">;
  rows: DatabaseNameRow[];
  updating: boolean;
  sortBy: (column: DatabaseNameColumn) => void;
  choose: (name: string) => void;
}) {
  const body = useRef<HTMLTableSectionElement>(null);
  function walk(event: KeyboardEvent, index: number) {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    body.current?.rows[index + step]?.querySelector("button")?.focus();
  }
  return (
    <div className={tableWidth}>
      <div className={table}>
        <table className={list} aria-label={order.of} aria-busy={updating}>
          <thead>
            <tr>
              {columns(order.of).map(({ key, title, width }) => {
                const sorted = order.sort === key;
                return (
                  <th
                    key={key}
                    scope="col"
                    className={width}
                    aria-sort={
                      sorted
                        ? order.descending
                          ? "descending"
                          : "ascending"
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      className={sort}
                      onClick={() => sortBy(key)}
                    >
                      {title}
                      {sorted && (
                        <span aria-hidden="true">
                          {order.descending ? "▾" : "▴"}
                        </span>
                      )}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody inert={updating} ref={body}>
            {rows.map(({ name, games, score, elo, years }, index) => (
              // The button inside answers the keyboard.
              <tr key={name} onClick={() => choose(name)}>
                <td title={name}>
                  <button
                    type="button"
                    onKeyDown={(event) => walk(event, index)}
                  >
                    {name}
                  </button>
                </td>
                <td>{games.toLocaleString("en")}</td>
                <td>{score ?? "–"}</td>
                <td>{elo ?? "–"}</td>
                <td>
                  {years
                    ? years[0] === years[1]
                      ? years[0]
                      : `${years[0]}–${years[1]}`
                    : "–"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
