import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ActivityAnswer } from "../controls/activityEvents";
import { activityLog } from "./activityLog";
import { client } from "./api";

const MINUTE = 60_000;
const yes: ActivityAnswer = { log: "yes", topics: true, text: 1 };
const no: ActivityAnswer = { log: "no", text: 1 };
const flip = { kind: "clicked", button: "flip-board" } as const;
const settings = { kind: "opened", page: "settings" } as const;

type Sent = { batch: string; sent: number; entries: object[] };
const request = vi.fn<typeof fetch>();
const expired = vi.fn();
/** What the server answers to batches, one after another, and 200 after that. */
let answers: (number | "offline" | { retryAfter: string })[];
let stored: ActivityAnswer | null | 404;
/** Whether the server cannot store an answer. */
let stuck: boolean;
let account: string;
const storage = new Map<string, string>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  answers = [];
  stored = yes;
  stuck = false;
  account = "ada";
  storage.clear();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  expired.mockReset();
  request.mockReset().mockImplementation(async (url, options) => {
    if (url === "/api/activity/settings") {
      if (options?.method === "PUT") {
        if (stuck) throw new TypeError("Failed to fetch");
        stored = JSON.parse(`${options.body}`);
      }
      return stored === 404
        ? Response.json({ error: "Unknown endpoint." }, { status: 404 })
        : Response.json(stored);
    }
    const status = options?.method === "POST" ? (answers.shift() ?? 200) : 200;
    if (status === "offline") throw new TypeError("Failed to fetch");
    if (typeof status === "object")
      return Response.json(
        { error: "Too much." },
        { status: 429, headers: { "Retry-After": status.retryAfter } },
      );
    return Response.json({ skipped: 0 }, { status });
  });
  vi.stubGlobal("fetch", request);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function opened() {
  const log = activityLog(client("code", expired), account);
  await log.read();
  return log;
}

const calls = (method: string) =>
  request.mock.calls.filter(([, options]) => options?.method === method);
const batches = (): Sent[] =>
  calls("POST").map(([, options]) => JSON.parse(`${options?.body}`));

