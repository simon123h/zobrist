import { Children, isValidElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { Shown, Tab } from "../board/tabs";
import { Answered } from "../component";
import { ApplicationMenus, applicationMenus, TopBar } from "./TopBar";

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});

const start: Shown = { page: "Home", tabs: [], shownTab: undefined };

function commands() {
  return {
    onOpenTab: vi.fn(),
    onOpenFiles: vi.fn(),
    iconBarOpen: true,
    onToggleIconBar: vi.fn(),
    splitAction: { name: "Split view", disabled: false, run: vi.fn() },
    onShowTour: vi.fn(),
    onShowShortcuts: vi.fn(),
  };
}

test("File, View and Help list their entries and run the commands of the frame", () => {
  const frame = commands();
  const menus = applicationMenus({ ...frame, version: "1.2.3" });
  expect(
    menus.map(({ name, entries }) => [
      name,
      entries.map((entry) => ("separator" in entry ? "---" : entry.name)),
    ]),
  ).toEqual([
    ["File", ["New board", "Open…"]],
    ["View", ["Icon bar", "---", "Split view"]],
    ["Help", ["Guided tour", "Keyboard shortcuts", "---", "Version 1.2.3"]],
  ]);
  const called = [
    ["New board", frame.onOpenTab],
    ["Open…", frame.onOpenFiles],
    ["Icon bar", frame.onToggleIconBar],
    ["Split view", frame.splitAction.run],
    ["Guided tour", frame.onShowTour],
    ["Keyboard shortcuts", frame.onShowShortcuts],
  ] as const;
  for (const [chosen, command] of called) {
    const entry = menus
      .flatMap(({ entries }) => entries)
      .find((each) => "run" in each && each.name === chosen);
    if (!entry || !("run" in entry)) throw new Error(`Missing ${chosen}`);
    expect(entry.disabled).toBe(false);
    entry.run();
    expect(command).toHaveBeenCalledOnce();
    for (const [other, untouched] of called)
      if (other !== chosen) expect(untouched).not.toHaveBeenCalled();
    vi.mocked(command).mockClear();
  }
});

test("View checks the icon bar while it is open and Help shows the version once Rust answered", () => {
  const entriesOf = (iconBarOpen: boolean, version: string | undefined) =>
    applicationMenus({ ...commands(), iconBarOpen, version }).flatMap(
      ({ entries }) => entries,
    );
  expect(entriesOf(true, undefined)).toContainEqual(
    expect.objectContaining({ name: "Icon bar", checked: true }),
  );
  expect(entriesOf(false, undefined)).toContainEqual(
    expect.objectContaining({ name: "Icon bar", checked: false }),
  );
  expect(
    entriesOf(true, undefined).map((entry) =>
      "separator" in entry ? "---" : entry.name,
    ),
  ).toEqual([
    "New board",
    "Open…",
    "Icon bar",
    "---",
    "Split view",
    "Guided tour",
    "Keyboard shortcuts",
  ]);
  expect(entriesOf(true, "0.9.0")).toContainEqual(
    expect.objectContaining({ name: "Version 0.9.0", disabled: true }),
  );
});

function stripCommands(shown: Shown) {
  return {
    shown,
    iconBarOpen: true,
    onToggleIconBar: vi.fn(),
    splitAction: { name: "Open in split view", disabled: false, run: vi.fn() },
    dropTarget: undefined,
    change: vi.fn(),
    onClose: vi.fn(),
    onDragTab: vi.fn(),
    onDropTab: vi.fn(),
    onCancelDrag: vi.fn(),
    onOpenTab: vi.fn(),
    onOpenFiles: vi.fn(),
    onShowTour: vi.fn(),
    onBeforeTabPress: vi.fn(),
  };
}

function render(shown: Shown, answered = () => true) {
  return renderToStaticMarkup(
    <Answered value={answered}>
      <TopBar {...stripCommands(shown)} />
    </Answered>,
  );
}

