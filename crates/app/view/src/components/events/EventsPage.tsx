import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Database,
  Ellipsis,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { type PageApp, PreviewBoard } from "../../component";
import { GameLine } from "../../controls/GameRows";
import { IconButton } from "../../controls/IconButton";
import { Menu, type MenuPoint } from "../../controls/Menu";
import type { BroadcastEvent } from "../../generated/BroadcastEvent";
import type { BroadcastGame } from "../../generated/BroadcastGame";
import type { BroadcastRound } from "../../generated/BroadcastRound";
import type { Side } from "../../generated/Side";
import { ask, errorText } from "../../ipc";
import {
  followBroadcast,
  type LoadedRound,
  moreBroadcasts,
  recentLimit,
  type Selection,
  searchBroadcasts,
  selectBroadcast,
} from "./broadcasts";
import styles from "./EventsPage.module.css";
import { SaveGames, type SaveTarget } from "./SaveGames";

const {
  page,
  toolbar,
  scope,
  searchField,
  tournaments,
  compact,
  body,
  eventHeader,
  controls,
  feedError,
  boards,
  player,
  clock,
  tools,
  book,
  pager,
  footer,
  results,
  summary,
  eventLink,
  score,
  notice,
} = styles;

/** Polling rests while the window is hidden. */
export function useVisible() {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

function useBroadcast<T extends { error: string | null }>(
  key: string | undefined,
  request: () => Promise<T>,
  receive: (answer: T) => void,
  interval?: number,
) {
  const [problem, report] = useState<{ key: string; message: string }>();
  const [retry, refresh] = useState(0);
  const start = useEffectEvent((key: string) => {
    const failed = (message: string) => report({ key, message });
    return followBroadcast(
      request,
      (answer) => {
        if (answer.error) failed(answer.error);
        else {
          report(undefined);
          receive(answer);
        }
      },
      failed,
      interval,
    );
  });
  useEffect(() => {
    return key ? start(key) : undefined;
  }, [key, interval, retry]);
  if (!problem || problem.key !== key) return null;
  return (
    <div className={feedError} role="alert">
      {problem.message}
      <button
        className="actionButton"
        type="button"
        onClick={() => {
          report(undefined);
          refresh(retry + 1);
        }}
      >
        Retry
      </button>
    </div>
  );
}

function Player({ game, side }: { game: BroadcastGame; side: Side }) {
  const white = side === "white";
  const name = game[side];
  const rating = white ? game.whiteElo : game.blackElo;
  const time = white ? game.whiteClock : game.blackClock;
  const result =
    game.result === "*"
      ? time
      : game.result === "1/2-1/2"
        ? "½"
        : game.result.split("-")[white ? 0 : 1];
  return (
    <span className={player} data-side={side}>
      <strong title={name}>{name.split(",")[0]}</strong>
      <span>{rating}</span>
      {result && (
        <span
          className={clock}
          data-running={game.result === "*" && game.turn === side}
        >
          {result}
        </span>
      )}
    </span>
  );
}

export function RoundBoards({
  games,
  active = true,
  open,
  save,
}: {
  games: BroadcastGame[];
  active?: boolean;
  open: (index: number, repertoire: boolean, background: boolean) => void;
  save: (index: number) => void;
}) {
  const Board = use(PreviewBoard);
  const grid = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(3);
  const [first, move] = useState(0);
  useLayoutEffect(() => {
    const element = grid.current;
    if (!element) return;
    const sizes = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const width = entry.contentRect.width;
      setColumns(width < 510 ? 1 : width < 790 ? 2 : 3);
    });
    sizes.observe(element);
    return () => sizes.disconnect();
  }, [active]);
  if (!active) return null;
  const start =
    Math.floor(Math.min(first, games.length - 1) / columns) * columns;
  const end = Math.min(start + columns, games.length);
  return (
    <>
      <div
        className={boards}
        ref={grid}
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0,1fr))` }}
      >
        {games.slice(start, end).map((game, offset) => {
          const index = start + offset;
          const title = `Open game · ${game.white} – ${game.black}`;
          return (
            <article key={index}>
              <GameLine
                button={{
                  title: game.opening || title,
                  "aria-label": title,
                  disabled: false,
                }}
                open={(background) => open(index, false, background)}
              >
                <Player game={game} side="black" />
                {Board && (
                  <Board
                    fen={game.fen}
                    bottomSide="white"
                    lastMove={game.lastMove}
                  />
                )}
                <Player game={game} side="white" />
              </GameLine>
              <div className={tools}>
                {game.repertoire && (
                  <button
                    className={book}
                    type="button"
                    onClick={() => open(index, true, false)}
                  >
                    <BookOpen aria-hidden="true" /> Your repertoire ·{" "}
                    {game.repertoire}
                  </button>
                )}
                <IconButton
                  name="Save game to database…"
                  icon={Database}
                  onClick={() => save(index)}
                />
              </div>
            </article>
          );
        })}
      </div>
      {games.length > columns && (
        <div className={pager}>
          <IconButton
            name="Previous boards"
            icon={ChevronLeft}
            disabled={!start}
            onClick={() => move(start - columns)}
          />
          {columns === 1 ? `Board ${start + 1}` : `Boards ${start + 1}–${end}`}{" "}
          of {games.length}
          <IconButton
            name="Next boards"
            icon={ChevronRight}
            disabled={end >= games.length}
            onClick={() => move(end)}
          />
        </div>
      )}
    </>
  );
}

export function EventsPage({
  app,
  active = true,
}: {
  app: PageApp;
  active?: boolean;
}) {
  const [events, setEvents] = useState<BroadcastEvent[]>();
  const [selection, select] = useState<Selection>("Live");
  const [schedule, setSchedule] = useState<{
    eventId: string;
    rounds: BroadcastRound[];
  }>();
  const [recent, remember] = useState<LoadedRound[]>([]);
  const [search, query] = useState("");
  const [{ queue, after }, scan] = useState<{
    queue: BroadcastEvent[];
    after?: string;
  }>({ queue: [] });
  const [menu, setMenu] = useState<{
    point: MenuPoint;
    trigger: HTMLButtonElement;
  }>();
  const [target, save] = useState<SaveTarget>();
  const [message, tell] = useState("");
  const [revision, refresh] = useState(0);
  const strip = useRef<HTMLFieldSetElement>(null);
  const searching = !!search.trim();
  const running = useVisible() && active;
  const { live, tabs, event } = selectBroadcast(events ?? [], selection);
  const options =
    event && schedule?.eventId === event.id ? schedule.rounds : [];
  const rounds = event
    ? [...options.filter((item) => item.id !== event.round.id), event.round]
    : [];
  const round =
    (typeof selection !== "string" &&
      rounds.find((item) => item.id === selection.roundId)) ||
    event?.round;
  const loaded = recent.find((item) => item.round.id === round?.id);
  const loadEvent = searching ? queue[0] : event;
  const loadRound = searching ? queue[0]?.round : round;

  useLayoutEffect(() => {
    if (active && !searching && event?.id)
      strip.current
        ?.querySelector('[aria-pressed="true"]')
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, searching, event?.id]);

  const eventError = useBroadcast(
    running ? `events-${revision}` : undefined,
    () => ask({ type: "ListBroadcasts" }),
    (answer) => {
      setEvents(answer.events);
      select((current) => {
        if (typeof current !== "string") return current;
        const selected = selectBroadcast(answer.events, current).event;
        return selected ? { eventId: selected.id } : current;
      });
    },
    120000,
  );
  const scheduleError = useBroadcast(
    running && event ? `${event.id}-${event.round.id}-${revision}` : undefined,
    () => ask({ type: "ListBroadcastRounds", eventId: event?.id ?? "" }),
    (answer) => {
      if (event) setSchedule({ eventId: event.id, rounds: answer.rounds });
    },
  );
  const gameError = useBroadcast(
    running && loadRound && !(target && loadRound.live)
      ? `${loadRound.id}-${revision}`
      : undefined,
    () => ask({ type: "LoadBroadcastRound", roundId: loadRound?.id ?? "" }),
    ({ snapshot, games }) => {
      if (!loadRound || !loadEvent) return;
      remember((previous) =>
        [
          { snapshot, games, round: loadRound, eventId: loadEvent.id },
          ...previous.filter((item) => item.round.id !== loadRound.id),
        ].slice(0, recentLimit),
      );
      if (searching)
        scan((previous) => ({
          queue: previous.queue.slice(1),
          after: loadEvent.id,
        }));
    },
    !searching && loadRound?.live ? 30000 : undefined,
  );

  function choose(next: Selection) {
    select(next);
    query("");
    scan({ queue: [] });
    tell("");
  }

  async function open(
    snapshot: string,
    index: number,
    repertoire: boolean,
    background: boolean,
  ) {
    const stillHere = app.followSelection();
    tell("");
    try {
      const { opened, error } = await ask({
        type: "OpenBroadcastGame",
        snapshot,
        index,
        repertoire,
      });
      if (opened)
        app.openOnBoard({ ...opened, background: background || !stillHere() });
      else tell(error ?? "Could not open this game.");
    } catch (cause) {
      tell(errorText(cause));
    }
  }

  const resultsByEvent = searching
    ? searchBroadcasts(events ?? [], recent, search)
    : [];
  const more = moreBroadcasts(events ?? [], recent, after);

  return (
    <div className={page}>
      <div className={toolbar}>
        {(["Live", "Past week"] as const).map((label) => (
          <button
            type="button"
            className={scope}
            key={label}
            aria-label={label}
            aria-pressed={!searching && live === (label === "Live")}
            onClick={() => choose(label)}
          >
            {label}
          </button>
        ))}
        <label className={searchField}>
          <Search aria-hidden="true" />
          <input
            type="search"
            aria-label="Event, player or opening"
            placeholder="Event, player or opening"
            value={search}
            onChange={(event) => {
              query(event.target.value);
              scan({ queue: [] });
              tell("");
            }}
          />
        </label>
      </div>
      {!searching && event && (
        <>
          <fieldset
            className={tournaments}
            aria-label="Tournaments"
            ref={strip}
          >
            {tabs.map((item) => (
              <button
                type="button"
                key={item.id}
                title={item.name}
                aria-pressed={event.id === item.id}
                onClick={() => choose({ eventId: item.id })}
              >
                {item.name}
              </button>
            ))}
          </fieldset>
          <select
            className={compact}
            aria-label="Tournament"
            value={event.id}
            onChange={(event) => choose({ eventId: event.target.value })}
          >
            {tabs.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </>
      )}
      <section className={body} aria-label="Broadcasts">
        {eventError}
        {scheduleError}
        {gameError}
        {message && (
          <div role="status" className={notice}>
            {message}
          </div>
        )}
        {!events ? (
          !eventError && <p role="status">Loading broadcasts…</p>
        ) : searching ? (
          <div className={results}>
            <div className={summary}>
              <span>
                All event names · Players and openings in{" "}
                {recent.length === recentLimit ? "the last " : ""}
                {recent.length} loaded{" "}
                {recent.length === 1 ? "round" : "rounds"}
              </span>
              {queue.length ? (
                <button
                  className="actionButton"
                  type="button"
                  onClick={() =>
                    scan((previous) => ({ ...previous, queue: [] }))
                  }
                >
                  Stop search
                </button>
              ) : (
                more.length > 0 && (
                  <button
                    className="actionButton"
                    type="button"
                    onClick={() =>
                      scan((previous) => ({ ...previous, queue: more }))
                    }
                  >
                    Search {more.length} more{" "}
                    {more.length === 1 ? "event" : "events"}
                  </button>
                )
              )}
            </div>
            {queue[0] && !gameError && (
              <p role="status">Searching {queue[0].name}…</p>
            )}
            {!resultsByEvent.length && !queue.length && (
              <p role="status">No matches in these broadcasts.</p>
            )}
            {resultsByEvent.map(({ event, matches }) => (
              <section key={event.id}>
                <button
                  type="button"
                  className={eventLink}
                  onClick={() => choose({ eventId: event.id })}
                >
                  {event.name}
                  <ChevronRight aria-hidden="true" />
                </button>
                {matches.map(({ game, snapshot, index, round }) => (
                  <GameLine
                    key={`${snapshot}-${index}`}
                    button={{ title: "Open game", disabled: false }}
                    open={(background) =>
                      open(snapshot, index, false, background)
                    }
                  >
                    <span>
                      <strong>
                        {game.white} – {game.black}
                      </strong>
                      <small>
                        {[round.name, game.opening || game.eco]
                          .filter(Boolean)
                          .join(" · ")}
                      </small>
                    </span>
                    <span className={score}>
                      {game.result === "*" && round.live ? "Live" : game.result}
                    </span>
                  </GameLine>
                ))}
              </section>
            ))}
          </div>
        ) : event && round ? (
          <>
            <div className={eventHeader}>
              <div>
                <h2>{event.name}</h2>
                {[
                  event.location,
                  event.timeControl,
                  round.startsAt &&
                    new Date(round.startsAt).toLocaleDateString(undefined, {
                      day: "numeric",
                      month: "short",
                    }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
              <div className={controls}>
                <select
                  aria-label="Round"
                  value={round.id}
                  onChange={(change) =>
                    choose({ eventId: event.id, roundId: change.target.value })
                  }
                >
                  {rounds.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                      {item.live ? " · Live" : ""}
                    </option>
                  ))}
                </select>
                <IconButton
                  name="Round actions"
                  icon={Ellipsis}
                  onClick={(click) => {
                    const trigger = click.currentTarget;
                    const { left, bottom } = trigger.getBoundingClientRect();
                    setMenu({ point: { x: left, y: bottom }, trigger });
                  }}
                />
                {menu && active && (
                  <Menu
                    name="Round actions"
                    placement={{ point: menu.point }}
                    entries={[
                      {
                        name: "Save round to database…",
                        icon: Database,
                        disabled: !loaded?.games.length,
                        run: () => {
                          if (loaded)
                            save({
                              snapshot: loaded.snapshot,
                              index: null,
                              title: `${event.name} · ${round.name} · ${loaded.games.length} games`,
                            });
                        },
                      },
                      {
                        name: "Refresh broadcasts",
                        icon: RefreshCw,
                        disabled: false,
                        run: () => refresh(revision + 1),
                      },
                    ]}
                    onClose={(reason) => {
                      if (reason === "dismiss") menu.trigger.focus();
                      setMenu(undefined);
                    }}
                  />
                )}
              </div>
            </div>
            {!loaded ? (
              !gameError && <p role="status">Loading games…</p>
            ) : !loaded.games.length ? (
              <p role="status">No games have started in this round.</p>
            ) : (
              <RoundBoards
                active={active}
                key={round.id}
                games={loaded.games}
                open={(index, repertoire, background) =>
                  open(loaded.snapshot, index, repertoire, background)
                }
                save={(index) => {
                  const game = loaded.games[index];
                  if (game)
                    save({
                      snapshot: loaded.snapshot,
                      index,
                      title: `${game.white} – ${game.black} · ${round.name}`,
                    });
                }}
              />
            )}
          </>
        ) : (
          <p role="status">
            {live
              ? "No live broadcasts right now."
              : "No broadcasts from the past week."}
            {live && events.length > 0 && (
              <button
                className="actionButton"
                type="button"
                onClick={() => choose("Past week")}
              >
                Browse past week
              </button>
            )}
          </p>
        )}
      </section>
      <div className={footer}>
        Featured broadcasts from Lichess · CC BY-SA 4.0
        <IconButton
          name="Refresh broadcasts"
          icon={RefreshCw}
          onClick={() => refresh(revision + 1)}
        />
      </div>
      {target && (
        <SaveGames
          app={app}
          target={target}
          close={(message) => {
            save(undefined);
            if (message) tell(message);
          }}
        />
      )}
    </div>
  );
}
