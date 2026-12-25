import { useContext, useEffect, useRef, useState } from "react";
import { AccountRevision, type App } from "../../component";
import type { LichessRow } from "../../generated/LichessRow";
import { ask, errorText } from "../../ipc";
import styles from "./LichessSignIn.module.css";

const { signIn } = styles;

/** Stands in for an explorer answer until the player has connected Lichess, here or elsewhere. */
export function LichessSignIn({
  expired,
  app,
  onConnected,
}: {
  expired: boolean;
  app: App;
  onConnected: () => void;
}) {
  const accounts = useContext(AccountRevision);
  const first = useRef(accounts);
  const [row, setRow] = useState<LichessRow>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The saved connection still counts as connected, so only a change in User is worth a new lookup.
  const refused = expired && accounts === first.current;

  useEffect(() => {
    if (refused) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const { row } = await ask({ type: "LichessAccount", action: "State" });
        if (!current) return;
        setRow(row);
        if (row.state === "Waiting") timer = setTimeout(read, 150);
        else if (row.state === "Connected") onConnected();
      } catch (reason) {
        if (current) setError(errorText(reason));
      }
    }
    void read();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [accounts]);

  async function change(action: "Connect" | "Cancel") {
    setBusy(true);
    setError("");
    try {
      setRow((await ask({ type: "LichessAccount", action })).row);
      // Every place that shows the account follows the sign-in from here on, this one included.
      app.tell("accountsChanged", undefined);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  if (refused)
    return (
      <div className={signIn} role="status">
        <p role="status">
          Lichess no longer accepts the saved connection. Disconnect it in User
          and connect again.
        </p>
        <button
          type="button"
          onClick={() => app.tell("connectAccount", { service: "Lichess" })}
        >
          Open User
        </button>
      </div>
    );
  const problem = error || (row?.state === "Refused" && row.message);
  return (
    <div className={signIn} role="status">
      {row?.state === "Waiting" ? (
        <>
          <p role="status">Waiting for Lichess in your browser…</p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void change("Cancel")}
          >
            Cancel
          </button>
        </>
      ) : (
        <>
          <p role="status">
            Sign in to Lichess to see its moves and games here.
          </p>
          <button
            type="button"
            data-main
            disabled={busy}
            onClick={() => void change("Connect")}
          >
            Sign in with Lichess
          </button>
          <small>This also lets Zobrist read your studies.</small>
        </>
      )}
      {problem && <p role="alert">{problem}</p>}
    </div>
  );
}
