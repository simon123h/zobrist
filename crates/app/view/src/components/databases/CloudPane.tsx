import { BookOpen, ChevronLeft, Columns2, Library, List } from "lucide-react";
import {
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Answered,
  type App,
  BoardIdentity,
  FaceIdentity,
  type Game,
} from "../../component";
import {
  CloudCatalog,
  CloudCredit,
  CloudInfo,
  isPlanned,
} from "../../controls/CloudCatalog";
import continuations from "../../controls/ContinuationTable.module.css";
import { GameLine } from "../../controls/GameRows";
import { ReferenceGame, referenceResult } from "../../controls/ReferenceGame";
import type { CloudCreditLink } from "../../generated/CloudCreditLink";
import type { CloudGameRow } from "../../generated/CloudGameRow";
import type { CloudRefusal } from "../../generated/CloudRefusal";
import type { CloudSearchAnswer } from "../../generated/CloudSearchAnswer";
import type { CloudSearchQuery } from "../../generated/CloudSearchQuery";
import { ask, errorText } from "../../ipc";
import styles from "./CloudPane.module.css";
import comparison from "./Comparison.module.css";
import pane from "./DatabasePane.module.css";
import { Outcomes } from "./ExplorerPane";
import { MovesAndGames } from "./MovesAndGames";
import {
  cloudKey,
  cloudMessages,
  cloudSession,
  openCloudGame,
  pickCloud,
  positionSearch,
  searchCloud,
} from "./positionSearch";

const { moves } = continuations;
const { games, scroll, players, alert } = comparison;
const { title } = pane;
const { tabs, paging, panel, heading, message, refusal, content } = pane;
const { gamesArea } = pane;
const { catalog, choice, credit, results, signIn } = styles;

type Found = Extract<CloudSearchAnswer, { type: "Found" }>;
type Action = { name: string; run: () => void };

function openSignIn(app: App) {
  app.tell("connectAccount", { service: "Zobrist" });
}

function reconnection(refused: CloudRefusal, app: App): Action | undefined {
  switch (refused) {
    case "Unavailable":
    case "Blocked":
      return undefined;
    case "SignedOut":
      return { name: "Sign in", run: () => openSignIn(app) };
    case "Waiting":
      return { name: "Check again", run: cloudSession.connect };
    case "Expired":
      return { name: "Reconnect", run: cloudSession.connect };
    default:
      return { name: "Retry", run: cloudSession.connect };
  }
}

function Refusal({
  refused,
  action,
}: {
  refused: CloudRefusal;
  action?: Action | undefined;
}) {
  return (
    <p className={refusal} role="alert">
      {cloudMessages[refused]}{" "}
      {action && (
        <button type="button" onClick={action.run}>
          {action.name}
        </button>
      )}
    </p>
  );
}

function useCloudSearch<Marker extends HTMLElement>(
  query: CloudSearchQuery,
  show?: (answer: CloudSearchAnswer) => void,
) {
  const marker = useRef<Marker>(null);
  const [answer, setAnswer] = useState<CloudSearchAnswer>();
  const [attempt, setAttempt] = useState(0);
  useEffect(
    () =>
      searchCloud(
        query,
        (next) => {
          setAnswer(next);
          show?.(next);
        },
        // A closing tile stays mounted and inert until its fade ends.
        () => marker.current?.closest("section[inert]") === null,
      ),
    [attempt],
  );
  return {
    marker,
    answer,
    retry() {
      setAnswer(undefined);
      setAttempt(attempt + 1);
    },
  };
}

