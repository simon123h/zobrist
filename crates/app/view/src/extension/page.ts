/** What the player has open, as far as the address of the tab tells. */
export type OpenPage =
  | { site: "Lichess" | "Chess.com"; game?: string }
  | { site: "other" };

export function openPage(address: string | undefined): OpenPage {
  const url = address ? URL.parse(address) : null;
  if (url?.host === "lichess.org") {
    // A player's own address has four more characters, which let anyone move for that player.
    // They never leave this function.
    const game = /^\/(\w{8})(?:\w{4})?(?:\/(?:white|black))?\/?$/.exec(
      url.pathname,
    )?.[1];
    return {
      site: "Lichess",
      ...(game && !lichessPages.includes(game) && { game }),
    };
  }
  if (url?.host === "www.chess.com") {
    // Live and daily games are numbered separately, so the kind belongs to the ID.
    const [, before, after, id] =
      /(?:\/(live|daily))?\/game\/(?:(live|daily)\/)?(\d+|[0-9a-f-]{36})(?:\/|$)/.exec(
        url.pathname,
      ) ?? [];
    const game = [before ?? after, id].filter(Boolean).join("/");
    return { site: "Chess.com", ...(game && { game }) };
  }
  return { site: "other" };
}

/** Pages of Lichess whose names are as long as the ID of a game. */
const lichessPages = ["analysis", "practice", "streamer", "training"];
