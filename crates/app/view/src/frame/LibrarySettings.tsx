import { FolderOpen, FolderSymlink } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { LibraryAction } from "../generated/LibraryAction";
import type { LibraryFolder } from "../generated/LibraryFolder";
import type { LibraryResult } from "../generated/LibraryResult";
import type { PreviousProfile } from "../generated/PreviousProfile";
import { ask, errorText } from "../ipc";
import styles from "./PageArea.module.css";

const { library, folderPath, folderRow, folders: folderLinks } = styles;
const folders: LibraryFolder[] = [
  "Games",
  "Databases",
  "Repertoires",
  "Analyses",
  "Exports",
  "Backups",
];

export function LibrarySettings({
  onAccountChange,
}: {
  onAccountChange: () => void;
}) {
  const [location, setLocation] =
    useState<Extract<LibraryResult, { type: "Location" }>>();
  const [profiles, setProfiles] = useState<PreviousProfile[]>();
  const [identifier, setIdentifier] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const locationsLegend = useId();
  const dataLegend = useId();
  const importLegend = useId();
  const selected = profiles?.find(
    (profile) => profile.identifier === identifier,
  );

  useEffect(() => {
    let current = true;
    void ask({ type: "LocalLibrary", action: "Location" }).then(
      ({ result }) => {
        if (current && result.type === "Location") setLocation(result);
      },
      (error) => {
        if (current) setMessage(errorText(error));
      },
    );
    return () => {
      current = false;
    };
  }, []);

  function select(source: string) {
    setIdentifier(source);
    setConfirmation("");
    setMessage("");
  }

  async function run(action: LibraryAction) {
    setBusy(true);
    setMessage("");
    setConfirmation("");
    try {
      const { result } = await ask({ type: "LocalLibrary", action });
      switch (result.type) {
        case "Location":
          setLocation(result);
          break;
        case "Sources":
          select("");
          setProfiles(result.profiles);
          break;
        case "Confirm":
          setConfirmation(result.name);
          break;
        case "Message":
          setMessage(result.text);
          if (typeof action === "object" && "ImportLichess" in action)
            onAccountChange();
          break;
      }
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={library} aria-label="Local library">
      <h2>Local library</h2>
      <fieldset disabled={busy || !location} aria-labelledby={locationsLegend}>
        <legend id={locationsLegend}>File locations</legend>
        <p>New files start here. Existing files stay where they are.</p>
        <div className={folderPath}>
          {location?.folder ?? "Choose a folder for new files"}
        </div>
        <div className={folderRow}>
          <button
            type="button"
            className="actionButton"
            onClick={() => run("Choose")}
          >
            <FolderOpen aria-hidden="true" />
            Choose folder…
          </button>
          {location?.folder && (
            <button
              type="button"
              className="actionButton"
              onClick={() => run({ Open: null })}
            >
              <FolderSymlink aria-hidden="true" />
              Open folder
            </button>
          )}
          {location?.custom && (
            <button
              type="button"
              className="actionButton"
              onClick={() => run("Default")}
            >
              Use default
            </button>
          )}
        </div>
        {location?.warning && <p role="alert">{location.warning}</p>}
        {location?.folder && (
          <fieldset className={folderLinks}>
            <legend>Open or create a subfolder</legend>
            {folders.map((folder) => (
              <button
                key={folder}
                type="button"
                onClick={() => run({ Open: folder })}
              >
                {folder}
              </button>
            ))}
          </fieldset>
        )}
      </fieldset>
      {location && (
        <fieldset disabled={busy} aria-labelledby={dataLegend}>
          <legend id={dataLegend}>App data</legend>
          <p>
            Open boards, file lists, earlier states and training progress. To
            back up, close Zobrist and copy this folder. Your games and
            databases are in their own folders, so copy those too.
          </p>
          <div className={folderPath}>{location.data}</div>
          <div className={folderRow}>
            <button
              type="button"
              className="actionButton"
              onClick={() => run("OpenData")}
            >
              <FolderSymlink aria-hidden="true" />
              Open data folder
            </button>
          </div>
          <p>This folder can hold your sign-ins. Keep copies private.</p>
        </fieldset>
      )}
      <fieldset disabled={busy || !location} aria-labelledby={importLegend}>
        <legend id={importLegend}>Profile import</legend>
        <p>
          Bring references or a Lichess connection over from another profile.
        </p>
        <details
          onToggle={(event) => {
            if (!event.currentTarget.open) {
              select("");
              setProfiles(undefined);
            }
          }}
        >
          <summary>Import from a previous profile</summary>
          <p>Active profile · {location?.profile}</p>
          <p>
            Add missing database and PGN references, favourites and saved
            searches. Keep current entries on conflict. Programs, boards and
            history stay in their profiles.
          </p>
          <div className={folderRow}>
            <button
              type="button"
              className="actionButton"
              onClick={() => run("PreviousProfiles")}
            >
              {profiles ? "Scan again" : "Find profiles"}
            </button>
            {profiles &&
              (profiles.length === 0 ? (
                <span>No other profiles found.</span>
              ) : (
                <select
                  aria-label="Previous profile"
                  value={identifier}
                  onChange={(event) => select(event.target.value)}
                >
                  <option value="">Choose a source…</option>
                  {profiles.map((profile) => (
                    <option value={profile.identifier} key={profile.identifier}>
                      {profile.identifier}
                    </option>
                  ))}
                </select>
              ))}
          </div>
          {selected && (
            <>
              <p>
                Databases · {selected.databases ?? "unreadable"}　PGNs and
                folders · {selected.files ?? "unreadable"}
              </p>
              <div className={folderRow}>
                <button
                  type="button"
                  className="actionButton"
                  disabled={
                    selected.databases === null ||
                    selected.files === null ||
                    !(selected.databases || selected.files)
                  }
                  onClick={() => run({ Merge: identifier })}
                >
                  Import references
                </button>
                {selected.accountFile && (
                  <button
                    type="button"
                    className="actionButton"
                    onClick={() => run({ ReviewLichess: identifier })}
                  >
                    Review Lichess connection
                  </button>
                )}
              </div>
              {confirmation && (
                <>
                  <p>
                    Use the Lichess connection for{" "}
                    <strong>{confirmation}</strong> in this profile? Both
                    profiles will use the same connection. Disconnecting either
                    one disconnects both.
                  </p>
                  <div className={folderRow}>
                    <button
                      className="actionButton"
                      type="button"
                      onClick={() => run({ ImportLichess: identifier })}
                    >
                      Import connection
                    </button>
                    <button
                      className="actionButton"
                      type="button"
                      onClick={() => setConfirmation("")}
                    >
                      Cancel
                    </button>
                  </div>
                </>
              )}
            </>
          )}
        </details>
      </fieldset>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
