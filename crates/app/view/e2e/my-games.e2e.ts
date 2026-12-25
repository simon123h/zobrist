import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { visitPage } from "./desktop-session";
import { openFile } from "./file-picker";
import {
  exportOrigin,
  exportPaths,
  replyWithPlayerGames,
  signInAs,
} from "./game-export";
import {
  allCollections,
  closeUses,
  documentTab,
  showGamesImport,
} from "./library";
import { removeFolder } from "./remove-folder";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const screenshots = join(root, "target/e2e");
const fixture = readFileSync(
  join(root, "crates/store/tests/fixtures/clean.zobrist"),
);
const profileFolder = "io.github.echo8134.zobrist.nightly";

// Files with the same games still differ in the time of the save and the checksums over it.
function withoutSaveTime(path: string) {
  const bytes = readFileSync(path);
  const state = Number(bytes.readBigUInt64LE(12));
  return bytes
    .fill(0, 24, 28)
    .fill(0, state + 8, state + 16)
    .fill(0, state + 24, state + 28);
}

const main = (app: WebdriverIO.Browser) => app.$("main:not([hidden])");
const rows = (app: WebdriverIO.Browser) =>
  main(app).$$('ul[aria-label="My games databases"] li');
const row = (app: WebdriverIO.Browser, position: number) =>
  main(app).$(`ul[aria-label="My games databases"] li:nth-child(${position})`);

async function showMyGames(app: WebdriverIO.Browser) {
  await app.$("nav").$("aria/My games").click();
  await expect(main(app).$("h1")).toHaveText("My games");
}

const fileRow = (app: WebdriverIO.Browser, path: string) =>
  main(app).$(
    `section[aria-label="Databases"] li:has(> button[aria-description="${path}"])`,
  );

async function manage(app: WebdriverIO.Browser, path: string) {
  await allCollections(app);
  const button = fileRow(app, path).$('button[aria-haspopup="menu"]');
  // Files disables this button while it saves a change or rereads its lists.
  await expect(button).toBeEnabled();
  await button.click();
  return app.$('[role="menu"][aria-label="Manage database"]');
}

async function submenu(app: WebdriverIO.Browser, path: string, name: string) {
  const menu = await manage(app, path);
  await menu.$(`[role="menuitem"][aria-label="${name}"]`).click();
  return app.$(`[role="menu"][aria-label="${name}"]`);
}

async function check(
  app: WebdriverIO.Browser,
  path: string,
  menu: "Use as" | "Tags" | "Show in My games",
  name: string,
  checked: boolean,
) {
  const choices = await submenu(app, path, menu);
  const choice = choices.$(`[role="menuitemcheckbox"][aria-label="${name}"]`);
  await expect(choice).toHaveAttribute("aria-checked", String(!checked));
  await choice.click();
  if (menu === "Use as") await closeUses(app);
  await expect(choices).not.toExist();
}

async function createTag(
  app: WebdriverIO.Browser,
  path: string,
  name: string,
  shown: boolean,
) {
  const tags = await submenu(app, path, "Tags");
  await tags.$('[role="menuitem"][aria-label="New tag…"]').click();
  const dialog = app.$("dialog[open]");
  await dialog.$('input[aria-label="Tag name"]').setValue(name);
  if (shown) await dialog.$('input[name="shown"]').click();
  await dialog.$("button=Create tag").click();
  await expect(dialog).not.toExist();
}

async function holdSave(
  app: WebdriverIO.Browser,
  request: "SaveCollectionCard" | "EditCollectionTags",
) {
  // Keep the save until another page has read the cards. Rust still saves the change.
  await app.execute(`
    const original = window.fetch;
    const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
    window.fetch = function(input, options) {
      const type = String(input) === endpoint && typeof options?.body === "string" &&
        JSON.parse(options.body).request.type;
      if (type === "${request}") {
        const {promise, resolve} = Promise.withResolvers();
        window.releaseSave = () => {
          window.fetch = original;
          resolve(original.call(window, input, options));
        };
        return promise;
      }
      const answer = original.call(window, input, options);
      if (type === "LibraryCards" && window.releaseSave)
        void answer.then(() => { window.cardsReadBeforeSave = true; });
      return answer;
    };
  `);
  return {
    cardsRead: () =>
      app.waitUntil(() =>
        app.execute<boolean, []>("return window.cardsReadBeforeSave === true"),
      ),
    release: () => app.execute("window.releaseSave()"),
  };
}

