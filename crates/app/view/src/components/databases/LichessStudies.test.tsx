import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { PageApp } from "../../component";
import type { LichessStudy } from "../../generated/LichessStudy";
import type { LatestImport as Import } from "./DatabasesPage";
import { LatestImport } from "./LatestImport";
import { LichessStudies, StudyList } from "./LichessStudies";

// Static rendering runs no effects or events, so the account, the loaded list,
// the typed title and the latest import arrive as initial state.
const shown = vi.hoisted(() => ({
  answers: [] as unknown[],
  title: "",
  latest: null as unknown,
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) =>
      react.useState(
        initial === undefined || (initial as { kind?: string })?.kind
          ? shown.answers.shift()
          : initial === ""
            ? shown.title
            : initial,
      ),
  };
});
vi.mock("./DatabasesPage", () => ({
  useDatabases: () => ({ activity: "Ready", latest: shown.latest }),
  importGames: vi.fn(),
  openCollection: vi.fn(),
}));

const app = {} as PageApp;

function training(count: number, names: Record<number, string> = {}) {
  return Array.from({ length: count }, (_, index): LichessStudy => {
    const row = index + 1;
    return {
      name: names[row] ?? `Training ${row}`,
      id: `Study${String(row).padStart(3, "0")}`,
    };
  });
}

function openStudies(studies: LichessStudy[], title = "") {
  shown.answers = [{ name: "RookExample" }, { kind: "Ready", studies }];
  shown.title = title;
  const markup = renderToStaticMarkup(<LichessStudies app={app} active />);
  return {
    markup,
    imports: [...markup.matchAll(/aria-label="Import ([^"]*)"/g)].map(
      ([, label]) => label,
    ),
    count: markup.match(/<span>(\d+)<\/span><\/h2>/)?.[1],
  };
}

test("only studies with the same title need an ID to distinguish their import buttons", () => {
  const markup = renderToStaticMarkup(
    <StudyList
      studies={[
        { name: "Rook endings", id: "Study001" },
        { name: "White", id: "Study002" },
        { name: "Rook endings", id: "Study003" },
      ]}
      library={{}}
      busy={false}
      onOpen={vi.fn()}
      onImport={vi.fn()}
      onChoosePlace={vi.fn()}
    />,
  );
  expect(markup).toContain('aria-label="Import Rook endings (Study001)"');
  expect(markup).toContain(">Study001</small>");
  expect(markup).toContain('aria-label="Import Rook endings (Study003)"');
  expect(markup).toContain(">Study003</small>");
  expect(markup).toContain('aria-label="Import White"');
  expect(markup).not.toContain("Study002");
});

test("a study in the library can be opened or imported again", () => {
  const markup = renderToStaticMarkup(
    <StudyList
      studies={training(3, { 1: "Rook endings", 3: "Rook endings" })}
      library={{ Study001: "/Zobrist/Databases/Rook endings.zobrist" }}
      busy={false}
      onOpen={vi.fn()}
      onImport={vi.fn()}
      onChoosePlace={vi.fn()}
    />,
  );
  const labels = [...markup.matchAll(/aria-label="([^"]*)"/g)];
  expect(labels.map(([, label]) => label)).toEqual([
    "Open Rook endings (Study001)",
    "Import Rook endings (Study001) again",
    "Import Training 2",
    "Choose a place for Training 2",
    "Import Rook endings (Study003)",
    "Choose a place for Rook endings (Study003)",
  ]);
  expect(markup.match(/In your library/g)).toHaveLength(1);
});

test("the Import page lists every study in Lichess order and counts them", () => {
  const { imports, count, markup } = openStudies(training(163));
  expect(imports).toHaveLength(163);
  expect(imports.slice(0, 2)).toEqual(["Training 1", "Training 2"]);
  expect(imports.at(-1)).toBe("Training 163");
  expect(count).toBe("163");
  expect(markup).toContain('aria-label="Search Lichess studies"');
});

test("each study can be imported at once or to a chosen place", () => {
  const { markup } = openStudies(training(1));
  expect(markup).toContain('aria-label="Import Training 1"');
  expect(markup).toContain('aria-label="Choose a place for Training 1"');
});

test("without a connected account the page leads to User", () => {
  shown.answers = [{ name: null }];
  const markup = renderToStaticMarkup(<LichessStudies app={app} active />);
  expect(markup).toContain(
    "Connect your Lichess account in User, and your studies appear here.",
  );
  expect(markup).toContain(">Open User</button>");
});

test("an import tells where the games went or why it failed, at its own place", () => {
  function report(latest: Import, place: Import["place"] = "Lichess") {
    shown.latest = latest;
    const markup = renderToStaticMarkup(
      <LatestImport place={place} app={app} />,
    );
    shown.latest = null;
    return Array.from(markup.matchAll(/>([^<]+)/g), ([, text]) => text).join(
      "",
    );
  }
  const study = { place: "Lichess", name: "Endgames" } as const;
  const path = "/Zobrist/Databases/Endgames.zobrist";
  expect(report({ ...study, kind: "Importing", destination: path })).toContain(
    "Importing “Endgames”…",
  );
  const saved = {
    ...study,
    kind: "Saved",
    path,
    games: 1,
    problems: 0,
    firstProblem: null,
  } as const;
  expect(report(saved)).toBe(
    `Imported 1 game from “Endgames”. Saved as${path}Open databaseShow in folder`,
  );
  expect(report(saved, "PGN file")).toBe("");
  expect(
    report({ ...saved, problems: 2, firstProblem: "Game 3: no such move" }),
  ).toContain("2 problems · Game 3: no such move");
  expect(
    report({ ...study, kind: "Failed", message: "Too many requests." }),
  ).toBe("“Endgames” was not imported. Too many requests.");
});

test("the search finds the last of 200 studies in any capitalization", () => {
  const studies = training(200, { 200: "Zwischenzug puzzles" });
  const { imports, count, markup } = openStudies(studies, " zWISCHENZUG ");
  expect(imports).toEqual(["Zwischenzug puzzles"]);
  expect(count).toBe("1");
  expect(markup).toContain('value=" zWISCHENZUG "');
});

test("the search finds a study without its accents", () => {
  const studies = training(3, { 2: "Grünfeld für Søren" });
  expect(openStudies(studies, "grunfeld fur soren").imports).toEqual([
    "Grünfeld für Søren",
  ]);
});

test("a title shared by rows 10 and 11 carries an ID before and after the search", () => {
  const studies = training(200, { 10: "Rook endings", 11: "Rook endings" });
  const before = openStudies(studies);
  expect(before.imports.slice(9, 11)).toEqual([
    "Rook endings (Study010)",
    "Rook endings (Study011)",
  ]);
  expect(before.markup).toContain(">Study010</small>");
  const found = openStudies(studies, "ROOK");
  expect(found.imports).toEqual([
    "Rook endings (Study010)",
    "Rook endings (Study011)",
  ]);
  const missing = openStudies(studies, "Najdorf");
  expect(missing.imports).toEqual([]);
  expect(missing.count).toBe("0");
  expect(missing.markup).toContain("No matching studies.");
});

test("clearing the search brings every study back", () => {
  const studies = training(200);
  const found = openStudies(studies, " Training 1 ");
  expect(found.imports).toHaveLength(111);
  expect(found.count).toBe("111");
  const cleared = openStudies(studies, "  ");
  expect(cleared.imports).toHaveLength(200);
  expect(cleared.count).toBe("200");
});
