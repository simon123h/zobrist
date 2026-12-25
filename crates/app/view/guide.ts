import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ESTree, normalizePath, parseSync } from "vite";

/**
 * What the pages, menus and dialogs of the app say, for the Assistant. It comes from the source of
 * the view, so it always matches the version that it is built into.
 */
export type Guide = GuidePart[];
type GuidePart = { name: string; screens: GuideScreen[] };
type GuideScreen = {
  name: string;
  /** The screens that show this one. */
  within: string[];
  /** What it shows, in the order of the source. A button or a menu entry stands in brackets. */
  texts: string[];
};

/** Folders whose name alone says too little. A new folder goes by its name. */
const folders: Record<string, string> = {
  board: "Board",
  controls: "Lists and dialogs of several pages",
  frame: "Window, Home and Settings",
  mygames: "My games",
};

const headings = new Set(["h1", "h2", "h3", "h4", "legend", "summary"]);
const spokenAttributes = new Set(["alt", "aria-label", "placeholder", "title"]);

// biome-ignore lint/suspicious/noExplicitAny: The walk visits every kind of node by its fields.
type Node = any;

/** The guide to everything that the entry file of an app reaches. */
export function readGuide(entry: string): Guide {
  const root = dirname(entry);
  const programs = new Map<string, ESTree.Program>();
  const shownIn = new Map<string, Set<string>>();
  const waiting = [entry];
  for (const file of waiting) {
    if (programs.has(file)) continue;
    const { program } = parseSync(file, readFileSync(file, "utf8"));
    programs.set(file, program);
    for (const statement of program.body) {
      if (!("source" in statement) || !statement.source) continue;
      const imported = sourceFile(
        resolve(dirname(file), statement.source.value),
      );
      if (!statement.source.value.startsWith(".") || !imported) continue;
      waiting.push(imported);
      shownIn.set(imported, (shownIn.get(imported) ?? new Set()).add(file));
    }
  }
  const parts = new Map<string, GuideScreen[]>();
  for (const [file, program] of programs) {
    if (dirname(file) === root) continue;
    const texts = spokenTexts(program);
    if (texts.length === 0) continue;
    const folder = basename(dirname(file));
    const name = folders[folder] ?? sentence(folder);
    const screens = parts.get(name) ?? [];
    parts.set(name, screens);
    screens.push({
      name: screenName(file),
      within: [...(shownIn.get(file) ?? [])]
        .filter((parent) => parent.endsWith(".tsx") && dirname(parent) !== root)
        .map(screenName),
      texts,
    });
  }
  return [...parts].map(([name, screens]) => ({ name, screens }));
}

function sourceFile(path: string) {
  return [`${path}.tsx`, `${path}.ts`, `${path}/index.tsx`].find(existsSync);
}

/** "EngineSettings.tsx" is the screen "Engine settings". */
function screenName(file: string) {
  const name = basename(file).replace(/\.tsx?$/, "");
  return sentence(name === "index" ? basename(dirname(file)) : name);
}

