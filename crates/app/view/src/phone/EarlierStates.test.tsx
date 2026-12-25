import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { StateRows } from "./EarlierStates";

vi.mock("../ipc", () => ({ ask: vi.fn(), errorText: String }));

const words = (listing: Parameters<typeof StateRows>[0]["listing"]) =>
  renderToStaticMarkup(<StateRows listing={listing} restore={vi.fn()} />)
    .replace(/<[^>]+>/g, "|")
    .split("|")
    .filter(Boolean);

test("each earlier state has its number and its time", () => {
  const seconds = new Date(2026, 11, 24, 18, 5).getTime() / 1000;
  const [state, time, ...rest] = words({
    states: [
      { number: 2, details: { seconds, bytes: 90 } },
      { number: 1, details: null },
    ],
  });
  expect(state).toBe("State 2");
  expect(time?.replace(/\s/g, " ")).toBe("Dec 24, 2026, 6:05 PM");
  expect(rest).toEqual(["State 1", "Unreadable state"]);
});

test("a file that was saved once says that it has no earlier state", () => {
  expect(words({ states: [] })).toEqual([
    "No earlier states. Each save keeps the state before it here.",
  ]);
});
