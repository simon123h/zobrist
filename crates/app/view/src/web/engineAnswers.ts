import type { AnalysisState } from "../generated/AnalysisState";
import type { EngineEntry } from "../generated/EngineEntry";
import type { GameReview } from "../generated/GameReview";
import type { Answers } from "./answers";
import {
  type EnginePicture,
  readEngineControls,
  runEngine,
  runReview,
} from "./engine";
import type { Games } from "./games";
import type { EngineControls } from "./rust/zobrist_browser";

const settingsKey = "zobrist.engineSettings";

/** The one engine of the web app. It has no file, so its name stands in for a path. */
const stockfish: EngineEntry = {
  name: "Stockfish 19 lite",
  path: "Stockfish 19 lite",
  installed: true,
  is_default: true,
};

/** One start of the engine in a tile. */
type Run = {
  engine: ReturnType<typeof runEngine>;
  /** The position and the number of lines that the engine was told last. */
  revision: number;
  lineCount: number;
  state: AnalysisState;
};

type Tile = {
  /** The newest start or stop that the tile asked for. */
  generation: number;
  /** The revision whose position is searched for what the opponent threatens. */
  threat: number | undefined;
  run: Run | undefined;
};

/** The way of an engine through the main line of an open game. */
type Review = {
  run: ReturnType<typeof runReview>;
  thinkingTime: number;
  positions: number;
  failure?: string;
};

/** What a tile shows until the engine has its first lines. */
function waiting(lineCount: number): EnginePicture {
  return {
    type: "Searching",
    name: stockfish.name,
    depth: null,
    nodes: null,
    nodes_per_second: null,
    threads: null,
    hash: null,
    line_count: lineCount,
    maximum_lines: 5,
    lines: [],
    ending: null,
  };
}

/**
 * The engine of the signed-in player for all open games. This is the one place of the page that
 * starts and ends searches.
 */
