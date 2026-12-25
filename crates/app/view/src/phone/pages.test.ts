import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { pageStack } from "./pages";

const go = vi.fn();
const pushState = vi.fn();
let drawn: readonly string[] = [];
const newStack = () =>
  pageStack<string>((pages) => {
    drawn = pages;
  });

beforeEach(() => {
  go.mockReset();
  pushState.mockReset();
  drawn = [];
  vi.stubGlobal("history", { go, pushState, back: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());

test("the way to the board goes back over each open page", () => {
  const stack = newStack();
  stack.open("Databases");
  stack.open("Club");
  stack.toBoard();
  expect(drawn).toEqual([]);
  expect(go.mock.calls).toEqual([[-2]]);
});

test("an answer after the player went back does not leave the app", () => {
  const stack = newStack();
  stack.open("Files");
  stack.reached(0);
  stack.toBoard();
  expect(go).not.toHaveBeenCalled();
});

test("two answers for one page go back once", () => {
  const stack = newStack();
  stack.open("Files");
  stack.toBoard();
  stack.toBoard();
  expect(go.mock.calls).toEqual([[-1]]);
});

test("forward to a closed page returns to the board", () => {
  const stack = newStack();
  stack.open("Files");
  stack.reached(0);
  stack.reached(1);
  expect(go.mock.calls).toEqual([[-1]]);
  stack.reached(0);
  stack.open("Paste PGN");
  expect(drawn).toEqual(["Paste PGN"]);
  expect(pushState).toHaveBeenLastCalledWith(1, "");
});
