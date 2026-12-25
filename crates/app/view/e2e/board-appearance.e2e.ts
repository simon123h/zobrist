import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import {
  boardMenuEntry,
  chooseBoardTool,
  clickSquare,
  drawnBoard,
  expectMove,
  play,
  startPositionWithWhiteAtBottom,
} from "./board";

import { shareApp, withDesktopApp } from "./desktop-session";
import { expectText } from "./expect-text";
import { nativeKey } from "./native-key";
import { nativeClick } from "./native-pointer";
import { colour, contrast, readable } from "./theme-colours";
import { tile } from "./tiles";

const target = fileURLToPath(new URL("../../../../target", import.meta.url));

const settings = (app: WebdriverIO.Browser) => app.$("nav").$("aria/Settings");
async function openBoard(app: WebdriverIO.Browser, tabCount: number) {
  await app.$("header").$("aria/New board").click();
  await expect(
    app.$$("header [role=tab][data-board-tab]"),
  ).toBeElementsArrayOfSize(tabCount);
}
const shownTab = (app: WebdriverIO.Browser) =>
  app.$("header [role=tab][data-board-tab]");
const control = (app: WebdriverIO.Browser, label: string) =>
  app.$(`//main//label[normalize-space(text())="${label}"]/input`);
const settingsCategory = (app: WebdriverIO.Browser, name: string) =>
  app.$('main[data-section="Settings"]:not([hidden])').$(`button=${name}`);

const themeColours = {
  Dark: { id: "dark", background: "#1e2225", text: "#edf1f4" },
  Light: { id: "light", background: "#ffffff", text: "#1b2226" },
  Midnight: { id: "midnight", background: "#121a2b", text: "#e6ebf5" },
  Sepia: { id: "sepia", background: "#f7f1e6", text: "#2d241b" },
} as const;
type ThemeName = keyof typeof themeColours;

async function expectTheme(app: WebdriverIO.Browser, name: ThemeName) {
  const { id, background, text } = themeColours[name];
  await expectColours(app, id, background, text);
}

/** The window shows the theme `id`, or a custom theme on it, in these colours. */
async function expectColours(
  app: WebdriverIO.Browser,
  id: string,
  background: string,
  text: string,
) {
  const body = app.$("body");
  await app.waitUntil(
    async () =>
      (await app.execute<boolean, [string]>(
        'return document.documentElement.getAttribute("data-theme") === arguments[0]',
        id,
      )) &&
      (await body.getCSSProperty("background-color")).parsed.hex ===
        background &&
      (await body.getCSSProperty("color")).parsed.hex === text,
    {
      timeoutMsg: `Expected the ${id} theme with ${text} text on ${background}`,
    },
  );
}

async function expectChosenTheme(
  app: WebdriverIO.Browser,
  name: ThemeName | "Custom",
) {
  const picker = app.$('main:not([hidden]) section[aria-label="Theme"]');
  await expect(control(app, name)).toBeChecked();
  await expect(picker.$$("input:checked")).toBeElementsArrayOfSize(1);
  await expect(
    picker.$$("label:has(input:checked) svg"),
  ).toBeElementsArrayOfSize(1);
  await expect(picker.$("label:has(input:checked) svg")).toBeDisplayed();
}

async function expectCoordinates(
  app: WebdriverIO.Browser,
  files: string,
  ranks: string,
) {
  await app.waitUntil(
    () =>
      app.execute<boolean, [string, string]>(
        `
        const labels = (kind) => [...document.querySelectorAll("main coords." + kind + " coord")]
          .filter(coord => coord.getClientRects().length).map(coord => coord.textContent).sort().join("");
        return labels("files") === arguments[0] && labels("ranks") === arguments[1];
      `,
        files,
        ranks,
      ),
    { timeoutMsg: `Expected board coordinates "${files}" and "${ranks}"` },
  );
}

async function expectPiece(
  app: WebdriverIO.Browser,
  selector: string,
  image: string,
) {
  // Changing boards can replace the piece element while the window test is reading it.
  await app.waitUntil(
    () =>
      app.execute<boolean, [string, string]>(
        `
          const piece = document.querySelector(arguments[0]);
          return !!piece && piece.checkVisibility() && piece.getBoundingClientRect().width > 0
            && getComputedStyle(piece).backgroundImage.includes(arguments[1]);
        `,
        selector,
        image,
      ),
    { timeoutMsg: `Expected a visible ${selector} using ${image}` },
  );
}

