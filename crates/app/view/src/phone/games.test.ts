import { beforeEach, expect, test, vi } from "vitest";
import { apply, type Change, type Shown } from "../board/tabs";
import { changeEditor } from "../controls/Notation";
import type { DesktopRequest } from "../generated/DesktopRequest";
import type { GamePicture } from "../generated/GamePicture";
import { ask } from "../ipc";
import { phoneGames } from "./games";

vi.mock("../ipc", () => ({
  ask: vi.fn(),
  answersOnTheirWay: vi.fn(),
  errorText: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
}));

const picture = (editRevision: number) =>
  ({
    editRevision,
    notation: [],
    tags: [],
  }) as Partial<GamePicture> as GamePicture;
const path = "/7/Ada - Ben.pgn";

let shown: Shown;
const change = (next: Change) => {
  shown = apply(shown, next);
};
const open = (game: number) =>
  change({ type: "openTab", game, picture: picture(1) });
const playMove = (game: number) =>
  change({ type: "drawPicture", game, picture: picture(2) } as Change);
const openGames = () => shown.tabs.map(({ game }) => game);
const asked = () => vi.mocked(ask).mock.calls.map(([{ type }]) => type);

/** Answers like the website, where a version saved elsewhere changes the stamp. */
let version: string;
const answer = async (request: DesktopRequest) => {
  switch (request.type) {
    case "PreparePgnRestore":
      return { stamp: version };
    case "RestorePgnState":
      if (request.stamp !== version)
        throw new Error("A newer version was saved.");
      return {};
    case "OpenGame":
      return { answer: { type: "Game", game: 9, picture: picture(1) } };
    default:
      return {};
  }
};

beforeEach(() => {
  shown = { tabs: [], page: "Home", shownTab: undefined };
  version = "3";
  vi.mocked(ask)
    .mockReset()
    .mockImplementation(answer as typeof ask);
  open(1);
});

test("the next game takes the place of the one on the board", async () => {
  await phoneGames(() => shown, change, true).replace(async () => open(2));
  expect(openGames()).toEqual([2]);
  expect(ask).toHaveBeenCalledWith({ type: "CloseGame", game: 1 });
});

test("a move played while the next game loads keeps its game open", async () => {
  await phoneGames(() => shown, change, true).replace(async () => {
    playMove(1);
    open(2);
  });
  expect(openGames()).toEqual([1, 2]);
  expect(shown.shownTab).toBe(2);
  expect(ask).not.toHaveBeenCalled();
});

test("a comment begun while the next game loads keeps its game open", async () => {
  const games = phoneGames(() => shown, change, true);
  await games.replace(async () => {
    changeEditor(games.identityOf(1), {
      draft: { text: { current: "half a thought" }, texts: [], index: 0 },
    } as unknown as Parameters<typeof changeEditor>[1]);
    open(2);
  });
  expect(openGames()).toEqual([1, 2]);
});

test("a game keeps the object of its unfinished comment while another is shown", () => {
  const { identityOf } = phoneGames(() => shown, change, true);
  const first = identityOf(1);
  expect(identityOf(2)).not.toBe(first);
  expect(identityOf(1)).toBe(first);
});

test("a restored state comes to the board", async () => {
  const games = phoneGames(() => shown, change, true);
  const restore = await games.prepareRestore(1, path, 2);
  expect(await restore()).toBeUndefined();
  expect(openGames()).toEqual([9]);
  expect(asked()).toEqual([
    "PreparePgnRestore",
    "RestorePgnState",
    "CloseGame",
    "OpenGame",
  ]);
});

test("a version saved while the question is open is not replaced", async () => {
  const games = phoneGames(() => shown, change, true);
  const restore = await games.prepareRestore(1, path, 2);
  version = "4";
  await expect(restore()).rejects.toThrow("A newer version was saved.");
  expect(openGames()).toEqual([1]);
});

test("the frame that took over keeps the game that a late answer would close", async () => {
  const games = phoneGames(
    () => shown,
    () => {},
    true,
  );
  const restore = await games.prepareRestore(1, path, 2);
  await restore();
  expect(asked()).not.toContain("CloseGame");
});
