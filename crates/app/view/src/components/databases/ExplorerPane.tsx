import { BookOpen, ChevronLeft, Columns2, List } from "lucide-react";
import {
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type App, FaceIdentity, type Game } from "../../component";
import continuations from "../../controls/ContinuationTable.module.css";
import { GameLine } from "../../controls/GameRows";
import { ReferenceGame, referenceResult } from "../../controls/ReferenceGame";
import type { ExplorerAnswer } from "../../generated/ExplorerAnswer";
import type { ExplorerCounts } from "../../generated/ExplorerCounts";
import type { ExplorerDatabase } from "../../generated/ExplorerDatabase";
import type { ExplorerExample } from "../../generated/ExplorerExample";
import type { ExplorerQuery } from "../../generated/ExplorerQuery";
import { ask, errorText } from "../../ipc";
import comparison from "./Comparison.module.css";
import styles from "./DatabasePane.module.css";
import { LichessSignIn } from "./LichessSignIn";
import { MovesAndGames } from "./MovesAndGames";
import { OnlineFilter } from "./OnlineFilter";
import { explore, explorerKey, positionSearch } from "./positionSearch";
import { YearFilter } from "./YearFilter";

const { moves } = continuations;
const { games, scroll, players } = comparison;
const { title } = styles;
const { tabs, paging, panel, heading, message, refusal, content } = styles;
const { gamesArea } = styles;

type Props = { game: Game; app: App; source: ExplorerDatabase };

export function ExplorerPane({ game, app, source }: Props) {
  const view = positionSearch(use(FaceIdentity));
  const key = explorerKey(source);
  const years = useSyncExternalStore(view.subscribe, () => view.years(key));
  const online = useSyncExternalStore(view.subscribe, view.online);
  const previous = useSyncExternalStore(
    view.subscribe,
    view.previousComparison,
  );
  const [list, setList] = useState(false);
  const query = {
    game: game.id,
    revision: game.picture.revision,
    source,
    ...(source === "Online" ? online : years),
  };
  return (
    <section className={panel} aria-label={`Lichess ${source}`}>
      <div className={heading}>
        <strong className={title}>Lichess {source}</strong>
        <div className={tabs} data-explorer>
          <button
            type="button"
            aria-label="Moves"
            title="Moves"
            aria-pressed={!list}
            onClick={() => setList(false)}
          >
            <List size={15} />
            <span>Moves</span>
          </button>
          <button
            type="button"
            aria-label="Games"
            aria-pressed={list}
            title="Sample games"
            onClick={() => setList(true)}
          >
            <BookOpen size={15} />
            <span>Games</span>
          </button>
          {source === "Online" ? (
            <OnlineFilter />
          ) : (
            <YearFilter
              column="Lichess Masters"
              range={years}
              apply={(next) => view.filterYears(next, [key])}
            />
          )}
          {previous?.includes(key) ? (
            <button
              type="button"
              aria-label="Back to comparison"
              title="Back to comparison"
              onClick={() => view.compare(previous)}
            >
              <ChevronLeft size={15} />
              <span>Compare</span>
            </button>
          ) : (
            <button
              type="button"
              aria-label="Compare databases in this tile"
              title="Compare databases"
              onClick={() => {
                view.compare([key]);
                view.requestSources(true);
              }}
            >
              <Columns2 size={15} />
              <span>Compare</span>
            </button>
          )}
        </div>
      </div>
      <ExplorerResults
        key={JSON.stringify(query)}
        game={game}
        app={app}
        query={query}
        list={list}
        showGames={() => setList(true)}
      />
    </section>
  );
}

function ExplorerResults({
  game,
  app,
  query,
  list,
  showGames,
}: Omit<Props, "source"> & {
  query: ExplorerQuery;
  list: boolean;
  showGames: () => void;
}) {
  const waiting = useRef<HTMLParagraphElement>(null);
  const [answer, setAnswer] = useState<ExplorerAnswer>();
  const [attempt, setAttempt] = useState(0);
  const [move, setMove] = useState<string>();
  const [error, setError] = useState("");

  useEffect(
    () =>
      explore(
        query,
        setAnswer,
        // A closing tile stays mounted and inert until its fade ends.
        () => waiting.current?.closest("section[inert]") === null,
      ),
    [attempt],
  );

  function retry() {
    setAnswer(undefined);
    setAttempt(attempt + 1);
  }

  if (!answer)
    return (
      <p ref={waiting} className={message} role="status">
        Looking up this position…
      </p>
    );
  if (answer.type === "SignInNeeded")
    return (
      <LichessSignIn expired={answer.expired} app={app} onConnected={retry} />
    );
  if (answer.type === "Refused")
    return (
      <p className={refusal} role="alert">
        {answer.reason}{" "}
        <button type="button" onClick={retry}>
          Retry
        </button>
      </p>
    );
  if (!answer.counts.games)
    return (
      <p className={message} role="status">
        No games match this position.
      </p>
    );

  if (list)
    return (
      <ExplorerGames
        key={move}
        app={app}
        query={query}
        rows={answer.games}
        move={move}
        clear={() => setMove(undefined)}
      />
    );
  return (
    <div className={content} data-split="true">
      {error && (
        <p className={refusal} role="alert">
          {error}
        </p>
      )}
      <MovesAndGames
        moves={
          <table
            className={moves}
            data-explorer
            aria-label="Lichess continuations"
          >
            <caption>
              {answer.counts.games.toLocaleString("en")}{" "}
              {answer.counts.games === 1 ? "game" : "games"}
              <span>
                {answer.moves.length ? "Most played moves" : "No continuations"}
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
                      onClick={() => {
                        setError("");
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
                      backgroundSize: `${(counts.games * 100) / answer.counts.games}% 65%`,
                    }}
                    title={`${((counts.games * 100) / answer.counts.games).toFixed(1)}% of games at this position`}
                  >
                    <button
                      type="button"
                      aria-label={`Show examples after ${san}`}
                      onClick={() => {
                        setMove(san);
                        showGames();
                      }}
                    >
                      {counts.games.toLocaleString("en")}
                    </button>
                  </td>
                  <Outcomes counts={counts} />
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>All</td>
                <td>{answer.counts.games.toLocaleString("en")}</td>
                <Outcomes counts={answer.counts} />
              </tr>
            </tfoot>
          </table>
        }
      >
        <ExplorerGames
          key={move}
          app={app}
          query={query}
          rows={answer.games}
          move={move}
          clear={() => setMove(undefined)}
          short
        />
      </MovesAndGames>
    </div>
  );
}

