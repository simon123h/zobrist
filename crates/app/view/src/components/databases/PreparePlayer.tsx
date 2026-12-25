import { ArrowLeft } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import collection from "../../controls/CollectionPage.module.css";
import type { DatabaseGameQuery } from "../../generated/DatabaseGameQuery";
import type { OpeningLine } from "../../generated/OpeningLine";
import type { PlayerRecord } from "../../generated/PlayerRecord";
import type { PreparedOpening } from "../../generated/PreparedOpening";
import type { Side } from "../../generated/Side";
import { DatabaseNames, firstNames } from "./DatabaseNames";
import { activeFilters } from "./FilterGames";
import { useNamePage, usePreparation } from "./gamePage";
import styles from "./PreparePlayer.module.css";

const { button, confirmation, confirmationActions, confirmButton } = collection;
const { refusal, title: heading } = collection;
const { roomy, find, players, sides, note, columns, scroll, list } = styles;
const { figure, share, bar, details, games: gameList, spread } = styles;
const { won, drawn, lost, percent, moves } = styles;

/** What the window shows. The page keeps it, so the window comes back as it was. */
export type Prepared = {
  player: string;
  /** The colour of the opponent. */
  side: Side;
  /** The chosen opening of that colour. Without one the most played shows. */
  opening?: string | null;
};

/** The filters of the page without those that name a player, which this window asks for. */
export function withoutNames(query: DatabaseGameQuery): DatabaseGameQuery {
  return {
    ...query,
    player: null,
    extra: {
      ...query.extra,
      players: [],
      white_player: null,
      black_player: null,
      opponent: "",
      white: "",
      black: "",
    },
    page: 1,
  };
}

const count = (games: number) =>
  `${games.toLocaleString("en")} ${games === 1 ? "game" : "games"}`;
const results = ({ wins, draws, losses }: PlayerRecord) =>
  `${wins} won, ${draws} drawn, ${losses} lost`;

function Score({ record }: { record: PlayerRecord }) {
  const { wins, draws, losses, score } = record;
  return (
    <td className={share} title={results(record)}>
      <span className={bar} aria-hidden="true">
        <span className={won} style={{ flexGrow: wins }} />
        <span className={drawn} style={{ flexGrow: draws }} />
        <span className={lost} style={{ flexGrow: losses }} />
      </span>
      <span className={percent}>{score ?? "–"}</span>
    </td>
  );
}

