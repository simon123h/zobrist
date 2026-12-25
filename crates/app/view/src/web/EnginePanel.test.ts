import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { EnginePanel } from "./EnginePanel";

const run = vi.hoisted(() => vi.fn());
vi.mock("./engine", () => ({ runEngine: run }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});

test("the panel names the engine and waits for the player to start it", () => {
  const panel = renderToStaticMarkup(
    createElement(EnginePanel, { pgn: "*", place: [] }),
  );
  expect(panel).toContain("Stockfish 19 lite</h2>");
  expect(panel).toContain('aria-label="Start engine"');
  expect(panel).toContain('href="/assets/stockfish-license.txt"');
  expect(run).not.toHaveBeenCalled();
});

test("a finished game shows its ending in place of a search", () => {
  const picture = {
    depth: 0,
    line_count: 2,
    maximum_lines: 5,
    lines: [],
    ending: "Checkmate",
  };
  vi.mocked(useState).mockReturnValueOnce([
    { type: "Searching", picture },
    vi.fn(),
  ]);
  const panel = renderToStaticMarkup(
    createElement(EnginePanel, {
      pgn: "1. e4 f6 2. d4 g5 3. Qh5# *",
      place: [0, 0, 0, 0, 0],
    }),
  );
  expect(panel).toContain("<p>Checkmate</p>");
  expect(panel).toContain('aria-label="Stop engine"');
  expect(panel).not.toContain("Analysing…");
  expect(panel).not.toContain("depth 0");
});
