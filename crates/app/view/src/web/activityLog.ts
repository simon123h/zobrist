import { newTurns } from "../component";
import { activityTextVersion as text } from "../controls/ActivityQuestion";
import type { ActivityAnswer, ActivityEvent } from "../controls/activityEvents";
import { type ActivityEntry, ApiError, type Client, message } from "./api";

const MINUTE = 60_000;
const BATCH_ENTRIES = 500;
/** Those of a batch on its way count too. */
const KEPT_ENTRIES = 1000;

function readStorage(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function explain(error: unknown): never {
  throw new Error(message(error));
}

/**
 * The log of what a player uses, for one signed-in session. It keeps entries in memory only and
 * drops them with the session, so none can reach another account.
 */
export function activityLog(api: Client, account: string) {
  const key = `zobrist.activity.${account}`;
  /** Nothing while the server has no log or has not said so yet, null while nobody answered. */
  let answer: ActivityAnswer | null | undefined;
  let recording = false;
  let waiting: ActivityEntry[] = [];
  /** Keeps its ID until the server took it, so that it is never stored twice. */
  let batch: { id: string; entries: ActivityEntry[] } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = Promise.resolve();
  /** A later change makes an answer that is still on its way out of date. */
  let changes = 0;
  let takenBack: "log" | "topics" | undefined;
  /** Whether the server could not store what the player took back. */
  let failed = false;
  let again: ReturnType<typeof setTimeout> | undefined;
  const inTurn = newTurns();
  const listeners = new Set<() => void>();

  function show(next: ActivityAnswer | null | undefined) {
    answer = next;
    failed = false;
    recording = next?.log === "yes";
    if (!recording) drop();
    for (const notify of listeners) notify();
  }

  function drop() {
    waiting = [];
    batch = undefined;
    clearTimeout(timer);
    timer = undefined;
  }

  function sendIn(delay: number) {
    timer ??= setTimeout(() => {
      timer = undefined;
      sending = send();
    }, delay);
  }

  async function send(last = false) {
    // Another tab can have taken back the yes.
    if (unstored()) return drop();
    batch ??= {
      id: crypto.randomUUID(),
      entries: waiting.splice(0, BATCH_ENTRIES),
    };
    const { id, entries } = batch;
    const refusal = await api.sendActivity(id, entries, last).then(
      () => undefined,
      (error) => (error instanceof ApiError ? error : new ApiError(0, "")),
    );
    // Dropped while it was on its way.
    if (batch?.id !== id) return;
    const status = refusal?.status ?? 200;
    if (status === 0 || status >= 500) return sendIn(MINUTE);
    if (status === 429) return sendIn((refusal?.retryAfter ?? 3600) * 1000);
    if (status === 401) return stop();
    if (status === 404) return show(undefined);
    if (status === 403) {
      stop();
      return read();
    }
    batch = undefined;
    if (waiting.length) sendIn(MINUTE);
  }

  function stop() {
    recording = false;
    drop();
  }

  /** What the server does not know yet that the player no longer shares. */
  function unstored(): "log" | "topics" | undefined {
    const kept = readStorage(key) ?? takenBack;
    return kept === "log" || kept === "topics" ? kept : undefined;
  }

  function keep(part: "log" | "topics" | undefined) {
    takenBack = undefined;
    try {
      if (part) window.localStorage.setItem(key, part);
      else window.localStorage.removeItem(key);
    } catch {
      // When storage is unavailable, it lasts until the page is closed.
      takenBack = part;
    }
  }

  function tryAgain() {
    stop();
    answer =
      unstored() === "log"
        ? { log: "no", text }
        : { log: "yes", topics: false, text };
    failed = true;
    for (const notify of listeners) notify();
    lookAgain();
  }

  function lookAgain() {
    again ??= setTimeout(() => {
      again = undefined;
      // Another tab can have settled it.
      void (unstored() ? takeBack() : read());
    }, MINUTE);
  }

  /** Stores what `unstored` says, and nothing is recorded until then. */
  function takeBack() {
    const change = changes;
    return inTurn(async () => {
      const part = unstored();
      if (!part || changes !== change) return;
      try {
        let next: ActivityAnswer | null = { log: "no", text };
        if (part === "topics") {
          // Another device can have said no in the meantime, and this must not turn it into a yes.
          next = await api.activity();
          if (next?.log === "yes") next = { ...next, topics: false };
        }
        const stored = next && (await api.answerActivity(next));
        if (changes !== change) return;
        // Another tab can have said no to everything since.
        if (part === "topics" && unstored() === "log") return tryAgain();
        keep(undefined);
        show(stored);
      } catch (error) {
        if (changes !== change) return;
        if (error instanceof ApiError && error.status === 404) show(undefined);
        else tryAgain();
      }
    });
  }

  async function read() {
    const before = changes;
    try {
      const found = await api.activity();
      if (changes !== before) return;
      if (!unstored()) return show(found);
    } catch (error) {
      if (changes !== before) return;
      const missing = error instanceof ApiError && error.status === 404;
      if (!missing && unstored()) return tryAgain();
      show(undefined);
      return missing ? undefined : lookAgain();
    }
    await takeBack();
  }

  return {
    read,
    current: () => answer,
    /** Whether `current` shows an answer that the server could not store yet. */
    unsaved: () => failed,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    record(event: ActivityEvent) {
      if (!recording || unstored()) return;
      const last = waiting.at(-1);
      if (
        event.kind === "clicked" &&
        last?.kind === "clicked" &&
        last.button === event.button
      )
        last.count += 1;
      else {
        const time = Math.floor(Date.now() / 1000);
        waiting.push(
          event.kind === "clicked"
            ? { time, ...event, count: 1 }
            : { time, ...event },
        );
        if (waiting.length + (batch?.entries.length ?? 0) > KEPT_ENTRIES)
          waiting.shift();
      }
      // A batch on its way decides itself when the next one may leave.
      if (!batch) sendIn(MINUTE);
    },
    change(next: ActivityAnswer) {
      changes += 1;
      const change = changes;
      const topicsOnly =
        next.log === "yes" &&
        answer?.log === "yes" &&
        next.topics !== answer.topics;
      const part =
        // Another tab can wait to store a no that this one does not show yet.
        next.log === "no" || (topicsOnly && unstored() === "log")
          ? "log"
          : topicsOnly && !next.topics && "topics";
      if (part) {
        // Kept before the request, so that a closed page cannot lose it.
        keep(part);
        stop();
        return takeBack();
      }
      return inTurn(async () => {
        try {
          const stored = await api.answerActivity(next);
          if (changes !== change) return;
          keep(undefined);
          show(stored);
        } catch (error) {
          if (changes === change && unstored()) tryAgain();
          explain(error);
        }
      });
    },
    async forget() {
      drop();
      // A batch that arrives after the deletion would stay.
      await sending;
      await api.forgetActivity().catch(explain);
    },
    /** Sends what waits before the page goes. A batch that is not settled yet keeps its turn. */
    leave() {
      if (batch || !waiting.length) return;
      clearTimeout(timer);
      timer = undefined;
      sending = send(true);
    },
    close() {
      changes += 1;
      clearTimeout(again);
      stop();
    },
  };
}
