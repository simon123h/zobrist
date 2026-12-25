import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { Account, Register } from "./api";
import { type SignUpFilter, SignUps } from "./SignUps";

const GB = 1_073_741_824;
const person = { usedBytes: 0, administrator: false, tier: "free" } as const;
const ada: Account = {
  ...person,
  id: "ada",
  name: "Ada",
  state: "active",
  storageBytes: GB,
};
const bob: Account = {
  ...person,
  id: "workos:1",
  name: "Bob",
  email: "bob@example.test",
  state: "waiting",
  signedUp: { time: 1_766_671_200, method: "google" },
};
const cleo: Account = {
  ...person,
  id: "workos:2",
  name: "Cleo",
  email: "cleo@example.test",
  state: "waiting",
  signedUp: { time: 1_766_671_300, method: "email" },
};
const declined: Account = {
  ...person,
  id: "workos:3",
  name: "José",
  email: "jose@example.test",
  state: "blocked",
  storageBytes: 0,
  signedUp: { time: 1_766_671_100, method: "email" },
};
const approved: Account = {
  ...person,
  id: "workos:4",
  name: "Dora",
  email: "dora@example.test",
  state: "active",
  storageBytes: GB,
  signedUp: { time: 1_766_671_400, method: "google" },
};
const early: Account = {
  ...person,
  id: "workos:5",
  name: "Emil",
  email: "emil@example.test",
  state: "waiting",
};

function shown(accounts: Account[], initial?: SignUpFilter) {
  const register: Register = {
    totalBytes: 10 * GB,
    assignedBytes: GB,
    freeBytes: 0.25 * GB,
    plusBytes: 2 * GB,
    accounts,
    invited: [],
  };
  const [head, ...rows] = renderToStaticMarkup(
    <SignUps
      register={register}
      busy={false}
      decide={vi.fn()}
      {...(initial && { initial })}
    />,
  ).split("<li>");
  return { status: head?.match(/role="status">([^<]*)</)?.[1], rows };
}
const names = (rows: string[]) =>
  rows.map((row) => row.match(/<strong[^>]*>([^<]*)</)?.[1]);
const everybody = [ada, early, bob, cleo, declined, approved];

test("whoever waits stands there with date and way, the newest first", () => {
  const { status, rows } = shown(everybody);
  expect(status).toBe("3 of 5 shown");
  expect(names(rows)).toEqual(["Cleo", "Bob", "Emil"]);
  const [first, second, third] = rows;
  expect(first).toContain(">cleo@example.test<");
  expect(first).toContain(">Waiting<");
  expect(first).toContain('dateTime="2025-12-25T14:01:40.000Z"');
  expect(first).toContain("</time>, Email<");
  expect(first).toContain('placeholder="256 MB by plan"');
  expect(first).toContain('value=""');
  expect(first).toContain(">Approve</button>");
  expect(first).toContain(">Decline</button>");
  expect(second).toContain("</time>, Google<");
  expect(third).toContain(">Date unknown<");
});

test("the filters combine the state and words of the name or address", () => {
  const all = shown(everybody, { state: "all", term: "" });
  expect(names(all.rows)).toEqual(["Dora", "Cleo", "Bob", "José", "Emil"]);
  expect(all.rows[0]).toContain(">Approved<");
  expect(all.rows[0]).not.toContain("<button");
  const jose = shown(everybody, { state: "blocked", term: " jose " });
  expect(jose.status).toBe("1 of 5 shown");
  expect(names(jose.rows)).toEqual(["José"]);
  expect(shown(everybody, { state: "waiting", term: "DORA" }).rows).toEqual([]);
});

test("a declined account can still be approved with the limit of its plan", () => {
  const { rows } = shown([{ ...declined, tier: "plus" }], {
    state: "blocked",
    term: "",
  });
  expect(rows[0]).toContain('placeholder="2 GB by plan"');
  expect(rows[0]).toContain('value=""');
  expect(rows[0]).toContain(">Approve</button>");
  expect(rows[0]).not.toContain(">Decline</button>");
});

test("a long list shows the first 100 matches and how many there are", () => {
  const many = Array.from({ length: 101 }, (_, index) => ({
    ...bob,
    id: `workos:${index}`,
  }));
  const { status, rows } = shown([...many, declined]);
  expect(status).toBe("100 of 101 matches shown");
  expect(rows).toHaveLength(100);
});

test("without any sign-up the page says so", () => {
  expect(shown([ada]).status).toBe("Nobody has signed up yet.");
});
