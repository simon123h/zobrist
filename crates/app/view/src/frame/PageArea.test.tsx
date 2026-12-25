import { Info } from "lucide-react";
import {
  Children,
  type EffectCallback,
  isValidElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import { afterEach, expect, test, vi } from "vitest";
import {
  BoardSettingsForm,
  BoardSettingsProvider,
} from "../board/BoardSettings";
import { Answered, Site } from "../component";
import { components } from "../components/list";
import type { FileCollection } from "../generated/FileCollection";
import { IconBar, pageEntry } from "./IconBar";
import { PageArea } from "./PageArea";
import { startTheme, ThemeSettings } from "./Theme";

const ask = vi.hoisted(() =>
  vi.fn(async ({ type }: { type: string }): Promise<unknown> => {
    if (type === "Version") return { version: "1.2.3" };
    if (type === "GetBoardAppearance")
      return {
        appearance: {
          pieceSet: "merida",
          boardPalette: "ocean",
          showCoordinates: true,
          pieceSize: 100,
          markRepertoire: true,
          ratedMoves: "outsideRepertoire",
        },
      };
    return {};
  }),
);
vi.mock("../ipc", () => ({ ask, errorText: String }));
const effects = vi.hoisted(() => [] as EffectCallback[]);
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_: unknown, current: () => unknown) => current(),
  useEffect: (run: EffectCallback) => effects.push(run),
}));
afterEach(() => {
  vi.unstubAllGlobals();
});

function libraryPages() {
  const app = {
    openDocument: vi.fn(),
    closeDocument: vi.fn(),
    renameDocument: vi.fn(),
    followSelection: vi.fn(),
    showPage: vi.fn(),
    openOnBoard: vi.fn(),
    tell: vi.fn(),
  };
  return components.flatMap((component) =>
    component.name === "Files" || component.name === "Databases"
      ? [{ component, app }]
      : [],
  );
}

test("a split document opens games in its own pane even when the file is open twice", () => {
  const files = libraryPages().find(
    ({ component }) => component.name === "Files",
  );
  if (!files) throw new Error("Missing Files page");
  const change = vi.fn();
  renderToStaticMarkup(
    <PageArea
      page="Files"
      documentPath="/league.pgn"
      tabKey={{ document: "copy" }}
      column={3}
      active
      tabs={[]}
      change={change}
      pages={[
        {
          ...files,
          component: {
            ...files.component,
            page: {
              ...files.component.page,
              view: ({ app }) => {
                app.openOnBoard({ game: 42, picture: {} as never });
                return null;
              },
            },
          },
        },
      ]}
    />,
  );
  expect(change).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "openTab",
      game: 42,
      fromDocument: "/league.pgn",
      target: { document: "copy" },
    }),
  );
});

test("only the focused PGN pane supplies the board's save target", () => {
  const files = libraryPages().find(
    ({ component }) => component.name === "Files",
  );
  if (!files) throw new Error("Missing Files page");
  const render = (focused: boolean) =>
    renderToStaticMarkup(
      <PageArea
        page="Files"
        documentPath="/league.pgn"
        column={1}
        active
        onActivate={focused ? undefined : vi.fn()}
        tabs={[]}
        change={vi.fn()}
        pages={[
          {
            ...files,
            component: {
              ...files.component,
              page: {
                ...files.component.page,
                view: ({ active }) => (
                  <span>{active ? "Save here" : "Other pane"}</span>
                ),
              },
            },
          },
        ]}
      />,
    );
  expect(render(false)).toContain("Other pane");
  expect(render(true)).toContain("Save here");
});

test("Files waits for the first PGN list even when the database list is empty", async () => {
  const pages = libraryPages();
  const render = () =>
    renderToStaticMarkup(
      <PageArea page="Home" tabs={[]} change={vi.fn()} pages={pages} />,
    );
  let finish = (_: FileCollection) => {};
  const pending = new Promise<FileCollection>((resolve) => {
    finish = resolve;
  });
  ask.mockImplementation(async ({ type }) => {
    if (type === "ListDatabases") return { entries: [] };
    if (type === "LibraryCards") return { cards: {}, tags: [] };
    if (type === "LichessStudyAccount") return { name: null, pending: false };
    if (type === "GetFileCollection") return { collection: await pending };
    throw new Error(type);
  });
  render();
  for (const effect of effects) effect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ask).toHaveBeenCalledWith({ type: "LibraryCards" });
  expect(ask).toHaveBeenCalledWith({ type: "GetFileCollection" });
  expect(render()).not.toContain("Open a file to get started");
  finish({
    type: "Ready",
    entries: [{ kind: "File", name: "League.pgn", path: "/League.pgn" }],
  });
  await vi.waitFor(() => expect(render()).toContain("League.pgn"));
  expect(render()).toContain('aria-label="Files"');
});

