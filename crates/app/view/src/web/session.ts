import type { Answers } from "./answers";
import type { Client } from "./api";
import {
  dropComment,
  finishComments,
  hasUnfinishedComment,
  textWithComment,
} from "./drafts";
import type { Games } from "./games";
import { type GameText, gameSaving, isUnsaved, openText } from "./saving";

/** The open games of one tab of the browser, in the order of its board tabs. */
export type TabRecord = {
  tab: string;
  /** The account that the games belong to. */
  owner: string;
  /** Milliseconds since 1970. */
  written: number;
  boards: GameText[];
  /** The place of the selected game among the boards. */
  selected: number | null;
  /** Comments that PGN cannot store or that came too late for their move. */
  comments?: string[];
};

/** Where the browser keeps the records of its tabs. */
export type Shelf = {
  /** The name of this tab. A reload keeps it, and no other living tab has it. */
  tab(): Promise<string>;
  /** Takes the record of a closed tab, or tells that its tab still lives. */
  claim(tab: string): Promise<boolean>;
  records(): Promise<TabRecord[]>;
  /** Writes a record and removes those of other tabs in the same step. */
  put(record: TabRecord, replaced: readonly string[]): Promise<void>;
  remove(tabs: string[]): Promise<void>;
  /** Tells the other tabs that only this account may leave games in the browser, or none. */
  announce(owner: string | null): void;
  /** Hears what other tabs announce. */
  hear(listener: (owner: string | null) => void): void;
};

/** The browser gives up the games of a player who does not return. */
const keptFor = 30 * 24 * 60 * 60 * 1000;

type Account = {
  owner: string;
  /** Settles once the games of the account are open again. */
  restored: Promise<void>;
  /** Another account signed in, or this one signed out, in another tab. Nothing may be kept. */
  forgotten: boolean;
  /** Until its record was read, a write could replace games that nobody has seen. */
  readable: boolean;
  selected: number | null;
  /** The games in the order that the player gave them. Newer ones may be missing. */
  order: number[];
  /** Games that could not be opened. Their text stays in the record. */
  unopened: GameText[];
  /** Comments that no game could take. The player hears of them with the boards. */
  comments: string[];
  /** Closed tabs whose games are open here. Their records go with the next write. */
  taken: string[];
  warning?: string;
};

function refusedComments(comments: readonly string[]) {
  const texts = comments.map((text) => `“${text}”`).join(", ");
  return comments.length === 1
    ? `This comment could not be added to its game: ${texts}`
    : `These comments could not be added to their games: ${texts}`;
}

const ended = "Your session has ended.";

/**
 * Keeps the open games of one page for the account that they belong to. They outlast a reload
 * and the end of a session. They go when the player signs out or another account signs in.
 */
