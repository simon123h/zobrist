import type { GameEdit } from "../component";
import type { ActivityAnswer, ActivityEvent } from "../controls/activityEvents";
import type { GamePicture } from "../generated/GamePicture";
import type { MoveAction } from "../generated/MoveAction";
import type { PuzzlePackage } from "../generated/PuzzlePackage";

export type AccountDecision = {
  state: "active" | "blocked";
  /** Without a limit of its own the account follows its plan. */
  storageBytes: number | undefined;
};
/** The plan decides how much an account can store. */
export type Tier = "free" | "plus";
/** What the plans include, and the most that all accounts together may be given. */
export type PlanLimits = {
  freeBytes: number;
  plusBytes: number;
  totalBytes: number;
};
export type Account = {
  id: string;
  name: string;
  email?: string;
  tier: Tier;
  usedBytes: number;
  administrator: boolean;
  /** Only in the register, and only for accounts that signed up since the server notes it. */
  signedUp?: {
    /** Seconds since 1970. */
    time: number;
    method: "google" | "email";
  };
} & (
  | { state: "waiting" }
  | {
      state: AccountDecision["state"];
      storageBytes: number;
      /** Only in the register, and only while the limit is the one of the plan. */
      byPlan?: boolean;
    }
);
export type Register = PlanLimits & {
  assignedBytes: number;
  accounts: Account[];
  invited: Invited[];
};
/** The account is active as soon as somebody signs up with this address. */
export type Invited = { email: string; storageBytes: number };
export type Invitation = Pick<AccountDecision, "storageBytes"> & {
  email: string;
};
export type Feedback = {
  id: string;
  account: { id: string; name: string; email?: string };
  /** Seconds since 1970. */
  time: number;
  app: "web" | "desktop";
  version?: string;
  text: string;
  done: boolean;
  /** The server was to email this message, and the email did not leave. */
  notEmailed?: boolean;
};
/** What the account `by` did. Accounts are IDs, and the page brings their names along. */
export type LogEntry = {
  /** Seconds since 1970. */
  time: number;
  by: string;
} & (
  | { kind: "signedUp" | "signedIn" | "emailsOff" }
  | { kind: "activated"; account: string; storageBytes: number }
  | {
      kind: "storageChanged";
      account: string;
      storageBytes: number;
      byPlan?: boolean;
    }
  | ({ kind: "limitsChanged" } & PlanLimits)
  | { kind: "blocked"; account: string }
  | { kind: "tierChanged"; account: string; tier: Tier }
  | { kind: "invited"; email: string; storageBytes: number }
  | { kind: "uninvited"; email: string }
  | { kind: "emailsOn"; to: string }
  /** In seconds. An account whose time was taken back to zero no longer has the engine. */
  | { kind: "engineTimeChanged"; account: string; from: number; to: number }
  /** What all accounts together may use in a month. */
  | { kind: "engineLimitChanged"; seconds: number }
  | { kind: "looked"; account: string; reason: "support" | "error" | "abuse" }
);
export type LogPage = {
  /** The newest first. */
  entries: LogEntry[];
  people: Feedback["account"][];
  /** The server has older entries too. */
  more: boolean;
  warning?: string;
};
/** Where the server emails feedback, or nothing while it sends no emails. */
export type Destination = { to: string } | null;
export type User = Account & {
  collections: { id: string; name: string; description?: string }[];
};

export type Position = { fen: string; san: string };
type Players = { white: string; black: string; result: string; event: string };
export type Matches = {
  fen: string;
  moves: (Position & {
    games: number;
    white: number;
    draws: number;
    black: number;
  })[];
  games: (Players & { number: number; year: number | null; ply: number })[];
  total: number;
};

export type Game = Players & { pgn: string; positions: Position[] };
export type Draft = { title: string; pgn: string };
type Revision = { id: string; version: number };
type Summary = Revision & { title: string };
export type Library = {
  items: Summary[];
  /** The latest version of these cannot be read. */
  damaged?: Revision[];
  warning?: string;
};
export type SavedVersion = {
  version: number;
  /** Seconds since 1970. */
  time: number;
  bytes: number;
};
export type Analysis = Revision & Draft;
export type AnalysisIntent = Extract<
  GameEdit,
  { type: "GoTo" | "PlayMove" | "SetComment" | "SetShapes" | "EditMove" }
>;
export type AnalysisPicture = Omit<
  GamePicture,
  | "revision"
  | "editRevision"
  | "canUndo"
  | "canRedo"
  | "unsaved"
  | "file"
  | "tablebaseUnavailableReason"
  | "database"
>;

export type OfferedPuzzles = Omit<PuzzlePackage, "downloaded"> & {
  formatVersion: number;
  sha256: string;
};
export type PuzzleList = { packages: OfferedPuzzles[] };

/** An event as the server takes it. The time is in seconds since 1970. */
export type ActivityEntry = { time: number } & (
  | Exclude<ActivityEvent, { kind: "clicked" }>
  /** The count says how many times in a row. */
  | (Extract<ActivityEvent, { kind: "clicked" }> & { count: number })
);