export function CloudPane({ game, app }: { game: Game; app: App }) {
  const board = use(BoardIdentity);
  const compares = use(Answered)("CompareDatabasePosition");
  const view = positionSearch(use(FaceIdentity));
  const session = useSyncExternalStore(
    cloudSession.subscribe,
    cloudSession.current,
  );
  const scope = useSyncExternalStore(view.subscribe, view.cloud);
  const previous = useSyncExternalStore(
    view.subscribe,
    view.previousComparison,
  );
  const [list, setList] = useState(false);
  const [missing, setMissing] = useState(false);
  const [linkFailed, setLinkFailed] = useState(false);
  const openLink = (link: CloudCreditLink) => {
    void ask({ type: "OpenCloudCredit", link }).then(
      ({ opened }) => setLinkFailed(!opened),
      () => setLinkFailed(true),
    );
  };
  const {
    id,
    picture: { revision },
  } = game;
  const chosen = scope?.collection;
  const listed = session.type === "Connected" ? session.collections : undefined;
  const collection = listed?.find(
    (entry) => entry.id === chosen && !isPlanned(entry),
  );
  const revoked = listed && !collection ? chosen : undefined;
  const key = collection && cloudKey(collection.id);

  useEffect(() => {
    if (cloudSession.current().type === "Idle") cloudSession.connect();
  }, []);
  useEffect(() => {
    if (revoked === undefined) return;
    view.dropCloud(revoked);
    setMissing(true);
  }, [revoked, view]);
  useEffect(() => {
    // A page number belongs to one position.
    view.turnCloudPage(1);
  }, [view, id, revision]);

  return (
    <section className={panel} aria-label="Zobrist Cloud database">
      <div className={heading}>
        <strong className={title}>{collection?.name ?? "Zobrist Cloud"}</strong>
        {collection && <CloudInfo collection={collection} />}
        <div className={tabs}>
          {collection && (
            <>
              <button
                type="button"
                aria-label="Back to collections"
                title="Back to collections"
                onClick={() => {
                  setMissing(false);
                  view.chooseCloud(undefined);
                }}
              >
                <Library size={15} aria-hidden="true" />
                <span>Collections</span>
              </button>
              <button
                type="button"
                aria-label="Moves"
                title="Moves"
                aria-pressed={!list}
                onClick={() => setList(false)}
              >
                <List size={15} aria-hidden="true" />
                <span>Moves</span>
              </button>
              <button
                type="button"
                aria-label="Games"
                title="Games"
                aria-pressed={list}
                onClick={() => setList(true)}
              >
                <BookOpen size={15} aria-hidden="true" />
                <span>Games</span>
              </button>
            </>
          )}
          {previous && (!key || previous.includes(key)) ? (
            <button
              type="button"
              aria-label="Back to comparison"
              title="Back to comparison"
              onClick={() => view.compare(previous)}
            >
              <ChevronLeft size={15} aria-hidden="true" />
              <span>Compare</span>
            </button>
          ) : compares ? (
            <button
              type="button"
              aria-label="Compare databases in this tile"
              title="Compare databases"
              onClick={() => {
                view.compare(key ? [key] : []);
                view.requestSources(true);
              }}
            >
              <Columns2 size={15} aria-hidden="true" />
              <span>Compare</span>
            </button>
          ) : null}
        </div>
      </div>
      {linkFailed && (
        <p className={refusal} role="alert">
          Could not open the browser.
        </p>
      )}
      {session.type === "Refused" && session.refusal === "SignedOut" ? (
        <div className={signIn} role="status">
          <span>{cloudMessages.SignedOut}</span>
          <button
            type="button"
            className="actionButton"
            onClick={() => openSignIn(app)}
          >
            Sign in
          </button>
        </div>
      ) : session.type === "Refused" ? (
        <>
          <Refusal
            refused={session.refusal}
            action={reconnection(session.refusal, app)}
          />
          {session.refusal === "Unavailable" && (
            <p className={message}>
              Start Zobrist with Cloud preview access to see your collections.
              Local databases, Lichess and Compare work without it.
            </p>
          )}
        </>
      ) : session.type !== "Connected" ? (
        <p className={message} role="status">
          Connecting to Zobrist Cloud…
        </p>
      ) : collection ? (
        <>
          <div className={credit}>
            <CloudCredit
              collection={collection}
              compact
              onOpenLink={openLink}
            />
          </div>
          <div className={results}>
            <CloudResults
              key={JSON.stringify([id, revision, collection.id, scope?.page])}
              game={game}
              app={app}
              query={{
                game: id,
                revision,
                collection: collection.id,
                page: scope?.page ?? 1,
              }}
              list={list}
              turn={view.turnCloudPage}
            />
          </div>
        </>
      ) : (
        <div className={catalog}>
          {missing && <Refusal refused="CollectionMissing" />}
          {session.collections.length ? (
            <>
              <p className={message} role="status">
                Choose a collection. Zobrist Cloud receives this position when
                one is selected.
              </p>
              <CloudCatalog
                collections={session.collections}
                onOpenLink={openLink}
                onSelect={(selected) => {
                  setMissing(false);
                  pickCloud(board, selected);
                  view.chooseCloud(selected);
                }}
              />
            </>
          ) : (
            <p className={choice} role="status">
              No Zobrist Cloud collections are available to this account.{" "}
              <button type="button" onClick={cloudSession.connect}>
                Check again
              </button>
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function CloudResults({
  game,
  app,
  query,
  list,
  turn,
}: {
  game: Game;
  app: App;
  query: CloudSearchQuery;
  list: boolean;
  turn: (page: number) => void;
}) {
  const { marker, answer, retry } = useCloudSearch<HTMLParagraphElement>(query);
  const [error, setError] = useState("");

  if (!answer)
    return (
      <p ref={marker} className={message} role="status">
        Searching Zobrist Cloud…
      </p>
    );
  if (answer.type === "Refused")
    return (
      <Refusal
        refused={answer.refusal}
        action={
          answer.refusal === "PageMissing"
            ? { name: "First page", run: () => turn(1) }
            : { name: "Retry", run: retry }
        }
      />
    );
  if (!answer.total)
    return (
      <p className={message} role="status">
        No games reach this position.
      </p>
    );
  if (list)
    return <CloudGames app={app} query={query} answer={answer} turn={turn} />;
  return (
    <div className={content} data-split="true">
      {error && (
        <p className={refusal} role="alert">
          {error}
        </p>
      )}
      <MovesAndGames
        moves={
          <table className={moves} data-explorer aria-label="Zobrist Cloud">
            <caption>
              {answer.total.toLocaleString("en")}{" "}
              {answer.total === 1 ? "game" : "games"}
              <span>
                {answer.moves.length ? "Moves played" : "No continuations"}
              </span>
            </caption>
            <thead>
              <tr>
                <th scope="col">Move</th>
                <th scope="col">Games</th>
                <th scope="col" aria-label="White wins" title="White wins">
                  1–0
                </th>
                <th scope="col" aria-label="Draws" title="Draws">
                  ½–½
                </th>
                <th scope="col" aria-label="Black wins" title="Black wins">
                  0–1
                </th>
              </tr>
            </thead>
            <tbody>
              {answer.moves.map(({ san, play, counts }) => (
                <tr key={san}>
                  <td>
                    <button
                      type="button"
                      aria-label={`Play ${san}`}
                      disabled={!play}
                      onClick={() => {
                        setError("");
                        if (play)
                          void game
                            .edit({
                              type: "PlayMove",
                              revision: query.revision,
                              ...play,
                            })
                            .catch((reason) => setError(errorText(reason)));
                      }}
                    >
                      {san}
                    </button>
                  </td>
                  <td
                    style={{
                      backgroundSize: `${(counts.games * 100) / answer.total}% 65%`,
                    }}
                    title={`${((counts.games * 100) / answer.total).toFixed(1)}% of games at this position`}
                  >
                    {counts.games.toLocaleString("en")}
                  </td>
                  <Outcomes counts={counts} />
                </tr>
              ))}
            </tbody>
          </table>
        }
      >
        <CloudGames app={app} query={query} answer={answer} turn={turn} short />
      </MovesAndGames>
    </div>
  );
}

function CloudGames({
  app,
  query,
  answer,
  turn,
  short = false,
}: {
  app: App;
  query: CloudSearchQuery;
  answer: Found;
  turn: (page: number) => void;
  short?: boolean;
}) {
  const { games: rows } = answer;
  const [picked, setPicked] = useState<{ index: number; scroll: boolean }>();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<CloudRefusal>();
  const focused = useRef<HTMLButtonElement>(null);
  const leave = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (!picked) return;
    focused.current?.focus({ preventScroll: true });
    if (picked.scroll)
      focused.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [picked]);
  useEffect(() => () => leave.current?.(), []);

  function open(row: CloudGameRow, background = false) {
    setRefused(undefined);
    leave.current = openCloudGame(
      {
        game: query.game,
        revision: query.revision,
        collection: query.collection,
        number: row.number,
        ply: row.ply,
      },
      (opened) => {
        if (opened.type === "Refused") setRefused(opened.refusal);
        else
          app.openOnBoard({
            game: opened.game,
            picture: opened.picture,
            background:
              background ||
              Boolean(
                document.activeElement?.matches(
                  "input,textarea,[contenteditable=true]",
                ),
              ),
          });
      },
      // A closing tile stays mounted and inert until its fade ends.
      () => focused.current?.closest("section[inert]") === null,
      () => {
        setBusy(false);
      },
    );
    // Replacing an earlier attempt settles it during the call above, so busy is raised only afterwards.
    setBusy(true);
  }

  return (
    <div className={short ? gamesArea : content} data-list={!short}>
      <div className={paging}>
        <span>
          {short && rows.length < answer.total && `${rows.length} of `}
          {answer.total.toLocaleString("en")}{" "}
          {answer.total === 1 ? "game" : "games"} · Page {query.page} of{" "}
          {answer.pages}
        </span>
        {busy && <span role="status">Opening…</span>}
        {!short && answer.pages > 1 && (
          <>
            <button
              type="button"
              disabled={query.page <= 1}
              onClick={() => turn(query.page - 1)}
            >
              Previous
            </button>
            <button
              type="button"
              disabled={query.page >= answer.pages}
              onClick={() => turn(query.page + 1)}
            >
              Next
            </button>
          </>
        )}
      </div>
      {refused && <Refusal refused={refused} />}
      {!rows.length ? (
        <p className={message} role="status">
          No games on this page.
        </p>
      ) : (
        <div className={scroll}>
          <table className={games} aria-label="Zobrist Cloud games">
            <thead>
              <tr>
                {["Players", "Result", "Year", "Event"].map((field) => (
                  <th key={field} scope="col">
                    {field}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const selected = index === (picked?.index ?? 0);
                return (
                  <GameLine
                    key={row.number}
                    row={{
                      selected,
                      select: () => setPicked({ index, scroll: false }),
                    }}
                    open={(background) => open(row, background)}
                  >
                    <td>
                      <ReferenceGame
                        game={{
                          ...row,
                          date: row.year === null ? "" : String(row.year),
                        }}
                        open={() => open(row)}
                        busy={busy}
                        browse={{
                          display: "pair",
                          className: players,
                          focused,
                          selected,
                          step: (offset) => {
                            if (rows[index + offset])
                              setPicked({
                                index: index + offset,
                                scroll: true,
                              });
                          },
                        }}
                      />
                    </td>
                    <td>{referenceResult(row.result)}</td>
                    <td>{row.year ?? "–"}</td>
                    <td title={row.event}>{row.event || "–"}</td>
                  </GameLine>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function CloudColumn({
  app,
  query,
  total,
  show,
  drop,
}: {
  app: App;
  query: CloudSearchQuery;
  total: number | undefined;
  show: (answer: CloudSearchAnswer) => void;
  drop: () => void;
}) {
  const session = useSyncExternalStore(
    cloudSession.subscribe,
    cloudSession.current,
  );
  const { marker, answer, retry } = useCloudSearch<HTMLDivElement>(query, show);
  const revoked =
    session.type === "Connected" &&
    !session.collections.some(({ id }) => id === query.collection);
  useEffect(() => {
    if (revoked) drop();
  }, [revoked]);
  const refused =
    session.type === "Refused"
      ? session.refusal
      : answer?.type === "Refused"
        ? answer.refusal
        : undefined;
  const action =
    session.type === "Refused"
      ? reconnection(session.refusal, app)
      : { name: "Retry", run: retry };
  return (
    <div ref={marker} role="status">
      {session.type === "Idle" || session.type === "Connecting" ? (
        "Connecting to Zobrist Cloud…"
      ) : refused ? (
        <>
          <span className={alert}>{cloudMessages[refused]}</span>
          {action && (
            <button type="button" onClick={action.run}>
              {action.name}
            </button>
          )}
        </>
      ) : !answer ? (
        "Searching Zobrist Cloud…"
      ) : total ? (
        `n = ${total.toLocaleString("en")}`
      ) : (
        "No games"
      )}
    </div>
  );
}

export function CloudChoices({
  app,
  selected,
  compare,
}: {
  app: App;
  selected: string[];
  compare: (next: string[]) => void;
}) {
  const session = useSyncExternalStore(
    cloudSession.subscribe,
    cloudSession.current,
  );
  if (session.type === "Idle")
    return (
      <p className={choice}>
        <button type="button" onClick={cloudSession.connect}>
          Connect to Zobrist Cloud
        </button>
      </p>
    );
  if (session.type === "Connecting")
    return (
      <p className={choice} role="status">
        Connecting to Zobrist Cloud…
      </p>
    );
  if (session.type === "Refused") {
    const action = reconnection(session.refusal, app);
    return (
      <p className={choice} role="alert">
        {cloudMessages[session.refusal]}{" "}
        {action && (
          <button type="button" onClick={action.run}>
            {action.name}
          </button>
        )}
      </p>
    );
  }
  if (!session.collections.length)
    return (
      <p className={choice}>No Zobrist Cloud collections are available.</p>
    );
  return session.collections.map((entry) => {
    const key = cloudKey(entry.id);
    const checked = selected.includes(key);
    const planned = isPlanned(entry);
    return (
      <label
        key={key}
        title={
          planned
            ? "This collection is not available yet"
            : "Send this position to Zobrist Cloud"
        }
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={planned || (checked && selected.length === 1)}
          onChange={() =>
            compare(
              checked
                ? selected.filter((other) => other !== key)
                : [...selected, key],
            )
          }
        />
        <span>Cloud · {entry.name}</span>
      </label>
    );
  });
}
