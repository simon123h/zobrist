import { Bookmark, X } from "lucide-react";
import { type KeyboardEvent, useId, useState } from "react";
import collection from "../../controls/CollectionPage.module.css";
import { noFilters, noMaterial, noPosition } from "../../controls/gameQuery";
import type { CollectionCard } from "../../generated/CollectionCard";
import type { DatabaseGameQuery } from "../../generated/DatabaseGameQuery";
import type { HeaderFilters } from "../../generated/HeaderFilters";
import type { RatedPlayers } from "../../generated/RatedPlayers";
import { errorText } from "../../ipc";
import { AnnotationFields, activeAnnotations } from "./FilterAnnotations";
import styles from "./FilterGames.module.css";
import { activeMaterial, MaterialFields } from "./FilterMaterial";
import { activePosition, PositionFields } from "./FilterPosition";
import { useGamePage } from "./gamePage";

const { button, confirmation, confirmationActions, confirmButton } = collection;
const { refusal, title } = collection;
const { bar, chip, roomy, saved, fields, range, wide } = styles;
const { choices, naming, actions, spread, tabs, pages } = styles;

const pageNames = ["Game", "Annotations", "Material", "Position"] as const;
type PageName = (typeof pageNames)[number];

const ratedPlayers: Record<RatedPlayers, string> = {
  Both: "both players",
  One: "at least one player",
  Average: "average",
};
const resultNames = [
  ["1-0", "1-0"],
  ["1/2-1/2", "1/2-1/2"],
  ["0-1", "0-1"],
  ["*", "Unfinished"],
] as const;

function span(from: string | number | null, through: string | number | null) {
  if (!from && from !== 0) return `through ${through}`;
  if (!through && through !== 0) return `from ${from}`;
  return from === through ? `${from}` : `${from}–${through}`;
}

type ActiveFilter = {
  text: string;
  without: DatabaseGameQuery;
  page: PageName;
};

/** The players and the tournament chosen in their lists. The filter window has no field for them. */
function chosenNames(query: DatabaseGameQuery): ActiveFilter[] {
  const { extra } = query;
  const chosen = (
    text: string,
    change: Partial<HeaderFilters>,
  ): ActiveFilter => ({
    text,
    without: { ...query, extra: { ...extra, ...change }, page: 1 },
    page: "Game",
  });
  return [
    ...extra.players.map((name) =>
      chosen(`Player is ${name}`, {
        players: extra.players.filter((other) => other !== name),
      }),
    ),
    ...(extra.white_player === null
      ? []
      : [chosen(`White is ${extra.white_player}`, { white_player: null })]),
    ...(extra.black_player === null
      ? []
      : [chosen(`Black is ${extra.black_player}`, { black_player: null })]),
    ...(extra.tournament === null
      ? []
      : [chosen(`Tournament is ${extra.tournament}`, { tournament: null })]),
  ];
}

