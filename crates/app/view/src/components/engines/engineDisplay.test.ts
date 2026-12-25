import { expect, test } from "vitest";
import { readDisplay } from "./engineDisplay";

test("a stored choice returns and anything else keeps the initial one", () => {
  expect(readDisplay('{"chances":true,"nodes":true,"speed":false}')).toEqual({
    chances: true,
    nodes: true,
    speed: false,
  });
  const initial = { chances: false, nodes: false, speed: true };
  expect(readDisplay(null)).toEqual(initial);
  expect(readDisplay("not JSON")).toEqual(initial);
  expect(readDisplay('{"chances":"yes"}')).toEqual(initial);
});