export function boardKeeper(games: Games, shelf: Shelf) {
  let account: Account | undefined;
  let session: (AbortController & { api: Client }) | undefined;
  let writes = 0;
  let written = 0;
  let pending: Promise<void> = Promise.resolve();
  const saving = gameSaving(games, () => void write().catch(() => {}));

  shelf.hear((owner) => {
    if (!account || account.owner === owner) return;
    account.forgotten = true;
    // This tab can write its record after the other one has deleted them all.
    void writesDone()
      .then(shelf.tab)
      .then((tab) => shelf.remove([tab]))
      .catch(() => {});
  });
  void remaining().catch(() => {});

  /** The records that are young enough. The others go. */
  async function remaining() {
    const oldest = Date.now() - keptFor;
    const records = await shelf.records();
    const old = records.filter((record) => record.written < oldest);
    if (old.length) await shelf.remove(old.map(({ tab }) => tab));
    return records.filter((record) => record.written >= oldest);
  }

  /** Deletes the games of all accounts but this one, also those of tabs that are still open. */
  async function keepOnly(owner: string | null) {
    shelf.announce(owner);
    // A record on its way would outlast this.
    await writesDone();
    const records = await remaining();
    const others = records.filter((record) => record.owner !== owner);
    await shelf.remove(others.map(({ tab }) => tab));
    return records.filter((record) => record.owner === owner);
  }

  function ordered({ order }: Account) {
    const open = games.numbers();
    return [
      ...order.filter((game) => open.includes(game)),
      ...open.filter((game) => !order.includes(game)),
    ];
  }

  function writesDone() {
    return pending.catch(() => {});
  }

  /** Reads the games at once, so that a page can call this while it closes. */
  function write() {
    pending = store();
    return pending;
  }

  async function store() {
    if (!account || account.forgotten) return;
    writes += 1;
    const current = writes;
    if (!account.readable)
      throw new Error("The browser did not give access to its storage.");
    const { owner, selected, unopened, taken } = account;
    const replaced = [...taken];
    const numbers = ordered(account);
    const place = numbers.indexOf(selected ?? -1);
    const kept = numbers.map((game) => textWithComment(games, game));
    const boards = kept.flatMap(({ text }) => text ?? []);
    const comments = [
      ...account.comments,
      ...kept.flatMap(({ refused }) => refused ?? []),
    ];
    const record = {
      owner,
      written: Date.now(),
      boards: [...boards, ...unopened],
      selected: place < 0 ? null : place,
      ...(comments.length && { comments }),
    };
    await shelf.put({ tab: await shelf.tab(), ...record }, replaced);
    account.taken = account.taken.filter((tab) => !replaced.includes(tab));
    written = Math.max(written, current);
  }

  function reopen(into: Account, text: GameText) {
    const { held } = text;
    const twin =
      held &&
      games.numbers().some((game) => games.text(game)?.held?.id === held.id);
    // Two boards of one analysis would save over each other.
    if (twin && held.pgn === text.pgn) return undefined;
    try {
      const { game } = openText(games, twin ? { ...text, held: null } : text);
      into.order.push(game);
      return game;
    } catch {
      into.unopened.push(text);
      return undefined;
    }
  }

  async function restore(into: Account) {
    // First, so that the tab of another account hears of this one at once.
    await keepOnly(into.owner);
    const closed = await closedTabs(into.owner);
    // Read after the claims, because a tab that closes writes its last changes before it goes.
    const own = await recordsOf(into.owner);
    const tab = await shelf.tab();
    if (account !== into) return;
    take(
      into,
      own.filter((record) => record.tab === tab),
    );
    take(
      into,
      own.filter((record) => closed.includes(record.tab)),
    );
    into.taken.push(...closed);
    const lost = into.unopened.length;
    if (lost)
      into.warning = `${lost === 1 ? "1 game" : `${lost} games`} could not be reopened. The browser still keeps the text.`;
    into.readable = true;
    // The new date keeps the games of a player who comes back but changes nothing.
    if (own.length) await write();
  }

  async function recordsOf(owner: string) {
    const records = await remaining();
    return records.filter((record) => record.owner === owner);
  }

  /** Makes the closed tabs of this account belong to this one, and names them. */
  async function closedTabs(owner: string) {
    const tab = await shelf.tab();
    const closed: string[] = [];
    for (const record of await recordsOf(owner))
      if (record.tab !== tab && (await shelf.claim(record.tab)))
        closed.push(record.tab);
    return closed;
  }

  function take(into: Account, records: TabRecord[]) {
    for (const record of records.toSorted((a, b) => b.written - a.written)) {
      const numbers = record.boards.map((text) => reopen(into, text));
      into.selected ??= numbers[record.selected ?? -1] ?? null;
      into.comments.push(...(record.comments ?? []));
    }
  }

  function unsaved() {
    return games
      .numbers()
      .filter(
        (game) => games.picture(game)?.unsaved || hasUnfinishedComment([game]),
      ).length;
  }

  /** Takes over the text that the player is still typing, then keeps all games. */
  function settle() {
    const focused = document.activeElement;
    const before = games.refusals();
    if (focused instanceof HTMLElement) focused.blur();
    if (account && games.refusals() > before && focused && "value" in focused) {
      const text = String(focused.value);
      if (!account.comments.includes(text)) account.comments.push(text);
    }
    return write();
  }

  /** Puts the unfinished comments into their games before the page takes the boards away. */
  function putAway() {
    const kept = settle();
    // The record has them already. The games stay open, but the notation goes.
    const refused = finishComments(games);
    games.numbers().forEach(dropComment);
    account?.comments.push(...refused);
    return kept;
  }

  return {
    /** How many open games have changes that the server does not have. */
    unsaved,
    /** Whether a save of any open game is on its way. */
    saving: saving.saving,
    /**
     * Closes the games of any other account at once and deletes them from the browser. The
     * answers of the session arrive after that, so show nothing of the account before.
     */
    async signIn(api: Client, owner: string): Promise<Answers> {
      session?.abort();
      session = Object.assign(new AbortController(), { api });
      const { signal } = session;
      if (account?.owner === owner) {
        account.forgotten = false;
        await keepOnly(owner).catch(() => {});
        if (account.readable) await write().catch(() => {});
      } else {
        games.clear();
        const next: Account = {
          owner,
          restored: Promise.resolve(),
          forgotten: false,
          readable: false,
          selected: null,
          order: [],
          unopened: [],
          comments: [],
          taken: [],
        };
        account = next;
        next.restored = restore(next).catch(() => {
          next.warning ??=
            "This browser cannot keep your open games. Save them before you close the page.";
        });
      }
      const current = account;
      await current.restored;
      return {
        ...saving.answers(api, signal),
        RestoreBoards: ({ type }) => {
          const { selected } = current;
          const comments = current.comments.splice(0);
          const warnings = [
            current.warning ?? [],
            comments.length ? refusedComments(comments) : [],
          ].flat();
          delete current.warning;
          return {
            type,
            boards: ordered(current).flatMap((game) => {
              const picture = games.picture(game);
              return picture ? [{ game, picture }] : [];
            }),
            selected: games.numbers().find((game) => game === selected) ?? null,
            ...(warnings.length && { warning: warnings.join(" ") }),
          };
        },
        // Links to games open the desktop app. A game sent to the website is in its address.
        TakeGameLink: ({ type }) => ({ type, link: null }),
        CheckpointBoards: async ({ type, boards, selected }) => {
          if (account === current) {
            // The player went on, so the field still has the text or it was given up.
            current.comments = [];
            current.order = boards;
            current.selected = selected;
            await write();
          }
          return { type };
        },
      };
    },
    /** Shows this open game first when the frame asks for the boards, and keeps it from now on. */
    async select(game: number) {
      if (!account) return;
      account.selected = game;
      await write().catch(() => {});
    },
    /**
     * The session has ended or the account was blocked. Call this before the page takes the
     * boards away. The games stay open out of sight for the same account. A client whose session
     * was already replaced changes nothing.
     */
    async leave(api: Client) {
      if (session?.api !== api) return;
      const kept = putAway();
      session?.abort();
      session = undefined;
      await kept.catch(() => {});
    },
    /**
     * Another view of the same games takes over. It knows only the games, so call this before the
     * old one goes. The new one hears of the comments that no game could take.
     */
    changeView: () => putAway().catch(() => {}),
    /** Saves every game with changes. Resolves to the reason when one of them was not saved. */
    async saveAll() {
      if (!session) return ended;
      const { api, signal } = session;
      // Those of an earlier page are told once here. The others stay open in their notation.
      const refused = [
        ...(account?.comments.splice(0) ?? []),
        ...finishComments(games),
      ];
      if (refused.length) return refusedComments(refused);
      const reason = await saving.saveAll(api);
      return signal.aborted ? ended : reason;
    },
    /**
     * How many games and refused comments a sign-out of this account would lose. First opens the
     * games of its closed tabs here, so that they can be saved too. Draw the boards again if the
     * player stays.
     */
    async unsavedBeforeSignOut(owner: string) {
      const into = account;
      if (into?.owner !== owner) {
        // An account without access gets no boards.
        const records = await recordsOf(owner).catch(() => []);
        return records.flatMap(({ boards, comments = [] }) => [
          ...boards.filter(isUnsaved),
          ...comments,
        ]).length;
      }
      if (into.readable && !into.forgotten) {
        try {
          const closed = await closedTabs(owner);
          const own = await recordsOf(owner);
          if (account === into) {
            take(
              into,
              own.filter(({ tab }) => closed.includes(tab)),
            );
            into.taken.push(...closed);
            if (closed.length) await write();
          }
        } catch {
          // What this page has open still counts.
        }
      }
      return (
        unsaved() +
        into.unopened.filter(isUnsaved).length +
        into.comments.length
      );
    },
    /**
     * The player signs out, or their account is deleted. Closes all games and deletes them from
     * the browser. Wait for this before the page moves on to another address.
     */
    async signOut() {
      session?.abort();
      session = undefined;
      account = undefined;
      games.clear();
      await keepOnly(null).catch(() => {});
    },
    /** Keeps the games when the page closes, and warns while closing it could lose something. */
    watch(page: Window) {
      // After the session nothing changes any more, and a new date would keep the games longer.
      const kept = () => !session && !account?.forgotten && written === writes;
      const closing = (event: BeforeUnloadEvent) => {
        if (kept()) return;
        void settle().catch(() => {});
        if (unsaved() || saving.saving() || account?.comments.length)
          event.preventDefault();
      };
      const hide = () => {
        if (!kept()) void settle().catch(() => {});
      };
      page.addEventListener("beforeunload", closing);
      page.addEventListener("pagehide", hide);
      return () => {
        page.removeEventListener("beforeunload", closing);
        page.removeEventListener("pagehide", hide);
      };
    },
  };
}

