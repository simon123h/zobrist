import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { activityNames } from "../src/controls/activityEvents";

const server = readFileSync(
  new URL("../../../server/src/activity.rs", import.meta.url),
  "utf8",
);

/** The names of an enum as the server reads them. */
function known(list: string) {
  const body = server.match(new RegExp(`\nenum ${list} \\{([^}]+)\\}`))?.[1];
  return [...(body ?? "").matchAll(/^ {4}(\w+),$/gm)].map(([, name = ""]) =>
    name.replace(/(?!^)[A-Z]/g, "-$&").toLowerCase(),
  );
}

test("the server knows every name that an app sends, because it skips others in silence", () => {
  expect(known("Place")).toContain("lichess-studies");
  for (const [list, names] of Object.entries(activityNames))
    expect(known(list)).toEqual(expect.arrayContaining([...names]));
});
