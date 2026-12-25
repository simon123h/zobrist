import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BoardIdentity } from "../component";
import { changeEditor, hasDraft } from "../controls/Notation";
import type { DesktopRequest } from "../generated/DesktopRequest";
import { type Answers, answerWhileSignedIn } from "./answers";
import { type Analysis, ApiError, type Client } from "./api";
import { watchDrafts } from "./drafts";
import { type Games, openGames } from "./games";
import { invoke } from "./invoke";
import program from "./rust/zobrist_browser_bg.wasm?url&inline";
import {
  analysisId,
  analysisPath,
  type GameText,
  newAnalysisPath,
} from "./saving";
import { boardKeeper, type Shelf, type TabRecord } from "./session";

type Rust = typeof import("./rust/zobrist_browser");

// The browser fetches the program from the server. The test gives it the same file.
vi.mock("./rust/zobrist_browser", async (original) => {
  const rust = await original<Rust>();
  const file = await fetch(program);
  const module = await WebAssembly.compile(await file.arrayBuffer());
  return { ...rust, default: async () => rust.initSync({ module }) };
});

const id = "0123456789abcdef0123456789abcdef";
const otherId = "fedcba9876543210fedcba9876543210";
/** The PGN as the browser writes it, of moves alone or after two players as in "Ann-Bob". */
function pgn(short: string) {
  const [, white, black, moves] = /^(?:(\w+)-(\w+) ?)?(.*)$/.exec(short) ?? [];
  const players = white ? `[White "${white}"]\n[Black "${black}"]\n\n` : "";
  return `${players}${moves ? `${moves} ` : ""}*\n`;
}
const analysis = (version: number, short: string, name = id): Analysis => ({
  id: name,
  title: "Carlsen notes",
  version,
  pgn: pgn(short),
});
const fresh = (short: string): GameText => ({
  pgn: pgn(short),
  place: /\. /.test(short) ? [0] : [],
  held: null,
  copyOf: null,
});

function play(games: Games, game: number, from: string, to: string) {
  games.answers.PlayMove({
    type: "PlayMove",
    game,
    from,
    to,
    promotion: null,
  });
}

/** The storage of one browser. */
function browser() {
  const records = new Map<string, TabRecord>();
  /** What a tab still does before its lock goes. */
  const last = new Map<string, () => void>();
  const full = new Set<string>();
  const living = new Set<string>();
  const heard = new Map<string, (owner: string | null) => void>();
  return {
    records,
    last,
    /** The next write of these tabs fails. */
    full,
    /** Opens a tab. The browser keeps its name over a reload. */
    async page(name: string, broken = false) {
      const games = await openGames(vi.fn());
      living.add(name);
      const shelf: Shelf = {
        tab: async () => name,
        async claim(tab) {
          last.get(tab)?.();
          if (living.has(tab)) return false;
          living.add(tab);
          return true;
        },
        async records() {
          if (broken) throw new Error("No storage.");
          return structuredClone([...records.values()]);
        },
        async put(record, replaced) {
          if (full.delete(name)) throw new Error("No room.");
          records.set(record.tab, structuredClone(record));
          for (const tab of replaced) records.delete(tab);
        },
        async remove(tabs) {
          for (const tab of tabs) records.delete(tab);
        },
        announce(owner) {
          for (const [tab, hear] of heard) if (tab !== name) hear(owner);
        },
        hear: (listener) => heard.set(name, listener),
      };
      return {
        games,
        keeper: boardKeeper(games, shelf),
        close: () => living.delete(name),
      };
    },
  };
}

const analyses = vi.fn<Client["analysis"]>();
const save = vi.fn<Client["save"]>();
const api = { analysis: analyses, save } as Partial<Client> as Client;

