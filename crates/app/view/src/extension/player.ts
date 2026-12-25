const key = "zobrist.chessComPlayer";

/** The public Chess.com username that the player entered in this browser, or nothing. */
export function savedPlayer() {
  return window.localStorage.getItem(key) ?? "";
}

export function savePlayer(name: string) {
  window.localStorage.setItem(key, name);
}
