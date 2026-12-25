import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { EmailSettings, FeedbackList, filtered } from "./Administration";
import { client, type Feedback } from "./api";
import { type Draft, FeedbackForm, send } from "./Feedback";

const board: Feedback = {
  id: "1766671200-0123abcd",
  account: { id: "workos:1", name: "José", email: "jose@example.test" },
  time: 1_766_671_200,
  app: "web",
  text: "The <board> flips.\nOn a phone.",
  done: false,
};
const engine: Feedback = {
  id: "1766671100-0123abcd",
  account: { id: "ada", name: "Ada" },
  time: 1_766_671_100,
  app: "desktop",
  version: "0.6.0",
  text: "The engine stops.",
  done: false,
  notEmailed: true,
};
const thanks: Feedback = {
  ...engine,
  id: "1766671000-0123abcd",
  text: "Thank you!",
  done: true,
};
const items = [board, engine, thanks];

test("an administrator first sees the open feedback with its sender and app", () => {
  const page = renderToStaticMarkup(
    <FeedbackList items={items} busy={false} mark={vi.fn()} />,
  );
  expect(page).toContain("2 of 3 shown");
  const [first, second, ...others] = page.split("<li>").slice(1);
  expect(others).toEqual([]);
  expect(first).toContain("José");
  expect(first).toContain("jose@example.test");
  expect(first).toContain(">Web<");
  expect(first).toContain('dateTime="2025-12-25T14:00:00.000Z"');
  expect(first).toContain("The &lt;board&gt; flips.\nOn a phone.");
  expect(first).toContain(">Mark as done</button>");
  expect(first).not.toContain("Not emailed");
  expect(second).toContain(">Not emailed<");
  expect(second).toContain(">ada<");
  expect(second).toContain(">Desktop 0.6.0<");
});

test("without any feedback the page says so", () => {
  const page = renderToStaticMarkup(
    <FeedbackList items={[]} busy={false} mark={vi.fn()} />,
  );
  expect(page).toContain("No feedback yet.");
});

test("the filters combine state, app and words of the text or the sender", () => {
  const all = { state: "all", app: "all", term: "" } as const;
  expect(filtered(items, all)).toEqual(items);
  expect(filtered(items, { ...all, state: "done" })).toEqual([thanks]);
  expect(filtered(items, { ...all, state: "open", app: "desktop" })).toEqual([
    engine,
  ]);
  expect(filtered(items, { ...all, term: " jose " })).toEqual([board]);
  expect(filtered(items, { ...all, term: "EXAMPLE.test" })).toEqual([board]);
  expect(filtered(items, { ...all, term: "engine" })).toEqual([engine]);
  expect(filtered(items, { ...all, app: "web", term: "engine" })).toEqual([]);
});

test("feedback can be sent once it has text of a length that the server accepts", () => {
  const form = (text: string) =>
    renderToStaticMarkup(
      <FeedbackForm
        api={client("code", vi.fn())}
        draft={{ text }}
        setDraft={vi.fn()}
      />,
    );
  const off = /<button[^>]* disabled=""[^>]*>Send<\/button>/;
  expect(form(" \n ")).toMatch(off);
  expect(form("Hello")).not.toMatch(off);
  // This piece takes two units in JavaScript and counts as one character on the server.
  expect(form("🨀".repeat(10_000))).not.toMatch(off);
  expect(form("a".repeat(10_001))).toMatch(off);
  expect(form("a".repeat(10_001))).toContain(
    "Your feedback has 10,001 characters. Shorten it to 10,000.",
  );
});

test("a form opened again during a slow send stays locked until the answer", async () => {
  let draft: Draft = { text: "" };
  const setDraft = (next: Draft) => {
    draft = next;
  };
  const api = client("code", vi.fn());
  // Every look at another page drops the form and shows a new one with the same draft.
  const reopened = () =>
    renderToStaticMarkup(
      <FeedbackForm api={api} draft={draft} setDraft={setDraft} />,
    );
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ error: "Try again tomorrow." }, { status: 429 }),
    )
    .mockResolvedValueOnce(Response.json(null));
  try {
    const refused = send(api, "First", setDraft);
    expect(reopened()).toMatch(/<textarea[^>]* readOnly=""[^>]*>First</);
    expect(reopened()).toMatch(/<button[^>]* disabled=""[^>]*>Sending…</);
    await refused;
    expect(reopened()).toMatch(/<textarea(?![^>]*readOnly)[^>]*>First</);
    expect(reopened()).toContain("Try again tomorrow.");
    await send(api, "First", setDraft);
    expect(reopened()).toMatch(/<textarea(?![^>]*readOnly)[^>]*><\/textarea>/);
    expect(reopened()).toContain("Thank you. Your feedback is in.");
  } finally {
    request.mockRestore();
  }
});

test("the browser names its app, and a mark goes to the message of its account", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(null))
    .mockResolvedValueOnce(Response.json({ ...board, done: true }));
  try {
    const api = client("code", vi.fn());
    await api.sendFeedback("Hello");
    expect(await api.markFeedback(board, true)).toEqual({
      ...board,
      done: true,
    });
    const calls = request.mock.calls.map(([url, options]) => [
      url,
      options?.method,
      options?.body,
    ]);
    expect(calls).toEqual([
      ["/api/feedback", "POST", '{"text":"Hello","app":"web"}'],
      [
        "/api/admin/feedback/workos%3A1/1766671200-0123abcd",
        "PUT",
        '{"done":true}',
      ],
    ]);
  } finally {
    request.mockRestore();
  }
});

test("the email settings show the address but hold no key", () => {
  const page = (destination: { to: string } | null) =>
    renderToStaticMarkup(
      <EmailSettings
        destination={destination}
        busy={false}
        start={vi.fn()}
        stop={vi.fn()}
      />,
    );
  const off = page(null);
  expect(off).toContain("Feedback is not emailed.");
  expect(off).toContain(">Turn on</button>");
  expect(off).not.toContain(">Turn off</button>");
  const on = page({ to: "team@example.test" });
  expect(on).toContain("Each new feedback is emailed to team@example.test.");
  expect(on).toContain(">Change</button>");
  expect(on).toContain(">Turn off</button>");
  expect(on).toMatch(
    /<input type="password"(?![^>]*value=)[^>]* name="key"[^>]*>/,
  );
});

test("email settings are sent once and turned off without a body", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ to: "team@example.test" }))
    .mockResolvedValueOnce(Response.json(null));
  try {
    const api = client("code", vi.fn());
    expect(await api.sendEmails("team@example.test", "re_1")).toEqual({
      to: "team@example.test",
    });
    expect(await api.stopEmails()).toBeNull();
    const calls = request.mock.calls.map(([url, options]) => [
      url,
      options?.method,
      options?.body,
    ]);
    expect(calls).toEqual([
      ["/api/admin/email", "PUT", '{"to":"team@example.test","key":"re_1"}'],
      ["/api/admin/email", "DELETE", undefined],
    ]);
  } finally {
    request.mockRestore();
  }
});