test("one closed Application menu button stands between the plus button and the split control on Files, a board and a split", () => {
  const board: Shown = {
    ...start,
    tabs: [
      {
        game: 7,
        picture: {
          tags: [{ name: "White", value: "Ada" }],
          unsaved: false,
        } as Tab["picture"],
        bottomSide: "white",
        gameData: "closed",
      },
    ],
    shownTab: 7,
  };
  const split: Shown = {
    ...start,
    pages: [
      { id: 1, page: "Home" },
      { id: 2, page: "Events" },
    ],
    pairs: [{ left: { page: 1 }, right: { page: 2 }, share: 50 }],
    shownPage: 2,
  };
  for (const [shown, splitControl] of [
    [start, "Open in split view"],
    [board, "Open in split view"],
    [split, "Manage split view"],
  ] as const) {
    const bar = render(shown);
    expect(
      bar.match(/<button[^>]*aria-label="Application menu"[^>]*>/g),
    ).toEqual([
      expect.stringMatching(
        /title="Application menu".*aria-haspopup="menu".*aria-expanded="false"/,
      ),
    ]);
    expect(bar).toMatch(
      new RegExp(
        `aria-label="New board".*aria-label="Application menu"[^>]*>(?:(?!<button).)*<button[^>]*aria-label="${splitControl}"`,
      ),
    );
    for (const former of ["File", "View", "Help"])
      expect(bar).not.toContain(`aria-label="${former}"`);
    expect(bar).not.toContain('role="menu"');
    expect(bar).not.toContain('aria-label="Keyboard shortcuts"');
  }
});

test("the open Application menu lists File, View and Help as labelled groups, and a heading is no command", () => {
  vi.mocked(useState)
    .mockReturnValueOnce([true, vi.fn()])
    .mockReturnValueOnce([false, vi.fn()])
    .mockReturnValueOnce(["1.2.3", vi.fn()]);
  const menu = renderToStaticMarkup(<ApplicationMenus {...commands()} />);
  expect(menu).toMatch(
    /<button[^>]*aria-label="Application menu"[^>]*aria-expanded="true"/,
  );
  expect(menu.match(/role="menu"/g)).toHaveLength(1);
  expect(menu).toContain('role="menu" aria-label="Application menu"');
  // A fieldset is a group that its legend names. A legend is no button and takes no focus.
  expect(
    menu
      .split("<fieldset>")
      .slice(1)
      .map((group) => ({
        heading: /^<legend>([^<]*)<\/legend>/.exec(group)?.[1],
        entries: Array.from(
          group.matchAll(
            /<hr|<button[^>]*role="\w+"[^>]*aria-label="([^"]*)"/g,
          ),
          (entry) => entry[1] ?? "---",
        ),
      })),
  ).toEqual([
    { heading: "File", entries: ["New board", "Open…"] },
    { heading: "View", entries: ["Icon bar", "---", "Split view"] },
    {
      heading: "Help",
      entries: ["Guided tour", "Keyboard shortcuts", "---", "Version 1.2.3"],
    },
  ]);
  // The trigger and the seven entries.
  expect(menu.match(/<button/g)).toHaveLength(8);
  expect(menu).toMatch(
    /<button[^>]*role="menuitemcheckbox" aria-checked="true" aria-label="Icon bar"/,
  );
  expect(menu.match(/<button[^>]*disabled=""[^>]*>/g)).toEqual([
    expect.stringContaining('aria-label="Version 1.2.3"'),
  ]);
  expect(menu).not.toContain("<dialog");
});

test("the Application menu offers again the commands of the tab strip and of Files", () => {
  const strip = stripCommands(start);
  function Strip() {
    const menus = Children.toArray(TopBar(strip).props.children).find(
      (item) => isValidElement(item) && item.type === ApplicationMenus,
    );
    if (!isValidElement<ReturnType<typeof stripCommands>>(menus))
      throw new Error("Missing Application menu");
    expect(menus.props.onOpenTab).toBe(strip.onOpenTab);
    expect(menus.props.onOpenFiles).toBe(strip.onOpenFiles);
    expect(menus.props.onToggleIconBar).toBe(strip.onToggleIconBar);
    expect(menus.props.iconBarOpen).toBe(true);
    expect(menus.props.splitAction).toBe(strip.splitAction);
    expect(menus.props.onShowTour).toBe(strip.onShowTour);
    return null;
  }
  renderToStaticMarkup(<Strip />);
});

