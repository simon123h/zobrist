import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { MenuEntries } from "../../controls/Menu";

const ask = vi.hoisted(() => vi.fn());
vi.mock("../../ipc", () => ({ ask }));
const toolbar = vi.hoisted(() => vi.fn());
vi.mock("../../controls/ToolbarButton", () => ({ ToolbarButton: toolbar }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.resetModules();
  vi.unstubAllGlobals();
});

// One profile's local storage. Importing the engines again is the next start of the app.
function profile(saved: Record<string, string> = {}) {
  const items = new Map(Object.entries(saved));
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value);
      },
      removeItem: (key: string) => {
        items.delete(key);
      },
    },
  });
  return {
    saved: () => Object.fromEntries(items),
    async start() {
      vi.resetModules();
      const { EnginesPage, EngineTools } = await import("./EnginesPage");
      return {
        ...(await import("./LichessCloud")),
        cloudRows() {
          const page = renderToStaticMarkup(createElement(EnginesPage));
          return page.slice(page.indexOf("Cloud engines"));
        },
        switchedOn(name: string) {
          const page = renderToStaticMarkup(createElement(EnginesPage));
          const control = page.match(
            new RegExp(`<input[^>]*aria-label="Use ${name}"[^>]*>`),
          )?.[0];
          if (!control) throw new Error(`No switch for ${name}`);
          return control.includes('checked=""');
        },
        // The cloud entries of the board's engine menu, with a star on the default.
        picker() {
          renderToStaticMarkup(
            createElement(EngineTools, {
              targets: [],
              add: vi.fn(),
              close: vi.fn(),
              showPage: vi.fn(),
            }),
          );
          const entries: MenuEntries = toolbar.mock.lastCall?.[0].entries;
          const names = entries.map((entry) =>
            "separator" in entry
              ? `-${entry.separator}-`
              : "shortcut" in entry && entry.shortcut === "Default"
                ? `${entry.name}*`
                : entry.name,
          );
          return names.slice(0, Math.max(0, names.indexOf("-local-")));
        },
      };
    },
  };
}

test("a fresh profile offers both cloud engines, neither as the default, and sends nothing", async () => {
  const fresh = profile();
  const engines = await fresh.start();
  const rows = engines.cloudRows();
  expect(rows).toContain("<strong>Lichess Engine</strong>");
  expect(rows).toContain("<strong>ChessDB</strong>");
  expect(rows.indexOf("<strong>Lichess Engine</strong>")).toBeLessThan(
    rows.indexOf("<strong>ChessDB</strong>"),
  );
  expect(rows).toContain(
    "When running, automatically sends each position to ChessDB for stored analysis.",
  );
  expect(rows).toContain('aria-label="About ChessDB"');
  expect(rows).toContain(
    "It never asks ChessDB to analyse or learn a position.",
  );
  expect(rows).not.toContain("Make default");
  expect(rows.match(/role="switch"/g)).toHaveLength(2);
  expect(engines.switchedOn("Lichess Engine")).toBe(true);
  expect(engines.switchedOn("ChessDB")).toBe(true);
  expect(rows).not.toContain(">Default</span>");
  expect(engines.picker()).toEqual(["Lichess Engine", "ChessDB"]);
  expect(fresh.saved()).toEqual({});
  expect(ask).not.toHaveBeenCalled();
});

test("an engine that is off keeps its row and stays out of the menu after a restart until it is on again", async () => {
  const kept = profile();
  const first = await kept.start();
  first.removeCloud("ChessDB");
  first.removeCloud("ChessDB");
  expect(kept.saved()).toEqual({ "zobrist.removedCloudEngines": "ChessDB" });
  expect(first.picker()).toEqual(["Lichess Engine"]);

  const second = await kept.start();
  expect(second.picker()).toEqual(["Lichess Engine"]);
  const rows = second.cloudRows();
  expect(rows).toContain("<strong>Lichess Engine</strong>");
  expect(rows).toContain("<strong>ChessDB</strong>");
  expect(second.switchedOn("Lichess Engine")).toBe(true);
  expect(second.switchedOn("ChessDB")).toBe(false);

  second.restoreCloud("ChessDB");
  expect(kept.saved()).toEqual({});
  expect(second.picker()).toEqual(["Lichess Engine", "ChessDB"]);
  expect(second.switchedOn("ChessDB")).toBe(true);
  expect((await kept.start()).picker()).toEqual(["Lichess Engine", "ChessDB"]);
  expect(ask).not.toHaveBeenCalled();
});

test("both cloud engines can be off and come back one by one", async () => {
  const kept = profile();
  const engines = await kept.start();
  engines.removeCloud("Lichess");
  engines.removeCloud("ChessDB");
  expect(engines.picker()).toEqual([]);
  expect(kept.saved()).toEqual({
    "zobrist.removedCloudEngines": "Lichess,ChessDB",
  });

  const restored = await kept.start();
  expect(restored.switchedOn("Lichess Engine")).toBe(false);
  expect(restored.switchedOn("ChessDB")).toBe(false);
  restored.restoreCloud("Lichess");
  expect(restored.picker()).toEqual(["Lichess Engine"]);
  expect(ask).not.toHaveBeenCalled();
});

test("a cloud default saved by an earlier version and unknown names count for nothing", async () => {
  for (const saved of [
    { "zobrist.lichessCloudDefault": "true" },
    { "zobrist.cloudDefault": "Lichess" },
    { "zobrist.cloudDefault": "ChessDB" },
    { "zobrist.removedCloudEngines": "Elsewhere,," },
  ]) {
    const engines = await profile(saved).start();
    expect(engines.picker()).toEqual(["Lichess Engine", "ChessDB"]);
    expect(engines.cloudRows()).not.toContain(">Default</span>");
  }
});