test("Files promises something for today only where a page can have it", () => {
  const pages = libraryPages();
  const render = (shown: typeof pages) =>
    renderToStaticMarkup(
      <PageArea page="Home" tabs={[]} change={vi.fn()} pages={shown} />,
    );
  expect(render(pages)).toContain("For you today");
  const files = render(
    pages.filter(({ component }) => component.name === "Files"),
  );
  expect(files).toContain("Start a new game");
  expect(files).not.toContain("For you today");
});

test("Opening repertoire lists assigned databases by color and uses their saved names", async () => {
  const pages = libraryPages();
  const render = () =>
    renderToStaticMarkup(
      <PageArea
        page="Opening repertoire"
        tabs={[]}
        change={vi.fn()}
        pages={pages}
      />,
    );
  const load = async (cards: object) => {
    ask.mockImplementation(async ({ type }) => {
      if (type === "ListDatabases") {
        return {
          entries: ["Club", "London", "French"].map((name) => ({
            path: `/${name}`,
            name: `${name}.zobrist`,
          })),
        };
      }
      if (type === "LibraryCards")
        return {
          cards,
          tags: [
            {
              name: "Blitz",
              showInMyGames: true,
              collections: ["/London", "/Club"],
            },
          ],
        };
      throw new Error(type);
    });
    effects.length = 0;
    render();
    for (const effect of effects) effect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return render();
  };
  expect(await load({})).toContain("Use as");
  expect(await load({ "/London": { uses: ["WhiteRepertoire"] } })).toContain(
    "Use as → Black repertoire",
  );
  const both = await load({
    "/London": { uses: ["WhiteRepertoire", "BlackRepertoire"] },
  });
  expect(both).toMatch(/Repertoire for both colours.*London/);
  expect(both).not.toContain("Use as");
  const page = await load({
    "/Club": { uses: ["MyGames"] },
    "/London": { uses: ["WhiteRepertoire"], title: "Queen pawn" },
    "/French": { uses: ["BlackRepertoire"] },
  });
  expect(page).toMatch(
    /White repertoire.*Queen pawn.*Black repertoire.*French/,
  );
  expect(page).not.toContain("Club");
  expect(page).toContain("Blitz");
  expect(page).not.toContain("Manage Queen pawn");
  expect(page).not.toContain("Coming soon");
});

function iconBarCommands() {
  return {
    onAssistant: vi.fn(),
    onChoose: vi.fn(),
    onOpen: vi.fn(),
    onDrag: vi.fn(),
    onDrop: vi.fn(),
    onCancelDrag: vi.fn(),
  };
}

test("Feedback and Assistant stand directly above User in both sidebar sizes", () => {
  for (const open of [true, false]) {
    const bar = renderToStaticMarkup(
      <IconBar
        open={open}
        currentPage="User"
        assistantOpen
        {...iconBarCommands()}
      />,
    );
    const labels = [...bar.matchAll(/<button[^>]* aria-label="([^"]+)"/g)];
    expect(labels.map((match) => match[1])).toEqual([
      "Files",
      "Events",
      "Engines",
      "Opening repertoire",
      "My games",
      "Tactics",
      "Feedback",
      "Assistant",
      "User",
      "Settings",
    ]);
    expect(bar).toContain(
      open
        ? 'aria-label="Assistant" aria-haspopup="dialog" aria-expanded="true"'
        : 'aria-label="Assistant" title="Assistant" aria-haspopup="dialog" aria-expanded="true"',
    );
  }
});

