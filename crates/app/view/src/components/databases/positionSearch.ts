import { newTurns, takeLichessTurn } from "../../component";
import { creditedArchive, isPlanned } from "../../controls/CloudCatalog";
import type { CloudConnection } from "../../generated/CloudConnection";
import type { CloudGameTarget } from "../../generated/CloudGameTarget";
import type { CloudOpenAnswer } from "../../generated/CloudOpenAnswer";
import type { CloudPrepareAnswer } from "../../generated/CloudPrepareAnswer";
import type { CloudRefusal } from "../../generated/CloudRefusal";
import type { CloudSearchAnswer } from "../../generated/CloudSearchAnswer";
import type { CloudSearchQuery } from "../../generated/CloudSearchQuery";
import type { DatabaseComparisonAnswer } from "../../generated/DatabaseComparisonAnswer";
import type { DatabaseComparisonQuery } from "../../generated/DatabaseComparisonQuery";
import type { DatabaseLineAnswer } from "../../generated/DatabaseLineAnswer";
import type { DatabaseLineQuery } from "../../generated/DatabaseLineQuery";
import type { DatabasePositionAnswer } from "../../generated/DatabasePositionAnswer";
import type { DatabasePositionQuery } from "../../generated/DatabasePositionQuery";
import type { ExplorerAnswer } from "../../generated/ExplorerAnswer";
import type { ExplorerDatabase } from "../../generated/ExplorerDatabase";
import type { ExplorerQuery } from "../../generated/ExplorerQuery";
import type { RepertoireHints } from "../../generated/RepertoireHints";
import type { RepertoireQuery } from "../../generated/RepertoireQuery";
import { ask, errorText } from "../../ipc";

const searches = new WeakMap<object, ReturnType<typeof newSearch>>();

export type Years = Pick<DatabasePositionQuery, "since" | "until">;
const allYears: Years = {};

export const explorerSources = [
  "Masters",
  "Online",
] as const satisfies readonly ExplorerDatabase[];

export function explorerKey(source: ExplorerDatabase) {
  return `lichess:${source}`;
}
export function explorerAt(key: string) {
  return explorerSources.find((source) => explorerKey(source) === key);
}

export type OnlineFilters = Omit<ExplorerQuery, "game" | "revision" | "source">;

type MoveFilter = Pick<DatabasePositionQuery, "game" | "revision" | "path"> & {
  san: string;
};

export function positionSearch(face: object) {
  let search = searches.get(face);
  if (!search) {
    search = newSearch();
    searches.set(face, search);
  }
  return search;
}

function requestQueue(takeTurn = newTurns()) {
  return function enqueue<Answer>(
    request: () => Promise<{ answer: Answer }>,
    show: (answer: Answer | { type: "Refused"; reason: string }) => void,
    active: () => boolean = () => true,
  ) {
    let current = true;
    void takeTurn(async () => {
      if (!current || !active()) return;
      try {
        const { answer } = await request();
        if (current && active()) show(answer);
      } catch (error) {
        if (current && active())
          show({ type: "Refused", reason: errorText(error) });
      }
    });
    return () => {
      current = false;
    };
  };
}

// All explorer tiles share the site's single connection slot with Lichess Engine.
const enqueueExplorer = requestQueue(takeLichessTurn);

export function explore(
  query: ExplorerQuery,
  show: (answer: ExplorerAnswer) => void,
  active?: () => boolean,
) {
  let leave: (() => void) | undefined;
  const timer = setTimeout(() => {
    leave = enqueueExplorer<ExplorerAnswer>(
      () => ask({ type: "LookupExplorer", ...query }),
      show,
      active,
    );
  }, 350);
  return () => {
    clearTimeout(timer);
    leave?.();
  };
}

export const cloudSource = "cloud:";

export function cloudKey(collection: string) {
  return `${cloudSource}${collection}`;
}
export function cloudAt(key: string) {
  return key.startsWith(cloudSource)
    ? key.slice(cloudSource.length) || undefined
    : undefined;
}

export const cloudMessages: Record<CloudRefusal, string> = {
  Unavailable: "Zobrist Cloud is not set up on this device.",
  SignedOut: "Sign in to Zobrist to use the Cloud databases.",
  Waiting: "Your Zobrist account is waiting for approval.",
  Blocked: "Your Zobrist account is blocked.",
  Offline:
    "Zobrist Cloud could not be reached. Check your connection and try again.",
  Expired: "The Zobrist Cloud session has expired. Reconnect to continue.",
  CollectionMissing: "This collection is no longer available.",
  GameMissing: "This game is no longer in the collection.",
  PageMissing: "This page is no longer available.",
  Mismatch: "This game does not reach the board position at the listed move.",
  Changed: "The board position has changed.",
  Failed: "Zobrist Cloud returned an unexpected answer. Try again later.",
};