test("the Files start page offers a split before a second tab exists", () => {
  const bar = render(start);
  expect(bar).toContain('aria-label="Open in split view"');
  expect(bar).toContain('title="Open in split view"');
  expect(bar).toContain('aria-label="Files"');
  expect(bar).not.toMatch(/role="tab"[^>]*>[^<]*<svg/);
});

test("tab titles have no icons and keep their preview, close and unsaved controls", () => {
  const bar = render({
    ...start,
    pages: [{ id: 1, page: "Events" }],
    preview: 1,
    documents: [{ path: "/league.pgn", title: "League", page: "Files" }],
    tabs: [
      {
        game: 7,
        picture: {
          tags: [{ name: "White", value: "Ada" }],
          unsaved: true,
        } as Tab["picture"],
        bottomSide: "white",
        gameData: "closed",
      },
    ],
    shownTab: 7,
  });
  const tabs = bar.match(/role="tab".*?<\/button>/g);
  expect(tabs).toHaveLength(3);
  expect(tabs?.join("")).not.toContain("<svg");
  expect(bar).toContain('title="Events · Preview"');
  expect(bar).not.toContain('aria-label="Keep Events"');
  expect(bar).toContain('aria-label="Close League"');
  expect(bar).toContain('aria-label="New game, not saved"');
  expect(bar).toContain('aria-label="Close New game"');
});

test("a tab keeps its title and close control while its game asks to be saved", () => {
  const picture = { tags: [], unsaved: true } as unknown as Tab["picture"];
  const bar = render({
    ...start,
    tabs: [{ game: 1, picture, bottomSide: "white", gameData: "closed" }],
    shownTab: 1,
    asksToClose: 1,
  });
  expect(bar).toContain('aria-label="New game, not saved"');
  expect(bar).toContain('aria-label="Close New game"');
  expect(bar).not.toContain("Close without saving?");
});

test("two views of a file show its path and select the focused copy", () => {
  const bar = render({
    ...start,
    documents: [
      { path: "/league.pgn", title: "League", page: "Files" },
      { path: "/league.pgn", title: "League", page: "Files", key: "copy" },
    ],
    documentPath: "copy",
    pairs: [
      {
        left: { document: "/league.pgn" },
        right: { document: "copy" },
        share: 50,
      },
    ],
  });
  expect(bar.match(/title="\/league\.pgn"/g)).toHaveLength(2);
  expect(bar).toContain('aria-description="Right view active"');
  expect(bar).toMatch(/aria-selected="true"[^>]*title="\/league\.pgn"/);
});

test("the split control names the active half and the picker has its own title", () => {
  const shown: Shown = {
    ...start,
    pages: [
      { id: 1, page: "Home" },
      { id: 2, page: "Home", picker: true },
    ],
    pairs: [{ left: { page: 1 }, right: { page: 2 }, share: 50 }],
    shownPage: 2,
  };
  const bar = render(shown);
  expect(bar).toContain('aria-label="Manage split view"');
  expect(bar).toContain('aria-description="Right view active"');
  expect(bar).toContain('aria-label="Open…"');
  expect(bar).not.toMatch(/role="tab"[^>]*>[^<]*<svg/);
  const stacked = render({
    ...shown,
    pairs: [
      { left: { page: 1 }, right: { page: 2 }, share: 50, stacked: true },
    ],
    shownPage: 1,
  });
  expect(stacked).toContain('aria-description="Top view active"');
  expect(stacked).toContain('aria-description="Bottom half of a split view"');
});

test("a file names its path only where it is on the disk", () => {
  const shown = {
    ...start,
    documents: [
      { path: "/0a0a/Alapin.pgn", title: "Alapin", page: "Files" as const },
    ],
  };
  expect(render(shown)).toContain('title="/0a0a/Alapin.pgn"');
  const web = render(shown, () => false);
  expect(web).toContain('title="Alapin"');
  expect(web).not.toContain("0a0a");
});
