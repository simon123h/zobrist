import type { Draft } from "./api";

const key = "zobrist.sentGame";
/** Far more than any single game needs, because every page on the web can write such an address. */
const longest = 256 * 1024;

/**
 * Moves a game that another page or the browser extension put behind the # of the address into
 * this tab. The browser never sends that part to the server, and the tab keeps the game while
 * the player signs in on another page.
 */
export function keepSentGame() {
  const sent = new URLSearchParams(window.location.hash.slice(1));
  const pgn = sent.get("pgn");
  if (!pgn) return;
  window.history.replaceState(
    null,
    "",
    window.location.pathname + window.location.search,
  );
  const title = sent.get("title") ?? "";
  if (pgn.length + title.length > longest) return;
  const draft: Draft = { title, pgn };
  try {
    window.sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Without storage the player starts with an empty board.
  }
}

/** The game that was sent to this tab, once. */
export function takeSentGame(): Draft | undefined {
  try {
    const draft = window.sessionStorage.getItem(key);
    window.sessionStorage.removeItem(key);
    return draft ? JSON.parse(draft) : undefined;
  } catch {
    return undefined;
  }
}
