import { browser, expect } from "@wdio/globals";
import type { CollectionFile } from "../src/generated/CollectionFile";
import {
  documentTab,
  expectFilePickerReady,
  filesAction,
  filesToolbar,
  showFiles,
} from "./library";

type Choice = "File" | "Folder" | "New" | "Engine";
type Picker =
  | "PickCollectionFile"
  | "PickDatabaseSource"
  | "PickPgnPath"
  | "PickNewDatabasePath"
  | "PickEnginePath"
  | "PrintPages";

/** WebDriver cannot drive the system dialog. Only its next answer is supplied by the test. */
export async function answerNextPicker<T extends Picker>(
  type: T,
  selection: (T extends "PickCollectionFile" ? CollectionFile : string) | null,
  session: WebdriverIO.Browser = browser,
) {
  await session.execute(
    `
      const [answer] = arguments;
      const original = window.fetch;
      const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
      window.fetch = function(input, options) {
        if (String(input) === endpoint && typeof options?.body === "string") {
          const request = JSON.parse(options.body).request;
          if (request?.type === answer.type) {
            window.fetch = original;
            window.pickerRequest = request;
            return Promise.resolve(Response.json(answer, {
              headers: { "Tauri-Response": "ok" },
            }));
          }
        }
        return original.call(window, input, options);
      };
      delete window.pickerRequest;
    `,
    type === "PickCollectionFile"
      ? { type, file: selection }
      : { type, path: selection },
  );
}

export async function openFile(
  app: WebdriverIO.Browser,
  file: CollectionFile | null,
) {
  if (!(await filesToolbar(app).isExisting())) await showFiles(app);
  await answerNextPicker("PickCollectionFile", file, app);
  await filesAction(app, "Open", "Open file…");
  await app.waitUntil(() =>
    app.execute<boolean, []>("return Boolean(window.pickerRequest)"),
  );
}

export async function pick(
  choice: Choice,
  path: string | null,
  session: WebdriverIO.Browser = browser,
) {
  if (choice === "File")
    return openFile(session, path === null ? null : { kind: "Pgn", path });
  const main = () => session.$("main:not([hidden])");
  const inFolder =
    choice === "New" &&
    (await main()
      .$(
        'section[aria-label="Selection"] button[title="Create a PGN in this folder"]',
      )
      .isExisting());
  if (
    choice !== "Engine" &&
    !inFolder &&
    !(await filesToolbar(session).isExisting())
  )
    await showFiles(session);
  const requestType = choice === "Engine" ? "PickEnginePath" : "PickPgnPath";
  await answerNextPicker(requestType, path, session);
  if (choice === "Engine") {
    const add = main().$("aria/Add engine…");
    await expect(add).toBeDisplayed();
    // The control ignores a click until the page has its list of engines.
    await expect(add).toBeEnabled();
    const inventory = await main()
      .$('section[aria-label="Engines"]')
      .isExisting();
    await add.click();
    if (inventory)
      await session.$("dialog:modal").$("aria/Use in current folder…").click();
  } else if (inFolder) {
    await main().$("aria/New PGN…").click();
  } else {
    if (choice === "New") await filesAction(session, "New", "New PGN…");
    else await filesAction(session, "Open", "Open folder…");
  }
  await session.waitUntil(async () =>
    Boolean(await session.execute("return window.pickerRequest")),
  );
  if (choice === "Engine") return;
  expect(await session.execute("return window.pickerRequest.choice")).toBe(
    choice,
  );
  return session.execute("return window.pickerRequest.folder");
}

export async function startImport(
  app: WebdriverIO.Browser,
  source: string | CollectionFile | null,
  destination: string | null,
) {
  // Archive imports can open the destination dialog immediately.
  if (source !== null)
    await answerNextPicker("PickNewDatabasePath", destination, app);
  const file: CollectionFile | null =
    typeof source === "string" ? { kind: "Pgn", path: source } : source;
  await openFile(app, file);
  if (file?.kind === "Pgn") {
    await expect(documentTab(app, file.path)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const convert = app
      .$("main:not([hidden])")
      .$("button=Convert to database…");
    await expect(convert).toBeEnabled();
    await convert.click();
  }
  const lastPicker =
    source === null ? "PickCollectionFile" : "PickNewDatabasePath";
  await app.waitUntil(() =>
    app.execute<boolean, [string]>(
      "return window.pickerRequest?.type === arguments[0]",
      lastPicker,
    ),
  );
}

export async function importPgn(
  app: WebdriverIO.Browser,
  source: string | CollectionFile | null,
  destination: string | null,
) {
  await startImport(app, source, destination);
  if (source && destination) {
    await expect(documentTab(app, destination)).toHaveAttribute(
      "aria-selected",
      "true",
    );
  } else {
    await expectFilePickerReady(app);
  }
}
