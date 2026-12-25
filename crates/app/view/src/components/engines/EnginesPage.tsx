import {
  Check,
  ChevronDown,
  Cloud,
  Cpu,
  Download,
  Ellipsis,
  FolderInput,
  Gpu,
  HardDrive,
  Info,
  Plus,
  RefreshCw,
  Server,
  Settings,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
  use,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type AnalysisTarget, Answered } from "../../component";
import collection from "../../controls/CollectionPage.module.css";
import { DownloadProgress } from "../../controls/DownloadProgress";
import { Menu, type MenuEntries, type MenuPoint } from "../../controls/Menu";
import { ToolbarButton } from "../../controls/ToolbarButton";
import type { CloudEngine } from "../../generated/CloudEngine";
import type { DesktopRequest } from "../../generated/DesktopRequest";
import type { EngineOffer } from "../../generated/EngineOffer";
import type { EngineVariant } from "../../generated/EngineVariant";
import type { Response } from "../../generated/Response";
import { ask, errorText } from "../../ipc";
import cinderLogo from "./cinder.png";
import { EngineSettings } from "./EngineSettings";
import styles from "./EnginesPage.module.css";
import {
  cloudEngines,
  order as cloudServices,
  removeCloud,
  restoreCloud,
  useCloudEngines,
} from "./LichessCloud";
import leelaLogo from "./leela.png";
import pawnocchioLogo from "./pawnocchio.png";
import stockfishLogo from "./stockfish.png";

const { confirmation, confirmationActions, title } = collection;
const {
  localChoice,
  panel,
  card,
  identity,
  description,
  name: projectName,
  actions,
  build: buildLabel,
  choice: buildChoice,
  size,
  requirement,
  rating,
  evidence,
  about,
  browse,
  moreEngines,
  extra,
  heading,
  cards,
  check: checkButton,
  status: statusMessage,
  cloud,
  services,
  mark,
  monogram,
  engines,
  engine,
  toolbar,
  setup,
  empty,
  problem,
  ready,
  controls: engineControls,
  path: programPath,
  recommended,
  defaultEngine,
  gear,
  confirmRemove,
  cloudSwitch,
} = styles;

type Action = Extract<DesktopRequest, { type: "EngineInventory" }>["action"];
type Entries = Extract<Response, { type: "EngineInventory" }>["entries"];
type Choice = Action | "Register" | "Install";

type Inventory = {
  offers?: EngineOffer[] | undefined;
  retry?: EngineOffer["engine"] | undefined;
  entries: Entries | undefined;
  pending: Choice | "Start" | undefined;
  error: string;
};

// A test or install can finish while another page is open.
let inventory: Inventory = {
  entries: undefined,
  pending: undefined,
  error: "",
};
const listeners = new Set<() => void>();

