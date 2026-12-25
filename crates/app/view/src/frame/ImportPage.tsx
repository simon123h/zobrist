import {
  BookOpen,
  FileText,
  type LucideIcon,
  UserRoundCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { ImportChoice, ImportPlace } from "../component";
import type { LibraryAction } from "../generated/LibraryAction";
import type { LibraryResult } from "../generated/LibraryResult";
import { ask, errorText } from "../ipc";
import styles from "./ImportPage.module.css";
import type { Listed } from "./PageArea";

const { page, places: placeList, content, switcher, folder, refusal } = styles;

const places: { name: ImportPlace; detail: string; icon: LucideIcon }[] = [
  { name: "Lichess", detail: "Studies and your games", icon: BookOpen },
  { name: "Chess.com", detail: "Your games", icon: UserRoundCheck },
  { name: "PGN file", detail: "Also .zip and .zst", icon: FileText },
];

/** Every way to bring games in, by the place that they come from. */
export function ImportPage({
  pages,
  active,
  chosen,
  choose,
}: {
  pages: readonly Listed[];
  active: boolean;
  chosen: ImportChoice;
  choose: (choice: ImportChoice) => void;
}) {
  const parts = pages.flatMap(({ component, app }) =>
    (component.imports ?? []).map((offered) => ({ ...offered, app })),
  );
  const partsOf = (place: ImportPlace) =>
    parts.filter((offered) => offered.place === place);
  const beside = partsOf(chosen.place);
  const keyOf = ({ place, part }: ImportChoice) => `${place} ${part}`;
  // A part asks its site for lists, so it starts only once the player looks at it.
  const [visited, setVisited] = useState<readonly string[]>([]);
  if (!visited.includes(keyOf(chosen))) setVisited([...visited, keyOf(chosen)]);
  return (
    <div className={page}>
      <ul className={placeList} aria-label="Import from">
        {places.map(({ name, detail, icon: Icon }) => (
          <li key={name}>
            <button
              type="button"
              aria-current={name === chosen.place ? "true" : undefined}
              onClick={() => {
                const first = partsOf(name)[0];
                if (first && name !== chosen.place)
                  choose({ place: name, part: first.part });
              }}
            >
              <Icon aria-hidden="true" />
              <span>
                {name}
                <small>{detail}</small>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <div className={content}>
        {beside.length > 1 && (
          <fieldset className={switcher} aria-label={chosen.place}>
            {beside.map(({ place, part }) => (
              <button
                key={part}
                type="button"
                aria-pressed={part === chosen.part}
                onClick={() => choose({ place, part })}
              >
                {part}
              </button>
            ))}
          </fieldset>
        )}
        {/* A hidden part stays mounted, so its list and its choice outlast a look at another. */}
        {parts
          .filter((offered) => visited.includes(keyOf(offered)))
          .map(({ view: Part, app, ...offered }) => (
            <div key={keyOf(offered)} hidden={keyOf(offered) !== keyOf(chosen)}>
              <Part app={app} active={active} />
            </div>
          ))}
        <DatabaseFolder active={active} />
      </div>
    </div>
  );
}

/** Where a database goes when the player is not asked for a place. */
function DatabaseFolder({ active }: { active: boolean }) {
  const [location, setLocation] =
    useState<Extract<LibraryResult, { type: "Location" }>>();
  const [problem, setProblem] = useState("");
  async function run(action: LibraryAction) {
    setProblem("");
    try {
      const { result } = await ask({ type: "LocalLibrary", action });
      if (result.type === "Location") setLocation(result);
    } catch (cause) {
      setProblem(errorText(cause));
    }
  }
  useEffect(() => {
    if (active) void run("Location");
  }, [active]);
  if (!location) return problem && <p className={refusal}>{problem}</p>;
  // Without a usable library the databases go beside the app's own data.
  const library = location.warning === null ? location.folder : null;
  return (
    <footer className={folder}>
      <p>
        New databases go to the folder Databases in{" "}
        <bdi>{library ?? location.data}</bdi>
      </p>
      <button
        type="button"
        className="actionButton"
        onClick={() => void run("Choose")}
      >
        Change…
      </button>
      <button
        type="button"
        className="actionButton"
        onClick={() =>
          void run(library === null ? "OpenData" : { Open: "Databases" })
        }
      >
        Open folder
      </button>
      {(problem || location.warning) && (
        <p role="alert" className={refusal}>
          {problem || location.warning}
        </p>
      )}
    </footer>
  );
}