export function Outcomes({ counts }: { counts: ExplorerCounts }) {
  return (["white", "draws", "black"] as const).map((outcome) => (
    <td key={outcome} title={counts[outcome].toLocaleString("en")}>
      {Math.round((counts[outcome] * 100) / counts.games)}%
    </td>
  ));
}

export function ExplorerGames({
  app,
  query,
  rows,
  move,
  clear,
  short = false,
}: {
  app: App;
  query: ExplorerQuery;
  rows: ExplorerExample[];
  move: string | undefined;
  clear: () => void;
  short?: boolean;
}) {
  const { game, revision, source } = query;
  const examples = move ? rows.filter((row) => row.san === move) : rows;
  const [picked, setPicked] = useState<{ index: number; scroll: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const focused = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!picked) return;
    focused.current?.focus({ preventScroll: true });
    if (picked.scroll)
      focused.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [picked]);

  async function load(position: number, positionFen?: string) {
    const row = examples[position - 1];
    if (!row) throw new Error("No such example.");
    const { answer } = await ask({
      type: "OpenExplorerGame",
      game,
      revision,
      source,
      id: row.id,
      ...(positionFen && { positionFen }),
    });
    if (answer.type === "Refused") throw new Error(answer.reason);
    return { game: answer.game, picture: answer.picture };
  }
  async function open(index: number, background = false) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const opened = await load(index + 1);
      if (!focused.current || focused.current.closest("section[inert]")) {
        await ask({ type: "CloseGame", game: opened.game });
        return;
      }
      app.openOnBoard({
        ...opened,
        background:
          background ||
          Boolean(
            document.activeElement?.matches(
              "input,textarea,[contenteditable=true]",
            ),
          ),
        sequence: {
          position: index + 1,
          total: examples.length,
          open: (position) => load(position, opened.picture.fen),
        },
      });
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={short ? gamesArea : content} data-list={!short}>
      <div className={paging}>
        {move && (
          <button type="button" onClick={clear}>
            All examples
          </button>
        )}
        <span>
          {move && `${move} · `}Sample ·{" "}
          {short
            ? `${examples.length} ${examples.length === 1 ? "game" : "games"}`
            : source === "Masters"
              ? "up to 15 top games"
              : "up to 4 top + 4 recent games"}
        </span>
        {busy && <span role="status">Opening…</span>}
      </div>
      {error && (
        <p className={refusal} role="alert">
          {error}
        </p>
      )}
      {!examples.length ? (
        <p role="status" className={message}>
          No examples in this sample.
        </p>
      ) : (
        <div className={scroll}>
          <table className={games} aria-label="Lichess sample games">
            <thead>
              <tr>
                {[
                  "Players",
                  "Next",
                  "Result",
                  "Date",
                  source === "Masters" ? "Event" : "Speed",
                  "Selection",
                ].map((field) => (
                  <th key={field} scope="col">
                    {field}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {examples.map((row, index) => {
                const selected = index === (picked?.index ?? 0);
                return (
                  <GameLine
                    key={row.id}
                    row={{
                      selected,
                      select: () => setPicked({ index, scroll: false }),
                    }}
                    open={(background) => void open(index, background)}
                  >
                    <td>
                      <ReferenceGame
                        game={row}
                        open={() => void open(index)}
                        busy={busy}
                        browse={{
                          display: "pair",
                          className: players,
                          focused,
                          selected,
                          step: (offset) => {
                            if (examples[index + offset])
                              setPicked({
                                index: index + offset,
                                scroll: true,
                              });
                          },
                        }}
                      />
                    </td>
                    <td>{row.san}</td>
                    <td>{referenceResult(row.result)}</td>
                    <td>{row.date || "–"}</td>
                    <td title={row.event}>{row.event || "–"}</td>
                    <td>{row.recent ? "Recent" : "Top"}</td>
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