test("the website hides a page from an account that may not open it, and only that page", () => {
  const entries = (pages: { Feedback: string; Engines?: null }) =>
    [
      ...renderToStaticMarkup(
        <Site value={{ pages, settings: {} }}>
          <IconBar
            open={false}
            currentPage="User"
            assistantOpen={false}
            {...iconBarCommands()}
          />
        </Site>,
      ).matchAll(/<button[^>]* aria-label="([^"]+)"/g),
    ].map(([, name]) => name);
  expect(entries({ Feedback: "Send it to us" })).toContain("Engines");
  expect(entries({ Feedback: "Send it to us", Engines: null })).toEqual([
    "Files",
    "Events",
    "Opening repertoire",
    "My games",
    "Tactics",
    "Feedback",
    "Assistant",
    "User",
    "Settings",
  ]);
});

test("the Assistant entry opens its window from a click or a key at either width, and never a page", () => {
  for (const open of [true, false]) {
    const commands = iconBarCommands();
    type Entry = {
      "aria-label": string;
      type: string;
      onClick: (event: { ctrlKey: boolean; metaKey: boolean }) => void;
    };
    function Bar() {
      const bar = IconBar({
        open,
        currentPage: "User",
        assistantOpen: false,
        ...commands,
      });
      const assistant = Children.toArray(bar.props.children)
        .flatMap((group) =>
          isValidElement<{ children: ReactNode }>(group)
            ? Children.toArray(group.props.children)
            : [],
        )
        .find(
          (item) =>
            isValidElement<Entry>(item) &&
            item.props["aria-label"] === "Assistant",
        );
      if (!isValidElement<Entry>(assistant))
        throw new Error("Missing Assistant entry");
      // Enter and Space reach a button as a click, so the entry needs no key handler.
      expect(assistant.type).toBe("button");
      expect(assistant.props.type).toBe("button");
      assistant.props.onClick({ ctrlKey: false, metaKey: false });
      expect(commands.onAssistant).toHaveBeenCalledTimes(1);
      assistant.props.onClick({ ctrlKey: true, metaKey: false });
      expect(commands.onAssistant).toHaveBeenCalledTimes(2);
      expect(commands.onChoose).not.toHaveBeenCalled();
      expect(commands.onOpen).not.toHaveBeenCalled();
      return null;
    }
    renderToStaticMarkup(<Bar />);
  }
});

test("the Feedback page opens on an empty feedback form under its own heading, and its tab and its entry name it", () => {
  expect(pageEntry("Feedback")).toEqual({
    page: "Feedback",
    icon: Info,
    name: "Feedback",
  });
  const feedback = renderToStaticMarkup(
    <PageArea
      page="Feedback"
      active
      tabs={[]}
      change={vi.fn()}
      pages={libraryPages()}
    />,
  );
  expect(feedback).toMatch(
    /^<main[^>]*data-section="Feedback"[^>]*><h1[^>]*>Feedback<\/h1><section[^>]*><h2[^>]*>Beta feedback<\/h2>.*<\/section><\/main>$/,
  );
  expect(feedback.match(/<textarea[^>]*><\/textarea>/g)).toHaveLength(2);
  expect(feedback).toMatch(
    /<button type="button" class="actionButton" disabled="">.*Copy feedback<\/button>/,
  );
});

async function settingsPanes(columns: readonly (1 | 3 | undefined)[]) {
  const { prelude } = await prerender(
    <BoardSettingsProvider>
      {columns.map((column) => (
        <PageArea
          key={column ?? 0}
          page="Settings"
          column={column}
          tabs={[]}
          change={vi.fn()}
          pages={[]}
        />
      ))}
    </BoardSettingsProvider>,
  );
  return new Response(prelude).text();
}

/** Each Theme section of the page as its rows of name, value, preview and whether it is checked. */
function themeSections(page: string) {
  return [
    ...page.matchAll(/<section [^>]*aria-label="Theme">.*?<\/section>/g),
  ].map(([section]) =>
    [
      ...section.matchAll(
        /<label[^>]*><input type="radio"([^>]*)\/><span[^>]*data-theme="([^"]+)"[^>]*><\/span>([^<]+)</g,
      ),
    ].map(([, input = "", preview, name]) => [
      name,
      input.match(/value="([^"]+)"/)?.[1],
      preview,
      input.includes('checked=""'),
    ]),
  );
}

