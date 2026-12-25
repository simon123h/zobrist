let heard = () => {};

/** The Cloud tile keeps its collections and choices for the whole page, so it gives its way to drop them. */
export function onCloudAccount(change: () => void) {
  heard = change;
}

/** Tells the Cloud tile that a player signed in, because each account has collections of its own. */
export function cloudAccountChanged() {
  heard();
}
