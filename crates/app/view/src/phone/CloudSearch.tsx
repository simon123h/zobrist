import { useCallback, useEffect, useState } from "react";
import type { Game } from "../component";
import {
  CloudCredit,
  creditedArchive,
  isPlanned,
} from "../controls/CloudCatalog";
import { ContinuationTable } from "../controls/ContinuationTable";
import type { CloudCollection } from "../generated/CloudCollection";
import type { CloudConnection } from "../generated/CloudConnection";
import type { CloudGameTarget } from "../generated/CloudGameTarget";
import type { CloudRefusal } from "../generated/CloudRefusal";
import type { CloudSearchAnswer } from "../generated/CloudSearchAnswer";
import { ask, errorText } from "../ipc";
import { GameRows, PageTurner } from "./GameRows";
import styles from "./Phone.module.css";

const { found, source, text, refusal } = styles;

const failed = { type: "Refused", refusal: "Failed" } as const;

/** What the player reads instead of an answer. */
export const cloudRefusals: Record<CloudRefusal, string> = {
  Unavailable: "Zobrist Cloud is not available here.",
  SignedOut: "Sign in to use Zobrist Cloud.",
  Waiting: "Your Zobrist account is waiting for approval.",
  Blocked: "Your Zobrist account is blocked.",
  Offline: "Zobrist Cloud could not be reached. Check your connection.",
  Expired: "Your session has ended. Sign in again to use Zobrist Cloud.",
  CollectionMissing: "This collection is no longer available.",
  GameMissing: "This game is no longer in the collection.",
  PageMissing: "This page is no longer available.",
  Mismatch: "This game does not reach the position on the board.",
  Changed: "The position on the board has changed.",
  Failed: "Zobrist Cloud gave an unexpected answer. Try again later.",
};

/** The collections of the account. The chosen one stays while other games come to the board. */
export function useCloud() {
  const [connection, setConnection] = useState<CloudConnection>();
  const [chosen, choose] = useState<string>();
  const connect = useCallback(async () => {
    setConnection(undefined);
    setConnection(
      await ask({ type: "ConnectCloud" }).then(
        ({ answer }) => answer,
        () => failed,
      ),
    );
  }, []);
  return { connection, connect, chosen, choose };
}

/** The moves and the games of a Cloud collection in the position on the board. */
export function CloudSearch({
  game,
  cloud: { connection, connect, chosen, choose },
  open,
}: {
  game: Game;
  cloud: ReturnType<typeof useCloud>;
  open: (target: CloudGameTarget) => void;
}) {
  if (!connection)
    return (
      <p className={text} role="status">
        Connecting to Zobrist Cloud…
      </p>
    );
  if (connection.type === "Refused")
    return (
      <Refused
        refused={connection.refusal}
        answer="Try again"
        run={() => void connect()}
      />
    );
  const playable = connection.collections.filter((entry) => !isPlanned(entry));
  if (playable.length === 0)
    return (
      <p className={text} role="status">
        No Zobrist Cloud collections are available.
      </p>
    );
  // A choice that is gone must not send the position to a collection the player did not choose.
  const collection = chosen
    ? playable.find(({ id }) => id === chosen)
    : (playable.find(({ id }) => id === creditedArchive) ??
      (playable.length === 1 ? playable[0] : undefined));
  const {
    id,
    picture: { revision },
  } = game;
  return (
    <div className={found}>
      {(playable.length > 1 || !collection) && (
        <select
          className={source}
          aria-label="Collection to search"
          value={collection?.id ?? ""}
          onChange={(event) => choose(event.target.value)}
        >
          {!collection && (
            <option value="" disabled>
              Choose a collection
            </option>
          )}
          {playable.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}
            </option>
          ))}
        </select>
      )}
      {collection ? (
        <CloudMatches
          key={JSON.stringify([collection.id, id, revision])}
          game={game}
          collection={collection}
          connect={connect}
          open={open}
        />
      ) : (
        <p className={text}>
          Zobrist Cloud receives the position on the board when you choose a
          collection.
        </p>
      )}
    </div>
  );
}

function CloudMatches({
  game,
  collection: searched,
  connect,
  open,
}: {
  game: Game;
  collection: CloudCollection;
  connect: () => Promise<void>;
  open: (target: CloudGameTarget) => void;
}) {
  const {
    id,
    picture: { revision },
  } = game;
  const { id: collection } = searched;
  const [page, setPage] = useState(1);
  const [answer, setAnswer] = useState<CloudSearchAnswer>();
  useEffect(() => {
    let current = true;
    setAnswer(undefined);
    // A player who steps through the moves asks only for the position where they stop.
    const timer = setTimeout(
      () =>
        ask({
          type: "SearchCloudPosition",
          game: id,
          revision,
          collection,
          page,
        })
          .then(
            (response) => response.answer,
            () => failed,
          )
          .then((next) => {
            if (current) setAnswer(next);
          }),
      350,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [id, revision, collection, page]);
  return (
    <CloudResult
      game={game}
      collection={searched}
      answer={answer}
      turn={setPage}
      connect={connect}
      open={({ number, ply }) =>
        open({ game: id, revision, collection, number, ply })
      }
    />
  );
}

export function CloudResult({
  game,
  collection,
  answer,
  turn,
  connect,
  open,
}: {
  game: Game;
  collection: CloudCollection;
  /** Nothing while the search runs. */
  answer: CloudSearchAnswer | undefined;
  turn: (page: number) => void;
  connect: () => Promise<void>;
  open: (row: { number: number; ply: number }) => void;
}) {
  const [problem, setProblem] = useState<string>();
  if (!answer)
    return (
      <p className={text} role="status">
        Searching…
      </p>
    );
  if (answer.type === "Refused")
    return answer.refusal === "PageMissing" ? (
      <Refused refused="PageMissing" answer="First page" run={() => turn(1)} />
    ) : (
      <Refused
        refused={answer.refusal}
        answer="Try again"
        run={() => void connect()}
      />
    );
  if (answer.total === 0)
    return (
      <p className={text} role="status">
        No game reaches this position.
      </p>
    );
  return (
    <>
      {problem && (
        <p className={`${text} ${refusal}`} role="alert">
          {problem}
        </p>
      )}
      {answer.moves.length > 0 && (
        <ContinuationTable
          total={answer.total}
          moves={answer.moves.map(({ san, play, counts }) => ({
            san,
            ...counts,
            play: () => {
              game
                .edit({ type: "PlayMove", ...play })
                .catch((error) => setProblem(errorText(error)));
            },
          }))}
        />
      )}
      <CloudCredit collection={collection} compact />
      <GameRows
        rows={answer.games.map(({ year, ...row }) => ({
          ...row,
          date: year === null ? "" : String(year),
        }))}
        open={open}
      />
      <PageTurner page={answer.page} total={answer.total} turn={turn} />
    </>
  );
}

function Refused({
  refused,
  answer,
  run,
}: {
  refused: CloudRefusal;
  answer: string;
  run: () => void;
}) {
  return (
    <div className={text}>
      <p className={refusal} role="alert">
        {cloudRefusals[refused]}
      </p>
      <button type="button" className="actionButton" onClick={run}>
        {answer}
      </button>
    </div>
  );
}