function sentence(name: string) {
  const words = name.replace(/(?<=[a-z])(?=[A-Z])/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function spokenTexts(program: ESTree.Program) {
  const texts = new Set<string>();
  const constants = constantTexts(program);

  function add(text: string, button = false) {
    const words = text.replace(/\s+/g, " ").trim();
    if (/\p{L}/u.test(words)) texts.add(button ? `[${words}]` : words);
  }

  /** The text of an expression that shows as text. Values that only exist at run time are "…". */
  function words(node: Node): string {
    switch (node.type) {
      case "JSXText":
        return node.value;
      case "Literal":
        return typeof node.value === "string" ? node.value : "";
      case "TemplateLiteral":
        return node.quasis
          .map(
            (quasi: Node, index: number) =>
              quasi.value.cooked +
              (node.expressions[index] ? words(node.expressions[index]) : ""),
          )
          .join("");
      case "ConditionalExpression":
        return either(words(node.consequent), words(node.alternate));
      case "LogicalExpression":
        return node.operator === "&&"
          ? words(node.right)
          : either(words(node.left), words(node.right));
      case "JSXExpressionContainer":
      case "TSAsExpression":
        return words(node.expression);
      case "Identifier": {
        const value = constants.get(node.name);
        return value ? words(value) : "…";
      }
      default:
        return "…";
    }
  }

  function either(one: string, other: string) {
    if (!one || one === other) return other;
    return other ? `${one} or ${other}` : one;
  }

  function element(node: Node) {
    const tag = node.openingElement.name.name ?? "";
    const native = /^[a-z]/.test(tag);
    const attributes = new Map<string, Node>();
    for (const { name, value } of node.openingElement.attributes)
      if (name && value) attributes.set(name.name, value);
    const pressed = attributes.has("onClick") || tag === "button";
    for (const [name, value] of attributes) {
      if (value.type === "Literal" || words(value) !== "…") {
        if (spokenAttributes.has(name) || (!native && name === "name"))
          add(words(value), pressed);
        else if (!native) visit(value);
      } else visit(value);
    }
    const children: Node[] = node.children;
    const plain = children.every(
      (child) =>
        child.type === "JSXText" ||
        (child.type === "JSXExpressionContainer" && !holdsElement(child)),
    );
    if (plain && children.length > 0) {
      const text = children.map(words).join("");
      add(headings.has(tag) ? `# ${text}` : text, pressed);
      for (const child of children) if (words(child) === "…") visit(child);
    } else for (const child of children) visit(child);
  }

  /** An entry of a menu, or a menu with entries. */
  function named(node: Node, fields: Map<string, Node>) {
    const name = fields.get("name");
    if (!name) return false;
    const shortcut = fields.get("shortcut");
    const text = words(name) + (shortcut ? ` (${words(shortcut)})` : "");
    if (fields.has("entries")) add(`Menu ${text}:`);
    else if (fields.has("run")) add(text, true);
    else return false;
    for (const property of node.properties)
      if (property.value !== name && property.value !== shortcut)
        visit(property.value ?? property.argument);
    return true;
  }

  function visit(node: Node | null | undefined) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const each of node) visit(each);
      return;
    }
    switch (node.type) {
      case "ImportDeclaration":
      case "BinaryExpression":
      case "TSTypeAliasDeclaration":
      case "TSTypeAnnotation":
      case "TSTypeParameterInstantiation":
        return;
      case "JSXElement":
        element(node);
        return;
      case "JSXText":
        add(node.value);
        return;
      case "SwitchCase":
        visit(node.consequent);
        return;
      case "Literal":
      case "TemplateLiteral": {
        const text = words(node);
        // Codes and style names begin small or are WrittenLikeThis.
        const code = /^(\p{Lu}\p{Ll}+){2,}$/u.test(text);
        if (
          !code &&
          (/^\p{Lu}.*\p{Ll}/su.test(text) || / \p{Ll}+ /u.test(text))
        )
          add(text);
        for (const inner of node.expressions ?? []) visit(inner);
        return;
      }
      case "ArrayExpression": {
        // A shortcut stands beside the keys that trigger it.
        const cells: string[] = node.elements.map((each: Node | null) =>
          each && (each.type === "Literal" || each.type === "TemplateLiteral")
            ? words(each)
            : "",
        );
        if (
          cells.length > 1 &&
          cells.every(Boolean) &&
          / /.test(cells[0] ?? "")
        )
          add(cells.join(" · "));
        else visit(node.elements);
        return;
      }
      case "ObjectExpression": {
        const fields = new Map<string, Node>();
        for (const { key, value } of node.properties)
          if (key) fields.set(key.name ?? key.value, value);
        if (named(node, fields)) return;
        for (const property of node.properties)
          if (property.key?.name !== "type")
            visit(property.value ?? property.argument);
        return;
      }
    }
    for (const [field, value] of Object.entries(node))
      if (field !== "type") visit(value);
  }

  visit(program.body);
  return [...texts];
}

/** Names that stand for one text, or for one of two. A name with two meanings in a file is none. */
function constantTexts(program: ESTree.Program) {
  const texts = new Map<string, Node>();
  const meanings = new Map<string, number>();

  function name(pattern: Node | null | undefined) {
    if (!pattern || typeof pattern !== "object") return;
    if (pattern.type === "Identifier")
      meanings.set(pattern.name, (meanings.get(pattern.name) ?? 0) + 1);
    else if (pattern.type === "Property") name(pattern.value);
    else if (pattern.type === "AssignmentPattern") name(pattern.left);
    else
      for (const inner of pattern.properties ?? pattern.elements ?? [])
        name(inner);
  }

  function visit(node: Node | null | undefined) {
    if (!node || typeof node !== "object") return;
    for (const parameter of node.params ?? []) name(parameter);
    if (node.type === "VariableDeclarator") {
      name(node.id);
      const kind = node.init?.type;
      if (kind === "Literal" || kind === "ConditionalExpression")
        texts.set(node.id.name, node.init);
    }
    for (const field of Object.values(node)) visit(field);
  }

  visit(program);
  for (const [name, count] of meanings) if (count > 1) texts.delete(name);
  return texts;
}

function holdsElement(node: Node): boolean {
  if (!node || typeof node !== "object") return false;
  if (node.type === "JSXElement" || node.type === "JSXFragment") return true;
  return Object.values(node).some(holdsElement);
}

/** Puts the guide beside the page of the app that has the Assistant. */
export function guide() {
  const source = (path: string) =>
    fileURLToPath(new URL(`src/${path}`, import.meta.url));
  const assistant = normalizePath(source("frame/Assistant.tsx"));
  return {
    name: "guide",
    generateBundle(this: {
      getModuleIds: () => IterableIterator<string>;
      emitFile: (file: {
        type: "asset";
        fileName: string;
        source: string;
      }) => string;
    }) {
      // The web client and the phone have no Assistant.
      if (![...this.getModuleIds()].includes(assistant)) return;
      this.emitFile({
        type: "asset",
        fileName: "guide.json",
        source: JSON.stringify(readGuide(source("main.tsx"))),
      });
    },
  };
}
