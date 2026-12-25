import { ChevronDown } from "lucide-react";
import {
  type ReactNode,
  use,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Answered, isSaveKey } from "../component";
import type { DatabaseEntry } from "../generated/DatabaseEntry";
import type { EditableTag } from "../generated/EditableTag";
import type { GamePicture } from "../generated/GamePicture";
import type { GameResult } from "../generated/GameResult";
import { ask, errorText } from "../ipc";
import styles from "./GameDataForm.module.css";
import { type Tab, tagValue } from "./tabs";

const {
  dialog,
  heading,
  form,
  field,
  fieldName,
  control,
  refused,
  hint,
  choice,
  actions,
  destination: destinationRow,
  path: filePath,
  pickers,
} = styles;

/** The fields in the order of the form, two in a row. */
const fields = ["White", "Black", "Event", "Site", "Date", "Round"] as const;

const results: readonly { result: GameResult; text: string }[] = [
  { result: "unknown", text: "*" },
  { result: "whiteWin", text: "1-0" },
  { result: "blackWin", text: "0-1" },
  { result: "draw", text: "1/2-1/2" },
];

const refusedDate =
  "Write the date as 2026.11.26. Use ?? for a part that is unknown.";
const refusedText = "This text cannot be written into a game file.";

function FileLocation({
  path,
  placeholder,
}: {
  path: string | undefined;
  placeholder: string;
}) {
  if (!path) return <span>{placeholder}</span>;
  const display = path
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/, "");
  const parts = display.split(/[\\/]/);
  const name = parts.at(-1) ?? display;
  return (
    <div className={filePath} title={display}>
      <strong>{name}</strong>
      <span className={fieldName} dir="rtl">
        <bdi dir="ltr">{display.slice(0, -name.length)}</bdi>
      </span>
    </div>
  );
}

type Props = {
  mode: Exclude<Tab["gameData"], "closed">;
  children: ReactNode;
  picture: GamePicture;
  /** Sends the text of a field and tells whether Rust took it. */
  onSetTag: (tag: EditableTag, text: string) => Promise<boolean>;
  onSetResult: (result: GameResult) => void;
  source: string | undefined;
  target: string | undefined;
  onSave: (
    target: string | undefined,
    fields: Partial<Record<EditableTag, string>>,
    choice: "database" | "pgn" | "suggested",
  ) => Promise<void>;
  onClose: () => void;
};