/** The filters in effect, each with the query that lacks only this one. */
export function activeFilters(query: DatabaseGameQuery) {
  const { player, event, extra, annotations, material, position } = query;
  const found = chosenNames(query);
  const add = (
    text: string,
    change: Partial<DatabaseGameQuery>,
    page: PageName = "Game",
  ) => found.push({ text, without: { ...query, ...change, page: 1 }, page });
  const addExtra = (text: string, change: Partial<HeaderFilters>) =>
    add(text, { extra: { ...extra, ...change } });
  if (player) add(`Player: ${player}`, { player: null });
  if (extra.opponent) addExtra(`Opponent: ${extra.opponent}`, { opponent: "" });
  if (extra.white) addExtra(`White: ${extra.white}`, { white: "" });
  if (extra.black) addExtra(`Black: ${extra.black}`, { black: "" });
  if (event) add(`Event: ${event}`, { event: null });
  if (extra.since !== null || extra.until !== null)
    addExtra(`Year ${span(extra.since, extra.until)}`, {
      since: null,
      until: null,
    });
  if (extra.eco_from || extra.eco_through)
    addExtra(`ECO ${span(extra.eco_from, extra.eco_through)}`, {
      eco_from: "",
      eco_through: "",
    });
  if (extra.elo_from !== null || extra.elo_through !== null)
    addExtra(
      `Elo ${span(extra.elo_from, extra.elo_through)}, ${ratedPlayers[extra.elo_of]}`,
      { elo_from: null, elo_through: null, elo_of: "Both" },
    );
  if (extra.results.length > 0) {
    const names = resultNames.filter(([value]) =>
      extra.results.includes(value),
    );
    addExtra(names.map(([, name]) => name).join(" or "), { results: [] });
  }
  for (const [text, without] of activeAnnotations(annotations))
    add(text, { annotations: without }, "Annotations");
  const pieces = activeMaterial(material);
  if (pieces) add(pieces, { material: noMaterial }, "Material");
  const placed = activePosition(position);
  if (placed) add(placed, { position: noPosition }, "Position");
  return found;
}

/** The saved searches and the filters in effect. Without any it takes no room. */
export function FilterBar({
  query,
  card,
  apply,
}: {
  query: DatabaseGameQuery;
  card: CollectionCard;
  apply: (query: DatabaseGameQuery) => void;
}) {
  const active = activeFilters(query);
  if (active.length + card.searches.length === 0) return null;
  return (
    <fieldset className={bar} aria-label="Searches and filters">
      {card.searches.map((search) => (
        <button
          key={search.name}
          type="button"
          title={`Show the saved search ${search.name}`}
          onClick={() => apply({ ...search.query, page: 1 })}
        >
          <Bookmark aria-hidden="true" />
          {search.name}
        </button>
      ))}
      <FilterChips filters={active} apply={apply} />
    </fieldset>
  );
}

function FilterChips({
  filters,
  apply,
}: {
  filters: ActiveFilter[];
  apply: (query: DatabaseGameQuery) => void;
}) {
  return filters.map(({ text, without }) => (
    <span key={text} className={chip}>
      {text}
      <button
        type="button"
        aria-label={`Remove filter ${text}`}
        title="Remove filter"
        onClick={() => apply(without)}
      >
        <X aria-hidden="true" />
      </button>
    </span>
  ));
}

// A function of its own runs only when the field appears, not on every render.
function focusField(field: HTMLInputElement | null) {
  field?.focus();
}

