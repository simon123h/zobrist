import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import type { EngineGameAnswer } from "../generated/EngineGameAnswer";
import type { GamePicture } from "../generated/GamePicture";
import { ask } from "../ipc";
import {
  EnginePlayBar,
  engineToMove,
  letEngineMove,
  type Opponent,
  play,
} from "./EnginePlay";
import { apply, type Change, type Shown, type Tab } from "./tabs";

vi.mock("../ipc", async (original) => ({
  ...(await original<typeof import("../ipc")>()),
  ask: vi.fn(),
}));

/** A board after this many moves from the start. */
function picture(moves: number, more: Partial<GamePicture> = {}) {
  return {
    revision: moves,
    editRevision: moves,
    turn: moves % 2 ? "black" : "white",
    place: Array<number>(moves).fill(0),
    hasNextMove: false,
    tags: [],
    ...more,
  } as GamePicture;
}
const opponent: Opponent = {
  name: "Tester",
  side: "white",
  earlierMoves: 0,
  state: { type: "playing" },
};

let shown: Shown;
const change = (next: Change) => {
  shown = apply(shown, next);
};
const now = (game: number) => shown.tabs.find((tab) => tab.game === game);
const table = { change, now };

function open(moves: number, playing = opponent) {
  shown = { tabs: [], page: "Home", shownTab: undefined };
  change({
    type: "openTab",
    game: 7,
    picture: picture(moves),
    opponent: playing,
  });
}

/** Holds the answers to the engine's moves back, oldest first. */
const answers: {
  resolve: (answer: EngineGameAnswer) => void;
  reject: (cause: Error) => void;
}[] = [];

beforeEach(() => {
  answers.length = 0;
  vi.mocked(ask)
    .mockReset()
    .mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push({
            resolve: (answer) =>
              resolve({ type: "EngineGame", answer } as never),
            reject,
          });
        }),
    );
});

function bar(tab: Tab | undefined, analyse?: () => void) {
  if (!tab?.opponent) throw new Error("no game");
  const page = renderToStaticMarkup(
    <EnginePlayBar
      tab={tab}
      opponent={tab.opponent}
      boards={table}
      analyse={analyse}
    />,
  );
  return [...page.matchAll(/<(?:p|button)([^>]*)>([^<]*)/g)].map(
    ([, attributes, text]) =>
      attributes?.includes("disabled") ? `(${text})` : text,
  );
}

test("the board shows the side of the player at the bottom", () => {
  open(1, { ...opponent, side: "black" });
  expect(now(7)?.bottomSide).toBe("black");
});

test("a game takes the place of a blank board with its own side at the bottom", () => {
  open(0);
  change({
    type: "openTab",
    game: 8,
    replace: 7,
    picture: picture(0),
    opponent: { ...opponent, side: "black" },
  });
  expect(shown.tabs.map(({ game, bottomSide }) => [game, bottomSide])).toEqual([
    [8, "black"],
  ]);
});

test("the engine answers the position on the board", async () => {
  open(1);
  const moved = letEngineMove(7, 1, table);
  expect(ask).toHaveBeenCalledWith({
    type: "EngineGame",
    game: 7,
    action: { type: "Reply", revision: 1 },
  });
  expect(bar(now(7))).toEqual([
    "Tester is thinking…",
    "Take back",
    "Resign",
    "Stop playing",
  ]);
  answers[0]?.resolve({ type: "Playing", picture: picture(2) });
  await moved;
  expect(now(7)?.picture.place).toEqual([0, 0]);
  expect(bar(now(7))[0]).toBe("Your move.");
});

test("an answer to a move that was taken back leaves the next search alone", async () => {
  open(1);
  const first = letEngineMove(7, 1, table);
  const second = letEngineMove(7, 3, table);
  answers[0]?.resolve({ type: "Unchanged" });
  await first;
  expect(now(7)?.opponent?.state).toEqual({ type: "thinking", revision: 3 });
  answers[1]?.resolve({ type: "Unchanged" });
  await second;
  expect(now(7)?.opponent?.state).toEqual({ type: "playing" });
});

test("a failed engine says why and can try again", async () => {
  open(1);
  const moved = letEngineMove(7, 1, table);
  answers[0]?.reject(new Error("The engine stopped."));
  await moved;
  expect(bar(now(7))).toEqual([
    "The engine stopped.",
    "Let the engine move",
    "Take back",
    "Resign",
    "Stop playing",
  ]);
});

test("a finished game tells how it ended and offers the analysis", async () => {
  open(1);
  const moved = letEngineMove(7, 1, table);
  const reason = "Checkmate. Black wins.";
  answers[0]?.resolve({ type: "Over", picture: picture(2), reason });
  await moved;
  expect(bar(now(7), vi.fn())).toEqual([
    reason,
    "Analyse this game",
    "Take back",
    "Close",
  ]);
  change({
    type: "setOpponent",
    game: 7,
    state: { type: "over", reason, resigned: true },
  });
  expect(bar(now(7))).toEqual([reason, "Close"]);
});

test("the moves from before the game cannot be taken back", () => {
  open(4, { ...opponent, earlierMoves: 3 });
  expect(bar(now(7))[1]).toBe("(Take back)");
  open(3, { ...opponent, earlierMoves: 3, side: "black" });
  expect(bar(now(7))[1]).toBe("(Take back)");
  open(5, { ...opponent, earlierMoves: 3, side: "black" });
  expect(bar(now(7))[1]).toBe("Take back");
});

test("only the moves of the player are free, until the game is over", () => {
  open(1);
  const tab = now(7);
  if (!tab) throw new Error("no board");
  expect(engineToMove(tab)).toBe(true);
  expect(engineToMove({ ...tab, picture: picture(2) })).toBe(false);
  const state = { type: "over", reason: "Stalemate." } as const;
  expect(engineToMove({ ...tab, opponent: { ...opponent, state } })).toBe(
    false,
  );
  change({ type: "setOpponent", game: 7, state: undefined });
  expect(now(7)?.opponent).toBeUndefined();
});

test("a position that ends the game says so before the player moves", async () => {
  open(0);
  const tab = now(7);
  if (!tab) throw new Error("no board");
  vi.mocked(ask).mockResolvedValueOnce({
    type: "PlayEngine",
    opened: { game: 8, picture: picture(0), problem: null },
  } as never);
  await play(tab, "/engine", null, "white", table);
  expect(bar(now(8))[0]).toBe("Your move.");
  const reason = "Neither side can give mate. The game is drawn.";
  answers[0]?.resolve({ type: "Over", picture: picture(0), reason });
  await vi.waitFor(() => expect(bar(now(8))[0]).toBe(reason));
});
