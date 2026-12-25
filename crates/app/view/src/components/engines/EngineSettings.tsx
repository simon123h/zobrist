import { ChevronDown, RotateCcw, Settings, X } from "lucide-react";
import { use, useId, useLayoutEffect, useRef, useState } from "react";
import { Answered, isSaveKey } from "../../component";
import type { EngineOption } from "../../generated/EngineOption";
import styles from "./EngineSettings.module.css";

const {
  dialog,
  heading,
  close,
  body,
  section,
  row,
  primary,
  slider,
  hint,
  chevron,
  actions,
  save,
} = styles;

const number = new Intl.NumberFormat("en-US");

// Threads move one by one. Memory moves through the powers of two that the engine
// accepts, so its position is an index. Both stop at what this computer carries well,
// because some engines advertise far more than a desktop has. The number field always
// uses the full range supplied by the engine.
export function performanceSlider(option: EngineOption) {
  const { kind, name, value, min, max, comfortable } = option;
  if (kind !== "spin" || min === null || max === null || comfortable === null)
    return null;
  const key = name.toLowerCase();
  if (key === "threads") {
    const limit = Math.min(max, comfortable);
    if (limit <= min) return null;
    return {
      min,
      max: limit,
      position: Math.min(Number(value), limit),
      limit,
      text: undefined,
      valueAt: (position: number) => String(position),
    };
  }
  if (key !== "hash") return null;
  const sizes: number[] = [];
  for (let size = 1; size <= Math.min(max, comfortable); size *= 2)
    if (size >= min) sizes.push(size);
  const limit = sizes.at(-1);
  if (limit === undefined || sizes.length === 1) return null;
  return {
    min: 0,
    max: sizes.length - 1,
    // A custom size rests on the power of two below it.
    position: Math.max(
      0,
      sizes.findLastIndex((size) => size <= Number(value)),
    ),
    limit,
    text: invalidNumber(option)
      ? "Invalid size"
      : `${number.format(Number(value))} MB`,
    valueAt: (position: number) => String(sizes[position]),
  };
}

function invalidNumber({ kind, value, min, max }: EngineOption) {
  return (
    kind === "spin" &&
    (value === "" ||
      !Number.isSafeInteger(Number(value)) ||
      (min !== null && Number(value) < min) ||
      (max !== null && Number(value) > max))
  );
}

export function engineOverrides(options: EngineOption[]) {
  const values: [string, string][] = [];
  for (const option of options) {
    if (option.managed !== null || option.kind === "button") continue;
    if (invalidNumber(option)) return undefined;
    const value =
      option.kind === "spin" ? String(Number(option.value)) : option.value;
    if (value !== option.initial) values.push([option.name, value]);
  }
  return Object.fromEntries(values);
}

type Props = {
  name: string;
  path: string;
  options: EngineOption[];
  saving: boolean;
  error: string;
  onCancel: () => void;
  onSave: (values: Record<string, string>) => void;
};

