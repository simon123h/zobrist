import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { type Visit, withDesktopApp } from "./desktop-session";
import { nativeKey } from "./native-key";
import { temporaryFolder } from "./remove-folder";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const welcome = (app: WebdriverIO.Browser) =>
  app.$('//dialog[@open][.//h2[normalize-space(.)="Welcome to Zobrist"]]');

describe("the first start", () => {
  it("welcomes a new player until the tour ends, and never again", async () => {
    using work = temporaryFolder();
    const data = join(work.path, "data");
    const start = (visit: Visit) =>
      withDesktopApp(data, visit, {}, "close window", "new");
    mkdirSync(screenshots, { recursive: true });

    await start(async (app) => {
      await expect(welcome(app)).toBeDisplayed();
      await expect(welcome(app)).toHaveText(
        expect.stringContaining(
          "Your games, databases and engines work on this computer, also without internet.",
        ),
      );
      await app.saveScreenshot(join(screenshots, "welcome.png"));
      await welcome(app).$("button=Start the tour").click();
      await expect(app.$("h2=Files is where you start")).toBeDisplayed();
      for (let step = 1; step < 4; step += 1) nativeKey("right");
      await expect(app.$("h2=Play through a game")).toBeDisplayed();
      await expect(app.$("header [data-board-tab]")).toBeDisplayed();
    });

    // The player closed the app during the tour, and the sample game is gone.
    await start(async (app) => {
      await expect(welcome(app)).toBeDisplayed();
      await expect(app.$("header [data-board-tab]")).not.toExist();
      nativeKey("escape");
      await expect(app.$("dialog[open]")).not.toExist();
      await expect(app.$("main[data-files]:not([hidden])")).toBeDisplayed();
    });

    await start(async (app) => {
      // The answer about the welcome comes after the boards, so a board shows that it is there.
      await app.$("header").$("aria/New board").click();
      await expect(app.$("main[data-game]")).toBeDisplayed();
      await expect(app.$("dialog[open]")).not.toExist();
      await app.$('header button[aria-label="Application menu"]').click();
      await app.$('[role="menuitem"][aria-label="Guided tour"]').click();
      await expect(app.$("dialog[open]").$("h2")).toHaveText("Guided tour");
    });
  }).timeout(60_000);
});
