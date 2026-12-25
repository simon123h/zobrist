import { GraduationCap } from "lucide-react";
import { useEffect, useState } from "react";
import type { PageApp } from "../../component";
import { TodayLine } from "../../controls/FilesStart";
import type { DatabaseEntry } from "../../generated/DatabaseEntry";
import { ask } from "../../ipc";
import { useDatabases } from "./DatabasesPage";
import { blankCard, type Cards, displayName, isRepertoire } from "./Library";
import { type Daily, newPositions, useDaily } from "./newPositions";

/** The first repertoire that has positions left to train. */
export async function nextTraining(
  entries: DatabaseEntry[],
  cards: Cards,
  daily: Daily,
) {
  for (const entry of entries) {
    const card = cards[entry.path] ?? blankCard;
    if (!isRepertoire(card)) continue;
    // A database that cannot be read says so where it is opened.
    const left = await ask({
      type: "TrainRepertoire",
      path: entry.path,
      side: null,
      new: newPositions(daily),
      games: [],
    }).then(
      ({ training }) => training.left,
      () => 0,
    );
    if (left > 0)
      return { path: entry.path, name: displayName(entry, card), left };
  }
  return undefined;
}

export function TrainingToday({
  app,
  active,
}: {
  app: PageApp;
  active: boolean;
}) {
  const { entries, cards, cardsLoaded, versions } = useDatabases(false, false);
  const daily = useDaily();
  const [next, setNext] = useState<Awaited<ReturnType<typeof nextTraining>>>();
  // Every visit reads the list again, so positions trained since then are gone.
  useEffect(() => {
    if (!active || !entries || !cardsLoaded) return;
    let current = true;
    void nextTraining(entries, cards, daily).then((found) => {
      if (current) setNext(found);
    });
    return () => {
      current = false;
    };
  }, [active, entries, cards, cardsLoaded, versions, daily]);
  if (!next) return null;
  return (
    <TodayLine
      icon={GraduationCap}
      tone="violet"
      title="Train your repertoire"
      detail={`${next.left.toLocaleString("en")} ${next.left === 1 ? "position" : "positions"} left in ${next.name}`}
      action="Train"
      run={() => app.tell("trainRepertoire", { path: next.path, games: [] })}
    />
  );
}