function show(next: Inventory) {
  inventory = next;
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

// Start reads the default asynchronously and returns only the engine's UCI name.
let starting = 0;
export function holdDefaultForStart() {
  starting++;
  if (!inventory.pending) show({ ...inventory, pending: "Start" });
  return () => {
    if (--starting === 0 && inventory.pending === "Start")
      show({ ...inventory, pending: undefined });
  };
}

async function change(choice: Choice) {
  if (inventory.pending) return;
  let { entries, offers, error } = inventory;
  let retry: Inventory["retry"];
  show({ entries, offers, pending: choice, error: "" });
  try {
    let action: Action;
    if (typeof choice === "string") {
      const { path } = await ask({ type: "PickEnginePath" });
      if (path === null) return;
      action = { type: choice, path };
    } else {
      action = choice;
    }
    ({ entries, offers } = await ask({ type: "EngineInventory", action }));
    error = "";
    return entries;
  } catch (reason) {
    if (typeof choice === "object" && choice.type === "Download")
      retry = choice.engine;
    error = errorText(reason);
    return undefined;
  } finally {
    show({
      entries,
      offers,
      pending: starting ? "Start" : undefined,
      error,
      retry,
    });
  }
}

export function readEngines() {
  return change({ type: "List" });
}

export function useEngineSettings(load = false) {
  const state = useSyncExternalStore(
    subscribe,
    () => inventory,
    () => inventory,
  );
  const { entries, pending, error } = state;
  useEffect(() => {
    if (load && !entries && !error) void readEngines();
  }, [load, entries, error]);
  const busy = pending !== undefined || (!entries && !error);
  // A download must keep its cancel action and serialize edits, but analysis
  // can still start with an engine that is already registered.
  const startBlocked =
    busy &&
    !(
      entries?.length &&
      typeof pending === "object" &&
      pending.type === "Download"
    );
  const reading =
    typeof pending === "object" && pending.type === "Settings"
      ? pending.path
      : undefined;
  const [editing, setEditing] = useState<Entries[number]>();
  const inspect = async (path: string, name?: string) => {
    const result = await change({ type: "Settings", path });
    const entry = result?.find((entry) => entry.path === path);
    if (entry) setEditing({ ...entry, name: name ?? entry.name });
  };
  const dialog = editing?.settings && (
    <EngineSettings
      name={editing.name}
      path={editing.path}
      options={editing.settings}
      saving={busy}
      error={error}
      onCancel={() => {
        setEditing(undefined);
        show({ ...inventory, error: "" });
      }}
      onSave={async (values) => {
        const result = await change({
          type: "SaveSettings",
          path: editing.path,
          values,
        });
        if (result) setEditing(undefined);
      }}
    />
  );
  return {
    state,
    entries,
    localDefault: entries?.find((entry) => entry.is_default),
    pending,
    error,
    busy,
    startBlocked,
    reading,
    editing,
    inspect,
    dialog,
  };
}

export function engineLabel(
  { name, path, test }: Pick<Entries[number], "name" | "path" | "test">,
  offers: Inventory["offers"],
) {
  const project = offers?.find((item) => item.installed?.path === path);
  if (project?.installed) return `${project.name} ${project.installed.version}`;
  const reported = test?.type === "Ready" ? test.name : undefined;
  const binary = name.replace(/\.exe$/i, "");
  const stockfish =
    /^stockfish(?:[-_ ]v?(\d+(?:\.\d+)*))?(?:[-_](?:windows|linux|macos|win))?(?:[-_](?:x86[-_]64|arm64|x64))?(?:[-_](?:universal|avx2|bmi2|sse41|avx512|avx512icl|avxvnni|vnni512))?$/i.exec(
      binary,
    );
  if (stockfish) {
    const version =
      /^Stockfish (\d+(?:\.\d+)*)$/i.exec(reported ?? "")?.[1] ?? stockfish[1];
    return version ? `Stockfish ${version}` : "Stockfish";
  }
  const leela = /^lc0(?:[-_ ]v?(\d+(?:\.\d+)*))?$/i.exec(binary);
  if (leela) {
    const version =
      /^(?:Lc0|Leela Chess Zero) v?(\d+(?:\.\d+)*)$/i.exec(
        reported ?? "",
      )?.[1] ?? leela[1];
    return version ? `Leela Chess Zero ${version}` : "Leela Chess Zero";
  }
  return name;
}

/** The engine that the player chose for a tile: a cloud engine or the path of a local one. */
export const chosenEngines = new WeakMap<object, string>();

export function EngineTools({
  targets,
  add,
  close,
  showPage,
}: {
  targets: readonly AnalysisTarget[];
  add: (() => object | undefined) | undefined;
  close: (tiles: readonly object[]) => void;
  showPage: () => void;
}) {
  const {
    state,
    entries,
    localDefault: selected,
    pending,
    error,
    busy,
    startBlocked,
    inspect,
    dialog,
  } = useEngineSettings();
  const { available } = useCloudEngines();
  const answered = use(Answered);
  const defaultKey = selected?.path;
  const runs = (engine: string | undefined) =>
    targets.filter(
      ({ control }) => control?.running && control.engine === engine,
    );
  const idle = targets.filter(({ control }) => control && !control.running);
  // Closes every tile that runs the engine, or starts it in an idle tile before opening another.
  function switchEngine(engine: string | undefined) {
    const running = runs(engine);
    if (running.length > 0) {
      return close(running.map(({ tile }) => tile));
    }
    const target =
      idle.find(({ control }) => control?.engine === engine) ?? idle[0];
    if (target) {
      // Without any engine the tile only offers the setup, so the button closes it again.
      if (engine === undefined && entries) return close([target.tile]);
      target.reveal();
      target.control?.start(engine);
      return;
    }
    const tile = add?.();
    if (tile && engine !== undefined) chosenEngines.set(tile, engine);
  }
  const running = runs(defaultKey).length > 0;
  const possible = running || idle.length > 0 || add !== undefined;
  const label = running ? "Stop engine analysis" : "Start engine analysis";
  const loading =
    pending === "Start" ||
    (typeof pending === "object" && pending.type === "List");
  const labels = (entries ?? []).map((entry) => ({
    path: entry.path,
    name: engineLabel(entry, state.offers),
  }));
  const choice = (engine: string) => {
    const checked = runs(engine).length > 0;
    return {
      checked,
      ...(engine === defaultKey && { shortcut: "Default" }),
      disabled: !checked && idle.length === 0 && !add,
      run: () => switchEngine(engine),
    };
  };
  const options: MenuEntries = [
    ...available.map((engine) => ({
      name: cloudEngines[engine].name,
      trailingIcon: Cloud,
      ...choice(engine),
    })),
    ...(available.length > 0 ? [{ separator: "local" }] : []),
    ...labels.map(({ name, path }) => {
      const entry = choice(path);
      return {
        ...entry,
        name:
          available.some((engine) => cloudEngines[engine].name === name) ||
          labels.some((entry) => entry.name === name && entry.path !== path)
            ? `${name} · ${path}`
            : name,
        disabled: entry.disabled || (!entry.checked && startBlocked),
      };
    }),
    ...(!selected
      ? [
          {
            name: busy ? "Loading engines…" : "No local engines",
            disabled: true,
            run: () => {},
          },
        ]
      : [
          { separator: "options" },
          {
            name: "Engine settings…",
            disabled: busy,
            run: () => inspect(selected.path),
          },
        ]),
    ...(answered("PickEnginePath")
      ? [
          { separator: "engines" },
          {
            name: "Add engine…",
            disabled: busy,
            run: () => change("Register"),
          },
          { name: "Install engine…", disabled: false, run: showPage },
        ]
      : []),
  ];
  return (
    <ToolbarButton
      icon={Cpu}
      label={label}
      title={label}
      active={running}
      run={
        !possible ||
        (!running && pending !== undefined && !loading && startBlocked)
          ? undefined
          : () => switchEngine(defaultKey)
      }
      optionsLabel="Engine options"
      entries={options}
      onOpen={() => {
        if (!entries) void readEngines();
      }}
    >
      {dialog}
      {error && !dialog && (
        <div role="alert">
          {error}
          <button
            type="button"
            aria-label="Dismiss engine error"
            onClick={() => show({ ...inventory, error: "" })}
          >
            <X aria-hidden="true" />
          </button>
        </div>
      )}
    </ToolbarButton>
  );
}

/** Installs an engine from the catalog without leaving the board. */
export function EngineSetup({
  state,
  busy,
}: {
  state: Inventory;
  busy: boolean;
}) {
  const [choice, setChoice] = useState<EngineOffer["engine"]>();
  const { pending, retry } = state;
  const offers = byRating(
    (state.offers ?? []).filter(({ builds }) => builds.length > 0),
  );
  const downloading =
    typeof pending === "object" && pending.type === "Download"
      ? pending.engine
      : undefined;
  const shown = downloading ?? choice ?? retry;
  const project = offers.find(({ engine }) => engine === shown) ?? offers[0];
  return (
    <div className={`${toolbar} ${setup}`}>
      {project ? (
        <CatalogEntry
          project={project}
          state={state}
          busy={busy}
          picker={
            <label className={`${buildChoice} ${projectName}`}>
              <strong>{project.name}</strong> {project.version}
              <ChevronDown aria-hidden="true" />
              <select
                aria-label="Engine to install"
                disabled={busy}
                value={project.engine}
                onChange={(event) =>
                  setChoice(
                    offers.find(({ engine }) => engine === event.target.value)
                      ?.engine,
                  )
                }
              >
                {offers.map(({ engine, name, version }) => (
                  <option key={engine} value={engine}>
                    {name} {version}
                  </option>
                ))}
              </select>
            </label>
          }
        />
      ) : (
        <p>There is no engine to download for this computer.</p>
      )}
      <button
        type="button"
        title="Use a UCI program from this computer. It stays in its folder."
        disabled={busy}
        onClick={() => change("Register")}
      >
        <Plus aria-hidden="true" />
        Add engine…
      </button>
    </div>
  );
}

const variants = {
  Cpu: "CPU",
  Universal: "CPU · Universal",
  Dnnl: "CPU · DNNL",
  Cuda12: "GPU · CUDA 12",
  Metal: "GPU · Metal",
};

const ratingList = {
  name: "CCRL 40/15",
  computed: "24 December 2026",
  conditions:
    "40 moves in 15 minutes, scaled to an Intel i7-4770K. Ponder off, general opening book up to 12 moves.",
  source: "https://computerchess.org.uk/4040/rating_list_all.html",
};

type Rating = { elo: number; margin: number; games: number };

// Elo depends on the list, the tested release and its conditions, so a rating
// belongs to one project and release and never carries over to another.
const ratings: Record<`${EngineOffer["engine"]} ${string}`, Rating> = {
  "Stockfish 19": { elo: 3628, margin: 10, games: 1805 },
  "Reckless 0.9.0": { elo: 3620, margin: 8, games: 3529 },
  "PlentyChess 8.0.0": { elo: 3616, margin: 9, games: 2616 },
  "Coda 0.9.5": { elo: 3612, margin: 14, games: 994 },
  "Pawnocchio 2.0.1": { elo: 3611, margin: 8, games: 3064 },
  "Hobbes 4.0": { elo: 3610, margin: 13, games: 1159 },
  "Viridithas 20.0.0": { elo: 3609, margin: 8, games: 3098 },
  "Crownd 1.0": { elo: 3608, margin: 15, games: 803 },
  "Cinder 0.6.1": { elo: 3607, margin: 11, games: 1760 },
  "Stormphrax 8.0.0": { elo: 3607, margin: 8, games: 3181 },
  "Berserk 14": { elo: 3600, margin: 9, games: 2266 },
};

function ratingOf({ engine, version }: EngineOffer): Rating | undefined {
  return ratings[`${engine} ${version}`];
}

const projects: Record<
  EngineOffer["engine"],
  { license: string; logo?: string; featured?: true }
> = {
  Stockfish: { license: "GPL v3", logo: stockfishLogo, featured: true },
  Lc0: { license: "GPL v3", logo: leelaLogo, featured: true },
  Reckless: { license: "AGPL v3" },
  PlentyChess: { license: "GPL v3" },
  Coda: { license: "GPL v3" },
  Pawnocchio: { license: "GPL v3", logo: pawnocchioLogo },
  Hobbes: { license: "MIT" },
  Viridithas: { license: "MIT" },
  Crownd: { license: "GPL v3" },
  Cinder: { license: "GPL v3", logo: cinderLogo },
  Stormphrax: { license: "GPL v3" },
  Berserk: { license: "GPL v3" },
};

/**
 * The featured engines come first, then the others from the strongest down. An engine without a
 * download for this computer comes last.
 */
function byRating(offers: EngineOffer[]) {
  const rank = (offer: EngineOffer) =>
    offer.builds.length === 0
      ? -1
      : projects[offer.engine].featured
        ? Number.POSITIVE_INFINITY
        : (ratingOf(offer)?.elo ?? 0);
  return offers.toSorted((a, b) =>
    rank(a) === rank(b) ? 0 : rank(b) - rank(a),
  );
}

function EngineMark({ logo, name }: { logo?: string; name: string }) {
  return logo ? (
    <img
      className={mark}
      loading="lazy"
      src={logo}
      width="36"
      height="36"
      alt=""
    />
  ) : (
    <span className={`${mark} ${monogram}`} aria-hidden="true">
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

function Rating({ project }: { project: EngineOffer }) {
  const rated = ratingOf(project);
  return rated ? (
    <>
      <strong>{rated.elo}</strong> Elo
    </>
  ) : (
    "Unrated"
  );
}

/** What the engine is good for, in one sentence that fits on a card. */
function purpose(project: EngineOffer) {
  if (project.engine === "Stockfish")
    return "Checks your games and finds tactics. Needs no graphics card.";
  if (project.engine === "Lc0")
    return "Judges positions with a neural network. Runs best on a graphics card.";
  return ratingOf(project)
    ? "Almost as strong as Stockfish. Useful for a second opinion on a position."
    : "Useful for a second opinion on a position.";
}

function AboutEngine({
  project,
  build,
}: {
  project: EngineOffer;
  build: EngineOffer["builds"][number] | undefined;
}) {
  const { engine, name, version, source } = project;
  const { license } = projects[engine];
  const dialog = useRef<HTMLDialogElement>(null);
  const stockfish = engine === "Stockfish";
  const leela = engine === "Lc0";
  const rated = ratingOf(project);
  return (
    <>
      <button
        type="button"
        title={`About ${name}`}
        aria-label={`About ${name}`}
        aria-haspopup="dialog"
        onClick={(event) => {
          // WebKit can leave a clicked button unfocused. Closing returns focus here.
          event.currentTarget.focus();
          dialog.current?.showModal();
        }}
      >
        <Info aria-hidden="true" />
      </button>
      <dialog
        ref={dialog}
        className={about}
        aria-label={`About ${name}`}
        onKeyDown={cancelOnEscape}
      >
        <form method="dialog">
          <div className={projectName}>
            <h3>
              {name} {version}
            </h3>
            <button type="submit" aria-label="Close">
              <X aria-hidden="true" />
            </button>
          </div>
          <p>
            {stockfish
              ? "The universal build selects CPU instructions at startup. Zobrist selects the package for your operating system and processor."
              : build?.variant === "Metal"
                ? "Uses the graphics processor of your Mac through Metal. The neural network is downloaded with it. This is the project's last release with a build for macOS."
                : leela
                  ? "The CPU build uses oneDNN. Choose CUDA 12 only for a compatible NVIDIA GPU. Both Windows packages include the neural network and runtime libraries."
                  : "Runs on the CPU. Zobrist selects the package for your operating system and processor."}
          </p>
          <p>
            Downloads come directly from the project. Zobrist checks the package
            and its files with SHA-256, then tests the UCI connection before
            adding the engine.
          </p>
          {rated && (
            <dl className={evidence}>
              <dt>Rating</dt>
              <dd>
                {rated.elo} Elo (+{rated.margin} −{rated.margin}), comparable
                only within this list
              </dd>
              <dt>List</dt>
              <dd>
                {ratingList.name}, {ratingList.computed}
              </dd>
              <dt>Tested</dt>
              <dd>
                {name} {version} 64-bit, {rated.games.toLocaleString("en-US")}{" "}
                games
              </dd>
              <dt>Conditions</dt>
              <dd>{ratingList.conditions}</dd>
              <dt>Source</dt>
              <dd>{ratingList.source.replace("https://", "")}</dd>
            </dl>
          )}
          <span>
            {license} · {source.replace("https://", "")}
          </span>
        </form>
      </dialog>
    </>
  );
}

/** Chooses a build and installs or updates it, or follows its download. */
function InstallControls({
  project,
  state,
  busy,
  build,
  choose,
  terse,
}: {
  project: EngineOffer;
  state: Inventory;
  busy: boolean;
  build: EngineOffer["builds"][number];
  choose: (variant: EngineVariant | undefined) => void;
  /** Leaves out the name of the only build for the processor. */
  terse: boolean;
}) {
  const { engine, name, builds, installed } = project;
  const { pending, retry } = state;
  if (downloadOf(engine, pending))
    return (
      <DownloadProgress
        bytes={build.bytes}
        finishing="Checking files and UCI…"
        poll={async () => (await ask({ type: "PollEngineDownload" })).received}
        cancel={async () =>
          (await ask({ type: "CancelEngineDownload" })).abandoned
        }
      />
    );
  const { variant } = build;
  const action =
    retry === engine ? "Retry" : installed?.update ? "Update" : "Install";
  const Hardware = variant === "Cuda12" || variant === "Metal" ? Gpu : Cpu;
  const several = builds.length > 1 && !installed;
  const plain = terse && !several && Hardware === Cpu;
  return (
    <>
      <div className={buildLabel}>
        {!plain && <Hardware aria-hidden="true" />}
        {several ? (
          <label className={buildChoice}>
            {variants[variant]} <ChevronDown aria-hidden="true" />
            <select
              disabled={busy}
              aria-label={`${name} build`}
              value={variant}
              onChange={(event) =>
                choose(
                  builds.find((item) => item.variant === event.target.value)
                    ?.variant,
                )
              }
            >
              {builds.map((item) => (
                <option key={item.variant} value={item.variant}>
                  {variants[item.variant]}
                  {item.variant === "Cuda12" ? " · NVIDIA RTX" : ""}
                </option>
              ))}
            </select>
          </label>
        ) : (
          !plain && variants[variant]
        )}
        <span className={plain ? undefined : size}>
          {Number((build.bytes / 1e6).toFixed(1))} MB
        </span>
      </div>
      <button
        type="button"
        className={engine === "Stockfish" ? recommended : undefined}
        disabled={busy}
        aria-label={`${action} ${name}`}
        onClick={() => change({ type: "Download", engine, variant })}
      >
        <Download aria-hidden="true" />
        {action}
      </button>
    </>
  );
}

function downloadOf(
  engine: EngineOffer["engine"],
  pending: Inventory["pending"],
) {
  return typeof pending === "object" &&
    pending.type === "Download" &&
    pending.engine === engine
    ? pending
    : undefined;
}

/** An engine that can be installed: on a card, in a row of the list, or alone in a tile. */
function CatalogEntry({
  project,
  state,
  busy,
  picker,
  onCard = false,
}: {
  project: EngineOffer;
  state: Inventory;
  busy: boolean;
  /** Replaces the name where the entry stands alone and the player can turn to another engine. */
  picker?: ReactNode;
  onCard?: boolean;
}) {
  const { engine, name, version, builds } = project;
  const { license, logo } = projects[engine];
  const failure = state.retry === engine && state.error;
  const [choice, setChoice] = useState<EngineVariant>();
  const download = downloadOf(engine, state.pending);
  const selected = download?.variant ?? choice;
  const build = builds.find((item) => item.variant === selected) ?? builds[0];
  const summary = (
    <>
      <EngineMark {...(logo && { logo })} name={name} />
      <div>
        {picker ?? (
          <div className={projectName}>
            <h3>{name}</h3>
            <span>{version}</span>
            {engine === "Stockfish" && build && <small>Recommended</small>}
          </div>
        )}
        {picker && failure ? (
          <span role="alert">{failure}</span>
        ) : (
          <span className={rating}>
            <Rating project={project} />
            {picker && ` · ${license}`}
          </span>
        )}
      </div>
      <AboutEngine project={project} build={build} />
    </>
  );
  const controls = (
    <div className={actions}>
      {build ? (
        <InstallControls
          project={project}
          state={state}
          busy={busy}
          build={build}
          choose={setChoice}
          terse={!picker}
        />
      ) : (
        <span>No download for {project.platform}. Use Add engine…</span>
      )}
    </div>
  );
  const needs = build?.variant === "Cuda12" && !download && (
    <p className={requirement}>
      Requires a compatible NVIDIA GPU and CUDA 12 driver.
    </p>
  );
  if (!onCard)
    return (
      <div className={extra} data-engine={engine}>
        {summary}
        {controls}
        {needs}
        {!picker && failure && <p role="alert">{failure}</p>}
      </div>
    );
  return (
    <article className={card} data-engine={engine} aria-label={name}>
      <div className={identity}>{summary}</div>
      <p className={description}>{purpose(project)}</p>
      {needs}
      {controls}
    </article>
  );
}

/** The engines without a card, closed until the player asks for them. */
function MoreEngines({
  offers,
  state,
  busy,
}: {
  offers: EngineOffer[];
  state: Inventory;
  busy: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLElement>(null);
  const lastUsed = useRef<Element>(undefined);
  const listId = useId();
  useEffect(() => {
    // WebKit can leave focus on the body when Install or Cancel disappears, losing Escape.
    if (!lastUsed.current || lastUsed.current.isConnected) return;
    lastUsed.current = undefined;
    if (document.activeElement === document.body) list.current?.focus();
  });
  const remember = ({ target }: SyntheticEvent) => {
    if (target instanceof Element) lastUsed.current = target;
  };
  const collapseOnEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (!expanded || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    trigger.current?.focus();
    setExpanded(false);
  };
  if (offers.length === 0) return null;
  const downloading = offers.find(({ engine }) =>
    downloadOf(engine, state.pending),
  );
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={browse}
        aria-expanded={expanded}
        aria-controls={listId}
        onKeyDown={collapseOnEscape}
        onClick={(event) => {
          event.currentTarget.focus();
          setExpanded(!expanded);
        }}
      >
        <ChevronDown aria-hidden="true" />
        {offers.length === 1
          ? "1 more engine"
          : `${offers.length} more engines`}
        {!expanded && downloading && (
          <span>Downloading {downloading.name}…</span>
        )}
      </button>
      <section
        ref={list}
        id={listId}
        className={moreEngines}
        aria-label="More engines"
        tabIndex={-1}
        hidden={!expanded}
        onKeyDown={collapseOnEscape}
        onFocus={remember}
        onClickCapture={remember}
      >
        {offers.map((project) => (
          <CatalogEntry
            key={project.engine}
            project={project}
            state={state}
            busy={busy}
          />
        ))}
      </section>
    </>
  );
}

function cancelOnEscape(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.close("cancel");
}

function LocalEnginesHeader({
  offers,
  busy,
}: {
  offers: EngineOffer[];
  busy: boolean;
}) {
  const addition = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<string | null>("");
  const checking = status === null;
  const updates = offers.filter((offer) => offer.installed?.update);
  const check = async () => {
    setStatus(null);
    try {
      const { releases } = await ask({ type: "CheckEngineUpdates" });
      const messages = releases.flatMap(({ engine, latest }) => {
        const project = offers.find((item) => item.engine === engine);
        if (!project) return [];
        if ("Err" in latest)
          return [`Could not check ${project.name}. Retry when online.`];
        if (latest.Ok !== project.version)
          return [
            `${project.name} ${latest.Ok} is listed upstream. Only reviewed builds are available here.`,
          ];
        return [];
      });
      setStatus(
        messages.join(" ") || "The catalog matches the latest stable releases.",
      );
    } catch (reason) {
      setStatus(errorText(reason));
    }
  };
  const updateAll = async () => {
    for (const offer of updates) {
      if (
        offer.installed &&
        !(await change({
          type: "Download",
          engine: offer.engine,
          variant: offer.installed.variant,
        }))
      )
        break;
    }
  };
  return (
    <>
      <div className={heading}>
        <h2>
          <HardDrive aria-hidden="true" />
          Local engines
        </h2>
        <span className={size}>
          Run on this computer
          {offers.some(ratingOf) && ` · Elo from ${ratingList.name}`}
        </span>
        <div className={engineControls}>
          <button
            type="button"
            disabled={busy}
            aria-haspopup="dialog"
            onClick={() => addition.current?.showModal()}
          >
            <Plus aria-hidden="true" />
            Add engine…
          </button>
          {offers.some((item) => item.builds.length > 0) && (
            <button
              className={checkButton}
              type="button"
              disabled={busy || checking}
              onClick={check}
            >
              <RefreshCw aria-hidden="true" />
              {checking ? "Checking…" : "Check for updates"}
            </button>
          )}
          {updates.length > 1 && (
            <button
              type="button"
              disabled={busy || checking}
              onClick={updateAll}
            >
              Update all
            </button>
          )}
        </div>
      </div>
      <dialog
        ref={addition}
        className={confirmation}
        data-block-file-drop
        onKeyDown={cancelOnEscape}
        aria-label="Add local engine"
        onClose={({ currentTarget }) => {
          const choice = currentTarget.returnValue;
          currentTarget.returnValue = "";
          if (choice === "Register" || choice === "Install")
            void change(choice);
        }}
      >
        <h3 className={title}>Add local engine</h3>
        <form method="dialog">
          <button
            type="submit"
            className={localChoice}
            value="Register"
            aria-label="Use in current folder…"
            aria-describedby="link-engine-description"
            disabled={busy}
          >
            <HardDrive aria-hidden="true" />
            <span>
              <strong>Use in current folder…</strong>
              <span id="link-engine-description">
                Use the original program without copying it. Choose this if it
                needs other files in the same folder.
              </span>
            </span>
          </button>
          <button
            type="submit"
            className={localChoice}
            value="Install"
            aria-label="Copy to Zobrist…"
            aria-describedby="copy-engine-description"
            disabled={busy}
          >
            <FolderInput aria-hidden="true" />
            <span>
              <strong>Copy to Zobrist…</strong>
              <span id="copy-engine-description">
                Copy one standalone program into Zobrist’s engines folder. The
                original stays in place.
              </span>
            </span>
          </button>
          <div className={confirmationActions}>
            <button type="submit" value="cancel">
              Cancel
            </button>
          </div>
        </form>
      </dialog>
      {status && (
        <p className={statusMessage} role="status">
          {status}
        </p>
      )}
    </>
  );
}

// Each service states its own price, so a new one never inherits the Free label.
const freeServices: Record<CloudEngine, boolean> = {
  Lichess: true,
  ChessDB: true,
};

function CloudEngineRow({
  service,
  on,
}: {
  service: CloudEngine;
  on: boolean;
}) {
  const information = useRef<HTMLDialogElement>(null);
  const { name, about: paragraphs } = cloudEngines[service];
  const label = `${service}-cloud-engine`;
  return (
    <div className={cloud}>
      <div className={engine} id={label}>
        <strong>{name}</strong>
        {freeServices[service] && <small>Free</small>}
        <p>
          When running, automatically sends each position to {service} for
          stored analysis.
        </p>
      </div>
      <button
        type="button"
        className={gear}
        title={`About ${name}`}
        aria-label={`About ${name}`}
        aria-haspopup="dialog"
        onClick={() => information.current?.showModal()}
      >
        <Info aria-hidden="true" />
      </button>
      <input
        type="checkbox"
        role="switch"
        className={cloudSwitch}
        aria-label={`Use ${name}`}
        title={on ? "Turn off" : "Turn on"}
        checked={on}
        aria-checked={on}
        onChange={() => (on ? removeCloud(service) : restoreCloud(service))}
      />
      <dialog ref={information} className={about} aria-label={`About ${name}`}>
        <form method="dialog">
          <div className={projectName}>
            <h3>{name}</h3>
            <button type="submit" aria-label="Close">
              <X aria-hidden="true" />
            </button>
          </div>
          {paragraphs.map((text) => (
            <p key={text}>{text}</p>
          ))}
        </form>
      </dialog>
    </div>
  );
}

/** The card of an engine on this computer, with everything the player can do with it. */
function LocalEngine({
  id,
  entry,
  project,
  state,
  busy,
  reading,
  active,
  inspect,
}: {
  id: string;
  entry: Entries[number];
  /** The catalog project that this engine was installed from. */
  project: EngineOffer | undefined;
  state: Inventory;
  busy: boolean;
  reading: boolean;
  active: boolean;
  inspect: (path: string, name?: string) => Promise<void>;
}) {
  const { path, installed, test, is_default } = entry;
  const { pending } = state;
  const [removing, setRemoving] = useState(false);
  const cancelRemoval = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{
    point: MenuPoint;
    trigger: HTMLButtonElement;
  }>();
  const testing =
    typeof pending === "object" &&
    pending.type === "Test" &&
    pending.path === path;
  const name = project?.name ?? entry.name;
  const logo = project && projects[project.engine].logo;
  const build = project?.builds.find(
    ({ variant }) => variant === project.installed?.variant,
  );
  const updating =
    project &&
    build &&
    (project.installed?.update || downloadOf(project.engine, pending));
  const reported =
    !project && test?.type === "Ready"
      ? [test.name, test.author].filter(Boolean).join(" · ")
      : "";
  return (
    <li
      className={card}
      data-default={is_default}
      onKeyDown={(event) => {
        if (removing && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancelRemoval.current?.focus();
          setRemoving(false);
        }
      }}
    >
      <div className={identity}>
        <EngineMark {...(logo && { logo })} name={name} />
        <div title={path} id={id}>
          <div className={projectName}>
            <strong>{name}</strong>
            {project && <span>{project.installed?.version}</span>}
            {is_default && <span className={defaultEngine}>Default</span>}
          </div>
          <span className={rating}>
            {project ? (
              <Rating
                project={{
                  ...project,
                  version: project.installed?.version ?? project.version,
                }}
              />
            ) : (
              reported || "Your own program"
            )}
          </span>
        </div>
        {project && <AboutEngine project={project} build={build} />}
      </div>
      {project ? (
        <p className={description}>{purpose(project)}</p>
      ) : (
        <p className={`${description} ${programPath}`}>
          <bdi>{path}</bdi>
        </p>
      )}
      {updating && (
        <div className={actions}>
          <InstallControls
            project={project}
            state={state}
            busy={busy}
            build={build}
            choose={() => {}}
            terse
          />
        </div>
      )}
      <div className={actions}>
        {removing ? (
          <span role="status">
            Remove from list? The program stays on disk.
          </span>
        ) : reading ? (
          <span role="status">Reading settings…</span>
        ) : testing ? (
          <span role="status">Testing the UCI connection…</span>
        ) : test?.type === "Ready" ? (
          <span className={ready} role="status">
            <Check aria-hidden="true" />
            Ready
          </span>
        ) : test?.type === "Failed" ? (
          <span role="alert">{test.message}</span>
        ) : (
          <span>{installed || project ? "Installed" : "Linked"}</span>
        )}
        <div className={engineControls}>
          {removing ? (
            <button
              type="button"
              className={confirmRemove}
              disabled={busy}
              aria-describedby={id}
              onClick={() => {
                setRemoving(false);
                void change({ type: "Remove", path });
              }}
            >
              Remove
            </button>
          ) : (
            <>
              {!is_default && (
                <button
                  type="button"
                  disabled={busy}
                  aria-describedby={id}
                  onClick={() => change({ type: "SetDefault", path })}
                >
                  Make default
                </button>
              )}
              <button
                type="button"
                className={gear}
                aria-label={`Settings for ${name}`}
                title={`Settings for ${name}`}
                aria-haspopup="dialog"
                aria-describedby={id}
                disabled={busy && !reading}
                aria-disabled={busy}
                onClick={(event) => {
                  event.currentTarget.focus();
                  void inspect(path, project?.name);
                }}
              >
                <Settings aria-hidden="true" />
              </button>
            </>
          )}
          {/* One element for both, so that Cancel returns the focus to the menu button. */}
          <button
            type="button"
            ref={cancelRemoval}
            className={removing ? undefined : gear}
            disabled={busy && !removing}
            aria-label={removing ? undefined : `More for ${name}`}
            title={removing ? undefined : `More for ${name}`}
            aria-haspopup={removing ? undefined : "menu"}
            aria-describedby={id}
            onClick={(event) => {
              const trigger = event.currentTarget;
              trigger.focus();
              if (removing) {
                setRemoving(false);
                return;
              }
              const { left, bottom } = trigger.getBoundingClientRect();
              setMenu({ point: { x: left, y: bottom }, trigger });
            }}
          >
            {removing ? "Cancel" : <Ellipsis aria-hidden="true" />}
          </button>
        </div>
      </div>
      {menu && active && (
        <Menu
          name={`More for ${name}`}
          placement={{ point: menu.point }}
          entries={[
            {
              name: "Test connection",
              disabled: busy,
              run: () => change({ type: "Test", path }),
            },
            {
              name: "Remove from list…",
              disabled: busy,
              run: () => setRemoving(true),
            },
          ]}
          onClose={(reason) => {
            if (reason === "dismiss") menu.trigger.focus();
            setMenu(undefined);
          }}
        />
      )}
    </li>
  );
}

export function EnginesPage({
  active = true,
}: {
  active?: boolean | undefined;
}) {
  const { state, entries, error, busy, reading, editing, inspect, dialog } =
    useEngineSettings(true);
  const { removed } = useCloudEngines();
  const offers = state.offers ?? [];
  const available = byRating(
    offers.filter(
      ({ engine, builds, installed }) =>
        !installed && (builds.length > 0 || projects[engine].featured),
    ),
  );
  // Two cards fill a row, so a player with fewer engines also sees what to install next.
  const suggested = available
    .filter(({ builds }) => builds.length > 0)
    .slice(0, Math.max(0, 2 - (entries?.length ?? 0)));
  return (
    <section className={panel} aria-label="Engines">
      <section aria-label="Local engines">
        <LocalEnginesHeader offers={offers} busy={busy} />
        {error && !editing && (
          <p className={problem}>
            <span role="alert">{error}</span>{" "}
            {!entries && (
              <button
                type="button"
                className="actionButton"
                disabled={busy}
                onClick={readEngines}
              >
                Retry
              </button>
            )}
          </p>
        )}
        {entries?.length === 0 && suggested.length === 0 && (
          <div className={empty}>
            <Cpu aria-hidden="true" />
            <p>No local engines yet</p>
            <span>Add a UCI program from your computer.</span>
          </div>
        )}
        <div className={cards}>
          {entries && entries.length > 0 && (
            <ul className={engines}>
              {entries.map((entry, index) => (
                <LocalEngine
                  key={entry.path}
                  id={`engine-${index}`}
                  entry={entry}
                  project={offers.find(
                    ({ installed }) => installed?.path === entry.path,
                  )}
                  state={state}
                  busy={busy}
                  reading={reading === entry.path}
                  active={active}
                  inspect={inspect}
                />
              ))}
            </ul>
          )}
          {suggested.map((project) => (
            <CatalogEntry
              key={project.engine}
              project={project}
              state={state}
              busy={busy}
              onCard
            />
          ))}
        </div>
        <MoreEngines
          offers={available.filter((offer) => !suggested.includes(offer))}
          state={state}
          busy={busy}
        />
      </section>
      <section aria-label="Cloud engines">
        <div className={heading}>
          <h2>
            <Cloud aria-hidden="true" />
            Cloud engines
          </h2>
        </div>
        <div className={services}>
          {cloudServices.map((service) => (
            <CloudEngineRow
              key={service}
              service={service}
              on={!removed.includes(service)}
            />
          ))}
        </div>
      </section>
      <section aria-label="Remote engines">
        <div className={heading}>
          <h2>
            <Server aria-hidden="true" />
            Remote engines
          </h2>
        </div>
        <div className={services}>
          <div className={cloud}>
            <p>Paid remote analysis is not available yet.</p>
          </div>
        </div>
      </section>
      {active && dialog}
    </section>
  );
}
