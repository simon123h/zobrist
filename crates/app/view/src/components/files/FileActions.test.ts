import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import type { PageApp } from "../../component";
import { Menu, type MenuAction } from "../../controls/Menu";
import type { CollectionEntry } from "../../generated/CollectionEntry";
import { ask } from "../../ipc";
import { Collection } from "./FilesPage";

// No browser runs here, so the test holds the open menu between two renders of the list.
const state = vi.hoisted((): { menu: unknown } => ({ menu: undefined }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  use: () => () => true,
  useState: () => [
    state.menu,
    (next: unknown) => {
      state.menu = next;
    },
  ],
}));
vi.mock("../../ipc", () => ({ ask: vi.fn(), errorText: String }));

const app = {
  openDocument: vi.fn(),
  closeDocument: vi.fn(),
  renameDocument: vi.fn(),
  followSelection: vi.fn(() => () => true),
  showPage: vi.fn(),
  openOnBoard: vi.fn(),
  tell: vi.fn(),
} satisfies PageApp;

const folder = { kind: "Folder", name: "Lines", path: "/Lines" } as const;
const child = {
  kind: "File",
  name: "Example-Lines.pgn",
  path: "/Lines/Example-Lines.pgn",
} as const;

type Listener = (event: object) => void;
type Props = {
  children?: ReactNode;
  title?: string;
  onContextMenu?: Listener;
  onKeyDown?: Listener;
};
type MenuProps = Parameters<typeof Menu>[0];

function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}

const shown = () =>
  elements(
    Collection({
      app,
      items: [folder],
      expanded: new Map<string, CollectionEntry[]>([[folder.path, [child]]]),
      search: "",
      order: "",
    }),
  );
const row = (path: string) =>
  shown().find(({ props }) => props.title === path)?.props;
const menu = () =>
  shown().find(({ type }) => type === Menu)?.props as unknown as
    | MenuProps
    | undefined;
const action = (name: string) =>
  menu()?.entries.find(
    (entry): entry is MenuAction => "run" in entry && entry.name === name,
  );

const focus = vi.fn();
function send(handler: "onContextMenu" | "onKeyDown", event: object) {
  const preventDefault = vi.fn();
  const listener = row(child.path)?.[handler];
  if (!listener) throw new Error(`The PGN row has no ${handler}.`);
  listener({
    ...event,
    preventDefault,
    currentTarget: {
      focus,
      getBoundingClientRect: () => ({ left: 20, bottom: 60 }),
    },
  });
  return preventDefault;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.menu = undefined;
});

test("a right click on a PGN in a folder offers Open and Convert at the pointer", () => {
  const prevented = send("onContextMenu", { clientX: 140, clientY: 90 });
  expect(prevented).toHaveBeenCalledOnce();
  expect(menu()?.entries).toMatchObject([
    { name: "Open", disabled: false },
    { name: "Convert to database…", disabled: false },
  ]);
  expect(menu()?.placement).toEqual({ point: { x: 140, y: 90 } });
  menu()?.onClose("dismiss");
  expect(menu()).toBeUndefined();
  expect(focus).toHaveBeenCalledOnce();
});

test("Shift+F10 and the menu key open the same menu below the focused PGN", () => {
  for (const key of [
    { key: "F10", shiftKey: true },
    { key: "ContextMenu", shiftKey: false },
  ]) {
    state.menu = undefined;
    expect(send("onKeyDown", key)).toHaveBeenCalledOnce();
    expect(menu()?.placement).toEqual({ point: { x: 20, y: 60 } });
  }
  state.menu = undefined;
  for (const key of ["F10", "Enter"]) {
    const event = { key, shiftKey: false };
    expect(send("onKeyDown", event)).not.toHaveBeenCalled();
    expect(menu()).toBeUndefined();
  }
});

test("Convert hands over the source and Open reads its games", () => {
  send("onContextMenu", { clientX: 140, clientY: 90 });
  action("Convert to database…")?.run();
  expect(app.tell.mock.calls).toEqual([["convertPgn", { path: child.path }]]);
  expect(ask).not.toHaveBeenCalled();

  vi.mocked(ask).mockResolvedValue({
    type: "OpenListedPgnFile",
    answer: { type: "File", path: child.path, rows: [], problems: 0 },
  });
  action("Open")?.run();
  expect(app.openDocument.mock.calls).toEqual([
    [child.path, child.name, false],
  ]);
  expect(vi.mocked(ask).mock.calls[0]).toEqual([
    { type: "OpenListedPgnFile", path: child.path },
  ]);
});

test("a folder keeps its row without file actions", () => {
  expect(row(folder.path)).toBeDefined();
  expect(row(folder.path)?.onContextMenu).toBeUndefined();
  expect(row(folder.path)?.onKeyDown).toBeUndefined();
});