async function expectPieceSize(app: WebdriverIO.Browser, percent: number) {
  const size = `${percent}% ${percent}%`;
  await app.waitUntil(
    async () =>
      (
        await app
          .$("main[data-game] cg-board piece")
          .getCSSProperty("background-size")
      ).value === size,
    { timeoutMsg: `Expected pieces scaled to ${percent}%` },
  );
}

async function expectChessnutBoard(app: WebdriverIO.Browser) {
  await expectPiece(
    app,
    "cg-board piece.white.knight",
    "/pieces/chessnut/wN.svg",
  );
  await app.waitUntil(
    async () => {
      const { value } = await app
        .$("cg-board")
        .getCSSProperty("background-image");
      return (
        typeof value === "string" &&
        value.includes("rgb(238, 238, 210)") &&
        value.includes("rgb(118, 150, 86)")
      );
    },
    { timeoutMsg: "Expected green board squares #eeeed2 and #769656" },
  );
}

async function expectDefaultBoard(app: WebdriverIO.Browser) {
  const board = app.$("main[data-game] cg-board");
  await expect(board).toBeDisplayed();
  await expectPiece(
    app,
    "cg-board piece.white.knight",
    "/pieces/cburnett/wN.svg",
  );
  const colour = await board.getCSSProperty("background-color");
  expect(colour.parsed.hex).toBe("#fbfcff");
  const gradient = await board.getCSSProperty("background-image");
  expect(gradient.value).toContain("rgb(70, 120, 185)");
  expect(gradient.value).toContain("rgb(251, 252, 255)");
  await expectCoordinates(app, "abcdefgh", "12345678");
}

/** The pairs of `readable` that the window shows with too little contrast. */
async function unreadablePairs(app: WebdriverIO.Browser) {
  const names = readable.map(([text, ground]) => `${text} ${ground}`).join(" ");
  const script = `
    const probe = document.body.appendChild(document.createElement("i"));
    const colours = arguments[0].split(" ").map((name) => {
      probe.style.color = "var(" + name + ")";
      return getComputedStyle(probe).color;
    });
    probe.remove();
    return JSON.stringify(colours);
  `;
  const result = await app.execute<string, [string]>(script, names);
  // The driver types the result as an element, though the script returns text.
  const values: string[] = JSON.parse(String(result));
  const shown = new Map(
    names.split(" ").map((name, index) => [name, values[index]]),
  );
  // A mixed colour reads as color(srgb 0.1 0.2 0.3), any other as rgb(26, 51, 77).
  const hex = (name: string) => {
    const value = shown.get(name) ?? "";
    const scale = value.startsWith("color(srgb") ? 255 : 1;
    const channels = (value.match(/[\d.]+/g) ?? []).slice(0, 3);
    const bytes = channels.map((part) => Math.round(Number(part) * scale));
    return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  };
  return readable
    .filter(([text, ground, low]) => contrast(hex(text), hex(ground)) < low)
    .map(([text, ground]) => `${text} on ${ground}`);
}

const themeSection = (app: WebdriverIO.Browser) =>
  app.$('main:not([hidden]) section[aria-label="Theme"]');
const editor = (app: WebdriverIO.Browser) =>
  themeSection(app).$("dialog[open]");
const customise = (app: WebdriverIO.Browser) =>
  themeSection(app).$("button=Customise…");
const storedCustomTheme = (app: WebdriverIO.Browser) =>
  app.execute('return localStorage.getItem("zobrist.custom-theme")');

