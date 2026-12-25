import {
  ClipboardPaste,
  Database,
  Download,
  FilePlus2,
  Folder,
  FolderOpen,
  Grid2X2Plus,
  History,
  Link2,
} from "lucide-react";
import { use, useRef } from "react";
import { Answered, type FileListing } from "../component";
import type { MenuEntries } from "../controls/Menu";
import { PageToolbar, ToolbarMenu } from "../controls/PageToolbar";
import styles from "../controls/PageToolbar.module.css";
import type { DesktopRequest } from "../generated/DesktopRequest";

const { trigger } = styles;
export type Panel = "paste" | "link" | "recent";

export function FilesToolbar({
  databases,
  pgn,
  show,
  setup,
  importing,
  setImporting,
}: {
  databases: FileListing;
  pgn: FileListing;
  show: (panel: Panel) => void;
  setup: () => void;
  /** The Import page is in place of the files. */
  importing: boolean;
  setImporting: (importing: boolean) => void;
}) {
  const toolbar = useRef<HTMLDivElement>(null);
  const answered = use(Answered);
  /** These entries, if the request that they begin with has an answer. */
  const where = (type: DesktopRequest["type"], entries: MenuEntries) =>
    answered(type) ? entries : [];
  const reveal = (action: () => void) => () => {
    toolbar.current?.closest("main")?.scrollTo(0, 0);
    // What an entry shows stands on Files, not on the Import page.
    setImporting(false);
    action();
  };
  const open: MenuEntries = [
    ...where("PickCollectionFile", [
      {
        name: "Open file…",
        icon: FolderOpen,
        disabled: databases.busy,
        run: reveal(databases.open),
      },
    ]),
    ...where("PickPgnPath", [
      {
        name: "Open folder…",
        icon: Folder,
        disabled: pgn.busy,
        run: reveal(pgn.open),
      },
      { separator: "board" },
    ]),
    ...where("OpenPgnText", [
      {
        name: "Paste PGN…",
        icon: ClipboardPaste,
        disabled: false,
        run: reveal(() => show("paste")),
      },
    ]),
    ...where("OpenGameLink", [
      {
        name: "Open Lichess link…",
        icon: Link2,
        disabled: false,
        run: reveal(() => show("link")),
      },
    ]),
    ...where("GetRecentFiles", [
      {
        name: "Recent files & boards",
        icon: History,
        disabled: false,
        run: reveal(() => show("recent")),
      },
    ]),
  ];
  const create: MenuEntries = [
    ...where("PickNewDatabasePath", [
      {
        name: "New database…",
        icon: Database,
        disabled: databases.busy,
        run: reveal(databases.create),
      },
    ]),
    ...where("PickPgnPath", [
      {
        name: "New PGN…",
        icon: FilePlus2,
        disabled: pgn.busy,
        run: reveal(pgn.create),
      },
    ]),
    ...where("SetStartPosition", [
      {
        name: "Set up position…",
        icon: Grid2X2Plus,
        disabled: false,
        run: setup,
      },
    ]),
  ];
  return (
    <PageToolbar name="Files" ref={toolbar}>
      <ToolbarMenu name="Open" icon={FolderOpen} entries={open} />
      <ToolbarMenu name="New" entries={create} />
      {answered("ImportDatabase") && (
        <button
          type="button"
          className={trigger}
          aria-pressed={importing}
          onClick={() => {
            toolbar.current?.closest("main")?.scrollTo(0, 0);
            setImporting(!importing);
          }}
        >
          <Download aria-hidden="true" />
          Import
        </button>
      )}
    </PageToolbar>
  );
}
