import { expect, test, vi } from "vitest";
import type { DesktopRequest } from "../generated/DesktopRequest";
import type { Response } from "../generated/Response";
import { answer } from "./answers";
import { type Games, openGames } from "./games";
import type { BrowserGame } from "./rust/zobrist_browser";
import program from "./rust/zobrist_browser_bg.wasm?url&inline";

type Rust = typeof import("./rust/zobrist_browser");

// The browser fetches the program from the server. The test gives it the same file.
vi.mock("./rust/zobrist_browser", async (original) => {
  const rust = await original<Rust>();
  const file = await fetch(program);
  const module = await WebAssembly.compile(await file.arrayBuffer());
  return { ...rust, default: async () => rust.initSync({ module }) };
});

const analysis = {
  id: "0123456789abcdef0123456789abcdef",
  title: "Petrov",
  version: 1,
};
const petrov = "1. e4 e5 2. Nf3 Nc6 (2... Nf6 {Petrov}) *\n";

async function setUp() {
  const tell = vi.fn();
  const games = await openGames(tell);
  return { games, tell, ask: asking(games) };
}

function asking(games: Games) {
  return <Asked extends DesktopRequest>(request: Asked) =>
    answer(games.answers, request) as Promise<
      Extract<Response, { type: Asked["type"] }>
    >;
}

test("a new board records moves and gives its PGN", async () => {
  const { games, ask } = await setUp();
  const { game, picture } = await ask({ type: "NewGame" });
  expect(picture).toMatchObject({
    revision: 0,
    file: null,
    unsaved: false,
    tablebaseUnavailableReason: null,
    fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  });
  expect(picture).not.toHaveProperty("canSaveCopy");

  const played = await ask({
    type: "PlayMove",
    game,
    from: "e2",
    to: "e4",
    promotion: null,
  });
  expect(played.picture).toMatchObject({
    revision: 1,
    unsaved: true,
    canUndo: true,
    place: [0],
  });
  expect(await ask({ type: "GamePgn", game })).toEqual({
    type: "GamePgn",
    text: "1. e4 *\n",
  });
  const undone = await ask({ type: "Undo", game });
  expect(undone.picture).toMatchObject({ unsaved: false, notation: [] });
  expect(games.text(game)).toEqual({
    pgn: "*\n",
    place: [],
    held: null,
    copyOf: null,
  });
});

test("a pasted game is a copy that has nothing to save before its first change", async () => {
  const { ask } = await setUp();
  const { opened } = await ask({ type: "OpenPgnText", text: petrov });
  expect(opened?.problem).toBeNull();
  expect(opened?.picture).toMatchObject({ canSaveCopy: true, unsaved: false });
  const none = await ask({ type: "OpenPgnText", text: "no game" });
  expect(none.opened).toBeNull();
});

test("a very large text is refused before anything reads it", async () => {
  const { games, ask } = await setUp();
  const text = `1. e4 *${" ".repeat(4_999_993)}`;
  expect((await ask({ type: "OpenPgnText", text })).opened?.game).toBe(1);
  await expect(ask({ type: "OpenPgnText", text: `${text} ` })).rejects.toBe(
    "This text is too large. Zobrist in the browser opens up to 5 MB at once.",
  );
  expect(games.numbers()).toEqual([1]);
});

test("a saved game counts as changed until the server holds its text", async () => {
  const { games, ask } = await setUp();
  const { game, picture } = games.open({
    pgn: petrov,
    place: [0, 0, 0, 1],
    held: { ...analysis, pgn: petrov },
    copyOf: null,
  });
  expect(picture).toMatchObject({
    file: { path: `/${analysis.id}/Petrov.pgn`, number: 1 },
    unsaved: false,
    comment: "Petrov",
  });
  const changed = await ask({ type: "SetComment", game, text: "Russian" });
  expect(changed.picture?.unsaved).toBe(true);
  const pgn = "1. e4 e5 2. Nf3 Nc6 (2... Nf6 {Russian}) *\n";
  expect(games.text(game)?.pgn).toBe(pgn);
  expect(games.hold(game, { ...analysis, pgn })?.unsaved).toBe(false);
});

test("a refused change keeps the game and tells the player what to do", async () => {
  const { games, tell, ask } = await setUp();
  const { game } = games.openCopy({ pgn: petrov, place: [0] });
  const { picture } = await ask({ type: "SetComment", game, text: "a } b" });
  expect(picture?.comment).toBe("");
  expect(tell.mock.calls).toEqual([
    ["Your comment contains }, which PGN cannot store. Remove it to go on."],
  ]);
  const illegal = await ask({
    type: "PlayMove",
    game,
    from: "e7",
    to: "e2",
    promotion: null,
  });
  expect(illegal.picture).toMatchObject({ place: [0], unsaved: false });
  expect(tell).toHaveBeenCalledOnce();
  expect(() => games.openCopy({ pgn: "1. e5 *", place: [] })).toThrow(
    "This text is not one complete PGN game.",
  );
});