const promotionLetters = { queen: "q", rook: "r", bishop: "b", knight: "n" };

export class ApiError extends Error {
  readonly reference?: string;
  /** The seconds that the server wants to pass before the same request comes again. */
  retryAfter?: number;

  constructor(
    readonly status: number,
    message: string,
    reference?: unknown,
  ) {
    super(message);
    if (
      status === 500 &&
      typeof reference === "string" &&
      /^[0-9A-F]{12}$/.test(reference)
    )
      this.reference = reference;
  }
}

export function message(error: unknown) {
  return error instanceof ApiError
    ? error.message
    : "Could not reach Zobrist. Try again.";
}

export type Client = ReturnType<typeof client>;

export type BrowserSession = { nonce: string; expiresAt: number };
type SessionInfo = { google: boolean } & (
  | BrowserSession
  | { nonce: null; expiresAt: null }
);
const ended = "Session ended. Please sign in again.";

export async function readSession(): Promise<SessionInfo> {
  const response = await fetch("/auth/session", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw new Error("Session unavailable");
  return response.json();
}

export function client(
  auth: string | BrowserSession,
  expired: (reason: string) => void,
) {
  let webErrors = false;
  let tabs: BroadcastChannel | undefined;
  let signedOut = false;
  let refused: (() => void) | undefined;

  function watchSignOut() {
    if (typeof auth !== "string" && !tabs) {
      tabs = new BroadcastChannel(`zobrist-sign-out-${auth.nonce}`);
      tabs.onmessage = () => {
        signedOut = true;
        expired(ended);
      };
    }
    return () => {
      tabs?.close();
      tabs = undefined;
    };
  }

  async function send(path: string, options?: RequestInit) {
    const response = await fetch(`/api/${path}`, {
      ...options,
      headers: {
        ...(typeof auth === "string"
          ? { Authorization: `Bearer ${auth}` }
          : { "X-Zobrist-Session": auth.nonce }),
        ...(options?.body ? { "Content-Type": "application/json" } : {}),
      },
      credentials: typeof auth === "string" ? "omit" : "same-origin",
      cache: "no-store",
      redirect: "error",
    });
    if (
      response.status === 401 &&
      (typeof auth !== "string" || path !== "me")
    ) {
      expired(ended);
      throw new ApiError(401, ended);
    }
    if (response.status === 403 && path !== "me") refused?.();
    if (!response.ok) {
      const { error, reference } = await response.json();
      const problem = new ApiError(response.status, error, reference);
      const wait = Number(response.headers.get("Retry-After"));
      if (wait > 0) problem.retryAfter = wait;
      throw problem;
    }
    return response;
  }

  async function request<T>(path: string, options?: RequestInit): Promise<T> {
    const response = await send(path, options);
    const data = await response.json();
    if (path === "me")
      webErrors = response.headers.get("X-Zobrist-Web-Errors") === "1";
    return data;
  }

  return {
    nonce: typeof auth === "string" ? null : auth.nonce,
    watchSignOut,
    async me(signal?: AbortSignal) {
      const user = await request<User>("me", { signal: signal ?? null });
      if (
        typeof auth !== "string" &&
        (signedOut || Date.now() >= auth.expiresAt * 1000)
      ) {
        throw new ApiError(401, ended);
      }
      return user;
    },
    notifySignOut() {
      tabs?.postMessage("sign-out");
    },
    watchSession(warn: () => void) {
      if (typeof auth === "string") return () => {};
      const stop = watchSignOut();
      const remaining = auth.expiresAt * 1000 - Date.now();
      const warning = setTimeout(warn, Math.max(0, remaining - 60_000));
      const expiry = setTimeout(() => expired(ended), Math.max(0, remaining));
      return () => {
        stop();
        clearTimeout(warning);
        clearTimeout(expiry);
      };
    },
    /** Reports an account that may have lost its access since the last check. */
    watchAccess(check: () => void) {
      refused = check;
      return () => {
        refused = undefined;
      };
    },
    watchErrors(browser: EventTarget) {
      if (!webErrors) return () => {};
      function report(kind: "script" | "promise") {
        // A failed report must never trigger another unhandled rejection.
        void request("errors", {
          method: "POST",
          body: JSON.stringify(kind),
          referrerPolicy: "no-referrer",
        }).catch(() => {});
      }
      const script = () => report("script");
      const promise = () => report("promise");
      browser.addEventListener("error", script);
      browser.addEventListener("unhandledrejection", promise);
      return () => {
        browser.removeEventListener("error", script);
        browser.removeEventListener("unhandledrejection", promise);
      };
    },
    position(id: string, page: number, fen?: string, signal?: AbortSignal) {
      const query = new URLSearchParams({ page: String(page) });
      if (fen) query.set("fen", fen);
      return request<Matches>(`collections/${id}/position?${query}`, {
        signal: signal ?? null,
      });
    },
    game: (id: string, number: number, signal?: AbortSignal) =>
      request<Game>(`collections/${id}/games/${number}`, {
        signal: signal ?? null,
      }),
    accounts: (signal?: AbortSignal) =>
      request<Register>("admin/accounts", { signal: signal ?? null }),
    decide: (id: string, decision: AccountDecision) =>
      request<Register>(`admin/accounts/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify(decision),
      }),
    setTier: (id: string, tier: Tier) =>
      request<Register>(`admin/accounts/${encodeURIComponent(id)}/tier`, {
        method: "PUT",
        body: JSON.stringify({ tier }),
      }),
    setLimits: ({ freeBytes, plusBytes, totalBytes }: PlanLimits) =>
      request<Register>("admin/limits", {
        method: "PUT",
        body: JSON.stringify({ freeBytes, plusBytes, totalBytes }),
      }),
    invite: (invitation: Invitation) =>
      request<Register>("admin/accounts", {
        method: "POST",
        body: JSON.stringify(invitation),
      }),
    uninvite: (email: string) =>
      request<Register>(`admin/accounts/invited/${encodeURIComponent(email)}`, {
        method: "DELETE",
      }),
    sendFeedback: (text: string) =>
      request<null>("feedback", {
        method: "POST",
        body: JSON.stringify({ text, app: "web" }),
      }),
    log: (signal?: AbortSignal) =>
      request<LogPage>("admin/log", { signal: signal ?? null }),
    feedback: (signal?: AbortSignal) =>
      request<{ items: Feedback[]; warning?: string }>("admin/feedback", {
        signal: signal ?? null,
      }),
    markFeedback: ({ id, account }: Feedback, done: boolean) =>
      request<Feedback>(
        `admin/feedback/${encodeURIComponent(account.id)}/${id}`,
        { method: "PUT", body: JSON.stringify({ done }) },
      ),
    destination: (signal?: AbortSignal) =>
      request<Destination>("admin/email", { signal: signal ?? null }),
    sendEmails: (to: string, key: string) =>
      request<Destination>("admin/email", {
        method: "PUT",
        body: JSON.stringify({ to, key }),
      }),
    stopEmails: () => request<Destination>("admin/email", { method: "DELETE" }),
    /** The answer of the account, null before the first one, or 404 from a server without a log. */
    activity: () => request<ActivityAnswer | null>("activity/settings"),
    answerActivity: (answer: ActivityAnswer) =>
      request<ActivityAnswer>("activity/settings", {
        method: "PUT",
        body: JSON.stringify(answer),
      }),
    /** The last batch of a page outlives it. */
    sendActivity: (batch: string, entries: ActivityEntry[], last: boolean) =>
      request<{ skipped: number }>("activity", {
        method: "POST",
        keepalive: last,
        body: JSON.stringify({
          batch,
          app: "web",
          sent: Math.floor(Date.now() / 1000),
          entries,
        }),
      }),
    forgetActivity: () => request<null>("activity", { method: "DELETE" }),
    analyses: () => request<Library>("analyses"),
    analysis: (id: string, version?: number, signal?: AbortSignal) =>
      request<Analysis>(
        `analyses/${id}${version ? `/versions/${version}` : ""}`,
        { signal: signal ?? null },
      ),
    /** The newest 200, the newest first. */
    versions: (id: string) =>
      request<SavedVersion[]>(`analyses/${id}/versions`),
    editAnalysis(
      pgn: string,
      place: number[],
      intent: AnalysisIntent,
      signal?: AbortSignal,
    ) {
      let target = place;
      let action:
        | { type: "Select" }
        | { type: "Play"; uci: string }
        | MoveAction
        | Extract<AnalysisIntent, { type: "SetShapes" }>;
      if (intent.type === "GoTo") {
        target = intent.place;
        action = { type: "Select" };
      } else if (intent.type === "EditMove") {
        target = intent.place;
        action = intent.action;
      } else if (intent.type === "PlayMove") {
        const { from, to, promotion } = intent;
        const suffix = promotion ? promotionLetters[promotion] : "";
        action = { type: "Play", uci: `${from}${to}${suffix}` };
      } else {
        action = intent;
      }
      return request<{ pgn: string; picture: AnalysisPicture }>(
        "analysis-editor",
        {
          method: "POST",
          body: JSON.stringify({ pgn, place: target, action }),
          signal: signal ?? null,
        },
      );
    },
    puzzlePackages: () => request<PuzzleList>("puzzles/packages"),
    /** Reads a package to its end and tells how many bytes have come so far. */
    async puzzlePackage(
      sha256: string,
      received: (bytes: number) => void,
      signal: AbortSignal,
    ) {
      const response = await send(`puzzles/packages/${sha256}`, { signal });
      const parts: Uint8Array<ArrayBuffer>[] = [];
      let bytes = 0;
      const reader = response.body?.getReader();
      for (;;) {
        const part = await reader?.read();
        if (!part || part.done) return new Blob(parts).arrayBuffer();
        parts.push(part.value);
        bytes += part.value.length;
        received(bytes);
      }
    },
    save({ title, pgn }: Draft, current?: Revision) {
      return request<Analysis>(
        current ? `analyses/${current.id}` : "analyses",
        {
          method: current ? "PUT" : "POST",
          body: JSON.stringify({ title, pgn, version: current?.version }),
        },
      );
    },
  };
}
