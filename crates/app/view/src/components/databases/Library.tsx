import {
  BookOpen,
  ChessKnight,
  Database,
  Ellipsis,
  GraduationCap,
  LayoutGrid,
  List,
  type LucideIcon,
  Mail,
  Star,
  UserRound,
} from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import files from "../../controls/CollectionPage.module.css";
import { FileGroup } from "../../controls/FileGroup";
import { IconButton } from "../../controls/IconButton";
import { Menu, type MenuPoint } from "../../controls/Menu";
import type { CollectionCard } from "../../generated/CollectionCard";
import type { CollectionTag } from "../../generated/CollectionTag";
import type { CollectionUse } from "../../generated/CollectionUse";
import type { DatabaseEntry } from "../../generated/DatabaseEntry";
import type { Side } from "../../generated/Side";
import type { TagEdit } from "../../generated/TagEdit";
import { ask, errorText } from "../../ipc";
import page from "./Library.module.css";
import { chooseView, useLibraryView } from "./libraryView";

export const blankCard: CollectionCard = {
  title: "",
  uses: [],
  favorite: false,
  searches: [],
};
export type Cards = Record<string, CollectionCard>;
export type CardChange = (card: CollectionCard) => CollectionCard;

const repertoires = {
  white: "WhiteRepertoire",
  black: "BlackRepertoire",
} as const;

export function isRepertoireFor(side: Side, card: CollectionCard | undefined) {
  return card?.uses.includes(repertoires[side]) ?? false;
}

export function isRepertoire(card: CollectionCard) {
  return isRepertoireFor("white", card) || isRepertoireFor("black", card);
}

export function isRepertoireForBoth(card: CollectionCard) {
  return isRepertoireFor("white", card) && isRepertoireFor("black", card);
}

const {
  library: pageLibrary,
  groups: pageGroups,
  open: pageOpen,
  name: pageName,
  choices: pageChoices,
  shown: pageShown,
  heading: pageHeading,
  tiles: pageTiles,
  overview: pageOverview,
  columns: pageColumns,
} = page;
const {
  line: filesLine,
  confirmation: filesConfirmation,
  title: filesTitle,
  pathText: filesPathText,
  confirmationActions: filesConfirmationActions,
  button: filesButton,
} = files;
const oneColor = ["White repertoire", "Black repertoire"];
const bothColors = "Repertoire for both colours";
/** The entries of Use as, each with the uses that it stands for. General stands for none. */
const choices: readonly [string, LucideIcon, readonly CollectionUse[]][] = [
  ["My games", UserRound, ["MyGames"]],
  ["White repertoire", ChessKnight, [repertoires.white]],
  ["Black repertoire", ChessKnight, [repertoires.black]],
  [bothColors, ChessKnight, [repertoires.white, repertoires.black]],
  ["Training", GraduationCap, ["Training"]],
  ["Correspondence", Mail, ["Correspondence"]],
  ["Reference", BookOpen, ["Reference"]],
  ["General", Database, []],
];

const isChosen = ({ uses }: CollectionCard, own: readonly CollectionUse[]) =>
  own.length ? own.every((use) => uses.includes(use)) : !uses.length;

/** The ticked entries of Use as. */
export function chosenUses(card: CollectionCard) {
  return choices.flatMap(([name, , own]) =>
    isChosen(card, own) ? [name] : [],
  );
}

/** The card after a click on an entry of Use as. */
export function chooseUse(card: CollectionCard, name: string): CollectionCard {
  const own = choices.find(([choice]) => choice === name)?.[2] ?? [];
  if (!own.length) return { ...card, uses: [] };
  const others = card.uses.filter((use) => !own.includes(use));
  return { ...card, uses: isChosen(card, own) ? others : [...others, ...own] };
}

/** The groups of a database. A repertoire for both colors is not listed for each color too. */
function groupNames(card: CollectionCard) {
  const names = chosenUses(card);
  return isRepertoireForBoth(card)
    ? names.filter((name) => !oneColor.includes(name))
    : names;
}

type Props = {
  listing: ReturnType<typeof groupCollections>;
  entries: DatabaseEntry[];
  versions: ReadonlyMap<string, number>;
  cards: Cards;
  tags: readonly CollectionTag[];
  busy: boolean;
  inspect: (path: string, background?: boolean) => void;
  change: (path: string, change: CardChange) => void;
  editTags: (edit: TagEdit) => void;
  remove: (path: string) => void;
  compose: (paths: string[], name?: string, backup?: boolean) => void;
  train: (path: string) => void;
};
type Active = {
  entry: DatabaseEntry;
  point: MenuPoint;
  submenu?: string | null;
  trigger: HTMLElement;
};
type Edit = { entry: DatabaseEntry; kind: "Rename" | "Merge" | "Tag" };
const editTitles = {
  Rename: "Rename in Files",
  Merge: "Merge into a new database",
  Tag: "New tag",
};
const editActions = {
  Rename: "Save",
  Merge: "Choose destination…",
  Tag: "Create tag",
};

