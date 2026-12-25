import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { KeyboardShortcuts } from "./KeyboardShortcuts";

afterEach(() => vi.unstubAllGlobals());

test.each([
  ["Win32", "Ctrl", "Ctrl"],
  ["Linux x86_64", "Ctrl", "Ctrl"],
  ["MacIntel", "Command", "Control"],
])("shows the registered modifiers on %s", (platform, primary, control) => {
  vi.stubGlobal("navigator", { platform });
  const guide = renderToStaticMarkup(<KeyboardShortcuts />);
  expect(guide).toContain("<summary>Keyboard shortcuts</summary>");
  expect(guide).toContain(`<kbd>${primary}+W</kbd>`);
  expect(guide).toContain(`<kbd>${primary}+C</kbd>`);
  for (const key of ["S", "Z", "Shift+Z", "Y", "Enter"]) {
    expect(guide).toContain(`<kbd>${control}+${key}</kbd>`);
    expect(guide).not.toContain(`<kbd>Command+${key}</kbd>`);
  }
  expect(guide).toContain("<kbd>F2</kbd>");
  expect(guide).toContain("<kbd>Shift+C</kbd>");
  expect(guide).toContain("<kbd>!</kbd>");
  expect(guide).toContain("<kbd>?</kbd>");
  expect(guide).toContain("<kbd>=</kbd>");
  expect(guide).toContain(`<kbd>${primary}+A</kbd>`);
  expect(guide).toContain(`<kbd>${primary}+Shift+A</kbd>`);
});
