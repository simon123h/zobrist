import { playerSearch, searchText } from "../../controls/searchText";
import type { BroadcastEvent } from "../../generated/BroadcastEvent";
import type { BroadcastGame } from "../../generated/BroadcastGame";
import type { BroadcastRound } from "../../generated/BroadcastRound";
import { errorText } from "../../ipc";

export type Selection =
  | "Live"
  | "Past week"
  | { eventId: string; roundId?: string };
export type LoadedRound = {
  eventId: string;
  round: BroadcastRound;
  snapshot: string;
  games: BroadcastGame[];
};

export function selectBroadcast(
  events: BroadcastEvent[],
  selection: Selection,
) {
  const selected =
    typeof selection === "string"
      ? undefined
      : events.find((event) => event.id === selection.eventId);
  const live = selected?.round.live ?? selection !== "Past week";
  const tabs = events.filter((event) => event.round.live === live);
  return { live, tabs, event: selected ?? tabs[0] };
}

export function searchBroadcasts(
  events: BroadcastEvent[],
  recent: LoadedRound[],
  text: string,
) {
  const query = searchText(text.trim());
  const isPlayer = playerSearch(text.trim());
  return events.flatMap((event) => {
    const matches = recent.flatMap(({ eventId, round, snapshot, games }) =>
      eventId !== event.id
        ? []
        : games.flatMap((game, index) =>
            [game.white, game.black].some(isPlayer) ||
            [game.eco, game.opening].some((field) =>
              searchText(field).includes(query),
            )
              ? [{ game, round, snapshot, index }]
              : [],
          ),
    );
    return matches.length || searchText(event.name).includes(query)
      ? [{ event, matches }]
      : [];
  });
}

export function followBroadcast<T>(
  read: () => Promise<T>,
  receive: (value: T) => void,
  failed: (message: string) => void,
  interval?: number,
) {
  let current = true;
  async function poll() {
    try {
      const value = await read();
      if (current) receive(value);
    } catch (error) {
      if (current) failed(errorText(error));
    }
    if (current && interval) timer = setTimeout(poll, interval);
  }
  let timer = setTimeout(poll, 0);
  return () => {
    current = false;
    clearTimeout(timer);
  };
}

export const recentLimit = 10;
export function moreBroadcasts(
  events: BroadcastEvent[],
  recent: LoadedRound[],
  after: string | undefined,
) {
  return events
    .slice(events.findIndex((item) => item.id === after) + 1)
    .filter(
      (item) => !recent.some((loaded) => loaded.round.id === item.round.id),
    )
    .slice(0, 3);
}

type Rated = Pick<BroadcastGame, "result" | "whiteElo" | "blackElo" | "engine">;

/**
 * The running game with the highest average rating. An unrated player counts as zero.
 * Engines are rated far above people, so their games count only without one between people.
 */
export function highestRated<T extends Rated>(games: readonly T[]) {
  const rating = (game: T) =>
    (Number.parseInt(game.whiteElo, 10) || 0) +
    (Number.parseInt(game.blackElo, 10) || 0);
  const running = games.filter((game) => game.result === "*");
  const people = running.filter((game) => !game.engine);
  return (people.length ? people : running).reduce<T | undefined>(
    (best, game) => (!best || rating(game) > rating(best) ? game : best),
    undefined,
  );
}
