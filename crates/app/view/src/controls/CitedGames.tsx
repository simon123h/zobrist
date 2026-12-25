import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useMemo,
  useState,
} from "react";
import { type App, LibraryRevision } from "../component";
import type { CitedGame } from "../generated/CitedGame";
import { ask, errorText } from "../ipc";
import styles from "./Notation.module.css";

const { citation, problem } = styles;

export const CitedGames = createContext<{
  games: readonly CitedGame[];
  /** Opens the first game in front and the others behind it. */
  open: (numbers: readonly number[]) => Promise<void>;
}>({ games: [], open: async () => {} });

/** Makes the citations in the comments inside lead to the games of Reference Games. */
export function CitationLinks({
  app,
  children,
}: {
  app: App;
  children: ReactNode;
}) {
  const library = use(LibraryRevision);
  const [cited, setCited] = useState<{
    path: string | null;
    games: CitedGame[];
  }>();
  // The database may have new games after each change of the library.
  useEffect(() => {
    let current = true;
    ask({ type: "ListCitations" }).then(
      (answer) => current && setCited(answer),
      // A comment without a link still names its game.
      () => current && setCited(undefined),
    );
    return () => {
      current = false;
    };
  }, [library]);
  const value = useMemo(() => {
    const { path, games = [] } = cited ?? {};
    return {
      games,
      async open(numbers: readonly number[]) {
        if (!path) return;
        for (const [index, number] of numbers.entries()) {
          const { answer } = await ask({
            type: "OpenDatabaseGame",
            path,
            number,
          });
          if (answer.type === "Refusal")
            throw new Error(
              answer.system ?? "The cited game cannot be opened.",
            );
          app.openOnBoard({
            ...answer,
            databaseTarget: { path, number },
            background: index > 0,
          });
        }
      },
    };
  }, [cited, app]);
  return <CitedGames value={value}>{children}</CitedGames>;
}

function Citation({ name, numbers }: { name: string; numbers: number[] }) {
  const { open } = use(CitedGames);
  const [failure, setFailure] = useState("");
  return (
    <>
      <button
        type="button"
        className={citation}
        title={
          numbers.length > 1
            ? `Open the ${numbers.length} games with this citation`
            : "Open the cited game"
        }
        onClick={() => {
          setFailure("");
          open(numbers).catch((cause: unknown) => setFailure(errorText(cause)));
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {name}
      </button>
      {failure && (
        <span className={problem} role="alert">
          {failure}
        </span>
      )}
    </>
  );
}

/** The text of a comment, in which every citation of a known game is a link. */
export function CommentText({ text }: { text: string }): ReactNode {
  const { games } = use(CitedGames);
  // One citation can begin like another, so the longest one counts.
  const name = games
    .map(({ citation }) => citation)
    .filter((citation) => text.includes(citation))
    .reduce((best, other) => (other.length > best.length ? other : best), "");
  if (!name) return text;
  // Nothing in the comment tells games with the same citation apart.
  const numbers = games
    .filter(({ citation }) => citation === name)
    .map(({ number }) => number);
  const start = text.indexOf(name);
  return (
    <>
      <CommentText text={text.slice(0, start)} />
      <Citation name={name} numbers={numbers} />
      <CommentText text={text.slice(start + name.length)} />
    </>
  );
}
