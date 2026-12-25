import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PageApp } from "../../component";
import type { DatabaseEntry } from "../../generated/DatabaseEntry";
import { ask, errorText } from "../../ipc";
import styles from "./EventsPage.module.css";

const { dialog, actions } = styles;

export type SaveTarget = {
  snapshot: string;
  index: number | null;
  title: string;
};

export function SaveGames({
  target,
  app,
  close,
}: {
  target: SaveTarget;
  app: PageApp;
  close: (message?: string) => void;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const [choices, setChoices] = useState<DatabaseEntry[]>();
  const [path, choose] = useState("");
  const [error, report] = useState("");
  const [saving, setSaving] = useState(false);
  const { snapshot, index, title } = target;
  const heading =
    index === null ? "Save round to database" : "Save game to database";

  useLayoutEffect(() => {
    const element = panel.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    void Promise.all([
      ask({ type: "ListDatabases" }),
      ask({ type: "LibraryCards" }),
    ])
      .then(([{ entries }, { cards }]) =>
        setChoices(
          entries.map(({ path, name }) => ({
            path,
            name: cards[path]?.title || name,
          })),
        ),
      )
      .catch((cause) => report(errorText(cause)));
  }, []);

  async function save() {
    if (!path || saving) return;
    setSaving(true);
    report("");
    try {
      const { saved, skipped, error } = await ask({
        type: "SaveBroadcastGames",
        snapshot,
        index,
        path,
      });
      if (saved) app.tell("databaseWritten", { path });
      if (error) {
        report(error);
        return;
      }
      const message = saved === 1 ? "Saved 1 game." : `Saved ${saved} games.`;
      close(
        skipped ? `${message} ${skipped} already in this database.` : message,
      );
    } catch (cause) {
      report(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={panel}
      data-block-file-drop
      className={dialog}
      aria-label={heading}
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) close();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2>{heading}</h2>
        <p>{title}</p>
        {!choices && !error && <p role="status">Loading databases…</p>}
        {choices &&
          (choices.length === 0 ? (
            <p>Open or create a database in Files first.</p>
          ) : (
            <>
              <select
                aria-label="Database"
                value={path}
                onChange={(event) => choose(event.target.value)}
                disabled={saving}
              >
                <option value="" disabled>
                  Choose a database
                </option>
                {choices.map(({ path, name }) => (
                  <option key={path} value={path}>
                    {name} · {path}
                  </option>
                ))}
              </select>
              <p>
                Save the moves as shown. Games already in this database stay
                unchanged.
              </p>
            </>
          ))}
        {error && <p role="alert">{error}</p>}
        <div className={actions}>
          <button
            className="actionButton"
            type="button"
            disabled={saving}
            onClick={() => close()}
          >
            Cancel
          </button>
          <button
            className="actionButton mainButton"
            type="submit"
            disabled={!path || saving}
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
