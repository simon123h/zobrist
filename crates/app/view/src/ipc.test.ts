import { expect, expectTypeOf, test, vi } from "vitest";
import { answersOnTheirWay, ask, finishRequests, prepareToClose } from "./ipc";

// The stand-in for Rust. Only the module under test imports the real function.
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

// These two calls never run, because Rust answers only inside the app. The TypeScript check
// judges them.

test("a version request resolves with the version response", () => {
  const askForTheVersion = () => ask({ type: "Version" });
  expectTypeOf(askForTheVersion).returns.resolves.toEqualTypeOf<{
    type: "Version";
    version: string;
  }>();
});

test("a request that Rust does not know does not compile", () => {
  // @ts-expect-error Rust has no request of the type Unknown.
  const askForSomethingUnknown = () => ask({ type: "Unknown" });
  expectTypeOf(askForSomethingUnknown).toBeFunction();
});

test("the answers about a game are on their way until their senders have handled them", async () => {
  let answerTheTag = (_response: unknown) => {};
  invoke.mockReturnValueOnce(
    new Promise((resolve) => {
      answerTheTag = resolve;
    }),
  );
  const steps: string[] = [];
  expect(answersOnTheirWay(7)).toBeUndefined();

  const tag = ask({ type: "SetTag", game: 7, tag: "White", text: "Epsilon" });
  const drawn = tag.then(() => steps.push("the sender handled the answer"));
  const waited = answersOnTheirWay(7)?.then(() => steps.push("answered"));

  expect(waited).toBeInstanceOf(Promise);
  // Another game has no request on its way.
  expect(answersOnTheirWay(8)).toBeUndefined();
  expect(invoke.mock.calls).toEqual([
    [
      "answer",
      { request: { type: "SetTag", game: 7, tag: "White", text: "Epsilon" } },
    ],
  ]);

  answerTheTag({ type: "SetTag", picture: null });
  await Promise.all([drawn, waited]);

  expect(steps).toEqual(["the sender handled the answer", "answered"]);
  expect(answersOnTheirWay(7)).toBeUndefined();
});

test("a request that Rust could not answer holds up nothing", async () => {
  invoke.mockRejectedValueOnce(new Error("no answer"));

  await expect(ask({ type: "GoTo", game: 9, place: [] })).rejects.toThrow(
    "no answer",
  );
  await answersOnTheirWay(9);

  expect(answersOnTheirWay(9)).toBeUndefined();
});

test("quitting waits for a new board and a save that was waiting for a field", async () => {
  let finishTag = () => {};
  let finishOpen = () => {};
  let finishSave = () => {};
  invoke.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishTag = resolve;
    }),
  );
  invoke.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishOpen = resolve;
    }),
  );
  invoke.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishSave = resolve;
    }),
  );
  const steps: string[] = [];
  void ask({ type: "SetTag", game: 7, tag: "White", text: "Epsilon" });
  void ask({ type: "NewGame" }).then(() => steps.push("opened"));
  void answersOnTheirWay(7)?.then(async () => {
    await ask({ type: "SaveGame", game: 7 });
    steps.push("saved");
  });

  finishTag();
  await answersOnTheirWay(7);
  await invoke.withImplementation(
    async (_command, { request }) => {
      expect(request).toEqual({ type: "PrepareToClose", abandon: false });
      return { type: "PrepareToClose", message: null };
    },
    async () => {
      const showWaiting = vi.fn();
      const quit = prepareToClose(
        new AbortController().signal,
        showWaiting,
      ).then(() => steps.push("quit"));
      await vi.waitFor(() => expect(showWaiting).toHaveBeenCalledWith(null));
      expect(steps).toEqual([]);

      finishSave();
      await answersOnTheirWay(7);
      expect(steps).toEqual(["saved"]);

      finishOpen();
      await quit;
      expect(steps).toEqual(["saved", "opened", "quit"]);
    },
  );
});

const study = {
  type: "ImportLichessStudy",
  name: "Player",
  id: "Study123",
  destination: "new.zobrist",
} as const;

test.each([
  {
    type: "EngineInventory",
    action: { type: "Download", engine: "Stockfish", variant: "Universal" },
  },
  { type: "ImportDatabase", source: "a.pgn", destination: "a.zobrist" },
  study,
  {
    type: "ImportChessBase",
    source: "a.2cbh",
    destination: "a.zobrist",
    sample: false,
  },
] as const)(
  "a close waits for $type even if Rust receives the close request first",
  async (request) => {
    let finishImport = () => {};
    invoke
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishImport = resolve;
        }),
      )
      .mockResolvedValueOnce({ type: "PrepareToClose", message: null })
      .mockResolvedValueOnce({
        type: "PrepareToClose",
        message: "Still importing.",
      })
      .mockResolvedValueOnce({ type: "PrepareToClose", message: null });
    void ask(request);
    const showWaiting = vi.fn();
    const closing = prepareToClose(new AbortController().signal, showWaiting);
    try {
      await vi.waitFor(() =>
        expect(showWaiting).toHaveBeenCalledWith("Still importing."),
      );
    } finally {
      finishImport();
      await closing;
    }
  },
);

