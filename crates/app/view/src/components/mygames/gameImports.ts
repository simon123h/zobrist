import type { PageApp } from "../../component";
import { ask, errorText } from "../../ipc";

/** A task that goes on, with its message, while the player visits another page. */
function pageTask<Task>() {
  let task: Task | null = null;
  const changes = new EventTarget();
  return {
    current: () => task,
    show(next: Task | null) {
      task = next;
      changes.dispatchEvent(new Event("change"));
    },
    subscribe(hear: () => void) {
      changes.addEventListener("change", hear);
      return () => changes.removeEventListener("change", hear);
    },
  };
}

export type ImportJob = {
  busy: boolean;
  failed: boolean;
  message: string;
  /** The database that holds the games of a finished import. */
  path?: string | undefined;
};

type Imported = {
  added: number;
  skipped: number;
  leftOut: number;
  path: string;
};

const databaseTitle = (path: string) =>
  (path.split(/[\\/]/).pop() ?? "").replace(/\.zobrist$/i, "");

/** Without a single known game there may be no database yet. */
const holding = ({ added, skipped, path }: Imported) =>
  added + skipped > 0 ? path : undefined;

export function openImported(path: string, app: Pick<PageApp, "tell">) {
  app.tell("openDatabase", {
    path,
    title: databaseTitle(path),
    background: false,
  });
}

/** What the last import did, in the words the page shows. */
export function importReport({ added, skipped, leftOut, path }: Imported) {
  const games = (count: number) => `${count} ${count === 1 ? "game" : "games"}`;
  return [
    added > 0
      ? `Added ${games(added)} to ${databaseTitle(path)}.`
      : "No new games.",
    skipped > 0 && `Skipped ${games(skipped)} already in the database.`,
    leftOut > 0 &&
      `Left out ${games(leftOut)} that Zobrist could not read, such as a chess variant.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** An import or a download, with the name of the account it belongs to. */
export type LichessJob = ImportJob & { name: string };
export const lichessDownload = pageTask<LichessJob>();
export const lichessImport = pageTask<LichessJob>();

export async function importLichessGames(
  name: string,
  from: string,
  to: string,
  app: Pick<PageApp, "tell">,
) {
  if (lichessImport.current()?.busy) return;
  const show = (
    busy: boolean,
    failed: boolean,
    message: string,
    path?: string,
  ) => lichessImport.show({ name, busy, failed, message, path });
  show(true, false, "Importing games…");
  try {
    const answer = await ask({ type: "ImportLichessGames", name, from, to });
    show(false, false, importReport(answer), holding(answer));
    if (answer.added > 0) app.tell("databaseWritten", { path: answer.path });
    app.tell("libraryChanged", undefined);
  } catch (cause) {
    show(false, true, errorText(cause));
  }
}

export async function downloadLichessGames(
  name: string,
  from: string,
  to: string,
  app: Pick<PageApp, "tell">,
) {
  if (lichessDownload.current()?.busy) return;
  const show = (busy: boolean, failed: boolean, message: string) =>
    lichessDownload.show({ name, busy, failed, message });
  show(true, false, "Choose a PGN file…");
  try {
    const { path } = await ask({
      type: "PickPgnPath",
      choice: "File",
      folder: null,
    });
    if (path === null) {
      lichessDownload.show(null);
      return;
    }
    show(true, false, "Downloading games…");
    const { added, file, warning } = await ask({
      type: "DownloadLichessGames",
      name,
      from,
      to,
      path,
    });
    const count = `Added ${added} ${added === 1 ? "game" : "games"} to ${file}.`;
    show(false, false, warning ? `${count} ${warning}` : count);
    if (added > 0) app.tell("gamesWritten", { path });
  } catch (cause) {
    show(false, true, errorText(cause));
  }
}

export type ChessComChange =
  | { type: "SaveChessComSource"; name: string }
  | { type: "RemoveChessComSource"; name: string };
// On returning to the import, the first read must follow the player's last change.
let lastChange = Promise.resolve<unknown>(undefined);

/** The one public Chess.com name on this device. It proves no identity. */
export const chessComSource = {
  async read() {
    await lastChange.catch(() => {});
    return (await ask({ type: "ChessComSource" })).name;
  },
  change(change: ChessComChange) {
    const saved = ask(change).then(({ name }) => name);
    lastChange = saved;
    return saved;
  },
};

export type ChessComJob = ImportJob & {
  name: string;
  /** YYYY-MM */
  month: string;
  cancelling: boolean;
};
export const chessComImport = pageTask<ChessComJob>();
// An answer that arrives after its import was given up must not replace a newer message.
let attempt = 0;

export async function importChessComGames(
  name: string,
  month: string,
  app: Pick<PageApp, "tell">,
) {
  if (chessComImport.current()?.busy) return;
  const started = ++attempt;
  const show = (
    busy: boolean,
    failed: boolean,
    message: string,
    path?: string,
  ) => {
    if (attempt === started)
      chessComImport.show({
        name,
        month,
        busy,
        failed,
        message,
        path,
        cancelling: false,
      });
  };
  show(true, false, "Importing games…");
  try {
    const answer = await ask({ type: "ImportChessComGames", name, month });
    show(false, false, importReport(answer), holding(answer));
    if (answer.added > 0) app.tell("databaseWritten", { path: answer.path });
    app.tell("libraryChanged", undefined);
  } catch (cause) {
    show(false, true, errorText(cause));
  }
}

export async function cancelChessComImport() {
  const job = chessComImport.current();
  if (!job?.busy || job.cancelling) return;
  const started = attempt;
  chessComImport.show({ ...job, cancelling: true, message: "Cancelling…" });
  let refusal = "Could not cancel. The import may already be finishing.";
  try {
    const { cancelled } = await ask({ type: "CancelChessComImport" });
    const now = chessComImport.current();
    // The refused import can answer before the cancellation that refused it.
    if (cancelled && attempt === started && (now?.busy || now?.failed)) {
      ++attempt;
      chessComImport.show({
        ...job,
        busy: false,
        message: "Import cancelled. No games were added.",
      });
      return;
    }
  } catch (cause) {
    refusal = errorText(cause);
  }
  if (attempt === started && chessComImport.current()?.busy)
    chessComImport.show({ ...job, message: refusal });
}
