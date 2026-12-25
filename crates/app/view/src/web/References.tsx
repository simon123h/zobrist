import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  NotebookPen,
} from "lucide-react";
import { use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ReadOnlyBoard } from "../board/Board";
import {
  GameNavigation,
  MoveNavigation,
  type MoveStep,
  moveSteps,
  PlayerBoard,
} from "../board/PlayerBoard";
import { RecordActivity } from "../controls/activityEvents";
import {
  CloudCatalog,
  CloudCredit,
  CloudInfo,
  isPlanned,
} from "../controls/CloudCatalog";
import { ContinuationTable } from "../controls/ContinuationTable";
import { IconButton } from "../controls/IconButton";
import { ReferenceGame, referenceResult } from "../controls/ReferenceGame";
import {
  ApiError,
  type Client,
  type Game,
  type Matches,
  message,
  type Position,
  type User,
} from "./api";
import "./cloud.css";

/** What the analysis decides about the panel beside it. */
export type CloudPanel = {
  /** Whether the player sees this panel. A closed one sends no request and takes no key. */
  shown: boolean;
  /** The position on the analysis board, or nothing while there is none to search for. */
  boardFen?: string | undefined;
  /** The search the player started. A new object starts again at the analysis board. */
  search: { collection: string } | undefined;
  /** Whether the collection chosen on this board is no longer playable. */
  revoked: boolean;
  /** Searches in a collection, or goes back to the catalog without one. */
  choose: (collection?: string) => void;
};

type Props = CloudPanel & {
  api: Client;
  collections: User["collections"];
  /** Hears that the server no longer grants a collection. */
  onRevoked: (collection: string) => void;
  /** Starts an analysis of the game at the ply on the board. */
  analyze: (game: Game, ply: number) => void;
};

type Match = Matches["games"][number];

type OpenGame = { row: Match; game: Game; ply: number };

