import { FileDown, FileText } from "lucide-react";
import { useState } from "react";
import type { PageApp } from "../../component";
import styles from "../../controls/CollectionPage.module.css";
import type { DatabaseMember } from "../../generated/DatabaseMember";
import { ask, errorText } from "../../ipc";
import {
  databaseName,
  importGames,
  MemberChoice,
  useDatabases,
} from "./DatabasesPage";
import page from "./Imports.module.css";
import { LatestImport } from "./LatestImport";

const { button, line, refusal } = styles;
const { head, pick, file, fileName } = page;

type Chosen = {
  source: string;
  members: DatabaseMember[];
  member: DatabaseMember | undefined;
};

/** Turns a PGN file, also a packed one, into a database of the library. */
export function PgnImport({ app }: { app: PageApp }) {
  const { activity } = useDatabases(false, false);
  const [chosen, setChosen] = useState<Chosen>();
  const [problem, setProblem] = useState("");
  const busy = activity !== "Ready";

  async function choose() {
    setProblem("");
    try {
      const { path } = await ask({ type: "PickDatabaseSource" });
      if (!path) return;
      const { members } = /\.zip$/i.test(path)
        ? await ask({ type: "ListDatabaseMembers", path })
        : { members: [] };
      setChosen({
        source: path,
        members,
        member: members.length === 1 ? members[0] : undefined,
      });
    } catch (cause) {
      setProblem(errorText(cause));
    }
  }

  function start({ source, member }: Chosen, choosePlace: boolean) {
    importGames(
      "PGN file",
      databaseName(member?.name ?? source),
      { type: "ImportDatabase", source, ...(member && { member }) },
      { choosePlace },
    );
  }

  const undecided = !!chosen && chosen.members.length > 1 && !chosen.member;
  return (
    <section aria-label="PGN file">
      <div className={head}>
        <h2>PGN file</h2>
      </div>
      <p className={line}>
        Turns a file into a database that opens fast and can be searched by
        position. The file itself stays unchanged.
      </p>
      <div className={pick}>
        <FileDown aria-hidden="true" />
        <span>A .pgn, .zip or .pgn.zst file</span>
        <button
          type="button"
          className={chosen ? button : "actionButton mainButton"}
          disabled={busy}
          onClick={() => void choose()}
        >
          Choose file…
        </button>
      </div>
      {problem && (
        <p className={refusal} role="alert">
          {problem}
        </p>
      )}
      {chosen && (
        <div className={file}>
          <FileText aria-hidden="true" />
          <div className={fileName}>
            <strong>{chosen.source.split(/[\\/]/).pop()}</strong>
            <small>
              {undecided
                ? "This file holds several PGN files. Choose one."
                : `Becomes the database “${databaseName(
                    chosen.member?.name ?? chosen.source,
                  )}”`}
            </small>
          </div>
          <button
            type="button"
            className={button}
            disabled={busy || undecided}
            onClick={() => start(chosen, true)}
          >
            Choose place…
          </button>
          <button
            type="button"
            className="actionButton mainButton"
            disabled={busy || undecided}
            onClick={() => start(chosen, false)}
          >
            Import
          </button>
          {chosen.members.length > 1 && (
            <MemberChoice
              members={chosen.members}
              choice={chosen.member}
              choose={(member) => setChosen({ ...chosen, member })}
            />
          )}
        </div>
      )}
      <LatestImport place="PGN file" app={app} />
      <p className={line}>To read or edit a PGN file as it is, use Open.</p>
    </section>
  );
}
