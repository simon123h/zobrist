import { useEffect, useState } from "react";
import {
  analysisAddress,
  appAddress,
  chessComGame,
  type FoundGame,
  lichessGame,
  Refusal,
} from "./games";
import type { OpenPage } from "./page";
import { savedPlayer, savePlayer } from "./player";

type Search =
  | { state: "searching" }
  | { state: "found"; game: FoundGame }
  | { state: "refused"; reason: string };

/** What a click on the button of the extension shows. Nothing is sent before the next click. */
export function Popup({
  page,
  open,
  openApp,
}: {
  page: OpenPage;
  open: (address: string) => void;
  openApp: (address: string) => void;
}) {
  const [player, setPlayer] = useState(savedPlayer);
  const chessCom = page.site === "Chess.com";
  return (
    <main>
      <h1>Zobrist</h1>
      {page.site === "other" && (
        <p>
          Open a finished game on Lichess or Chess.com and click here again.
        </p>
      )}
      {page.site === "Lichess" && !page.game && (
        <p>Open a finished game on Lichess and click here again.</p>
      )}
      {page.site === "Lichess" && page.game && (
        <Game
          caption="Game on this page"
          find={lichessGame.bind(null, page.game)}
          open={open}
          openApp={openApp.bind(null, appAddress(page.game))}
        />
      )}
      {chessCom && !player && (
        <PlayerForm
          choose={(name) => {
            savePlayer(name);
            setPlayer(name);
          }}
        />
      )}
      {chessCom && player && (
        <>
          <Game
            caption={
              page.game ? "Game on this page" : `Newest game of ${player}`
            }
            find={() => chessComGame(player, page.game)}
            open={open}
          />
          <button type="button" onClick={() => setPlayer("")}>
            Change username
          </button>
        </>
      )}
      <footer>Not affiliated with Lichess or Chess.com.</footer>
    </main>
  );
}

function focusField(field: HTMLInputElement | null) {
  field?.focus();
}

function PlayerForm({ choose }: { choose: (name: string) => void }) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const name = new FormData(event.currentTarget).get("player");
        if (typeof name === "string") choose(name.trim());
      }}
    >
      <label>
        Your Chess.com username
        <input
          ref={focusField}
          name="player"
          defaultValue={savedPlayer()}
          required
          pattern="\s*[A-Za-z0-9_\-]{3,25}\s*"
          title="3 to 25 letters, digits, _ or -"
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <p>It finds your public games and stays in this browser.</p>
      <button type="submit" className="primary">
        Continue
      </button>
    </form>
  );
}

function Game({
  caption,
  find,
  open,
  openApp,
}: {
  caption: string;
  find: () => Promise<FoundGame>;
  open: (address: string) => void;
  /** Absent when the desktop app cannot load the game. */
  openApp?: () => void;
}) {
  const [search, setSearch] = useState<Search>({ state: "searching" });
  // The popup closes with the next click elsewhere, so it looks for one game only.
  useEffect(() => {
    find().then(
      (game) => setSearch({ state: "found", game }),
      (error) =>
        setSearch({
          state: "refused",
          reason:
            error instanceof Refusal
              ? error.message
              : "Could not read the game.",
        }),
    );
  }, []);
  if (search.state === "searching")
    return <p role="status">Looking for the game…</p>;
  if (search.state === "refused") return <p role="alert">{search.reason}</p>;
  const { game } = search;
  return (
    <section aria-label={caption}>
      <p>{caption}</p>
      <strong>
        {game.white} – {game.black}
      </strong>
      <p>
        {game.result.replace("1/2-1/2", "½-½")} · {game.date}
      </p>
      <button
        type="button"
        className="primary"
        onClick={() => open(analysisAddress(game))}
      >
        Analyze on Zobrist
      </button>
      {openApp && (
        <button
          type="button"
          title="Needs the Zobrist app on this computer"
          onClick={openApp}
        >
          Open in the app
        </button>
      )}
    </section>
  );
}
