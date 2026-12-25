import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { GamePreview } from "../../controls/GamePreview";
import { MatchingGames } from "./Comparison";

test("the collection preview keeps the list beside an adjustable board", () => {
  const game = {
    path: "Open.zobrist",
    number: 73,
    title: "Ada – Ben",
  };
  const inline = renderToStaticMarkup(
    <GamePreview game={game} onClose={vi.fn()}>
      <table aria-label="Database games" />
    </GamePreview>,
  );
  expect(inline).toContain('aria-label="Database games"');
  expect(inline).toContain('aria-label="Resize game preview"');
  expect(inline).toContain('<aside aria-label="Game preview"');
  expect(inline).not.toContain("<dialog");
  expect(inline).toContain("Ada – Ben");
  expect(inline).toContain('aria-label="Close preview"');
  const closed = renderToStaticMarkup(
    <GamePreview game={undefined} onClose={vi.fn()}>
      <table aria-label="Database games" />
    </GamePreview>,
  );
  expect(closed).toContain('aria-label="Database games"');
  expect(closed).not.toContain("<aside");
  expect(closed).not.toContain("Resize game preview");
});

test("matching games keep the full list until a preview is requested", () => {
  const open = vi.fn();
  const rows = ["Ada", "Cora"].map((white) => ({
    row: {
      number: 73,
      white,
      black: "Ben",
      result: "*",
      event: "Cup",
      date: "?",
    },
    origins: [{ path: `${white}.zobrist`, number: 73 }],
    san: "d4",
    ply: 4,
  }));
  const comparison = renderToStaticMarkup(
    <MatchingGames
      rows={rows}
      names={
        new Map([
          ["Ada.zobrist", "Ada"],
          ["Cora.zobrist", "Cora"],
        ])
      }
      visible={["Next", "Result", "Sources"]}
      busy
      open={open}
    />,
  );
  expect(comparison).toContain('aria-label="Matching games"');
  expect(comparison).toContain('aria-label="Select Ada – Ben"');
  expect(
    comparison
      .match(/<button[^>]*aria-label="Select [^"]+"[^>]*>/g)
      ?.filter(
        (button) =>
          /tabindex="0"/i.test(button) && !button.includes("disabled"),
      ),
  ).toHaveLength(1);
  expect(comparison).toContain('aria-label="Preview Cora – Ben"');
  expect(comparison.match(/aria-selected="true"/g)).toHaveLength(1);
  expect(comparison).not.toContain("<dialog");
  expect(comparison).not.toContain("<aside");
  expect(comparison).not.toContain("Resize game preview");
  expect(comparison).toContain(">Sources</th>");
  expect(comparison).toContain("Ada – Ben");
  expect(open).not.toHaveBeenCalled();
});
