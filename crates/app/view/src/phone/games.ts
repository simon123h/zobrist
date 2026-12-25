import { type Change, openTab, type Shown } from "../board/tabs";
import { hasDraft } from "../controls/Notation";
import type { GamePicture } from "../generated/GamePicture";
import { ask, errorText } from "../ipc";

/** Whether another game on the board would delete what the player entered there. */
export const wouldLose = (
  { unsaved, notation }: Pick<GamePicture, "unsaved" | "notation">,
  identity: object,
) => (unsaved && notation.length > 0) || hasDraft(identity, true);

/** Changes which game is on the one board of the phone. */
export function phoneGames(
  now: () => Shown,
  change: (change: Change) => void,
  inBrowser: boolean,
) {
  const identities = new Map<number | undefined, object>();
  /** The notation keeps an unfinished comment under this object, so each game keeps its own. */
  function identityOf(game: number | undefined) {
    const identity = identities.get(game) ?? { game };
    identities.set(game, identity);
    return identity;
  }
  const isOpen = (game: number) =>
    now().tabs.some((open) => open.game === game);

  /** Tells later whether the player has gone on with the game since. */
  function watch(game: number) {
    const state = () => {
      const open = now().tabs.find((other) => other.game === game);
      return `${open?.picture.editRevision} ${hasDraft(identityOf(game), true)}`;
    };
    const before = state();
    return () => state() !== before;
  }

  async function close(game: number) {
    change({ type: "closeTab", game });
    // The frame of a wide window can have taken over. Then the game stays open there.
    if (!isOpen(game)) await ask({ type: "CloseGame", game });
  }

  return {
    identityOf,
    /** Opens a game in the place of the one on the board. */
    async replace(openNext: () => Promise<unknown>) {
      const old = now().shownTab;
      const wentOn = old !== undefined && watch(old);
      await openNext();
      // Rust and the web app answer with the open game when it is that one again.
      if (!wentOn || old === now().shownTab) return;
      // The website can answer late. What the player entered since stays open under Files.
      if (inBrowser && wentOn()) return;
      await close(old);
    },
    /**
     * Resolves to the restore itself, for the time when the player has agreed. It refuses if the
     * file has got a newer version since this call. It resolves to what the player should know.
     */
    async prepareRestore(game: number, path: string, number: number) {
      const { stamp } = await ask({ type: "PreparePgnRestore", path, number });
      return async () => {
        const wentOn = watch(game);
        await ask({ type: "RestorePgnState", path, number, stamp });
        if (wentOn())
          return `State ${number} is restored. The game on the board keeps what you have entered since.`;
        // The answer for a game that is still open would be that game as it is.
        await close(game);
        if (isOpen(game)) return undefined;
        try {
          const { answer } = await ask({ type: "OpenGame", path, number: 1 });
          if (answer.type === "Refusal")
            throw new Error(answer.system ?? "It is no longer there.");
          change({ ...answer, type: "openTab" });
          return undefined;
        } catch (error) {
          if (now().shownTab === undefined) await openTab(change);
          return `State ${number} is restored, but the game cannot be opened. ${errorText(error)}`;
        }
      };
    },
  };
}
