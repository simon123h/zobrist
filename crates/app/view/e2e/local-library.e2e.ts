import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { visitPage } from "./desktop-session";
import { nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";

describe("local library", () => {
  it("adds missing references once and imports only the confirmed connection", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-library-"));
    const legacy = "io.github.echo8134.zobrist";
    const nightly = `${legacy}.nightly`;
    const profile = (name: string) => join(work, "data", name);
    const grant = (name: string) => join(profile(name), "accounts.json");
    const catalog = (name: string) => join(profile(name), "databases.json");
    const preview = `${nightly}.lichess-filters`;
    const files = Array.from({ length: 26 }, (_, index) =>
      join(work, `Game-${index}.zobrist`),
    );
    try {
      for (const name of [legacy, nightly, preview])
        mkdirSync(profile(name), { recursive: true });
      writeFileSync(catalog(nightly), JSON.stringify(files.slice(0, 24)));
      writeFileSync(catalog(legacy), JSON.stringify(files.slice(24)));
      writeFileSync(
        grant(preview),
        JSON.stringify({
          lichess: {
            id: "fixture",
            username: "Fixture",
            token: "fixture-only",
          },
        }),
      );
      await visitPage(work, "Settings", async (app) => {
        const page = app.$('main[data-section="Settings"]:not([hidden])');
        await page.$("button=Local library").click();
        const panel = app.$('[aria-label="Local library"]');
        await panel.$("summary").click();
        await panel.$("button=Find profiles").click();
        const source = panel.$("select");
        const chooseProfile = async (name: string) => {
          await source.waitForDisplayed();
          await expect(source.$(`option=${name}`)).toExist();
          // The native select popup is outside the embedded web view.
          await app.execute(
            `const select = arguments[0];
             select.value = arguments[1];
             select.dispatchEvent(new Event("change", { bubbles: true }));`,
            await source.getElement(),
            name,
          );
          await expect(source).toHaveValue(name);
        };
        await chooseProfile(legacy);
        await panel.$("button=Import references").click();
        await expect(panel).toHaveText(
          expect.stringContaining("References added · 2"),
        );
        await panel.$("button=Import references").click();
        await expect(panel).toHaveText(
          expect.stringContaining("References added · 0"),
        );
        expect(JSON.parse(readFileSync(catalog(nightly), "utf8"))).toEqual(
          [...files].sort(),
        );
        await chooseProfile(preview);
        await panel.$("button=Review Lichess connection").click();
        await panel.$("button=Cancel").click();
        expect(existsSync(grant(nightly))).toBe(false);
        await panel.$("button=Review Lichess connection").click();
        await expect(panel).toHaveText(expect.stringContaining("Fixture"));
        const user = await app.$("nav").$("aria/User").getElement();
        const points = String(
          await app.execute(
            `
          const r = arguments[0].getBoundingClientRect();
          return [screenX+r.x+r.width/2,screenY+r.y+r.height/2,screenX+innerWidth*0.8,screenY+innerHeight/2].map(Math.floor).join(" ");
        `,
            user,
          ),
        ).split(" ");
        try {
          nativePointer(
            "move",
            ...points.slice(0, 2),
            "press",
            "1",
            "move",
            ...points.slice(2),
          );
          await expect(app.$("div=Place on right")).toBeDisplayed();
        } finally {
          nativePointer("release", "1");
        }
        const adjacent = app.$('main[data-section="User"]:not([hidden])');
        await expect(adjacent.$("button=Connect")).toBeEnabled();
        // Beside User the pane is narrow, so the categories stand above their controls.
        await page.$("button=Keyboard shortcuts").click();
        await expect(page.$("kbd=F2")).toBeDisplayed();
        await expect(panel).not.toBeDisplayed();
        expect(
          await app.execute(
            `
          const page = arguments[0];
          const { left, right } = page.getBoundingClientRect();
          const list = page.querySelector("ul[aria-label=Categories]");
          const shown = list.parentElement.querySelector(":scope > div:not([hidden])");
          return [
            list.getBoundingClientRect().bottom <= shown.getBoundingClientRect().top,
            page.scrollWidth <= page.clientWidth,
            ...[...list.querySelectorAll("button")].map((button) => {
              const place = button.getBoundingClientRect();
              return place.width > 0 && place.left >= left && place.right <= right;
            }),
          ];
        `,
            await page.getElement(),
          ),
        ).toEqual([true, true, true, true, true, true, true, true, true]);
        await page.$("button=Local library").click();
        await expect(source).toHaveValue(preview);
        await expect(panel).toHaveText(expect.stringContaining("Fixture"));
        await panel.$("button=Import connection").click();
        await expect(panel).toHaveText(
          expect.stringContaining("Connection imported."),
        );
        await expect(adjacent).toHaveText(
          expect.stringContaining("Connected as Fixture"),
        );
      });
      await visitPage(work, "User", async (app) => {
        await expect(
          app.$('section[aria-labelledby="chess-accounts"]'),
        ).toHaveText(expect.stringContaining("Connected as Fixture"));
      });
      expect(existsSync(grant(preview))).toBe(true);
    } finally {
      removeFolder(work);
    }
  });

  it("shows the chosen folder under File locations and keeps Profile import apart", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-locations-"));
    const folder = join(work, "Chess files");
    const profile = join(work, "data", "io.github.echo8134.zobrist.nightly");
    const saved = join(profile, "library-folder.json");
    try {
      mkdirSync(folder);
      mkdirSync(profile, { recursive: true });
      writeFileSync(saved, JSON.stringify(folder));
      await visitPage(work, "Settings", async (app) => {
        await app
          .$('main[data-section="Settings"]:not([hidden])')
          .$("button=Local library")
          .click();
        const group = (name: string) =>
          app.$(
            `//section[@aria-label="Local library"]/fieldset[legend="${name}"]`,
          );
        const locations = group("File locations");
        const profiles = group("Profile import");
        expect(await locations.getComputedLabel()).toBe("File locations");
        expect(await profiles.getComputedLabel()).toBe("Profile import");
        await expect(locations).toHaveText(expect.stringContaining(folder));
        for (const name of [
          "Choose folder…",
          "Open folder",
          "Use default",
          "Games",
        ]) {
          await expect(locations.$(`button=${name}`)).toBeDisplayed();
          await expect(profiles.$(`button=${name}`)).not.toExist();
        }
        await expect(locations.$("summary")).not.toExist();
        const find = profiles.$("button=Find profiles");
        await expect(find).not.toBeDisplayed();
        await profiles.$("summary=Import from a previous profile").click();
        await expect(find).toBeDisplayed();

        // A test build has no Documents folder, so without a choice no path is known.
        await locations.$("button=Use default").click();
        await expect(locations).toHaveText(
          expect.stringContaining("Choose a folder for new files"),
        );
        await expect(locations).not.toHaveText(expect.stringContaining(folder));
        for (const name of ["Open folder", "Use default", "Games"])
          await expect(locations.$(`button=${name}`)).not.toExist();
        await expect(locations.$("button=Choose folder…")).toBeEnabled();
        await expect(find).toBeDisplayed();
        expect(JSON.parse(readFileSync(saved, "utf8"))).toBe(null);
      });
    } finally {
      removeFolder(work);
    }
  });

  it("shows where the app keeps its data and opens that folder", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-app-data-"));
    const profile = join(work, "data", "io.github.echo8134.zobrist.nightly");
    const missing = join(work, "Disconnected");
    const opened = join(work, "opened");
    const { PATH } = process.env;
    try {
      mkdirSync(profile, { recursive: true });
      writeFileSync(
        join(profile, "library-folder.json"),
        JSON.stringify(missing),
      );
      writeFileSync(opened, "");
      writeFileSync(
        join(work, "xdg-open"),
        '#!/bin/sh\nprintf "%s\\n" "$@" >> "$OPENED"\n',
        { mode: 0o700 },
      );
      await visitPage(
        work,
        "Settings",
        async (app) => {
          await app
            .$('main[data-section="Settings"]:not([hidden])')
            .$("button=Local library")
            .click();
          const panel = app.$('[aria-label="Local library"]');
          await expect(panel.$('[role="alert"]')).toHaveText(
            "Library folder unavailable. Reconnect it or choose a folder in Settings.",
          );
          const data = panel.$('./fieldset[legend="App data"]');
          await expect(data).toHaveText(expect.stringContaining(profile));
          expect(existsSync(join(profile, "app.lock"))).toBe(true);
          await data.$("button=Open data folder").click();
          await app.waitUntil(
            () => readFileSync(opened, "utf8") === `${profile}\n`,
          );
          expect(existsSync(missing)).toBe(false);
        },
        { PATH: `${work}:${PATH}`, OPENED: opened },
      );
    } finally {
      removeFolder(work);
    }
  });
});
