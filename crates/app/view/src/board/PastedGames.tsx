import { X } from "lucide-react";
import type { App } from "../component";
import { IconButton } from "../controls/IconButton";
import { ask, errorText } from "../ipc";
import styles from "./PastedGames.module.css";
import type { Change, PastedText, Tab } from "./tabs";

const { line, refusal } = styles;

const NAME = "Pasted games";

/** Above the first game of a pasted text: how many more it holds, and a way to keep them all. */
export function PastedGames({
  tab: { game },
  pasted,
  savesDatabases,
  change,
  app,
}: {
  tab: Pick<Tab, "game">;
  pasted: PastedText;
  /** The web app has no databases, so it shows no button for one. */
  savesDatabases: boolean;
  change: (change: Change) => void;
  app: Pick<App, "tell">;
}) {
  const show = (next: PastedText | undefined) =>
    change({ type: "setPasted", game, pasted: next });

  async function save(text: string, games: number) {
    show({ kind: "Saving", games });
    try {
      const { path } = await ask({ type: "PlaceNewDatabase", name: NAME });
      const saved = await ask({
        type: "ImportPgnText",
        text,
        destination: path,
      });
      app.tell("databaseWritten", { path: saved.path });
      show({
        kind: "Saved",
        games: saved.games,
        path: saved.path,
        problem: saved.firstProblem,
      });
    } catch (cause) {
      show({ kind: "Offered", text, games, problem: errorText(cause) });
    }
  }

  if (pasted.kind === "Saved") {
    const { path, games, problem } = pasted;
    const title = (path.split(/[\\/]/).pop() ?? path).replace(
      /\.zobrist$/i,
      "",
    );
    return (
      <div className={line} role="status">
        <span>
          Saved {games.toLocaleString("en")} games as “{title}”.
          {problem && ` ${problem}.`}
        </span>
        <button
          type="button"
          className="actionButton"
          onClick={() =>
            app.tell("openDatabase", { path, title, background: false })
          }
        >
          Open database
        </button>
        <IconButton
          name="Close message"
          icon={X}
          onClick={() => show(undefined)}
        />
      </div>
    );
  }
  const { games } = pasted;
  const further = games - 1;
  return (
    <div className={line} role="status">
      <span>
        The pasted text holds {further.toLocaleString("en")} more{" "}
        {further === 1 ? "game" : "games"}.
        {pasted.kind === "Offered" && pasted.problem && (
          <span className={refusal}> {pasted.problem}</span>
        )}
      </span>
      {savesDatabases && (
        <button
          type="button"
          className="actionButton"
          disabled={pasted.kind === "Saving"}
          onClick={() =>
            pasted.kind === "Offered" && void save(pasted.text, games)
          }
        >
          {pasted.kind === "Saving"
            ? "Saving…"
            : `Save ${further === 1 ? "both" : `all ${games.toLocaleString("en")}`} as a database`}
        </button>
      )}
      <IconButton
        name="Close message"
        icon={X}
        disabled={pasted.kind === "Saving"}
        onClick={() => show(undefined)}
      />
    </div>
  );
}