const themeRows = (checked: string) =>
  [
    ["Dark", "dark"],
    ["Light", "light"],
    ["Midnight", "midnight"],
    ["Sepia", "sepia"],
  ].map(([name = "", id]) => [name, id, id, name === checked]);

test("Settings opens on Board appearance and keeps the other categories mounted out of sight", async () => {
  const page = await settingsPanes([undefined]);
  expect(
    [...page.matchAll(/<li><button type="button"([^>]*)>([^<]+)</g)].map(
      ([, current, name]) => [name, current],
    ),
  ).toEqual([
    ["Board appearance", ' aria-current="true"'],
    ["Theme", ""],
    ["Sidebar", ""],
    ["Keyboard shortcuts", ""],
    ["Local library", ""],
    ["Endgame tablebases", ""],
    ["About", ""],
  ]);
  expect(page).toMatch(/<div><section [^>]*aria-label="Board appearance">/);
  expect(page).toContain('checked="" value="ocean"');
  expect(page).toContain('checked="" value="merida"');
  expect(page).toMatch(
    /<div hidden=""><section [^>]*aria-label="Theme"><h2>Theme<\/h2>.*<legend [^>]*>App colours<\/legend>/,
  );
  expect(themeSections(page)).toEqual([themeRows("Dark")]);
  expect(page).toMatch(
    /<div hidden=""><details [^>]*open=""><summary>Keyboard shortcuts<\/summary>/,
  );
  expect(page).toMatch(
    /<div hidden=""><section [^>]*aria-label="Local library">/,
  );
  expect(page).toContain("Import from a previous profile");
  expect(page).toMatch(
    /<div hidden=""><section [^>]*aria-label="About"><h2>About<\/h2>.*zobrist <!-- -->1\.2\.3<\/p>/,
  );
  expect(page.match(/ hidden=""/g)).toHaveLength(6);
  expect(page).toMatch(
    /<div hidden=""><section [^>]*aria-label="Sidebar"><h2>Sidebar<\/h2>.*<input type="checkbox"\/>Open the sidebar when Zobrist starts<\/label>/,
  );
});

test("the website adds its own settings, leaves out those for files of the computer and brings its own Feedback", async () => {
  const pages = (page: "Settings" | "Feedback") => (
    <PageArea page={page} tabs={[]} change={vi.fn()} pages={[]} />
  );
  const { prelude } = await prerender(
    <BoardSettingsProvider>
      <Answered value={() => false}>
        <Site
          value={{
            pages: { Feedback: <p>Send it to us</p> },
            settings: { Privacy: <p>What Zobrist records</p> },
          }}
        >
          {pages("Settings")}
          {pages("Feedback")}
        </Site>
      </Answered>
    </BoardSettingsProvider>,
  );
  const page = await new Response(prelude).text();
  expect(
    [...page.matchAll(/<li><button type="button"[^>]*>([^<]+)</g)].map(
      ([, name]) => name,
    ),
  ).toEqual([
    "Board appearance",
    "Theme",
    "Sidebar",
    "Keyboard shortcuts",
    "Privacy",
    "About",
  ]);
  expect(page).toContain('<div hidden=""><p>What Zobrist records</p></div>');
  expect(page).toContain("Feedback</h1><p>Send it to us</p></main>");
});

test("a window without move hints leaves out their switches", () => {
  const form = (moveHints?: boolean) =>
    renderToStaticMarkup(
      <BoardSettingsProvider>
        <BoardSettingsForm {...(moveHints !== undefined && { moveHints })} />
      </BoardSettingsProvider>,
    );
  for (const name of ["Opening repertoire", "Live analysis"]) {
    expect(form()).toContain(`${name}</legend>`);
    expect(form(false)).not.toContain(name);
  }
  expect(form(false)).toContain("Show coordinates");
});

test("board settings show only the move hints that have an answer", () => {
  const form = (answers: string[]) =>
    renderToStaticMarkup(
      <Answered value={(type) => answers.includes(type)}>
        <BoardSettingsProvider>
          <BoardSettingsForm />
        </BoardSettingsProvider>
      </Answered>,
    );
  expect(form([])).not.toMatch(/(Opening repertoire|Live analysis)<\/legend>/);
  const repertoire = form(["RepertoireMoves"]);
  expect(repertoire).toContain("Opening repertoire</legend>");
  expect(repertoire).not.toContain("Live analysis</legend>");
  const live = form(["LiveAnalysis"]);
  expect(live).toContain("Live analysis</legend>");
  expect(live).not.toContain("Opening repertoire</legend>");
});

