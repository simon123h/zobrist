import {
  type Ref,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AccountRevision, type PageApp } from "../../component";
import { errorText } from "../../ipc";
import {
  type ChessComChange,
  type ChessComJob,
  cancelChessComImport,
  chessComImport,
  chessComSource,
  importChessComGames,
  openImported,
} from "./gameImports";
import styles from "./MyGamesPage.module.css";
import { OpenImported } from "./OpenImported";

const {
  panel,
  actions,
  action,
  refusal,
  savedName,
  nameForm,
  monthChoice,
  note,
} = styles;

const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
/** The year in which Chess.com opened. */
const firstYear = 2007;

type Source = { name: string | null } | { error: string };

type PanelProps = {
  job: ChessComJob | null;
  start: (name: string, month: string) => void;
  cancel: () => void;
};

function UsernameForm({
  disabled,
  problem,
  save,
}: {
  disabled: boolean;
  /** The id of the reason why the last name was refused. */
  problem: string | undefined;
  save: (name: string) => void;
}) {
  const [username, setUsername] = useState("");
  const name = username.trim();
  return (
    <form
      aria-label="Chess.com username"
      onSubmit={(event) => {
        event.preventDefault();
        if (name && !disabled) save(name);
      }}
    >
      <div className={nameForm}>
        <label>
          Public username
          <input
            type="text"
            required
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={username}
            readOnly={disabled}
            aria-invalid={!!problem}
            aria-describedby={problem}
            onChange={(event) => setUsername(event.target.value)}
          />
        </label>
      </div>
      <div className={actions}>
        <button
          type="submit"
          className="actionButton mainButton"
          disabled={disabled || !name}
        >
          Save username
        </button>
      </div>
    </form>
  );
}

