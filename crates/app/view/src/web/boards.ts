import type { Client } from "./api";
import { type Games, openGames } from "./games";
import { boardKeeper, browserShelf } from "./session";
import { withoutSample } from "./welcome";

type Boards = { games: Games; keeper: ReturnType<typeof boardKeeper> };

async function start(): Promise<Boards> {
  // Before anything takes time, or another tab would take this one for closed.
  const shelf = browserShelf();
  const { games, kept } = withoutSample(
    await openGames((reason) => tell(reason)),
  );
  const keeper = boardKeeper(kept, shelf);
  keeper.watch(window);
  running = { games, keeper };
  return running;
}

let running: Boards | undefined;
let starting: Promise<Boards> | undefined;
let tell = (_: string) => {};

/** The open games of this page, which outlast the frame that shows them. */
export function openBoards() {
  starting ??= start();
  return starting;
}

/** Hears why a change to an open game was refused. The latest listener counts. */
export function hearRefusals(listener: (reason: string) => void) {
  tell = listener;
}

/** The session of this client is over. Call it while the frame still stands. */
export function leaveBoards(api: Client) {
  void running?.keeper.leave(api);
}

/** How many games and refused comments of this account a sign-out would lose. */
export async function unsavedGames(owner: string) {
  const { keeper } = await openBoards();
  return keeper.unsavedBeforeSignOut(owner);
}

/** Deletes the open games from the browser. Wait for this before the player signs out. */
export async function forgetGames() {
  const { keeper } = await openBoards();
  await keeper.signOut();
}

/**
 * Asks before a sign-out loses changes, then deletes the games that the frame has kept in the
 * browser. Resolves to whether the player signs out.
 */
export async function discardGames(owner: string, dirty: boolean) {
  // A browser that cannot keep games must not hold the player here.
  const kept = await unsavedGames(owner).catch(() => 0);
  if (
    (dirty || kept) &&
    !window.confirm("Discard unsaved changes and sign out?")
  )
    return false;
  await forgetGames().catch(() => {});
  return true;
}

/** The keeper once the boards have started, for the answers that a sign-out needs at once. */
export function keeperOfBoards() {
  return running?.keeper;
}
