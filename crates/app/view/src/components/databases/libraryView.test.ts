import { expect, test } from "vitest";
import { readView } from "./libraryView";

test("Files starts with tiles and keeps a chosen list", () => {
  expect(readView(null)).toBe("Tiles");
  expect(readView("List")).toBe("List");
  expect(readView("Tiles")).toBe("Tiles");
  expect(readView("Table")).toBe("Tiles");
});
