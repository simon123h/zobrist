import { Printer, X } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  type ReactNode,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { isSaveKey } from "../component";
import type { BoardAppearance } from "../generated/BoardAppearance";
import type { DatabaseGame } from "../generated/DatabaseGame";
import { ask, errorText } from "../ipc";
import styles from "./PrintGames.module.css";
import {
  type Block,
  defaultSettings,
  diagramPieces,
  diagramSizes,
  fontSizes,
  gameBlocks,
  type Line,
  lettersOf,
  margins,
  namesOf,
  type PrintSettings,
  paginate,
  papers,
  readSettings,
} from "./printedGame";

const {
  dialog,
  heading,
  close,
  body,
  preview,
  sheet,
  page,
  pageTitle,
  pageNumber,
  measure,
  block,
  line,
  drawing,
  pictures,
  settings: panel,
  tabs,
  fields,
  row,
  check,
  hint,
} = styles;

const settingsKey = "zobrist.print";
const pixelsPerMillimetre = 96 / 25.4;
/** Free room in millimetres between two columns. */
const columnGap = 8;
/** Printers and print dialogs can shorten a page. No page may then flow over to a second sheet. */
const spareHeight = 8;
const sections = ["Layout", "Diagrams", "Text"] as const;

function loadSettings() {
  try {
    return readSettings(window.localStorage.getItem(settingsKey));
  } catch {
    return defaultSettings;
  }
}

type Run = { text: string; strong: boolean };
type Printed = Line & { left: number; runs: Run[]; fen?: string };

function blockElement(entry: Block) {
  const part = document.createElement("div");
  part.className = block ?? "";
  part.setAttribute("data-kind", entry.kind);
  if (entry.kind === "diagram") {
    part.classList.add(drawing ?? "");
    return part;
  }
  for (const [index, word] of entry.words.entries()) {
    if (index > 0)
      part.append(word.glued ? document.createElement("wbr") : " ");
    const span = document.createElement("span");
    span.textContent = word.text;
    if (word.strong) span.setAttribute("data-strong", "");
    part.append(span);
  }
  return part;
}

/**
 * Fills the hidden column and answers with the blocks as they stand there, where every word fits
 * into the column. React would take seconds to compare the words of a hundred games.
 */
function writeBlocks(container: HTMLElement, blocks: readonly Block[]) {
  const parts = blocks.map(blockElement);
  container.replaceChildren(...parts);
  const fitting = blocks.map((entry, index) => {
    const part = parts[index];
    if (!part || entry.kind === "diagram") return entry;
    const words = part.getElementsByTagName("span");
    const tooWide = entry.words.map(
      (_, at) => (words[at]?.offsetWidth ?? 0) > part.clientWidth,
    );
    if (!tooWide.includes(true)) return entry;
    return {
      ...entry,
      words: entry.words.flatMap((word, at) =>
        tooWide[at] ? lettersOf(word) : word,
      ),
    };
  });
  // Written after all widths are read, so that the browser lays the column out only once more.
  for (const [index, entry] of fitting.entries())
    if (entry !== blocks[index]) parts[index]?.replaceWith(blockElement(entry));
  return fitting;
}

/**
 * Reads where the browser put every word of the measured games. Each printed line keeps its
 * words and its place, so the paper cannot break a line differently from the preview.
 */
function readLines(container: HTMLElement, blocks: readonly Block[]) {
  const origin = container.getBoundingClientRect();
  const lines: Printed[] = [];
  for (const [index, entry] of blocks.entries()) {
    const part = container.children[index];
    if (!part) continue;
    if (entry.kind === "diagram") {
      const { top, height } = part.getBoundingClientRect();
      lines.push({
        block: index,
        kind: "diagram",
        left: 0,
        top: top - origin.top,
        height,
        runs: [],
        fen: entry.fen,
      });
      continue;
    }
    const height = Number.parseFloat(getComputedStyle(part).lineHeight);
    const words = part.getElementsByTagName("span");
    let line: Printed | undefined;
    for (const [at, word] of entry.words.entries()) {
      const box = words[at]?.getBoundingClientRect();
      if (!box) continue;
      const top = box.top - origin.top - (height - box.height) / 2;
      const strong = !!word.strong;
      if (!line || top - line.top > height / 2) {
        line = {
          block: index,
          kind: entry.kind,
          left: box.left - origin.left,
          top,
          height,
          runs: [{ text: word.text, strong }],
        };
        lines.push(line);
        continue;
      }
      const text = word.glued ? word.text : ` ${word.text}`;
      const last = line.runs.at(-1);
      if (last?.strong === strong) last.text += text;
      else line.runs.push({ text, strong });
    }
  }
  return lines;
}

