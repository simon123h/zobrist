import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@wdio/globals";
import { visitPage } from "./desktop-session";
import { answerNextPicker } from "./file-picker";
import { exportOrigin, exportPaths, replyWith, signInAs } from "./game-export";
import { expectSelectedCollection, showFiles, showImport } from "./library";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { choose } from "./tiles";

const pictures = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const identifier = "io.github.echo8134.zobrist.nightly";
const fixtureToken = "fixture-only-grant";
const env = () => ({ ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port });
const directory = (work: string) => join(work, "data", identifier);
const addresses = (work: string) => join(directory(work), "browser-addresses");

async function openBrowser(
  app: WebdriverIO.Browser,
  work: string,
  button = "Connect",
) {
  const file = addresses(work);
  const previous = existsSync(file) ? readFileSync(file, "utf8") : "";
  const connect = app.$(`button=${button}`);
  await expect(connect).toBeEnabled();
  await connect.click();
  await expect(app.$("main:not([hidden])")).toHaveText(
    expect.stringContaining("Waiting for Lichess in your browser"),
  );
  await app.waitUntil(
    () => existsSync(file) && readFileSync(file, "utf8") !== previous,
  );
  const added = readFileSync(file, "utf8")
    .slice(previous.length)
    .trimEnd()
    .split("\n");
  expect(added).toHaveLength(1);
  return new URL(added[0] ?? "");
}

async function capture(app: WebdriverIO.Browser, file: string) {
  const image = await app.saveScreenshot(join(pictures, file));
  expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([1280, 800]);
}