type CloudSession = { type: "Idle" } | { type: "Connecting" } | CloudConnection;
type CloudScope = { collection: string | undefined; page: number };

const failed = { type: "Refused", refusal: "Failed" } as const;
let session: CloudSession = { type: "Idle" };
// Connected does not say whose session it is, so every ConnectCloud voids the choices made before it.
let grants = 0;
const followers = new Set<() => void>();

function publish(next: CloudSession) {
  session = next;
  for (const notify of followers) notify();
}

// The end of a session or of a grant concerns every tile, not only the one that asked.
function heed(refusal: CloudRefusal, collection: string, epoch: number) {
  if (epoch !== grants) return;
  if (refusal === "Expired" || refusal === "SignedOut")
    publish({ type: "Refused", refusal });
  else if (refusal === "CollectionMissing" && session.type === "Connected")
    publish({
      type: "Connected",
      collections: session.collections.filter(({ id }) => id !== collection),
    });
}

// An expiry or a revoked collection leaves the epoch alone, so a pending request also checks what it began with.
function permit(collection: string) {
  const epoch = grants;
  const listed = () =>
    session.type === "Connected" &&
    session.collections.some(({ id }) => id === collection);
  const connected = session.type === "Connected";
  const granted = listed();
  return () =>
    epoch === grants &&
    (!connected || session.type === "Connected") &&
    (!granted || listed());
}

// The account can change during a connection, so only the answer to the latest one counts.
function reconnect() {
  const epoch = ++grants;
  publish({ type: "Connecting" });
  void ask({ type: "ConnectCloud" })
    .then(
      (response) => response.answer,
      () => failed,
    )
    .then((answer) => {
      if (epoch === grants) publish(answer);
    });
}

export const cloudSession = {
  current: () => session,
  epoch: () => grants,
  connect() {
    if (session.type !== "Connecting") reconnect();
  },
  /** Another account has other collections, and nobody signed in has none. */
  accountChanged() {
    if (session.type !== "Idle") reconnect();
  },
  subscribe(notify: () => void) {
    followers.add(notify);
    return () => {
      followers.delete(notify);
    };
  },
};

const connecting = () =>
  session.type === "Idle" || session.type === "Connecting";
const signedOut = () =>
  session.type === "Refused" && session.refusal === "SignedOut";

// The collection that each board searched last. It counts only on the connection it was chosen on.
const picks = new WeakMap<object, { collection: string; epoch: number }>();

export function pickCloud(board: object, collection: string) {
  picks.set(board, { collection, epoch: grants });
}

/** The collection that a click on the Cloud button of this board searches. Without one the player has to choose. */
export function cloudDestination(board: object) {
  if (session.type !== "Connected") return undefined;
  const playable = session.collections.filter((entry) => !isPlanned(entry));
  const pick = picks.get(board);
  // A revoked pick must not send the position to a collection the player did not choose.
  if (pick?.epoch === grants)
    return playable.find(({ id }) => id === pick.collection);
  return (
    playable.find(({ id }) => id === creditedArchive) ??
    (playable.length === 1 ? playable[0] : undefined)
  );
}

type CloudWatcher = {
  query: CloudSearchQuery;
  show: (answer: CloudSearchAnswer) => void;
  live: () => boolean;
};

// Faces that ask the same thing wait for one scan and share its answer.
const scans = new Map<string, CloudWatcher[]>();
let scanning = false;

async function scan() {
  if (scanning) return;
  scanning = true;
  for (const [key, watchers] of scans) {
    const first = watchers.find(({ live }) => live());
    if (first && session.type === "Connected") {
      const epoch = grants;
      const granted = permit(first.query.collection);
      const answer = await ask({
        type: "SearchCloudPosition",
        ...first.query,
      }).then(
        (response) => response.answer,
        () => failed,
      );
      // Liveness is judged before heeding, so the watchers that meet an expiry still hear of it.
      const wanted = granted() ? watchers.filter(({ live }) => live()) : [];
      if (answer.type === "Refused")
        heed(answer.refusal, first.query.collection, epoch);
      for (const { show } of wanted) show(answer);
    }
    scans.delete(key);
  }
  scanning = false;
}

export function searchCloud(
  query: CloudSearchQuery,
  show: (answer: CloudSearchAnswer) => void,
  active: () => boolean = () => true,
) {
  const epoch = grants;
  const granted = permit(query.collection);
  let current = true;
  const timer = setTimeout(() => {
    const key = JSON.stringify([
      epoch,
      query.game,
      query.revision,
      query.collection,
      query.page,
    ]);
    const watcher = {
      query,
      show,
      live: () => current && granted() && active(),
    };
    const watchers = scans.get(key);
    if (watchers) watchers.push(watcher);
    else scans.set(key, [watcher]);
    void scan();
  }, 350);
  return () => {
    current = false;
    clearTimeout(timer);
  };
}