function savedProfile(saved: Record<string, string>) {
  const values = new Map(Object.entries(saved));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

/** Starts the desktop window on this storage and returns the attributes of its document.
    The custom properties on the style of the document share the map, under their own names. */
function startDesktop(storage: Pick<Storage, "getItem" | "setItem">) {
  const attributes = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: storage });
  vi.stubGlobal("document", {
    documentElement: {
      setAttribute: (name: string, value: string) =>
        attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
      style: {
        setProperty: (name: string, value: string) =>
          attributes.set(name, value),
        removeProperty: (name: string) => attributes.delete(name),
      },
    },
  });
  startTheme();
  return attributes;
}

/** The radio buttons of the Theme picker by value, as a player would press them. */
function themeRadios() {
  const radios = new Map<string, () => void>();
  const collect = (node: ReactNode) => {
    if (
      !isValidElement<{
        children?: ReactNode;
        type?: string;
        value?: string;
        onChange?: () => void;
      }>(node)
    )
      return;
    const { type, value, onChange, children } = node.props;
    if (node.type === "input" && type === "radio" && value && onChange)
      radios.set(value, onChange);
    for (const child of Children.toArray(children)) collect(child);
  };
  function Picker() {
    const picker = ThemeSettings();
    collect(picker);
    return picker;
  }
  renderToStaticMarkup(<Picker />);
  return radios;
}

test("a saved theme colours the window before Zobrist draws it", async () => {
  const document = startDesktop(savedProfile({ "zobrist.theme": "sepia" }));
  expect(document.get("data-theme")).toBe("sepia");
  expect(themeSections(await settingsPanes([undefined]))).toEqual([
    themeRows("Sepia"),
  ]);
});

test("Zobrist starts on Dark when the saved theme is absent, unknown or unreadable", async () => {
  for (const storage of [
    savedProfile({}),
    savedProfile({ "zobrist.theme": "neon" }),
    savedProfile({ "zobrist.theme": "Light" }),
    {
      getItem: () => {
        throw new Error("The operation is insecure.");
      },
      setItem: vi.fn(),
    },
  ]) {
    startDesktop(savedProfile({ "zobrist.theme": "midnight" }));
    const document = startDesktop(storage);
    expect(document.get("data-theme")).toBe("dark");
    expect(themeSections(await settingsPanes([undefined]))).toEqual([
      themeRows("Dark"),
    ]);
  }
});

test("choosing a theme recolours the window at once, checks it in every open Settings pane and leaves the board alone", async () => {
  const storage = savedProfile({});
  const document = startDesktop(storage);
  expect(document.get("data-theme")).toBe("dark");
  for (const [value, name] of [
    ["light", "Light"],
    ["midnight", "Midnight"],
    ["sepia", "Sepia"],
    ["dark", "Dark"],
    ["light", "Light"],
  ] as const) {
    themeRadios().get(value)?.();
    expect(document.get("data-theme")).toBe(value);
    expect(storage.values).toEqual(new Map([["zobrist.theme", value]]));
    const page = await settingsPanes([1, 3]);
    expect(themeSections(page)).toEqual([themeRows(name), themeRows(name)]);
    expect(page.match(/checked="" value="ocean"/g)).toHaveLength(2);
    expect(page.match(/checked="" value="merida"/g)).toHaveLength(2);
  }
  expect(ask).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "SetBoardAppearance" }),
  );
});

test("a theme that cannot be saved still applies until Zobrist closes", async () => {
  const document = startDesktop({
    getItem: () => null,
    setItem: () => {
      throw new Error("The quota has been exceeded.");
    },
  });
  themeRadios().get("midnight")?.();
  expect(document.get("data-theme")).toBe("midnight");
  expect(themeSections(await settingsPanes([undefined]))).toEqual([
    themeRows("Midnight"),
  ]);
});

type ThemeControl = {
  value?: string;
  disabled?: boolean;
  onClick?: () => void;
  onChange?: (event: { currentTarget: { value: string } }) => void;
  onClose?: () => void;
};