test("sends a minute of use as one batch and counts the same button in a row once", async () => {
  const log = await opened();
  log.record(flip);
  vi.advanceTimersByTime(10_000);
  log.record(flip);
  log.record(settings);
  log.record(flip);
  await vi.advanceTimersByTimeAsync(MINUTE - 10_001);
  expect(batches()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(batches()).toEqual([
    {
      batch: expect.stringMatching(/^[0-9a-f-]{36}$/),
      app: "web",
      sent: 1_800_000_060,
      entries: [
        { time: 1_800_000_000, ...flip, count: 2 },
        { time: 1_800_000_010, ...settings },
        { time: 1_800_000_010, ...flip, count: 1 },
      ],
    },
  ]);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(batches()).toHaveLength(1);
});

test("records nothing without a yes", async () => {
  for (const answer of [null, no, 404] as const) {
    stored = answer;
    const log = await opened();
    expect(log.current()).toEqual(answer === 404 ? undefined : answer);
    log.record(flip);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
  }
  const unread = activityLog(client("code", expired), account);
  unread.record(flip);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(batches()).toEqual([]);
});

test("records from the yes on", async () => {
  stored = null;
  const log = await opened();
  log.record(settings);
  const heard = vi.fn();
  log.subscribe(heard);
  await log.change(yes);
  expect(heard).toHaveBeenCalledOnce();
  expect(log.current()).toEqual(yes);
  log.record(flip);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(batches()[0]?.entries).toEqual([
    { time: 1_800_000_000, ...flip, count: 1 },
  ]);
});

const topicsOff: ActivityAnswer = { log: "yes", topics: false, text: 1 };

test("less sharing that the server cannot store is sent every minute, and nothing is recorded until then", async () => {
  for (const [next, name] of [
    [no, "bea"],
    [topicsOff, "cy"],
  ] as const) {
    account = name;
    stored = yes;
    request.mockClear();
    const log = await opened();
    log.record(flip);
    stuck = true;
    await log.change(next);
    expect([log.current(), log.unsaved()]).toEqual([next, true]);
    log.record(flip);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(calls("PUT")).toHaveLength(4);
    expect([stored, batches()]).toEqual([yes, []]);
    stuck = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([stored, log.current(), log.unsaved()]).toEqual([next, next, false]);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(calls("PUT")).toHaveLength(5);
  }
});

test("a no that the server could not store goes out at the next visit, before anything is recorded", async () => {
  stuck = true;
  const first = await opened();
  await first.change(no);
  first.close();
  request.mockClear();
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(request).not.toHaveBeenCalled();

  const second = await opened();
  expect([second.current(), second.unsaved()]).toEqual([no, true]);
  second.record(flip);
  second.close();

  account = "ben";
  const other = await opened();
  expect([other.current(), other.unsaved()]).toEqual([yes, false]);
  other.close();

  account = "ada";
  stuck = false;
  const third = await opened();
  expect([stored, third.current(), third.unsaved()]).toEqual([no, no, false]);
  expect(batches()).toEqual([]);
  stored = yes;
  expect((await opened()).current()).toEqual(yes);
});

test("a page that closes while a no is on its way sends it again at the next visit", async () => {
  const first = await opened();
  request.mockReturnValueOnce(new Promise(() => {}));
  void first.change(no);
  await vi.advanceTimersByTimeAsync(1000);
  first.close();
  expect(stored).toEqual(yes);

  // Any answer but 200 means that the old one still holds.
  request
    .mockResolvedValueOnce(Response.json(yes))
    .mockResolvedValueOnce(Response.json({ error: "Full." }, { status: 507 }));
  const second = await opened();
  expect([second.current(), second.unsaved()]).toEqual([no, true]);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect([stored, second.current(), second.unsaved()]).toEqual([no, no, false]);
});

test("a first look that fails is repeated every minute and still sends what was taken back", async () => {
  for (const [next, name] of [
    [no, "bea"],
    [topicsOff, "cy"],
  ] as const) {
    account = name;
    stored = yes;
    stuck = true;
    const first = await opened();
    await first.change(next);
    first.close();

    request.mockClear();
    request.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const log = await opened();
    expect([log.current(), log.unsaved()]).toEqual([next, true]);
    log.record(flip);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(calls("PUT")).toHaveLength(2);
    stuck = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([stored, log.current(), log.unsaved()]).toEqual([next, next, false]);
    expect(batches()).toEqual([]);
    log.close();
  }

  account = "ada";
  stored = yes;
  request.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const log = await opened();
  expect([log.current(), log.unsaved()]).toEqual([undefined, false]);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(log.current()).toEqual(yes);
});

test("a server without a log is asked only once", async () => {
  stored = 404;
  await opened();
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(request).toHaveBeenCalledOnce();
});

test("topics that are taken back late do not turn a no from another device into a yes", async () => {
  const log = await opened();
  stuck = true;
  await log.change(topicsOff);
  stuck = false;
  stored = no;
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect([stored, log.current()]).toEqual([no, no]);
});

test("a yes replaces a no that the server could not store, but only once it is stored", async () => {
  const log = await opened();
  stuck = true;
  await log.change(no);
  await expect(log.change(topicsOff)).rejects.toThrow(
    "Could not reach Zobrist. Try again.",
  );
  expect([log.current(), log.unsaved()]).toEqual([no, true]);
  stuck = false;
  await log.change(topicsOff);
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect([stored, log.current(), log.unsaved()]).toEqual([
    topicsOff,
    topicsOff,
    false,
  ]);
});

test("a second tab records nothing while the no of the first one is on its way", async () => {
  const first = await opened();
  const second = await opened();
  second.record(flip);
  stuck = true;
  await first.change(no);
  second.record(settings);
  await vi.advanceTimersByTimeAsync(MINUTE);
  second.leave();
  expect(batches()).toEqual([]);
});

test("a second tab that changes only the topics keeps the no that the first one could not store", async () => {
  for (const [before, after] of [
    [yes, topicsOff],
    [topicsOff, yes],
  ] as const) {
    stored = before;
    const first = await opened();
    const second = await opened();
    stuck = true;
    await first.change(no);
    await second.change(after);
    expect([second.current(), second.unsaved()]).toEqual([no, true]);
    stuck = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([stored, second.current(), second.unsaved()]).toEqual([
      no,
      no,
      false,
    ]);
    first.close();
    second.close();
  }
});

test("a no from a second tab stays while the first one takes the topics back", async () => {
  const first = await opened();
  const second = await opened();
  request.mockImplementationOnce(async () => {
    stuck = true;
    await second.change(no);
    second.close();
    stuck = false;
    return Response.json(yes);
  });
  await first.change(topicsOff);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect([stored, first.current(), first.unsaved()]).toEqual([no, no, false]);
});

test("without storage a no still holds until the page is closed", async () => {
  vi.stubGlobal("window", {});
  const log = await opened();
  stuck = true;
  await log.change(no);
  expect([log.current(), log.unsaved()]).toEqual([no, true]);
  stuck = false;
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect([stored, log.unsaved()]).toEqual([no, false]);
});

test("a no right after a yes wins", async () => {
  stored = null;
  const log = await opened();
  await Promise.all([log.change(yes), log.change(no)]);
  expect(stored).toEqual(no);
  expect(log.current()).toEqual(no);
});

test("sends the same batch again after a minute, or when the server wants it", async () => {
  for (const [status, delay] of [
    ["offline", MINUTE],
    [500, MINUTE],
    [502, MINUTE],
    [{ retryAfter: "90" }, 1.5 * MINUTE],
    [{ retryAfter: "3600" }, 60 * MINUTE],
    [429, 60 * MINUTE],
  ] as const) {
    request.mockClear();
    answers = [status];
    const log = await opened();
    log.record(flip);
    await vi.advanceTimersByTimeAsync(MINUTE);
    log.record(settings);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(batches()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const [first, second] = batches();
    expect(second).toEqual({
      ...first,
      sent: (first?.sent ?? 0) + delay / 1000,
    });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(batches()[2]?.entries).toEqual([expect.objectContaining(settings)]);
  }
});

test("a click while a batch is on its way does not shorten the wait", async () => {
  const log = await opened();
  log.record(flip);
  let refuse = () => {};
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      refuse = () => resolve(Response.json({}, { status: 429 }));
    }),
  );
  await vi.advanceTimersByTimeAsync(MINUTE);
  log.record(settings);
  refuse();
  await vi.advanceTimersByTimeAsync(59 * MINUTE);
  expect(batches()).toHaveLength(1);
});

