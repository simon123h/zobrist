import { useSyncExternalStore } from "react";
import type { NewPositions } from "../../generated/NewPositions";

const key = "zobrist.newPositions";

/** How many new positions a training asks on one day. */
export const dailyChoices = ["10", "20", "50", "All"] as const;
export type Daily = (typeof dailyChoices)[number];

export function readDaily(stored: string | null): Daily {
  return dailyChoices.find((choice) => choice === stored) ?? "20";
}

/** The day of the player starts at midnight, which only the view knows. */
export function newPositions(daily: Daily, now = new Date()) {
  if (daily === "All") return null;
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  return {
    limit: Number(daily),
    since: Math.floor(midnight / 1000),
  } satisfies NewPositions;
}

function load() {
  try {
    return readDaily(window.localStorage.getItem(key));
  } catch {
    return readDaily(null);
  }
}

let daily = load();
const listeners = new Set<() => void>();

export function chooseDaily(next: Daily) {
  daily = next;
  try {
    window.localStorage.setItem(key, next);
  } catch {
    // When storage is unavailable the choice lasts for this session.
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

export function useDaily() {
  return useSyncExternalStore(subscribe, () => daily);
}