test("an old menu cannot change a game that moved on", async () => {
  const { games, ask } = await setUp();
  const { game } = games.openCopy({ pgn: petrov, place: [0, 0, 0, 1] });
  const promote = {
    type: "EditMove",
    game,
    revision: 0,
    editRevision: 0,
    place: [0, 0, 0, 1],
    action: { type: "PromoteVariation" },
  } satisfies DesktopRequest;
  const { picture } = await ask(promote);
  expect(picture?.place).toEqual([0, 0, 0, 0]);
  expect((await ask(promote)).picture).toBeNull();
});

test("an engine line is added once", async () => {
  const { games } = await setUp();
  const { game } = games.openCopy({ pgn: "1. e4 *", place: [0] });
  expect(games.addVariation(game, ["e7e5", "g1f3"])).toMatchObject({
    type: "Added",
    picture: { place: [0], unsaved: true },
  });
  expect(games.addVariation(game, ["e7e5"])).toEqual({ type: "Present" });
  expect(games.addVariation(game, ["e7e4"])).toEqual({ type: "Refused" });
});

test("a position set up by the player starts the game", async () => {
  const { ask } = await setUp();
  const { game } = await ask({ type: "NewGame" });
  const refused = await ask({ type: "SetStartPosition", game, fen: "8/8" });
  expect(refused.change?.refused).toBe(true);
  const fen = "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1";
  const { change } = await ask({ type: "SetStartPosition", game, fen });
  expect(change).toMatchObject({ refused: false, picture: { fen } });
  const { draft } = await ask({
    type: "DescribePosition",
    input: { type: "Fen", fen },
  });
  expect(draft?.fields.turn).toBe("white");
});

test("a closed game answers nothing, and signing out closes all", async () => {
  const { games, ask } = await setUp();
  const { game } = await ask({ type: "NewGame" });
  await ask({ type: "NewGame" });
  await ask({ type: "CloseGame", game });
  expect((await ask({ type: "Undo", game })).picture).toBeNull();
  expect(games.picture(game)).toBeUndefined();
  expect(games.numbers()).toEqual([2]);
  games.clear();
  expect(games.numbers()).toEqual([]);
});

async function crashOnce() {
  const rust = await import("./rust/zobrist_browser");
  vi.spyOn(rust.BrowserGame.prototype, "edit").mockImplementationOnce(function (
    this: BrowserGame,
  ) {
    // The game stays borrowed, as after a crash in the middle of a change.
    this.edit = () => {
      throw new Error("recursive use of an object detected");
    };
    throw new WebAssembly.RuntimeError("unreachable");
  });
}

test("after a crash the game goes on from its text", async () => {
  const { games, tell, ask } = await setUp();
  const { game } = games.openCopy({ pgn: petrov, place: [0] });
  await ask({ type: "SetTag", game, tag: "White", text: "Ann" });
  await ask({ type: "GoTo", game, place: [0, 0] });
  await crashOnce();
  const { picture } = await ask({ type: "DeleteRest", game });
  expect(picture?.notation).toHaveLength(4);
  // The engine and the databases know a position by its revision.
  expect(picture).toMatchObject({
    place: [0, 0],
    revision: 1,
    editRevision: 1,
  });
  expect(tell.mock.calls).toEqual([
    [
      "Zobrist could not finish your last change. The game is as it was before, but earlier changes can no longer be undone.",
    ],
  ]);
  const next = await ask({ type: "DeleteRest", game });
  expect(next.picture).toMatchObject({ revision: 1, editRevision: 2 });
  expect(games.text(game)?.pgn).toBe('[White "Ann"]\n\n1. e4 e5 *\n');
});

test("a change that was taken back does not block the next one", async () => {
  const { games, tell, ask } = await setUp();
  const full = `1. e4 {${"x".repeat(1_048_000)}} 1... e5 *`;
  const { game, picture } = games.openCopy({ pgn: full, place: [0, 0] });
  const { revision, editRevision } = picture;
  const comment = (text: string) =>
    ask({
      type: "EditMove",
      game,
      revision,
      editRevision,
      place: [0, 0],
      action: { type: "SetComment", text },
    });
  expect((await comment("x".repeat(1_048_500))).picture).toBeNull();
  expect(tell.mock.calls).toEqual([
    ["Your last change would make this game too large to save. It was undone."],
  ]);
  expect((await comment("Open game")).picture?.comment).toBe("Open game");
});

test("signing out closes every game even after a crash", async () => {
  const { games } = await setUp();
  games.openCopy({ pgn: petrov, place: [] });
  games.openCopy({ pgn: petrov, place: [] });
  const { BrowserGame } = await import("./rust/zobrist_browser");
  vi.spyOn(BrowserGame.prototype, "free").mockImplementationOnce(() => {
    throw new Error("attempted to take ownership of Rust value");
  });
  games.clear();
  expect(games.numbers()).toEqual([]);
});