/** An analysis that the server sends when the test says so. */
function later() {
  let resolve = (_: Analysis) => {};
  const promise = new Promise<Analysis>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

let signOut = () => {};
function signIn(answers: Answers) {
  signOut();
  signOut = answerWhileSignedIn(answers);
}
const ask = (request: DesktopRequest) => invoke("answer", { request });
const restore = () => ask({ type: "RestoreBoards" });
const checkpoint = (boards: number[], selected: number | null) =>
  ask({ type: "CheckpointBoards", boards, selected });

class Field {
  blur = vi.fn();
  value = "";
}

const { view: Notation } = watchDrafts({
  beside: {
    view: () => null,
    hasDraft,
    tile: {
      name: "Notation",
      limit: 1,
      minimum: { width: 1, height: 1 },
      zone: "Notation",
    },
  },
}).beside;

/** Writes a comment after the first move in the notation of this board, without Enter. */
function writeComment(board: object, game: number, text: string) {
  renderToStaticMarkup(
    createElement(BoardIdentity, {
      value: board,
      children: createElement(Notation, {
        game: { id: game } as never,
        app: {} as never,
        focused: false,
      }),
    }),
  );
  changeEditor(board, {
    draft: {
      place: [0],
      side: "after",
      label: "after 1. e4",
      texts: [],
      index: 0,
      editRevision: 0,
      text: { current: text },
    },
  });
}

/** A page that the player leaves. Tells whether the browser would ask first. */
function leaving(keeper: Awaited<ReturnType<typeof boardKeeper>>) {
  const page = new EventTarget();
  keeper.watch(page as Window);
  return () =>
    !page.dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

beforeEach(() => {
  vi.stubGlobal("HTMLElement", Field);
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => {
  signOut();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

test("a path names an analysis by its ID, whatever its title contains", () => {
  const path = analysisPath({ id, title: "Round 1/2 \\ draw" });
  expect(path).toBe(`/${id}/Round 1∕2 ∕ draw.pgn`);
  expect(analysisId(path)).toBe(id);
  expect(analysisId(newAnalysisPath)).toBeUndefined();
});

test("the frame learns that no link waits when it asks for a sent game", async () => {
  const { page } = browser();
  const { keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  expect(await ask({ type: "TakeGameLink" })).toEqual({
    type: "TakeGameLink",
    link: null,
  });
});

test("a reload brings back every open game in its order, without asking the server", async () => {
  const { page } = browser();
  const first = await page("one");
  signIn(await first.keeper.signIn(api, "ann"));
  expect(await restore()).toEqual({
    type: "RestoreBoards",
    boards: [],
    selected: null,
  });
  first.games.open(fresh("Ann-Bob 1. e4"));
  first.games.open(fresh("Cid-Dan 1. d4"));
  first.games.open({
    pgn: pgn("Eve-Fay 1. c4 c5"),
    place: [0, 0],
    held: analysis(4, "Eve-Fay 1. c4"),
    copyOf: null,
  });
  await checkpoint([3, 1, 2], 1);
  first.close();

  const second = await page("one");
  signIn(await second.keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject({
    boards: [
      { game: 1, picture: { place: [0, 0], unsaved: true } },
      { game: 2, picture: { place: [0] } },
      { game: 3 },
    ],
    selected: 2,
  });
  expect(second.games.text(1)).toEqual({
    pgn: pgn("Eve-Fay 1. c4 c5"),
    place: [0, 0],
    held: analysis(4, "Eve-Fay 1. c4"),
    copyOf: null,
  });
  expect(second.games.text(2)?.pgn).toBe(pgn("Ann-Bob 1. e4"));
  expect(analyses).not.toHaveBeenCalled();
});

test("a game that arrives with the sign-in lies in front of the kept ones and stays there", async () => {
  const { page } = browser();
  const first = await page("one");
  signIn(await first.keeper.signIn(api, "ann"));
  first.games.open(fresh("Ann-Bob 1. e4"));
  first.games.open(fresh("Cid-Dan 1. d4"));
  await checkpoint([1, 2], 1);
  first.close();

  const second = await page("one");
  const answers = await second.keeper.signIn(api, "ann");
  const { opened } = await second.games.answers.OpenPgnText({
    type: "OpenPgnText",
    text: pgn("Eve-Fay 1. c4"),
  });
  await second.keeper.select(opened?.game ?? 0);
  signIn(answers);
  const inFront = {
    boards: [
      { game: 1, picture: { unsaved: true } },
      { game: 2, picture: { unsaved: true } },
      { game: 3, picture: { unsaved: false } },
    ],
    selected: 3,
  };
  expect(await restore()).toMatchObject(inFront);
  second.close();

  // A reload before the player does anything.
  const third = await page("one");
  signIn(await third.keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject(inFront);
  expect(third.games.text(3)?.pgn).toBe(pgn("Eve-Fay 1. c4"));
});

test("leaving takes the comment that is still being typed", async () => {
  const { page, records } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  games.open(fresh("1. e4"));
  const field = new Field();
  field.blur.mockImplementation(() =>
    games.answers.SetComment({
      type: "SetComment",
      game: 1,
      text: "Best by test",
    }),
  );
  vi.stubGlobal("document", { activeElement: field });
  await keeper.leave(api);
  expect(records.get("one")).toMatchObject({
    owner: "ann",
    boards: [{ pgn: pgn("1. e4 {Best by test}") }],
  });
});

test("a comment that is still open in the notation of a hidden board outlasts the session and the page", async () => {
  const board = {};
  const { page, records } = browser();
  const { games, keeper } = await page("one");
  const window = new EventTarget();
  keeper.watch(window as Window);
  await keeper.signIn(api, "ann");
  const { game } = games.open(fresh("1. e4"));
  writeComment(board, game, "Best by test");
  await keeper.leave(api);
  expect(games.text(game)?.pgn).toBe("1. e4 {Best by test} *\n");

  await keeper.signIn(api, "ann");
  const second = games.open({
    ...fresh("1. d4"),
    held: analysis(1, "1. d4"),
  }).game;
  games.answers.CloseGame({ type: "CloseGame", game });
  writeComment(board, second, "Solid");
  const closing = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(closing);
  expect(closing.defaultPrevented).toBe(true);
  // The player can stay, so the comment is still open.
  expect(games.text(second)?.pgn).toBe(pgn("1. d4"));
  expect(hasDraft(board, true)).toBe(true);
  expect(games.numbers()).toEqual([second]);
  await vi.waitFor(() =>
    expect(records.get("one")?.boards[0]?.pgn).toBe("1. d4 {Solid} *\n"),
  );
});

test("the same account finds its games after the session, another one finds none", async () => {
  const { page, records } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  games.open(fresh("1. e4"));
  await checkpoint([1], 1);
  await keeper.leave(api);

  signIn(await keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject({ boards: [{ game: 1 }], selected: 1 });
  await keeper.leave(api);

  const bob = keeper.signIn(api, "bob");
  expect(games.numbers()).toEqual([]);
  const answers = await bob;
  // The page shows nothing of the account before this.
  expect([...records.values()]).toEqual([]);
  signIn(answers);
  expect(await restore()).toMatchObject({ boards: [], selected: null });
});

test("a new tab takes the games of closed tabs and leaves those of a living one", async () => {
  const { page, records } = browser();
  const pages = [
    { ...(await page("closed")), pgn: "1. e4" },
    { ...(await page("later")), pgn: "1. d4" },
    { ...(await page("living")), pgn: "1. c4" },
  ];
  for (const { games, keeper, pgn } of pages) {
    signIn(await keeper.signIn(api, "ann"));
    await restore();
    games.open(fresh(pgn));
    await checkpoint([1], 1);
  }
  pages[0]?.close();
  pages[1]?.close();
  const { games, keeper } = await page("new");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  const pgns = games.numbers().map((game) => games.text(game)?.pgn);
  expect(pgns.toSorted()).toEqual([pgn("1. d4"), pgn("1. e4")]);
  expect([...records.keys()].toSorted()).toEqual(["living", "new"]);
});

test("one analysis from two closed tabs opens once, and a change in the other tab stays", async () => {
  const { page, records } = browser();
  const held = analysis(2, "1. e4");
  const record = (tab: string, age: number, short: string): TabRecord => ({
    tab,
    owner: "ann",
    written: Date.now() - age,
    boards: [{ pgn: pgn(short), place: [], held, copyOf: null }],
    selected: 0,
  });
  records.set("a", record("a", 1, "1. e4 e5"));
  records.set("b", record("b", 2, "1. e4"));
  records.set("c", record("c", 3, "1. e4 c5"));
  const { games, keeper } = await page("new");
  signIn(await keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject({ selected: 1 });
  expect(games.numbers().map((game) => games.text(game))).toEqual([
    { pgn: pgn("1. e4 e5"), place: [], held, copyOf: null },
    { pgn: pgn("1. e4 c5"), place: [], held: null, copyOf: null },
  ]);
});

test("a game that cannot be reopened is told once and stays in the browser", async () => {
  const { page, records } = browser();
  records.set("one", {
    tab: "one",
    owner: "ann",
    written: Date.now() - 10 + 1,
    boards: [{ ...fresh(""), pgn: "damaged" }, fresh("1. e4")],
    selected: 1,
  });
  const { keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject({
    boards: [{ game: 1 }],
    selected: 1,
    warning: "1 game could not be reopened. The browser still keeps the text.",
  });
  expect(await restore()).not.toHaveProperty("warning");
  await checkpoint([1], 1);
  expect(records.get("one")?.boards.map(({ pgn }) => pgn)).toEqual([
    pgn("1. e4"),
    "damaged",
  ]);
});

test("without storage the player learns it and nothing is overwritten", async () => {
  const { page, records } = browser();
  const { keeper } = await page("one", true);
  signIn(await keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject({
    boards: [],
    warning:
      "This browser cannot keep your open games. Save them before you close the page.",
  });
  await expect(checkpoint([], null)).rejects.toThrow(
    "The browser did not give access to its storage.",
  );
  expect(records.size).toBe(0);
});

test("a new game becomes an analysis named after its players, and the next save updates it", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  games.open(fresh("Ann-Bob"));
  expect(await ask({ type: "SaveGame", game: 1 })).toEqual({
    type: "SaveGame",
    answer: { type: "Refusal", reason: "noFile", system: null },
  });
  save.mockResolvedValueOnce(analysis(1, "Ann-Bob"));
  const as = { type: "SaveGameAs", game: 1, path: newAnalysisPath } as const;
  expect(await ask(as)).toMatchObject({
    answer: {
      type: "Saved",
      picture: {
        file: { path: `/${id}/Carlsen notes.pgn`, number: 1 },
        unsaved: false,
      },
    },
  });
  expect(save).toHaveBeenLastCalledWith(
    { title: "Ann - Bob", pgn: pgn("Ann-Bob") },
    undefined,
  );
  play(games, 1, "e2", "e4");
  save.mockResolvedValueOnce(analysis(2, "Ann-Bob 1. e4"));
  await ask({ type: "SaveGame", game: 1 });
  expect(save).toHaveBeenLastCalledWith(
    { title: "Carlsen notes", pgn: pgn("Ann-Bob 1. e4") },
    analysis(1, "Ann-Bob"),
  );
});

test("the title of an analysis names one player too and follows the players until it is a name of its own", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  const sent = async (tags: string, title?: string) => {
    const held = title ? { ...analysis(1, "1. e4"), title } : null;
    const text = { ...fresh(""), pgn: `${tags}\n1. e4 *\n`, held };
    const { game } = games.open(text);
    save.mockResolvedValueOnce(analysis(2, "1. e4"));
    const type = title ? "SaveGame" : "SaveGameAs";
    await ask({ type, game, path: newAnalysisPath });
    return save.mock.lastCall?.[0].title;
  };
  const white = '[White "Ann"]\n';
  const black = '[Black "Bob"]\n';
  expect(await sent("")).toBe("New game");
  expect(await sent(white)).toBe("Ann - Black");
  expect(await sent(black)).toBe("White - Bob");
  expect(await sent(white, "New game")).toBe("Ann - Black");
  expect(await sent(white + black, "New game")).toBe("Ann - Bob");
  expect(await sent(white + black, "Ann - Black")).toBe("Ann - Bob");
  expect(await sent(white + black, "White - Bob")).toBe("Ann - Bob");
  expect(await sent(white + black, "My preparation")).toBe("My preparation");
});

test("saves run in turn, each with the version of the one before", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  games.open({ ...fresh("1. e4"), held: analysis(1, "") });
  const first = later();
  save.mockReturnValueOnce(first.promise);
  save.mockResolvedValueOnce(analysis(3, "1. e4 e5"));
  const one = ask({ type: "SaveGame", game: 1 });
  const two = ask({ type: "SaveGame", game: 1 });
  await Promise.resolve();
  expect(keeper.saving()).toBe(true);
  play(games, 1, "e7", "e5");
  expect(save).toHaveBeenCalledTimes(1);
  first.resolve(analysis(2, "1. e4"));
  // The move played during the first save is not saved with it.
  expect(await one).toMatchObject({ answer: { picture: { unsaved: true } } });
  expect(await two).toMatchObject({ answer: { picture: { unsaved: false } } });
  expect(save).toHaveBeenLastCalledWith(
    { title: "Carlsen notes", pgn: pgn("1. e4 e5") },
    analysis(2, "1. e4"),
  );
  expect(keeper.saving()).toBe(false);
});

test("a newer version is never overwritten, and the changes stay on the board", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  const text = { ...fresh("1. e4"), held: analysis(1, "") };
  games.open(text);
  save.mockRejectedValueOnce(new ApiError(409, "Newer."));
  expect(await ask({ type: "SaveGame", game: 1 })).toEqual({
    type: "SaveGame",
    answer: {
      type: "Refusal",
      reason: "fileChanged",
      system: "The website has a newer version of it.",
    },
  });
  expect(games.text(1)).toEqual(text);
  save.mockRejectedValueOnce(new ApiError(500, "Broken.", "0123456789AB"));
  expect(await ask({ type: "SaveGame", game: 1 })).toMatchObject({
    answer: {
      reason: "cannotWrite",
      system: "Broken. Reference 0123456789AB. You can save it as a new game.",
    },
  });
  save.mockResolvedValueOnce(analysis(1, "1. e4", otherId));
  await ask({ type: "SaveGameAs", game: 1, path: newAnalysisPath });
  expect(save).toHaveBeenLastCalledWith(
    { title: "Carlsen notes", pgn: pgn("1. e4") },
    undefined,
  );
  expect(games.text(1)?.held?.id).toBe(otherId);
});

test("a save that ends after the session still counts, but not for another account", async () => {
  const { page, records } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  games.open({ ...fresh("1. e4"), held: analysis(1, "") });
  const answer = later();
  save.mockReturnValueOnce(answer.promise);
  const saved = ask({ type: "SaveGame", game: 1 });
  await keeper.leave(api);
  expect(records.get("one")?.boards[0]?.held?.version).toBe(1);
  answer.resolve(analysis(2, "1. e4"));
  await saved;
  await vi.waitFor(() =>
    expect(records.get("one")?.boards[0]?.held?.version).toBe(2),
  );

  signIn(await keeper.signIn(api, "ann"));
  play(games, 1, "e7", "e5");
  const late = later();
  save.mockReturnValueOnce(late.promise);
  const lost = ask({ type: "SaveGame", game: 1 });
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  signIn(await keeper.signIn(api, "bob"));
  await restore();
  games.open(fresh("1. b3"));
  late.resolve(analysis(3, "1. e4 e5"));
  expect(await lost).toEqual({ type: "SaveGame", answer: null });
  expect(games.numbers().map((game) => games.text(game)?.pgn)).toEqual([
    pgn("1. b3"),
  ]);
  await checkpoint(games.numbers(), null);
  expect([...records.values()]).toMatchObject([
    { owner: "bob", boards: [{ pgn: pgn("1. b3"), held: null }] },
  ]);
});

test("an analysis opens once and starts without changes", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  // The browser writes the text a little differently than it was stored.
  analyses.mockResolvedValue({
    ...analysis(5, ""),
    pgn: "1.e4  *",
  });
  const open = {
    type: "OpenGame",
    path: `/${id}/Old title.pgn`,
    number: 1,
  } as const;
  const [first, second] = await Promise.all([ask(open), ask(open)]);
  expect(first).toMatchObject({
    answer: { type: "Game", game: 1, picture: { unsaved: false } },
  });
  expect(second).toEqual(first);
  expect(await ask(open)).toEqual(first);
  expect(analyses).toHaveBeenCalledTimes(2);
  expect(games.numbers()).toEqual([1]);

  analyses.mockRejectedValueOnce(new ApiError(404, "Analysis not found."));
  expect(await ask({ ...open, path: `/${otherId}/Gone.pgn` })).toMatchObject({
    answer: { type: "Refusal", reason: "noSuchGame" },
  });
});

test("an analysis that arrives after the session does not open", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  const answer = later();
  analyses.mockReturnValueOnce(answer.promise);
  const opening = ask({
    type: "OpenGame",
    path: `/${id}/Late.pgn`,
    number: 1,
  });
  await keeper.leave(api);
  answer.resolve(analysis(1, "1. e4"));
  await expect(opening).rejects.toThrow();
  expect(games.numbers()).toEqual([]);
});

test("closing the page warns about unsaved games until they are kept after the session", async () => {
  const { page: open } = browser();
  const { games, keeper } = await open("one");
  const page = new EventTarget();
  const stop = keeper.watch(page as Window);
  const warned = () =>
    !page.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  signIn(await keeper.signIn(api, "ann"));
  await restore();
  expect(warned()).toBe(false);
  games.open({ ...fresh("1. e4"), held: analysis(1, "1. e4") });
  expect(warned()).toBe(false);
  games.open(fresh("1. d4"));
  expect(keeper.unsaved()).toBe(1);
  expect(warned()).toBe(true);
  await keeper.leave(api);
  expect(warned()).toBe(false);
  stop();
});

test("signing out removes the games from the browser, also those of another open tab", async () => {
  const { page, records } = browser();
  const one = await page("one");
  const two = await page("two");
  const closing = new EventTarget();
  const stop = two.keeper.watch(closing as Window);
  for (const { games, keeper } of [one, two]) {
    signIn(await keeper.signIn(api, "ann"));
    games.open(fresh("1. e4"));
    await checkpoint([1], 1);
  }
  expect([...records.keys()]).toEqual(["one", "two"]);
  // A record that is still on its way must not come after the end.
  const late = one.keeper.leave(api);
  await one.keeper.signOut();
  await late;
  expect(one.games.numbers()).toEqual([]);
  await two.keeper.leave(api);
  await vi.waitFor(() => expect(records.size).toBe(0));
  // The other tab still has its game, but only as long as it is open.
  expect(
    closing.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  ).toBe(false);
  signIn(await two.keeper.signIn(api, "ann"));
  // The end of an older session changes nothing.
  await two.keeper.leave({ ...api });
  expect(await restore()).toMatchObject({ boards: [{ game: 1 }] });
  expect([...records.keys()]).toEqual(["two"]);
  stop();
});

test("another account in a second tab deletes the games of the first for good", async () => {
  const { page, records } = browser();
  const one = await page("one");
  signIn(await one.keeper.signIn(api, "ann"));
  one.games.open(fresh("1. e4"));
  await checkpoint([1], 1);
  const two = await page("two");
  signIn(await two.keeper.signIn(api, "bob"));
  expect(records.size).toBe(0);
  await one.keeper.leave(api);
  expect(records.size).toBe(0);
});

test("the browser gives up games after 30 days, but not those of a player who came back", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T12:00:00Z") });
  try {
    const { page, records } = browser();
    const first = await page("one");
    signIn(await first.keeper.signIn(api, "ann"));
    first.games.open(fresh("1. e4"));
    await checkpoint([1], 1);
    first.close();
    vi.setSystemTime(new Date("2027-01-31T11:00:00Z"));
    const second = await page("one");
    signIn(await second.keeper.signIn(api, "ann"));
    expect(second.games.numbers()).toEqual([1]);
    second.close();
    vi.setSystemTime(new Date("2027-03-02T10:00:00Z"));
    await page("one");
    await Promise.resolve();
    expect(records.size).toBe(1);
    // The page needs no sign-in to give them up.
    vi.setSystemTime(new Date("2027-03-02T12:00:00Z"));
    await page("one");
    await vi.waitFor(() => expect(records.size).toBe(0));
  } finally {
    vi.useRealTimers();
  }
});

test("saving everything stops at the first game that the server refuses", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  games.open({ ...fresh("1. c4"), held: analysis(1, "1. c4") });
  games.open(fresh("Ann-Bob"));
  games.open({ ...fresh("Cid-Dan"), held: analysis(1, "", otherId) });
  save.mockResolvedValueOnce(analysis(1, "Ann-Bob"));
  save.mockRejectedValueOnce(new ApiError(409, "Newer."));
  expect(keeper.unsaved()).toBe(2);
  expect(await keeper.saveAll()).toBe(
    "Cid - Dan was not saved. The file changed since this game was opened. Save it as a new game. The website has a newer version of it.",
  );
  expect(save).toHaveBeenCalledTimes(2);
  expect(keeper.unsaved()).toBe(1);
  save.mockResolvedValueOnce(analysis(2, "Cid-Dan", otherId));
  expect(await keeper.saveAll()).toBeUndefined();
  expect(keeper.unsaved()).toBe(0);
  await keeper.leave(api);
  expect(await keeper.saveAll()).toBe("Your session has ended.");
});

test("a comment that PGN cannot store is told after the session, a reload and in the field", async () => {
  const told = {
    warning: "This comment could not be added to its game: “Better is {5. d4}”",
  };
  const { page, records } = browser();
  const first = await page("one");
  signIn(await first.keeper.signIn(api, "ann"));
  const { game } = first.games.open({
    ...fresh("1. e4"),
    held: analysis(1, "1. e4"),
  });
  const board = {};
  writeComment(board, game, "Better is {5. d4}");
  await first.keeper.leave(api);
  expect(hasDraft(board)).toBe(false);
  signIn(await first.keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject(told);
  expect(await restore()).not.toHaveProperty("warning");

  const field = new Field();
  field.value = "Better is {5. d4}";
  field.blur.mockImplementation(() =>
    first.games.answers.SetComment({
      type: "SetComment",
      game,
      text: field.value,
    }),
  );
  vi.stubGlobal("document", { activeElement: field });
  const asks = leaving(first.keeper);
  expect(asks()).toBe(true);
  // The field has lost the focus by the time the page goes.
  vi.stubGlobal("document", { activeElement: null });
  asks();
  await vi.waitFor(() => expect(records.get("one")?.comments).toHaveLength(1));
  first.close();
  const second = await page("one");
  signIn(await second.keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject(told);
});

test("a comment whose game went on is told instead of landing on another move", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  const { game } = games.open(fresh("1. e4"));
  writeComment({}, game, "Best by test");
  play(games, game, "e7", "e5");
  await keeper.leave(api);
  expect(games.text(game)?.pgn).toBe(pgn("1. e4 e5"));
  signIn(await keeper.signIn(api, "ann"));
  expect(await restore()).toMatchObject({
    warning: "This comment could not be added to its game: “Best by test”",
  });
});

test("a view that takes over tells the comment that no game could take", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  const { game } = games.open(fresh("1. e4"));
  const other = games.open(fresh("1. d4")).game;
  writeComment({}, game, "Best by test");
  writeComment({}, other, "Solid");
  play(games, game, "e7", "e5");
  await keeper.changeView();
  expect(games.text(game)?.pgn).toBe(pgn("1. e4 e5"));
  expect(games.text(other)?.pgn).toBe(pgn("1. d4 {Solid}"));
  expect(await restore()).toMatchObject({
    warning: "This comment could not be added to its game: “Best by test”",
  });
});

test("a comment that is still open counts as unsaved and is saved with its game", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  await keeper.signIn(api, "ann");
  const { game } = games.open({
    ...fresh("1. e4"),
    held: analysis(1, "1. e4"),
  });
  expect(keeper.unsaved()).toBe(0);
  const board = {};
  writeComment(board, game, "Better is {5. d4}");
  expect(keeper.unsaved()).toBe(1);
  expect(await keeper.saveAll()).toBe(
    "This comment could not be added to its game: “Better is {5. d4}”",
  );
  expect(hasDraft(board)).toBe(true);
  writeComment(board, game, "Best by test");
  save.mockResolvedValueOnce(analysis(2, "1. e4 {Best by test}"));
  expect(await keeper.saveAll()).toBeUndefined();
  expect(save.mock.calls[0]?.[0].pgn).toBe(pgn("1. e4 {Best by test}"));
  expect(keeper.unsaved()).toBe(0);
});

test("the question before a sign-out counts the games of closed tabs, which come to this one", async () => {
  const { page, records } = browser();
  const one = await page("one");
  await one.keeper.signIn(api, "ann");
  const two = await page("two");
  await two.keeper.signIn(api, "ann");
  two.games.open(fresh("1. e4"));
  two.games.open({ ...fresh("1. d4"), held: analysis(1, "1. d4") });
  await two.keeper.leave(api);
  two.close();
  expect(one.keeper.unsaved()).toBe(0);
  expect(await one.keeper.unsavedBeforeSignOut("ann")).toBe(1);
  expect(one.games.numbers()).toHaveLength(2);
  expect([...records.keys()]).toEqual(["one"]);
});

test("an account that may not open its games still hears how many are unsaved", async () => {
  const { page, records } = browser();
  const first = await page("one");
  await first.keeper.signIn(api, "ann");
  first.games.open(fresh("1. e4"));
  first.games.open({ ...fresh("1. d4"), held: analysis(1, "1. d4") });
  await first.keeper.leave(api);
  first.close();
  const { games, keeper } = await page("one");
  expect(await keeper.unsavedBeforeSignOut("ann")).toBe(1);
  expect(await keeper.unsavedBeforeSignOut("bob")).toBe(0);
  expect(games.numbers()).toEqual([]);
  await keeper.signOut();
  expect(records.size).toBe(0);
});

test("a comment that no game could take counts before a sign-out, also for an account without access", async () => {
  const text = "Better is {5. d4}";
  const { page } = browser();
  const first = await page("one");
  await first.keeper.signIn(api, "ann");
  const { game } = first.games.open({
    ...fresh("1. e4"),
    held: analysis(1, "1. e4"),
  });
  writeComment({}, game, text);
  await first.keeper.leave(api);
  expect(await first.keeper.unsavedBeforeSignOut("ann")).toBe(1);
  first.close();
  const blocked = await page("one");
  expect(await blocked.keeper.unsavedBeforeSignOut("ann")).toBe(1);
  blocked.close();

  const other = await page("two");
  await other.keeper.signIn(api, "ann");
  expect(await other.keeper.unsavedBeforeSignOut("ann")).toBe(1);
  expect(await other.keeper.saveAll()).toBe(
    `This comment could not be added to its game: “${text}”`,
  );
  expect(await other.keeper.unsavedBeforeSignOut("ann")).toBe(0);
  expect(await other.keeper.saveAll()).toBeUndefined();
});

test("a tab that takes over a closing one gets its last change", async () => {
  const { page, records, last } = browser();
  const one = await page("one");
  await one.keeper.signIn(api, "ann");
  const { game } = one.games.open(fresh("1. e4"));
  await one.keeper.select(game);
  one.close();
  last.set("one", () => {
    const record = records.get("one");
    if (record) record.boards = [fresh("1. e4 e5")];
  });
  const two = await page("two");
  await two.keeper.signIn(api, "ann");
  expect(two.games.text(1)?.pgn).toBe(pgn("1. e4 e5"));
  expect([...records.keys()]).toEqual(["two"]);
});

test("games of a closed tab do not double when their first write fails", async () => {
  const { page, records, full } = browser();
  const one = await page("one");
  await one.keeper.signIn(api, "ann");
  await one.keeper.select(one.games.open(fresh("1. e4")).game);
  one.close();
  full.add("two");
  const two = await page("two");
  await two.keeper.signIn(api, "ann");
  expect([...records.keys()]).toEqual(["one"]);
  await two.keeper.select(1);
  expect([...records.keys()]).toEqual(["two"]);
});

test("saving everything waits for a running save and creates no second analysis", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  const { game } = games.open(fresh("1. e4"));
  const slow = later();
  save.mockReturnValueOnce(slow.promise);
  const first = ask({
    type: "SaveGameAs",
    game,
    destination: { type: "NewGame", path: newAnalysisPath },
  } as never);
  const all = keeper.saveAll();
  slow.resolve(analysis(1, "1. e4"));
  await first;
  expect(await all).toBeUndefined();
  expect(save).toHaveBeenCalledTimes(1);
});

test("saving everything does not succeed for a session that has been replaced", async () => {
  const { page } = browser();
  const { games, keeper } = await page("one");
  await keeper.signIn(api, "ann");
  games.open(fresh("1. e4"));
  const slow = later();
  save.mockReturnValueOnce(slow.promise);
  const all = keeper.saveAll();
  await keeper.leave(api);
  await keeper.signIn({ ...api }, "bob");
  slow.resolve(analysis(1, "1. e4"));
  expect(await all).toBe("Your session has ended.");
});

test("closing a page after the session does not start the 30 days again", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T12:00:00Z") });
  try {
    const { page, records } = browser();
    const { games, keeper } = await page("one");
    const asks = leaving(keeper);
    await keeper.signIn(api, "ann");
    games.open(fresh("1. e4"));
    await keeper.leave(api);
    vi.setSystemTime(new Date("2027-01-20T12:00:00Z"));
    expect(asks()).toBe(false);
    await Promise.resolve();
    expect(records.get("one")?.written).toBe(
      new Date("2027-01-01T12:00:00Z").getTime(),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("an analysis that the browser cannot read says so", async () => {
  const { page } = browser();
  const { keeper } = await page("one");
  signIn(await keeper.signIn(api, "ann"));
  analyses.mockResolvedValueOnce(analysis(1, "1. e5"));
  expect(
    await ask({
      type: "OpenGame",
      path: `/${id}/Notes.pgn`,
      number: 1,
    } as never),
  ).toMatchObject({
    answer: {
      reason: "cannotRead",
      system: "This text is not one complete PGN game.",
    },
  });
});