describe("board appearance", () => {
  const { ZOBRIST_TEST_DATA: runDirectory } = process.env;
  if (!runDirectory)
    throw new Error("The window test needs its isolated data folder");
  // The window itself stores the theme, so tests that change nothing else can share an app.
  const inApp = shareApp((visit) =>
    withDesktopApp(`${runDirectory}/shared-appearance`, visit),
  );

  it("previews the choices in View without navigating or saving the game", async () => {
    await withDesktopApp(`${runDirectory}/board-designs`, async (app) => {
      await openBoard(app, 1);
      await play(app, "e2", "e4", "e4");
      await chooseBoardTool("View", "Board appearance…", app);
      const dialog = app.$('dialog[aria-label="Board appearance"]');
      await expect(dialog).toBeDisplayed();
      const size = dialog.$('input[type="range"]');
      await expect(size).toHaveValue("100");
      await size.click();
      nativeKey("home");
      await expect(size).toHaveValue("75");
      await expectPieceSize(app, 75);
      await dialog.$('button[aria-label="Reset piece size"]').click();
      await expect(size).toHaveValue("100");
      await expectPieceSize(app, 100);
      await app.keys("ArrowLeft");
      await app.keys(["Control", "s"]);
      await expect(app.$$("dialog[open]")).toBeElementsArrayOfSize(1);
      await expectMove(app, "e4");
      await control(app, "Ocean").click();
      await control(app, "Studio").click();
      const preview = dialog.$('[aria-label="Board preview"]');
      await expect(
        preview.$$('img[src^="/pieces/studio/"]'),
      ).toBeElementsArrayOfSize(32);
      await expect(preview.$$("[data-file]")).toBeElementsArrayOfSize(8);
      await control(app, "Show coordinates").click();
      await expect(preview.$$("[data-file]")).toBeElementsArrayOfSize(0);
      await expectPiece(
        app,
        "cg-board piece.black.queen",
        "/pieces/studio/bQ.svg",
      );
      const background = await preview.getCSSProperty("background-image");
      expect(background.value).toContain("rgb(222, 234, 240)");
      expect(background.value).toContain("rgb(113, 149, 174)");
      nativeKey("escape");
      await expect(dialog).not.toExist();
      await expectCoordinates(app, "", "");
      expect(
        (await app.$("cg-board").getCSSProperty("background-image")).value,
      ).toBe(background.value);
      await expectMove(app, "e4");
      await settings(app).click();
      await expect(control(app, "Ocean")).toBeChecked();
      await expect(control(app, "Studio")).toBeChecked();
      await expect(control(app, "Show coordinates")).not.toBeChecked();
    });
  });

  const restartTest =
    "uses the choices on open and new boards and after quitting the app";
  let stage = "opening the app";
  afterEach(function () {
    if (this.currentTest?.title === restartTest && this.currentTest.isFailed())
      console.error(`The board choices test failed while ${stage}`);
  });

  it(restartTest, async () => {
    const data = `${runDirectory}/board-appearance`;
    await withDesktopApp(data, async (app) => {
      stage = "checking the default choices in Settings";
      await settings(app).click();
      for (const label of ["Piece set", "Board colours"]) {
        const group = app.$(`//main//fieldset[legend="${label}"]`);
        expect(await group.getComputedLabel()).toBe(label);
      }
      for (const label of [
        "Merida",
        "MPChess",
        "Firi",
        "Azure",
        "Fjord",
        "Cburnett",
        "Chessnut",
        "Studio",
        "Brown",
        "Green",
        "Ocean",
        "Slate",
        "Jade",
        "Walnut",
        "Lavender",
        "Rose",
        "Show coordinates",
      ]) {
        expect(await control(app, label).getComputedLabel()).toBe(label);
      }
      await expect(control(app, "Cburnett")).toHaveValue("cburnett");
      await expect(control(app, "Cburnett")).toBeChecked();
      await expect(control(app, "Brown")).toHaveValue("brown");
      await expect(control(app, "Fjord")).toHaveValue("fjord");
      await expect(control(app, "Azure")).toHaveValue("azure");
      await expect(control(app, "Azure")).toBeChecked();
      await expect(control(app, "Show coordinates")).toBeChecked();
      stage = "checking the default board";
      await openBoard(app, 1);
      await expectDefaultBoard(app);
      stage = "changing the piece size from View";
      await chooseBoardTool("View", "Board appearance…", app);
      const size = app.$('dialog input[type="range"]');
      await size.click();
      nativeKey("end");
      await expect(size).toHaveValue("105");
      await expectPieceSize(app, 105);
      stage = "changing pieces and colours from View";
      for (const name of ["Merida", "MPChess", "Firi"]) {
        await control(app, name).click();
        await expectPiece(
          app,
          "cg-board piece.white.knight",
          `/pieces/${name.toLowerCase()}/wN.svg`,
        );
      }
      await control(app, "Cburnett").click();
      await control(app, "Brown").click();
      nativeKey("escape");
      await expectPiece(
        app,
        "cg-board piece.white.knight",
        "/pieces/cburnett/wN.svg",
      );
      await app.waitUntil(
        async () =>
          (await app.$("cg-board").getCSSProperty("background-color")).parsed
            .hex === "#f0d9b5",
        { timeoutMsg: "The board did not switch to Brown" },
      );
      stage = "playing a move";
      await play(app, "e2", "e4", "e4");
      await expect(tile("Notation", app).$("aria/e4")).toBeDisplayed();

      stage = "changing the choices in Settings";
      await settings(app).click();
      await control(app, "Chessnut").click();
      await control(app, "Green").click();
      await control(app, "Show coordinates").click();
      stage = "checking the open board";
      await shownTab(app).click();
      await expectChessnutBoard(app);
      await expectCoordinates(app, "", "");
      expect(await drawnBoard(app)).toEqual([
        "rnbqkbnr",
        "pppppppp",
        "........",
        "........",
        "....P...",
        "........",
        "PPPP.PPP",
        "RNBQKBNR",
      ]);
      stage = "checking a new board";
      await openBoard(app, 2);
      await expectChessnutBoard(app);
      await expectPieceSize(app, 105);
      expect(await drawnBoard(app)).toEqual(startPositionWithWhiteAtBottom);
      await expectCoordinates(app, "", "");
      stage = "closing the app";
    });

    stage = "reopening the app";
    await withDesktopApp(data, async (app) => {
      stage = "checking the restored boards";
      await expect(
        app.$$("header [role=tab][data-board-tab]"),
      ).toBeElementsArrayOfSize(2);
      stage = "checking a new board after the restart";
      await openBoard(app, 3);
      await expectChessnutBoard(app);
      await expectPieceSize(app, 105);
      await expectCoordinates(app, "", "");
      const image = await app.saveScreenshot(
        `${target}/e2e/board-appearance.png`,
      );
      expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([
        1280, 800,
      ]);
      stage = "checking the saved choices in Settings";
      await settings(app).click();
      await expect(control(app, "Chessnut")).toHaveValue("chessnut");
      await expect(control(app, "Chessnut")).toBeChecked();
      await expect(control(app, "Green")).toHaveValue("green");
      await expect(control(app, "Green")).toBeChecked();
      await expect(control(app, "Show coordinates")).not.toBeChecked();
      stage = "showing the coordinates after the restart";
      await control(app, "Show coordinates").click();
      await shownTab(app).click();
      await expectChessnutBoard(app);
      await expectCoordinates(app, "abcdefgh", "12345678");
      stage = "setting up a position";
      await chooseBoardTool("Edit", "Set up position…", app);
      await expectPiece(
        app,
        'button[aria-label="White knight"] piece',
        "/pieces/chessnut/wN.svg",
      );
      await control(app, "FEN").setValue("7k/P7/8/8/8/8/8/4K3 w - - 0 1");
      await expect(app.$$("cg-board piece")).toBeElementsArrayOfSize(3);
      await app.$("main:not([hidden])").$("aria/Use position").click();
      await expect(
        app.$$("header [role=tab][data-board-tab]"),
      ).toBeElementsArrayOfSize(4);
      await expect(
        await boardMenuEntry("Edit", "Set up position…", app),
      ).toBeEnabled();
      await app.keys("Escape");
      await expect(app.$('[role="menu"]')).not.toExist();
      stage = "selecting the pawn on a7";
      await clickSquare("a7", app);
      await expect(
        app.$("main[data-game] cg-board square.move-dest"),
      ).toBeDisplayed();
      stage = "promoting the pawn on a8";
      await clickSquare("a8", app);
      await expect(
        app.$('main[data-game] button[aria-label="Queen"]'),
      ).toBeDisplayed();
      stage = "checking the promotion pieces";
      for (const [role, file] of Object.entries({
        Queen: "wQ.svg",
        Knight: "wN.svg",
        Rook: "wR.svg",
        Bishop: "wB.svg",
      })) {
        await expectPiece(
          app,
          `button[aria-label="${role}"] piece`,
          `/pieces/chessnut/${file}`,
        );
      }
      stage = "closing the reopened app";
    });
  }).timeout(60_000);

  it("shows one Settings category beside the list and keeps a changed choice while another shows", async () => {
    const data = `${runDirectory}/settings-categories`;
    await withDesktopApp(data, async (app) => {
      await settings(app).click();
      const page = app.$('main[data-section="Settings"]:not([hidden])');
      const category = (name: string) => page.$(`button=${name}`);
      const preview = page.$('[aria-label="Board preview"]');
      const shortcut = page.$("kbd=F2");
      const controls = {
        "Board appearance": preview,
        Theme: page.$('section[aria-label="Theme"] fieldset'),
        Sidebar: page.$('section[aria-label="Sidebar"] input'),
        "Keyboard shortcuts": shortcut,
        "Local library": page.$("summary=Import from a previous profile"),
        "Endgame tablebases": page
          .$('section[aria-label="Endgame tablebases"]')
          .$("button=Choose folder…"),
        About: page.$('section[aria-label="About"] p'),
      };
      const expectOnly = async (shown: keyof typeof controls) => {
        await expect(category(shown)).toHaveAttribute("aria-current", "true");
        await expect(
          page.$$('button[aria-current="true"]'),
        ).toBeElementsArrayOfSize(1);
        await expect(controls[shown]).toBeDisplayed();
        for (const [name, control] of Object.entries(controls))
          if (name !== shown) await expect(control).not.toBeDisplayed();
      };
      await expectOnly("Board appearance");
      for (const name of [
        "Theme",
        "Sidebar",
        "Keyboard shortcuts",
        "Local library",
        "Endgame tablebases",
        "About",
        "Board appearance",
      ] as const) {
        await category(name).click();
        await expectOnly(name);
      }
      await expect(controls.About).toHaveText(
        expect.stringContaining("zobrist "),
      );
      // The list stands to the left of the controls while the page is wide.
      expect(
        (await category("About").getLocation("x")) +
          (await category("About").getSize("width")),
      ).toBeLessThanOrEqual(await preview.getLocation("x"));

      const size = page.$('input[type="range"]');
      await size.click();
      nativeKey("home");
      await expect(size).toHaveValue("75");
      await control(app, "Ocean").click();
      await control(app, "Studio").click();
      await expect(
        preview.$$('img[src^="/pieces/studio/"]'),
      ).toBeElementsArrayOfSize(32);
      const background = await preview.getCSSProperty("background-image");
      expect(background.value).toContain("rgb(222, 234, 240)");
      expect(background.value).toContain("rgb(113, 149, 174)");
      await category("Local library").click();
      await expectOnly("Local library");
      await category("Board appearance").click();
      await expectOnly("Board appearance");
      await expect(size).toHaveValue("75");
      await expect(control(app, "Ocean")).toBeChecked();
      await expect(control(app, "Studio")).toBeChecked();
      await expect(
        preview.$$('img[src^="/pieces/studio/"]'),
      ).toBeElementsArrayOfSize(32);
      expect((await preview.getCSSProperty("background-image")).value).toBe(
        background.value,
      );

      await app.execute(
        "arguments[0].focus()",
        await category("Board appearance").getElement(),
      );
      nativeKey("tab");
      await expect(category("Theme")).toBeFocused();
      nativeKey("tab");
      await expect(category("Sidebar")).toBeFocused();
      nativeKey("tab");
      await expect(category("Keyboard shortcuts")).toBeFocused();
      nativeKey("enter");
      await expectOnly("Keyboard shortcuts");
      nativeKey("tab");
      await expect(category("Local library")).toBeFocused();
      nativeKey("tab");
      await expect(category("Endgame tablebases")).toBeFocused();
      nativeKey("tab");
      await expect(category("About")).toBeFocused();
      nativeKey("tab");
      await expect(page.$("summary=Keyboard shortcuts")).toBeFocused();
      nativeKey("enter");
      await expect(shortcut).not.toBeDisplayed();
      nativeKey("enter");
      await expect(shortcut).toBeDisplayed();
    });

    await withDesktopApp(data, async (app) => {
      await settings(app).click();
      await expect(control(app, "Ocean")).toBeChecked();
      await expect(control(app, "Studio")).toBeChecked();
      await expect(app.$('main input[type="range"]')).toHaveValue("75");
    });
  }).timeout(60000);

  it("recolours the window from Settings → Theme with the pointer and the keyboard and leaves the board as it was", async () => {
    await withDesktopApp(`${runDirectory}/window-themes`, async (app) => {
      await expectTheme(app, "Dark");
      await openBoard(app, 1);
      await expectDefaultBoard(app);
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      const picker = app.$('main:not([hidden]) section[aria-label="Theme"]');
      await expect(picker).toBeDisplayed();
      expect(await picker.$("fieldset").getComputedLabel()).toBe("App colours");
      for (const [name, { id }] of Object.entries(themeColours)) {
        expect(await control(app, name).getComputedLabel()).toBe(name);
        await expect(control(app, name)).toHaveValue(id);
      }
      await expectChosenTheme(app, "Dark");
      for (const name of ["Light", "Midnight", "Sepia", "Dark"] as const) {
        await control(app, name).click();
        await expectChosenTheme(app, name);
        await expectTheme(app, name);
      }
      for (const name of ["Light", "Midnight", "Sepia"] as const) {
        nativeKey("right");
        await expect(control(app, name)).toBeFocused();
        await expectChosenTheme(app, name);
        await expectTheme(app, name);
      }
      const focused = () => picker.$("label:focus-within");
      await expectText(() => focused(), "Sepia");
      expect((await focused().getCSSProperty("outline-width")).value).toBe(
        "2px",
      );
      expect((await focused().getCSSProperty("outline-style")).value).toBe(
        "solid",
      );

      await shownTab(app).click();
      await expectTheme(app, "Sepia");
      await expectDefaultBoard(app);
      await settings(app).click();
      await settingsCategory(app, "Board appearance").click();
      await control(app, "Brown").click();
      await expectTheme(app, "Sepia");
      await settingsCategory(app, "Theme").click();
      await expectChosenTheme(app, "Sepia");
      await shownTab(app).click();
      await app.waitUntil(
        async () =>
          (await app.$("cg-board").getCSSProperty("background-color")).parsed
            .hex === "#f0d9b5",
        { timeoutMsg: "The board did not switch to Brown" },
      );
      await expectPiece(
        app,
        "cg-board piece.white.knight",
        "/pieces/cburnett/wN.svg",
      );
      await expectTheme(app, "Sepia");
    });
  }).timeout(60000);

  it("keeps the theme and a separate board choice after quitting the app", async () => {
    const data = `${runDirectory}/window-theme-restart`;
    await withDesktopApp(data, async (app) => {
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      await control(app, "Midnight").click();
      await expectTheme(app, "Midnight");
      await settingsCategory(app, "Board appearance").click();
      await control(app, "Green").click();
      await control(app, "Chessnut").click();
      await openBoard(app, 1);
      await expectChessnutBoard(app);
      await expectTheme(app, "Midnight");
    });

    await withDesktopApp(data, async (app) => {
      await expectTheme(app, "Midnight");
      await openBoard(app, 2);
      await expectChessnutBoard(app);
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      await expectChosenTheme(app, "Midnight");
      await settingsCategory(app, "Board appearance").click();
      await expect(control(app, "Green")).toBeChecked();
      await expect(control(app, "Chessnut")).toBeChecked();
    });
  }).timeout(60000);

  it("previews a custom theme from a preset and puts the preset back on Cancel and Escape", async () => {
    await inApp(async (app) => {
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      await control(app, "Light").click();
      for (const close of ["Cancel", "Escape"]) {
        await customise(app).click();
        await expect(editor(app)).toBeDisplayed();
        await expect(control(app, "Background")).toBeFocused();
        for (const [name, value] of [
          ["Background", themeColours.Light.background],
          ["Text", themeColours.Light.text],
          ["Accent", colour("light", "--analysis-accent")],
        ] as const)
          await expect(control(app, name)).toHaveValue(value);
        await control(app, "Background").setValue("#fff9f3");
        await expectColours(app, "light", "#fff9f3", themeColours.Light.text);
        expect(await storedCustomTheme(app)).toBe(null);
        if (close === "Cancel") await editor(app).$("button=Cancel").click();
        else nativeKey("escape");
        await expect(editor(app)).not.toExist();
        await expectTheme(app, "Light");
        await expect(customise(app)).toBeFocused();
      }
      expect(await storedCustomTheme(app)).toBe(null);
    });
  });

  it("saves a custom theme that comes back after another theme and survives a cancelled edit", async () => {
    await inApp(async (app) => {
      await openBoard(app, 1);
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      await customise(app).click();
      await control(app, "Background").setValue("#2b2233");
      await editor(app).$("button=Save").click();
      await expectColours(app, "dark", "#2b2233", themeColours.Dark.text);
      await expectChosenTheme(app, "Custom");
      expect(await unreadablePairs(app)).toEqual([]);
      const saved =
        '{"base":"dark","background":"#2b2233","text":"#edf1f4","accent":"#79d7c1"}';
      expect(await storedCustomTheme(app)).toBe(saved);
      await control(app, "Midnight").click();
      await expectTheme(app, "Midnight");
      await control(app, "Custom").click();
      await expectColours(app, "dark", "#2b2233", themeColours.Dark.text);
      await customise(app).click();
      await expect(control(app, "Background")).toHaveValue("#2b2233");
      await control(app, "Accent").setValue("#ffc861");
      await editor(app).$("button=Cancel").click();
      await expectChosenTheme(app, "Custom");
      expect(await storedCustomTheme(app)).toBe(saved);
      await shownTab(app).click();
      await expectDefaultBoard(app);
    });
  });

  it("keeps a saved custom theme after quitting the app", async () => {
    const data = `${runDirectory}/custom-theme-restart`;
    const { background } = themeColours.Dark;
    await withDesktopApp(data, async (app) => {
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      await customise(app).click();
      await control(app, "Text").setValue("#fff4d6");
      await editor(app).$("button=Save").click();
      await expectColours(app, "dark", background, "#fff4d6");
    });
    await withDesktopApp(data, async (app) => {
      await expectColours(app, "dark", background, "#fff4d6");
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      await expectChosenTheme(app, "Custom");
    });
  });

  it("explains an unusable colour and keeps the editor usable by keyboard in a narrow window", async () => {
    const { background, text } = themeColours.Dark;
    await inApp(async (app) => {
      await app.setWindowSize(480, 720);
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      await nativeClick(app, control(app, "Dark"));
      await expect(control(app, "Dark")).toBeFocused();
      nativeKey("tab");
      await expect(customise(app)).toBeFocused();
      nativeKey("enter");
      await expect(editor(app)).toBeDisplayed();
      await expect(control(app, "Background")).toBeFocused();
      await control(app, "Text").setValue("#2a2f33");
      await expect(editor(app).$("[role=alert]")).toHaveText(
        "Text is too close to the background to read. Make one of them lighter or darker.",
      );
      await expect(editor(app).$("button=Save")).toBeDisabled();
      await expectColours(app, "dark", background, text);
      const { x } = await editor(app).getLocation();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x + (await editor(app).getSize("width"))).toBeLessThanOrEqual(
        Number(await app.execute("return innerWidth;")),
      );
      nativeKey("escape");
      await expect(editor(app)).not.toExist();
      await expect(customise(app)).toBeFocused();
      await expectTheme(app, "Dark");
      expect(await storedCustomTheme(app)).toBe(null);
    });
  });

  it("keeps the Settings categories in line with the sidebar and puts them above the controls in a narrow window", async () => {
    await inApp(async (app) => {
      const resize = async (width: number) => {
        await app.setWindowSize(width, 720);
        await app.waitUntil(
          () =>
            app.execute<boolean, [number]>(
              "return innerWidth <= arguments[0]",
              width,
            ),
          { timeoutMsg: `Expected a window at most ${width} pixels wide` },
        );
      };
      const layout = async (name: string): Promise<Record<string, boolean>> => {
        await settingsCategory(app, name).click();
        await expect(settingsCategory(app, name)).toHaveAttribute(
          "aria-current",
          "true",
        );
        return JSON.parse(
          String(
            await app.execute<string, []>(`
              const page = document.querySelector('main[data-section="Settings"]:not([hidden])');
              const list = page.querySelector('ul[aria-label="Categories"]');
              const shown = list.parentElement.querySelector(":scope > div:not([hidden])");
              page.scrollTop = page.scrollHeight;
              const box = (element) => element.getBoundingClientRect();
              const entry = box(document.querySelector('nav button[aria-label="Settings"]'));
              return JSON.stringify({
                scrolls: page.scrollTop > 0,
                sameEntries: [...list.querySelectorAll("button")]
                  .every((button) => Math.abs(box(button).height - entry.height) < 1),
                beside: box(list).right <= box(shown).left,
                above: box(list).bottom <= box(shown).top,
                inSight: box(list).top >= box(page).top && box(list).bottom <= box(page).bottom,
                reachesBottom: Math.abs(box(shown).bottom - box(page).bottom) < 1,
                fits: page.scrollWidth <= page.clientWidth,
              });
            `),
          ),
        );
      };
      await settings(app).click();
      await resize(1000);
      const wide = {
        sameEntries: true,
        beside: true,
        above: false,
        inSight: true,
        reachesBottom: true,
        fits: true,
      };
      expect(await layout("Board appearance")).toEqual({
        ...wide,
        scrolls: true,
      });
      expect(await layout("About")).toEqual({ ...wide, scrolls: false });
      await resize(480);
      for (const name of ["Board appearance", "Theme", "Local library"])
        expect(await layout(name)).toMatchObject({
          sameEntries: true,
          beside: false,
          above: true,
          fits: true,
        });
    });
  }).timeout(60000);

  it("groups the board choices alike in View and in Settings", async () => {
    await inApp(async (app) => {
      const expectGroups = async (form: string) => {
        await expect(app.$(form)).toBeDisplayed();
        expect(
          await app
            .$$(`${form} fieldset`)
            .map((group) => group.getComputedLabel()),
        ).toEqual([
          "Board colours",
          "Piece set",
          "Size and coordinates",
          "Opening repertoire",
          "Live analysis",
          "Zobrist's own board",
        ]);
        const size = app.$(`${form} fieldset:nth-of-type(3)`);
        await expect(size.$('input[type="range"]')).toBeDisplayed();
        await expect(size.$('input[type="checkbox"]')).toBeDisplayed();
        const last = app.$(`${form} fieldset:last-of-type`);
        await expect(last.$('input[type="checkbox"]')).toBeDisplayed();
      };
      await openBoard(app, 1);
      await chooseBoardTool("View", "Board appearance…", app);
      await expectGroups('dialog[aria-label="Board appearance"]');
      nativeKey("escape");
      await expect(app.$("dialog[open]")).not.toExist();
      await settings(app).click();
      await expectGroups(
        'main[data-section="Settings"]:not([hidden]) section[aria-label="Board appearance"]',
      );
    });
  });

  it("previews every theme in its own colours and the last readable draft in the editor", async () => {
    await inApp(async (app) => {
      await settings(app).click();
      await settingsCategory(app, "Theme").click();
      for (const { id, background } of Object.values(themeColours)) {
        const card = themeSection(app).$(
          `label:has(input[value="${id}"]) span`,
        );
        await expect(card).toBeDisplayed();
        expect((await card.getCSSProperty("background-color")).parsed.hex).toBe(
          background,
        );
      }

      await customise(app).click();
      const preview = editor(app).$("span[data-custom-theme]");
      const selected = preview.$("mark");
      await expect(selected).toBeDisplayed();
      await expect(preview).toHaveText(expect.stringContaining("Main text"));
      await control(app, "Background").setValue("#2b2233");
      await control(app, "Accent").setValue("#ffc861");
      const expectPreview = () =>
        app.waitUntil(
          async () =>
            (await preview.getCSSProperty("background-color")).parsed.hex ===
              "#2b2233" &&
            (await preview.getCSSProperty("color")).parsed.hex ===
              themeColours.Dark.text &&
            (await selected.getCSSProperty("color")).parsed.hex === "#ffc861",
          { timeoutMsg: "Expected the preview in the last readable colours" },
        );
      await expectPreview();
      await control(app, "Text").setValue("#2a2f33");
      await expect(editor(app).$("[role=alert]")).toBeDisplayed();
      await expect(editor(app).$("button=Save")).toBeDisabled();
      await expectPreview();
      nativeKey("escape");
      await expect(editor(app)).not.toExist();
      await expectTheme(app, "Dark");
    });
  });

  for (const [problem, contents] of Object.entries({
    "malformed JSON": "{",
    "an unknown piece set":
      '{"pieceSet":"marble","boardPalette":"green","showCoordinates":false}',
    "an unknown palette":
      '{"pieceSet":"chessnut","boardPalette":"blue","showCoordinates":false}',
  })) {
    it(`shows the default board and explains how to recover settings with ${problem}`, async () => {
      const data = `${runDirectory}/damaged-board-settings-${problem}`;
      const directory = `${data}/io.github.echo8134.zobrist.nightly`;
      const path = `${directory}/settings.json`;
      mkdirSync(directory, { recursive: true });
      writeFileSync(path, contents);
      await withDesktopApp(data, async (app) => {
        await openBoard(app, 1);
        await expectDefaultBoard(app);
        await settings(app).click();
        await expect(app.$("main [role=alert]")).toHaveText(
          `Could not read the board settings at ${path}. Restore the file from a backup or move it aside, then restart zobrist.`,
        );
      });
      expect(readFileSync(path, "utf8")).toBe(contents);
    });
  }
});