test("closing twice abandons the task immediately and still waits for the pending board edit", async () => {
  let finishEdit = () => {};
  let finishImport = () => {};
  invoke
    .mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishEdit = resolve;
      }),
    )
    .mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishImport = resolve;
      }),
    )
    .mockResolvedValueOnce({ type: "PrepareToClose", message: null });
  void ask({ type: "SetTag", game: 7, tag: "White", text: "Epsilon" });
  void ask({
    type: "ImportDatabase",
    source: "a.pgn",
    destination: "a.zobrist",
  });
  const second = new AbortController();
  const readyToSaveBoards = vi.fn();
  const closing = prepareToClose(second.signal, vi.fn()).then(
    readyToSaveBoards,
  );
  second.abort();
  try {
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("answer", {
        request: { type: "PrepareToClose", abandon: true },
      }),
    );
    expect(readyToSaveBoards).not.toHaveBeenCalled();
    finishEdit();
    await closing;
    expect(readyToSaveBoards).toHaveBeenCalledOnce();
  } finally {
    finishEdit();
    finishImport();
  }
});

test("a second close lets Rust abandon a blocked engine transfer before quitting", async () => {
  let finish = () => {};
  invoke
    .mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({ type: "PrepareToClose", message: null });
  const operation = ask({
    type: "EngineInventory",
    action: { type: "Download", engine: "Stockfish", variant: "Universal" },
  });
  try {
    expect(answersOnTheirWay("quit")).toBeUndefined();
    await prepareToClose(AbortSignal.abort(), vi.fn());
    expect(invoke).toHaveBeenCalledWith("answer", {
      request: { type: "PrepareToClose", abandon: true },
    });
  } finally {
    finish();
    await operation;
  }
});

test.each(["Test", "Install", "Settings", "SaveSettings"] as const)(
  "closing twice waits for engine %s without holding up a board checkpoint",
  async (type) => {
    vi.useFakeTimers();
    let finish = () => {};
    invoke
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ type: "PrepareToClose", message: null });
    const operation = ask({
      type: "EngineInventory",
      action:
        type === "SaveSettings"
          ? { type, path: "engine", values: { Threads: "2" } }
          : { type, path: "engine" },
    });
    const second = new AbortController();
    const closed = vi.fn();
    const closing = prepareToClose(second.signal, vi.fn()).then(closed);
    second.abort();
    try {
      await vi.runAllTimersAsync();
      expect(answersOnTheirWay("boards")).toBeUndefined();
      expect(closed).not.toHaveBeenCalled();
    } finally {
      finish();
      await operation;
      await vi.runAllTimersAsync();
      await closing;
      vi.useRealTimers();
    }
    expect(closed).toHaveBeenCalledOnce();
  },
);

test.each([
  { type: "LookupTablebase", game: 4, revision: 2, online: true },
  {
    type: "RepertoireMoves",
    game: 4,
    revision: 2,
    paths: ["/openings.zobrist"] as string[],
  },
  { type: "LookupExplorer", game: 4, revision: 2, source: "Online" },
  { type: "LichessStudyAccount" },
  { type: "ListLichessStudies", name: "Player" },
] as const)(
  "a game can be saved while $type is still answering",
  async (request) => {
    let refuse = (_reason: unknown) => {};
    invoke.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    const lookup = ask(request);
    expect(answersOnTheirWay(4)).toBeUndefined();
    await finishRequests();
    invoke.mockResolvedValueOnce({ type: "PrepareToClose", message: null });
    await prepareToClose(new AbortController().signal, vi.fn());
    refuse(new Error("offline"));
    await expect(lookup).rejects.toThrow("offline");
  },
);

test.each(["SearchDatabasePosition", "CompareDatabasePosition"] as const)(
  "%s does not delay a save, checkpoint or quit",
  async (type) => {
    let finishSearch = () => {};
    invoke.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishSearch = resolve;
      }),
    );
    const position = {
      game: 4,
      revision: 2,
      page: 1,
      san: null,
    };
    const answer = ask(
      type === "SearchDatabasePosition"
        ? { type, ...position, path: "Study.zobrist" }
        : {
            type,
            ...position,
            paths: ["Study.zobrist", "Games.zobrist"],
            source: null,
          },
    );
    expect(answersOnTheirWay(4)).toBeUndefined();
    await finishRequests();
    invoke.mockResolvedValueOnce({ type: "PrepareToClose", message: null });
    await prepareToClose(new AbortController().signal, vi.fn());
    finishSearch();
    await answer;
  },
);