export function References({
  api,
  collections,
  analyze,
  shown,
  boardFen,
  search,
  revoked,
  choose,
  onRevoked,
}: Props) {
  // Only a search that the player started sends a position to the server.
  const collection = collections.find(
    (item) => item.id === search?.collection && !isPlanned(item),
  );
  const source = collection?.id;
  const [line, setLine] = useState<Position[]>([]);
  const [page, setPage] = useState(1);
  const [found, setFound] = useState<{ query: string; matches: Matches }>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [wanted, setWanted] = useState<Match>();
  const [opened, setOpened] = useState<OpenGame>();
  const [flipped, setFlipped] = useState(false);
  const [followed, setFollowed] = useState({ boardFen, search });
  const [left, setLeft] = useState({ panel: 0, page: 0 });
  const panel = useRef<HTMLElement>(null);
  const board = useRef<HTMLElement>(null);
  // The explored line, its matches and the open game all belong to one search of one position.
  if (followed.boardFen !== boardFen || followed.search !== search) {
    setFollowed({ boardFen, search });
    setLine([]);
    setPage(1);
    setWanted(undefined);
    setOpened(undefined);
    setError("");
  }
  const target = line.at(-1)?.fen ?? boardFen;
  const query = JSON.stringify([source, page, target]);
  const matches = found?.query === query ? found.matches : undefined;
  const answered = matches !== undefined;
  const record = use(RecordActivity);
  const recorded = useRef<Props["search"]>(undefined);
  useEffect(() => {
    if (!shown || !source || !target || answered) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    api.position(source, page, target, signal).then(
      (result) => {
        if (signal.aborted) return;
        setFound({ query, matches: result });
        // Only the search that the player started. One entry for each position after it would show
        // when somebody moves.
        if (recorded.current === search) return;
        recorded.current = search;
        record({
          kind: "searched",
          place: "position",
          found: result.total > 0,
        });
      },
      (error) => {
        if (signal.aborted) return;
        // A position search has no other reason for this status.
        if (error instanceof ApiError && error.status === 404)
          onRevoked(source);
        else setError(message(error));
      },
    );
    return () => controller.abort();
  }, [
    api,
    source,
    page,
    target,
    query,
    retry,
    shown,
    answered,
    search,
    record,
  ]);
  // Going back to the matches or asking for another game leaves this request behind, so a late
  // answer never replaces what the player chose since.
  useEffect(() => {
    if (!source || !wanted) return;
    if (!shown) {
      setWanted(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    api.game(source, wanted.number, signal).then(
      (game) => {
        if (signal.aborted) return;
        setWanted(undefined);
        if (!game.positions[wanted.ply]) {
          setError("The matching position is missing from this game.");
          return;
        }
        board.current?.scrollIntoView({ block: "nearest" });
        setOpened({ row: wanted, game, ply: wanted.ply });
      },
      (error) => {
        if (signal.aborted) return;
        setWanted(undefined);
        setError(message(error));
      },
    );
    return () => controller.abort();
  }, [api, source, wanted, shown]);

  if (!collection)
    return (
      <section className="cloudPane" aria-label="Zobrist Cloud">
        <div className="bar">
          <h2>Zobrist Cloud</h2>
        </div>
        {revoked && (
          <p className="notice" role="alert">
            This collection is no longer available.
          </p>
        )}
        {collections.length > 0 && (
          <p className="notice">
            Choose a collection. Zobrist Cloud receives this position when one
            is selected.
          </p>
        )}
        <CloudCatalog collections={collections} onSelect={choose} />
      </section>
    );

  function follow(next: Position[]) {
    board.current?.scrollIntoView({ block: "nearest" });
    setLine(next);
    setPage(1);
    setError("");
  }

  function open(row: Match) {
    // The matches are out of view while a game is open, so only their list has a place to keep.
    if (!opened && panel.current)
      setLeft({ panel: panel.current.scrollTop, page: window.scrollY });
    setError("");
    setWanted(row);
  }

  function backToMatches() {
    // The list needs its height back before anything can scroll to its place.
    flushSync(() => {
      setOpened(undefined);
      setWanted(undefined);
      setError("");
    });
    if (!panel.current) return;
    panel.current.scrollTop = left.panel;
    // On a phone the page scrolls instead of the panel.
    window.scrollTo(0, left.page);
  }

  const opening = wanted !== undefined;
  const games = matches?.games ?? [];
  const listed = opened
    ? games.findIndex(({ number }) => number === opened.row.number)
    : -1;
  const fen = opened ? opened.game.positions[opened.ply]?.fen : target;
  const ply = opened?.ply ?? line.length;
  const bottomSide = flipped ? "black" : "white";
  function jump(index: number) {
    if (index === ply) return;
    if (opened) {
      board.current?.scrollIntoView({ block: "nearest" });
      setOpened({ ...opened, ply: index });
    } else follow(line.slice(0, index));
  }

  return (
    <section ref={panel} className="cloudPane" aria-label="Zobrist Cloud">
      <section ref={board} className="board panel" aria-label="Position">
        <div className="bar">
          {opened ? (
            <>
              <IconButton
                name="Back to matches"
                icon={ArrowLeft}
                onClick={backToMatches}
              />
              {listed >= 0 && (
                <GameNavigation
                  position={listed + 1}
                  total={games.length}
                  busy={opening}
                  browse={(direction) => {
                    const next = games[listed + direction];
                    if (next) open(next);
                  }}
                />
              )}
            </>
          ) : (
            <IconButton
              name="Back to collections"
              icon={ArrowLeft}
              onClick={() => choose()}
            />
          )}
          <h2 className="truncate" title={collection.name}>
            {collection.name}
          </h2>
          <CloudInfo collection={collection} />
        </div>
        <CloudCredit collection={collection} compact />
        <div
          data-current={!opened && line.length === 0 ? true : undefined}
          className="diagram"
        >
          {fen && (
            <PlayerBoard
              bottomSide={bottomSide}
              turn={fen.split(" ")[1] === "w" ? "white" : "black"}
              players={{
                white: { name: opened?.game.white },
                black: { name: opened?.game.black },
              }}
              hasMoves
              navigation={
                <Navigation
                  ply={ply}
                  last={opened && opened.game.positions.length - 1}
                  busy={opening && !opened}
                  shown={shown}
                  flipped={flipped}
                  flip={() => setFlipped(!flipped)}
                  jump={jump}
                />
              }
            >
              <ReadOnlyBoard fen={fen} bottomSide={bottomSide} />
            </PlayerBoard>
          )}
        </div>
        <div
          className="bar line"
          data-current={!opened && line.length === 0 ? true : undefined}
        >
          {opened ? (
            <button
              type="button"
              className="match"
              disabled={ply === opened.row.ply}
              onClick={() => jump(opened.row.ply)}
            >
              {ply === opened.row.ply ? "Match" : "Go to match"}
            </button>
          ) : line.length ? (
            <MoveList
              positions={line}
              ply={ply}
              jump={jump}
              disabled={opening}
            />
          ) : (
            <span className="start">
              {target ? "Current board position" : "No board position"}
            </span>
          )}
        </div>
      </section>
      {opened && (
        <section className="game panel" aria-label="Reference game">
          <div className="bar">
            <h2
              className="truncate"
              title={`${opened.game.white} – ${opened.game.black}`}
            >
              {opened.game.white} – {opened.game.black}
            </h2>
            <strong>{referenceResult(opened.game.result)}</strong>
            <button
              type="button"
              className="primary"
              onClick={() => {
                record({ kind: "clicked", button: "analyse-game" });
                analyze(opened.game, opened.ply);
              }}
            >
              <NotebookPen /> Analyse game
            </button>
          </div>
          {error && (
            <p className="notice" role="alert">
              {error}
            </p>
          )}
          {opened.game.event && (
            <p className="event truncate" title={opened.game.event}>
              {opened.game.event}
            </p>
          )}
          <MoveList
            positions={opened.game.positions.slice(1)}
            ply={ply}
            jump={jump}
          />
          <details>
            <summary>Original PGN</summary>
            <pre>{opened.game.pgn}</pre>
          </details>
        </section>
      )}
      <div className="results" hidden={!!opened}>
        {error && (
          <p className="notice panel" role="alert">
            {error}{" "}
            {!matches && (
              <button type="button" onClick={() => setRetry(retry + 1)}>
                Retry
              </button>
            )}
          </p>
        )}
        {matches ? (
          <Results
            matches={matches}
            page={page}
            goTo={setPage}
            opening={opening}
            play={(move) => follow([...line, move])}
            open={open}
          />
        ) : (
          !error && (
            <p className="notice panel" role="status">
              {target
                ? "Finding games…"
                : "The search starts when the board shows a position."}
            </p>
          )
        )}
      </div>
    </section>
  );
}

const keyHints = { Home: "Home", ArrowLeft: "←", ArrowRight: "→", End: "End" };

/** The move controls of the board. Its buttons and the desktop keys share their steps. */
export function Navigation({
  ply,
  last,
  busy,
  shown,
  flipped,
  flip,
  jump,
}: {
  ply: number;
  /** The last ply of an open game. The explored line has no moves ahead. */
  last: number | undefined;
  busy: boolean;
  shown: boolean;
  flipped: boolean;
  flip: () => void;
  jump: (ply: number) => void;
}) {
  const targets = {
    Home: 0,
    ArrowLeft: ply - 1,
    ArrowRight: ply + 1,
    End: last,
  };
  function step({ key, name }: MoveStep) {
    const back = key === "Home" || key === "ArrowLeft";
    const target = back || last !== undefined ? targets[key] : undefined;
    if (target === undefined) return;
    return {
      title: `${name} (${keyHints[key]})`,
      disabled: busy || (back ? !ply : ply === last),
      go: () => jump(target),
    };
  }
  // A layout effect without dependencies, so a held key always starts from the ply on screen.
  // It hears a key before the analysis does. While this board shows a line or a game of its own,
  // the analysis never gets a move key, not even one that has nowhere to go here.
  useLayoutEffect(() => {
    if (!shown) return;
    function press(event: KeyboardEvent) {
      const { target } = event;
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        (target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.closest("input, textarea, select"))) ||
        document.querySelector('dialog[open], [role="menu"], :popover-open')
      )
        return;
      const pressed = moveSteps.find(({ key }) => key === event.key);
      if (!pressed) return;
      if (ply || last !== undefined) event.stopPropagation();
      const offered = step(pressed);
      if (!offered || offered.disabled) return;
      event.preventDefault();
      offered.go();
    }
    document.addEventListener("keydown", press, true);
    return () => document.removeEventListener("keydown", press, true);
  });
  return (
    <MoveNavigation
      flip={{ name: "Flip board", pressed: flipped, run: flip }}
      step={step}
    />
  );
}

