import { useEffect, useState } from "react";
import { receivingBoards, type Shown } from "../board/tabs";
import type { CollectionEntry } from "../generated/CollectionEntry";
import { ask, errorText } from "../ipc";
import { Page } from "./Databases";
import styles from "./Phone.module.css";

const { rows, row, detail, text, refusal, search, group, found } = styles;

/** All files of the collection in one list, because a phone has no room for a tree. */
async function savedFiles() {
  const { collection } = await ask({ type: "GetFileCollection" });
  if (collection.type === "Unavailable") throw new Error(collection.message);
  const lists = await Promise.all(
    collection.entries.map(async (entry) =>
      entry.kind === "Folder"
        ? (await ask({ type: "ReadPgnFolder", path: entry.path })).entries
        : [entry],
    ),
  );
  return lists.flat().filter(({ kind }) => kind === "File");
}

/** The games that the player can bring to the board: the other open ones and the saved ones. */
export function FileList({
  shown,
  saved,
  back,
  show,
  open,
}: {
  shown: Shown;
  /** Whether the page also lists the saved games. */
  saved: boolean;
  back: () => void;
  show: (game: number) => void;
  open: (path: string) => void;
}) {
  const [files, setFiles] = useState<readonly CollectionEntry[]>();
  const [problem, setProblem] = useState<string>();
  const [wanted, setWanted] = useState("");
  useEffect(() => {
    if (!saved) return;
    let current = true;
    savedFiles().then(
      (next) => {
        if (current) setFiles(next);
      },
      (error) => {
        if (current) setProblem(errorText(error));
      },
    );
    return () => {
      current = false;
    };
  }, [saved]);
  const boards = receivingBoards(shown);
  const term = wanted.trim().toLocaleLowerCase();
  const matches = files?.filter(({ name }) =>
    name.toLocaleLowerCase().includes(term),
  );
  return (
    <Page title="Files" back={back}>
      <div className={found}>
        {boards.length > 1 && (
          <>
            <h2 className={group}>Open games</h2>
            <ul className={rows} aria-label="Open games">
              {boards.map(({ tab: { game, picture }, name }) => (
                <li key={game}>
                  <button
                    type="button"
                    className={row}
                    aria-current={game === shown.shownTab}
                    onClick={() => show(game)}
                  >
                    <span>{name}</span>
                    <span className={detail}>
                      {picture.unsaved ? "Not saved" : ""}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {saved && (
          <>
            <h2 className={group}>Saved games</h2>
            {problem && (
              <p className={`${text} ${refusal}`} role="alert">
                {problem}
              </p>
            )}
            {!files && !problem && (
              <p className={text} role="status">
                Loading files…
              </p>
            )}
            {files?.length === 0 && (
              <p className={text} role="status">
                Nothing is saved yet. Save the game on the board to find it
                here.
              </p>
            )}
            {!!files?.length && (
              <input
                type="search"
                className={search}
                aria-label="Find a file"
                placeholder="Find a file"
                value={wanted}
                onChange={(event) => setWanted(event.target.value)}
              />
            )}
            {!!files?.length && matches?.length === 0 && (
              <p className={text} role="status">
                No file matches.
              </p>
            )}
            <ul className={rows} aria-label="Saved games">
              {matches?.map(({ path, name }) => (
                <li key={path}>
                  <button
                    type="button"
                    className={row}
                    onClick={() => open(path)}
                  >
                    <span>{name}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Page>
  );
}