export function engineAnswers(
  games: Pick<Games, "text" | "picture" | "addVariation" | "addReview">,
) {
  const tiles = new Map<string, Tile>();
  const reviews = new Map<number, Review>();
  const session = new AbortController();
  /** What this page saved last, for a browser without storage. */
  let settings = "{}";
  let controls: Promise<EngineControls> | undefined;

  function tileOf(game: number, number = 1) {
    const key = `${game}/${number}`;
    const tile = tiles.get(key) ?? {
      generation: 0,
      threat: undefined,
      run: undefined,
    };
    tiles.set(key, tile);
    return tile;
  }

  function end(tile: Tile) {
    tile.run?.engine.stop();
    tile.run = undefined;
    tile.threat = undefined;
  }

  /** Another tab of the browser can have saved settings since the last look. */
  function savedSettings() {
    try {
      return window.localStorage.getItem(settingsKey) ?? settings;
    } catch {
      return settings;
    }
  }

  function board(game: number, threat: boolean) {
    const { pgn, place } = games.text(game) ?? { pgn: "*", place: [] };
    return { pgn, place, threat };
  }

  function start(
    tile: Tile,
    game: number,
    revision: number,
    lineCount: number,
  ) {
    const run: Omit<Run, "engine"> = {
      revision,
      lineCount,
      state: waiting(lineCount),
    };
    const engine = runEngine(
      board(game, tile.threat === revision),
      lineCount,
      (shown) => {
        if (shown.type === "Failed") run.state = shown;
        else if (shown.picture)
          run.state = { ...shown.picture, name: stockfish.name };
      },
      savedSettings(),
    );
    tile.run = Object.assign(run, { engine });
  }

  /** Rust reads the position again only when the board or the number of lines has changed. */
  function follow(tile: Tile, game: number, revision: number, count: number) {
    const { run } = tile;
    if (!run || (run.revision === revision && run.lineCount === count)) return;
    run.revision = revision;
    run.lineCount = count;
    if (run.state.type === "Searching") run.state = waiting(count);
    run.engine.follow(board(game, tile.threat === revision), count);
  }

  function endReview(game: number) {
    reviews.get(game)?.run.stop();
    reviews.delete(game);
  }

  function startReview(game: number, thinkingTime: number) {
    // Nobody asks for the analysis of a closed game any more, so nothing else would end it.
    for (const old of reviews.keys())
      if (old === game || !games.picture(old)) endReview(old);
    const text = games.text(game);
    const picture = games.picture(game);
    if (!text || !picture) return;
    const review: Omit<Review, "run"> = {
      thinkingTime,
      // The engine sees the position before each move and the one after the last.
      positions: picture.notation.length + 1,
    };
    const run = runReview(
      text.pgn,
      thinkingTime,
      savedSettings(),
      () => games.picture(game) !== undefined,
      (message) => {
        review.failure = message;
      },
    );
    reviews.set(game, Object.assign(review, { run }));
  }

  /** The first look after the end puts the result into the game. */
  function lookAtReview(game: number): GameReview {
    const review = reviews.get(game);
    if (!review || !games.picture(game)) {
      endReview(game);
      return { type: "Idle" };
    }
    const { run, thinkingTime, positions, failure } = review;
    const result = run.result();
    if (failure === undefined && !result) {
      const done = run.done();
      const seconds_left = Math.floor(
        (thinkingTime * (positions - done)) / 1000,
      );
      return { type: "Running", done, positions, seconds_left };
    }
    const answer: GameReview = result
      ? games.addReview(game, result)
      : { type: "Failed", message: failure ?? "" };
    endReview(game);
    return answer;
  }

  /** The settings of the engine never change, so one start tells them for the whole session. */
  async function readControls() {
    controls ??= readEngineControls(session.signal);
    try {
      return await controls;
    } catch (reason) {
      controls = undefined;
      throw reason;
    }
  }

  function save(controls: EngineControls, values: Record<string, string>) {
    try {
      settings = controls.save(JSON.stringify(values));
    } catch (reason) {
      throw new Error(String(reason));
    }
    try {
      window.localStorage.setItem(settingsKey, settings);
    } catch {
      // When storage is unavailable the settings last until the page is closed.
    }
  }

  const answers = {
    EngineInventory: async ({ type, action }) => {
      if (action.type === "List")
        return { type, entries: [stockfish], offers: [] };
      if (action.type !== "Settings" && action.type !== "SaveSettings")
        throw new Error("The web app has one engine and cannot change it.");
      const controls = await readControls();
      if (action.type === "SaveSettings") save(controls, action.values);
      const shown = JSON.parse(controls.show(savedSettings()));
      return { type, entries: [{ ...stockfish, settings: shown }], offers: [] };
    },
    Analysis: (request) => {
      const { type, game, action, generation, line_count: count } = request;
      const tile = tileOf(game, request.tile);
      if (action === "Stop" && generation >= tile.generation) {
        end(tile);
        tile.generation = generation;
      }
      const picture = games.picture(game);
      if (!picture) end(tile);
      const { revision, place } = picture ?? { revision: 0, place: [] };
      if (picture && action === "Start" && generation > tile.generation) {
        end(tile);
        tile.generation = generation;
        tile.threat = request.threat;
        start(tile, game, revision, count);
      }
      const current = generation === tile.generation;
      if (current) follow(tile, game, revision, count);
      const state = (current && tile.run?.state) || { type: "Stopped" };
      return { type, snapshot: { game, place, revision, generation, state } };
    },
    AddEngineVariation: (row) => {
      const { type, game, revision, generation, place, moves } = row;
      const { run, threat, ...tile } = tileOf(game, row.tile);
      const picture = games.picture(game);
      const shown =
        run?.state.type === "Searching" &&
        run.revision === revision &&
        tile.generation === generation &&
        // The lines of a threat begin with a move of the other side.
        threat !== revision &&
        picture?.revision === revision &&
        picture.place.join() === place.join();
      return {
        type,
        answer:
          shown && moves.length > 0
            ? games.addVariation(game, moves)
            : { type: "Refused" },
      };
    },
    ReviewGame: ({ type, game, action }) => {
      if (action.type === "Start") startReview(game, action.thinking_time);
      if (action.type === "Stop") endReview(game);
      return { type, review: lookAtReview(game) };
    },
  } satisfies Answers;

  return {
    answers,
    /** Ends every search. The page asks for this when the session ends. */
    stop() {
      session.abort();
      for (const tile of tiles.values()) end(tile);
      for (const game of reviews.keys()) endReview(game);
    },
  };
}