function MoveList({
  positions,
  ply,
  jump,
  disabled,
}: {
  positions: Position[];
  ply: number;
  jump: (ply: number) => void;
  disabled?: boolean;
}) {
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const move = active.current;
    const list = move?.parentElement;
    if (!move || !list) return;
    // Keep the board in view even for a move deep in a long game.
    list.scrollTop =
      move.offsetTop - (list.clientHeight - move.offsetHeight) / 2;
    list.scrollLeft =
      move.offsetLeft - (list.clientWidth - move.offsetWidth) / 2;
  }, [ply]);
  return (
    <div className="moves">
      {positions.map(({ fen, san }, index) => (
        <button
          type="button"
          key={fen}
          aria-current={index + 1 === ply ? "step" : undefined}
          ref={index === Math.max(0, ply - 1) ? active : null}
          disabled={disabled}
          onClick={() => jump(index + 1)}
        >
          {fen.split(" ")[1] === "b" && <span>{fen.split(" ")[5]}. </span>}
          {san}
        </button>
      ))}
    </div>
  );
}

const pageSize = 100;

export function Results({
  matches,
  page,
  goTo,
  opening,
  play,
  open,
}: {
  matches: Matches;
  page: number;
  goTo: (page: number) => void;
  opening: boolean;
  play: (move: Position) => void;
  open: (row: Match) => void;
}) {
  const { moves, games, total } = matches;
  const pages = Math.ceil(total / pageSize);
  return (
    <>
      <section className="continuations panel" aria-label="Continuations">
        <div className="bar">
          <h2>Continuations</h2>
          <span>
            {moves.length} {moves.length === 1 ? "move" : "moves"}
          </span>
        </div>
        {moves.length ? (
          <div className="rows">
            <ContinuationTable
              moves={moves.map((move) => ({
                ...move,
                play: opening ? null : () => play(move),
              }))}
              total={total}
            />
          </div>
        ) : (
          <p className="notice">
            {total
              ? "All matching games end here."
              : "No continuations in this collection."}
          </p>
        )}
      </section>
      <section className="games panel" aria-label="Matching games">
        <div className="bar">
          <h2>
            Games <span>{total.toLocaleString("en")}</span>
          </h2>
          {opening && <span role="status">Opening…</span>}
          {pages > 1 && (
            <div className="pager">
              <IconButton
                name="Previous page"
                icon={ChevronLeft}
                disabled={opening || page === 1}
                onClick={() => goTo(page - 1)}
              />
              {page} / {pages}
              <IconButton
                name="Next page"
                icon={ChevronRight}
                disabled={opening || page === pages}
                onClick={() => goTo(page + 1)}
              />
            </div>
          )}
        </div>
        {games.length ? (
          <div className="rows">
            <div className="gameRow columns">
              <span>White</span>
              <span>Black</span>
              <span>Result</span>
              <span>Event</span>
              <span>Year</span>
            </div>
            {games.map((row) => (
              <ReferenceGame
                key={row.number}
                game={row}
                busy={opening}
                open={open}
              />
            ))}
          </div>
        ) : (
          <p className="notice">No games match this position.</p>
        )}
      </section>
    </>
  );
}
