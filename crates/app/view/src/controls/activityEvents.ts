import { createContext } from "react";

/** The names an app sends. The server skips one that `crates/server/src/activity.rs` does not list. */
export const activityNames = {
  Page: ["analyses", "cloud", "settings", "user"],
  Button: [
    "analyse-game",
    "engine-analysis",
    "fewer-lines",
    "flip-board",
    "more-lines",
    "new-analysis",
  ],
  Place: ["analyses", "position"],
} as const;

type Name<List extends keyof typeof activityNames> =
  (typeof activityNames)[List][number];

/** What a player used. No field can hold text, names, games or positions. */
export type ActivityEvent =
  | { kind: "opened"; page: Name<"Page"> }
  | { kind: "clicked"; button: Name<"Button"> }
  | { kind: "searched"; place: Name<"Place">; found: boolean };

/** The answer of an account to the question whether Zobrist may log what it uses. */
export type ActivityAnswer =
  | { log: "yes"; topics: boolean; text: number }
  | { log: "no"; text: number };

/** Each app decides what becomes of an event. Without an app around it, nothing does. */
export const RecordActivity = createContext<(event: ActivityEvent) => void>(
  () => {},
);
