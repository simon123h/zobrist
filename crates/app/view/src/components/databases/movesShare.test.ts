import { expect, test } from "vitest";
import { readShare } from "./movesShare";

test("a stored border counts only within the range that a player can reach", () => {
  expect(readShare('{"beside":35,"below":60}')).toEqual({
    beside: 35,
    below: 60,
  });
  expect(readShare('{"beside":35}')).toEqual({ beside: 35 });
  expect(readShare('{"beside":5,"below":"60","left":40}')).toEqual({});
  for (const nothing of [null, "", "null", "40", "{broken"])
    expect(readShare(nothing)).toEqual({});
});
