import type { BoardAppearance } from "../generated/BoardAppearance";
import type { BoardPalette } from "../generated/BoardPalette";
import type { DesktopRequest } from "../generated/DesktopRequest";
import type { PieceSet } from "../generated/PieceSet";
import { type Answers, answer, answers } from "./answers";

const key = "zobrist.board";

/** The defaults of `BoardAppearance` in `crates/app/src/ipc/board_appearance.rs`. */
const start: BoardAppearance = {
  pieceSet: "cburnett",
  boardPalette: "azure",
  showCoordinates: true,
  pieceSize: 100,
  markRepertoire: true,
  ratedMoves: "outsideRepertoire",
};
const pieceSets: Record<PieceSet, true> = {
  cburnett: true,
  merida: true,
  mpchess: true,
  chessnut: true,
  studio: true,
  firi: true,
};
const palettes: Record<BoardPalette, true> = {
  azure: true,
  fjord: true,
  brown: true,
  green: true,
  ocean: true,
  slate: true,
  jade: true,
  walnut: true,
  rose: true,
  lavender: true,
};

function known<Name extends string>(
  names: Record<Name, true>,
  value: unknown,
): value is Name {
  return typeof value === "string" && Object.hasOwn(names, value);
}

function savedBoard(): BoardAppearance {
  try {
    const stored: Partial<Record<keyof BoardAppearance, unknown>> | null =
      JSON.parse(window.localStorage.getItem(key) ?? "null");
    if (!stored) return start;
    const { pieceSet, boardPalette, showCoordinates, pieceSize } = stored;
    if (
      known(pieceSets, pieceSet) &&
      known(palettes, boardPalette) &&
      typeof showCoordinates === "boolean" &&
      typeof pieceSize === "number" &&
      pieceSize >= 75 &&
      pieceSize <= 105
    )
      return { ...start, pieceSet, boardPalette, showCoordinates, pieceSize };
  } catch {
    // Damaged text and a browser without storage both mean that there is no choice.
  }
  return start;
}

/** The answers that need no account. The sign-in page already shows the board of the player. */
const page: Answers = {
  GetBoardAppearance: ({ type }) => ({ type, appearance: savedBoard() }),
  SetBoardAppearance: ({ type, appearance }) => {
    try {
      window.localStorage.setItem(key, JSON.stringify(appearance));
    } catch {
      // When storage is unavailable the choice lasts until the page is closed.
    }
    return { type, appearance };
  },
  Version: async ({ type }) => {
    const rust = await import("./rust/zobrist_browser");
    await rust.default();
    return { type, version: rust.version() };
  },
};

/** Takes the place of the Tauri command in the build of the web app, so shared parts ask alike. */
export function invoke(
  _command: "answer",
  { request }: { request: DesktopRequest },
): Promise<unknown> {
  return answer(page, request);
}

/** The value of `Answered` in the web app. The answers of the session stand before a page asks. */
export function answered(type: DesktopRequest["type"]) {
  return answers(page, type);
}
