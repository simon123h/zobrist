import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ReadOnlyBoard } from "./Board";

afterEach(() => vi.unstubAllGlobals());

const preview = () =>
  renderToStaticMarkup(
    <ReadOnlyBoard fen="4k3/8/8/8/8/8/8/4K3" bottomSide="black" />,
  );

test("a preview draws the position itself only for players who try the new board", () => {
  let stored: string | null = null;
  vi.stubGlobal("window", { localStorage: { getItem: () => stored } });
  expect(preview()).not.toContain("data-chessboard");
  stored = "true";
  expect(preview()).toContain('data-chessboard="black"');
  expect(preview()).toContain('aria-label="Preview board"');
});