/** The window with all filters. The list behind it changes only when they are applied. */
export function FilterGames({
  path,
  query,
  refresh,
  card,
  saveCard,
  busy,
  apply,
  onClose,
}: {
  path: string;
  query: DatabaseGameQuery;
  refresh: number;
  card: CollectionCard;
  saveCard: (card: CollectionCard) => Promise<void>;
  busy: boolean;
  apply: (query: DatabaseGameQuery) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState({ ...query, page: 1 });
  const [shown, setShown] = useState<PageName>("Game");
  const [label, setLabel] = useState<string>();
  const [failure, setFailure] = useState("");
  const { extra } = draft;
  const chosen = chosenNames(draft);
  const answer = useGamePage(path, draft, refresh);
  const games = answer?.query === draft ? answer.page : undefined;
  const refused = typeof games === "string" ? games : "";
  const total = typeof games === "object" ? games.total : undefined;
  const name = label?.trim() ?? "";
  const taken = card.searches.some(
    (search) => search.name.toLowerCase() === name.toLowerCase(),
  );

  function change(next: Partial<HeaderFilters>) {
    setDraft({ ...draft, extra: { ...extra, ...next } });
  }
  const active = activeFilters(draft);
  function chooseTab(event: KeyboardEvent<HTMLDivElement>) {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = pageNames.indexOf(shown) + step + pageNames.length;
    const next = pageNames[index % pageNames.length];
    if (!next) return;
    setShown(next);
    document.getElementById(`${id}-${next}`)?.focus();
  }
  // Every page keeps its place in the window, which so has the same size on all of them.
  const page = (name: PageName) => ({
    id: `${id}-${name}-page`,
    role: "tabpanel",
    "aria-labelledby": `${id}-${name}`,
    className: fields,
    inert: shown !== name,
  });
  async function save(searches: CollectionCard["searches"]) {
    setFailure("");
    try {
      await saveCard({ ...card, searches });
      return true;
    } catch (cause) {
      setFailure(errorText(cause));
      return false;
    }
  }
  const text = (key: "opponent" | "white" | "black", caption: string) => (
    <label>
      {caption}
      <input
        type="text"
        placeholder={key === "opponent" ? "Either colour" : undefined}
        value={extra[key]}
        onChange={(event) => change({ [key]: event.target.value })}
      />
    </label>
  );
  const number = (
    key: "since" | "until" | "elo_from" | "elo_through",
    caption: string,
  ) => (
    <input
      type="text"
      aria-label={caption}
      placeholder={/from/i.test(caption) ? "From" : "Through"}
      inputMode="numeric"
      maxLength={4}
      value={extra[key] ?? ""}
      onChange={({ target: { value } }) => {
        if (/^\d{0,4}$/.test(value))
          change({ [key]: value ? Number(value) : null });
      }}
    />
  );
  const code = (key: "eco_from" | "eco_through", caption: string) => (
    <input
      type="text"
      aria-label={caption}
      placeholder={key === "eco_from" ? "A00" : "E99"}
      maxLength={3}
      value={extra[key]}
      onChange={(event) => change({ [key]: event.target.value.toUpperCase() })}
    />
  );

  return (
    <dialog
      data-block-file-drop=""
      className={`${confirmation} ${roomy}`}
      aria-labelledby={`${id}-title`}
      ref={(node) => {
        if (!node || node.open) return;
        node.showModal();
        node.querySelector("input")?.focus();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <h2 id={`${id}-title`} className={title}>
        Filter games
      </h2>
      {card.searches.length > 0 && (
        <fieldset className={saved} aria-label="Saved searches">
          {card.searches.map((search) => (
            <span key={search.name} className={chip}>
              <button
                type="button"
                title="Fill in this search"
                onClick={() => setDraft({ ...search.query, page: 1 })}
              >
                <Bookmark aria-hidden="true" />
                {search.name}
              </button>
              <button
                type="button"
                disabled={busy}
                title="Remove saved search"
                aria-label={`Remove saved search ${search.name}`}
                onClick={() =>
                  void save(card.searches.filter((other) => other !== search))
                }
              >
                <X aria-hidden="true" />
              </button>
            </span>
          ))}
        </fieldset>
      )}
      {chosen.length > 0 && (
        <fieldset className={bar} aria-label="Chosen names">
          <FilterChips filters={chosen} apply={setDraft} />
        </fieldset>
      )}
      <div
        role="tablist"
        aria-label="Filters"
        className={tabs}
        onKeyDown={chooseTab}
      >
        {pageNames.map((name) => {
          const used = active.some((filter) => filter.page === name);
          return (
            <button
              key={name}
              id={`${id}-${name}`}
              type="button"
              role="tab"
              aria-selected={shown === name}
              aria-controls={`${id}-${name}-page`}
              tabIndex={shown === name ? 0 : -1}
              title={used ? "Has active filters" : undefined}
              data-used={used || undefined}
              onClick={() => setShown(name)}
            >
              {name}
            </button>
          );
        })}
      </div>
      <form
        id={id}
        className={pages}
        onSubmit={(event) => {
          event.preventDefault();
          if (!refused) apply(draft);
        }}
      >
        <div {...page("Game")}>
          <label>
            Player
            <input
              type="text"
              placeholder="Either colour"
              value={draft.player ?? ""}
              onChange={(event) =>
                setDraft({ ...draft, player: event.target.value || null })
              }
            />
          </label>
          {text("opponent", "Opponent")}
          {text("white", "White")}
          {text("black", "Black")}
          <label className={wide}>
            Event
            <input
              type="text"
              value={draft.event ?? ""}
              onChange={(event) =>
                setDraft({ ...draft, event: event.target.value || null })
              }
            />
          </label>
          <fieldset>
            <legend>Years</legend>
            <div className={range}>
              {number("since", "From year")}
              {number("until", "Through year")}
            </div>
          </fieldset>
          <fieldset>
            <legend>ECO codes</legend>
            <div className={range}>
              {code("eco_from", "From ECO code")}
              {code("eco_through", "Through ECO code")}
            </div>
          </fieldset>
          <fieldset>
            <legend>Elo</legend>
            <div className={range}>
              {number("elo_from", "From Elo")}
              {number("elo_through", "Through Elo")}
            </div>
          </fieldset>
          <label>
            Elo of
            <select
              value={extra.elo_of}
              onChange={(event) => {
                const { value } = event.target;
                if (value === "Both" || value === "One" || value === "Average")
                  change({ elo_of: value });
              }}
            >
              <option value="Both">Both players</option>
              <option value="One">At least one player</option>
              <option value="Average">Average of both players</option>
            </select>
          </label>
          <fieldset className={wide}>
            <legend>Results</legend>
            <div className={choices}>
              {resultNames.map(([value, caption]) => {
                const checked = extra.results.includes(value);
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={checked}
                    onClick={() =>
                      change({
                        results: checked
                          ? extra.results.filter((other) => other !== value)
                          : [...extra.results, value],
                      })
                    }
                  >
                    {caption}
                  </button>
                );
              })}
            </div>
          </fieldset>
        </div>
        <div {...page("Annotations")}>
          <AnnotationFields
            annotations={draft.annotations}
            change={(next) =>
              setDraft({
                ...draft,
                annotations: { ...draft.annotations, ...next },
              })
            }
          />
        </div>
        <div {...page("Material")}>
          <MaterialFields
            material={draft.material}
            change={(next) =>
              setDraft({ ...draft, material: { ...draft.material, ...next } })
            }
          />
        </div>
        <div {...page("Position")}>
          <PositionFields
            position={draft.position}
            change={(next) =>
              setDraft({ ...draft, position: { ...draft.position, ...next } })
            }
          />
        </div>
      </form>
      {label !== undefined && (
        <form
          className={naming}
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy || !name || taken || total === undefined) return;
            if (await save([...card.searches, { name, query: draft }]))
              setLabel(undefined);
          }}
        >
          <label>
            Search name
            <input
              type="text"
              required
              ref={focusField}
              disabled={busy}
              maxLength={60}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className={button}
            disabled={busy || !name || taken || total === undefined}
          >
            Save filters and sort
          </button>
          {taken && <p className={refusal}>Choose a different name.</p>}
        </form>
      )}
      {(failure || refused) && (
        <p role="alert" className={refusal}>
          {failure || refused}
        </p>
      )}
      <div className={`${confirmationActions} ${actions}`}>
        <button
          type="button"
          className={button}
          onClick={() => setDraft({ ...draft, ...noFilters })}
        >
          Reset
        </button>
        <button
          type="button"
          className={`${button} ${spread}`}
          aria-expanded={label !== undefined}
          disabled={busy}
          onClick={() => setLabel(label === undefined ? "" : undefined)}
        >
          Save search…
        </button>
        <button type="button" className={button} onClick={onClose}>
          Cancel
        </button>
        <button
          type="submit"
          form={id}
          className={`${button} ${confirmButton}`}
          disabled={!!refused}
        >
          {total === undefined
            ? "Show games"
            : `Show ${total} ${total === 1 ? "game" : "games"}`}
        </button>
      </div>
    </dialog>
  );
}
