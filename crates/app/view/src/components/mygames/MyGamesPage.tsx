import { ChevronDown, Download, UserRoundCheck } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { LibraryRevision, type PageApp } from "../../component";
import { Menu } from "../../controls/Menu";
import type { CollectionCard } from "../../generated/CollectionCard";
import type { CollectionTag } from "../../generated/CollectionTag";
import type { DatabaseEntry } from "../../generated/DatabaseEntry";
import { ask, errorText } from "../../ipc";
import styles from "./MyGamesPage.module.css";

const {
  bar,
  popup,
  trigger,
  content,
  rows: rowList,
  open: openRow,
  refusal,
} = styles;

type ImportService = "Lichess" | "Chess.com";

export type MyGamesRow = {
  path: string;
  /** The name that Files reads out for the collection. */
  name: string;
  title: string;
  /** The path, when another row has the same title. */
  subtitle: string;
  /** The names of the player's tags on the collection. */
  tags: string[];
};

/**
 * The collections of Files that belong on this page, each one once: those used as My games
 * and those with a tag that is shown here. Files keeps the only list.
 */
export function myGamesRows(
  entries: readonly DatabaseEntry[],
  cards: { readonly [path in string]?: CollectionCard },
  tags: readonly CollectionTag[],
): MyGamesRow[] {
  const titles = new Map<string, number>();
  const shown = entries.flatMap((entry) => {
    const card = cards[entry.path];
    const assigned = tags.filter(({ collections }) =>
      collections.includes(entry.path),
    );
    if (
      !card?.uses.includes("MyGames") &&
      !assigned.some(({ showInMyGames }) => showInMyGames)
    )
      return [];
    const name = card?.title || entry.name;
    const title = card?.title || entry.name.replace(/\.zobrist$/i, "") || name;
    titles.set(title, (titles.get(title) ?? 0) + 1);
    return [
      {
        path: entry.path,
        name,
        title,
        tags: assigned.map((tag) => tag.name),
      },
    ];
  });
  return shown.map((row) => ({
    ...row,
    subtitle: (titles.get(row.title) ?? 0) > 1 ? row.path : "",
  }));
}

export function MyGamesList({
  rows,
  open,
  importFrom,
}: {
  rows: readonly MyGamesRow[];
  open: (row: MyGamesRow, background: boolean) => void;
  importFrom: (service: ImportService) => void;
}) {
  if (rows.length === 0)
    return (
      <div className="emptyState">
        <UserRoundCheck aria-hidden="true" />
        <h2>Bring your own games together</h2>
        <p role="status">
          No databases here yet. Import your games, or open the menu of a
          database in Files and choose Use as, then My games, or add a tag that
          shows in My games.
        </p>
        <div>
          <button
            type="button"
            className="actionButton"
            onClick={() => importFrom("Lichess")}
          >
            Import from Lichess
          </button>
          <button
            type="button"
            className="actionButton"
            onClick={() => importFrom("Chess.com")}
          >
            Import from Chess.com
          </button>
        </div>
      </div>
    );
  return (
    <ul className={rowList} aria-label="My games databases">
      {rows.map((row) => (
        <li key={row.path}>
          <button
            type="button"
            className={openRow}
            aria-label={row.name}
            aria-description={row.path}
            onClick={(event) => open(row, event.ctrlKey || event.metaKey)}
            onMouseDown={(event) => {
              if (event.button === 1) event.preventDefault();
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                open(row, true);
              }
            }}
          >
            <UserRoundCheck aria-hidden="true" />
            <span>
              {row.title}
              {row.subtitle && <small>{row.subtitle}</small>}
              {row.tags.length > 0 && (
                <small data-tags="">{row.tags.join(" · ")}</small>
              )}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

type Listing = { rows: MyGamesRow[] } | { error: string };

async function readListing(): Promise<Listing> {
  try {
    const [{ entries }, { cards, tags }] = await Promise.all([
      ask({ type: "ListDatabases" }),
      ask({ type: "LibraryCards" }),
    ]);
    return { rows: myGamesRows(entries, cards, tags) };
  } catch (cause) {
    return { error: errorText(cause) };
  }
}

export function MyGamesPage({
  app,
  active,
}: {
  app: PageApp;
  active: boolean;
}) {
  const titles = useRef<HTMLDivElement>(null);
  const library = useContext(LibraryRevision);
  const [listing, setListing] = useState<Listing>();
  const [menu, setMenu] = useState(false);
  const importFrom = (place: ImportService) =>
    app.tell("openImport", { place, part: "Your games" });

  // Files may have changed a role, a name or the list since the last visit.
  useEffect(() => {
    if (!active) return;
    let current = true;
    void readListing().then((next) => {
      if (current) setListing(next);
    });
    return () => {
      current = false;
    };
  }, [active, library]);

  return (
    <>
      <div role="toolbar" aria-label="My games" className={bar}>
        <div className={popup} ref={titles}>
          <button
            type="button"
            className={trigger}
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
          >
            <Download aria-hidden="true" />
            Import
            <ChevronDown aria-hidden="true" />
          </button>
          {menu && (
            <Menu
              name="Import"
              entries={[
                {
                  name: "Import from Lichess",
                  disabled: false,
                  run: () => importFrom("Lichess"),
                },
                {
                  name: "Import from Chess.com",
                  disabled: false,
                  run: () => importFrom("Chess.com"),
                },
              ]}
              placement={{ titles }}
              onClose={(reason) => {
                if (reason === "dismiss")
                  titles.current?.querySelector("button")?.focus();
                setMenu(false);
              }}
            />
          )}
        </div>
      </div>
      <div className={content}>
        {listing && "error" in listing ? (
          <p role="alert" className={refusal}>
            {listing.error}
          </p>
        ) : (
          listing && (
            <MyGamesList
              rows={listing.rows}
              open={({ path, title }, background) =>
                app.tell("openDatabase", { path, title, background })
              }
              importFrom={importFrom}
            />
          )
        )}
      </div>
    </>
  );
}
