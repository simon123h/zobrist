import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { GameAnalysis } from "../generated/GameAnalysis";
import type { Opening } from "../generated/Opening";
import { AnalysisReport } from "./AnalyseGames";
import { timeLeft } from "./analysisPace";

const running: GameAnalysis = {
  source: "/games/Club.zobrist",
  destination: "/games/Analysed.zobrist",
  games: 3,
  comparing: false,
  positions: 200,
  done: 90,
  seconds_left: 110,
  finished: [
    {
      number: 4,
      white: "Ada",
      black: "Ben",
      evaluated: { white_loss: 18, black_loss: null, mistakes: null },
      opening: null,
    },
  ],
  end: null,
};
const text = (analysis: GameAnalysis) =>
  renderToStaticMarkup(<AnalysisReport analysis={analysis} />)
    .replace(/<[^>]+>/g, "|")
    .replace(/\|+/g, "|");

test("a running analysis shows its game, the time left and the finished games", () => {
  const shown = text(running);
  expect(shown).toContain("|Game 2 of 3 · about 2 min left|");
  expect(shown).toContain("|Ada|18|Ben|–|");
  expect(shown).not.toContain("Saved in");
  expect(text({ ...running, positions: 0, finished: [] })).toBe(
    "|Starting the engine…|",
  );
  expect(
    text({ ...running, comparing: true, positions: 0, finished: [] }),
  ).toBe("|Looking for new moves…|");
});

test("the end says what became of the games", () => {
  const end = (end: GameAnalysis["end"], finished = running.finished) =>
    text({ ...running, finished, end });
  expect(end({ type: "Saved", failure: null })).toContain(
    "|Saved in /games/Analysed.zobrist|",
  );
  expect(end({ type: "Saved", failure: "The engine disconnected." })).toContain(
    "|The engine did not reach the other games. The engine disconnected.|",
  );
  expect(end({ type: "Stopped" }, [])).toBe(
    "|No game was finished, so there is no new database.|",
  );
  expect(end({ type: "Failed", message: "Not enough space." }, [])).toBe(
    "|Not enough space.|",
  );
  const unsaved = end({
    type: "Unsaved",
    message: "Not enough space.",
    failure: "The engine disconnected.",
  });
  expect(unsaved).toContain("|Not enough space.|");
  expect(unsaved).toContain(
    "|The engine did not reach the other games. The engine disconnected.|",
  );
  expect(unsaved).toContain("|Ada|18|Ben|–|");
  expect(unsaved).not.toContain("Saved in");
});

test("mistakes are counted beside the loss of each side", () => {
  const analysis: GameAnalysis = {
    ...running,
    finished: [
      {
        number: 4,
        white: "Ada",
        black: "Ben",
        evaluated: {
          white_loss: 18,
          black_loss: 47,
          mistakes: {
            white: { blunders: 0, mistakes: 0, dubious: 0 },
            black: { blunders: 1, mistakes: 0, dubious: 3 },
          },
        },
        opening: null,
      },
    ],
  };
  expect(text(analysis)).toContain(
    "|White|Loss|Mistakes|Black|Loss|Mistakes|Ada|18|none|Ben|47|1\u00a0??, 3\u00a0?!|",
  );
  expect(
    renderToStaticMarkup(<AnalysisReport analysis={analysis} />),
  ).toContain('title="Blunders: 1, Dubious moves: 3"');
});

test("a comparison without an engine shows the new moves and no losses", () => {
  const openings: Opening[] = [
    { type: "New", notation: "9... b5", evidence: "New. One earlier game." },
    { type: "Known" },
    { type: "NoEarlierGame" },
    { type: "Undated" },
  ];
  const analysis: GameAnalysis = {
    ...running,
    positions: 0,
    finished: openings.map((opening, index) => ({
      number: index + 1,
      white: "Ada",
      black: "Ben",
      evaluated: null,
      opening,
    })),
    end: { type: "Saved", failure: null },
  };
  expect(text(analysis)).toContain(
    "|White|Black|New move|Ada|Ben|9... b5|Ada|Ben|known|Ada|Ben|no earlier game|Ada|Ben|undated|",
  );
  expect(text(analysis)).not.toContain("Loss");
  expect(
    renderToStaticMarkup(<AnalysisReport analysis={analysis} />),
  ).toContain('title="New. One earlier game."');
});

test("the time left is rounded to minutes", () => {
  expect([0, 29, 30, 89, 3569, 3600, 9000].map(timeLeft)).toEqual([
    "less than a minute left",
    "less than a minute left",
    "about 1 min left",
    "about 1 min left",
    "about 59 min left",
    "about 1 h 0 min left",
    "about 2 h 30 min left",
  ]);
});
