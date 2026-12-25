import { afterEach, expect, test, vi } from "vitest";
import type { DatabaseGame } from "../../generated/DatabaseGame";
import { ask } from "../../ipc";
import { answerWhileSignedIn } from "../answers";
import { client } from "../api";
import { analysisPath } from "../saving";
import { filesAnswers } from "./answers";

vi.mock("@tauri-apps/api/core", () => import("../invoke"));

const alapin = "0a".repeat(16);
const damaged = "0b".repeat(16);
const path = analysisPath({ id: alapin, title: "Alapin" });
const damagedPath = analysisPath({ id: damaged, title: "Damaged analysis" });
const history = "Cannot access the analysis history.";

type Version = { title: string; pgn: string };
let saved: Version[] = [];
let created: Version[] = [];

/** The server with one sound analysis and one whose second version is damaged. */
async function serve(url: string, { method, body }: RequestInit) {
  const draft = body && JSON.parse(String(body));
  const latest = { id: alapin, version: saved.length, ...saved.at(-1) };
  if (method === "POST") {
    created.push({ title: draft.title, pgn: draft.pgn });
    return Response.json({ id: "0c".repeat(16), version: 1, ...draft });
  }
  if (method === "PUT") {
    expect(url).toBe(`/api/analyses/${alapin}`);
    if (draft.version !== saved.length)
      return Response.json({ error: "Conflict" }, { status: 409 });
    saved.push({ title: draft.title, pgn: draft.pgn });
    return Response.json({ ...latest, ...draft, version: saved.length });
  }
  switch (url) {
    case "/api/analyses":
      return Response.json({
        items: [{ id: alapin, title: latest.title, version: saved.length }],
        damaged: [{ id: damaged, version: 2 }],
      });
    case `/api/analyses/${alapin}`:
      return Response.json(latest);
    case `/api/analyses/${damaged}`:
      return Response.json({ error: history }, { status: 500 });
    case `/api/analyses/${damaged}/versions/1`:
      return Response.json({
        id: damaged,
        version: 1,
        title: "Endgame",
        pgn: "1. d4 *",
      });
    case `/api/analyses/${alapin}/versions`:
    case `/api/analyses/${damaged}/versions`:
      return Response.json([
        { version: 2, time: 1798210800, bytes: 107 },
        { version: 1, time: 1798214400, bytes: 104 },
      ]);
    case `/api/analyses/${alapin}/versions/1`:
      return Response.json({ id: alapin, version: 1, ...saved[0] });
  }
  return Response.json({ error: "Analysis not found." }, { status: 404 });
}

/** Rust reads the game. The tests of `crates/browser` cover that. */
async function read(pgn: string) {
  const game: DatabaseGame = {
    number: 1,
    tags: [
      { name: "White", value: "Ada" },
      { name: "WhiteElo", value: "2100" },
      { name: "Event", value: pgn },
    ],
    result: "draw",
    setUp: false,
    fen: "",
    startComments: [],
    notation: [],
    diagrams: [],
  };
  return { game, positions: [] };
}

function signIn() {
  saved = [
    { title: "Sicilian", pgn: "1. e4 c5 *" },
    { title: "Alapin", pgn: "1. e4 c5 2. c3 *" },
  ];
  created = [];
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((url, options) => serve(String(url), options ?? {}));
  answerWhileSignedIn(filesAnswers(client("code", vi.fn()), "ada", read));
  return request;
}

afterEach(() => {
  vi.restoreAllMocks();
});

test("the folder lists each analysis as a file and names a damaged one", async () => {
  const request = signIn();
  const { collection } = await ask({ type: "GetFileCollection" });
  expect(collection).toEqual({
    type: "Ready",
    entries: [
      { kind: "Folder", name: "My analyses", path: "/ada/My analyses" },
    ],
  });
  expect(request).not.toHaveBeenCalled();
  expect(
    await ask({ type: "ReadPgnFolder", path: "/ada/My analyses" }),
  ).toEqual({
    type: "ReadPgnFolder",
    entries: [
      { kind: "File", name: "Alapin", path },
      { kind: "File", name: "Damaged analysis", path: damagedPath },
    ],
  });
});

test("a file shows its one game, and the preview needs no second download", async () => {
  const request = signIn();
  const { answer } = await ask({ type: "OpenListedPgnFile", path });
  expect(answer).toEqual({
    type: "File",
    path,
    rows: [
      {
        number: 1,
        white: "Ada",
        black: "?",
        result: "1/2-1/2",
        date: "?",
        event: "1. e4 c5 2. c3 *",
        whiteElo: "2100",
      },
    ],
    problems: 0,
    version: "2",
  });
  const preview = await ask({ type: "PreviewPgnGame", path, number: 1 });
  expect(preview.game.tags).toContainEqual({
    name: "Event",
    value: "1. e4 c5 2. c3 *",
  });
  expect(request).toHaveBeenCalledOnce();
});

