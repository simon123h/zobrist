import { Puzzle } from "lucide-react";
import { use, useEffect, useState } from "react";
import { LibraryRevision, type PageApp } from "../../component";
import { TodayLine } from "../../controls/FilesStart";
import { ask } from "../../ipc";
import { solveMistakes } from "./TacticsPage";

type Mistakes = { positions: number; games: number; more: boolean };

/** Finding none can take a look at thousands of games, so an answer lasts until games are written. */
const known = new Map<string, Promise<Mistakes | undefined>>();
export function forgetMistakes(path: string) {
  known.delete(path);
}

async function mistakesOfOwner(path: string): Promise<Mistakes | undefined> {
  const { owner } = await ask({ type: "ListExercisePlayers", path });
  if (owner === null) return undefined;
  const look = (from: number) =>
    ask({ type: "ListExercises", path, player: owner, from });
  let { exercises, next } = await look(1);
  // One answer covers only so many games and can come back empty before the first mistake.
  while (!exercises.length && next !== null)
    ({ exercises, next } = await look(next));
  return {
    positions: exercises.length,
    games: new Set(exercises.map(({ number }) => number)).size,
    more: next !== null,
  };
}

/** The first database of the player's own games that holds marked mistakes of its owner. */
export async function ownMistakes() {
  const [{ entries }, { cards }] = await Promise.all([
    ask({ type: "ListDatabases" }),
    ask({ type: "LibraryCards" }),
  ]);
  for (const { path } of entries) {
    if (!cards[path]?.uses.includes("MyGames")) continue;
    const answer = known.get(path) ?? mistakesOfOwner(path);
    known.set(path, answer);
    // A database that cannot be read says so where it is opened.
    const found = await answer.catch(() => forgetMistakes(path));
    if (found?.positions) return { path, ...found };
  }
  return undefined;
}

export function MistakesToday({
  app,
  active,
}: {
  app: PageApp;
  active: boolean;
}) {
  const library = use(LibraryRevision);
  const [mistakes, setMistakes] =
    useState<Awaited<ReturnType<typeof ownMistakes>>>();
  useEffect(() => {
    if (!active) return;
    let current = true;
    ownMistakes().then(
      (found) => {
        if (current) setMistakes(found);
      },
      // Files itself says why it cannot list the databases.
      () => {},
    );
    return () => {
      current = false;
    };
  }, [active, library]);
  if (!mistakes) return null;
  const { path, positions, games, more } = mistakes;
  return (
    <TodayLine
      icon={Puzzle}
      tone="green"
      title="Learn from your mistakes"
      detail={
        more
          ? `At least ${positions} positions from your games`
          : `${positions} ${positions === 1 ? "position" : "positions"} from ${games} ${games === 1 ? "game" : "games"}`
      }
      action="Solve"
      run={() => {
        solveMistakes(path);
        app.showPage();
      }}
    />
  );
}
