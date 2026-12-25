import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { Answered } from "../component";
import { ToolbarMenu } from "../controls/PageToolbar";
import { FilesToolbar } from "./FilesToolbar";

vi.mock("../controls/PageToolbar", async (original) => {
  const toolbar = await original<typeof import("../controls/PageToolbar")>();
  return { ...toolbar, ToolbarMenu: vi.fn(toolbar.ToolbarMenu) };
});

function buttons(importing: boolean, answers?: readonly string[]) {
  const listing = {
    open: vi.fn(),
    create: vi.fn(),
    busy: false,
    ready: true,
    count: 0,
    content: null,
  };
  const toolbar = (
    <FilesToolbar
      databases={listing}
      pgn={listing}
      show={vi.fn()}
      setup={vi.fn()}
      importing={importing}
      setImporting={vi.fn()}
    />
  );
  // The desktop app sets no value, so there every entry has to show without one.
  const markup = renderToStaticMarkup(
    answers ? (
      <Answered value={(type) => answers.includes(type)}>{toolbar}</Answered>
    ) : (
      toolbar
    ),
  );
  return [...markup.matchAll(/<button ([^>]*)>(.*?)<\/button>/g)].map(
    ([, attributes, content]) => ({
      name: content?.match(/(?:^|>)([^<>]+)/)?.[1],
      pressed: attributes?.match(/aria-pressed="(\w+)"/)?.[1],
    }),
  );
}

test("Files offers Open, New and Import, and Import stays marked on its page", () => {
  expect(buttons(false)).toEqual([
    { name: "Open", pressed: undefined },
    { name: "New", pressed: undefined },
    { name: "Import", pressed: "false" },
  ]);
  expect(buttons(true)[2]).toEqual({ name: "Import", pressed: "true" });
});

test("the menus of Files show every entry in the app and leave out what the web cannot answer", () => {
  const entries = (menu: string, answers?: readonly string[]) => {
    vi.mocked(ToolbarMenu).mockClear();
    buttons(false, answers);
    return vi
      .mocked(ToolbarMenu)
      .mock.calls.find(([{ name }]) => name === menu)?.[0]
      .entries.map((entry) => ("name" in entry ? entry.name : "–"));
  };
  expect(entries("Open")).toEqual([
    "Open file…",
    "Open folder…",
    "–",
    "Paste PGN…",
    "Open Lichess link…",
    "Recent files & boards",
  ]);
  expect(entries("New")).toEqual([
    "New database…",
    "New PGN…",
    "Set up position…",
  ]);
  const web = ["OpenPgnText", "GetRecentFiles", "SetStartPosition"];
  expect(entries("Open", web)).toEqual(["Paste PGN…", "Recent files & boards"]);
  expect(entries("New", web)).toEqual(["Set up position…"]);
  expect(buttons(false, web).map(({ name }) => name)).toEqual(["Open", "New"]);
});