const fileTags = (app: WebdriverIO.Browser, path: string) =>
  fileRow(app, path).$("small[data-tags]");

async function importMenu(app: WebdriverIO.Browser) {
  const toolbar = main(app).$('[role="toolbar"][aria-label="My games"]');
  await toolbar.$("button=Import").click();
  return toolbar.$('[role="menu"][aria-label="Import"]');
}

function workFolder(name: string) {
  mkdirSync(screenshots, { recursive: true });
  const work = mkdtempSync(join(screenshots, name));
  const profile = join(work, "data", profileFolder);
  mkdirSync(profile, { recursive: true });
  const place = (folder: string, file: string) => {
    mkdirSync(join(work, folder), { recursive: true });
    const path = join(work, folder, file);
    writeFileSync(path, fixture);
    return path;
  };
  const saved = (file: string) =>
    JSON.parse(readFileSync(join(profile, file), "utf8"));
  return { work, profile, place, saved };
}

describe("My games", () => {
  it("never edits a blank card when the tag list cannot be loaded", async () => {
    const { work, profile, place } = workFolder("my-games-damaged-");
    const club = place("club", "Club.zobrist");
    writeFileSync(join(profile, "databases.json"), JSON.stringify([club]));
    writeFileSync(
      join(profile, "library.json"),
      JSON.stringify({
        [club]: {
          title: "Keep",
          role: "Reference",
          favorite: true,
          searches: [],
        },
      }),
    );
    writeFileSync(join(profile, "tags.json"), "{");
    try {
      await visitPage(work, "My games", async (app) => {
        await app.$("nav").$("aria/Files").click();
        await expect(main(app)).toHaveText(
          expect.stringContaining("database tags"),
        );
        await expect(
          main(app).$('button[aria-label="Favourite Club.zobrist"]'),
        ).not.toExist();
        await openFile(app, { kind: "Zobrist", path: club });
        await expect(documentTab(app, club)).toBeDisplayed();
        await app.$("nav").$("aria/Files").click();
        await expect(main(app)).toHaveText(
          expect.stringContaining("database tags"),
        );
        await expect(fileRow(app, club)).not.toExist();
      });
    } finally {
      removeFolder(work);
    }
  });

  it("shows the collections that Files uses as My games and follows every change in Files", async () => {
    const { work, profile, place, saved } = workFolder("my-games-");
    const club = place("club", "MyOTBGames.zobrist");
    const online = place("online", "MyOTBGames.zobrist");
    const openings = place("books", "Openings.zobrist");
    writeFileSync(
      join(profile, "databases.json"),
      JSON.stringify([club, online, openings]),
    );
    try {
      await visitPage(work, "My games", async (app) => {
        await app.setWindowSize(1280, 800);
        await expect(main(app).$("h1")).toHaveText("My games");
        await expect(main(app).$('p[role="status"]')).toHaveText(
          "No databases here yet. Import your games, or open the menu of a database in Files and choose Use as, then My games, or add a tag that shows in My games.",
        );
        await expect(main(app).$("p=Coming soon")).not.toExist();
        await expect(rows(app)).toBeElementsArrayOfSize(0);
        const menu = await importMenu(app);
        await expect(
          menu.$('[role="menuitem"][aria-label="Import from Lichess"]'),
        ).toBeEnabled();
        await expect(
          menu.$('[role="menuitem"][aria-label="Import from Chess.com"]'),
        ).toBeEnabled();
        expect(
          await menu
            .$$('[role="menuitem"]')
            .map((item) => item.getAttribute("aria-label")),
        ).toEqual(["Import from Lichess", "Import from Chess.com"]);
        await app.saveScreenshot(join(screenshots, "my-games-empty.png"));
        await app.keys("Escape");
        await expect(menu).not.toExist();
        for (const service of ["Lichess", "Chess.com"]) {
          await main(app).$(`button=Import from ${service}`).click();
          const panel = main(app).$(
            `section[aria-label="Import from ${service}"]`,
          );
          await expect(panel).toBeDisplayed();
          await expect(main(app).$("h1")).toHaveText("Files");
          await showMyGames(app);
        }
        await expect(
          app.$$('nav [aria-label="My games"]'),
        ).toBeElementsArrayOfSize(1);

        await check(app, club, "Use as", "My games", true);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await expect(row(app, 1).$("button")).toHaveText("MyOTBGames");
        await row(app, 1).$("button").click();
        await expect(documentTab(app, club)).toHaveAttribute(
          "aria-selected",
          "true",
        );
        const details = main(app).$('section[aria-label="Selected database"]');
        await expect(details.$("h2 button")).toHaveAttribute("title", club);
        await expect(details.$("span=2 games")).toBeDisplayed();
        await expect(
          details.$('table[aria-label="Database games"] tbody tr'),
        ).toBeDisplayed();

        await check(app, online, "Use as", "My games", true);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(2);
        await expect(row(app, 1).$("small")).toHaveText(club);
        await expect(row(app, 2).$("small")).toHaveText(online);
        await row(app, 2).$("button").click();
        await expect(documentTab(app, online)).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(
          main(app).$('section[aria-label="Selected database"] h2 button'),
        ).toHaveAttribute("title", online);

        const menuOfClub = await manage(app, club);
        await menuOfClub.$("button=Rename in Files…").click();
        const title = app.$('dialog[open] input[aria-label="Display name"]');
        await title.setValue("Club games");
        await app.$("dialog[open]").$("button=Save").click();
        await expect(app.$("dialog[open]")).not.toExist();
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(2);
        await expect(row(app, 1).$("button")).toHaveText("Club games");
        await expect(row(app, 2).$("button")).toHaveText("MyOTBGames");
        await expect(main(app).$("li small")).not.toExist();
        await app.saveScreenshot(join(screenshots, "my-games-list.png"));
      });

      await visitPage(work, "My games", async (app) => {
        await app.setWindowSize(1280, 800);
        await expect(rows(app)).toBeElementsArrayOfSize(2);
        await expect(row(app, 1).$("button")).toHaveText("Club games");
        await row(app, 1).$("button").click();
        await expect(documentTab(app, club)).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(
          main(app).$('section[aria-label="Selected database"] h2 button'),
        ).toHaveText("Club games");

        await check(app, online, "Use as", "General", true);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await expect(row(app, 1).$("button")).toHaveText("Club games");

        const menu = await manage(app, club);
        await menu.$("button=Remove from Files").click();
        await expect(documentTab(app, club)).not.toExist();
        await showMyGames(app);
        await expect(main(app).$('p[role="status"]')).toHaveText(
          expect.stringContaining("No databases here yet."),
        );
        await expect(rows(app)).toBeElementsArrayOfSize(0);
        expect(readFileSync(club)).toEqual(fixture);
        expect(readFileSync(online)).toEqual(fixture);
        expect(saved("databases.json")).toEqual([openings, online].sort());
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(120_000);

  for (const [request, menu, choice] of [
    ["SaveCollectionCard", "Use as", "My games"],
    ["EditCollectionTags", "Tags", "Rapid"],
  ] as const)
    it(`shows the collections that Files uses as My games when ${request} finishes after the player opened My games`, async () => {
      const { work, profile, place } = workFolder("my-games-late-save-");
      const club = place("club", "MyOTBGames.zobrist");
      const online = place("online", "MyOTBGames.zobrist");
      writeFileSync(
        join(profile, "databases.json"),
        JSON.stringify([club, online]),
      );
      writeFileSync(
        join(profile, "library.json"),
        JSON.stringify({
          [club]: { title: "", role: "MyGames", favorite: false, searches: [] },
        }),
      );
      writeFileSync(
        join(profile, "tags.json"),
        JSON.stringify([
          { name: "Rapid", showInMyGames: true, collections: [club] },
        ]),
      );
      try {
        await visitPage(work, "My games", async (app) => {
          await expect(rows(app)).toBeElementsArrayOfSize(1);
          const save = await holdSave(app, request);
          await check(app, online, menu, choice, true);
          await showMyGames(app);
          await save.cardsRead();
          await save.release();
          await expect(rows(app)).toBeElementsArrayOfSize(2);
          await expect(row(app, 1).$("small")).toHaveText(club);
          await expect(row(app, 2).$("small")).toHaveText(online);
        });
      } finally {
        removeFolder(work);
      }
    });

  it("lists the collections of a tag that is shown in My games and follows every tag change in Files", async () => {
    const { work, profile, place, saved } = workFolder("my-games-tags-");
    const club = place("club", "MyOTBGames.zobrist");
    const online = place("online", "MyOTBGames.zobrist");
    const openings = place("books", "Openings.zobrist");
    writeFileSync(
      join(profile, "databases.json"),
      JSON.stringify([club, online, openings]),
    );
    // A profile from before tags has cards only.
    const bookCard = {
      title: "Opening book",
      role: "Reference",
      favorite: true,
      searches: [],
    };
    writeFileSync(
      join(profile, "library.json"),
      JSON.stringify({ [openings]: bookCard }),
    );
    const blitz = "My Blitz Games";
    const rapid = "My Rapid Games";
    try {
      await visitPage(work, "My games", async (app) => {
        await app.setWindowSize(1280, 800);
        await expect(main(app).$('p[role="status"]')).toHaveText(
          expect.stringContaining("No databases here yet."),
        );

        await createTag(app, club, blitz, true);
        await expect(fileTags(app, club)).toHaveText(blitz);
        await createTag(app, online, " my blitz games ", true);
        await expect(main(app).$("p*=already exists")).toHaveText(
          "A tag named “My Blitz Games” already exists. Assign that tag instead.",
        );
        await expect(fileTags(app, online)).not.toExist();
        await check(app, online, "Tags", blitz, true);
        await expect(fileTags(app, online)).toHaveText(blitz);
        await expect(main(app).$("p*=already exists")).not.toExist();
        await expect(fileTags(app, openings)).not.toExist();

        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(2);
        await expect(row(app, 1).$("small:not([data-tags])")).toHaveText(club);
        await expect(row(app, 1).$("small[data-tags]")).toHaveText(blitz);
        await expect(row(app, 2).$("small:not([data-tags])")).toHaveText(
          online,
        );
        await expect(row(app, 2).$("small[data-tags]")).toHaveText(blitz);
        await row(app, 2).$("button").click();
        await expect(documentTab(app, online)).toHaveAttribute(
          "aria-selected",
          "true",
        );

        // A role and two shown tags match the same collection. It still appears once.
        await check(app, club, "Use as", "My games", true);
        await createTag(app, club, rapid, true);
        await expect(fileTags(app, club)).toHaveText(`${blitz} · ${rapid}`);
        await app.saveScreenshot(join(screenshots, "files-tags.png"));
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(2);
        await expect(row(app, 1).$("small[data-tags]")).toHaveText(
          `${blitz} · ${rapid}`,
        );
        await app.saveScreenshot(join(screenshots, "my-games-tags.png"));

        // Hiding the tag removes only the collection that nothing else lists.
        await check(app, online, "Show in My games", blitz, false);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await expect(row(app, 1).$("button")).toHaveAttribute(
          "aria-description",
          club,
        );
        await allCollections(app);
        await expect(fileTags(app, online)).toHaveText(blitz);
        await check(app, club, "Show in My games", rapid, false);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await check(app, club, "Use as", "General", true);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(0);

        await check(app, club, "Show in My games", blitz, true);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(2);
        await check(app, online, "Tags", blitz, false);
        await expect(fileTags(app, online)).not.toExist();
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await expect(row(app, 1).$("button")).toHaveAttribute(
          "aria-description",
          club,
        );

        expect(saved("tags.json")).toEqual([
          { name: blitz, showInMyGames: true, collections: [club] },
          { name: rapid, showInMyGames: false, collections: [club] },
        ]);
        expect(saved("library.json")[openings]).toEqual(bookCard);
      });

      await visitPage(work, "My games", async (app) => {
        await app.setWindowSize(1280, 800);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await expect(row(app, 1).$("small[data-tags]")).toHaveText(
          `${blitz} · ${rapid}`,
        );
        await check(app, online, "Tags", rapid, true);
        await expect(fileTags(app, online)).toHaveText(rapid);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await check(app, online, "Show in My games", rapid, true);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(2);

        // A tag ends with its last assignment.
        await check(app, club, "Tags", blitz, false);
        await expect(fileTags(app, club)).toHaveText(rapid);
        const tags = await submenu(app, club, "Tags");
        await expect(
          tags.$(`[role="menuitemcheckbox"][aria-label="${blitz}"]`),
        ).not.toExist();
        await expect(
          tags.$(`[role="menuitemcheckbox"][aria-label="${rapid}"]`),
        ).toHaveAttribute("aria-checked", "true");
        await app.keys("Escape");
        await app.keys("Escape");
        expect(saved("tags.json")).toEqual([
          { name: rapid, showInMyGames: true, collections: [club, online] },
        ]);
        expect(saved("library.json")[openings]).toEqual(bookCard);
        expect(readFileSync(club)).toEqual(fixture);
        expect(readFileSync(online)).toEqual(fixture);
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(180_000);

  it("offers the Lichess import with the linked account and requests no game before the player asks", async () => {
    mkdirSync(screenshots, { recursive: true });
    const work = mkdtempSync(join(screenshots, "my-games-import-"));
    try {
      await replyWithPlayerGames("games");
      await visitPage(work, "My games", async (app) => {
        await app.setWindowSize(1280, 800);
        const panel = await showGamesImport(app, "Lichess");
        await expect(panel.$('p[role="status"]')).toHaveText(
          "No Lichess account is connected. Connect it in User, then return here.",
        );
        await expect(panel.$('input[type="date"]')).not.toExist();
        await app.saveScreenshot(
          join(screenshots, "my-games-import-disconnected.png"),
        );
        await panel.$("button=Open User").click();
        await expect(main(app).$("h1")).toHaveText("User");

        const connect = app.$("button=Connect");
        await expect(connect).toBeEnabled();
        await connect.click();
        await expect(app.$("button=Cancel")).toBeDisplayed();
        const address = new URL(
          readFileSync(
            join(work, "data", profileFolder, "browser-addresses"),
            "utf8",
          ).trim(),
        );
        await fetch(
          `${address.searchParams.get("redirect_uri")}?code=fixture-code&state=${address.searchParams.get("state")}`,
        );
        await expect(
          app.$('section[aria-labelledby="chess-accounts"]'),
        ).toHaveText(expect.stringContaining("Connected as RookExample"));

        const linked = await showGamesImport(app, "Lichess");
        await expect(linked.$('p[role="status"]')).toHaveText(
          "Connected as RookExample",
        );
        await expect(linked.$("button=Open User")).not.toExist();
        await linked.$("aria/From").setValue("2026-02-01");
        await linked.$("aria/To").setValue("2026-01-31");
        await expect(linked.$('[role="alert"]')).toHaveText(
          "From must be on or before To.",
        );
        await app.saveScreenshot(
          join(screenshots, "my-games-import-linked.png"),
        );
        const publicGames = 'form[aria-label="Public Lichess games"]';
        await expect(
          linked.$(publicGames).$("button=Download games"),
        ).toBeDisplayed();
        expect(await exportPaths()).toEqual([]);

        await app.$("nav").$("aria/User").click();
        await expect(main(app).$("h1")).toHaveText("User");
        await expect(main(app).$("button=Disconnect")).toBeDisplayed();
        await expect(main(app).$(publicGames)).not.toExist();
        expect(await exportPaths()).toEqual([]);
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(120_000);

  for (const blocked of ["library.tmp", "databases.tmp"]) {
    it(`recovers from a blocked ${blocked} without importing a second collection`, async () => {
      const { work, profile, saved } = workFolder("my-games-registration-");
      const file = join(profile, "Databases", "Lichess RookExample.zobrist");
      const obstacle = join(profile, blocked);
      writeFileSync(
        join(profile, "accounts.json"),
        JSON.stringify({
          lichess: {
            id: "rookexample",
            username: "RookExample",
            token: "fixture-only",
          },
        }),
      );
      mkdirSync(obstacle);
      try {
        await replyWithPlayerGames("games");
        await visitPage(work, "My games", async (app) => {
          const panel = await showGamesImport(app, "Lichess");
          await panel.$("aria/From").setValue("2026-03-01");
          await panel.$("aria/To").setValue("2026-03-03");
          await panel.$("button=Import games").click();
          await expect(panel.$("output")).toHaveText(
            expect.stringContaining("The games were saved"),
          );
          const published = readFileSync(file);
          rmSync(obstacle, { recursive: true });
          await panel.$("button=Import games").click();
          await expect(panel.$("output")).toHaveText(
            expect.stringContaining("No new games. Skipped 3 games"),
          );
          expect(saved("databases.json")).toEqual([file]);
          expect(saved("library.json")[file].role).toBe("MyGames");
          await showMyGames(app);
          await expect(rows(app)).toBeElementsArrayOfSize(1);
          expect(readFileSync(file)).toEqual(published);
        });
      } finally {
        removeFolder(work);
      }
    });
  }

  it("imports only new Lichess games into one collection for each account", async () => {
    const { work, profile, saved } = workFolder("my-games-lichess-");
    const collection = (name: string) =>
      join(profile, "Databases", `Lichess ${name}.zobrist`);
    const rook = collection("RookExample");
    const knight = collection("KnightSample");
    const secondKnight = collection("KnightSample 2");
    const owner = (path: string) => ({
      path,
      identity: [expect.any(Number), expect.any(Number)],
      games: path === rook ? 2 : 1,
      digest: Array.from({ length: 32 }, () => expect.any(Number)),
      registering: false,
    });
    const march = `/api/games/user/RookExample?since=${Date.parse("2026-03-01T00:00:00Z")}&until=${Date.parse("2026-03-04T00:00:00Z")}&pgnInJson=true`;
    const panel = (app: WebdriverIO.Browser) =>
      main(app).$('section[aria-label="Import from Lichess"]');
    const openPanel = async (app: WebdriverIO.Browser, name: string) => {
      await showGamesImport(app, "Lichess");
      await expect(panel(app).$('p[role="status"]')).toHaveText(
        `Connected as ${name}`,
      );
    };
    const start = async (
      app: WebdriverIO.Browser,
      from: string,
      to: string,
    ) => {
      await panel(app).$("aria/From").setValue(from);
      await panel(app).$("aria/To").setValue(to);
      await panel(app).$("button=Import games").click();
    };
    const connect = async (app: WebdriverIO.Browser, name: string) => {
      await app.$("nav").$("aria/User").click();
      await expect(main(app).$("h1")).toHaveText("User");
      const button = app.$("button=Connect");
      await expect(button).toBeEnabled();
      await button.click();
      await expect(app.$("button=Cancel")).toBeDisplayed();
      const address = new URL(
        readFileSync(join(profile, "browser-addresses"), "utf8")
          .trim()
          .split("\n")
          .at(-1) ?? "",
      );
      await fetch(
        `${address.searchParams.get("redirect_uri")}?code=fixture-code&state=${address.searchParams.get("state")}`,
      );
      await expect(
        app.$('section[aria-labelledby="chess-accounts"]'),
      ).toHaveText(expect.stringContaining(`Connected as ${name}`));
    };
    try {
      await signInAs("RookExample");
      // An earlier spec may have left the account fixture refusing.
      await fetch(new URL("/account-requests", exportOrigin()), {
        method: "PUT",
        body: "204",
      });
      await visitPage(work, "My games", async (app) => {
        await app.setWindowSize(1280, 800);
        await connect(app, "RookExample");
        await openPanel(app, "RookExample");
        await expect(panel(app).$("button=Import games")).toBeDisabled();

        await replyWithPlayerGames("refused");
        await start(app, "2026-03-01", "2026-03-03");
        await expect(panel(app).$("output")).toHaveText("Player not found.");
        await replyWithPlayerGames("empty");
        await panel(app).$("button=Import games").click();
        await expect(panel(app).$("output")).toHaveText("No new games.");
        expect(existsSync(rook)).toBe(false);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(0);
        await showGamesImport(app, "Lichess");

        // Nothing counts as imported before the collection is published.
        await replyWithPlayerGames("hold");
        await panel(app).$("button=Import games").click();
        await expect(panel(app).$("output")).toHaveText("Importing games…");
        await expect(panel(app).$("button=Import games")).toBeDisabled();
        await expect(panel(app).$("aria/From")).toBeDisabled();
        await app.waitUntil(async () => (await exportPaths()).length > 0);
        expect(existsSync(rook)).toBe(false);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(0);
        await showGamesImport(app, "Lichess");
        await replyWithPlayerGames("games");
        // The batch holds one game twice, one ID that differs only in case, and one variant.
        await expect(panel(app).$("output")).toHaveText(
          "Added 2 games to Lichess RookExample. Skipped 1 game already in the database. Left out 1 game that Zobrist could not read, such as a chess variant.",
        );
        expect(await exportPaths()).toEqual([march]);
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await expect(row(app, 1).$("button")).toHaveText("Lichess RookExample");
        await app.saveScreenshot(join(screenshots, "my-games-imported.png"));
        expect(saved("databases.json")).toEqual([rook]);
        expect(saved("library.json")[rook].role).toBe("MyGames");
        expect(saved("lichess-collections.json")).toEqual({
          rookexample: owner(rook),
        });

        await row(app, 1).$("button").click();
        await expect(documentTab(app, rook)).toHaveAttribute(
          "aria-selected",
          "true",
        );
        const details = main(app).$('section[aria-label="Selected database"]');
        await expect(details.$("span=2 games")).toBeDisplayed();

        const first = readFileSync(rook);
        await openPanel(app, "RookExample");
        await start(app, "2026-03-01", "2026-03-03");
        await expect(panel(app).$("output")).toHaveText(
          "No new games. Skipped 3 games already in the database. Left out 1 game that Zobrist could not read, such as a chess variant.",
        );
        expect(readFileSync(rook)).toEqual(first);

        const beforeAppend = readFileSync(
          join(profile, "lichess-collections.json"),
        );
        await start(app, "2026-02-01", "2026-03-01");
        await expect(panel(app).$("output")).toHaveText(
          "Added 1 game to Lichess RookExample. Skipped 1 game already in the database.",
        );
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await documentTab(app, rook).click();
        await expect(details.$("span=3 games")).toBeDisplayed();
        await allCollections(app);
        await expect(fileRow(app, rook)).toBeDisplayed();
        // A board save also appends by replacing the file without updating the import records.
        writeFileSync(join(profile, "lichess-collections.json"), beforeAppend);
      });

      const imported = readFileSync(rook);
      await visitPage(work, "My games", async (app) => {
        await app.setWindowSize(1280, 800);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await openPanel(app, "RookExample");
        await start(app, "2026-02-01", "2026-03-03");
        await expect(panel(app).$("output")).toHaveText(
          "No new games. Skipped 4 games already in the database. Left out 1 game that Zobrist could not read, such as a chess variant.",
        );
        expect(readFileSync(rook)).toEqual(imported);
        expect(saved("databases.json")).toEqual([rook]);

        // Another account never writes to the collection of the first.
        await app.$("nav").$("aria/User").click();
        await app.$("button=Disconnect").click();
        await expect(app.$("button=Connect")).toBeEnabled();
        await signInAs("KnightSample");
        await connect(app, "KnightSample");
        await openPanel(app, "KnightSample");
        await start(app, "2026-03-01", "2026-03-03");
        await expect(panel(app).$("output")).toHaveText(
          "Added 1 game to Lichess KnightSample.",
        );
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(2);
        await expect(row(app, 1).$("button")).toHaveText(
          "Lichess KnightSample",
        );
        await expect(row(app, 2).$("button")).toHaveText("Lichess RookExample");
        expect(readFileSync(rook)).toEqual(imported);
        expect(saved("lichess-collections.json")).toEqual({
          knightsample: owner(knight),
          rookexample: owner(rook),
        });

        // A collection that the player removed from Files stays as it is.
        const removed = readFileSync(knight);
        const menu = await manage(app, knight);
        await menu.$("button=Remove from Files").click();
        await expect(fileRow(app, knight)).not.toExist();
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(1);
        await openPanel(app, "KnightSample");
        await start(app, "2026-03-01", "2026-03-03");
        await expect(panel(app).$("output")).toHaveText(
          "Added 1 game to Lichess KnightSample 2.",
        );
        await showMyGames(app);
        await expect(rows(app)).toBeElementsArrayOfSize(2);
        await showGamesImport(app, "Lichess");
        expect(readFileSync(knight)).toEqual(removed);
        expect(saved("databases.json")).toEqual([secondKnight, rook].sort());
        expect(saved("lichess-collections.json")).toEqual({
          knightsample: owner(secondKnight),
          rookexample: owner(rook),
        });

        // A collection whose file is gone gets a new file instead of an error.
        rmSync(secondKnight);
        await panel(app).$("button=Import games").click();
        await expect(panel(app).$("output")).toHaveText(
          "Added 1 game to Lichess KnightSample 2.",
        );
        expect(existsSync(secondKnight)).toBe(true);
        expect(readFileSync(knight)).toEqual(removed);
        expect(readFileSync(rook)).toEqual(imported);

        // A valid database from a different account now occupies the old path.
        const replacement = join(profile, "replacement.zobrist");
        writeFileSync(replacement, imported);
        renameSync(replacement, secondKnight);
        await panel(app).$("button=Import games").click();
        await expect(panel(app).$("output")).toHaveText(
          "Added 1 game to Lichess KnightSample 3.",
        );
        expect(readFileSync(secondKnight)).toEqual(imported);
        expect(withoutSaveTime(collection("KnightSample 3"))).toEqual(
          withoutSaveTime(knight),
        );
        // A copy in place keeps its file number on Linux.
        writeFileSync(collection("KnightSample 3"), imported);
        await panel(app).$("button=Import games").click();
        await expect(panel(app).$("output")).toHaveText(
          "Added 1 game to Lichess KnightSample 4.",
        );
        expect(readFileSync(collection("KnightSample 3"))).toEqual(imported);
        expect(withoutSaveTime(collection("KnightSample 4"))).toEqual(
          withoutSaveTime(knight),
        );
      });
    } finally {
      await signInAs("RookExample");
      removeFolder(work);
    }
  }).timeout(300_000);
});
