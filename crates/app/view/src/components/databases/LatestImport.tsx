import { useState } from "react";
import type { ImportPlace, PageApp } from "../../component";
import styles from "../../controls/CollectionPage.module.css";
import { PgnProgress } from "../../controls/PgnProgress";
import { ask, errorText } from "../../ipc";
import { openCollection, useDatabases } from "./DatabasesPage";
import page from "./Imports.module.css";

const { button, line, refusal } = styles;
const { result } = page;

/** The latest import from this place: its progress, where it went, or why it failed. */
export function LatestImport({
  place,
  app,
}: {
  place: ImportPlace;
  app: PageApp;
}) {
  const { latest } = useDatabases(false, false);
  const shown = latest?.place === place ? latest : null;
  return (
    <div role="status">
      {shown?.kind === "Importing" ? (
        <div className={result}>
          <p>Importing “{shown.name}”…</p>
          <PgnProgress destination={shown.destination} />
        </div>
      ) : shown?.kind === "Failed" ? (
        <p className={refusal}>
          “{shown.name}” was not imported. {shown.message}
        </p>
      ) : (
        shown && <Saved key={shown.path} saved={shown} app={app} />
      )}
    </div>
  );
}

function Saved({
  saved: { name, path, games, problems, firstProblem },
  app,
}: {
  saved: {
    name: string;
    path: string;
    games: number;
    problems: number;
    firstProblem: string | null;
  };
  app: PageApp;
}) {
  const [failure, setFailure] = useState<string>();
  return (
    <div className={result}>
      <p>
        Imported {games.toLocaleString("en")} {games === 1 ? "game" : "games"}{" "}
        from “{name}”. Saved as
        <bdi>{path}</bdi>
      </p>
      {firstProblem !== null && (
        <p className={line}>
          {problems.toLocaleString("en")}{" "}
          {problems === 1 ? "problem" : "problems"} · {firstProblem}
        </p>
      )}
      <button
        type="button"
        className={button}
        onClick={() => openCollection(app, path)}
      >
        Open database
      </button>
      <button
        type="button"
        className={button}
        onClick={async () => {
          setFailure(undefined);
          try {
            await ask({ type: "RevealDatabase", path });
          } catch (cause) {
            setFailure(errorText(cause));
          }
        }}
      >
        Show in folder
      </button>
      {failure && (
        <p className={refusal} role="alert">
          {failure}
        </p>
      )}
    </div>
  );
}
