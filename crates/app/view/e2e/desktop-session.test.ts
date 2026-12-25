import { expect, test } from "vitest";
import { freePort } from "./desktop-session";

test("every port goes to one test only, and fetch does not refuse it", async () => {
  const ports: number[] = [];
  for (let start = 0; start < 300; start++) ports.push(await freePort());
  expect(new Set(ports).size).toBe(300);
  // The last port that fetch refuses, because it belongs to another protocol.
  expect(Math.min(...ports)).toBeGreaterThan(10_080);
});
