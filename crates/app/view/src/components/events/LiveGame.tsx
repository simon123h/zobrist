import { Calendar } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { type PageApp, takeLichessTurn } from "../../component";
import { StartGame, TodayLine } from "../../controls/FilesStart";
import type { BroadcastEvent } from "../../generated/BroadcastEvent";
import type { BroadcastGame } from "../../generated/BroadcastGame";
import { ask, errorText } from "../../ipc";
import { followBroadcast, highestRated } from "./broadcasts";
import { useVisible } from "./EventsPage";

type Live = {
  event: BroadcastEvent;
  snapshot: string;
  index: number;
  game: BroadcastGame;
};

/** Each round is a large download, and Rust keeps the games of only twelve rounds. */
const comparedRounds = 10;
/** Until then only the round of the chosen game is read again. */
const compareAgain = 10 * 60_000;

let listed: { at: number; events: Promise<BroadcastEvent[]> } | undefined;
let chosen: { at: number; event: BroadcastEvent } | undefined;

/** Lichess refuses a position lookup of a board while another request runs. */
function inTurn<T>(request: () => Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    void takeLichessTurn(() => request().then(resolve, reject));
  });
}

/** The live tournaments, read once for the game and the line that both show them. */
function liveEvents() {
  if (!listed || Date.now() - listed.at > 60_000) {
    const events = inTurn(() => ask({ type: "ListBroadcasts" })).then(
      ({ events, error }) => {
        if (error) throw new Error(error);
        return events.filter(({ round }) => round.live);
      },
    );
    listed = { at: Date.now(), events };
  }
  return listed.events;
}

async function bestOf(event: BroadcastEvent): Promise<Live | undefined> {
  const { snapshot, games, error } = await inTurn(() =>
    ask({ type: "LoadBroadcastRound", roundId: event.round.id }),
  );
  if (error) throw new Error(error);
  const game = highestRated(games);
  return game && { event, snapshot, index: games.indexOf(game), game };
}

/** The highest rated game of the live tournaments that `wanted` still waits for. */
export async function topGame(wanted: () => boolean) {
  if (chosen && Date.now() - chosen.at < compareAgain) {
    const again = await bestOf(chosen.event).catch(() => undefined);
    if (again) return again;
  }
  const found: Live[] = [];
  let problem: unknown;
  for (const event of (await liveEvents()).slice(0, comparedRounds)) {
    if (!wanted()) return undefined;
    // One unreadable round must not hide the games of the others.
    const best = await bestOf(event).catch((cause: unknown) => {
      problem = cause;
      return undefined;
    });
    if (best) found.push(best);
  }
  if (found.length === 0 && problem) throw problem;
  const game = highestRated(found.map(({ game }) => game));
  const top = found.find((each) => each.game === game);
  chosen = top && { at: Date.now(), event: top.event };
  return top;
}

const surname = (name: string) => name.split(",")[0] ?? name;
const rated = (name: string, rating: string) =>
  rating ? `${name} (${rating})` : name;

export function LiveGame({
  app,
  active,
  otherwise,
}: {
  app: PageApp;
  active: boolean;
  otherwise: ReactNode;
}) {
  const running = useVisible() && active;
  const [live, setLive] = useState<Live | "none">();
  const [problem, report] = useState<string>();
  useEffect(() => {
    if (!running) return;
    let current = true;
    const stop = followBroadcast(
      () => topGame(() => current),
      (found) => setLive(found ?? "none"),
      // A short break in the connection keeps the game on the board.
      () => setLive((last) => last ?? "none"),
      30_000,
    );
    return () => {
      current = false;
      stop();
    };
  }, [running]);
  if (live === "none") return otherwise;
  if (!live) return <p role="status">Looking for a live game…</p>;
  const { event, snapshot, index, game } = live;
  async function open() {
    const stillHere = app.followSelection();
    report(undefined);
    try {
      const { opened, error } = await ask({
        type: "OpenBroadcastGame",
        snapshot,
        index,
        repertoire: false,
      });
      if (opened) app.openOnBoard({ ...opened, background: !stillHere() });
      else report(error ?? "Could not open this game.");
    } catch (cause) {
      report(errorText(cause));
    }
  }
  return (
    <StartGame
      name="Live now"
      active={active}
      position={{
        fen: game.fen,
        bottomSide: "white",
        lastMove: game.lastMove,
      }}
      title={`${surname(game.white)} - ${surname(game.black)}`}
      details={[
        `${rated("White", game.whiteElo)}, ${rated("Black", game.blackElo)}`,
        `${event.name}, ${event.round.name}`,
        game.opening,
        problem ?? "",
      ].filter(Boolean)}
      action="Open game"
      run={open}
    />
  );
}

export function EventsToday({
  app,
  active,
}: {
  app: PageApp;
  active: boolean;
}) {
  const running = useVisible() && active;
  const [events, setEvents] = useState<BroadcastEvent[]>([]);
  useEffect(() => {
    if (!running) return;
    return followBroadcast(
      liveEvents,
      setEvents,
      // Without a connection there is nothing to watch.
      () => setEvents([]),
      120_000,
    );
  }, [running]);
  const [first, ...others] = events;
  if (!first) return null;
  return (
    <TodayLine
      icon={Calendar}
      tone="red"
      title={
        others.length ? `${events.length} live tournaments` : "Live tournament"
      }
      detail={
        others.length ? `${first.name} and ${others.length} more` : first.name
      }
      action="Watch"
      run={() => app.showPage()}
    />
  );
}
