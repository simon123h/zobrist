import { ArrowLeft, FilePlus2, Save, Share2 } from "lucide-react";
import {
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { Answered } from "../component";
import { firstPage } from "../controls/gameQuery";
import { IconButton } from "../controls/IconButton";
import { PgnProgress } from "../controls/PgnProgress";
import type { DatabaseEntry } from "../generated/DatabaseEntry";
import type { DatabaseImport } from "../generated/DatabaseImport";
import type { DatabaseMember } from "../generated/DatabaseMember";
import type { PgnReceiver } from "../generated/PgnReceiver";
import type { Response } from "../generated/Response";
import { ask, errorText } from "../ipc";
import { GameRows, PageTurner } from "./GameRows";
import styles from "./Phone.module.css";

const { page, bar, rows, row, detail, text, refusal, search } = styles;

type Listed = DatabaseEntry & {
  /** None for a file that cannot be read. */
  games: number | null;
};
type GamePage = Extract<Response, { type: "ListDatabaseGames" }>;

const counted = (count: number, one: string) =>
  `${count.toLocaleString("en")} ${one}${count === 1 ? "" : "s"}`;

/** The name of a database as the player reads it. */
export const titleOf = (name: string) => name.replace(/\.zobrist$/i, "");

/** What the player reads after an import. */
export function importReport({
  path,
  games,
  problems,
  firstProblem,
}: Pick<DatabaseImport, "path" | "games" | "problems" | "firstProblem">) {
  const name = titleOf(path.slice(path.lastIndexOf("/") + 1));
  const report = `Imported ${counted(games, "game")} into ${name}.`;
  if (problems === 0) return report;
  return `${report} ${counted(problems, "problem")}, the first in ${firstProblem}.`;
}

/** What the player reads after an export. An app that got the file shows that by itself. */
export const exportReport = (receiver: PgnReceiver, games: number | null) =>
  receiver === "File" && games !== null
    ? `Saved ${counted(games, "game")} as PGN.`
    : undefined;

/** The databases of the phone. An import goes on while the player is back at the board. A file that
    another app sends starts one as well, and `show` brings its page to the player. */
export function useDatabases(show: () => void) {
  /** No other app sends a file to the web app. */
  const receives = use(Answered)("TakeReceivedFile");
  const [databases, setDatabases] = useState<readonly Listed[]>();
  /** Where the player searches positions. It stays while other games come to the board. */
  const [searched, search] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const importing = useRef(false);
  const offering = useRef(false);
  /** How often the app said that a file came. */
  const heard = useRef(0);
  const [destination, setDestination] = useState<string>();
  /** A ZIP with several PGNs, until the player chooses one of them. */
  const [archive, setArchive] = useState<{
    source: string;
    members: readonly DatabaseMember[];
  }>();
  const [report, setReport] = useState<string>();
  const [problem, setProblem] = useState<string>();

  const load = useCallback(async () => {
    try {
      const { entries } = await ask({ type: "ListDatabases" });
      const paths = entries.map(({ path }) => path);
      const { games } = await ask({ type: "CountGames", paths });
      setDatabases(
        entries.map((entry, index) => ({
          ...entry,
          games: games[index] ?? null,
        })),
      );
    } catch (error) {
      setProblem(errorText(error));
    }
  }, []);

  function offer(next: typeof archive) {
    offering.current = next !== undefined;
    setArchive(next);
  }
  async function runImport(work: () => Promise<void>) {
    importing.current = true;
    setChoosing(true);
    setReport(undefined);
    setProblem(undefined);
    offer(undefined);
    try {
      await work();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setChoosing(false);
      setDestination(undefined);
      importing.current = false;
    }
  }
  async function convert(source: string, member?: DatabaseMember) {
    const { path } = await ask({ type: "PickNewDatabasePath", source });
    if (!path) return;
    setDestination(path);
    setReport(
      importReport(
        await ask({
          type: "ImportDatabase",
          source,
          ...(member && { member }),
          destination: path,
        }),
      ),
    );
    await load();
  }
  const importFrom = (give: () => Promise<string | null>) =>
    runImport(async () => {
      const source = await give();
      if (!source) return;
      if (!/\.zip$/i.test(source)) return convert(source);
      const { members } = await ask({
        type: "ListDatabaseMembers",
        path: source,
      });
      if (members.length > 1) offer({ source, members });
      else await convert(source, members[0]);
    });
  async function importPgn() {
    if (importing.current) return;
    await importFrom(
      async () => (await ask({ type: "PickDatabaseSource" })).path,
    );
    await receive();
  }
  async function importMember(member: DatabaseMember) {
    if (!archive) return;
    await runImport(() => convert(archive.source, member));
    await receive();
  }
  function closeArchive() {
    offer(undefined);
    void receive();
  }

  /** Imports the next file from another app. It waits for the end of an import and for the choice
      from a ZIP, because the next file replaces the copy that they read. */
  async function receive() {
    if (!receives || importing.current || offering.current) return;
    importing.current = true;
    const before = heard.current;
    const received = ask({ type: "TakeReceivedFile" });
    const answer = await received.catch(() => undefined);
    importing.current = false;
    if (answer && !answer.path) {
      // A file can come just after the answer that there is none.
      if (heard.current !== before) await receive();
      return;
    }
    show();
    await importFrom(async () => (await received).path);
    // Several files can wait. After a refusal the player reads the reason first.
    if (answer) await receive();
  }
  const hear = useEffectEvent(() => {
    heard.current += 1;
    void receive();
  });
  useEffect(() => {
    hear();
    addEventListener("filereceived", hear);
    return () => removeEventListener("filereceived", hear);
  }, []);
  return {
    databases,
    busy: choosing,
    destination,
    report,
    problem,
    load,
    importPgn,
    archive,
    importMember,
    closeArchive,
    searched,
    search,
  };
}

/** A page over the board. */
export function Page({
  title,
  back,
  tools,
  children,
}: {
  title: string;
  back: () => void;
  tools?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={page} aria-label={title}>
      <header className={bar}>
        <IconButton name="Back" icon={ArrowLeft} onClick={back} />
        <h1>{title}</h1>
        {tools}
      </header>
      {children}
    </section>
  );
}

/** The list of all databases, where a PGN file becomes a new one. */
export function DatabaseList({
  state,
  back,
  open,
}: {
  state: ReturnType<typeof useDatabases>;
  back: () => void;
  open: (database: DatabaseEntry) => void;
}) {
  const { databases, busy, destination, report, problem, load, archive } =
    state;
  useEffect(() => void load(), [load]);
  return (
    <Page
      title="Databases"
      back={back}
      tools={
        <IconButton
          name="Import PGN"
          icon={FilePlus2}
          disabled={busy}
          onClick={() => void state.importPgn()}
        />
      }
    >
      {problem && (
        <p className={`${text} ${refusal}`} role="alert">
          {problem}
        </p>
      )}
      {(report || busy) && (
        <div className={text} role="status">
          {report ?? (destination ? "Importing…" : "Opening the file…")}
          {destination && <PgnProgress destination={destination} />}
        </div>
      )}
      {archive && (
        <>
          <div className={text}>
            <p>This ZIP holds several PGN files. Choose one to import.</p>
            <button
              type="button"
              className="actionButton"
              onClick={state.closeArchive}
            >
              Cancel
            </button>
          </div>
          <ul className={rows} aria-label="PGN files in the ZIP">
            {archive.members.map((member) => (
              <li key={member.name}>
                <button
                  type="button"
                  className={row}
                  onClick={() => void state.importMember(member)}
                >
                  <span>{member.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {databases?.length === 0 && !busy && !archive && (
        <div className={text}>
          <p>
            There are no databases yet. Import a PGN file to make one. It stays
            on this device.
          </p>
          <button
            type="button"
            className="actionButton mainButton"
            onClick={() => void state.importPgn()}
          >
            Import PGN
          </button>
        </div>
      )}
      <ul className={rows} hidden={archive !== undefined}>
        {databases?.map((database) => (
          <li key={database.path}>
            <button
              type="button"
              className={row}
              disabled={database.games === null}
              onClick={() => open(database)}
            >
              <span>{titleOf(database.name)}</span>
              <span className={detail}>
                {database.games === null
                  ? "Cannot be read"
                  : counted(database.games, "game")}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Page>
  );
}

/** The games of one database. */
export function GameList({
  database,
  back,
  open,
}: {
  database: DatabaseEntry;
  back: () => void;
  open: (number: number) => void;
}) {
  const { path } = database;
  const [player, setPlayer] = useState("");
  const [number, setNumber] = useState(1);
  const [answer, setAnswer] = useState<GamePage | string>();
  useEffect(() => {
    let current = true;
    const show = (next: GamePage | string) => {
      if (current) setAnswer(next);
    };
    const query = {
      ...firstPage,
      player: player.trim() || null,
      page: number,
    };
    // Each search can read the whole database, so it waits until the player stops typing.
    const timer = setTimeout(
      () =>
        ask({ type: "ListDatabaseGames", path, query }).then(show, (error) =>
          show(errorText(error)),
        ),
      player ? 250 : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [path, player, number]);
  const found = typeof answer === "string" ? undefined : answer;
  const [exporting, setExporting] = useState(false);
  const [report, setReport] = useState<string>();
  const [problem, setProblem] = useState<string>();
  async function exportTo(receiver: PgnReceiver) {
    setExporting(true);
    setReport(undefined);
    setProblem(undefined);
    try {
      const { games } = await ask({ type: "ExportDatabase", path, receiver });
      setReport(exportReport(receiver, games));
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setExporting(false);
    }
  }
  return (
    <Page
      title={titleOf(database.name)}
      back={back}
      tools={
        <>
          <IconButton
            name="Save as PGN"
            icon={Save}
            disabled={exporting}
            onClick={() => void exportTo("File")}
          />
          <IconButton
            name="Share"
            icon={Share2}
            disabled={exporting}
            onClick={() => void exportTo("App")}
          />
        </>
      }
    >
      {problem && (
        <p className={`${text} ${refusal}`} role="alert">
          {problem}
        </p>
      )}
      {(report || exporting) && (
        <p className={text} role="status">
          {report ?? "Writing the PGN file…"}
        </p>
      )}
      <input
        type="search"
        className={search}
        aria-label="Find a player"
        placeholder="Find a player"
        value={player}
        onChange={(event) => {
          setPlayer(event.target.value);
          setNumber(1);
        }}
      />
      {typeof answer === "string" && (
        <p className={`${text} ${refusal}`} role="alert">
          {answer}
        </p>
      )}
      {found?.total === 0 && (
        <p className={text} role="status">
          {player.trim() ? "No game matches." : "This database has no games."}
        </p>
      )}
      <GameRows rows={found?.rows ?? []} open={(game) => open(game.number)} />
      <PageTurner page={number} total={found?.total ?? 0} turn={setNumber} />
    </Page>
  );
}
