import type { Answers } from "./answers";
import { ApiError, type Client, message, type OfferedPuzzles } from "./api";
import type { Games } from "./games";
import type { BrowserPuzzles } from "./rust/zobrist_browser";
import { trainingResults } from "./training";

type Api = Pick<Client, "puzzlePackages" | "puzzlePackage">;
type Rust = typeof import("./rust/zobrist_browser");
/** The files of the downloaded packages, each under its SHA-256. */
export type PackageFiles = {
  names(): Promise<string[]>;
  read(sha256: string): Promise<ArrayBuffer | undefined>;
  write(sha256: string, bytes: ArrayBuffer): Promise<void>;
  remove(sha256: string): Promise<void>;
};

const formatVersion = 1;
const damaged = "The package arrived damaged. Download it again.";

/**
 * Keeps the packages in the storage of the browser. They hold nothing about the player, so they
 * stay after a sign-out. Without that storage they last until the page is closed.
 */
export function browserFiles(): PackageFiles {
  const kept = new Map<string, ArrayBuffer>();
  const address = "/puzzle-packages/";
  // Where the browser has no such storage, this fails as a promise too.
  const open = async () => caches.open("zobrist-puzzles");
  return {
    async names() {
      const stored = await open()
        .then((cache) => cache.keys())
        .catch(() => []);
      return [
        ...kept.keys(),
        ...stored.map(({ url }) => new URL(url).pathname.slice(address.length)),
      ];
    },
    async read(sha256) {
      const stored = await open()
        .then((cache) => cache.match(address + sha256))
        .then((file) => file?.arrayBuffer())
        .catch(() => undefined);
      return stored ?? kept.get(sha256);
    },
    async write(sha256, bytes) {
      try {
        const cache = await open();
        await cache.put(address + sha256, new Response(bytes));
      } catch {
        kept.set(sha256, bytes);
      }
    },
    async remove(sha256) {
      kept.delete(sha256);
      await open()
        .then((cache) => cache.delete(address + sha256))
        .catch(() => {});
    },
  };
}

/** The SHA-256 of a file in small letters, as the list of the packages has it. */
export async function hashOf(bytes: ArrayBuffer) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function now() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Answers the page Tactics from the packages of the server, with the results of the player.
 * Rust reads the packages and judges the moves.
 */
export function puzzleAnswers(
  api: Api,
  owner: string,
  rust: Rust,
  games: Pick<Games, "openCopy">,
  files: PackageFiles = browserFiles(),
) {
  const training = trainingResults(owner, rust, () => window.localStorage);
  let offered: Promise<OfferedPuzzles[]> | undefined;
  let download:
    | { id: string; received: number; stop: AbortController }
    | undefined;
  let opened: { sha256: string; puzzles: BrowserPuzzles } | undefined;

  async function readList() {
    try {
      const { packages } = await api.puzzlePackages();
      const known = packages.filter(
        (offer) => offer.formatVersion === formatVersion,
      );
      // A newer version has another name, so nobody opens the old file again.
      for (const name of await files.names())
        if (!known.some(({ sha256 }) => sha256 === name))
          await files.remove(name);
      return known;
    } catch (error) {
      // A server without packages does not know the address.
      if (error instanceof ApiError && error.status === 404) return [];
      throw new Error(message(error));
    }
  }

  function list() {
    offered ??= readList();
    offered.catch(() => {
      offered = undefined;
    });
    return offered;
  }

  async function find(id: string) {
    const offer = (await list()).find((offer) => offer.id === id);
    if (!offer) throw new Error("This package is no longer offered.");
    return offer;
  }

  async function open(id: string) {
    const { sha256 } = await find(id);
    if (opened?.sha256 === sha256) return opened.puzzles;
    const bytes = await files.read(sha256);
    if (!bytes || (await hashOf(bytes)) !== sha256) {
      await files.remove(sha256);
      throw new Error("This package is no longer complete. Download it again.");
    }
    opened?.puzzles.free();
    opened = undefined;
    const puzzles = told(() => new rust.BrowserPuzzles(new Uint8Array(bytes)));
    opened = { sha256, puzzles };
    return puzzles;
  }

  /** Rust refuses with a text for the player. */
  function told<Result>(carry: () => Result) {
    try {
      return carry();
    } catch (reason) {
      throw new Error(
        typeof reason === "string"
          ? reason
          : "Zobrist could not read these puzzles. Reload the page to go on.",
      );
    }
  }

  const answers = {
    ListPuzzlePackages: async ({ type }) => {
      const [packages, names] = await Promise.all([list(), files.names()]);
      return {
        type,
        packages: packages.map(
          ({ id, minRating, maxRating, part, puzzles, bytes, sha256 }) => ({
            id,
            minRating,
            maxRating,
            part,
            puzzles,
            bytes,
            downloaded: names.includes(sha256),
          }),
        ),
      };
    },
    DownloadPuzzlePackage: async ({ type, id }) => {
      if (download) throw new Error("Another package is on its way.");
      const current = { id, received: 0, stop: new AbortController() };
      download = current;
      try {
        const { sha256 } = await find(id);
        const bytes = await api.puzzlePackage(
          sha256,
          (received) => {
            current.received = received;
          },
          current.stop.signal,
        );
        if ((await hashOf(bytes)) !== sha256) throw new Error(damaged);
        if (current.stop.signal.aborted) return { type, downloaded: false };
        await files.write(sha256, bytes);
        return { type, downloaded: true };
      } catch (error) {
        if (current.stop.signal.aborted) return { type, downloaded: false };
        // The next try asks for the list again, because this version may be gone.
        if (error instanceof ApiError && error.status === 404)
          offered = undefined;
        if (error instanceof Error && error.message === damaged) throw error;
        throw new Error(message(error));
      } finally {
        download = undefined;
      }
    },
    PollPuzzleDownload: ({ type }) => ({
      type,
      download: download
        ? { id: download.id, received: download.received }
        : null,
    }),
    CancelPuzzleDownload: ({ type }) => {
      download?.stop.abort();
      return { type };
    },
    RemovePuzzlePackage: async ({ type, id }) => {
      const { sha256 } = await find(id);
      await files.remove(sha256);
      if (opened?.sha256 === sha256) {
        opened.puzzles.free();
        opened = undefined;
      }
      return { type };
    },
    OpenPuzzlePackage: async ({ type, id }) => {
      const puzzles = await open(id);
      return { type, starts: JSON.parse(told(() => puzzles.starts())) };
    },
    ListPackagePuzzles: async ({ type, id, from, all }) => {
      const puzzles = await open(id);
      const results = training.read();
      return {
        type,
        ...JSON.parse(told(() => puzzles.list(results, from, all, now()))),
      };
    },
    AnswerPackagePuzzle: async (question) => {
      const puzzles = await open(question.id);
      const { answer, entry } = told(() =>
        puzzles.answer(JSON.stringify(question), now()),
      );
      if (entry !== undefined) training.add(entry);
      return { type: question.type, answer: JSON.parse(answer) };
    },
    OpenPackagePuzzle: async ({ type, id, number }) => {
      const puzzles = await open(id);
      const pgn = told(() => puzzles.pgn(number));
      // The board starts where the player looks for the move.
      const copy = told(() => games.openCopy({ pgn, place: [0] }));
      return { type, answer: { type: "Game", ...copy } };
    },
  } satisfies Answers;

  return {
    answers,
    leave() {
      download?.stop.abort();
      opened?.puzzles.free();
      opened = undefined;
    },
  };
}