type CloudOpening = {
  key: string;
  live: () => boolean;
  waiting: (() => void)[];
};
let opening: CloudOpening | undefined;

// Each caller hears the end of its attempt once, whether it was shown, replaced, left or went stale.
function conclude(attempt: CloudOpening) {
  if (opening === attempt) opening = undefined;
  for (const settle of attempt.waiting.splice(0)) settle();
}

export function openCloudGame(
  target: CloudGameTarget,
  show: (answer: CloudOpenAnswer) => void,
  active: () => boolean = () => true,
  settled: () => void = () => {},
) {
  const key = JSON.stringify([
    target.game,
    target.revision,
    target.collection,
    target.number,
    target.ply,
  ]);
  const pending = opening;
  if (pending?.key === key && pending.live()) {
    pending.waiting.push(settled);
    return () => {
      const index = pending.waiting.indexOf(settled);
      if (index >= 0) pending.waiting.splice(index, 1);
    };
  }
  // A replaced attempt may belong to another tile, which must not keep waiting for it.
  if (pending) conclude(pending);
  const epoch = grants;
  const granted = permit(target.collection);
  const attempt: CloudOpening = {
    key,
    live: () => opening === attempt && granted() && active(),
    waiting: [settled],
  };
  opening = attempt;
  void (async () => {
    let answer: CloudPrepareAnswer | CloudOpenAnswer = await ask({
      type: "PrepareCloudGame",
      ...target,
    }).then(
      (response) => response.answer,
      () => failed,
    );
    if (answer.type === "Ready" && attempt.live())
      answer = await ask({
        type: "AcceptCloudGame",
        ticket: answer.ticket,
      }).then(
        (response) => response.answer,
        () => failed,
      );
    // Liveness is judged before heeding, so the caller that meets an expiry still hears of it.
    const wanted = attempt.live();
    if (answer.type === "Refused")
      heed(answer.refusal, target.collection, epoch);
    conclude(attempt);
    if (answer.type === "Ready") return;
    if (wanted) show(answer);
    else if (answer.type === "Opened")
      // Rust already inserted this board, and nobody is left to show it.
      await ask({ type: "CloseGame", game: answer.game }).catch(
        () => undefined,
      );
  })();
  return () => {
    conclude(attempt);
  };
}