function MonthForm({
  name,
  changing,
  job,
  start,
  cancel,
}: PanelProps & { name: string; changing: boolean }) {
  // The month of the last import stays chosen for a retry.
  const [year, setYear] = useState(job?.month.slice(0, 4) ?? "");
  const [month, setMonth] = useState(job?.month.slice(5) ?? "");
  const thisMonth = new Date().toISOString().slice(0, 7);
  const thisYear = Number(thisMonth.slice(0, 4));
  const chosen = year && month ? `${year}-${month}` : "";
  const future = chosen > thisMonth;
  const busy = !!job?.busy;
  // WebKit draws a month field as plain text on some systems, so there are two lists.
  return (
    <form
      aria-label="Public Chess.com games"
      onSubmit={(event) => {
        event.preventDefault();
        if (chosen && !future && !busy && !changing) start(name, chosen);
      }}
    >
      <p>
        Choose one month. New games go to the database of this username in
        Files.
      </p>
      <div className={monthChoice}>
        <label>
          Month
          <select
            required
            value={month}
            disabled={busy}
            onChange={(event) => setMonth(event.target.value)}
          >
            <option value="">Choose a month</option>
            {months.map((label, index) => (
              <option key={label} value={String(index + 1).padStart(2, "0")}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Year
          <select
            required
            value={year}
            disabled={busy}
            onChange={(event) => setYear(event.target.value)}
          >
            <option value="">Choose a year</option>
            {Array.from({ length: thisYear - firstYear + 1 }, (_, index) => (
              <option key={thisYear - index}>{thisYear - index}</option>
            ))}
          </select>
        </label>
      </div>
      {future && (
        <span role="alert" className={refusal}>
          This month has not started yet.
        </span>
      )}
      <div className={actions}>
        <button
          type="submit"
          className="actionButton mainButton"
          disabled={!chosen || future || busy || changing}
        >
          Import games
        </button>
        {busy && (
          <button
            type="button"
            className={action}
            disabled={job?.cancelling}
            onClick={cancel}
          >
            Cancel import
          </button>
        )}
      </div>
    </form>
  );
}

export function ChessComPanel({
  ref,
  source,
  changing,
  refused,
  change,
  retry,
  job,
  start,
  cancel,
  open,
}: PanelProps & {
  ref?: Ref<HTMLElement>;
  source: Source | undefined;
  /** The name is being saved or removed. */
  changing: boolean;
  /** Why the last change of the name was refused. */
  refused: string;
  change: (change: ChessComChange) => void;
  retry: () => void;
  open: (path: string) => void;
}) {
  const problem = useId();
  const saved = source && "name" in source ? source.name : undefined;
  // A running import keeps the name it started with, even if it has been removed since.
  const name = job?.busy ? job.name : saved;
  const report = job?.name === name ? job : null;
  const refusedChange = refused && (
    <p role="alert" className={refusal} id={problem}>
      {refused}
    </p>
  );
  return (
    <section ref={ref} className={panel} aria-label="Import from Chess.com">
      <h2>Import from Chess.com</h2>
      {name ? (
        <>
          <div className={savedName}>
            <p role="status">
              Public username <bdi>{name}</bdi>, not verified
            </p>
            {saved && (
              <button
                type="button"
                className={action}
                disabled={changing || !!job?.busy}
                aria-label="Remove Chess.com username"
                onClick={() =>
                  change({ type: "RemoveChessComSource", name: saved })
                }
              >
                Remove
              </button>
            )}
          </div>
          {refusedChange}
          <MonthForm
            name={name}
            changing={changing}
            job={report}
            start={start}
            cancel={cancel}
          />
        </>
      ) : source && "error" in source ? (
        <>
          <p role="alert" className={refusal}>
            {source.error}
          </p>
          <div className={actions}>
            <button type="button" className={action} onClick={retry}>
              Try again
            </button>
          </div>
        </>
      ) : source ? (
        <>
          <p role="status">No Chess.com username is saved.</p>
          <UsernameForm
            disabled={changing}
            problem={refused ? problem : undefined}
            save={(name) => change({ type: "SaveChessComSource", name })}
          />
          {refusedChange}
        </>
      ) : null}
      {report && (
        <output className={report.failed ? refusal : undefined}>
          {report.message}
        </output>
      )}
      {report?.path && <OpenImported path={report.path} open={open} />}
      <p className={note}>
        {saved
          ? "Removing the username keeps the games you already imported. "
          : saved === null &&
            "Saving does not verify the username or request games. "}
        Zobrist is not affiliated with Chess.com.
      </p>
    </section>
  );
}

/** The public games of one Chess.com name, a month at a time. */
export function ChessComImport({
  app,
  active,
}: {
  app: PageApp;
  active: boolean;
}) {
  const job = useSyncExternalStore(
    chessComImport.subscribe,
    chessComImport.current,
    chessComImport.current,
  );
  const accounts = useContext(AccountRevision);
  const [source, setSource] = useState<Source>();
  const [reads, setReads] = useState(0);
  const [changing, setChanging] = useState(false);
  const [refused, setRefused] = useState("");
  const section = useRef<HTMLElement>(null);
  const changed = useRef(false);

  // This reads the saved name only. No game is requested before the player asks.
  useEffect(() => {
    if (!active) {
      setRefused("");
      return;
    }
    if (changing) return;
    let current = true;
    chessComSource.read().then(
      (name) => {
        if (current) setSource({ name });
      },
      (cause) => {
        if (current) setSource({ error: errorText(cause) });
      },
    );
    return () => {
      current = false;
    };
  }, [active, accounts, reads, changing]);

  // The control that saved or removed the name is gone, so a keyboard goes on from the next one.
  useEffect(() => {
    if (!source || !changed.current) return;
    changed.current = false;
    if (document.activeElement === document.body)
      section.current
        ?.querySelector<HTMLElement>("form input, form select")
        ?.focus();
  }, [source]);

  async function change(next: ChessComChange) {
    setChanging(true);
    setRefused("");
    try {
      const name = await chessComSource.change(next);
      changed.current = true;
      setSource({ name });
    } catch (cause) {
      setRefused(errorText(cause));
    } finally {
      setChanging(false);
      app.tell("accountsChanged", undefined);
    }
  }

  return (
    <ChessComPanel
      job={job}
      start={(name, month) => void importChessComGames(name, month, app)}
      cancel={() => void cancelChessComImport()}
      open={(path) => openImported(path, app)}
      ref={section}
      source={source}
      changing={changing}
      refused={refused}
      change={(next) => void change(next)}
      retry={() => setReads(reads + 1)}
    />
  );
}
