import type { DesktopRequest } from "../generated/DesktopRequest";
import type { GamePicture } from "../generated/GamePicture";
import type { GameReview } from "../generated/GameReview";
import type { OpenedGame } from "../generated/OpenedGame";
import type { VariationAnswer } from "../generated/VariationAnswer";
import type { Answers } from "./answers";
import type { BrowserGame, BrowserReview } from "./rust/zobrist_browser";
import {
  analysisPath,
  type GameText,
  type Held,
  isUnsaved,
  newGame,
} from "./saving";

type OpenGame = {
  rust: BrowserGame;
  text: GameText;
  picture: GamePicture;
};

/** The requests that change one game and answer with its picture. */
type Edit = Extract<
  DesktopRequest,
  {
    type:
      | "SetTag"
      | "SetResult"
      | "PlayMove"
      | "GoTo"
      | "SetComment"
      | "SetShapes"
      | "SetMoveSymbol"
      | "SetPositionSymbol"
      | "Undo"
      | "Redo"
      | "PromoteVariation"
      | "DeleteVariation"
      | "DeleteRest";
  }
>;

/** The answer of Rust, which leaves out the picture that the page completes. */
type AddedReview =
  | Omit<Extract<GameReview, { type: "Added" }>, "picture">
  | Extract<GameReview, { type: "Failed" }>;

/** Reading a much larger text keeps the page from answering for a long time. */
const pasteLimit = 5_000_000;
const tooLarge =
  "This text is too large. Zobrist in the browser opens up to 5 MB at once.";
const crashed =
  "Zobrist could not finish your last change. The game is as it was before, but earlier changes can no longer be undone.";
const stopped =
  "Zobrist could not finish your last change. Reload the page to go on.";

/** The fields that Rust leaves to the page, because only the page knows where a game is stored. */
function draw(rust: BrowserGame, text: GameText): GamePicture {
  return {
    ...JSON.parse(rust.picture()),
    tablebaseUnavailableReason: null,
    ...(text.copyOf !== null && { canSaveCopy: true }),
    file: text.held && { path: analysisPath(text.held), number: 1 },
    unsaved: isUnsaved(text),
  };
}

/**
 * The games that are open on this page. `tell` hears why a change was refused, if the player can
 * do something about it.
 */
