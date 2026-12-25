import { Download, Trash2 } from "lucide-react";
import {
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { PageApp } from "../../component";
import { DownloadProgress } from "../../controls/DownloadProgress";
import exercisePage from "../../controls/ExercisePage.module.css";
import { IconButton } from "../../controls/IconButton";
import { PageToolbar, ToolbarChoice } from "../../controls/PageToolbar";
import type { PuzzlePackage } from "../../generated/PuzzlePackage";
import type { PuzzleStart } from "../../generated/PuzzleStart";
import { ask, errorText } from "../../ipc";
import { showGame } from "./Positions";
import { type PuzzleSource, Puzzles } from "./Puzzles";
import styles from "./TacticsPage.module.css";

const { page } = exercisePage;
const { game, packages: packageList, size, title } = styles;

/** The ratings of a package, with its part where the range has several. */
export function ratings({
  minRating,
  maxRating,
  part,
}: Pick<PuzzlePackage, "minRating" | "maxRating" | "part">) {
  const range =
    maxRating === null
      ? `${minRating} and up`
      : minRating === 0
        ? `Up to ${maxRating}`
        : `${minRating}–${maxRating}`;
  return part === 1 ? range : `${range}, part ${part}`;
}

/** Another part comes up for download once the player has the one before it. */
export function offered(packages: readonly PuzzlePackage[], loading?: string) {
  return packages.filter(
    ({ id, minRating, part, downloaded }) =>
      downloaded ||
      id === loading ||
      part === 1 ||
      packages.some(
        (other) =>
          other.minRating === minRating &&
          other.part === part - 1 &&
          other.downloaded,
      ),
  );
}

type State = {
  /** The packages of ready-made puzzles. A device that cannot open any has no list. */
  packages: PuzzlePackage[] | null;
  /** The package that is on its way. */
  loading?: string | undefined;
  /** Why the list did not come. */
  unread?: string | undefined;
  /** Why the last step with a package failed. */
  problem?: string | undefined;
};

/**
 * Every pane with this page shows the same packages, and a download goes on while the player looks
 * at another page.
 */
let state: State = { packages: null };
const listeners = new Set<() => void>();
function change(next: Partial<State>) {
  state = { ...state, ...next };
  for (const notify of listeners) notify();
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

export const packageStore = {
  state: () => state,
  async read() {
    try {
      const { packages } = await ask({ type: "ListPuzzlePackages" });
      change({ packages, unread: undefined });
    } catch (cause) {
      change({ unread: errorText(cause) });
    }
  },
  async download(id: string) {
    if (state.loading !== undefined) return;
    change({ loading: id, problem: undefined });
    try {
      await ask({ type: "DownloadPuzzlePackage", id });
    } catch (cause) {
      change({ problem: errorText(cause) });
    }
    await packageStore.read();
    change({ loading: undefined });
  },
  async remove(id: string) {
    change({ problem: undefined });
    try {
      await ask({ type: "RemovePuzzlePackage", id });
    } catch (cause) {
      change({ problem: errorText(cause) });
    }
    await packageStore.read();
  },
  /** Tells why a package did not open. A damaged one is no longer among the downloaded ones. */
  async refuse(cause: unknown) {
    change({ problem: errorText(cause) });
    await packageStore.read();
  },
  /** The player has gone on to something else. */
  forgetProblem: () => change({ problem: undefined }),
};

export function usePackages(active: boolean) {
  useEffect(() => {
    if (active) void packageStore.read();
  }, [active]);
  return useSyncExternalStore(subscribe, packageStore.state);
}

export function PackageList({
  packages,
  loading,
  download,
  remove,
  solve,
}: {
  packages: readonly PuzzlePackage[];
  /** The package that is on its way. */
  loading: string | undefined;
  download: (id: string) => void;
  remove: (id: string) => void;
  solve: (id: string) => void;
}) {
  const lastUsed = useRef<Element>(undefined);
  const row = useRef<Element>(null);
  useEffect(() => {
    // The button of the last step is gone, so the focus goes to the next one for the same package.
    if (!lastUsed.current || lastUsed.current.isConnected) return;
    lastUsed.current = undefined;
    if (document.activeElement === document.body)
      row.current?.querySelector("button")?.focus();
  });
  const remember = ({ target }: SyntheticEvent) => {
    if (!(target instanceof Element)) return;
    lastUsed.current = target;
    row.current = target.closest("li");
  };
  return (
    <section
      className={packageList}
      aria-label="Ready-made puzzles"
      onFocus={remember}
      onClickCapture={remember}
    >
      <h2>Ready-made puzzles</h2>
      <p>
        Choose puzzles by their rating on Lichess. One that you solve comes back
        after some days, and one that you miss stays in the list. Your results
        stay in this browser.
      </p>
      <ul>
        {offered(packages, loading).map((offer) => {
          const { id, puzzles, bytes, downloaded } = offer;
          const name = ratings(offer);
          return (
            <li key={id}>
              <strong>{name}</strong>
              <span className={size}>
                {puzzles.toLocaleString("en")} puzzles
                {!downloaded && ` · ${(bytes / 1e6).toFixed(1)} MB`}
              </span>
              {loading === id ? (
                <DownloadProgress
                  bytes={bytes}
                  finishing="Checking the puzzles…"
                  poll={async () =>
                    (await ask({ type: "PollPuzzleDownload" })).download
                      ?.received ?? 0
                  }
                  cancel={async () => {
                    await ask({ type: "CancelPuzzleDownload" });
                    return true;
                  }}
                />
              ) : downloaded ? (
                <>
                  <button
                    type="button"
                    className="actionButton"
                    aria-label={`Solve ${name}`}
                    onClick={() => solve(id)}
                  >
                    Solve
                  </button>
                  <IconButton
                    name={`Delete ${name}`}
                    title="Delete the download. Your results stay."
                    icon={Trash2}
                    onClick={() => remove(id)}
                  />
                </>
              ) : (
                <button
                  type="button"
                  className="actionButton"
                  aria-label={`Download ${name}`}
                  disabled={loading !== undefined}
                  onClick={() => download(id)}
                >
                  <Download aria-hidden="true" />
                  Download
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <p className={game}>
        The puzzles and their ratings come from the open database of Lichess
        (CC0).
      </p>
    </section>
  );
}

function packagePuzzles(id: string, total: number): PuzzleSource {
  return {
    async look(from, all) {
      const { puzzles, known, due, next } = await ask({
        type: "ListPackagePuzzles",
        id,
        from,
        all,
      });
      return {
        found: puzzles,
        next,
        seen: next === null ? total : next - 1,
        known: { count: known, due },
      };
    },
    answer: (question) => ask({ type: "AnswerPackagePuzzle", id, ...question }),
    open: (app, number) =>
      showGame(app, ask({ type: "OpenPackagePuzzle", id, number }), number),
    waiting: (from) =>
      `Looking for puzzles from number ${from.toLocaleString("en")} on…`,
    empty: <p>There are no puzzles from this rating on.</p>,
  };
}

/** The puzzles of a downloaded package, from the rating that the player chooses. */
export function PackageContents({
  opened,
  app,
  active,
  refuse,
  children,
}: {
  opened: PuzzlePackage;
  app: PageApp;
  active: boolean;
  /** Hears why the package did not open. */
  refuse: (cause: unknown) => void;
  children: ReactNode;
}) {
  const { id, puzzles } = opened;
  const [starts, setStarts] = useState<PuzzleStart[]>();
  const [start, setStart] = useState(1);
  const [all, showAll] = useState(false);
  // A new list of the packages has new objects for the same package.
  const source = useMemo(() => packagePuzzles(id, puzzles), [id, puzzles]);
  const refused = useEffectEvent(refuse);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // The button that opened the package is gone.
    if (document.activeElement === document.body) heading.current?.focus();
  }, []);
  useEffect(() => {
    let current = true;
    ask({ type: "OpenPuzzlePackage", id }).then(
      ({ starts }) => {
        if (current) setStarts(starts);
      },
      (cause) => {
        if (current) refused(cause);
      },
    );
    return () => {
      current = false;
    };
  }, [id]);
  return (
    <>
      <PageToolbar name="Tactics">
        {children}
        <h2 className={title} ref={heading} tabIndex={-1}>
          Puzzles {ratings(opened)}
        </h2>
        {starts && (
          <>
            <ToolbarChoice
              name="Start at"
              choices={starts.map(
                ({ rating, number }) => [number, `From ${rating}`] as const,
              )}
              value={start}
              choose={setStart}
            />
            <ToolbarChoice
              name="Show"
              choices={[
                [false, "Left to solve"],
                [true, "All puzzles"],
              ]}
              value={all}
              choose={showAll}
            />
          </>
        )}
      </PageToolbar>
      <div className={page}>
        {starts && (
          <Puzzles
            key={`${all} ${start}`}
            source={source}
            start={start}
            all={all}
            app={app}
            active={active}
          />
        )}
      </div>
    </>
  );
}
