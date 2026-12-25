import { afterEach, expect, test, vi } from "vitest";
import { discardGames } from "./boards";

const keeper = vi.hoisted(() => ({
  watch: vi.fn(),
  unsavedBeforeSignOut: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock("./games", () => ({ openGames: async () => ({}) }));
vi.mock("./session", () => ({
  boardKeeper: () => keeper,
  browserShelf: () => ({}),
}));
const confirm = vi.fn();
vi.stubGlobal("window", { confirm });
afterEach(() => vi.resetAllMocks());

test("signing out beside the frame asks about the games that the frame kept, and deletes them", async () => {
  keeper.unsavedBeforeSignOut.mockResolvedValue(2);
  confirm.mockReturnValue(false);
  expect(await discardGames("ann", false)).toBe(false);
  expect(keeper.unsavedBeforeSignOut).toHaveBeenCalledWith("ann");
  expect(confirm.mock.calls).toEqual([
    ["Discard unsaved changes and sign out?"],
  ]);
  expect(keeper.signOut).not.toHaveBeenCalled();

  confirm.mockReturnValue(true);
  expect(await discardGames("ann", false)).toBe(true);
  expect(keeper.signOut).toHaveBeenCalledOnce();
});

test("signing out beside the frame asks nothing without changes, and still about the game on this page", async () => {
  keeper.unsavedBeforeSignOut.mockResolvedValue(0);
  expect(await discardGames("ann", false)).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(keeper.signOut).toHaveBeenCalledOnce();

  confirm.mockReturnValue(false);
  expect(await discardGames("ann", true)).toBe(false);
  expect(keeper.signOut).toHaveBeenCalledOnce();
});

test("a browser that cannot keep games does not hold the player back", async () => {
  keeper.unsavedBeforeSignOut.mockRejectedValue(new Error("no storage"));
  keeper.signOut.mockRejectedValue(new Error("no storage"));
  expect(await discardGames("ann", false)).toBe(true);
});
