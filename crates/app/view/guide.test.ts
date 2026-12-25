import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { readGuide } from "./guide";
import questions from "./guide.questions.json";

const guide = readGuide(
  fileURLToPath(new URL("src/main.tsx", import.meta.url)),
);

/** What players ask, and the texts of the app that answer it. */
test.each(questions)(
  "the guide answers: $question",
  ({ part, screen, texts }) => {
    const found = guide
      .find(({ name }) => name === part)
      ?.screens.find(({ name }) => name === screen);
    expect(found?.texts).toEqual(expect.arrayContaining(texts));
  },
);

test("the guide says where a screen shows and leaves out other apps", () => {
  const screens = guide.flatMap(({ screens }) => screens);
  expect(
    screens.find(({ name }) => name === "Engine settings")?.within,
  ).toEqual(["Engines page"]);
  const texts = screens.flatMap(({ texts }) => texts);
  // The names of engines are values, which only exist once the app runs.
  expect(texts).toContain("[Settings for …]");
  // The web client and the phone have pages of their own.
  expect(texts).not.toContain("Phone");
  expect(guide.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["Board", "Files", "Databases", "Engines"]),
  );
});
