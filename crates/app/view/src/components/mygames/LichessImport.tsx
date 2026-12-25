import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { AccountRevision, type PageApp } from "../../component";
import { DateRange, reversedDates } from "../../controls/DateRange";
import type { LichessRow } from "../../generated/LichessRow";
import { ask, errorText } from "../../ipc";
import {
  downloadLichessGames,
  importLichessGames,
  type LichessJob,
  lichessDownload,
  lichessImport,
  openImported,
} from "./gameImports";
import styles from "./MyGamesPage.module.css";
import { OpenImported } from "./OpenImported";

const { refusal, panel, actions, action } = styles;

export function LichessPanel({
  account,
  error,
  job,
  download,
  start,
  startDownload,
  connect,
  open,
}: {
  account: LichessRow | undefined;
  error: string;
  job: LichessJob | null;
  download: LichessJob | null;
  start: (name: string, from: string, to: string) => void;
  startDownload: (name: string, from: string, to: string) => void;
  connect: () => void;
  open: (path: string) => void;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const reversed = reversedDates(from, to);
  const busy = !!job?.busy || !!download?.busy;
  const disabled = !from || !to || reversed || busy;
  const connected =
    !error && account?.state === "Connected" ? account.name : undefined;
  // A result belongs to its account. A running task stays in view under any account.
  const status = (
    <>
      {job && (job.busy || job.name === connected) && (
        <output className={job.failed ? refusal : undefined}>
          {job.name === connected ? job.message : `${job.name}: ${job.message}`}
        </output>
      )}
      {job?.path && job.name === connected && (
        <OpenImported path={job.path} open={open} />
      )}
      {download && (download.busy || download.name === connected) && (
        <span role="status" className={download.failed ? refusal : undefined}>
          {download.name}: {download.message}
        </span>
      )}
    </>
  );
  return (
    <section className={panel} aria-label="Import from Lichess">
      <h2>Import from Lichess</h2>
      {error ? (
        <p role="alert" className={refusal}>
          {error}
        </p>
      ) : account?.state === "Connected" ? (
        <>
          <p role="status">Connected as {account.name}</p>
          <form
            aria-label="Public Lichess games"
            onSubmit={(event) => {
              event.preventDefault();
              if (!disabled) start(account.name, from, to);
            }}
          >
            <p>
              Choose the first and the last day in UTC. Import adds the new
              games to the database of this account in Files. Download adds the
              games to a PGN file you choose, and overlapping downloads can add
              the same game twice.
            </p>
            <DateRange
              from={from}
              to={to}
              disabled={busy}
              onChange={(start, end) => {
                setFrom(start);
                setTo(end);
              }}
            />
            {reversed && (
              <span role="alert" className={refusal}>
                From must be on or before To.
              </span>
            )}
            <div className={actions}>
              <button
                type="submit"
                className="actionButton mainButton"
                disabled={disabled}
              >
                Import games
              </button>
              <button
                type="button"
                className={action}
                disabled={disabled}
                onClick={() => startDownload(account.name, from, to)}
              >
                Download games
              </button>
            </div>
            {status}
          </form>
        </>
      ) : account ? (
        <>
          <p role="status">
            No Lichess account is connected. Connect it in User, then return
            here.
          </p>
          <div className={actions}>
            <button type="button" className={action} onClick={connect}>
              Open User
            </button>
          </div>
        </>
      ) : null}
      {connected === undefined && status}
    </section>
  );
}

/** The games of the connected Lichess account, a range of dates at a time. */
export function LichessImport({
  app,
  active,
}: {
  app: PageApp;
  active: boolean;
}) {
  const accounts = useContext(AccountRevision);
  const job = useSyncExternalStore(
    lichessImport.subscribe,
    lichessImport.current,
    lichessImport.current,
  );
  const download = useSyncExternalStore(
    lichessDownload.subscribe,
    lichessDownload.current,
    lichessDownload.current,
  );
  const [account, setAccount] = useState<LichessRow>();
  const [error, setError] = useState("");

  // This reads the saved link only. No game is requested before the player asks.
  useEffect(() => {
    if (!active) return;
    let current = true;
    setAccount(undefined);
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const { name, pending } = await ask({ type: "LichessStudyAccount" });
        if (!current) return;
        if (pending) timer = setTimeout(read, 500);
        else
          setAccount(
            name ? { state: "Connected", name } : { state: "NotConnected" },
          );
        setError("");
      } catch (cause) {
        if (current) setError(errorText(cause));
      }
    }
    void read();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [active, accounts]);

  return (
    <LichessPanel
      account={account}
      error={error}
      job={job}
      download={download}
      start={(name, from, to) => void importLichessGames(name, from, to, app)}
      startDownload={(name, from, to) =>
        void downloadLichessGames(name, from, to, app)
      }
      connect={() => app.tell("connectAccount", { service: "Lichess" })}
      open={(path) => openImported(path, app)}
    />
  );
}
