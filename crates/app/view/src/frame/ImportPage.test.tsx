import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { ImportChoice } from "../component";
import { ImportPage } from "./ImportPage";
import type { Listed } from "./PageArea";

vi.mock("../ipc", () => ({ ask: vi.fn(), errorText: String }));

const page = (name: string, imports: object) =>
  ({ component: { name, imports }, app: {} }) as unknown as Listed;
const pages = [
  page("Databases", [
    { place: "Lichess", part: "Studies", view: () => <p>A study</p> },
    { place: "PGN file", part: "File", view: () => <p>Choose a file</p> },
  ]),
  page("My games", [
    { place: "Lichess", part: "Your games", view: () => <p>From and To</p> },
  ]),
  page("Engines", []),
];
const show = (chosen: ImportChoice) =>
  renderToStaticMarkup(
    <ImportPage active pages={pages} chosen={chosen} choose={vi.fn()} />,
  );

test("the Import page shows one part of one place and offers the others beside it", () => {
  const markup = show({ place: "Lichess", part: "Your games" });
  expect(markup).toMatch(/aria-current="true"[^>]*>.*?<span>Lichess</);
  expect(markup).toContain('aria-pressed="false">Studies</button>');
  expect(markup).toContain('aria-pressed="true">Your games</button>');
  expect(markup).toContain("<div><p>From and To</p></div>");
  // The others have not been looked at, so they ask for nothing yet.
  expect(markup).not.toContain("A study");
  expect(markup).not.toContain("Choose a file");
});

test("a place with one part has nothing to switch", () => {
  const markup = show({ place: "PGN file", part: "File" });
  expect(markup).toContain("<div><p>Choose a file</p></div>");
  expect(markup).not.toContain("aria-pressed");
});