export function displayName(entry: DatabaseEntry, card: CollectionCard) {
  return card.title || entry.name.replace(/\.zobrist$/i, "") || entry.name;
}
/** The day on the player's clock, such as 2026-12-24. */
function isoDay(date: Date) {
  const two = (number: number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
function tagNames(tags: readonly CollectionTag[], path: string) {
  return tags.flatMap(({ name, collections }) =>
    collections.includes(path) ? [name] : [],
  );
}
export function groupCollections(
  entries: DatabaseEntry[],
  cards: Cards,
  repertoire = false,
) {
  const names = new Map<string, number>();
  const groups = new Map<string, DatabaseEntry[]>();
  let count = 0;
  const cardOf = ({ path }: DatabaseEntry) => cards[path] ?? blankCard;
  const favoritesFirst = entries.toSorted(
    (left, right) =>
      Number(cardOf(right).favorite) - Number(cardOf(left).favorite),
  );
  for (const entry of favoritesFirst) {
    const card = cardOf(entry);
    if (repertoire && !isRepertoire(card)) continue;
    const name = displayName(entry, card);
    names.set(name, (names.get(name) ?? 0) + 1);
    count++;
    for (const group of groupNames(card)) {
      if (repertoire && group !== bothColors && !oneColor.includes(group))
        continue;
      groups.set(group, [...(groups.get(group) ?? []), entry]);
    }
  }

  return { groups, names, count, repertoire };
}

/** The number of games in each database that can be read as it is. */
function useGameCounts(
  entries: DatabaseEntry[],
  versions: ReadonlyMap<string, number>,
  wanted: boolean,
) {
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(new Map());
  useEffect(() => {
    if (!wanted) return;
    let current = true;
    const paths = entries.map(({ path }) => path);
    void ask({ type: "CountGames", paths }).then(
      ({ games }) => {
        if (current)
          setCounts(
            new Map(
              paths.flatMap((path, index) => {
                const count = games[index];
                return count == null ? [] : [[path, count] as const];
              }),
            ),
          );
      },
      // The databases stay usable without their numbers.
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [entries, versions, wanted]);
  return counts;
}

export function Library({
  listing: { groups, names, repertoire },
  entries,
  versions,
  cards,
  tags,
  busy,
  inspect,
  change,
  editTags,
  remove,
  compose,
  train,
}: Props) {
  const tiles = useLibraryView() === "Tiles" && !repertoire;
  const counts = useGameCounts(entries, versions, !repertoire);
  const [menu, setMenu] = useState<Active>();
  const [revealError, setRevealError] = useState<{
    path: string;
    message: string;
  }>();
  const [edit, setEdit] = useState<Edit>();
  const [hasSources, setHasSources] = useState(false);
  function show(entry: DatabaseEntry, event: MouseEvent<HTMLElement>) {
    event.preventDefault();
    if (busy) return;
    setRevealError(undefined);
    const trigger = event.currentTarget;
    const rect = trigger.getBoundingClientRect();
    const point =
      event.type === "contextmenu" && event.clientX
        ? { x: event.clientX, y: event.clientY }
        : { x: rect.left, y: rect.bottom };
    setMenu({ entry, point, trigger });
  }
  const selected = menu?.entry;
  const selectedCard = selected
    ? (cards[selected.path] ?? blankCard)
    : blankCard;
  const selectedName = selected ? displayName(selected, selectedCard) : "";
  return (
    <section
      className={`${pageLibrary} ${repertoire ? "" : pageOverview}`}
      aria-label="Databases"
    >
      {!repertoire && (
        <div className={pageHeading}>
          <h2>Databases</h2>
          <IconButton
            name="Tiles"
            icon={LayoutGrid}
            pressed={tiles}
            onClick={() => chooseView("Tiles")}
          />
          <IconButton
            name="List"
            icon={List}
            pressed={!tiles}
            onClick={() => chooseView("List")}
          />
        </div>
      )}
      <div
        className={`${pageGroups} ${repertoire ? "" : tiles ? pageTiles : pageColumns}`}
      >
        {choices.map(([label, Icon]) => {
          // A tile names every use, so it stands once, in the first of its groups.
          const group = (groups.get(label) ?? []).filter(
            ({ path }) =>
              !tiles || groupNames(cards[path] ?? blankCard)[0] === label,
          );
          if (
            repertoire &&
            !busy &&
            groups.size === 1 &&
            !group.length &&
            !groups.has(bothColors) &&
            oneColor.includes(label)
          )
            return (
              <p key={label} className={filesLine}>
                In Files, open a database menu and choose Use as → {label}.
              </p>
            );
          const list = (
            <ul>
              {group.map((entry) => {
                const { path } = entry;
                const card = cards[path] ?? blankCard;
                const name = card.title || entry.name;
                const display = displayName(entry, card);
                const subtitle = (names.get(display) ?? 0) > 1 ? path : "";
                const assigned = tagNames(tags, path);
                const count = counts.get(path);
                const usedAs = (tiles ? groupNames(card) : []).join(" · ");
                const openButton = (
                  <button
                    type="button"
                    className={pageOpen}
                    aria-label={name}
                    aria-description={path}
                    disabled={busy}
                    onClick={(event) =>
                      inspect(path, event.ctrlKey || event.metaKey)
                    }
                    onMouseDown={(event) => {
                      if (event.button === 1) event.preventDefault();
                    }}
                    onAuxClick={(event) => {
                      if (event.button === 1) {
                        event.preventDefault();
                        inspect(path, true);
                      }
                    }}
                  >
                    <Icon aria-hidden="true" />
                    <span>
                      {display}
                      {subtitle && <small>{subtitle}</small>}
                      {assigned.length > 0 && (
                        <small data-tags="">{assigned.join(" · ")}</small>
                      )}
                    </span>
                    {(usedAs || count !== undefined) && (
                      <small data-facts="">
                        {usedAs}
                        {usedAs && count !== undefined && " · "}
                        {count !== undefined && (
                          <data value={count}>
                            {`${count.toLocaleString("en")} ${count === 1 ? "game" : "games"}`}
                          </data>
                        )}
                      </small>
                    )}
                  </button>
                );
                if (repertoire)
                  return (
                    <li key={path}>
                      {openButton}
                      <button
                        type="button"
                        aria-label={`Train ${name}`}
                        aria-description={subtitle || undefined}
                        disabled={busy}
                        onClick={() => train(path)}
                      >
                        <GraduationCap aria-hidden="true" />
                        Train
                      </button>
                    </li>
                  );
                const favorite = () =>
                  change(path, (card) => ({
                    ...card,
                    favorite: !card.favorite,
                  }));
                return (
                  <li key={path} onContextMenu={(event) => show(entry, event)}>
                    {openButton}
                    <button
                      type="button"
                      aria-label={`Favourite ${name}`}
                      aria-description={subtitle || undefined}
                      aria-pressed={card.favorite}
                      title={
                        card.favorite
                          ? "Remove from favourites"
                          : "Add to favourites"
                      }
                      disabled={busy}
                      onClick={favorite}
                    >
                      <Star aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Manage ${name}`}
                      aria-description={subtitle || undefined}
                      aria-haspopup="menu"
                      aria-expanded={menu?.entry.path === path}
                      title="Manage database"
                      disabled={busy}
                      onClick={(event) => show(entry, event)}
                    >
                      <Ellipsis aria-hidden="true" />
                    </button>
                    {revealError?.path === path && (
                      <span role="alert">{revealError.message}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          );
          if (tiles)
            return (
              group.length > 0 && (
                <section key={label} aria-label={label}>
                  {list}
                </section>
              )
            );
          return (
            <FileGroup key={label} label={label} count={group.length}>
              {list}
            </FileGroup>
          );
        })}
      </div>
      {menu && selected && (
        <Menu
          name="Manage database"
          placement={{
            point: menu.point,
            submenu: menu.submenu ?? null,
            onSubmenu: (submenu) => setMenu({ ...menu, submenu }),
          }}
          entries={[
            {
              name: "Open in new tab",
              disabled: busy,
              run: () => inspect(selected.path),
            },
            {
              name: navigator.platform.startsWith("Win")
                ? "Show in Explorer"
                : "Show in file manager",
              disabled: busy,
              run: async () => {
                try {
                  await ask({ type: "RevealDatabase", path: selected.path });
                } catch (error) {
                  setRevealError({
                    path: selected.path,
                    message: errorText(error),
                  });
                }
              },
            },
            {
              name: "Use as",
              entries: choices.map(([name, , own]) => ({
                name,
                checked: isChosen(selectedCard, own),
                // While a choice is saved, a disabled entry would lose the focus.
                disabled: false,
                staysOpen: true,
                run: () =>
                  change(selected.path, (card) => chooseUse(card, name)),
              })),
            },
            {
              name: "Tags",
              entries: [
                ...tags.map(({ name, collections }) => {
                  const assigned = collections.includes(selected.path);
                  return {
                    name,
                    checked: assigned,
                    disabled: busy,
                    run: () =>
                      editTags({
                        Assign: {
                          name,
                          path: selected.path,
                          assigned: !assigned,
                        },
                      }),
                  };
                }),
                ...(tags.length > 0 ? [{ separator: "new tag" }] : []),
                {
                  name: "New tag…",
                  disabled: busy,
                  run: () => setEdit({ kind: "Tag", entry: selected }),
                },
              ],
            },
            ...(tags.length > 0
              ? [
                  {
                    name: "Show in My games",
                    entries: tags.map(({ name, showInMyGames }) => ({
                      name,
                      checked: showInMyGames,
                      disabled: busy,
                      run: () =>
                        editTags({ Show: { name, shown: !showInMyGames } }),
                    })),
                  },
                ]
              : []),
            {
              name: "Rename in Files…",
              disabled: busy,
              run: () => setEdit({ kind: "Rename", entry: selected }),
            },
            { separator: "files" },
            {
              name: "Make a copy…",
              note: "A second database in Files to work on",
              disabled: busy,
              run: () => compose([selected.path], `${selectedName} copy`),
            },
            {
              name: "Merge into a new database…",
              disabled: busy || entries.length < 2,
              run: () => {
                setHasSources(false);
                setEdit({ kind: "Merge", entry: selected });
              },
            },
            {
              name: "Save backup…",
              note: "A dated file to keep safe, not listed in Files",
              disabled: busy,
              run: () =>
                compose(
                  [selected.path],
                  `${selectedName} backup ${isoDay(new Date())}`,
                  true,
                ),
            },
            { separator: "remove" },
            {
              name: "Remove from Files",
              disabled: busy,
              run: () => remove(selected.path),
            },
          ]}
          onClose={() => {
            setMenu(undefined);
            const trigger = menu.trigger;
            if (trigger instanceof HTMLButtonElement) trigger.focus();
            else trigger.querySelector("button")?.focus();
          }}
        />
      )}
      {edit && (
        <dialog
          data-block-file-drop=""
          className={filesConfirmation}
          aria-labelledby="library-action"
          ref={(element) => {
            if (element && !element.open) element.showModal();
          }}
          onClose={() => setEdit(undefined)}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const path = edit.entry.path;
              if (edit.kind === "Rename")
                change(path, (card) => ({
                  ...card,
                  title: String(form.get("title") ?? ""),
                }));
              else if (edit.kind === "Tag")
                editTags({
                  Create: {
                    name: String(form.get("tag") ?? ""),
                    showInMyGames: form.has("shown"),
                    collections: [path],
                  },
                });
              else if (hasSources)
                compose([path, ...form.getAll("sources").map(String)]);
              setEdit(undefined);
            }}
          >
            <h2 id="library-action" className={filesTitle}>
              {editTitles[edit.kind]}
            </h2>
            <p className={filesPathText}>{edit.entry.path}</p>
            {edit.kind === "Tag" ? (
              <>
                <input
                  aria-label="Tag name"
                  className={pageName}
                  name="tag"
                  placeholder="My Blitz Games"
                  required
                  maxLength={64}
                />
                <label className={pageShown}>
                  <input type="checkbox" name="shown" />
                  Show in My games
                </label>
                <p className={filesLine}>
                  The tag is saved in this profile. The database file stays
                  unchanged.
                </p>
              </>
            ) : edit.kind === "Rename" ? (
              <>
                <input
                  aria-label="Display name"
                  className={pageName}
                  name="title"
                  placeholder={edit.entry.name}
                  defaultValue={
                    cards[edit.entry.path]?.title || edit.entry.name
                  }
                  maxLength={120}
                />
                <p className={filesLine}>
                  Clear the name to use the file name. The file stays in place.
                </p>
              </>
            ) : (
              <>
                <p>
                  Append games from these databases in the order shown.
                  Duplicate games are kept. Originals stay unchanged.
                </p>
                <fieldset
                  className={pageChoices}
                  onChange={(event) =>
                    setHasSources(
                      !!event.currentTarget.querySelector("input:checked"),
                    )
                  }
                >
                  <legend>Include</legend>
                  {entries
                    .filter(({ path }) => path !== edit.entry.path)
                    .map(({ path, name }) => (
                      <label key={path}>
                        <input type="checkbox" name="sources" value={path} />
                        <span>
                          {cards[path]?.title || name}
                          <small>{path}</small>
                        </span>
                      </label>
                    ))}
                </fieldset>
              </>
            )}
            <div className={filesConfirmationActions}>
              <button
                className={filesButton}
                type="button"
                onClick={() => setEdit(undefined)}
              >
                Cancel
              </button>
              <button
                className={`${filesButton} mainButton`}
                type="submit"
                disabled={edit.kind === "Merge" && !hasSources}
              >
                {editActions[edit.kind]}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </section>
  );
}