function settled<Result>(request: IDBRequest<Result>) {
  return new Promise<Result>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Holds a lock until the page is gone. */
function lock(name: string, options: LockOptions) {
  return new Promise<boolean>((resolve, reject) => {
    navigator.locks
      .request(name, options, (granted) => {
        resolve(!!granted);
        return granted ? new Promise(() => {}) : undefined;
      })
      .catch(reject);
  });
}

/** Keeps the records in IndexedDB, because a few large games are too much for `localStorage`. */
export function browserShelf(): Shelf {
  const key = "zobrist.tab";
  const others = new BroadcastChannel("zobrist.boards");
  const lockOf = (tab: string) => `zobrist.tab.${tab}`;
  let opened: Promise<IDBDatabase> | undefined;
  // Before the sign-in, or another tab would take this one for closed.
  const named = name();
  named.catch(() => {});

  function database() {
    opened ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("zobrist.boards", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore("tabs", { keyPath: "tab" });
      settled(request).then((database) => {
        database.onclose = forget;
        resolve(database);
      }, reject);
    });
    return opened;
  }

  function forget() {
    opened = undefined;
  }

  /** A browser can drop the connection of a page in the background. A new one then helps. */
  async function begin(mode: IDBTransactionMode) {
    try {
      return (await database()).transaction("tabs", mode);
    } catch {
      forget();
      return (await database()).transaction("tabs", mode);
    }
  }

  async function change(work: (tabs: IDBObjectStore) => void) {
    const transaction = await begin("readwrite");
    const done = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    work(transaction.objectStore("tabs"));
    // A closing page hears no more events, so nothing may wait for one.
    transaction.commit();
    await done;
  }

  async function name() {
    const before = sessionStorage.getItem(key);
    if (before) {
      // After a reload the old page can take a moment to go. A duplicated tab waits in vain.
      const patience = { signal: AbortSignal.timeout(1000) };
      if (await lock(lockOf(before), patience).catch(() => false))
        return before;
    }
    const tab = crypto.randomUUID();
    await lock(lockOf(tab), {});
    sessionStorage.setItem(key, tab);
    return tab;
  }

  return {
    tab: () => named,
    claim: (tab) => lock(lockOf(tab), { ifAvailable: true }),
    async records() {
      const transaction = await begin("readonly");
      return settled(transaction.objectStore("tabs").getAll());
    },
    put: (record, replaced) =>
      change((tabs) => {
        tabs.put(record);
        for (const tab of replaced) tabs.delete(tab);
      }),
    remove: (names) =>
      change((tabs) => {
        for (const tab of names) tabs.delete(tab);
      }),
    announce: (owner) => others.postMessage(owner),
    hear(listener) {
      others.onmessage = ({ data }) => listener(data);
    },
  };
}