function OpeningDetails({
  opening,
  openGame,
}: {
  opening: PreparedOpening;
  openGame: (number: number) => void;
}) {
  const { name, variations, most_played, latest } = opening;
  return (
    <section className={details} aria-label={name ?? "Other games"}>
      <h3>{name ?? "Other games"}</h3>
      {most_played.text && (
        <>
          <h4>Most played line</h4>
          <p>{most_played.text}</p>
        </>
      )}
      {variations.some((variation) => variation.name !== null) && (
        <table className={list} aria-label="Variations">
          <thead>
            <tr>
              <th scope="col">Variation</th>
              <th scope="col" className={figure}>
                Games
              </th>
              <th scope="col" className={share}>
                Score
              </th>
            </tr>
          </thead>
          <tbody>
            {variations.map(({ name, moves: { text }, record }) => (
              <tr key={name}>
                <td title={text}>{name ?? "Other lines"}</td>
                <td className={figure}>{record.games.toLocaleString("en")}</td>
                <Score record={record} />
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h4>Latest games</h4>
      <ul className={gameList}>
        {latest.map(({ number, white, black, result, date }) => (
          <li key={number}>
            <button type="button" onClick={() => openGame(number)}>
              <span>
                {white} – {black}
              </span>
              <span>{result}</span>
              <span>{date}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The first step: every player of the games behind the filters. */
function PlayerChoice({
  path,
  games,
  refresh,
  choose,
}: {
  path: string;
  games: DatabaseGameQuery;
  refresh: number;
  choose: (name: string) => void;
}) {
  const [order, setOrder] = useState(firstNames);
  const query = useMemo(
    () => ({ ...order, of: "Players" as const, games }),
    [order, games],
  );
  const answer = useNamePage(path, query, refresh);
  const page = answer?.page;
  const loading = answer?.query !== query || answer.refresh !== refresh;
  const rows = page && typeof page !== "string" ? page.rows : [];
  const total = page && typeof page !== "string" ? page.total : 0;
  let status = `${total.toLocaleString("en")} ${total === 1 ? "player" : "players"}`;
  if (loading) status = "Loading players…";
  else if (total === 0) status = "No matching players";
  else if (total > rows.length)
    status = `The first ${rows.length} of ${status}. Type a name to find the others.`;
  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const first = rows[0];
          if (first && !loading) choose(first.name);
        }}
      >
        <input
          type="search"
          className={find}
          aria-label="Find your opponent"
          placeholder="Find your opponent"
          value={order.find}
          onChange={(event) => setOrder({ ...order, find: event.target.value })}
        />
      </form>
      {typeof page === "string" && !loading ? (
        <p role="alert" className={refusal}>
          {page}
        </p>
      ) : (
        <p role="status" className={note}>
          {status}
        </p>
      )}
      <div className={players}>
        <DatabaseNames
          order={answer?.query ?? query}
          rows={rows}
          updating={loading}
          sortBy={(column) =>
            setOrder({
              ...order,
              sort: column,
              descending:
                order.sort === column ? !order.descending : column !== "Name",
            })
          }
          choose={choose}
        />
      </div>
    </>
  );
}

/** The window that shows how the openings of one player score. */
export function PreparePlayer({
  path,
  query,
  refresh,
  prepared,
  prepare,
  showGames,
  openGame,
  openLine,
  onClose,
}: {
  path: string;
  /** The filters of the page. Those that name a player have no effect. */
  query: DatabaseGameQuery;
  refresh: number;
  /** Without a player the window asks for one. */
  prepared: Prepared | undefined;
  prepare: (next: Prepared | undefined) => void;
  /** Lists the games of the player with this colour on the page. */
  showGames: (player: string, side: Side) => void;
  openGame: (number: number) => void;
  openLine: (line: OpeningLine, yourSide: Side) => void;
  onClose: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const player = prepared?.player;
  const games = useMemo(() => withoutNames(query), [query]);
  const filters = activeFilters(games);
  const question = useMemo(
    () => (player === undefined ? null : { player, games }),
    [player, games],
  );
  const answer = usePreparation(path, question, refresh);
  const current = answer?.query === question && answer?.refresh === refresh;
  const found = current ? answer.page : undefined;
  const shown =
    prepared && found && typeof found !== "string"
      ? found[prepared.side]
      : undefined;
  const opening =
    shown?.openings.find(({ name }) => name === prepared?.opening) ??
    shown?.openings[0];

  // The first field takes the focus in each step, or the first button where there is no field.
  const choosing = !prepared;
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    node
      .querySelector<HTMLElement>(
        choosing ? "input" : 'button[aria-pressed="true"]',
      )
      ?.focus();
  }, [choosing]);

  return (
    <dialog
      ref={dialog}
      data-block-file-drop=""
      className={`${confirmation} ${roomy}`}
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <h2 id={`${id}-title`} className={heading}>
        {prepared
          ? `Prepare against ${prepared.player}`
          : "Prepare against a player"}
      </h2>
      {filters.length > 0 && (
        <p className={note}>
          Only games behind the filters count:{" "}
          {filters.map(({ text }) => text).join(", ")}
        </p>
      )}
      {!prepared && (
        <PlayerChoice
          path={path}
          games={games}
          refresh={refresh}
          choose={(name) => prepare({ player: name, side: "black" })}
        />
      )}
      {prepared && (
        <>
          <fieldset className={sides} aria-label="Your colour">
            {(["black", "white"] as const).map((side) => (
              <button
                key={side}
                type="button"
                className={button}
                aria-pressed={prepared.side === side}
                onClick={() => prepare({ player: prepared.player, side })}
              >
                {side === "black" ? "You play White" : "You play Black"}
              </button>
            ))}
          </fieldset>
          {typeof found === "string" ? (
            <p role="alert" className={refusal}>
              {found}
            </p>
          ) : (
            <p role="status" className={note}>
              {!shown
                ? "Sorting the games by opening…"
                : shown.record.games === 0
                  ? `No games of ${prepared.player} with ${prepared.side === "black" ? "Black" : "White"}`
                  : `${count(shown.record.games)} with ${prepared.side === "black" ? "Black" : "White"}: ${results(shown.record)}. Every score is that of ${prepared.player}.`}
            </p>
          )}
          {shown && opening && (
            <div className={columns}>
              <div className={scroll}>
                <table className={list} aria-label="Openings">
                  <thead>
                    <tr>
                      <th scope="col">Opening</th>
                      <th scope="col" className={figure}>
                        Games
                      </th>
                      <th scope="col" className={share}>
                        Score
                      </th>
                      <th scope="col" className={figure}>
                        Last
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.openings.map((row) => {
                      const choose = () =>
                        prepare({ ...prepared, opening: row.name });
                      return (
                        // The button inside answers the keyboard.
                        <tr
                          key={row.name}
                          aria-selected={row === opening}
                          onClick={choose}
                        >
                          <td
                            title={`${row.name ?? "Other games"} ${row.moves.text}`}
                          >
                            <button type="button">
                              {row.name ?? "Other games"}{" "}
                              <span className={moves}>{row.moves.text}</span>
                            </button>
                          </td>
                          <td className={figure}>
                            {row.record.games.toLocaleString("en")}
                          </td>
                          <Score record={row.record} />
                          <td className={figure}>
                            {row.record.last_year ?? "–"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <OpeningDetails
                key={opening.name}
                opening={opening}
                openGame={openGame}
              />
            </div>
          )}
        </>
      )}
      <div className={confirmationActions}>
        {prepared && (
          <button
            type="button"
            className={`${button} ${spread}`}
            onClick={() => prepare(undefined)}
          >
            <ArrowLeft aria-hidden="true" />
            Other player
          </button>
        )}
        <button type="button" className={button} onClick={onClose}>
          Close
        </button>
        {prepared && (
          <>
            <button
              type="button"
              className={button}
              disabled={!shown?.record.games}
              onClick={() => showGames(prepared.player, prepared.side)}
            >
              Show games
            </button>
            <button
              type="button"
              className={`${button} ${confirmButton}`}
              disabled={!opening?.most_played.plies}
              onClick={() =>
                opening &&
                openLine(
                  opening.most_played,
                  prepared.side === "white" ? "black" : "white",
                )
              }
            >
              Open on the board
            </button>
          </>
        )}
      </div>
    </dialog>
  );
}
