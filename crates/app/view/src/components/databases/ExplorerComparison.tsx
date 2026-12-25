import { BookOpen, ChevronLeft } from "lucide-react";
import {
  type ReactNode,
  use,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type App, FaceIdentity, type Game } from "../../component";
import type { CloudSearchAnswer } from "../../generated/CloudSearchAnswer";
import type { Continuation } from "../../generated/Continuation";
import type { DatabasePositionAnswer } from "../../generated/DatabasePositionAnswer";
import type { ExplorerAnswer } from "../../generated/ExplorerAnswer";
import { errorText } from "../../ipc";
import { CloudColumn } from "./CloudPane";
import styles from "./Comparison.module.css";
import { ExplorerGames } from "./ExplorerPane";
import { LichessSignIn } from "./LichessSignIn";
import { OnlineFilter } from "./OnlineFilter";
import {
  cloudAt,
  cloudMessages,
  cloudSession,
  explore,
  explorerAt,
  positionSearch,
} from "./positionSearch";
import { YearFilter } from "./YearFilter";

const {
  panel,
  toolbar,
  matrix,
  results,
  whole,
  actions,
  heading,
  columnTitle,
  scroll,
  moveName,
  share,
  bar,
  message,
  alert,
  gameTools,
  title,
} = styles;
type Answer = CloudSearchAnswer | DatabasePositionAnswer | ExplorerAnswer;

type Props = {
  game: Game;
  app: App;
  names: Map<string, string>;
  selected: string[];
  options: ReactNode;
  versions: ReadonlyMap<string, number>;
};