const importing = {
  type: "ImportDatabase",
  source: "held.pgn",
  destination: "new.zobrist",
} as const;
const cancel = {
  type: "CancelDatabaseImport",
  destination: importing.destination,
} as const;

function heldImport(request: typeof importing | typeof study = importing) {
  let finish = () => {};
  invoke.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const settled = vi.fn();
  const answer = ask(request).then(
    () => settled("published"),
    (error: Error) => settled(error.message),
  );
  return { finish, settled, answer };
}

test.each([importing, study])(
  "a confirmed cancellation of $type releases the library and quit even while input is blocked",
  async (request) => {
    const first = heldImport(request);
    let next: ReturnType<typeof heldImport> | undefined;
    try {
      invoke.mockResolvedValueOnce({ type: cancel.type, abandoned: true });
      await ask(cancel);
      await vi.waitFor(() =>
        expect(first.settled).toHaveBeenCalledWith("Import cancelled."),
      );
      next = heldImport();
      first.finish();
      await first.answer;
      expect(next.settled).not.toHaveBeenCalled();
      invoke.mockResolvedValueOnce({ type: cancel.type, abandoned: true });
      await ask(cancel);
      await vi.waitFor(() =>
        expect(next?.settled).toHaveBeenCalledWith("Import cancelled."),
      );
      expect(first.settled).toHaveBeenCalledOnce();
      invoke.mockResolvedValueOnce({ type: "PrepareToClose", message: null });
      const closed = vi.fn();
      void prepareToClose(new AbortController().signal, vi.fn()).then(closed);
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    } finally {
      first.finish();
      next?.finish();
      await Promise.all([first.answer, next?.answer]);
    }
  },
);

test("an import already publishing keeps its real answer after Cancel", async () => {
  const importJob = heldImport();
  invoke.mockResolvedValueOnce({ type: cancel.type, abandoned: false });
  await ask(cancel);
  expect(importJob.settled).not.toHaveBeenCalled();
  importJob.finish();
  await importJob.answer;
  expect(importJob.settled).toHaveBeenCalledExactlyOnceWith("published");
});

test("a checkpoint waits for a game opening from a collection", async () => {
  vi.useFakeTimers();
  let finishOpen = () => {};
  invoke.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishOpen = resolve;
    }),
  );
  try {
    const steps: string[] = [];
    const opening = ask({
      type: "OpenDatabaseGame",
      path: "Study.zobrist",
      number: 2,
    }).then(() => steps.push("opened"));
    const checkpoint = finishRequests().then(() => steps.push("checkpoint"));
    await vi.runAllTimersAsync();
    finishOpen();
    await opening;
    await vi.runAllTimersAsync();
    await checkpoint;
    expect(steps).toEqual(["opened", "checkpoint"]);
  } finally {
    vi.useRealTimers();
  }
});

test("opening a Lichess example holds a checkpoint but never a save of its source", async () => {
  let finish = () => {};
  invoke.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const pending = ask({
    type: "OpenExplorerGame",
    game: 7,
    revision: 0,
    source: "Masters",
    id: "Master01",
  });
  try {
    expect(answersOnTheirWay(7)).toBeUndefined();
    expect(answersOnTheirWay("boards")).toBeInstanceOf(Promise);
    expect(answersOnTheirWay("quit")).toBeInstanceOf(Promise);
  } finally {
    finish();
    await pending;
    await finishRequests();
  }
  expect(answersOnTheirWay("boards")).toBeUndefined();
});

test("quitting waits for broadcast saves while a board checkpoint waits only for the open game", async () => {
  let saved = () => {};
  let opened = () => {};
  invoke.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      saved = resolve;
    }),
  );
  invoke.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      opened = resolve;
    }),
  );
  void ask({
    type: "SaveBroadcastGames",
    snapshot: "round",
    index: null,
    path: "tournament.zobrist",
  });
  expect(answersOnTheirWay("boards")).toBeUndefined();
  expect(answersOnTheirWay("quit")).toBeInstanceOf(Promise);
  void ask({
    type: "OpenBroadcastGame",
    snapshot: "round",
    index: 0,
    repertoire: false,
  });
  expect(answersOnTheirWay("boards")).toBeInstanceOf(Promise);
  opened();
  await answersOnTheirWay("boards");
  expect(answersOnTheirWay("quit")).toBeInstanceOf(Promise);
  saved();
  await answersOnTheirWay("quit");
  expect(answersOnTheirWay("quit")).toBeUndefined();
});
