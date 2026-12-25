import { afterEach, expect, test, vi } from "vitest";
import { keepSentGame, takeSentGame } from "./sentGame";

function openTab(address: string) {
  const { pathname, search, hash } = new URL(address);
  const stored = new Map<string, string>();
  const replaceState = vi.fn();
  vi.stubGlobal("window", {
    location: { pathname, search, hash },
    history: { replaceState },
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  return replaceState;
}

afterEach(() => vi.unstubAllGlobals());

test("a game behind the # of the address waits in the tab and opens once", () => {
  const replaceState = openTab(
    "https://zobrist.app/?login=1#title=Ada%20vs%20Bo%20%26%20Co&pgn=%5BWhite%20%22Ada%22%5D%0A%0A1.%20e4%20e5%202.%20Nf3%2B%20*",
  );
  keepSentGame();
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/?login=1");
  expect(takeSentGame()).toEqual({
    title: "Ada vs Bo & Co",
    pgn: '[White "Ada"]\n\n1. e4 e5 2. Nf3+ *',
  });
  expect(takeSentGame()).toBeUndefined();
});

test("signs that mean something in an address arrive as they were sent", () => {
  const draft = {
    title: "Müller & Søn vs 100 %",
    pgn: '[Event "A + B"]\r\n\r\n1. e4 c6 2. Bb5+ {a=b?} Kd8 3. Qh7# 1-0',
  };
  openTab(
    `https://zobrist.app/#title=${encodeURIComponent(draft.title)}&pgn=${encodeURIComponent(draft.pgn)}`,
  );
  keepSentGame();
  expect(takeSentGame()).toEqual(draft);
  openTab(`https://zobrist.app/#${new URLSearchParams(draft)}`);
  keepSentGame();
  expect(takeSentGame()).toEqual(draft);
});

test("an address without a game stays as it is", () => {
  for (const address of [
    "https://zobrist.app/",
    "https://zobrist.app/#board",
    "https://zobrist.app/#title=Ada&pgn=",
  ]) {
    const replaceState = openTab(address);
    keepSentGame();
    expect(replaceState).not.toHaveBeenCalled();
    expect(takeSentGame()).toBeUndefined();
  }
});

test("a game larger than 256 KiB is dropped, and the address is cleared all the same", () => {
  for (const [length, opens] of [
    [256 * 1024, true],
    [256 * 1024 + 1, false],
  ] as const) {
    const replaceState = openTab(
      `https://zobrist.app/#pgn=${"*".padStart(length, "x")}`,
    );
    keepSentGame();
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/");
    expect(!!takeSentGame()).toBe(opens);
  }
});

test("a tab without storage starts with an empty board", () => {
  openTab("https://zobrist.app/#pgn=1.%20e4%20*");
  Object.defineProperty(window, "sessionStorage", {
    get() {
      throw new Error("denied");
    },
  });
  expect(keepSentGame).not.toThrow();
  expect(takeSentGame()).toBeUndefined();
});