test("drops a batch that the server refuses for good and goes on", async () => {
  for (const status of [400, 413, 422]) {
    request.mockClear();
    answers = [status];
    const log = await opened();
    log.record(flip);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(batches()).toHaveLength(1);
    log.record(settings);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(batches()[1]?.entries).toEqual([expect.objectContaining(settings)]);
  }
});

test("stops when the session, the yes or the log of the server is gone", async () => {
  for (const [status, now, shown] of [
    [401, yes, yes],
    [403, no, no],
    [404, 404, undefined],
  ] as const) {
    request.mockClear();
    const log = await opened();
    log.record(flip);
    answers = [status];
    stored = now;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(log.current()).toEqual(shown);
    log.record(settings);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(batches()).toHaveLength(1);
    stored = yes;
  }
  expect(expired).toHaveBeenCalledOnce();
});

test("deletes what is recorded and what still waits, and then goes on", async () => {
  const log = await opened();
  log.record(flip);
  await log.forget();
  expect(calls("DELETE").map(([url]) => url)).toEqual(["/api/activity"]);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(batches()).toEqual([]);
  log.record(settings);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(batches()[0]?.entries).toEqual([expect.objectContaining(settings)]);
});

test("the deletion waits for a batch on its way, which would stay otherwise", async () => {
  const log = await opened();
  log.record(flip);
  let answer = () => {};
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = () => resolve(Response.json({ skipped: 0 }));
    }),
  );
  await vi.advanceTimersByTimeAsync(MINUTE);
  const deletion = log.forget();
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls("DELETE")).toEqual([]);
  answer();
  await deletion;
  expect(calls("DELETE")).toHaveLength(1);
});

test("the last batch leaves with the page and is not sent twice when the page comes back", async () => {
  const log = await opened();
  log.leave();
  log.record(flip);
  log.leave();
  expect(calls("POST")[0]?.[1]).toMatchObject({ keepalive: true });
  expect(batches()[0]?.entries).toEqual([expect.objectContaining(flip)]);
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(batches()).toHaveLength(1);
  log.record(settings);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(batches()[1]?.entries).toEqual([expect.objectContaining(settings)]);
  expect(calls("POST")[1]?.[1]).toMatchObject({ keepalive: false });
});

test("a page that goes does not send a batch early that has to wait", async () => {
  answers = [{ retryAfter: "3600" }];
  const log = await opened();
  log.record(flip);
  await vi.advanceTimersByTimeAsync(MINUTE);
  log.record(settings);
  log.leave();
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(batches()).toHaveLength(1);
});

test("a session that ends takes its entries along", async () => {
  const log = await opened();
  log.record(flip);
  log.close();
  log.record(flip);
  const late = activityLog(client("code", expired), account);
  const reading = late.read();
  late.close();
  await reading;
  late.record(flip);
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(batches()).toEqual([]);
});

test("keeps the newest 1,000 entries, and a full batch stays within 64 KiB", async () => {
  answers = ["offline"];
  const log = await opened();
  for (let index = 0; index < 1100; index++) {
    log.record(settings);
    vi.setSystemTime(Date.now() + 1);
  }
  const first = Date.now();
  await vi.advanceTimersByTimeAsync(3 * MINUTE);
  const sent = batches();
  expect(sent.map(({ entries }) => entries.length)).toEqual([500, 500, 500]);
  expect(sent[1]?.batch).toBe(sent[0]?.batch);
  expect(first).toBeGreaterThan(1_800_000_001_000);
  for (const batch of sent)
    expect(JSON.stringify(batch).length).toBeLessThan(64 * 1024);
});
