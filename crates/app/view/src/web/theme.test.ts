import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ThemeSettings } from "../frame/Theme";
import { startWebTheme } from "./theme";

/** A browser whose system asks for dark colours until the test says otherwise. */
function openBrowser(stored?: string) {
  const values = new Map(stored ? [["zobrist.theme", stored]] : []);
  const page = new Map<string, string>();
  const system = new EventTarget() as EventTarget & { matches: boolean };
  system.matches = false;
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
    matchMedia: (query: string) => {
      expect(query).toBe("(prefers-color-scheme: light)");
      return system;
    },
  });
  vi.stubGlobal("document", {
    documentElement: {
      setAttribute: (name: string, value: string) => page.set(name, value),
      removeAttribute: (name: string) => page.delete(name),
      style: { setProperty() {}, removeProperty() {} },
    },
  });
  const askFor = (scheme: "light" | "dark") => {
    system.matches = scheme === "light";
    system.dispatchEvent(new Event("change"));
  };
  return { values, page, askFor };
}

/** The themes under Settings by the name that the player reads. */
function choices() {
  const found = new Map<string, { checked: boolean; choose: () => void }>();
  type Props = {
    children?: ReactNode;
    checked?: boolean;
    onChange?: () => void;
  };
  const collect = (node: ReactNode) => {
    if (!isValidElement<Props>(node)) return;
    const children = Children.toArray(node.props.children);
    if (node.type === "label") {
      const name = children.find((child) => typeof child === "string");
      const input = children.find(
        (child) => isValidElement<Props>(child) && child.type === "input",
      );
      if (typeof name === "string" && isValidElement<Props>(input))
        found.set(name, {
          checked: !!input.props.checked,
          choose: () => input.props.onChange?.(),
        });
    }
    children.forEach(collect);
  };
  renderToStaticMarkup(
    createElement(() => {
      const settings = ThemeSettings();
      collect(settings);
      return settings;
    }),
  );
  return found;
}

const savedTheme = () => {
  startWebTheme();
  return [...choices()].flatMap(([name, { checked }]) =>
    checked ? [name] : [],
  );
};

const saveTheme = (name: string) => {
  const choice = choices().get(name);
  if (!choice) throw new Error(`Settings has no theme ${name}.`);
  choice.choose();
};

afterEach(() => vi.unstubAllGlobals());

test("the chosen theme is still chosen on the next visit", () => {
  const { values } = openBrowser();
  expect(savedTheme()).toEqual(["System"]);
  saveTheme("Light");
  expect(savedTheme()).toEqual(["Light"]);
  saveTheme("Dark");
  expect(savedTheme()).toEqual(["Dark"]);
  saveTheme("System");
  expect(savedTheme()).toEqual(["System"]);
  expect(values.size).toBe(0);
});

test("an unknown stored theme follows the system", () => {
  openBrowser("Sepia");
  expect(savedTheme()).toEqual(["System"]);
});

test("a browser without storage follows the system and still takes a choice", () => {
  openBrowser();
  vi.stubGlobal("window", {
    ...window,
    get localStorage() {
      throw new Error("denied");
    },
  });
  expect(savedTheme()).toEqual(["System"]);
  expect(() => saveTheme("Dark")).not.toThrow();
});

test("Settings offers System next to the themes of the desktop app", () => {
  openBrowser();
  startWebTheme();
  expect([...choices().keys()]).toEqual([
    "System",
    "Dark",
    "Light",
    "Midnight",
    "Sepia",
  ]);
});

test("System takes the colours of the system at once and every other choice keeps its own", () => {
  const { page, askFor } = openBrowser();
  startWebTheme();
  expect(page.get("data-theme")).toBe("dark");
  askFor("light");
  expect(page.get("data-theme")).toBe("light");
  saveTheme("Midnight");
  expect(page.get("data-theme")).toBe("midnight");
  askFor("dark");
  askFor("light");
  expect(page.get("data-theme")).toBe("midnight");
  saveTheme("System");
  expect(page.get("data-theme")).toBe("light");
});

test("a theme chosen in the earlier web app is still chosen on the next visit", () => {
  for (const [name, theme, scheme] of [
    ["Light", "light", "dark"],
    ["Dark", "dark", "light"],
  ] as const) {
    const { values, page, askFor } = openBrowser(name);
    expect(savedTheme()).toEqual([name]);
    askFor(scheme);
    expect(page.get("data-theme")).toBe(theme);
    expect(values).toEqual(new Map([["zobrist.theme", theme]]));
  }
});
