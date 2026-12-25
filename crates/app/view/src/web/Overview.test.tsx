import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { clock } from "./Accounts";
import type { Account, Feedback, Register } from "./api";
import { type FeedbackPage, OverviewCards } from "./Overview";

const first = 1_766_584_800;
const second = 1_766_671_200;
const ada: Account = {
  id: "ada",
  name: "Ada",
  tier: "free",
  administrator: true,
  state: "active",
  usedBytes: 512 * 1024 ** 2,
  storageBytes: 1024 ** 3,
};
const waiting = (id: string, time?: number): Account => ({
  id,
  name: id,
  tier: "free",
  administrator: false,
  state: "waiting",
  usedBytes: 0,
  ...(time && { signedUp: { time, method: "email" } }),
});
const register: Register = {
  totalBytes: 10 * 1024 ** 3,
  assignedBytes: 1024 ** 3,
  freeBytes: 1024 ** 3,
  plusBytes: 1024 ** 3,
  accounts: [ada],
  invited: [],
};
const message = (id: string, time: number, done: boolean): Feedback => ({
  id,
  account: { id: "ada", name: "Ada" },
  time,
  app: "web",
  text: "Hello",
  done,
});

function cards(accounts: Account[], feedback: FeedbackPage | undefined) {
  const html = renderToStaticMarkup(
    <OverviewCards
      register={{ ...register, accounts }}
      feedback={feedback}
      open={vi.fn()}
    />,
  );
  return html
    .split("<button")
    .slice(1)
    .map((card) =>
      [...card.matchAll(/<(?:strong|span)[^>]*>([^<]*)</g)].map(
        ([, text]) => text,
      ),
    );
}

test("the overview says what waits and since when", () => {
  expect(
    cards([ada, waiting("bob", second), waiting("cleo", first)], {
      items: [
        message("1", first, true),
        message("2", second, false),
        message("3", second + 60, false),
      ],
    }),
  ).toEqual([
    [
      "Sign-ups",
      "2 people wait for your decision",
      `The first since ${clock.format(first * 1000)}`,
    ],
    [
      "Feedback",
      "2 open messages",
      `The oldest from ${clock.format(second * 1000)}`,
    ],
    ["Storage", "1 GB of 10 GB given to accounts", "512 MB used by 1 account"],
  ]);
});

test("the overview says when nothing waits", () => {
  expect(cards([ada, { ...ada, id: "eve" }], { items: [] })).toEqual([
    ["Sign-ups", "Nobody waits for your decision"],
    ["Feedback", "No open messages"],
    ["Storage", "1 GB of 10 GB given to accounts", "1 GB used by 2 accounts"],
  ]);
});

test("the overview names no date when one of those who wait has none", () => {
  const [signUps] = cards([waiting("bob", second), waiting("old")], {
    items: [],
  });
  expect(signUps).toEqual(["Sign-ups", "2 people wait for your decision"]);
});

test("the overview says when the server could not read all feedback", () => {
  const warning = "Some feedback is hidden because its file is damaged.";
  expect(cards([ada], { items: [], warning })[1]).toEqual([
    "Feedback",
    "No open messages",
    warning,
  ]);
});

test("the overview leaves out what the server did not answer", () => {
  expect(cards([ada], undefined).map(([name]) => name)).toEqual([
    "Sign-ups",
    "Storage",
  ]);
});
