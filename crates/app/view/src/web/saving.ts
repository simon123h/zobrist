import { refusedSaveLine, tabName, tagValue, unnamedGame } from "../board/tabs";
import type { GameFileRefusal } from "../generated/GameFileRefusal";
import type { GamePicture } from "../generated/GamePicture";
import type { SaveGameAnswer } from "../generated/SaveGameAnswer";
import type { Answers } from "./answers";
import { type Analysis, ApiError, type Client, message } from "./api";

/** An analysis as the server has it, with the version that the next save replaces. */
export type Held = Analysis;

/** An open game outside of WebAssembly. */
export type GameText = {
  pgn: string;
  place: number[];
  /** Nothing for a game that was never saved. */
  held: Held | null;
  /** The PGN of the game that this one is a copy of, until it is saved. */
  copyOf: string | null;
};

/** The PGN of a game without anything in it. */
export const newGame = "*\n";

/** Whether the text has something that neither the server nor its source has. */
export function isUnsaved({ pgn, held, copyOf }: GameText) {
  return pgn !== (held?.pgn ?? copyOf ?? newGame);
}

type OpenedGame = { game: number; picture: GamePicture };

/**
 * The open games of the page. A picture names `analysisPath(held)` as its file and is unsaved
 * while its PGN differs from the PGN that the game holds.
 */
export type OpenGames = {
  /** Throws when the PGN is not one complete game. */
  open(text: GameText): OpenedGame;
  text(game: number): GameText | undefined;
  picture(game: number): GamePicture | undefined;
  /** What the server has of the game from now on. The game itself stays as it is. */
  hold(game: number, held: Held): GamePicture | undefined;
  numbers(): number[];
  /** Closes every game. Their numbers are never given again. */
  clear(): void;
};

/** The destination of a game that has no analysis yet. */
export const newAnalysisPath = "My analyses.pgn";

/** For the view an analysis is a PGN file with one game. Only the ID in its path decides. */
export function analysisPath({ id, title }: Pick<Analysis, "id" | "title">) {
  return `/${id}/${title.replace(/[/\\]/g, "∕")}.pgn`;
}

export function analysisId(path: string) {
  return /^\/([0-9a-f]{32})\//.exec(path)?.[1];
}

/**
 * The title for an analysis of these players. A missing one has the name of the side, as in the
 * notation. The server takes up to 200 characters and no control characters.
 */
function titleOf(white: string, black: string) {
  const name =
    white || black ? `${white || "White"} - ${black || "Black"}` : unnamedGame;
  return Array.from(name.replace(/\p{Cc}/gu, " "))
    .slice(0, 200)
    .join("");
}

/** Keeps the title of a held analysis, unless it only says which player was missing. */
function titleFor(picture: GamePicture, held: Held | null) {
  const white = tagValue(picture, "White");
  const black = tagValue(picture, "Black");
  const incomplete = [titleOf("", ""), titleOf(white, ""), titleOf("", black)];
  return held && !incomplete.includes(held.title)
    ? held.title
    : titleOf(white, black);
}

export function openText(games: OpenGames, text: GameText): OpenedGame {
  const opened = games.open(text);
  const { held } = text;
  if (held?.pgn !== text.pgn) return opened;
  // Reading and writing can change the layout of the text, which is no change to the game.
  const pgn = games.text(opened.game)?.pgn ?? text.pgn;
  const picture = games.hold(opened.game, { ...held, pgn });
  return picture ? { ...opened, picture } : opened;
}

function refusal(reason: GameFileRefusal, system: string | null = null) {
  return { type: "Refusal", reason, system } as const;
}

function refusedSave(error: unknown, update: boolean) {
  if (error instanceof ApiError && error.status === 409)
    return refusal("fileChanged", "The website has a newer version of it.");
  const reference =
    error instanceof ApiError && error.reference
      ? ` Reference ${error.reference}.`
      : "";
  // The server cannot add a version to an analysis whose latest one is damaged.
  const way =
    update && error instanceof ApiError && error.status >= 500
      ? " You can save it as a new game."
      : "";
  return refusal("cannotWrite", message(error) + reference + way);
}

/** Opens and saves analyses. `saved` hears of each save after its game holds the new version. */
export function gameSaving(games: OpenGames, saved: () => void) {
  let turn: Promise<unknown> = Promise.resolve();
  let running = 0;

  /** Each save needs the version that the save before it has left. */
  function inTurn(
    work: () => Promise<SaveGameAnswer | null>,
  ): Promise<SaveGameAnswer | null> {
    running += 1;
    const answer = turn.then(work).finally(() => {
      running -= 1;
    });
    turn = answer.catch(() => {});
    return answer;
  }

  async function save(
    api: Client,
    game: number,
    asNew: boolean,
  ): Promise<SaveGameAnswer | null> {
    const text = games.text(game);
    const before = games.picture(game);
    if (!text || !before) return null;
    const { pgn, held } = text;
    if (!held && !asNew) return refusal("noFile");
    const title = titleFor(before, held);
    const current = asNew || !held ? undefined : held;
    let analysis: Analysis;
    try {
      analysis = await api.save({ title, pgn }, current);
    } catch (error) {
      return refusedSave(error, !!current);
    }
    // The player can have played on while the server was writing.
    const picture = games.hold(game, { ...analysis, pgn });
    saved();
    return picture ? { type: "Saved", picture } : null;
  }

  function opened(id: string): OpenedGame | undefined {
    const game = games
      .numbers()
      .find((number) => games.text(number)?.held?.id === id);
    const picture = game !== undefined && games.picture(game);
    return picture ? { game, picture } : undefined;
  }

  return {
    saving: () => running > 0,
    /** Saves every game with changes, and stops with the reason at the first that it cannot. */
    async saveAll(api: Client) {
      for (const game of games.numbers()) {
        // The save before this one can have saved the same game.
        const answer = await inTurn(async () =>
          games.picture(game)?.unsaved
            ? save(api, game, !games.text(game)?.held)
            : null,
        );
        const picture = games.picture(game);
        if (picture && answer?.type === "Refusal")
          return `${tabName(picture)} was not saved. ${refusedSaveLine(answer)}`;
      }
      return undefined;
    },
    /** The answers of one session. Nothing opens any more once its signal has aborted. */
    answers(api: Client, session: AbortSignal): Answers {
      return {
        OpenGame: async ({ type, path, number }) => {
          const id = analysisId(path);
          if (!id || number !== 1)
            return { type, answer: refusal("noSuchGame") };
          let found = opened(id);
          if (!found) {
            try {
              const analysis = await api.analysis(id, undefined, session);
              session.throwIfAborted();
              // A second click can have opened it in the meantime.
              found =
                opened(id) ??
                openText(games, {
                  pgn: analysis.pgn,
                  place: [],
                  held: analysis,
                  copyOf: null,
                });
            } catch (error) {
              session.throwIfAborted();
              return {
                type,
                answer:
                  error instanceof ApiError && error.status === 404
                    ? refusal("noSuchGame")
                    : refusal(
                        "cannotRead",
                        // Not from the server: the browser says why it cannot open the game.
                        typeof error === "string" ? error : message(error),
                      ),
              };
            }
          }
          return { type, answer: { type: "Game", ...found } };
        },
        // An analysis is the only place for a game, so the form to save one offers no databases.
        ListDatabases: ({ type }) => ({ type, entries: [] }),
        SaveGame: async ({ type, game }) => ({
          type,
          answer: await inTurn(() => save(api, game, false)),
        }),
        SaveGameAs: async ({ type, game }) => ({
          type,
          answer: await inTurn(() => save(api, game, true)),
        }),
      };
    },
  };
}