test("each provider waits only for itself and names itself when the app cannot answer", async () => {
  vi.useFakeTimers();
  const { lookupPosition } = await import("./LichessCloud");
  const lichess = vi.fn();
  const chessdb = vi.fn();
  let respond!: (answer: unknown) => void;
  ask
    .mockReturnValueOnce(
      new Promise((resolve) => {
        respond = resolve;
      }),
    )
    .mockRejectedValueOnce(Error("timeout"));
  lookupPosition("Lichess", 7, 1, lichess);
  await vi.advanceTimersByTimeAsync(400);
  lookupPosition("ChessDB", 7, 1, chessdb);
  await vi.advanceTimersByTimeAsync(400);
  expect(ask).toHaveBeenLastCalledWith({
    type: "LookupCloud",
    game: 7,
    revision: 1,
    provider: "ChessDB",
  });
  expect(chessdb).toHaveBeenCalledExactlyOnceWith({
    type: "Refused",
    reason: "ChessDB is unavailable. Try again later.",
  });
  expect(lichess).not.toHaveBeenCalled();
  respond({ answer: { type: "Missing" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(lichess).toHaveBeenCalledExactlyOnceWith({ type: "Missing" });
  expect(ask).toHaveBeenCalledTimes(2);
});

test("changing the provider on one position discards the first provider's late answer", async () => {
  vi.useFakeTimers();
  const { lookupPosition } = await import("./LichessCloud");
  const show = vi.fn();
  let respond!: (answer: unknown) => void;
  ask
    .mockReturnValueOnce(
      new Promise((resolve) => {
        respond = resolve;
      }),
    )
    .mockResolvedValueOnce({ answer: { type: "Missing" } });
  const leaveLichess = lookupPosition("Lichess", 7, 1, show);
  await vi.advanceTimersByTimeAsync(400);
  leaveLichess();
  lookupPosition("ChessDB", 7, 1, show);
  await vi.advanceTimersByTimeAsync(400);
  expect(show).toHaveBeenCalledExactlyOnceWith({ type: "Missing" });
  respond({ answer: { type: "Evaluated", depth: 32, lines: [] } });
  await vi.advanceTimersByTimeAsync(60000);
  expect(show).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledTimes(2);
});

test("only the latest stable revision is sent and disabling discards delayed results", async () => {
  vi.useFakeTimers();
  const { lookupPosition } = await import("./LichessCloud");
  const show = vi.fn();
  let respond!: (answer: unknown) => void;
  const reply = new Promise((resolve) => {
    respond = resolve;
  });
  ask
    .mockReturnValueOnce(reply)
    .mockResolvedValue({ answer: { type: "Missing" } });
  const first = lookupPosition("Lichess", 7, 1, show);
  await vi.advanceTimersByTimeAsync(300);
  first();
  const second = lookupPosition("Lichess", 7, 2, show);
  await vi.advanceTimersByTimeAsync(399);
  expect(ask).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(ask).toHaveBeenCalledExactlyOnceWith({
    type: "LookupCloud",
    game: 7,
    revision: 2,
    provider: "Lichess",
  });
  second();
  const third = lookupPosition("Lichess", 7, 3, show);
  await vi.advanceTimersByTimeAsync(900);
  expect(ask).toHaveBeenCalledTimes(1);
  third();
  lookupPosition("Lichess", 7, 4, show);
  respond({ answer: { type: "Evaluated", depth: 32, lines: [] } });
  await vi.advanceTimersByTimeAsync(1999);
  expect(show).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(100);
  expect(ask).toHaveBeenLastCalledWith({
    type: "LookupCloud",
    game: 7,
    revision: 4,
    provider: "Lichess",
  });
  expect(show).toHaveBeenCalledExactlyOnceWith({ type: "Missing" });
  await vi.advanceTimersByTimeAsync(60000);
  expect(ask).toHaveBeenCalledTimes(2);
});

test("disabling a queued position prevents its transmission", async () => {
  vi.useFakeTimers();
  const { lookupPosition } = await import("./LichessCloud");
  const show = vi.fn();
  ask.mockResolvedValue({ answer: { type: "Missing" } });
  lookupPosition("Lichess", 7, 1, show);
  await vi.advanceTimersByTimeAsync(400);
  const cancel = lookupPosition("Lichess", 7, 2, show);
  await vi.advanceTimersByTimeAsync(500);
  cancel();
  await vi.advanceTimersByTimeAsync(5000);
  expect(ask).toHaveBeenCalledExactlyOnceWith({
    type: "LookupCloud",
    game: 7,
    revision: 1,
    provider: "Lichess",
  });
});

test("unavailable and paused cloud answers do not trigger retries", async () => {
  vi.useFakeTimers();
  const { lookupPosition } = await import("./LichessCloud");
  const show = vi.fn();
  const paused = {
    type: "Refused",
    reason: "Lichess has paused requests. Wait at least a minute.",
  };
  ask
    .mockRejectedValueOnce(Error("timeout"))
    .mockResolvedValueOnce({ answer: paused });
  lookupPosition("Lichess", 7, 1, show);
  await vi.advanceTimersByTimeAsync(12000);
  expect(show).toHaveBeenCalledExactlyOnceWith({
    type: "Refused",
    reason: "Lichess Cloud is unavailable. Try again later.",
  });
  lookupPosition("Lichess", 7, 2, show);
  await vi.advanceTimersByTimeAsync(120000);
  expect(show).toHaveBeenLastCalledWith(paused);
  expect(ask).toHaveBeenCalledTimes(2);
});
