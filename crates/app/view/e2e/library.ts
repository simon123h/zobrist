import { basename } from "node:path";
import { expect } from "@wdio/globals";

export function filesToolbar(app: WebdriverIO.Browser) {
  return app.$('main:not([hidden]) [role="toolbar"][aria-label="Files"]');
}

export async function expectFilePickerReady(app: WebdriverIO.Browser) {
  const toolbar = filesToolbar(app);
  const open = toolbar.$("button=Open");
  await open.click();
  await expect(
    toolbar.$('[role="menuitem"][aria-label="Open file…"]'),
  ).toBeEnabled();
  await open.click();
  await expect(open).toHaveAttribute("aria-expanded", "false");
}

export async function filesAction(
  app: WebdriverIO.Browser,
  menu: "Open" | "New",
  name: string,
) {
  const toolbar = filesToolbar(app);
  await toolbar.$(`button=${menu}`).click();
  const action = toolbar.$(`[role="menuitem"][aria-label="${name}"]`);
  await expect(action).toBeEnabled();
  await action.click();
}

/** Opens the Import page of Files at one of its places. */
export async function showImport(
  app: WebdriverIO.Browser,
  place: "Lichess" | "PGN file",
) {
  await showFiles(app);
  const button = filesToolbar(app).$("button=Import");
  if ((await button.getAttribute("aria-pressed")) !== "true")
    await button.click();
  const places = app.$('main:not([hidden]) ul[aria-label="Import from"]');
  await places.$(`button*=${place}`).click();
  if (place === "Lichess")
    await app.$("main:not([hidden])").$("button=Studies").click();
  await expect(places.$('[aria-current="true"]')).toHaveText(
    expect.stringContaining(place),
  );
}

/** Opens the import of the player's own games the way My games leads to it. */
export async function showGamesImport(
  app: WebdriverIO.Browser,
  place: "Lichess" | "Chess.com",
) {
  await app.$("nav").$("aria/My games").click();
  const toolbar = app.$(
    'main:not([hidden]) [role="toolbar"][aria-label="My games"]',
  );
  await toolbar.$("button=Import").click();
  await toolbar
    .$(`[role="menuitem"][aria-label="Import from ${place}"]`)
    .click();
  const panel = app.$(
    `main:not([hidden]) section[aria-label="Import from ${place}"]`,
  );
  await expect(panel).toBeDisplayed();
  return panel;
}

export async function showRecent(app: WebdriverIO.Browser) {
  const recent = app.$('main:not([hidden]) section[aria-label="Recent files"]');
  if (!(await recent.isDisplayed()))
    await filesAction(app, "Open", "Recent files & boards");
  await expect(recent).toBeDisplayed();
}

export function documentTab(app: WebdriverIO.Browser, path: string) {
  return app.$(`header button[role="tab"][title=${JSON.stringify(path)}]`);
}

export async function showFiles(app: WebdriverIO.Browser) {
  const files = app.$('header [role="tab"][aria-label="Files"]');
  if (await files.isExisting()) await files.click();
  else await app.$("nav").$("aria/Files").click();
  await expect(files).toHaveAttribute("aria-selected", "true");
  await expect(app.$("main:not([hidden]) h1")).toHaveText("Files");
  const importing = filesToolbar(app).$('button[aria-pressed="true"]');
  if (await importing.isExisting()) await importing.click();
}

/** Only the list has a heading with a number for each use. */
export async function listCollections(app: WebdriverIO.Browser) {
  await allCollections(app);
  await app.$("main:not([hidden])").$("aria/List").click();
}

export async function allCollections(app: WebdriverIO.Browser) {
  await showFiles(app);
  const main = app.$("main:not([hidden])");
  await expect(main.$('section[aria-label="Databases"] h2')).toBeDisplayed();
  await expect(main.$('section[aria-label="Selected database"]')).not.toExist();
  await expectCollectionsReady(app);
}

/** The page reads its list again each time it comes up, and until then its buttons take no click. */
export async function expectCollectionsReady(app: WebdriverIO.Browser) {
  const collections = app.$(
    'main:not([hidden]) section[aria-label="Databases"]',
  );
  await expect(collections).toBeDisplayed();
  await expect(collections.$("button:disabled")).not.toExist();
}

export async function expectSelectedCollection(
  app: WebdriverIO.Browser,
  path: string,
) {
  await expect(documentTab(app, path)).toHaveAttribute("aria-selected", "true");
  const main = app.$("main:not([hidden])");
  const details = main.$('section[aria-label="Selected database"]');
  await expect(details.$("h2 button")).toHaveText(basename(path));
  await expect(details.$("h2 button")).toHaveAttribute("title", path);
  await expect(main.$('section[aria-label="Databases"]')).not.toExist();
}

/** Opens Use as in the menu of a database in Files. The choices stay open until `closeUses`. */
export async function openUses(app: WebdriverIO.Browser, file: string) {
  await app.$(`aria/Manage ${file}`).click();
  await app.$('[role="menu"]').$("aria/Use as").click();
  return app.$('[role="menu"][aria-label="Use as"]');
}

export async function closeUses(app: WebdriverIO.Browser) {
  // The first press closes the choices and the second the menu.
  await app.keys("Escape");
  await app.keys("Escape");
  await expect(app.$('[role="menu"]')).not.toExist();
}

/** Uses a database in Files for one thing and for nothing else. */
export async function useOnlyAs(
  app: WebdriverIO.Browser,
  file: string,
  use: string,
) {
  const choices = await openUses(app, file);
  for (const name of ["General", use]) {
    const choice = choices.$(`aria/${name}`);
    if ((await choice.getAttribute("aria-checked")) !== "true")
      await choice.click();
    await expect(choice).toHaveAttribute("aria-checked", "true");
  }
  await closeUses(app);
}
