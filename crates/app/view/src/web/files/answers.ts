import type { CollectionEntry } from "../../generated/CollectionEntry";
import type { DatabaseGame } from "../../generated/DatabaseGame";
import type { GameResult } from "../../generated/GameResult";
import type { GameRow } from "../../generated/GameRow";
import type { PgnFileAnswer } from "../../generated/PgnFileAnswer";
import type { PreviewPosition } from "../../generated/PreviewPosition";
import type { Answers } from "../answers";
import { type Analysis, ApiError, type Client, message } from "../api";
import { analysisId, analysisPath } from "../saving";

type SavedGame = { game: DatabaseGame; positions: PreviewPosition[] };

const newerVersion =
  "A newer version was saved in the meantime. Nothing was restored. Refresh to see it.";
const recentLimit = 10;
const results: Record<GameResult, string> = {
  whiteWin: "1-0",
  blackWin: "0-1",
  draw: "1/2-1/2",
  unknown: "*",
};

async function readInRust(pgn: string): Promise<SavedGame> {
  const rust = await import("../rust/zobrist_browser");
  await rust.default();
  return JSON.parse(rust.savedGame(pgn));
}

/** The view shows the text of an error as it is. */
async function told<Result>(answer: Promise<Result>) {
  try {
    return await answer;
  } catch (error) {
    throw new Error(message(error));
  }
}

function gameRow({ number, tags, result }: DatabaseGame): GameRow {
  const tag = (name: string) => tags.find((tag) => tag.name === name)?.value;
  const eco = tag("ECO");
  const whiteElo = tag("WhiteElo");
  const blackElo = tag("BlackElo");
  return {
    number,
    white: tag("White") ?? "?",
    black: tag("Black") ?? "?",
    result: results[result],
    date: tag("Date") ?? "?",
    event: tag("Event") ?? "?",
    ...(eco !== undefined && { eco }),
    ...(whiteElo !== undefined && { whiteElo }),
    ...(blackElo !== undefined && { blackElo }),
  };
}

function known(path: string) {
  const id = analysisId(path);
  if (id === undefined) throw new Error("This file is not a saved analysis.");
  return id;
}

/**
 * Shows the saved analyses on the page Files of the desktop app. The folder "My analyses" holds
 * each one as a file with one game, and its versions are the states of that file.
 */
export function filesAnswers(
  api: Client,
  /** The page keeps the entries of a folder by its path, so each account has a path of its own. */
  owner: string,
  read: (pgn: string) => Promise<SavedGame> = readInRust,
): Answers {
  const folder: CollectionEntry = {
    kind: "Folder",
    path: `/${owner}/My analyses`,
    name: "My analyses",
  };
  let recent: CollectionEntry[] = [];
  // A preview follows the list of the same file, so both need one download.
  let latest: Analysis | undefined;

  async function open(path: string, listed: boolean): Promise<PgnFileAnswer> {
    try {
      const id = known(path);
      const analysis = await told(api.analysis(id));
      const { game } = await read(analysis.pgn);
      // Answers can arrive out of order.
      if (latest?.id !== id || latest.version <= analysis.version)
        latest = analysis;
      if (listed)
        recent = [
          { kind: "File", path, name: analysis.title } as const,
          ...recent.filter((other) => analysisId(other.path) !== id),
        ].slice(0, recentLimit);
      return {
        type: "File",
        path,
        rows: [gameRow(game)],
        problems: 0,
        version: String(analysis.version),
      };
    } catch (error) {
      return {
        type: "Refusal",
        reason: "cannotRead",
        system: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    GetFileCollection: ({ type }) => ({
      type,
      collection: { type: "Ready", entries: [folder] },
    }),
    GetRecentFiles: ({ type }) => ({ type, entries: recent }),
    ReadPgnFolder: async ({ type }) => {
      const { items, damaged = [] } = await told(api.analyses());
      const entries = [
        ...items,
        ...damaged.map(({ id }) => ({ id, title: "Damaged analysis" })),
      ];
      return {
        type,
        entries: entries.map(({ id, title }) => ({
          kind: "File",
          path: analysisPath({ id, title }),
          name: title,
        })),
      };
    },
    OpenListedPgnFile: async ({ type, path }) => ({
      type,
      answer: await open(path, true),
    }),
    OpenPgnFile: async ({ type, path }) => ({
      type,
      answer: await open(path, false),
    }),
    PreviewPgnGame: async ({ type, path }) => {
      const id = known(path);
      const analysis =
        latest?.id === id ? latest : await told(api.analysis(id));
      return { type, ...(await read(analysis.pgn)) };
    },
    ListPgnStates: async ({ type, path }) => {
      const [, ...earlier] = await told(api.versions(known(path)));
      return {
        type,
        states: earlier.map(({ version, time, bytes }) => ({
          number: version,
          details: { seconds: time, bytes },
        })),
      };
    },
    PreparePgnRestore: async ({ type, path }) => {
      const [current] = await told(api.versions(known(path)));
      return { type, stamp: String(current?.version) };
    },
    RestorePgnState: async ({ type, path, number, stamp }) => {
      const id = known(path);
      const { title, pgn } = await told(api.analysis(id, number));
      const current = await api.analysis(id).catch(async (error: unknown) => {
        // The server cannot read a damaged version, and it saves nothing after it.
        const { damaged } = await told(api.analyses());
        if (damaged?.some((analysis) => analysis.id === id)) return undefined;
        throw new Error(message(error));
      });
      if (!current) {
        await told(api.save({ title, pgn }));
        throw new Error(
          `This analysis is damaged. State ${number} was saved as a new analysis. Refresh My analyses to see it.`,
        );
      }
      if (String(current.version) !== stamp) throw new Error(newerVersion);
      try {
        await api.save({ title: current.title, pgn }, current);
      } catch (error) {
        throw new Error(
          error instanceof ApiError && error.status === 409
            ? newerVersion
            : message(error),
        );
      }
      return { type };
    },
  };
}
