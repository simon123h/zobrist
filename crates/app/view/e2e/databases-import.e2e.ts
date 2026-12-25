import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createZipArchiveSync, ZipEntry, zstdCompressSync } from "node:zlib";
import { expect } from "@wdio/globals";
import { play, waitForSession } from "./board";
import {
  type DesktopWindow,
  visitPage,
  withDesktopApp,
} from "./desktop-session";
import {
  answerNextPicker,
  importPgn,
  openFile,
  startImport,
} from "./file-picker";
import {
  allCollections,
  documentTab,
  expectFilePickerReady,
  expectSelectedCollection,
  filesAction,
  showImport,
} from "./library";
import { removeFolder } from "./remove-folder";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const clean = join(root, "crates/cli/tests/fixtures/clean.pgn");
const damaged = join(root, "crates/cli/tests/fixtures/damaged.pgn");

async function holdImport(app: WebdriverIO.Browser, destination: string) {
  // Keep the request until the player has left the page. Rust still performs the import.
  await app.execute(`
    const original = window.fetch;
    const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
    window.fetch = function(input, options) {
      if (String(input) === endpoint && typeof options?.body === "string" &&
          JSON.parse(options.body).request.type === "ImportDatabase") {
        window.fetch = original;
        const {promise, resolve} = Promise.withResolvers();
        window.releaseImport = async () => {
          const response = await original.call(window, input, options);
          resolve(response);
          await response.clone().text();
        };
        return promise;
      }
      return original.call(window, input, options);
    };
  `);
  await startImport(app, damaged, destination);
  await app.waitUntil(() =>
    app.execute<boolean, []>(
      "return typeof window.releaseImport === 'function'",
    ),
  );
  return () => app.execute("return window.releaseImport()");
}

