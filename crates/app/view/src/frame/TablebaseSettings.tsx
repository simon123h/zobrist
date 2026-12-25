import { Download, FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { DownloadProgress } from "../controls/DownloadProgress";
import type { TablebaseFiles } from "../generated/TablebaseFiles";
import type { TablebaseFilesAction } from "../generated/TablebaseFilesAction";
import { ask, errorText } from "../ipc";
import styles from "./PageArea.module.css";

const { library, folderPath, folderRow } = styles;

function megabytes(bytes: number) {
  return `${Number((bytes / 1e6).toFixed(bytes < 1e6 ? 2 : 0))} MB`;
}

export function TablebaseSettings({ onChange }: { onChange: () => void }) {
  const [files, setFiles] = useState<TablebaseFiles>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    let current = true;
    void ask({ type: "TablebaseFiles", action: "Inspect" }).then(
      (answer) => {
        if (current) setFiles(answer.files);
      },
      (reason) => {
        if (current) setError(errorText(reason));
      },
    );
    // A download goes on after its page has closed, so a new page takes it up.
    void ask({ type: "PollTablebaseDownload" }).then(
      ({ received }) => {
        if (current && received !== null) setDownloading(true);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, []);

  async function run(action: TablebaseFilesAction) {
    setBusy(true);
    setDownloading(action === "Download");
    setError("");
    try {
      setFiles((await ask({ type: "TablebaseFiles", action })).files);
      onChange();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
      setDownloading(false);
    }
  }

  async function poll() {
    const { received } = await ask({ type: "PollTablebaseDownload" });
    // The page that started this download has closed, so nobody else reads its result.
    if (received === null && !busy) await run("Inspect");
    return received ?? 0;
  }

  return (
    <section className={library} aria-label="Endgame tablebases">
      <h2>Endgame tablebases</h2>
      <p>
        Syzygy files on this computer give perfect endgame results without a
        connection. The tablebase tile and your local engines use them. An
        engine with a SyzygyPath of its own keeps it.
      </p>
      <fieldset disabled={busy || downloading || (!files && !error)}>
        <div className={folderPath}>
          {files?.folder ?? "Choose the folder with your .rtbw and .rtbz files"}
        </div>
        {files && files.files > 0 && (
          <p>
            {files.files.toLocaleString("en")}{" "}
            {files.files === 1 ? "file" : "files"} · endgames with up to{" "}
            {files.maxPieces} pieces
          </p>
        )}
        <div className={folderRow}>
          <button
            type="button"
            className="actionButton"
            onClick={() => run("Choose")}
          >
            <FolderOpen aria-hidden="true" />
            Choose folder…
          </button>
          {files && !files.folder && (
            <button
              type="button"
              className="actionButton"
              onClick={() => run("Download")}
            >
              <Download aria-hidden="true" />
              Download up to 5 pieces · {megabytes(files.downloadBytes)}
            </button>
          )}
          {files?.folder && (
            <button
              type="button"
              className="actionButton"
              onClick={() => run("Forget")}
            >
              Stop using these files
            </button>
          )}
        </div>
      </fieldset>
      {files && downloading && (
        <DownloadProgress
          bytes={files.downloadBytes}
          finishing="Checking the files…"
          poll={poll}
          cancel={async () =>
            (await ask({ type: "CancelTablebaseDownload" })).abandoned
          }
        />
      )}
      {files?.warning && <p role="alert">{files.warning}</p>}
      {error && <p role="alert">{error}</p>}
      <p>
        The download comes from Lichess and covers all endgames with up to 5
        pieces. Those with 6 pieces take another 160 GB, which you can fetch
        yourself. For positions without a file, the tile can ask Lichess.
      </p>
    </section>
  );
}