describe("connecting a Lichess account", () => {
  let work: string;
  beforeEach(async () => {
    mkdirSync(pictures, { recursive: true });
    work = mkdtempSync(join(pictures, "connect-"));
    await fetch(new URL("/account-requests", exportOrigin()), {
      method: "PUT",
      body: "204",
    });
  });
  afterEach(() => removeFolder(work));

  it("uses the browser and PKCE, remembers the account and withdraws access", async () => {
    const records = async () =>
      (await fetch(new URL("/account-requests", exportOrigin()))).json();
    const accounts = join(directory(work), "accounts.json");
    let challenge = "";
    let redirect = "";
    await visitPage(
      work,
      "User",
      async (app) => {
        await app.setWindowSize(1280, 800);
        await expect(app.$("h2=Connected accounts")).toBeDisplayed();
        const providers = app.$('section[aria-labelledby="chess-accounts"]');
        // Lichess names the player itself, so no name is typed here.
        await expect(providers.$("button=Connect")).toBeDisplayed();
        await expect(providers.$$("input")).toBeElementsArrayOfSize(0);
        expect(
          await providers.$$("button").map((button) => button.getText()),
        ).toEqual(["Connect"]);
        await capture(app, "user-connected-accounts.png");
        await app.execute(`
        const fetch = window.fetch;
        const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
        window.accountAnswers = [];
        window.fetch = async (...args) => {
          const response = await fetch(...args);
          if (String(args[0]) === endpoint) window.accountAnswers.push(await response.clone().text());
          return response;
        };
      `);
        const url = await openBrowser(app, work);
        const second = await app.execute(
          'return window.__TAURI_INTERNALS__.invoke("answer", {request:{type:"LichessAccount",action:"Connect"}})',
        );
        expect(second).toEqual({
          type: "LichessAccount",
          row: { state: "Waiting" },
        });
        expect(
          readFileSync(addresses(work), "utf8").trimEnd().split("\n"),
        ).toHaveLength(1);
        expect(url.origin).toBe(exportOrigin().origin);
        expect(url.pathname).toBe("/oauth");
        const state = url.searchParams.get("state") ?? "";
        challenge = url.searchParams.get("code_challenge") ?? "";
        redirect = url.searchParams.get("redirect_uri") ?? "";
        expect(state).toMatch(/^[\w-]+$/);
        expect(challenge).toMatch(/^[\w-]{43}$/);
        expect(Object.fromEntries(url.searchParams)).toEqual({
          response_type: "code",
          scope: "study:read",
          client_id: identifier,
          code_challenge_method: "S256",
          code_challenge: challenge,
          state,
          redirect_uri: redirect,
        });
        expect(redirect).toMatch(
          /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/,
        );
        const reply = await fetch(
          `${redirect}?code=fixture-code&state=${state}`,
        );
        const page = await reply.text();
        expect(page).toContain("Connected. You can close this tab.");
        expect(page.includes(state) || page.includes("fixture-code")).toBe(
          false,
        );
        await expect(
          app.$('section[aria-labelledby="chess-accounts"]'),
        ).toHaveText(expect.stringContaining("Connected as RookExample"));
        const answers: unknown = await app.execute(
          "return JSON.stringify(window.accountAnswers)",
        );
        if (typeof answers !== "string")
          throw new Error("Missing IPC answers.");
        expect(answers.includes("RookExample")).toBe(true);
        expect(answers.includes(fixtureToken)).toBe(false);
        await capture(app, "user-lichess-connected.png");
      },
      env(),
    );
    const requests = await records();
    if (
      !Array.isArray(requests) ||
      typeof requests[0]?.fields?.code_verifier !== "string"
    ) {
      throw new Error("The token request must include the verifier.");
    }
    const verifier: string = requests[0].fields.code_verifier;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      challenge,
    );
    const exchange = {
      method: "POST",
      path: "/api/token",
      bearer: null,
      fields: {
        grant_type: "authorization_code",
        code: "fixture-code",
        code_verifier: verifier,
        redirect_uri: redirect,
        client_id: identifier,
      },
    };
    const account = {
      method: "GET",
      path: "/api/account",
      bearer: `Bearer ${fixtureToken}`,
    };
    const revoke = {
      method: "DELETE",
      path: "/api/token",
      bearer: `Bearer ${fixtureToken}`,
    };
    expect(isDeepStrictEqual(requests, [exchange, account])).toBe(true);
    expect(
      isDeepStrictEqual(JSON.parse(readFileSync(accounts, "utf8")), {
        lichess: {
          id: "rookexample",
          username: "RookExample",
          token: fixtureToken,
          studyRead: true,
        },
      }),
    ).toBe(true);
    expect(statSync(accounts).mode & 0o777).toBe(0o600);
    await visitPage(
      work,
      "User",
      async (app) => {
        const row = app.$('section[aria-labelledby="chess-accounts"]');
        await expect(row).toHaveText(
          expect.stringContaining("Connected as RookExample"),
        );
        expect(isDeepStrictEqual(await records(), [exchange, account])).toBe(
          true,
        );
        await app.$("button=Disconnect").click();
        await expect(app.$("button=Connect")).toBeDisplayed();
      },
      env(),
    );
    expect(
      isDeepStrictEqual(await records(), [exchange, account, revoke]),
    ).toBe(true);
    expect(readFileSync(accounts, "utf8").includes(fixtureToken)).toBe(false);
    await visitPage(
      work,
      "User",
      async (app) => {
        await expect(app.$("button=Connect")).toBeDisplayed();
      },
      env(),
    );
  });

  it("signs in from the tile of the opening explorer and shows the moves at once", async () => {
    await replyWith(404);
    await visitPage(
      work,
      "Files",
      async (app) => {
        await app.setWindowSize(1280, 800);
        await app.$("header").$("aria/New board").click();
        await choose("Cloud options", "Lichess Masters", app);
        const pane = app.$(
          'main:not([hidden]) section[aria-label="Lichess Masters"]',
        );
        const signIn = pane.$("button=Sign in with Lichess");
        await expect(signIn).toBeDisplayed();
        await expect(pane.$("button=Retry")).not.toExist();

        await openBrowser(app, work, "Sign in with Lichess");
        await pane.$("button=Cancel").click();
        await expect(signIn).toBeEnabled();

        const url = await openBrowser(app, work, "Sign in with Lichess");
        expect(await exportPaths()).toEqual([]);
        await fetch(
          `${url.searchParams.get("redirect_uri")}?code=fixture-code&state=${url.searchParams.get("state")}`,
        );
        await expect(pane.$('button[aria-label="Play e4"]')).toBeDisplayed();
        expect(await exportPaths()).toHaveLength(1);
        await app.$("nav").$("aria/User").click();
        await expect(
          app.$('main:not([hidden]) section[aria-labelledby="chess-accounts"]'),
        ).toHaveText(expect.stringContaining("Connected as RookExample"));
      },
      env(),
    );
  });

  it("leads from the explorer to User when Lichess refuses the saved connection", async () => {
    await replyWith(404);
    mkdirSync(directory(work), { recursive: true });
    writeFileSync(
      join(directory(work), "accounts.json"),
      '{"lichess":{"id":"rookexample","username":"RookExample","token":"withdrawn"}}',
    );
    await visitPage(
      work,
      "Files",
      async (app) => {
        await app.setWindowSize(1280, 800);
        await app.$("header").$("aria/New board").click();
        await choose("Cloud options", "Lichess Masters", app);
        const pane = app.$(
          'main:not([hidden]) section[aria-label="Lichess Masters"]',
        );
        // The driver's own click focuses the button afterwards, which brings the board back.
        await nativeClick(app, pane.$("button=Open User"));
        await app.$("main:not([hidden])").$("button=Disconnect").click();
        const url = await openBrowser(app, work);
        await fetch(
          `${url.searchParams.get("redirect_uri")}?code=fixture-code&state=${url.searchParams.get("state")}`,
        );
        await app.$("header [data-board-tab]").click();
        await expect(pane.$('button[aria-label="Play e4"]')).toBeDisplayed();
      },
      env(),
    );
  });

  it("imports a study on request and keeps its chapters after disconnect", async () => {
    // Without a library folder a test build saves beside its own data.
    const saved = join(directory(work), "Databases", "My blitz games.zobrist");
    const studies = 'section[aria-label="My Lichess Studies"]';
    const list = "/api/study/by/RookExample";
    await replyWith(
      200,
      `[Event "Practice"]
[StudyName "My blitz games"]
[ChapterName "First"]
[ChapterURL "https://lichess.org/study/Study002/Chapter1"]
[White "Ada"]
[Black "Ben"]
[Result "*"]

1. e4 { Center } e5 (1... c5) *

[Event "Practice"]
[StudyName "My blitz games"]
[ChapterName "Second"]
[ChapterURL "https://lichess.org/study/Study002/Chapter2"]
[White "Cara"]
[Black "Dan"]
[Result "*"]

1. d4 d5 *`,
    );
    await visitPage(
      work,
      "User",
      async (app) => {
        const url = await openBrowser(app, work);
        await showImport(app, "Lichess");
        await expect(app.$(studies)).toHaveText(
          expect.stringContaining("Connect your Lichess account in User"),
        );
        await fetch(
          `${url.searchParams.get("redirect_uri")}?code=fixture-code&state=${url.searchParams.get("state")}`,
        );
        const group = app.$(studies);
        const choose = group.$('button[aria-label="Import My blitz games"]');
        await expect(choose).toBeEnabled();
        await expect(group).toHaveText(expect.stringContaining("Endgames"));
        await answerNextPicker("PickNewDatabasePath", null, app);
        await group
          .$('button[aria-label="Choose a place for My blitz games"]')
          .click();
        await app.waitUntil(() =>
          app.execute<boolean, []>("return Boolean(window.pickerRequest)"),
        );
        expect(await exportPaths()).toEqual([list]);
        await expect(choose).toBeEnabled();
        await choose.click();
        await expect(group.$("bdi")).toHaveText(saved);
        await expect(group).toHaveText(
          expect.stringContaining("Imported 2 games from “My blitz games”."),
        );
        // The study is in the library now, and no other one is.
        await expect(group).toHaveText(
          expect.stringContaining("In your library"),
        );
        await expect(choose).not.toExist();
        await expect(
          group.$('button[aria-label="Import My blitz games again"]'),
        ).toBeEnabled();
        await expect(
          group.$$('button[aria-label^="Open "]'),
        ).toBeElementsArrayOfSize(1);
        await group.$('button[aria-label="Open My blitz games"]').click();
        await expectSelectedCollection(app, saved);
        const main = app.$("main:not([hidden])");
        await expect(main.$("td=Ada")).toBeDisplayed();
        await expect(main.$("td=Cara")).toBeDisplayed();
        await expect(main.$("section > [role=status]")).not.toExist();
        await app.$("nav").$("aria/User").click();
        await app.execute(
          'arguments[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));',
          await app.$("nav").$("aria/User").getElement(),
        );
        const users = app.$$('header [role="tab"][aria-label="User"]');
        await expect(users).toBeElementsArrayOfSize(2);
        const [first, second] = await users;
        if (!first || !second) throw new Error("Missing User tab");
        await second.click();
        await expect(
          app.$('main:not([hidden]) section[aria-labelledby="chess-accounts"]'),
        ).toHaveText(expect.stringContaining("Connected as RookExample"));
        await first.click();
        await app.$("main:not([hidden])").$("button=Disconnect").click();
        await expect(
          app.$("main:not([hidden])").$("button=Connect"),
        ).toBeDisplayed();
        await second.click();
        await expect(
          app.$("main:not([hidden])").$("button=Connect"),
        ).toBeDisplayed();
        await showFiles(app);
        await expect(app.$('section[aria-label="General"]')).toHaveText(
          expect.stringContaining("My blitz games"),
        );
        await showImport(app, "Lichess");
        await expect(app.$(studies).$("button=Open User")).toBeDisplayed();
        expect(await exportPaths()).toEqual([
          list,
          "/api/study/Study002.pgn?orientation=true",
        ]);
      },
      env(),
    );
  });

  it("finds any of 200 studies by title and imports it without listing them again", async () => {
    const destination = join(work, "Puzzles.zobrist");
    const list = "/api/study/by/BishopExample";
    await replyWith(
      200,
      `[Event "Practice"]
[StudyName "Zwischenzug puzzles"]
[ChapterName "First"]
[White "Eve"]
[Black "Finn"]
[Result "*"]

1. e4 e5 *`,
    );
    await signInAs("BishopExample");
    try {
      await visitPage(
        work,
        "User",
        async (app) => {
          await app.setWindowSize(1280, 800);
          const url = await openBrowser(app, work);
          await fetch(
            `${url.searchParams.get("redirect_uri")}?code=fixture-code&state=${url.searchParams.get("state")}`,
          );
          await expect(
            app.$('section[aria-labelledby="chess-accounts"]'),
          ).toHaveText(expect.stringContaining("Connected as BishopExample"));
          await showImport(app, "Lichess");
          const main = app.$("main:not([hidden])");
          const group = main.$('section[aria-label="My Lichess Studies"]');
          const imports = () =>
            group
              .$$('button[aria-label^="Import "]')
              .map((button) => button.getAttribute("aria-label"));
          const count = group.$("h2 span");
          const title = group.$('input[aria-label="Search Lichess studies"]');
          const last = group.$(
            'button[aria-label="Import Zwischenzug puzzles"]',
          );
          await expect(count).toHaveText("200");
          expect(await imports()).toHaveLength(200);
          await expect(last).not.toBeDisplayed({ withinViewport: true });
          await last.scrollIntoView();
          await expect(last).toBeDisplayed({ withinViewport: true });
          // The search stays in reach above a long list.
          await expect(title).toBeDisplayed({ withinViewport: true });

          await title.setValue("ROOK endings");
          await expect(count).toHaveText("2");
          expect(await imports()).toEqual([
            "Import Rook endings (Shelf010)",
            "Import Rook endings (Shelf011)",
          ]);
          await title.setValue("Najdorf");
          await expect(count).toHaveText("0");
          await expect(group).toHaveText(
            expect.stringContaining("No matching studies."),
          );
          expect(await imports()).toEqual([]);

          await title.clearValue();
          await expect(count).toHaveText("200");
          expect(await imports()).toHaveLength(200);

          await app.setWindowSize(420, 720);
          const refresh = group.$("aria/Refresh Lichess studies");
          await expect(title).toBeDisplayed();
          await expect(refresh).toBeDisplayed();
          const titleLeft = await title.getLocation("x");
          const titleRight = titleLeft + (await title.getSize("width"));
          const refreshLeft = await refresh.getLocation("x");
          expect(await title.getSize("width")).toBeGreaterThanOrEqual(60);
          expect(titleRight).toBeLessThanOrEqual(refreshLeft);
          expect(
            refreshLeft + (await refresh.getSize("width")),
          ).toBeLessThanOrEqual(
            (await group.getLocation("x")) + (await group.getSize("width")),
          );

          await title.setValue("zWISCHENZUG");
          const choose = group.$(
            'button[aria-label="Choose a place for Zwischenzug puzzles"]',
          );
          await expect(count).toHaveText("1");
          expect(await imports()).toEqual(["Import Zwischenzug puzzles"]);
          expect(await exportPaths()).toEqual([list]);
          await answerNextPicker("PickNewDatabasePath", destination, app);
          await choose.click();
          await expect(group.$("bdi")).toHaveText(destination);
          await group.$("button=Open database").click();
          await expectSelectedCollection(app, destination);
          expect(await app.execute("return window.pickerRequest")).toEqual({
            type: "PickNewDatabasePath",
            name: "Zwischenzug puzzles",
          });
          const collection = app.$("main:not([hidden])");
          await expect(collection.$("td=Eve")).toBeDisplayed();
          expect(await exportPaths()).toEqual([
            list,
            "/api/study/Shelf200.pgn?orientation=true",
          ]);
        },
        env(),
      );
    } finally {
      await signInAs("RookExample");
    }
  });

  it("shows a failed Disconnect beside the account that is still connected", async () => {
    await visitPage(
      work,
      "User",
      async (app) => {
        const url = await openBrowser(app, work);
        await fetch(
          `${url.searchParams.get("redirect_uri")}?code=fixture-code&state=${url.searchParams.get("state")}`,
        );
        const accounts = app.$('section[aria-labelledby="chess-accounts"]');
        mkdirSync(join(directory(work), "accounts.tmp"));
        await app.$("button=Disconnect").click();
        await expect(accounts).toHaveText(
          expect.stringContaining("Connected as RookExample"),
        );
        const alert = accounts.$('[role="alert"]');
        await expect(alert).toBeDisplayed();
        await expect(alert).toHaveText("Is a directory (os error 21)");
      },
      env(),
    );
  });

  it("finishes an accepted callback when Cancel arrives during exchange", async () => {
    await visitPage(
      work,
      "User",
      async (app) => {
        const url = await openBrowser(app, work);
        const hold = new URL("/hold-exchange", exportOrigin());
        await fetch(hold, { method: "PUT", body: "hold" });
        const callback = fetch(
          `${url.searchParams.get("redirect_uri")}?code=fixture-code&state=${url.searchParams.get("state")}`,
        );
        try {
          await app.waitUntil(async () => {
            const records = await (
              await fetch(new URL("/account-requests", exportOrigin()))
            ).json();
            return Array.isArray(records) && records.length === 1;
          });
          await app.execute(
            `window.__TAURI_INTERNALS__.invoke("answer", {request:{type:"LichessAccount",action:"Cancel"}}).then(row => {window.cancelAnswer = row;});`,
          );
          await app.waitUntil(
            () =>
              app.execute<boolean, []>("return Boolean(window.cancelAnswer)"),
            { timeout: 2000 },
          );
          expect(await app.execute("return window.cancelAnswer")).toEqual({
            type: "LichessAccount",
            row: { state: "Waiting" },
          });
        } finally {
          await fetch(hold, { method: "PUT", body: "release" });
        }
        expect(await (await callback).text()).toBe(
          "Connected. You can close this tab.",
        );
        await expect(
          app.$('section[aria-labelledby="chess-accounts"]'),
        ).toHaveText(expect.stringContaining("Connected as RookExample"));
      },
      env(),
    );
  });

  for (const [failure, accountStatus, withdrawal] of [
    ["Lichess rate limits the account request", "429", "204"],
    ["Lichess refuses the delete request", "503", "503"],
    ["the connection drops during the delete request", "503", "disconnect"],
  ] as const) {
    it(`shows how to withdraw access when ${failure}`, async () => {
      const records = new URL("/account-requests", exportOrigin());
      await fetch(records, {
        method: "PUT",
        headers: { "x-account-status": accountStatus },
        body: withdrawal,
      });
      await visitPage(
        work,
        "User",
        async (app) => {
          const url = await openBrowser(app, work);
          await fetch(
            `${url.searchParams.get("redirect_uri")}?code=fixture-code&state=${url.searchParams.get("state")}`,
          );
          const history = await (await fetch(records)).json();
          if (!Array.isArray(history))
            throw new Error("Missing fixture requests.");
          expect(history.map((record) => [record.method, record.path])).toEqual(
            [
              ["POST", "/api/token"],
              ["GET", "/api/account"],
              ...(accountStatus === "429" ? [] : [["DELETE", "/api/token"]]),
            ],
          );
          await expect(app.$('main [role="alert"]')).toHaveText(
            "Lichess did not connect the account. To withdraw the access, open Security in your Lichess account.",
          );
        },
        env(),
      );
    });
  }

  for (const [name, withdrawal] of [
    [
      "preserves a file damaged during authorization and withdraws the unsaved grant once",
      "503",
    ],
    [
      "explains how to withdraw the unsaved grant when the connection drops",
      "disconnect",
    ],
    [
      "explains how to withdraw the unsaved grant during a request pause",
      "paused",
    ],
    [
      "shows only the account list error after withdrawing the unsaved grant",
      "204",
    ],
  ] as const) {
    it(name, async () => {
      const records = new URL("/account-requests", exportOrigin());
      await fetch(records, {
        method: "PUT",
        body: withdrawal === "paused" ? "204" : withdrawal,
      });
      await visitPage(
        work,
        "User",
        async (app) => {
          const url = await openBrowser(app, work);
          const accounts = join(directory(work), "accounts.json");
          writeFileSync(accounts, "{damaged");
          await using lock =
            withdrawal === "paused"
              ? await open(join(directory(work), "accounts.lock"), "a")
              : null;
          if (lock) {
            // Hold the save until a game request has put the shared client into cooldown.
            execFileSync("flock", ["--exclusive", "--nonblock", "3"], {
              stdio: ["ignore", "ignore", "pipe", lock.fd],
            });
          }
          const callback = fetch(
            `${url.searchParams.get("redirect_uri")}?code=fixture-code&state=${url.searchParams.get("state")}`,
          );
          if (lock) {
            await app.waitUntil(async () => {
              const history = await (await fetch(records)).json();
              return (
                Array.isArray(history) &&
                history.at(-1)?.path === "/api/account"
              );
            });
            await replyWith(429);
            expect(
              await app.execute(
                'return window.__TAURI_INTERNALS__.invoke("answer", {request:{type:"OpenGameLink",link:"https://lichess.org/Ab12Cd34"}})',
              ),
            ).toEqual({
              type: "OpenGameLink",
              answer: {
                type: "Refused",
                reason: "Too many requests. Try again later.",
              },
            });
            await lock.close();
          }
          expect(await (await callback).text()).toBe(
            "Lichess did not connect the account.",
          );
          expect(readFileSync(accounts, "utf8")).toBe("{damaged");
          const history = await (await fetch(records)).json();
          if (!Array.isArray(history))
            throw new Error("Missing fixture requests.");
          expect(history.map((record) => [record.method, record.path])).toEqual(
            [
              ["POST", "/api/token"],
              ["GET", "/api/account"],
              ...(withdrawal === "paused" ? [] : [["DELETE", "/api/token"]]),
            ],
          );
          if (withdrawal !== "paused")
            expect(history[2]?.bearer === `Bearer ${fixtureToken}`).toBe(true);
          const storageError = `Could not read the account list at ${accounts}. Your PGN files and online accounts are untouched. Restore the list from a backup or move it aside, then reopen User.`;
          await expect(app.$('main [role="alert"]')).toHaveText(
            withdrawal === "204"
              ? storageError
              : `${storageError} To withdraw the access, open Security in your Lichess account.`,
          );
        },
        env(),
      );
    });
  }

  it("ignores an old name, declines a wrong state, cancels and forgets a grant even if withdrawal fails", async () => {
    mkdirSync(directory(work), { recursive: true });
    const accounts = join(directory(work), "accounts.json");
    writeFileSync(accounts, '{"lichessUsername":"OldName"}');
    chmodSync(accounts, 0o644);
    const staged = join(directory(work), "accounts.tmp");
    writeFileSync(staged, "leftover");
    chmodSync(staged, 0o644);
    await visitPage(
      work,
      "User",
      async (app) => {
        await expect(app.$("button=Connect")).toBeDisplayed();
        await expect(app.$("main:not([hidden])")).not.toHaveText(
          expect.stringContaining("OldName"),
        );
        const first = await openBrowser(app, work);
        const callback = first.searchParams.get("redirect_uri");
        const state = first.searchParams.get("state");
        expect(
          (await fetch(`${callback}?code=fixture-code&state=wrong`)).status,
        ).toBe(400);
        await expect(app.$("button=Cancel")).toBeDisplayed();
        await fetch(`${callback}?error=access_denied&state=${state}`);
        await expect(app.$("main:not([hidden])")).toHaveText(
          expect.stringContaining("Lichess did not connect the account."),
        );
        const second = await openBrowser(app, work);
        await app.$("button=Cancel").click();
        await expect(app.$("button=Connect")).toBeDisplayed();
        await expect(
          fetch(
            `${second.searchParams.get("redirect_uri")}?code=late&state=${second.searchParams.get("state")}`,
          ),
        ).rejects.toThrow();
        const control = new URL("/account-requests", exportOrigin());
        expect(await (await fetch(control)).json()).toEqual([]);
        await fetch(control, { method: "PUT", body: "503" });
        const third = await openBrowser(app, work);
        await fetch(
          `${third.searchParams.get("redirect_uri")}?code=fixture-code&state=${third.searchParams.get("state")}`,
        );
        await expect(
          app.$('section[aria-labelledby="chess-accounts"]'),
        ).toHaveText(expect.stringContaining("Connected as RookExample"));
        expect(readFileSync(accounts, "utf8").includes("lichessUsername")).toBe(
          false,
        );
        expect(statSync(accounts).mode & 0o777).toBe(0o600);
        expect(existsSync(staged)).toBe(false);
        await app.$("button=Disconnect").click();
        await expect(app.$("button=Connect")).toBeDisplayed();
        await expect(app.$("main:not([hidden])")).toHaveText(
          expect.stringContaining(
            "Removed from this device. To withdraw the access, open Security in your Lichess account.",
          ),
        );
      },
      env(),
    );
    expect(readFileSync(accounts, "utf8").includes(fixtureToken)).toBe(false);
  });
});