export function ExplorerComparison({
  game,
  app,
  names,
  selected,
  options,
  versions,
}: Props) {
  const view = positionSearch(use(FaceIdentity));
  const online = useSyncExternalStore(view.subscribe, view.online);
  const ranges = useSyncExternalStore(view.subscribe, view.ranges);
  const connection = useSyncExternalStore(
    cloudSession.subscribe,
    cloudSession.current,
  );
  const [detail, setDetail] = useState<{
    path: string;
    san?: string;
    key: string;
  }>();
  const [percent, setPercent] = useState(true);
  const [failure, setFailure] = useState("");
  const [answers, setAnswers] = useState(
    new Map<string, { key: string; value: Answer }>(),
  );
  const board = { game: game.id, revision: game.picture.revision };
  const moves = new Map<string, Continuation | null>();
  const columns = selected.map((path) => {
    const source = explorerAt(path);
    const filters = source === "Online" ? online : (ranges.get(path) ?? {});
    const collection = cloudAt(path);
    // A reconnect may sign in another account, so its epoch keeps earlier cloud answers from matching.
    const key = JSON.stringify([
      board,
      path,
      filters,
      versions.get(path),
      ...(collection ? [cloudSession.epoch()] : []),
    ]);
    const granted =
      connection.type === "Connected" &&
      connection.collections.some(({ id }) => id === collection);
    const answer = answers.get(path);
    const value =
      answer?.key === key && (!collection || granted)
        ? answer.value
        : undefined;
    const counts = new Map<string, number>();
    if (value && "moves" in value) {
      for (const row of value.moves) {
        moves.set(row.san, row.play);
        counts.set(row.san, "counts" in row ? row.counts.games : row.games);
      }
    }
    const total =
      value?.type === "Found"
        ? "counts" in value
          ? value.counts.games
          : value.total
        : value?.type === "Matches"
          ? value.total
          : undefined;
    return { path, source, key, filters, value, counts, total };
  });
  const active = columns.find((column) => column.key === detail?.key);
  function single(path: string, san?: string) {
    const source = explorerAt(path);
    const collection = cloudAt(path);
    if (collection) {
      view.setCloud();
      view.chooseCloud(collection);
    } else if (source) view.setExplorer(source);
    else {
      view.select(path);
      view.filterMove(san ? { ...board, path, san } : undefined);
      view.compare(undefined);
    }
  }

  return (
    <section className={panel} aria-label="Database comparison">
      <div className={toolbar} data-full="false" data-picked={!!active}>
        {options}
        <div className={actions}>
          <button
            type="button"
            aria-label="Show percentages"
            title="Share of games at this position"
            aria-pressed={percent}
            onClick={() => setPercent(true)}
          >
            %
          </button>
          <button
            type="button"
            aria-label="Show counts"
            aria-pressed={!percent}
            onClick={() => setPercent(false)}
          >
            #
          </button>
        </div>
        {active && (
          <div className={gameTools}>
            <button
              type="button"
              className={title}
              aria-label="Back to comparison"
              onClick={() => setDetail(undefined)}
            >
              <ChevronLeft />
              {names.get(active.path)}
            </button>
          </div>
        )}
      </div>
      {!selected.length && (
        <p className={message}>
          Choose a source in Compare. Lichess receives this position when
          selected.
        </p>
      )}
      {failure && (
        <p role="alert" className={alert}>
          {failure}
        </p>
      )}
      <div className={whole} data-full="false" data-picked={!!active}>
        <div className={matrix} data-wide={!active}>
          <div className={scroll}>
            <table aria-label="Move comparison">
              <caption>
                {percent ? "Share of position total" : "Game counts"} · Lichess
                shows up to 12 moves · “–” means unreported
              </caption>
              <thead>
                <tr>
                  <th scope="col">Move</th>
                  {columns.map(
                    ({ path, key, source, filters, total, value }) => {
                      const name = names.get(path) ?? path;
                      const collection = cloudAt(path);
                      if (collection)
                        return (
                          <th scope="col" key={path}>
                            <div className={columnTitle}>
                              <button
                                className={heading}
                                type="button"
                                title={`Open in Single · ${name}`}
                                onClick={() => single(path)}
                              >
                                {name}
                              </button>
                            </div>
                            <CloudColumn
                              key={key}
                              app={app}
                              query={{ ...board, collection, page: 1 }}
                              total={total}
                              show={(value) =>
                                setAnswers((previous) =>
                                  new Map(previous).set(path, { key, value }),
                                )
                              }
                              drop={() => {
                                view.dropCloud(collection);
                                setFailure(
                                  `${name}: ${cloudMessages.CollectionMissing}`,
                                );
                              }}
                            />
                          </th>
                        );
                      return (
                        <th scope="col" key={path}>
                          <div className={columnTitle}>
                            <button
                              className={heading}
                              type="button"
                              title={`Open in Single · ${name}`}
                              onClick={() => single(path)}
                            >
                              {name}
                            </button>
                            {source && (
                              <button
                                type="button"
                                aria-label={`Show games from ${name}`}
                                disabled={!total}
                                onClick={() => setDetail({ path, key })}
                              >
                                <BookOpen />
                              </button>
                            )}
                          </div>
                          {source === "Online" ? (
                            <OnlineFilter />
                          ) : (
                            <YearFilter
                              range={filters}
                              column={name}
                              apply={(next) => view.filterYears(next, [path])}
                            />
                          )}
                          <ColumnStatus
                            key={key}
                            app={app}
                            value={value}
                            total={total}
                            request={(show, active) =>
                              source
                                ? explore(
                                    { ...board, source, ...filters },
                                    show,
                                    active,
                                  )
                                : view.search(
                                    {
                                      ...board,
                                      path,
                                      san: null,
                                      page: 1,
                                      ...filters,
                                    },
                                    show,
                                  )
                            }
                            show={(value) =>
                              setAnswers((previous) =>
                                new Map(previous).set(path, { key, value }),
                              )
                            }
                          />
                        </th>
                      );
                    },
                  )}
                </tr>
              </thead>
              <tbody>
                {Array.from(moves, ([san, play]) => (
                  <tr key={san}>
                    <td>
                      <button
                        className={moveName}
                        type="button"
                        disabled={!play}
                        aria-label={`Play ${san}`}
                        onClick={() => {
                          if (play)
                            void game
                              .edit({
                                type: "PlayMove",
                                revision: board.revision,
                                ...play,
                              })
                              .catch((reason) => setFailure(errorText(reason)));
                        }}
                      >
                        {san}
                      </button>
                    </td>
                    {columns.map(({ path, source, key, total, counts }) => {
                      const games =
                        counts.get(san) ??
                        (!source && total !== undefined ? 0 : undefined);
                      const ratio = games && total ? (games * 100) / total : 0;
                      return (
                        <td key={path}>
                          <button
                            type="button"
                            className={share}
                            disabled={!games}
                            title={
                              games === undefined
                                ? "Not reported"
                                : `${games.toLocaleString("en")} games at this position`
                            }
                            aria-label={`${names.get(path)}, ${san}, ${games === undefined ? "unreported" : `${games} ${games === 1 ? "game" : "games"}`}`}
                            aria-pressed={
                              active?.path === path && detail?.san === san
                            }
                            onClick={() =>
                              source
                                ? setDetail({ key, path, san })
                                : single(path, san)
                            }
                          >
                            <span
                              className={bar}
                              style={{ width: `${ratio}%` }}
                            />
                            <span>
                              {games === undefined
                                ? "–"
                                : percent
                                  ? ratio > 0 && ratio < 1
                                    ? "<1%"
                                    : `${Math.round(ratio)}%`
                                  : games.toLocaleString("en")}
                            </span>
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        {active?.source &&
          active.value?.type === "Found" &&
          "counts" in active.value && (
            <div className={results}>
              <ExplorerGames
                key={JSON.stringify(detail)}
                query={{ ...board, source: active.source }}
                app={app}
                rows={active.value.games}
                move={detail?.san}
                clear={() => setDetail({ key: active.key, path: active.path })}
              />
            </div>
          )}
      </div>
    </section>
  );
}

// Keep each source mounted across changes in other columns, including a failed lookup.
function ColumnStatus({
  app,
  value,
  total,
  request,
  show,
}: {
  app: App;
  value: Answer | undefined;
  total: number | undefined;
  request: (
    show: (answer: Answer) => void,
    active: () => boolean,
  ) => () => void;
  show: (answer: Answer) => void;
}) {
  const status = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(true);
  useEffect(
    () =>
      request(
        (answer) => {
          setPending(false);
          show(answer);
        },
        () => status.current?.closest("section[inert]") === null,
      ),
    [attempt],
  );
  function retry() {
    setPending(true);
    setAttempt(attempt + 1);
  }
  if (!pending && value?.type === "SignInNeeded")
    return (
      <LichessSignIn expired={value.expired} app={app} onConnected={retry} />
    );
  return (
    <div ref={status} role="status">
      {pending ? (
        "Searching…"
      ) : value && "reason" in value ? (
        <>
          <span className={alert}>{value.reason}</span>
          <button type="button" onClick={retry}>
            Retry
          </button>
        </>
      ) : total ? (
        `n = ${total.toLocaleString("en")}`
      ) : (
        "No games"
      )}
    </div>
  );
}