describe("import a PGN into a local collection", () => {
  let directory: string;
  let collections: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "zobrist-import-"));
    collections = join(directory, "collections");
    mkdirSync(collections);
  });

  afterEach(() => removeFolder(directory));

  function onFiles(check: (app: WebdriverIO.Browser) => Promise<void>) {
    return visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await check(app);
    });
  }

  async function closeDuringImport(
    check: (
      app: WebdriverIO.Browser,
      window: DesktopWindow,
      release: () => void,
    ) => Promise<void>,
  ) {
    // A compressed stream goes straight to the importer without loading a PGN tab.
    const pipePath = join(directory, "held.pgn.zst");
    execFileSync("mkfifo", [pipePath]);
    await withDesktopApp(join(directory, "data"), async (app, window) => {
      await app.$("header").$("aria/New board").click();
      await expect(app.$('header [role="tab"][data-board-tab]')).toHaveText(
        "New game",
      );
      await app.$("nav").$("aria/Files").click();
      const destination = join(collections, "Held.zobrist");
      await startImport(
        app,
        { kind: "Zstandard", path: pipePath },
        destination,
      );
      // A writer can open the pipe only once Rust has opened the read end.
      let writer: number | undefined = await app.waitUntil(async () => {
        try {
          return openSync(pipePath, constants.O_WRONLY | constants.O_NONBLOCK);
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ENXIO"
          )
            return false;
          throw error;
        }
      });
      const release = () => {
        if (writer !== undefined) {
          closeSync(writer);
          writer = undefined;
        }
      };
      try {
        writeFileSync(writer, zstdCompressSync(readFileSync(clean)));
        await window.close();
        await expect(
          app.$(
            "p=An import is still running. Zobrist closes when it finishes. Close again to stop it and quit.",
          ),
        ).toBeDisplayed();
        await check(app, window, release);
      } finally {
        release();
      }
    });
  }

  it("waits for an import, blocks input, then quits and reopens the board and collection", async () => {
    await closeDuringImport(async (app, window, release) => {
      const settings = app.$("nav").$("aria/Settings");
      await app
        .action("pointer")
        .move({ origin: await settings.getElement() })
        .down({ button: 0 })
        .up({ button: 0 })
        .perform();
      await expect(app.$("main:not([hidden]) h1")).toHaveText("Files");
      const picture = await app.saveScreenshot(
        join(root, "target/e2e/close-during-import.png"),
      );
      expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
        1280, 800,
      ]);
      release();
      await window.waitForExit();
    });
    await onFiles(async (app) => {
      await expect(app.$('header [role="tab"][data-board-tab]')).toHaveText(
        "New game",
      );
      await app
        .$('section[aria-label="Databases"]')
        .$("aria/Held.zobrist")
        .click();
      await expectSelectedCollection(app, join(collections, "Held.zobrist"));
      await expect(
        app.$("main:not([hidden])").$("span=2 games"),
      ).toBeDisplayed();
    });
  });

  it("quits on a second close during an import and reopens only the board", async () => {
    await closeDuringImport(async (_app, window) => {
      const start = performance.now();
      await window.close();
      await window.waitForExit(2000);
      expect(performance.now() - start).toBeLessThan(2000);
    });
    expect(readdirSync(collections)).toEqual([]);
    await onFiles(async (app) => {
      await expect(app.$('header [role="tab"][data-board-tab]')).toHaveText(
        "New game",
      );
      await expect(app.$("h2=Open a file to get started")).toBeDisplayed();
    });
  });

  it("keeps late imports stopped if a checkpoint fails after the second close request", async () => {
    const destination = join(collections, "Late.zobrist");
    await onFiles(async (app) => {
      const session = join(
        directory,
        "data",
        "io.github.echo8134.zobrist.nightly",
        "boards.json",
      );
      // A directory at the session file's path makes publishing the checkpoint fail.
      mkdirSync(session);
      try {
        await app.$("header").$("aria/New board").click();
        await expect(app.$('header [role="tab"][data-board-tab]')).toHaveText(
          "New game",
        );
        const replies = await app.execute(
          `const [source, destination] = arguments;
           const send = request => window.__TAURI_INTERNALS__.invoke("answer", {request});
           return (async () => [
             (await send({type: "PrepareToClose", abandon: true})).type,
             await send({type: "CheckpointBoards", boards: [1], selected: 1})
               .then(answer => answer.type, () => "checkpoint failed"),
             await send({type: "ImportDatabase", source, destination})
               .then(answer => answer.type, error => String(error))
           ])();`,
          clean,
          destination,
        );
        expect(replies).toEqual([
          "PrepareToClose",
          "checkpoint failed",
          "operation interrupted",
        ]);
      } finally {
        rmdirSync(session);
      }
    });
    expect(readdirSync(collections)).toEqual([]);
  });

  it("imports a single nested PGN or a Zstandard stream without another choice", async () => {
    const games = readFileSync(clean);
    const archive = Buffer.concat([
      ...createZipArchiveSync([
        ZipEntry.createSync("Rounds/Weekly.pgn", games),
        ZipEntry.createSync("notes.txt", Buffer.from("1. e4 *")),
      ]),
    ]);
    await onFiles(async (app) => {
      for (const [kind, file, contents] of [
        ["Zip", "Weekly.zip", archive],
        ["Zstandard", "League.pgn.zst", zstdCompressSync(games)],
      ] as const) {
        const source = join(directory, file);
        writeFileSync(source, contents);
        await importPgn(
          app,
          { kind, path: source },
          join(collections, `${file}.zobrist`),
        );
        await expect(
          app.$("main:not([hidden])").$("span=2 games"),
        ).toBeDisplayed();
        await expect(
          app.$("main:not([hidden]) section > [role=status]"),
        ).not.toExist();
        expect(readFileSync(source)).toEqual(contents);
      }
    });
  });

  it("saves a chosen file in the library under its own name, or where the player wants it", async () => {
    await onFiles(async (app) => {
      await showImport(app, "PGN file");
      const page = app.$('main:not([hidden]) section[aria-label="PGN file"]');
      const chooseFile = async (path: string | null) => {
        await answerNextPicker("PickDatabaseSource", path, app);
        await page.$("button=Choose file…").click();
        await app.waitUntil(() =>
          app.execute<boolean, []>("return Boolean(window.pickerRequest)"),
        );
      };
      await chooseFile(null);
      await expect(page.$("button=Import")).not.toExist();

      const archive = join(directory, "Season.zip");
      writeFileSync(
        archive,
        Buffer.concat([
          ...createZipArchiveSync([
            ZipEntry.createSync("spring/Club night.pgn", readFileSync(clean)),
            ZipEntry.createSync("Autumn.pgn", readFileSync(damaged)),
          ]),
        ]),
      );
      await chooseFile(archive);
      await expect(page.$("button=Import")).toBeDisabled();
      await page.$("bdi=spring/Club night.pgn").click();
      await expect(page).toHaveText(
        expect.stringContaining("Becomes the database “Club night”"),
      );
      await page.$("button=Import").click();
      // Without a library folder a test build saves beside its own data.
      const saved = join(
        directory,
        "data/io.github.echo8134.zobrist.nightly/Databases/Club night.zobrist",
      );
      await expect(page.$('[role="status"] bdi')).toHaveText(saved);

      const elsewhere = join(collections, "Autumn 2026.zobrist");
      await page.$("bdi=Autumn.pgn").click();
      await answerNextPicker("PickNewDatabasePath", elsewhere, app);
      await page.$("button=Choose place…").click();
      await expect(page.$('[role="status"] bdi')).toHaveText(elsewhere);
      expect(await app.execute("return window.pickerRequest")).toEqual({
        type: "PickNewDatabasePath",
        name: "Autumn",
      });
      await expect(page).toHaveText(expect.stringContaining("problem"));
      await page.$("button=Open database").click();
      await expectSelectedCollection(app, elsewhere);
    });
  });

  it("can cancel a ZIP choice or import only the chosen nested PGN", async () => {
    const source = join(directory, "Training.zip");
    const archive = Buffer.concat([
      ...createZipArchiveSync([
        ZipEntry.createSync(
          "Solutions/Mixed.pgn",
          Buffer.from('[White "One"]\n\n1. e4 *'),
        ),
        ZipEntry.createSync(
          "No-Solutions/Mixed.pgn",
          Buffer.from('[White "Two"]\n\n1. c4 *'),
        ),
        ZipEntry.createSync("Mixed.cbh", Buffer.from("*")),
      ]),
    ]);
    writeFileSync(source, archive);
    await onFiles(async (app) => {
      const choose = async () => {
        await openFile(app, { kind: "Zip", path: source });
        await expect(
          app.$$('main:not([hidden]) input[type="radio"]'),
        ).toBeElementsArrayOfSize(2);
        await expect(
          app.$("main:not([hidden])").$("button=Continue…"),
        ).toBeDisabled();
      };
      await filesAction(app, "Open", "Paste PGN…");
      const draft = app.$('main:not([hidden]) textarea[aria-label="PGN text"]');
      await draft.setValue("1. e4 c5");
      await choose();
      await app
        .$("main:not([hidden]) form:has(fieldset)")
        .$("button=Cancel")
        .click();
      await expect(draft).toHaveValue("1. e4 c5");
      await app.$("main:not([hidden])").$("button=Cancel").click();
      await expect(app.$("h2=Open a file to get started")).toBeDisplayed();
      expect(readdirSync(collections)).toEqual([]);
      await choose();
      await app.$('input[value="No-Solutions/Mixed.pgn"]').click();
      const destination = join(collections, "Training.zobrist");
      await answerNextPicker("PickNewDatabasePath", destination, app);
      await app.$("main:not([hidden])").$("button=Continue…").click();
      await expectSelectedCollection(app, destination);
      await expect(
        app.$("main:not([hidden])").$("span=1 game"),
      ).toBeDisplayed();
      await expect(app.$("main:not([hidden])").$("td=Two")).toBeDisplayed();
      await expect(app.$("main:not([hidden])").$("td=One")).not.toExist();
      expect(readFileSync(source)).toEqual(archive);
    });
  });

  it("selects the imported collection and reopens it after quitting", async () => {
    const study = join(collections, "Study.zobrist");
    await onFiles(async (app) => {
      await importPgn(app, clean, study);
      await expectSelectedCollection(app, study);
      await expect(
        app.$("main:not([hidden])").$("span=2 games"),
      ).toBeDisplayed();
      await expect(
        app.$("main:not([hidden]) section > [role=status]"),
      ).not.toExist();
      const image = await app.saveScreenshot(
        join(root, "target/e2e/databases-import.png"),
      );
      expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([
        1280, 800,
      ]);
    });
    await onFiles(async (app) => {
      await app
        .$('section[aria-label="Databases"]')
        .$("aria/Study.zobrist")
        .click();
      await expectSelectedCollection(app, study);
      await expect(
        app.$("main:not([hidden])").$("span=2 games"),
      ).toBeDisplayed();
    });
  });

  it("shows the first problem and opens the recovered games", async () => {
    await onFiles(async (app) => {
      await importPgn(app, damaged, join(collections, "Recovered.zobrist"));
      await expect(
        app.$("main:not([hidden])").$("span=3 games"),
      ).toBeDisplayed();
      await expect(
        app.$("main:not([hidden])").$("p=1 problem during the import"),
      ).toBeDisplayed();
      await expect(
        app.$("main:not([hidden]) [role=status] p:last-child"),
      ).toHaveText(
        'game 2 (Gamma - Delta): illegal move "Ke3" at White\'s move 2, 2 moves kept',
      );
      await app.$("main:not([hidden])").$("button=Recovered.zobrist").click();
      await expect(
        app.$("main:not([hidden])").$("span=3 games"),
      ).toBeDisplayed();
    });
  });

  it("waits for an import on quit and leaves only the finished collection", async () => {
    const source = join(directory, "held.pgn.zst");
    const study = join(collections, "Study.zobrist");
    execFileSync("mkfifo", [source]);
    await withDesktopApp(
      join(directory, "data"),
      async (app) => {
        await app.$("nav").$("aria/Files").click();
        const pipe = openSync(source, constants.O_RDWR);
        try {
          writeSync(pipe, zstdCompressSync(readFileSync(clean)));
          await startImport(app, { kind: "Zstandard", path: source }, study);
          // The importer has opened the pipe and created its staging folder. EOF releases it.
          await app.waitUntil(() =>
            readdirSync(collections, { withFileTypes: true }).some((entry) =>
              entry.isDirectory(),
            ),
          );
          expect(await app.closeWindow()).toEqual(["main"]);
          await expect(
            app.$("main:not([hidden]) div[role=status] span"),
          ).toHaveText(source);
        } finally {
          closeSync(pipe);
        }
      },
      {},
      "wait for exit",
    );
    expect(readdirSync(collections)).toEqual(["Study.zobrist"]);
    await onFiles(async (app) => {
      await app
        .$('section[aria-label="Databases"]')
        .$("aria/Study.zobrist")
        .click();
      await expectSelectedCollection(app, study);
      await expect(
        app.$("main:not([hidden])").$("span=2 games"),
      ).toBeDisplayed();
    });
  });

  it("shows the completed import after the player returns from a board", async () => {
    await onFiles(async (app) => {
      const release = await holdImport(
        app,
        join(collections, "Recovered.zobrist"),
      );
      try {
        await app.$("header").$("aria/New board").click();
        await expect(
          app.$('header [role="tab"][data-board-tab]'),
        ).toHaveAttribute("aria-selected", "true");
        await play(app, "e2", "e4", "e4");
        const session = join(
          directory,
          "data",
          "io.github.echo8134.zobrist.nightly",
          "boards.json",
        );
        await waitForSession(app, session, {
          boards: [{ game: "1. e4 *\n", place: [0], origin: null }],
          selected: 0,
        });
      } finally {
        await release();
      }
      const recovered = join(collections, "Recovered.zobrist");
      await expect(documentTab(app, recovered)).toHaveAttribute(
        "aria-selected",
        "false",
      );
      await expect(app.$("header [data-board-tab]")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await documentTab(app, recovered).click();
      await expectSelectedCollection(app, recovered);
      await expect(
        app.$("main:not([hidden])").$("span=3 games"),
      ).toBeDisplayed();
      await expect(
        app.$("main:not([hidden])").$("p=1 problem during the import"),
      ).toBeDisplayed();
      await expect(
        app.$("main:not([hidden]) [role=status] p:last-child"),
      ).toHaveText(
        'game 2 (Gamma - Delta): illegal move "Ke3" at White\'s move 2, 2 moves kept',
      );
    });
  });

  it("shows the existing collection and import progress when returning before completion", async () => {
    await onFiles(async (app) => {
      await importPgn(app, clean, join(collections, "Study.zobrist"));
      const release = await holdImport(
        app,
        join(collections, "Recovered.zobrist"),
      );
      await app.$("nav").$("aria/Settings").click();
      await expect(app.$("main:not([hidden]) h1")).toHaveText("Settings");
      await app.$("nav").$("aria/Files").click();
      try {
        await expect(
          app.$("main:not([hidden]) div[role=status] span"),
        ).toHaveText(damaged);
        await expect(
          app.$("main:not([hidden])").$("aria/Study.zobrist"),
        ).toBeDisplayed();
        await app.$("main:not([hidden])").$("button=Open").click();
        await expect(
          app.$("main:not([hidden])").$("button=Open file…"),
        ).toBeDisabled();
      } finally {
        await release();
      }
      await expectSelectedCollection(
        app,
        join(collections, "Recovered.zobrist"),
      );
      await expect(
        app.$("main:not([hidden])").$("p=1 problem during the import"),
      ).toBeDisplayed();
      await allCollections(app);
      await app
        .$('section[aria-label="Databases"]')
        .$("aria/Study.zobrist")
        .click();
      await expectSelectedCollection(app, join(collections, "Study.zobrist"));
      await expect(
        app.$("main:not([hidden])").$("span=2 games"),
      ).toBeDisplayed();
      await expect(
        app.$("main:not([hidden])").$("p=1 problem during the import"),
      ).not.toExist();
    });
  });

  it("keeps the saved path when registration fails while another page is open", async () => {
    await onFiles(async (app) => {
      const study = join(collections, "Study.zobrist");
      const listFolder = join(
        directory,
        "data",
        "io.github.echo8134.zobrist.nightly",
      );
      const list = join(listFolder, "databases.json");
      const release = await holdImport(app, study);
      await app.$("nav").$("aria/Settings").click();
      await expect(app.$("main:not([hidden]) h1")).toHaveText("Settings");
      mkdirSync(listFolder, { recursive: true });
      writeFileSync(list, "[");
      await release();
      await app.$("nav").$("aria/Files").click();
      await expect(app.$("main:not([hidden]) div > p[role=status]")).toHaveText(
        `The database was saved at ${study}. Could not read the list of databases at ${list}. Your existing database files are untouched. Restore the list from a backup or move it aside, then reopen Files. Use “Open file…” to register the saved file.`,
      );
      const recovery = await app
        .$("main:not([hidden]) div > p[role=status]")
        .getText();
      await importPgn(app, clean, null);
      await expect(app.$("main:not([hidden]) div > p[role=status]")).toHaveText(
        recovery,
      );
    });
  });

  it("creates no database when opening or converting is cancelled and keeps the original PGN", async () => {
    await onFiles(async (app) => {
      const original = readFileSync(clean);
      for (const source of [null, clean]) {
        await importPgn(app, source, null);
        if (source) {
          await expect(
            app.$(
              `section[aria-label="Files and folders"] button[title="${source}"]`,
            ),
          ).toBeDisplayed();
          await expect(
            app.$('section[aria-label="Databases"] li'),
          ).not.toExist();
        } else
          await expect(app.$("h2=Open a file to get started")).toBeDisplayed();
        expect(readdirSync(collections)).toEqual([]);
      }
      await documentTab(app, clean).click();
      await expect(
        app.$("main:not([hidden])").$("button=Convert to database…"),
      ).toBeEnabled();
      expect(readFileSync(clean)).toEqual(original);
    });
  });

  it("preserves an existing file and allows a fresh destination on retry", async () => {
    await onFiles(async (app) => {
      const study = join(collections, "Study.zobrist");
      await importPgn(app, clean, study);
      await expect(
        app.$("main:not([hidden])").$("span=2 games"),
      ).toBeDisplayed();
      const original = readFileSync(study);
      await startImport(app, damaged, study);
      await expect(app.$("main:not([hidden]) div > p[role=status]")).toHaveText(
        `A file already exists at ${study}. Choose a new file.`,
      );
      expect(readFileSync(study)).toEqual(original);
      await documentTab(app, study).click();
      await expect(
        app.$("main:not([hidden])").$("span=2 games"),
      ).toBeDisplayed();
      await importPgn(app, damaged, join(collections, "Retry.zobrist"));
      await expectSelectedCollection(app, join(collections, "Retry.zobrist"));
      await expect(
        app.$("main:not([hidden])").$("span=3 games"),
      ).toBeDisplayed();
      await allCollections(app);
      const overview = app.$('section[aria-label="Databases"]');
      await expect(overview.$("aria/Study.zobrist")).toBeDisplayed();
      await expect(overview.$("aria/Retry.zobrist")).toBeDisplayed();
      await expect(overview.$$("li")).toBeElementsArrayOfSize(2);
    });
  });
});