export async function openGames(tell: (reason: string) => void) {
  const rust = await import("./rust/zobrist_browser");
  await rust.default();
  const games = new Map<number, OpenGame>();
  let last = 0;
  let refusals = 0;

  function add(opened: BrowserGame, from: Pick<GameText, "held" | "copyOf">) {
    const text = { ...from, pgn: opened.pgn, place: [...opened.place] };
    const picture = draw(opened, text);
    last += 1;
    games.set(last, { rust: opened, text, picture });
    return { game: last, picture };
  }

  function read(pgn: string, place: readonly number[]) {
    return new rust.BrowserGame(pgn, Uint32Array.from(place));
  }

  /**
   * Carries out one change. After a crash the texts still hold every game as it was before, and
   * this one goes on from its text.
   */
  function change<Result>(
    open: OpenGame,
    carry: (game: BrowserGame) => Result,
  ): Result | undefined {
    let result: Result | undefined;
    try {
      try {
        result = carry(open.rust);
      } catch (reason) {
        if (typeof reason !== "string") throw reason;
        refusals += 1;
        tell(reason);
      }
      const { pgn, place } = open.rust;
      const text = { ...open.text, pgn, place: [...place] };
      open.picture = draw(open.rust, text);
      open.text = text;
      return result;
    } catch {
      try {
        const { revision, editRevision } = open.picture;
        open.rust = rust.BrowserGame.reopen(
          open.text.pgn,
          Uint32Array.from(open.text.place),
          revision,
          editRevision,
        );
        open.picture = draw(open.rust, open.text);
        tell(crashed);
      } catch {
        tell(stopped);
      }
      return undefined;
    }
  }

  /** A refused edit leaves the game at the position that the view should draw. */
  function edit<Type extends Edit["type"]>(
    request: Extract<Edit, { type: Type }>,
  ): { type: Type; picture: GamePicture | null } {
    const open = games.get(request.game);
    if (open) change(open, (game) => game.edit(JSON.stringify(request)));
    return { type: request.type, picture: open?.picture ?? null };
  }

  function close(game: number) {
    const open = games.get(game);
    games.delete(game);
    try {
      open?.rust.free();
    } catch {
      // Rust does not let go of a game that it was changing when it crashed.
    }
  }

  const answers = {
    NewGame: ({ type }) => ({
      type,
      ...add(read(newGame, []), { held: null, copyOf: null }),
    }),
    OpenPgnText: ({ type, text }) => {
      if (text.length > pasteLimit) throw tooLarge;
      const pasted = rust.BrowserGame.paste(text);
      if (!pasted) return { type, opened: null, further: 0 };
      const { problem = null, further } = pasted;
      const opened: OpenedGame = {
        ...add(pasted, { held: null, copyOf: pasted.pgn }),
        problem,
      };
      return { type, opened, further };
    },
    CloseGame: ({ type, game }) => {
      close(game);
      return { type };
    },
    GamePgn: ({ type, game }) => ({
      type,
      text: games.get(game)?.text.pgn ?? null,
    }),
    DescribePosition: ({ type, input }) => ({
      type,
      draft: JSON.parse(rust.describePosition(JSON.stringify(input))),
    }),
    SetStartPosition: (request) => {
      const open = games.get(request.game);
      if (!open) return { type: request.type, change: null };
      const taken = change(open, (game) => game.edit(JSON.stringify(request)));
      return {
        type: request.type,
        change: { picture: open.picture, refused: !taken },
      };
    },
    EditMove: (request) => {
      const open = games.get(request.game);
      const taken =
        open && change(open, (game) => game.edit(JSON.stringify(request)));
      return { type: request.type, picture: taken ? open.picture : null };
    },
    SetTag: edit,
    SetResult: edit,
    PlayMove: edit,
    GoTo: edit,
    SetComment: edit,
    SetShapes: edit,
    SetMoveSymbol: edit,
    SetPositionSymbol: edit,
    Undo: edit,
    Redo: edit,
    PromoteVariation: edit,
    DeleteVariation: edit,
    DeleteRest: edit,
  } satisfies Answers;

  return {
    answers,
    /** Opens a game that the player saved or left open. Throws when the PGN is not one game. */
    open: ({ pgn, place, held, copyOf }: GameText) =>
      add(read(pgn, place), { held, copyOf }),
    /** Opens a game from elsewhere. It has nothing to save until the player changes it. */
    openCopy({ pgn, place }: Pick<GameText, "pgn" | "place">) {
      const opened = read(pgn, place);
      return add(opened, { held: null, copyOf: opened.pgn });
    },
    text: (game: number): GameText | undefined => games.get(game)?.text,
    picture: (game: number): GamePicture | undefined =>
      games.get(game)?.picture,
    /** Notes what the server has of this game after a save. */
    hold(game: number, held: Held): GamePicture | undefined {
      const open = games.get(game);
      if (!open) return undefined;
      open.text = { ...open.text, held, copyOf: null };
      open.picture = draw(open.rust, open.text);
      return open.picture;
    },
    /** Adds UCI moves after the current place. */
    addVariation(game: number, moves: readonly string[]): VariationAnswer {
      const open = games.get(game);
      const added =
        open && change(open, (rust) => rust.addVariation([...moves]));
      if (!open || added === undefined) return { type: "Refused" };
      return added
        ? { type: "Added", picture: open.picture }
        : { type: "Present" };
    },
    /** Puts the result of an analysis into the game, unless its moves have changed. */
    addReview(game: number, review: BrowserReview): GameReview {
      const open = games.get(game);
      const added = open && change(open, (rust) => rust.addReview(review));
      // `tell` has heard why nothing was added.
      if (!open || added === undefined) return { type: "Idle" };
      const answer: AddedReview = JSON.parse(added);
      return answer.type === "Added"
        ? { ...answer, picture: open.picture }
        : answer;
    },
    /** How many changes were refused so far with a reason for the player. */
    refusals: () => refusals,
    numbers: () => [...games.keys()],
    clear() {
      for (const game of games.keys()) close(game);
    },
  };
}

export type Games = Awaited<ReturnType<typeof openGames>>;
