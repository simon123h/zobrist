import { creditLinks } from "../controls/CloudCatalog";
import type { CloudCollection } from "../generated/CloudCollection";
import type { CloudRefusal } from "../generated/CloudRefusal";
import type { Promotion } from "../generated/Promotion";
import type { Answers } from "./answers";
import { ApiError, type Client } from "./api";
import type { Games } from "./games";

/** What the Cloud needs of the open games. */
export type CloudBoards = Pick<Games, "picture" | "openCopy">;

type Board = { game: number; revision: number };
type Prepared = Board & {
  ticket: number;
  collection: string;
  pgn: string;
  ply: number;
};

/** A search reads a whole collection, everything else only a small part. */
const searchTime = 120_000;
const replyTime = 30_000;
const pageSize = 100;
const nullMove = "--";
const promotions = [
  "queen",
  "rook",
  "bishop",
  "knight",
] as const satisfies readonly Promotion[];

class Refused extends Error {
  constructor(readonly refusal: CloudRefusal) {
    super(refusal);
  }
}

/** The answer, or the reason why there is none. */
async function orRefusal<Answer>(work: () => Promise<Answer>) {
  try {
    return await work();
  } catch (error) {
    const refusal: CloudRefusal =
      error instanceof Refused ? error.refusal : "Failed";
    return { type: "Refused" as const, refusal };
  }
}

async function loadRust() {
  const rust = await import("./rust/zobrist_browser");
  await rust.default();
  return rust;
}

/**
 * Answers the Cloud requests of the desktop app from the server of the page, for one signed-in
 * player. Only a search sends the position on a board.
 */
export function cloudAnswers({
  api,
  boards,
  signedOut,
  searched,
}: {
  api: Client;
  boards: CloudBoards;
  /** Ends a running search, so that the next player does not wait for it. */
  signedOut: AbortSignal;
  /**
   * Hears of the first search of each game in a collection. One call for each position after it
   * would show when somebody moves.
   */
  searched: (found: boolean) => void;
}): Answers {
  let collections: CloudCollection[] | undefined;
  const counted = new Set<string>();
  let tickets = 0;
  let prepared: Prepared | undefined;
  let lastSearch: Promise<unknown> = Promise.resolve();

  /**
   * One slow search at a time keeps a player who steps through a game from piling them up on the
   * server. A search that waited checks its position again, so an outdated one is never sent.
   */
  function inTurn<Answer>(search: () => Promise<Answer>) {
    const answer = lastSearch.then(search);
    lastSearch = answer.catch(() => undefined);
    return answer;
  }

  function grant(collection: string) {
    if (!collections) throw new Refused("Expired");
    if (!collections.some(({ id }) => id === collection))
      throw new Refused("CollectionMissing");
  }

  /** The position that the request was made for, unless the board has closed or moved on. */
  function positionOn({ game, revision }: Board) {
    const picture = boards.picture(game);
    if (picture?.revision !== revision) throw new Refused("Changed");
    return picture.fen;
  }

  function unlist(collection: string): CloudRefusal {
    collections = collections?.filter(({ id }) => id !== collection);
    if (prepared?.collection === collection) prepared = undefined;
    return "CollectionMissing";
  }

  async function reply<Data>(
    data: Promise<Data>,
    meaning: (error: ApiError) => CloudRefusal = () => "Failed",
  ) {
    try {
      return await data;
    } catch (error) {
      // A server that restarts can answer with a page of its proxy instead of JSON.
      if (error instanceof SyntaxError) throw new Refused("Failed");
      if (!(error instanceof ApiError)) throw new Refused("Offline");
      if (error.status !== 401) throw new Refused(meaning(error));
      collections = undefined;
      prepared = undefined;
      throw new Refused("Expired");
    }
  }

  return {
    ConnectCloud: async ({ type }) => ({
      type,
      answer: await orRefusal(async () => {
        const user = await reply(api.me(AbortSignal.timeout(replyTime)));
        if (user.state !== "active") {
          collections = undefined;
          prepared = undefined;
          throw new Refused(user.state === "waiting" ? "Waiting" : "Blocked");
        }
        collections = user.collections;
        return { type: "Connected" as const, collections };
      }),
    }),
    SearchCloudPosition: async ({ type, collection, page, ...board }) => ({
      type,
      answer: await orRefusal(async () => {
        const { fen, total, moves, games } = await inTurn(async () => {
          grant(collection);
          const fen = positionOn(board);
          const time = AbortSignal.timeout(searchTime);
          const found = await reply(
            api.position(
              collection,
              page,
              fen,
              AbortSignal.any([signedOut, time]),
            ),
            ({ status }) => {
              if (status === 404) return unlist(collection);
              return status === 400 && page > 1 ? "PageMissing" : "Failed";
            },
          );
          return { ...found, fen };
        });
        const { cloudMove } = await loadRust();
        positionOn(board);
        const search = `${board.game} ${collection}`;
        if (!counted.has(search)) {
          counted.add(search);
          searched(total > 0);
        }
        return {
          type: "Found" as const,
          total,
          page,
          pages: Math.max(1, Math.ceil(total / pageSize)),
          moves: moves
            .filter(({ san }) => san !== nullMove)
            .map(({ san, games, white, draws, black }) => {
              const { from, to, promotion } = cloudMove(fen, san);
              return {
                san,
                play: {
                  from,
                  to,
                  promotion:
                    promotions.find((name) => name === promotion) ?? null,
                },
                counts: { games, white, draws, black },
              };
            }),
          games,
        };
      }),
    }),
    PrepareCloudGame: async ({ type, collection, number, ply, ...board }) => ({
      type,
      answer: await orRefusal(async () => {
        grant(collection);
        const fen = positionOn(board);
        // The newest request replaces the others at once, so an earlier game cannot open after it.
        tickets += 1;
        const ticket = tickets;
        prepared = undefined;
        const { pgn } = await reply(
          api.game(collection, number, AbortSignal.timeout(replyTime)),
          ({ status, message }) => {
            if (status !== 404) return "Failed";
            return message === "Game not found."
              ? "GameMissing"
              : unlist(collection);
          },
        );
        const { reachesPosition } = await loadRust();
        if (!reachesPosition(pgn, ply, fen)) throw new Refused("Mismatch");
        grant(collection);
        positionOn(board);
        if (ticket !== tickets) throw new Refused("Changed");
        prepared = { ...board, ticket, collection, pgn, ply };
        return { type: "Ready" as const, ticket };
      }),
    }),
    AcceptCloudGame: async ({ type, ticket }) => ({
      type,
      answer: await orRefusal(async () => {
        if (prepared?.ticket !== ticket) throw new Refused("Changed");
        const { pgn, ply, ...board } = prepared;
        prepared = undefined;
        positionOn(board);
        const place = Array<number>(ply).fill(0);
        return {
          type: "Opened" as const,
          ...boards.openCopy({ pgn, place }),
        };
      }),
    }),
    OpenCloudCredit: ({ type, link }) => {
      window.open(creditLinks[link].address, "_blank", "noopener,noreferrer");
      return { type, opened: true };
    },
  };
}
