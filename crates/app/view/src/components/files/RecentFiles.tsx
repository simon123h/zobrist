import { ArrowRight, FileText, FolderInput } from "lucide-react";
import { use, useEffect, useState } from "react";
import { Answered } from "../../component";
import type { CollectionEntry } from "../../generated/CollectionEntry";
import { ask, errorText } from "../../ipc";
import styles from "./RecentFiles.module.css";

const { recent, path } = styles;
const readers = new Set<() => void>();

// Home can already be visible when a file finishes opening on Files.
export function fileWasOpened() {
  for (const read of readers) read();
}

type Props = {
  onOpen: (entry: CollectionEntry, background?: boolean) => void;
};

export function RecentFiles({ onOpen }: Props) {
  const onDisk = use(Answered)("PickPgnPath");
  const [files, setFiles] = useState<CollectionEntry[] | string>();
  useEffect(() => {
    let latest = 0;
    const read = async () => {
      const request = ++latest;
      const result = await ask({ type: "GetRecentFiles" }).then(
        ({ entries }) => entries,
        errorText,
      );
      if (request === latest) setFiles(result);
    };
    readers.add(read);
    void read();
    return () => {
      ++latest;
      readers.delete(read);
    };
  }, []);

  return (
    <div>
      <section className={recent} aria-label="Recent files">
        <h2>Recent files</h2>
        {typeof files === "string" ? (
          <p role="alert">{files}</p>
        ) : files?.length === 0 ? (
          <div className="emptyState">
            <FolderInput aria-hidden="true" />
            <p>No recent files yet.</p>
            {onDisk && (
              <span>Drop a PGN anywhere in this window to open it.</span>
            )}
          </div>
        ) : files ? (
          <ol>
            {files.map((entry) => (
              <li key={entry.path}>
                <button
                  type="button"
                  title={onDisk ? entry.path : undefined}
                  onClick={() => onOpen(entry)}
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1) onOpen(entry, true);
                  }}
                >
                  <FileText aria-hidden="true" />
                  <div>
                    <span>{entry.name}</span>
                    {onDisk && <span className={path}>{entry.path}</span>}
                  </div>
                  <ArrowRight aria-hidden="true" />
                </button>
              </li>
            ))}
          </ol>
        ) : null}
      </section>
    </div>
  );
}