export function GameDataForm({
  mode,
  children,
  picture,
  onSetTag,
  onSetResult,
  source,
  target,
  onSave,
  onClose,
}: Props) {
  // Where no file can be picked, each new game becomes an analysis of its own.
  const picksFile = use(Answered)("PickPgnPath");
  const resultId = useId();
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [picked, setPicked] = useState<string>();
  const [database, setDatabase] = useState("");
  const [entries, setEntries] = useState<DatabaseEntry[]>([]);
  const [catalogError, setCatalogError] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [suggested] = useState(target);
  const destination = database || (picked ?? suggested);
  const saving = mode === "openToSave";
  useLayoutEffect(() => {
    if (!saving) return;
    let active = true;
    void Promise.all([
      ask({ type: "ListDatabases" }),
      ask({ type: "LibraryCards" }).catch(() => null),
    ]).then(
      ([{ entries }, library]) => {
        if (active)
          setEntries(
            entries.map(({ path, name }) => ({
              path,
              name: library?.cards[path]?.title || name,
            })),
          );
      },
      (error: unknown) => {
        if (active) setCatalogError(errorText(error));
      },
    );
    return () => {
      active = false;
    };
  }, [saving]);
  const choose = async (choice: "File" | "New") => {
    setBusy(true);
    try {
      const { path } = await ask({ type: "PickPgnPath", choice, folder: null });
      if (path === null) return;
      if (!/\.pgn$/i.test(path)) {
        setProblem("Choose a file with the .pgn extension.");
        return;
      }
      setProblem("");
      setDatabase("");
      setPicked(path);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const submit = async () => {
    const element = formRef.current;
    if (!element || busy || (saving && (!destination || problem))) return;
    if (document.activeElement instanceof HTMLInputElement)
      document.activeElement.blur();
    const values = new FormData(element);
    const tags = Object.fromEntries(
      fields.map((name) => [name, String(values.get(name))]),
    );
    setBusy(true);
    try {
      await onSave(
        destination,
        tags,
        database ? "database" : picked ? "pgn" : "suggested",
      );
      element
        .querySelector<HTMLInputElement>('input[aria-invalid="true"]')
        ?.focus();
    } finally {
      setBusy(false);
    }
  };
  useLayoutEffect(() => {
    const element = dialogRef.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useLayoutEffect(() => {
    // Blurring a text field or disabling the submit button can move focus to the body.
    const handleKey = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog?.open || event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      const outside = target === document.body;
      if (!outside && !(target instanceof Node && dialog.contains(target)))
        return;
      if (
        isSaveKey(event) ||
        (saving &&
          event.key === "Enter" &&
          (outside || target === dialog || target instanceof HTMLInputElement))
      ) {
        event.preventDefault();
        void submit();
      }
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [saving, submit]);

  return (
    <dialog
      className={dialog}
      ref={dialogRef}
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault();
        if (busy) return;
        const focused = document.activeElement;
        if (focused instanceof HTMLInputElement) focused.blur();
        onClose();
      }}
    >
      <h2 className={heading} id={headingId}>
        {mode === "openToSave" ? "Save game" : "Game data"}
      </h2>
      {children}
      <form
        ref={formRef}
        className={form}
        aria-label="Game data"
        onSubmit={(event) => {
          event.preventDefault();
          if (saving) void submit();
        }}
      >
        {saving && (
          <div className={destinationRow}>
            {picksFile ? (
              <>
                <div className={field}>
                  <span className={fieldName}>Source</span>
                  <FileLocation
                    path={source}
                    placeholder={
                      picture.canSaveCopy ? "Game copy" : "Current board"
                    }
                  />
                </div>
                <div className={field} aria-live="polite">
                  <span className={fieldName}>Append game to</span>
                  <FileLocation
                    path={destination}
                    placeholder="Choose a PGN file or database"
                  />
                </div>
              </>
            ) : (
              <div className={field}>
                <span className={fieldName}>Save as</span>
                <strong>New analysis</strong>
              </div>
            )}
            <div className={pickers}>
              {picksFile && (
                <>
                  {" "}
                  <button
                    type="button"
                    className="actionButton"
                    disabled={busy}
                    onClick={() => void choose("File")}
                  >
                    Existing PGN…
                  </button>
                  <button
                    type="button"
                    className="actionButton"
                    disabled={busy}
                    onClick={() => void choose("New")}
                  >
                    New PGN…
                  </button>
                </>
              )}
              {entries.length > 0 && (
                <div className={choice}>
                  <select
                    aria-label="Destination database"
                    title="Append a copy to a database"
                    className={control}
                    disabled={busy}
                    value={database}
                    onChange={(event) => {
                      setDatabase(event.target.value);
                      setProblem("");
                    }}
                  >
                    <option value="">Database…</option>
                    {entries.map(({ path, name }) => (
                      <option
                        key={path}
                        value={path}
                        disabled={source === path}
                        title={path}
                      >
                        {entries.some(
                          (entry) => entry.path !== path && entry.name === name,
                        )
                          ? path
                          : name}
                        {source === path ? " (source)" : ""}
                      </option>
                    ))}
                  </select>
                  <ChevronDown aria-hidden="true" />
                </div>
              )}
            </div>
            {catalogError && (
              <span className={hint} role="status">
                Database list unavailable. {catalogError}
              </span>
            )}
            {problem && (
              <span className={hint} role="alert">
                {problem}
              </span>
            )}
          </div>
        )}
        {fields.map((name) => (
          <Field
            key={name}
            name={name}
            value={tagValue(picture, name)}
            disabled={busy}
            saving={saving}
            onSend={(text) => onSetTag(name, text)}
          />
        ))}
        <div className={field}>
          <label className={fieldName} htmlFor={resultId}>
            Result
          </label>
          <div className={choice}>
            <select
              id={resultId}
              className={control}
              value={picture.result}
              disabled={busy}
              onChange={(event) => {
                const chosen = results.find(
                  ({ result }) => result === event.target.value,
                );
                if (chosen !== undefined) {
                  onSetResult(chosen.result);
                }
              }}
            >
              {results.map(({ result, text }) => (
                <option key={result} value={result}>
                  {text}
                </option>
              ))}
            </select>
            <ChevronDown aria-hidden="true" />
          </div>
        </div>
        <div className={actions}>
          <button
            className="actionButton"
            type="button"
            disabled={busy}
            onClick={onClose}
          >
            {mode === "openToSave" ? "Cancel" : "Close"}
          </button>
          {mode === "openToSave" && (
            <button
              className="actionButton mainButton"
              type="submit"
              disabled={busy || !destination || !!problem}
            >
              {database ? (busy ? "Adding…" : "Add game") : "Save"}
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}

type FieldProps = {
  name: EditableTag;
  disabled: boolean;
  saving: boolean;
  /** The value of the tag in the picture. */
  value: string;
  onSend: (text: string) => Promise<boolean>;
};

function Field({ name, value, onSend, disabled, saving }: FieldProps) {
  const id = useId();
  const hintId = useId();
  const [typed, setTyped] = useState(value);
  // The text that Rust refused. The field keeps it and marks itself, and this is the one
  // text of the form that the picture does not have.
  const [refusedTyped, setRefusedTyped] = useState<string>();
  const [sent, setSent] = useState<string>();
  const [valueSeen, setValueSeen] = useState(value);
  if (valueSeen !== value) {
    // The field starts again from the picture when its tag changes there. A text that the
    // player typed on while Rust answered the text before stays, because no picture has it.
    setValueSeen(value);
    const text = typed.trim();
    if (text === valueSeen || text === sent) {
      setTyped(value);
    }
    setRefusedTyped(undefined);
  }

  const send = async () => {
    // Rust takes white space at the ends away, so it makes no difference here either.
    const text = typed.trim();
    if (text === value) {
      setTyped(value);
      setRefusedTyped(undefined);
    } else if (text !== refusedTyped) {
      setSent(text);
      const taken = await onSend(text);
      setRefusedTyped(taken ? undefined : text);
    }
  };

  const isRefused = refusedTyped !== undefined;
  return (
    <div className={field}>
      <label className={fieldName} htmlFor={id}>
        {name}
      </label>
      <input
        id={id}
        name={name}
        readOnly={disabled}
        className={isRefused ? `${control} ${refused}` : control}
        type="text"
        autoComplete="off"
        spellCheck={false}
        value={typed}
        aria-invalid={isRefused}
        aria-describedby={isRefused ? hintId : undefined}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={() => void send()}
        onKeyDown={(event) => {
          if (!saving && event.key === "Enter") {
            void send();
          }
        }}
      />
      {isRefused && (
        <span id={hintId} className={hint}>
          {name === "Date" ? refusedDate : refusedText}
        </span>
      )}
    </div>
  );
}