export function EngineSettings({
  name,
  path,
  options,
  saving,
  error,
  onCancel,
  onSave,
}: Props) {
  const title = useId();
  const engine = useId();
  // The web app brings one engine with it, whose license every visitor has to find.
  const builtIn = !use(Answered)("PickEnginePath");
  const modal = useRef<HTMLDialogElement>(null);
  const start = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const element = modal.current;
    const opener = document.activeElement;
    element?.showModal();
    // Without this, the dialog opens with a focus ring on its close button.
    start.current?.focus();
    return () => {
      element?.close();
      if (opener instanceof HTMLElement) opener.focus({ preventScroll: true });
    };
  }, []);

  const [draft, setDraft] = useState(options);
  const overrides = engineOverrides(draft);
  const editable = draft.filter(
    (option) => option.managed === null && option.kind !== "button",
  );
  const performance = editable.filter(
    (option) =>
      option.kind === "spin" &&
      ["threads", "hash"].includes(option.name.toLowerCase()),
  );
  const advanced = editable.filter((option) => !performance.includes(option));
  const managed = draft.filter((option) => !editable.includes(option));
  const lines = managed.find(
    (option) => option.name.toLowerCase() === "multipv",
  );
  const remaining = managed.filter((option) => option !== lines);

  function field(option: EngineOption) {
    return (
      <OptionField
        key={option.name}
        option={option}
        performance={performance.includes(option)}
        onChange={(value) =>
          setDraft(
            draft.map((item) => (item === option ? { ...item, value } : item)),
          )
        }
      />
    );
  }

  return (
    <dialog
      className={dialog}
      ref={modal}
      aria-labelledby={title}
      aria-describedby={engine}
      onKeyDown={(event) => {
        // Board shortcuts, including saving a game, stay outside the modal.
        event.stopPropagation();
        if (isSaveKey(event.nativeEvent)) event.preventDefault();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onCancel();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving && overrides && editable.length > 0) onSave(overrides);
        }}
      >
        <header className={heading}>
          <Settings aria-hidden="true" />
          <div>
            <h2 id={title} ref={start} tabIndex={-1}>
              Engine settings
            </h2>
            <p id={engine} title={path}>
              {name}
            </p>
            {builtIn && (
              <p>
                It runs on your device. Its{" "}
                <a
                  href="/assets/stockfish-license.txt"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  license and source
                </a>{" "}
                are open.
              </p>
            )}
          </div>
          <button
            type="button"
            className={`actionButton ${close}`}
            aria-label="Close settings"
            disabled={saving}
            onClick={onCancel}
          >
            <X aria-hidden="true" />
          </button>
        </header>
        <fieldset className={body} disabled={saving}>
          {performance.length > 0 && (
            <section className={section}>
              <h3>Performance</h3>
              {performance.map(field)}
            </section>
          )}
          {lines && (
            <p className={hint}>
              <b>{lines.name}</b> · {lines.managed}
            </p>
          )}
          {advanced.length > 0 && (
            <details className={section} open={performance.length === 0}>
              <summary>
                Advanced options
                <ChevronDown className={chevron} aria-hidden="true" />
              </summary>
              {advanced.map(field)}
            </details>
          )}
          {remaining.length > 0 && (
            <details className={section} open={editable.length === 0}>
              <summary>
                Read-only options
                <ChevronDown className={chevron} aria-hidden="true" />
              </summary>
              {remaining.map((option) => (
                <div className={row} key={option.name}>
                  <span>{option.name}</span>
                  <small>{option.managed}</small>
                </div>
              ))}
            </details>
          )}
          {options.length === 0 && <p>This engine reports no UCI options.</p>}
        </fieldset>
        <footer>
          {error && <p role="alert">{error}</p>}
          {editable.length > 0 && (
            <p className={hint}>
              {overrides
                ? "Changes apply the next time you start analysis."
                : "Enter whole numbers within the listed ranges."}
            </p>
          )}
          <div className={actions}>
            {editable.length > 0 && (
              <button
                type="button"
                className="actionButton"
                disabled={saving}
                onClick={() =>
                  setDraft(
                    options.map((option) => ({
                      ...option,
                      value: option.initial,
                    })),
                  )
                }
              >
                <RotateCcw aria-hidden="true" />
                Reset to defaults
              </button>
            )}
            <button
              type="button"
              className="actionButton"
              disabled={saving}
              onClick={onCancel}
            >
              {editable.length > 0 ? "Cancel" : "Close"}
            </button>
            {editable.length > 0 && (
              <button
                className={`actionButton ${save}`}
                type="submit"
                disabled={saving || !overrides}
              >
                {saving ? "Saving…" : "Save"}
              </button>
            )}
          </div>
        </footer>
      </form>
    </dialog>
  );
}

function OptionField({
  option,
  performance,
  onChange,
}: {
  option: EngineOption;
  performance: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const description = useId();
  const { name, kind, value, initial, min, max, choices } = option;
  const memory = performance && name.toLowerCase() === "hash";
  const label = memory ? "Memory (Hash, MB)" : name;
  const range = performanceSlider(option);
  const control = { id, "aria-describedby": description };
  return (
    <div className={performance ? `${row} ${primary}` : row}>
      <label htmlFor={id}>{label}</label>
      {kind === "spin" && (
        <input
          {...control}
          type="number"
          required
          min={min ?? undefined}
          max={max ?? undefined}
          step={1}
          value={value}
          aria-invalid={invalidNumber(option)}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {range && (
        <div className={slider}>
          <input
            type="range"
            aria-label={`${label} slider`}
            aria-valuetext={range.text}
            min={range.min}
            max={range.max}
            step={1}
            value={range.position}
            onChange={(event) =>
              onChange(range.valueAt(Number(event.target.value)))
            }
          />
          <small>{number.format(range.limit)}</small>
        </div>
      )}
      {kind === "check" && (
        <input
          {...control}
          type="checkbox"
          checked={value === "true"}
          onChange={(event) => onChange(String(event.target.checked))}
        />
      )}
      {kind === "combo" && (
        <select
          {...control}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {choices.map((choice) => (
            <option key={choice}>{choice}</option>
          ))}
        </select>
      )}
      {kind === "string" && (
        <input
          {...control}
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      <small id={description}>
        {performance &&
          (memory
            ? "Cache for analysed positions · "
            : "Parallel search workers · ")}
        Default{" "}
        {kind === "check"
          ? initial === "true"
            ? "on"
            : "off"
          : initial || "empty"}
        {min !== null &&
          max !== null &&
          ` · Range ${number.format(min)}–${number.format(max)}`}
      </small>
    </div>
  );
}
