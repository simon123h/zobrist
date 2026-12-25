import { expect, test, vi } from "vitest";
import { forgetMistakes, ownMistakes } from "./MistakesToday";

const ask = vi.hoisted(() => vi.fn());
vi.mock("../../ipc", () => ({ ask, errorText: String }));

test("only the player's own games offer mistakes, and written games are read again", async () => {
  let exercises = [{ number: 2 }, { number: 2 }, { number: 5 }];
  ask.mockImplementation(async ({ type, path }) => {
    if (type === "ListDatabases")
      return {
        entries: ["/masters", "/gone", "/mine"].map((path) => ({ path })),
      };
    if (type === "LibraryCards")
      return {
        cards: {
          "/gone": { uses: ["MyGames"] },
          "/mine": { uses: ["MyGames"] },
        },
      };
    if (path !== "/mine") throw new Error(`Cannot read ${path}`);
    if (type === "ListExercisePlayers") return { players: [], owner: "Ada" };
    return { exercises, next: null };
  });
  const three = { path: "/mine", positions: 3, games: 2, more: false };
  expect(await ownMistakes()).toEqual(three);
  expect(ask).not.toHaveBeenCalledWith(
    expect.objectContaining({ path: "/masters" }),
  );
  exercises = [];
  expect(await ownMistakes()).toEqual(three);
  forgetMistakes("/mine");
  expect(await ownMistakes()).toBeUndefined();
});

test("a first mistake far into the database is still found", async () => {
  ask.mockImplementation(async ({ type, from }) => {
    if (type === "ListDatabases") return { entries: [{ path: "/long" }] };
    if (type === "LibraryCards")
      return { cards: { "/long": { uses: ["MyGames"] } } };
    if (type === "ListExercisePlayers") return { players: [], owner: "Ada" };
    return from === 1
      ? { exercises: [], next: 10_001 }
      : { exercises: [{ number: 10_400 }], next: null };
  });
  expect(await ownMistakes()).toEqual({
    path: "/long",
    positions: 1,
    games: 1,
    more: false,
  });
});