export function PrintGames({
  path,
  pgnVersion,
  numbers,
  onClose,
}: {
  path: string;
  /** Present for a PGN file: the version its list was read from. */
  pgnVersion?: string;
  /** The games in the order in which they are printed. */
  numbers: number[];
  onClose: () => void;
}) {
  const title = useId();
  const tabId = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const start = useRef<HTMLHeadingElement>(null);
  const [settings, setSettings] = useState(loadSettings);
  const [caption, setCaption] = useState("");
  const [section, setSection] = useState<(typeof sections)[number]>("Layout");
  const [games, setGames] = useState<DatabaseGame[]>();
  const [appearance, setAppearance] = useState<BoardAppearance>();
  const [failure, setFailure] = useState("");
  const [lines, setLines] = useState<Printed[]>([]);
  const measured = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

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

  useEffect(() => {
    let active = true;
    Promise.all([
      ask({
        type: "ReadDatabaseGames",
        path,
        ...(pgnVersion !== undefined && { pgn_version: pgnVersion }),
        numbers,
      }),
      ask({ type: "GetBoardAppearance" }),
    ]).then(
      ([answer, board]) => {
        if (!active) return;
        setGames(answer.games);
        setAppearance(board.appearance);
      },
      (cause: unknown) => {
        if (active) setFailure(errorText(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [path, pgnVersion, numbers]);

  useLayoutEffect(() => {
    const element = room.current;
    if (!element) return;
    const watch = new ResizeObserver(() => setWidth(element.clientWidth));
    watch.observe(element);
    return () => watch.disconnect();
  }, []);

  function change(next: Partial<PrintSettings>) {
    const changed = { ...settings, ...next };
    setSettings(changed);
    try {
      window.localStorage.setItem(settingsKey, JSON.stringify(changed));
    } catch {
      // When storage is unavailable the settings last until the window closes.
    }
  }

  // The pages of many games take a moment. The controls answer before the pages follow.
  const applied = useDeferredValue(settings);
  const appliedCaption = useDeferredValue(caption).trim();
  const paper = papers[applied.paper];
  const margin = margins[applied.margin];
  const columns = applied.twoColumns ? 2 : 1;
  const column =
    (paper.width - 2 * margin - (columns - 1) * columnGap) / columns;
  const diagramWidth = Math.min(diagramSizes[applied.diagramSize], column);
  const { comments, variations, startDiagram, markedDiagrams } = applied;
  const blocks = useMemo(
    () =>
      games?.flatMap((game) =>
        gameBlocks(game, {
          comments,
          variations,
          startDiagram,
          markedDiagrams,
        }),
      ) ?? [],
    [games, comments, variations, startDiagram, markedDiagrams],
  );

  // A name in another script can load more of the font after the lines were read.
  const [fontLoads, countFontLoad] = useState(0);
  useEffect(() => {
    const read = () => countFontLoad((count) => count + 1);
    document.fonts.addEventListener("loadingdone", read);
    return () => document.fonts.removeEventListener("loadingdone", read);
  }, []);

  // These settings move words through the stylesheet, so the lines are read again.
  const { serif, fontSize, newPage } = applied;
  const measures = [column, diagramWidth, serif, fontSize, fontLoads];
  useLayoutEffect(() => {
    const container = measured.current;
    if (!container) return;
    const fitting = writeBlocks(container, blocks);
    setLines(readLines(container, fitting));
    container.replaceChildren();
  }, [blocks, ...measures]);
  const pages = useMemo(
    () =>
      paginate(lines, {
        height: (paper.height - 2 * margin) * pixelsPerMillimetre,
        columns,
        newPage,
      }),
    [lines, paper, margin, columns, newPage],
  );

  async function openPrintDialog() {
    if (!pages.length) return;
    setFailure("");
    try {
      await ask({ type: "PrintPages", paper: applied.paper });
    } catch (cause) {
      setFailure(errorText(cause));
    }
  }

  function chooseTab(event: KeyboardEvent<HTMLDivElement>) {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = sections.indexOf(section) + step + sections.length;
    const next = sections[index % sections.length];
    if (!next) return;
    setSection(next);
    document.getElementById(`${tabId}-${next}`)?.focus();
  }

  const checkbox = (
    key: {
      [Key in keyof PrintSettings]: PrintSettings[Key] extends boolean
        ? Key
        : never;
    }[keyof PrintSettings],
    label: string,
  ) => (
    <label className={check}>
      <input
        type="checkbox"
        checked={settings[key]}
        onChange={(event) => change({ [key]: event.target.checked })}
      />
      {label}
    </label>
  );

  const scale = Math.min(
    1,
    width / (paper.width * pixelsPerMillimetre) || Number.MIN_VALUE,
  );
  const sizes = {
    "--page-width": `${paper.width}mm`,
    "--page-height": `${paper.height}mm`,
    "--print-height": `${paper.height - spareHeight}mm`,
    "--page-margin": `${margin}mm`,
    "--column-width": `${column}mm`,
    "--diagram-width": `${diagramWidth}mm`,
    "--print-size": `${applied.fontSize}pt`,
    "--page-scale": scale,
  } as CSSProperties;
  const gameCount = numbers.length === 1 ? "1 game" : `${numbers.length} games`;
  const pageCount = pages.length === 1 ? "1 page" : `${pages.length} pages`;

  return createPortal(
    <dialog
      ref={modal}
      className={dialog}
      aria-labelledby={title}
      data-print-window=""
      onKeyDown={(event) => {
        // Board shortcuts, including saving a game, stay outside the modal.
        event.stopPropagation();
        if (isSaveKey(event.nativeEvent)) event.preventDefault();
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "p"
        ) {
          event.preventDefault();
          if (!event.repeat) void openPrintDialog();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <style>{`@page { size: ${applied.paper} portrait; margin: 0; }`}</style>
      <header className={heading}>
        <h2 id={title} ref={start} tabIndex={-1}>
          Print {gameCount}
        </h2>
        <button
          type="button"
          className={`actionButton ${close}`}
          aria-label="Close print window"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
      </header>
      <div className={body} style={sizes}>
        <section
          className={preview}
          aria-label="Page preview"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: The pages scroll, so the keyboard has to reach them.
          tabIndex={0}
        >
          <div ref={room} className={pictures} data-serif={applied.serif}>
            {!games && !failure && <p role="status">Reading the games…</p>}
            {pages.map((items, index) => (
              <div key={index} className={sheet}>
                <article
                  className={page}
                  aria-label={`Page ${index + 1}`}
                  data-board-palette={
                    applied.boardColours ? appearance?.boardPalette : undefined
                  }
                >
                  {appliedCaption && (
                    <p className={pageTitle}>{appliedCaption}</p>
                  )}
                  {items.map(({ line: item, column: at, top }) => {
                    const place = {
                      left: `calc(${margin + at * (column + columnGap)}mm + ${item.left}px)`,
                      top: `calc(${margin}mm + ${top}px)`,
                    };
                    const key = `${at} ${top}`;
                    return item.fen !== undefined ? (
                      <div key={key} className={drawing} style={place}>
                        <DiagramPicture
                          fen={item.fen}
                          pieceSet={appearance?.pieceSet ?? "cburnett"}
                          coordinates={applied.coordinates}
                        />
                      </div>
                    ) : (
                      <div
                        key={key}
                        className={line}
                        data-kind={item.kind}
                        style={{ ...place, lineHeight: `${item.height}px` }}
                      >
                        {item.runs.map((run, index) =>
                          run.strong ? <b key={index}>{run.text}</b> : run.text,
                        )}
                      </div>
                    );
                  })}
                  {applied.pageNumbers && (
                    <p className={pageNumber}>{index + 1}</p>
                  )}
                </article>
              </div>
            ))}
          </div>
        </section>
        <section className={panel} aria-label="Print settings">
          <div
            role="tablist"
            aria-label="Print settings"
            className={tabs}
            onKeyDown={chooseTab}
          >
            {sections.map((name) => (
              <button
                key={name}
                id={`${tabId}-${name}`}
                type="button"
                role="tab"
                aria-selected={section === name}
                aria-controls={`${tabId}-panel`}
                tabIndex={section === name ? 0 : -1}
                onClick={() => setSection(name)}
              >
                {name}
              </button>
            ))}
          </div>
          <div
            id={`${tabId}-panel`}
            role="tabpanel"
            aria-labelledby={`${tabId}-${section}`}
            className={fields}
          >
            {section === "Layout" && (
              <>
                <Choice
                  label="Paper"
                  value={settings.paper}
                  names={namesOf(papers)}
                  choose={(paper) => change({ paper })}
                />
                <Choice
                  label="Margins"
                  value={settings.margin}
                  names={namesOf(margins)}
                  choose={(margin) => change({ margin })}
                />
                {checkbox("twoColumns", "Two columns")}
                {checkbox("newPage", "Start each game on a new page")}
                {checkbox("pageNumbers", "Page numbers")}
              </>
            )}
            {section === "Diagrams" && (
              <>
                {checkbox("startDiagram", "Set-up starting positions")}
                {checkbox("markedDiagrams", "Positions marked in the game")}
                <Choice
                  label="Size"
                  value={settings.diagramSize}
                  names={namesOf(diagramSizes)}
                  choose={(diagramSize) => change({ diagramSize })}
                />
                {checkbox("coordinates", "Coordinates")}
                {checkbox("boardColours", "Colours of your board")}
                <p className={hint}>
                  Diagrams use your piece set. The dot beside a diagram shows
                  who is to move.
                </p>
              </>
            )}
            {section === "Text" && (
              <>
                <label className={row}>
                  Page title
                  <input
                    type="text"
                    maxLength={80}
                    placeholder="None"
                    value={caption}
                    onChange={(event) => setCaption(event.target.value)}
                  />
                </label>
                <Choice
                  label="Font"
                  value={settings.serif ? "Serif" : "Sans serif"}
                  names={["Sans serif", "Serif"]}
                  choose={(font) => change({ serif: font === "Serif" })}
                />
                <label className={row}>
                  Font size
                  <span>
                    <input
                      type="range"
                      min={fontSizes.min}
                      max={fontSizes.max}
                      step={0.5}
                      value={settings.fontSize}
                      aria-valuetext={`${settings.fontSize} points`}
                      onChange={(event) =>
                        change({ fontSize: event.target.valueAsNumber })
                      }
                    />
                    <output>{settings.fontSize} pt</output>
                  </span>
                </label>
                {checkbox("comments", "Comments")}
                {checkbox("variations", "Variations")}
              </>
            )}
          </div>
          <footer>
            {failure && <p role="alert">{failure}</p>}
            {games && (
              <p className={hint} role="status">
                {pageCount} on {applied.paper}. The print dialog can also save a
                PDF.
              </p>
            )}
            <button type="button" className="actionButton" onClick={onClose}>
              Close
            </button>
            <button
              type="button"
              className="actionButton mainButton"
              title="Open the print dialog (Ctrl+P)"
              disabled={!pages.length}
              onClick={() => void openPrintDialog()}
            >
              <Printer aria-hidden="true" />
              Print…
            </button>
          </footer>
        </section>
        <div
          ref={measured}
          className={measure}
          data-serif={applied.serif}
          aria-hidden="true"
        />
      </div>
    </dialog>,
    document.body,
  );
}

function Choice<Name extends string>({
  label,
  value,
  names,
  choose,
}: {
  label: ReactNode;
  value: Name;
  names: readonly Name[];
  choose: (name: Name) => void;
}) {
  return (
    <label className={row}>
      {label}
      <select
        value={value}
        onChange={(event) => {
          const chosen = names.find((name) => name === event.target.value);
          if (chosen) choose(chosen);
        }}
      >
        {names.map((name) => (
          <option key={name}>{name}</option>
        ))}
      </select>
    </label>
  );
}

const eight = [0, 1, 2, 3, 4, 5, 6, 7];
const darkSquares = eight
  .flatMap((row) =>
    eight
      .filter((file) => (file + row) % 2)
      .map((file) => `M${file} ${row}h1v1h-1z`),
  )
  .join("");
const ranks = eight.map((row) => row + 0.62).join(" ");
const fileCentres = eight.map((file) => file + 0.5).join(" ");

/**
 * Drawn as a picture, because browsers leave out background colours when they print. Hundreds of
 * diagrams can be on the pages, so each one is few elements and is drawn again only if it changes.
 */
const DiagramPicture = memo(function DiagramPicture({
  fen,
  pieceSet,
  coordinates,
}: {
  fen: string;
  pieceSet: string;
  coordinates: boolean;
}) {
  const white = fen.split(" ")[1] !== "b";
  const left = coordinates ? 0.45 : 0.05;
  return (
    <svg
      viewBox={`${-left} -0.05 ${left + 8.5} ${coordinates ? 8.5 : 8.1}`}
      role="img"
      aria-label={`Position ${fen}`}
    >
      <rect width={8} height={8} data-square="light" />
      <path d={darkSquares} data-square="dark" />
      <rect width={8} height={8} data-frame="" />
      {diagramPieces(fen).map(({ name, file, row }) => (
        <image
          key={`${file}${row}`}
          href={`/pieces/${pieceSet}/${name}.svg`}
          x={file}
          y={row}
          width={1}
          height={1}
        />
      ))}
      {coordinates && (
        <>
          <text x={eight.map(() => -0.24).join(" ")} y={ranks}>
            87654321
          </text>
          <text x={fileCentres} y={8.36}>
            abcdefgh
          </text>
        </>
      )}
      <circle
        cx={8.26}
        cy={white ? 7.8 : 0.2}
        r={0.13}
        data-to-move={white ? "white" : "black"}
      />
    </svg>
  );
});
