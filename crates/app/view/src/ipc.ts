import { invoke } from "@tauri-apps/api/core";
import type { DesktopRequest as Request } from "./generated/DesktopRequest";
import type { Response } from "./generated/Response";

const onTheirWay = new Map<
  Promise<void>,
  number | "boards" | "engine" | "database" | "background"
>();
const longRequests = new Set<Promise<unknown>>();
const pendingImports = new Map<string, () => void>();
const chessComImports = new Set<() => void>();
const lichessTransfers = new Set<Promise<unknown>>();
const transferListeners = new Set<() => void>();

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** Hears when a Lichess import or PGN download starts or ends. */
export function subscribeLichessTransfer(hear: () => void): () => void {
  transferListeners.add(hear);
  return () => {
    transferListeners.delete(hear);
  };
}

/** Rust refuses to disconnect Lichess while one of these transfers is running. */
export function lichessTransferPending(): boolean {
  return lichessTransfers.size > 0;
}

function cancellable<Answer>(answer: Promise<Answer>) {
  let cancel = () => {};
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Import cancelled."));
  });
  return { cancel, settled: Promise.race([answer, stopped]) };
}

/** Asks Rust. The answer has the type of the response case that is named like the request. */
export function ask<Asked extends Request>(
  request: Asked,
): Promise<Extract<Response, { type: Asked["type"] }>> {
  let answer = invoke<Extract<Response, { type: Asked["type"] }>>("answer", {
    request,
  });
  // A reader blocked on input may outlive its permission to publish. Release the
  // sender and the close check only once Rust has revoked that permission.
  if (
    request.type === "ImportDatabase" ||
    request.type === "ImportLichessStudy"
  ) {
    const { destination } = request;
    const { cancel, settled } = cancellable(answer);
    pendingImports.set(destination, cancel);
    answer = settled.finally(() => {
      if (pendingImports.get(destination) === cancel)
        pendingImports.delete(destination);
    });
  } else if (request.type === "ImportChessComGames") {
    const { cancel, settled } = cancellable(answer);
    chessComImports.add(cancel);
    answer = settled.finally(() => chessComImports.delete(cancel));
  } else if (request.type === "CancelChessComImport") {
    // Rust runs one Chess.com import at a time and refuses another, so the oldest
    // one pending now is the one it cancels. A later retry keeps running.
    const [cancel] = chessComImports;
    answer = answer.then((result) => {
      if ("cancelled" in result && result.cancelled) cancel?.();
      return result;
    });
  } else if (request.type === "CancelDatabaseImport") {
    const cancel = pendingImports.get(request.destination);
    answer = answer.then((result) => {
      if ("abandoned" in result && result.abandoned) cancel?.();
      return result;
    });
  }
  // A close query must not count itself among the requests it is checking.
  if (request.type === "PrepareToClose") return answer;
  // A read-only lookup can outlive a save or the board that requested it.
  if (
    request.type === "Assistant" ||
    request.type === "LookupCloud" ||
    request.type === "CheckEngineUpdates" ||
    request.type === "LookupTablebase" ||
    request.type === "LookupExplorer" ||
    request.type === "LichessStudyAccount" ||
    request.type === "ListLichessStudies" ||
    request.type === "ListLibraryStudies" ||
    request.type === "ListBroadcasts" ||
    request.type === "ListBroadcastRounds" ||
    request.type === "LoadBroadcastRound" ||
    request.type === "PreviewDatabaseGame" ||
    request.type === "PreviewPgnGame" ||
    request.type === "ReadDatabaseGames" ||
    request.type === "ListExercisePlayers" ||
    request.type === "ListExercises" ||
    request.type === "AnswerExercise" ||
    request.type === "ListPuzzles" ||
    request.type === "TrainRepertoire" ||
    request.type === "GuessMove" ||
    request.type === "EngineStrengths" ||
    request.type === "CheckDatabaseLine" ||
    request.type === "RepertoireMoves" ||
    request.type === "SearchDatabasePosition" ||
    request.type === "CompareDatabasePosition" ||
    request.type === "ConnectCloud" ||
    request.type === "SearchCloudPosition" ||
    request.type === "PrepareCloudGame"
  )
    return answer;
  if (
    request.type === "AnalyseDatabaseGames" ||
    request.type === "ComposeDatabase" ||
    request.type === "ImportDatabase" ||
    request.type === "ImportPgnText" ||
    request.type === "ImportLichessStudy" ||
    request.type === "ImportChessBase" ||
    (request.type === "EngineInventory" &&
      request.action.type === "Download") ||
    request.type === "DownloadLichessGames" ||
    request.type === "ImportLichessGames" ||
    request.type === "ImportChessComGames"
  ) {
    const pending = answer.finally(() => {
      longRequests.delete(pending);
      if (lichessTransfers.delete(pending))
        for (const hear of transferListeners) hear();
    });
    longRequests.add(pending);
    if (
      request.type === "DownloadLichessGames" ||
      request.type === "ImportLichessGames"
    ) {
      lichessTransfers.add(pending);
      for (const hear of transferListeners) hear();
    }
    return pending;
  }
  const game =
    "game" in request && request.type !== "OpenExplorerGame"
      ? request.game
      : undefined;
  // A fetched link joins the session when its answer opens the tab.
  const changesBoards =
    game === undefined
      ? request.type === "NewGame" ||
        request.type === "OpenPgnText" ||
        request.type === "OpenGame" ||
        request.type === "OpenDatabaseGame" ||
        request.type === "OpenPackagePuzzle" ||
        request.type === "OpenExplorerGame" ||
        request.type === "OpenBroadcastGame" ||
        request.type === "AcceptCloudGame" ||
        request.type === "DeletePgnGame" ||
        request.type === "CheckpointBoards"
      : request.type !== "GamePgn" &&
        request.type !== "Analysis" &&
        request.type !== "LiveAnalysis" &&
        // The engine thinks for a while, and a save or a close must not wait for its move.
        !(request.type === "EngineGame" && request.action.type === "Reply");
  const handled: Promise<void> = Promise.allSettled([answer])
    // A sender handles its answer in the same turn of the event loop in which it came.
    .then(() => new Promise<void>((nextTurn) => setTimeout(nextTurn)))
    .then(() => {
      onTheirWay.delete(handled);
    });
  // Even a second close must let Rust reap a child or finish publishing a file.
  const engineOperation =
    request.type === "EngineInventory" && request.action.type !== "List";
  onTheirWay.set(
    handled,
    engineOperation
      ? "engine"
      : request.type === "SaveBroadcastGames"
        ? "database"
        : changesBoards
          ? (game ?? "boards")
          : "background",
  );
  return answer;
}

