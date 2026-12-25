import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { LiveAnalysis } from "../../generated/LiveAnalysis";
import { liveAnalysis } from "./LiveAnalysis";

const ask = vi.hoisted(() => vi.fn());
vi.mock("../../ipc", () => ({
  ask,
  errorText: (error: Error) => error.message,
}));

const onMoves = vi.fn();
const onProblem = vi.fn();
const best = { from: "e2", to: "e4", grade: "Best" } as const;
const blunder = { from: "g2", to: "g4", grade: "Blunder" } as const;
const answers = (...analyses: LiveAnalysis[]) => {
  for (const analysis of analyses) ask.mockResolvedValueOnce({ analysis });
};
const look = { type: "LiveAnalysis", game: 7, action: "Look" };
const stop = { type: "LiveAnalysis", game: 7, action: "Stop" };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

test("reads the grades until they are final and takes them away with the position", async () => {
  answers(
    { type: "Graded", revision: 3, moves: [best], finished: false },
    { type: "Graded", revision: 3, moves: [best, blunder], finished: true },
  );
  const end = liveAnalysis(7, { onMoves, onProblem }).follow(3);
  await vi.advanceTimersByTimeAsync(1000);
  expect(ask.mock.calls).toEqual([[look], [look]]);
  expect(onMoves.mock.calls).toEqual([[[best]], [[best, blunder]]]);
  end();
  expect(onMoves).toHaveBeenLastCalledWith([]);
});

test("shows no grades of another position", async () => {
  answers(
    { type: "Graded", revision: 2, moves: [blunder], finished: true },
    { type: "Graded", revision: 3, moves: [best], finished: true },
  );
  liveAnalysis(7, { onMoves, onProblem }).follow(3);
  await vi.advanceTimersByTimeAsync(1000);
  expect(onMoves.mock.calls).toEqual([[[best]]]);
});

test("says why there are no grades and does not try again at this position", async () => {
  answers({ type: "Failed", message: "The engine disconnected." });
  liveAnalysis(7, { onMoves, onProblem }).follow(3);
  await vi.advanceTimersByTimeAsync(1000);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(onProblem.mock.calls).toEqual([["The engine disconnected."]]);
});

test("stops the engine only after a look that is on its way", async () => {
  let answer = (_: { analysis: LiveAnalysis }) => {};
  ask.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  ask.mockResolvedValueOnce({ analysis: { type: "Stopped" } });
  const analysis = liveAnalysis(7, { onMoves, onProblem });
  analysis.follow(3)();
  const stopped = analysis.stop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(ask.mock.calls).toEqual([[look]]);
  answer({
    analysis: { type: "Graded", revision: 3, moves: [best], finished: false },
  });
  await stopped;
  expect(ask.mock.calls).toEqual([[look], [stop]]);
  expect(onMoves.mock.calls).toEqual([[[]]]);
});