/** The Theme controls of each open Settings pane by the name a player reads, and their markup.
    A radio button goes by its value, a field by its label and the editor itself by "dialog". */
function themePanes(count = 1) {
  type Node = ThemeControl & {
    children?: ReactNode;
    type?: string;
    "aria-label"?: string;
  };
  const text = (node: ReactNode): string =>
    typeof node === "string"
      ? node
      : isValidElement<Node>(node)
        ? Children.toArray(node.props.children).map(text).join("")
        : "";
  const collect = (
    node: ReactNode,
    controls: Map<string, ThemeControl>,
    label = "",
  ) => {
    if (!isValidElement<Node>(node)) return;
    const { props } = node;
    if (node.type === "input")
      controls.set(
        props["aria-label"] ??
          (props.type === "radio" ? (props.value ?? "") : label),
        props,
      );
    if (node.type === "button") controls.set(text(node), props);
    if (node.type === "dialog") controls.set("dialog", props);
    for (const child of Children.toArray(props.children))
      collect(child, controls, node.type === "label" ? text(node) : label);
  };
  const panes: Map<string, ThemeControl>[] = [];
  function Pane() {
    const pane = ThemeSettings();
    const controls = new Map<string, ThemeControl>();
    collect(pane, controls);
    panes.push(controls);
    return pane;
  }
  const markup = renderToStaticMarkup(
    Array.from({ length: count }, (_, index) => <Pane key={index} />),
  );
  return { panes, markup };
}

const type = (value: string) => ({ currentTarget: { value } });
const fields = (pane?: Map<string, ThemeControl>) =>
  ["Background", "Text", "Accent"].map((name) => pane?.get(name)?.value);
const customised = (
  base: string,
  background: string,
  text: string,
  accent: string,
) => ({
  "data-theme": base,
  "data-custom-theme": "",
  "--background-color": background,
  "--text-color": text,
  "--analysis-accent": accent,
});

/** The Custom choice of each Theme section as its preview colours and whether it is checked. */
const customRows = (page: string) =>
  [
    ...page.matchAll(
      /<label[^>]*><input type="radio"([^>]*)\/><span[^>]*style="([^"]*)"[^>]*><\/span>Custom</g,
    ),
  ].map(([, input = "", style]) => [style, input.includes('checked=""')]);

test("customising a theme previews its colours on the whole window but the board and saves nothing yet", async () => {
  const storage = savedProfile({ "zobrist.theme": "light" });
  const document = startDesktop(storage);
  themePanes().panes[0]?.get("Customise…")?.onClick?.();
  const { panes, markup } = themePanes();
  expect(markup).toMatch(
    /<dialog [^>]*><h2 id="[^"]+">Custom theme<\/h2><p>Starts from Light\. Boards keep their colours\.<\/p>/,
  );
  expect(fields(panes[0])).toEqual(["#ffffff", "#1b2226", "#0b7461"]);
  panes[0]?.get("Background")?.onChange?.(type("#F4F8FB"));
  expect(Object.fromEntries(document)).toEqual(
    customised("light", "#f4f8fb", "#1b2226", "#0b7461"),
  );
  expect(storage.values).toEqual(new Map([["zobrist.theme", "light"]]));
  const page = await settingsPanes([undefined]);
  expect(themeSections(page)).toEqual([themeRows("Light")]);
  expect(page).toContain('checked="" value="ocean"');
  expect(page).toContain('checked="" value="merida"');
  expect(ask).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "SetBoardAppearance" }),
  );
});

