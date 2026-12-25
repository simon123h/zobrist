import { expect, test } from "vitest";
import { newPositions, readDaily } from "./newPositions";

test("a training starts with 20 new positions a day and keeps another choice", () => {
  expect(readDaily(null)).toBe("20");
  expect(readDaily("50")).toBe("50");
  expect(readDaily("All")).toBe("All");
  expect(readDaily("-1")).toBe("20");
});

test("the day of the player starts at midnight", () => {
  const midnight = new Date(2027, 0, 5).getTime() / 1000;
  expect(newPositions("10", new Date(2027, 0, 5, 23, 59, 59))).toEqual({
    limit: 10,
    since: midnight,
  });
  expect(newPositions("10", new Date(2027, 0, 5))).toEqual({
    limit: 10,
    since: midnight,
  });
  expect(newPositions("All")).toBeNull();
});
