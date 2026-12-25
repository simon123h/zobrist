import { Check } from "lucide-react";
import {
  type ChangeEvent,
  type CSSProperties,
  useEffect,
  useId,
  useRef,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import boardStyles from "../board/BoardSettings.module.css";
import { isSaveKey } from "../component";
import styles from "./PageArea.module.css";

const { choice } = boardStyles;
const {
  theme: section,
  themeChoices,
  themeSample,
  themeOwn,
  themeEditor,
  themeDraft,
  themePreview,
  themeFields,
  themeActions,
} = styles;

type Hex = `#${string}`;
type Palette = { background: Hex; text: Hex; accent: Hex };
type Part = keyof Palette;

/** The built-in themes of the desktop window. `src/themes.css` holds all their colours, and these
    are the three of each that a custom theme starts from. */
const themes = {
  dark: {
    label: "Dark",
    colours: { background: "#1e2225", text: "#edf1f4", accent: "#79d7c1" },
  },
  light: {
    label: "Light",
    colours: { background: "#ffffff", text: "#1b2226", accent: "#0b7461" },
  },
  midnight: {
    label: "Midnight",
    colours: { background: "#121a2b", text: "#e6ebf5", accent: "#8cb4ff" },
  },
  sepia: {
    label: "Sepia",
    colours: { background: "#f7f1e6", text: "#2d241b", accent: "#8a4b14" },
  },
} as const satisfies Record<string, { label: string; colours: Palette }>;
type Preset = keyof typeof themes;
const presets = Object.keys(themes) as Preset[];
const isPreset = (value: unknown): value is Preset =>
  typeof value === "string" && Object.hasOwn(themes, value);

/** A personal theme: a built-in theme for everything else and its own three colours. */
type Custom = { base: Preset; colours: Palette };
/** An open editor: the last readable colours it shows and what the player typed. */
type Draft = Custom & { owner: string; fields: Record<Part, string> };

const parts = [
  ["background", "Background", "--background-color"],
  ["text", "Text", "--text-color"],
  ["accent", "Accent", "--analysis-accent"],
] as const;

const themeKey = "zobrist.theme";
const customKey = "zobrist.custom-theme";
type Choice = "system" | Preset | Custom;
/** While Custom is checked, the chosen theme is the saved one itself. */
type State = { chosen: Choice; saved?: Custom; draft?: Draft };
let state: State = { chosen: "dark" };
/** Whether the system asks for light colours. Only a window that offers System has it. */
let light: MediaQueryList | undefined;
const listeners = new Set<() => void>();

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

function currentState() {
  return state;
}

function resolve<Chosen extends Choice>(chosen: Chosen) {
  if (chosen !== "system") return chosen as Exclude<Chosen, "system">;
  return light?.matches ? "light" : "dark";
}

function paint() {
  const shown = state.draft ?? resolve(state.chosen);
  const root = document.documentElement;
  if (typeof shown === "string") {
    root.setAttribute("data-theme", shown);
    root.removeAttribute("data-custom-theme");
  } else {
    root.setAttribute("data-theme", shown.base);
    root.setAttribute("data-custom-theme", "");
  }
  for (const [part, , variable] of parts) {
    if (typeof shown === "string") root.style.removeProperty(variable);
    else root.style.setProperty(variable, shown.colours[part]);
  }
}

function update(next: State) {
  state = next;
  paint();
  for (const notify of listeners) notify();
}

function hex(value: unknown): Hex | undefined {
  if (typeof value !== "string") return;
  const colour = value.trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(colour) ? (colour as Hex) : undefined;
}

const channels = (colour: Hex) =>
  [1, 3, 5].map((start) => Number.parseInt(colour.slice(start, 2 + start), 16));

/** `color-mix(in srgb, first share, second)` */
const mix = (first: number[], share: number, second: number[]) =>
  first.map(
    (value, index) => value * share + (second[index] ?? 0) * (1 - share),
  );

function luminance(rgb: number[]) {
  const [red = 0, green = 0, blue = 0] = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: number[], second: number[]) {
  const one = luminance(first);
  const other = luminance(second);
  return (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);
}

const textProblem =
  "Text is too close to the background to read. Make one of them lighter or darker.";
const accentProblem =
  "The accent is too close to the background to see. Make it lighter or darker.";

/** Why the window would be hard to read in these colours, or nothing. The shares are those of the
    `[data-custom-theme]` block in `src/themes.css`, so change them together. */
function unreadable({ background, text, accent }: Palette) {
  const ground = channels(background);
  const ink = channels(text);
  const mark = channels(accent);
  const topBar = mix(ink, 0.05, ground);
  const muted = mix(ink, 0.72, ground);
  const pairs = [
    [ink, ground, 7, textProblem],
    [ink, topBar, 7, textProblem],
    [muted, ground, 4.5, textProblem],
    [muted, topBar, 4.5, textProblem],
    [mix(ink, 0.45, ground), ground, 2, textProblem],
    [mark, ground, 4.5, accentProblem],
    [mark, mix(mark, 0.12, ground), 4.5, accentProblem],
    [
      mix(channels("#d92d20"), 0.6, ink),
      ground,
      4.5,
      "Warnings would be hard to read on this background. Make it lighter or darker.",
    ],
  ] as const;
  return pairs.find(
    ([foreground, behind, least]) => contrast(foreground, behind) < least,
  )?.[3];
}

/** The colours the player typed, or what to change before the window can use them. */
function check(fields: Record<Part, unknown>, base: Preset) {
  const colours: Partial<Palette> = {};
  for (const [part, label] of parts) {
    const colour = hex(fields[part]);
    if (!colour)
      return {
        problem: `${label} needs a # and six digits or letters from a to f, such as ${themes[base].colours[part]}.`,
      };
    colours[part] = colour;
  }
  const palette = colours as Palette;
  const problem = unreadable(palette);
  return problem ? { problem } : { colours: palette };
}

function savedCustom(): Custom | undefined {
  try {
    const stored: Partial<Record<"base" | Part, unknown>> | null = JSON.parse(
      window.localStorage.getItem(customKey) ?? "null",
    );
    if (typeof stored !== "object" || stored === null) return;
    const { base, background, text, accent } = stored;
    if (!isPreset(base)) return;
    const { colours } = check({ background, text, accent }, base);
    return colours && { base, colours };
  } catch {
    return;
  }
}

function savedTheme(saved: Custom | undefined): Choice {
  const first = light ? "system" : "dark";
  try {
    const chosen = window.localStorage.getItem(themeKey);
    if (chosen === "custom" && saved) return saved;
    return isPreset(chosen) ? chosen : first;
  } catch {
    return first;
  }
}

/** The entry calls this before the first render, so the window never shows another theme first.
    A window that follows the system also offers System and starts with it instead of Dark. */
export function startTheme({ followSystem = false } = {}) {
  light = followSystem
    ? window.matchMedia("(prefers-color-scheme: light)")
    : undefined;
  light?.addEventListener("change", () => update({ ...state }));
  const saved = savedCustom();
  const chosen = savedTheme(saved);
  state = saved ? { chosen, saved } : { chosen };
  paint();
}

function store(entries: [string, string][]) {
  try {
    for (const [key, value] of entries)
      if (value === "system") window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
  } catch {
    // When storage is unavailable the theme lasts for this session.
  }
}

function chooseTheme(chosen: Choice) {
  update({ ...state, chosen });
  store([[themeKey, typeof chosen === "string" ? chosen : "custom"]]);
}

function startEditing(owner: string) {
  const { draft } = state;
  if (draft) return;
  const chosen = resolve(state.chosen);
  const start =
    typeof chosen === "string"
      ? { base: chosen, colours: themes[chosen].colours }
      : chosen;
  update({
    ...state,
    draft: { ...start, owner, fields: { ...start.colours } },
  });
}

function edit(fields: Record<Part, string>) {
  const { draft } = state;
  if (!draft) return;
  const { colours = draft.colours } = check(fields, draft.base);
  update({ ...state, draft: { ...draft, fields, colours } });
}

function stopEditing(owner: string) {
  const { draft, ...rest } = state;
  if (draft?.owner === owner) update(rest);
}

function saveDraft() {
  const { draft } = state;
  if (!draft) return;
  const { colours } = check(draft.fields, draft.base);
  if (!colours) return;
  const custom = { base: draft.base, colours };
  update({ chosen: custom, saved: custom });
  store([
    [customKey, JSON.stringify({ base: custom.base, ...colours })],
    [themeKey, "custom"],
  ]);
}

/** A preview that shows these colours wherever it stands. */
const sample = ({ colours }: Custom) =>
  Object.fromEntries(
    parts.map(([part, , variable]) => [variable, colours[part]]),
  ) as CSSProperties;

export function ThemeSettings() {
  const { chosen, saved, draft } = useSyncExternalStore(
    subscribe,
    currentState,
    currentState,
  );
  const name = useId();
  const legend = useId();
  const owner = useId();
  const title = useId();
  const problemId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => () => stopEditing(owner), [owner]);
  const editing = draft?.owner === owner ? draft : undefined;
  const result = editing && check(editing.fields, editing.base);
  const close = () => dialog.current?.close();

  return (
    <section className={section} aria-label="Theme">
      <h2>Theme</h2>
      <p>
        Changes apply to the whole window at once. Boards keep their colours.
      </p>
      <fieldset aria-labelledby={legend}>
        <legend id={legend}>App colours</legend>
        <div className={themeChoices}>
          {(light ? (["system", ...presets] as const) : presets).map((id) => (
            <label key={id} className={choice}>
              <input
                type="radio"
                name={name}
                value={id}
                checked={chosen === id}
                onChange={() => chooseTheme(id)}
              />
              <span className={themeSample} data-theme={resolve(id)} />
              {id === "system" ? "System" : themes[id].label}
              <Check aria-hidden="true" />
            </label>
          ))}
          {saved && (
            <label className={choice}>
              <input
                type="radio"
                name={name}
                value="custom"
                checked={chosen === saved}
                onChange={() => chooseTheme(saved)}
              />
              <span
                className={themeSample}
                style={sample(saved)}
                data-custom-theme=""
              />
              Custom
              <Check aria-hidden="true" />
            </label>
          )}
        </div>
      </fieldset>
      <div className={themeOwn}>
        <div>
          <h3>Your own colours</h3>
          <p>
            Set the background, text and accent. Editing starts from the theme
            chosen above.
          </p>
        </div>
        <button
          type="button"
          className="actionButton"
          aria-haspopup="dialog"
          disabled={!!draft && !editing}
          ref={opener}
          onClick={() => {
            flushSync(() => startEditing(owner));
            dialog.current?.showModal();
          }}
        >
          Customise…
        </button>
      </div>
      <dialog
        className={themeEditor}
        aria-labelledby={title}
        data-block-file-drop=""
        ref={dialog}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (isSaveKey(event.nativeEvent)) event.preventDefault();
        }}
        onClose={() => {
          stopEditing(owner);
          opener.current?.focus();
        }}
      >
        {editing && (
          <>
            <h2 id={title}>Custom theme</h2>
            <p>
              {`Starts from ${themes[editing.base].label}. Boards keep their colours.`}
            </p>
            <div className={themeDraft}>
              <div className={themeFields}>
                {parts.map(([part, label]) => {
                  const typed = editing.fields[part];
                  const change = (event: ChangeEvent<HTMLInputElement>) =>
                    edit({
                      ...editing.fields,
                      [part]: event.currentTarget.value,
                    });
                  return (
                    <label key={part}>
                      {label}
                      <input
                        type="text"
                        value={typed}
                        maxLength={7}
                        spellCheck={false}
                        autoComplete="off"
                        aria-invalid={!hex(typed)}
                        aria-describedby={result?.problem && problemId}
                        onChange={change}
                      />
                      <input
                        type="color"
                        aria-label={`Pick ${label.toLowerCase()}`}
                        value={hex(typed) ?? editing.colours[part]}
                        onChange={change}
                      />
                    </label>
                  );
                })}
              </div>
              <span
                className={themePreview}
                style={sample(editing)}
                data-custom-theme=""
                aria-hidden="true"
              >
                <span>Top bar</span>
                <strong>Main text</strong>
                <small>Secondary text</small>
                <mark>Selected item</mark>
              </span>
            </div>
            {result?.problem && (
              <p role="alert" id={problemId}>
                {result.problem}
              </p>
            )}
            <div className={themeActions}>
              <button
                type="button"
                className="actionButton"
                onClick={() => edit({ ...themes[editing.base].colours })}
              >
                {`Reset to ${themes[editing.base].label}`}
              </button>
              <button
                type="button"
                className="actionButton"
                onClick={() => {
                  stopEditing(owner);
                  close();
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="actionButton mainButton"
                disabled={!result?.colours}
                onClick={() => {
                  saveDraft();
                  close();
                }}
              >
                Save
              </button>
            </div>
          </>
        )}
      </dialog>
    </section>
  );
}