function newSearch() {
  let online: OnlineFilters = {};
  let path: string | undefined;
  let compared: string[] | undefined;
  let previous: string[] | undefined;
  let move: MoveFilter | undefined;
  let ranges: ReadonlyMap<string | undefined, Years> = new Map();
  let sourcesRequested = false;
  const listeners = new Set<() => void>();
  let explorer: ExplorerDatabase | undefined;
  let cloud: CloudScope | undefined;
  // The scope of a click that came before the grants. It ends once no part of the board shows this face, unless the player left to sign in.
  let waiting: CloudScope | undefined;
  let granted = grants;
  function forgetCloud(collection?: string) {
    const forgotten = (key: string) =>
      collection === undefined
        ? cloudAt(key) !== undefined
        : key === cloudKey(collection);
    if (
      cloud?.collection !== undefined &&
      (collection === undefined || cloud.collection === collection)
    )
      cloud = { collection: undefined, page: 1 };
    if (previous?.some(forgotten)) {
      const kept = previous.filter((key) => !forgotten(key));
      previous = kept.length ? kept : undefined;
    }
    if (compared?.some(forgotten)) {
      const kept = compared.filter((key) => !forgotten(key));
      // An emptied comparison would fall back to local databases nobody chose.
      if (kept.length) compared = kept;
      else {
        compared = undefined;
        cloud = { collection: undefined, page: 1 };
      }
    }
  }
  // Choices made before the latest ConnectCloud may belong to another account.
  function withdraw() {
    if (granted === grants) return;
    granted = grants;
    forgetCloud();
  }
  function years(source = path) {
    if (source && explorerAt(source)) return ranges.get(source) ?? allYears;
    return ranges.get(source) ?? ranges.get(undefined) ?? allYears;
  }
  function setRanges(next: typeof ranges) {
    if (ranges === next) return;
    if (move && next.get(move.path) !== ranges.get(move.path)) move = undefined;
    ranges = next;
    for (const notify of listeners) notify();
  }
  function setCloud(collection?: string) {
    withdraw();
    if (compared?.length) previous = compared;
    compared = undefined;
    move = undefined;
    explorer = undefined;
    cloud = { collection, page: 1 };
    for (const notify of listeners) notify();
  }
  function chooseCloud(collection: string | undefined) {
    withdraw();
    if (!cloud) return;
    cloud = { collection, page: 1 };
    for (const notify of listeners) notify();
  }
  // A local scan can outlive the board currently showing this face.
  const enqueue = requestQueue();
  return {
    online: () => online,
    filterOnline(next: OnlineFilters) {
      online = next;
      for (const notify of listeners) notify();
    },
    explorer: () => explorer,
    remote() {
      withdraw();
      return explorer ?? (cloud ? ("Cloud" as const) : undefined);
    },
    cloud() {
      withdraw();
      return cloud;
    },
    setCloud,
    chooseCloud,
    /** A click on the Cloud button. Before the grants are known it waits for this one connection. */
    startCloud(board: object) {
      const destination = cloudDestination(board);
      if (destination) pickCloud(board, destination.id);
      setCloud(destination?.id);
      if (!connecting()) return;
      const click = cloud;
      waiting = click;
      const leave = cloudSession.subscribe(() => {
        // A sign-in continues the click that asked for it.
        if (connecting() || signedOut()) return;
        leave();
        if (waiting !== click || cloud !== click) return;
        const found = cloudDestination(board);
        if (!found) return;
        pickCloud(board, found.id);
        chooseCloud(found.id);
      });
    },
    turnCloudPage(page: number) {
      if (!cloud || cloud.page === page) return;
      cloud = { ...cloud, page };
      for (const notify of listeners) notify();
    },
    dropCloud(collection: string) {
      forgetCloud(collection);
      for (const notify of listeners) notify();
    },
    setExplorer(source: ExplorerDatabase) {
      if (compared?.length) previous = compared;
      compared = undefined;
      move = undefined;
      explorer = source;
      cloud = undefined;
      for (const notify of listeners) notify();
    },
    repertoire(query: RepertoireQuery, show: (hints: RepertoireHints) => void) {
      return enqueue<RepertoireHints>(
        async () => ({
          answer: await ask({ type: "RepertoireMoves", ...query }),
        }),
        (answer) =>
          show("moves" in answer ? answer : { moves: [], unavailable: true }),
      );
    },
    checkLine(
      query: DatabaseLineQuery,
      show: (answer: DatabaseLineAnswer) => void,
    ) {
      return enqueue<DatabaseLineAnswer>(
        () => ask({ type: "CheckDatabaseLine", ...query }),
        show,
      );
    },
    search(
      query: DatabasePositionQuery,
      show: (answer: DatabasePositionAnswer) => void,
    ) {
      return enqueue<DatabasePositionAnswer>(
        () => ask({ type: "SearchDatabasePosition", ...query }),
        show,
      );
    },
    lookup(
      query: DatabaseComparisonQuery,
      show: (answer: DatabaseComparisonAnswer) => void,
    ) {
      return enqueue<DatabaseComparisonAnswer>(
        () => ask({ type: "CompareDatabasePosition", ...query }),
        show,
      );
    },
    sourcesRequested: () => sourcesRequested,
    requestSources(next: boolean) {
      if (next === sourcesRequested) return;
      sourcesRequested = next;
      for (const notify of listeners) notify();
    },
    moveAt(game: number, revision: number) {
      return move?.game === game && move.revision === revision
        ? move
        : undefined;
    },
    filterMove(next: MoveFilter | undefined) {
      move = next;
      if (next) path = next.path;
      for (const notify of listeners) notify();
    },
    previousComparison() {
      withdraw();
      return previous;
    },
    comparing() {
      withdraw();
      return compared;
    },
    compare(next: string[] | undefined) {
      withdraw();
      if (next === compared) return;
      if (next) {
        explorer = undefined;
        cloud = undefined;
      }
      if (!next && compared?.length) {
        previous = compared;
        if (!path || !compared.includes(path))
          path = compared.find(
            (entry) => !explorerAt(entry) && !cloudAt(entry),
          );
      }
      compared =
        next?.length === 0 && path && previous?.includes(path)
          ? previous
          : next;
      if (move && compared && !compared.includes(move.path)) move = undefined;
      for (const notify of listeners) notify();
    },
    years,
    ranges: () => ranges,
    setRanges,
    filterYears(next: Years, sources = [path]) {
      const updated = new Map(ranges);
      for (const source of sources) {
        const { since, until } = years(source);
        if (next.since !== since || next.until !== until)
          updated.set(source, next);
      }
      setRanges(updated);
    },
    selected: () => path,
    select(next: string | undefined) {
      if (path === next && !explorer && !cloud) return;
      explorer = undefined;
      cloud = undefined;
      path = next;
      for (const notify of listeners) notify();
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      // A reconnect withdraws cloud choices, so each face also hears the session.
      const leave = cloudSession.subscribe(notify);
      return () => {
        listeners.delete(notify);
        leave();
        // The sign-in is on another page. Choosing a collection sends nothing while the board is hidden.
        if (!listeners.size && !signedOut()) waiting = undefined;
      };
    },
  };
}
