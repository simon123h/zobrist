export type FoundGame = {
  white: string;
  black: string;
  result: string;
  /** As in the PGN, such as 2026.12.25. */
  date: string;
  pgn: string;
};

/** A reason that the player can read. */
export class Refusal extends Error {}

export async function lichessGame(id: string): Promise<FoundGame> {
  // Lichess answers a missing game without the header that lets this page read the answer, so it
  // looks like a failed connection.
  const response = await ask(`https://lichess.org/game/export/${id}`, {
    headers: { Accept: "application/x-chess-pgn" },
  });
  if (!response?.ok)
    throw new Refusal(
      "Could not get a game from this page. Open a finished game and try again.",
    );
  return finished(await response.text());
}

type Archive = { games: { url: string; uuid: string; pgn?: string }[] };

/** How many months with games are searched for the game of the open page. */
const months = 3;

/** The game with this ID, such as live/42, or the newest one of the player. */
export async function chessComGame(
  player: string,
  id?: string,
): Promise<FoundGame> {
  const list = await chessCom<{ archives: string[] }>(
    `https://api.chess.com/pub/player/${encodeURIComponent(player.toLowerCase())}/games/archives`,
  );
  if (!list) throw new Refusal(`Chess.com knows no player “${player}”.`);
  for (const month of list.archives.slice(-months).reverse()) {
    const games = (await chessCom<Archive>(month))?.games ?? [];
    const game = id
      ? games.find(
          ({ url, uuid }) =>
            `/${id}`.endsWith(`/${uuid}`) || url.endsWith(`/${id}`),
        )
      : games.at(-1);
    if (game?.pgn) return finished(game.pgn);
  }
  throw new Refusal(
    id
      ? `This game is not among the latest games of ${player}. A game appears a few minutes after its end.`
      : `${player} has no finished games.`,
  );
}

/** The answer of the public interface, or nothing when it does not know the address. */
async function chessCom<T>(address: string): Promise<T | undefined> {
  const response = await ask(address);
  if (response?.status === 404) return undefined;
  if (!response?.ok)
    throw new Refusal("Chess.com does not answer. Try again later.");
  return response.json();
}

async function ask(address: string, options?: RequestInit) {
  const response = await fetch(address, {
    ...options,
    credentials: "omit",
    referrerPolicy: "no-referrer",
  }).catch(() => undefined);
  if (response?.status === 429)
    throw new Refusal("Too many requests. Try again in a minute.");
  return response;
}

function finished(pgn: string): FoundGame {
  const tag = (name: string) =>
    new RegExp(`^\\[${name} "(.*)"\\]\\r?$`, "m")
      .exec(pgn)?.[1]
      ?.replace(/\\(["\\])/g, "$1");
  const result = tag("Result") ?? "*";
  if (result === "*")
    throw new Refusal(
      "This game has no result yet. Come back when it is over.",
    );
  if (!["Standard", "From Position"].includes(tag("Variant") ?? "Standard"))
    throw new Refusal("Zobrist opens only standard chess games.");
  return {
    white: tag("White") ?? "?",
    black: tag("Black") ?? "?",
    result,
    date: tag("UTCDate") ?? tag("Date") ?? "",
    pgn,
  };
}

/** The address that opens a Lichess game in the desktop app, which loads the game itself. */
export function appAddress(id: string) {
  const link = encodeURIComponent(`https://lichess.org/${id}`);
  return `zobrist://game?link=${link}`;
}

/**
 * The address that opens the game on the board. Browsers keep the part behind the # to
 * themselves, so the game stays out of the logs of the server.
 */
export function analysisAddress({ white, black, pgn }: FoundGame) {
  const title = encodeURIComponent(`${white} vs ${black}`);
  return `https://zobrist.app/#title=${title}&pgn=${encodeURIComponent(pgn)}`;
}