test("a damaged analysis is refused with the words of the server and never counts as opened", async () => {
  signIn();
  const open = (path: string) => ask({ type: "OpenListedPgnFile", path });
  expect((await open(damagedPath)).answer).toEqual({
    type: "Refusal",
    reason: "cannotRead",
    system: history,
  });
  await open(path);
  await open(analysisPath({ id: alapin, title: "Old title" }));
  expect((await ask({ type: "GetRecentFiles" })).entries).toEqual([
    {
      kind: "File",
      name: "Alapin",
      path: analysisPath({ id: alapin, title: "Old title" }),
    },
  ]);
});

test("a lost connection says so in place of the words of the browser", async () => {
  const request = signIn();
  request.mockRejectedValue(new TypeError("Failed to fetch"));
  await expect(ask({ type: "ReadPgnFolder", path: "" })).rejects.toThrow(
    "Could not reach Zobrist. Try again.",
  );
});

test("an earlier version comes back as a new one and the title stays", async () => {
  signIn();
  expect((await ask({ type: "ListPgnStates", path })).states).toEqual([
    { number: 1, details: { seconds: 1798214400, bytes: 104 } },
  ]);
  const { stamp } = await ask({ type: "PreparePgnRestore", path, number: 1 });
  await ask({ type: "RestorePgnState", path, number: 1, stamp });
  expect(saved).toEqual([
    { title: "Sicilian", pgn: "1. e4 c5 *" },
    { title: "Alapin", pgn: "1. e4 c5 2. c3 *" },
    { title: "Alapin", pgn: "1. e4 c5 *" },
  ]);
});

test("a version that another device saved meanwhile is never replaced", async () => {
  signIn();
  const { stamp } = await ask({ type: "PreparePgnRestore", path, number: 1 });
  saved.push({ title: "Alapin", pgn: "1. e4 c5 2. Nf3 *" });
  await expect(
    ask({ type: "RestorePgnState", path, number: 1, stamp }),
  ).rejects.toThrow(
    "A newer version was saved in the meantime. Nothing was restored. Refresh to see it.",
  );
  expect(saved).toHaveLength(3);
  expect(created).toEqual([]);
});

test("a version that another device saves during the restore is never replaced", async () => {
  const request = signIn();
  const { stamp } = await ask({ type: "PreparePgnRestore", path, number: 1 });
  request.mockImplementation((url, options) => {
    if (options?.method === "PUT")
      saved.push({ title: "Alapin", pgn: "1. e4 c5 2. Nf3 *" });
    return serve(String(url), options ?? {});
  });
  await expect(
    ask({ type: "RestorePgnState", path, number: 1, stamp }),
  ).rejects.toThrow(
    "A newer version was saved in the meantime. Nothing was restored. Refresh to see it.",
  );
  expect(saved).toHaveLength(3);
});

test("a late answer never brings back the preview of an older version", async () => {
  const request = signIn();
  let answerLate = (_response: Response) => {};
  request.mockReturnValueOnce(
    new Promise((resolve) => {
      answerLate = resolve;
    }),
  );
  const late = ask({ type: "OpenPgnFile", path });
  const old = await serve(`/api/analyses/${alapin}`, {});
  saved.push({ title: "Alapin", pgn: "1. e4 c5 2. Nf3 *" });
  await ask({ type: "OpenPgnFile", path });
  answerLate(old);
  await late;
  const { game } = await ask({ type: "PreviewPgnGame", path, number: 1 });
  expect(game.tags).toContainEqual({
    name: "Event",
    value: "1. e4 c5 2. Nf3 *",
  });
});

test("reading a file again leaves the order of the recent files", async () => {
  signIn();
  await ask({ type: "OpenPgnFile", path });
  expect((await ask({ type: "GetRecentFiles" })).entries).toEqual([]);
});

test("a state of a damaged analysis becomes an analysis of its own", async () => {
  signIn();
  await expect(
    ask({ type: "RestorePgnState", path: damagedPath, number: 1, stamp: "2" }),
  ).rejects.toThrow(
    "This analysis is damaged. State 1 was saved as a new analysis. Refresh My analyses to see it.",
  );
  expect(created).toEqual([{ title: "Endgame", pgn: "1. d4 *" }]);
});