test("Reset returns the editor to its starting theme, and Cancel or closing it puts the chosen theme back", () => {
  const storage = savedProfile({ "zobrist.theme": "light" });
  const document = startDesktop(storage);
  for (const close of ["Cancel", "dialog"]) {
    themePanes().panes[0]?.get("Customise…")?.onClick?.();
    themePanes().panes[0]?.get("Text")?.onChange?.(type("#3a0d2e"));
    expect(fields(themePanes().panes[0])).toEqual([
      "#ffffff",
      "#3a0d2e",
      "#0b7461",
    ]);
    themePanes().panes[0]?.get("Reset to Light")?.onClick?.();
    expect(fields(themePanes().panes[0])).toEqual([
      "#ffffff",
      "#1b2226",
      "#0b7461",
    ]);
    expect(Object.fromEntries(document)).toEqual(
      customised("light", "#ffffff", "#1b2226", "#0b7461"),
    );
    themePanes().panes[0]?.get("Background")?.onChange?.(type("#f4f8fb"));
    const editor = themePanes().panes[0]?.get(close);
    if (close === "Cancel") editor?.onClick?.();
    else editor?.onClose?.();
    expect(Object.fromEntries(document)).toEqual({ "data-theme": "light" });
    expect(themePanes().markup).not.toContain("Custom theme");
    expect(storage.values).toEqual(new Map([["zobrist.theme", "light"]]));
  }
});

test("a saved custom theme survives a restart, another theme in between and a cancelled edit", async () => {
  const storage = savedProfile({});
  startDesktop(storage);
  themePanes().panes[0]?.get("Customise…")?.onClick?.();
  themePanes().panes[0]?.get("Background")?.onChange?.(type("#2b2233"));
  themePanes().panes[0]?.get("Save")?.onClick?.();
  const saved = new Map([
    [
      "zobrist.custom-theme",
      '{"base":"dark","background":"#2b2233","text":"#edf1f4","accent":"#79d7c1"}',
    ],
    ["zobrist.theme", "custom"],
  ]);
  expect(storage.values).toEqual(saved);

  const document = startDesktop(storage);
  const custom = customised("dark", "#2b2233", "#edf1f4", "#79d7c1");
  const preview =
    "--background-color:#2b2233;--text-color:#edf1f4;--analysis-accent:#79d7c1";
  expect(Object.fromEntries(document)).toEqual(custom);
  let page = await settingsPanes([1, 3]);
  expect(themeSections(page)).toEqual([themeRows(""), themeRows("")]);
  expect(customRows(page)).toEqual([
    [preview, true],
    [preview, true],
  ]);

  themeRadios().get("midnight")?.();
  expect(Object.fromEntries(document)).toEqual({ "data-theme": "midnight" });
  page = await settingsPanes([undefined]);
  expect(themeSections(page)).toEqual([themeRows("Midnight")]);
  expect(customRows(page)).toEqual([[preview, false]]);
  themeRadios().get("custom")?.();
  expect(Object.fromEntries(document)).toEqual(custom);
  expect(storage.values).toEqual(saved);

  themePanes().panes[0]?.get("Customise…")?.onClick?.();
  expect(fields(themePanes().panes[0])).toEqual([
    "#2b2233",
    "#edf1f4",
    "#79d7c1",
  ]);
  themePanes().panes[0]?.get("Accent")?.onChange?.(type("#ffc861"));
  themePanes().panes[0]?.get("Reset to Dark")?.onClick?.();
  themePanes().panes[0]?.get("Cancel")?.onClick?.();
  expect(Object.fromEntries(document)).toEqual(custom);
  expect(customRows(await settingsPanes([undefined]))).toEqual([
    [preview, true],
  ]);
  expect(storage.values).toEqual(saved);
});

test("every built-in theme opens the editor on its own readable colours", () => {
  for (const [theme, colours] of [
    ["dark", ["#1e2225", "#edf1f4", "#79d7c1"]],
    ["light", ["#ffffff", "#1b2226", "#0b7461"]],
    ["midnight", ["#121a2b", "#e6ebf5", "#8cb4ff"]],
    ["sepia", ["#f7f1e6", "#2d241b", "#8a4b14"]],
  ] as const) {
    startDesktop(savedProfile({ "zobrist.theme": theme }));
    themePanes().panes[0]?.get("Customise…")?.onClick?.();
    const { panes, markup } = themePanes();
    expect(fields(panes[0])).toEqual(colours);
    expect(markup).not.toContain('role="alert"');
    expect(panes[0]?.get("Save")?.disabled).toBe(false);
  }
});