/**
 * A game save waits for edits to that game. A checkpoint waits for all board actions.
 * The senders need a turn to apply their answers before the view can take its snapshot.
 */
export function answersOnTheirWay(
  scope: number | "boards" | "quit",
): Promise<void> | undefined {
  const pending = [];
  for (const [answer, action] of onTheirWay) {
    if (
      scope === action ||
      (scope === "boards" && typeof action === "number") ||
      (scope === "quit" && action !== "background")
    ) {
      pending.push(answer);
    }
  }
  return pending.length
    ? Promise.all(pending).then(() => undefined)
    : undefined;
}

/** Wait for board actions and, on exit, operations that own a file or process. */
export async function finishRequests(scope: "boards" | "quit" = "boards") {
  // Chessground delivers a completed move in a timer after the mouse event.
  await new Promise<void>((resolve) => setTimeout(resolve, 1));
  for (;;) {
    const pending = answersOnTheirWay(scope);
    if (!pending) return;
    await pending;
  }
}

/** Shows Rust's reason for waiting and gives up the tasks if the window is closed again. */
export async function prepareToClose(
  secondClose: AbortSignal,
  showWaiting: (message: string | null) => void,
) {
  const repeated = new Promise<void>((resolve) => {
    if (secondClose.aborted) resolve();
    else secondClose.addEventListener("abort", () => resolve(), { once: true });
  });
  async function waitForTasks() {
    // Chessground delivers a completed move in a timer after the mouse event.
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    while (!secondClose.aborted) {
      const { message } = await ask({ type: "PrepareToClose", abandon: false });
      if (secondClose.aborted) return;
      showWaiting(message);
      if (message === null && longRequests.size === 0) {
        if (onTheirWay.size === 0) return;
        // A picker can start a long task while another request is still pending.
        await Promise.race([repeated, ...onTheirWay.keys()]);
        continue;
      }
      // The close request can reach Rust before the request that started the task.
      const changed =
        message === null || longRequests.size === 0
          ? new Promise<void>((resolve) => setTimeout(resolve, 50))
          : Promise.race(longRequests).catch(() => {});
      await Promise.race([changed, repeated]);
    }
  }
  await Promise.race([waitForTasks(), repeated]);
  if (secondClose.aborted) {
    await ask({ type: "PrepareToClose", abandon: true });
    longRequests.clear();
    await finishRequests("quit");
  }
}