test("the editor explains a colour it cannot use and keeps showing the last readable one", () => {
  const storage = savedProfile({});
  const document = startDesktop(storage);
  themePanes().panes[0]?.get("Customise…")?.onClick?.();
  const dark = customised("dark", "#1e2225", "#edf1f4", "#79d7c1");
  const hex =
    "Background needs a # and six digits or letters from a to f, such as #1e2225.";
  for (const [name, value, problem] of [
    ["Background", "#12", hex],
    ["Background", "red", hex],
    ["Background", "#1e2225; --board-azure-dark: red", hex],
    [
      "Text",
      "#2a2f33",
      "Text is too close to the background to read. Make one of them lighter or darker.",
    ],
    [
      "Accent",
      "#1e2225",
      "The accent is too close to the background to see. Make it lighter or darker.",
    ],
    [
      "Background",
      "#8a0000",
      "Warnings would be hard to read on this background. Make it lighter or darker.",
    ],
  ] as const) {
    themePanes().panes[0]?.get(name)?.onChange?.(type(value));
    const { panes, markup } = themePanes();
    expect(markup).toContain(`<p role="alert" id="`);
    expect(markup).toContain(`>${problem}</p>`);
    expect(panes[0]?.get(name)?.value).toBe(value);
    expect(panes[0]?.get("Save")?.disabled).toBe(true);
    expect(Object.fromEntries(document)).toEqual(dark);
    themePanes().panes[0]?.get("Reset to Dark")?.onClick?.();
    expect(themePanes().markup).not.toContain('role="alert"');
    expect(themePanes().panes[0]?.get("Save")?.disabled).toBe(false);
  }
  expect(storage.values).toEqual(new Map());
});

test("a damaged or unreadable custom theme in storage starts on Dark without a Custom choice", async () => {
  for (const stored of [
    "{",
    "null",
    '{"base":"dark","background":"#2b2233","text":"#edf1f4"}',
    '{"base":"neon","background":"#2b2233","text":"#edf1f4","accent":"#79d7c1"}',
    '{"base":"dark","background":"red;--board-azure-dark:#000","text":"#edf1f4","accent":"#79d7c1"}',
    '{"base":"dark","background":"#edf1f4","text":"#edf1f4","accent":"#79d7c1"}',
  ]) {
    const document = startDesktop(
      savedProfile({
        "zobrist.theme": "custom",
        "zobrist.custom-theme": stored,
      }),
    );
    expect(Object.fromEntries(document)).toEqual({ "data-theme": "dark" });
    const page = await settingsPanes([undefined]);
    expect(themeSections(page)).toEqual([themeRows("Dark")]);
    expect(customRows(page)).toEqual([]);
  }
});

test("a custom theme that cannot be saved still applies until Zobrist closes", async () => {
  const document = startDesktop({
    getItem: () => null,
    setItem: () => {
      throw new Error("The quota has been exceeded.");
    },
  });
  themePanes().panes[0]?.get("Customise…")?.onClick?.();
  themePanes().panes[0]?.get("Background")?.onChange?.(type("#2b2233"));
  themePanes().panes[0]?.get("Save")?.onClick?.();
  expect(Object.fromEntries(document)).toEqual(
    customised("dark", "#2b2233", "#edf1f4", "#79d7c1"),
  );
  expect(customRows(await settingsPanes([undefined]))).toEqual([
    [
      "--background-color:#2b2233;--text-color:#edf1f4;--analysis-accent:#79d7c1",
      true,
    ],
  ]);
});

test("only the Settings pane that opened the editor shows it, and closing that pane puts the theme back", () => {
  const document = startDesktop(savedProfile({ "zobrist.theme": "sepia" }));
  themePanes(2).panes[1]?.get("Customise…")?.onClick?.();
  effects.length = 0;
  const { panes, markup } = themePanes(2);
  expect(markup.match(/>Custom theme<\/h2>/g)).toHaveLength(1);
  expect(
    panes.map((pane) => [pane.has("Background"), pane.get("Customise…")]),
  ).toEqual([
    [false, expect.objectContaining({ disabled: true })],
    [true, expect.objectContaining({ disabled: false })],
  ]);
  const [other, editing] = effects.map((effect) => effect());
  if (typeof other === "function") other();
  expect(document.get("data-custom-theme")).toBe("");
  if (typeof editing === "function") editing();
  expect(Object.fromEntries(document)).toEqual({ "data-theme": "sepia" });
  expect(themePanes(2).panes.map((pane) => pane.has("Background"))).toEqual([
    false,
    false,
  ]);
});
