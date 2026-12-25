import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Position } from "./Position";

/** Each element with this attribute, as its text and its place on the screen. */
function placed(page: string, attribute: string) {
  const pattern = new RegExp(
    `translate:(\\d+)% (\\d+)%"[^>]*${attribute}="([^"]+)"`,
    "g",
  );
  return [...page.matchAll(pattern)].map(([, x, y, value]) => [
    value,
    Number(x) / 100,
    Number(y) / 100,
  ]);
}

function coordinates(page: string, kind: string) {
  const [, spans = ""] =
    page.match(new RegExp(`data-coordinates="${kind}">(.*?)</div>`)) ?? [];
  return [...spans.matchAll(/>([^<]+)</g)].map(([, text]) => text).join("");
}

const ending = { fen: "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1", lastMove: null };

test("draws the pieces, the last move and the coordinates from the side of White", () => {
  const page = renderToStaticMarkup(
    <Position
      {...ending}
      bottomSide="white"
      lastMove={{ from: "d8", to: "e8" }}
    />,
  );
  expect(placed(page, "data-piece")).toEqual([
    ["black king", 4, 0],
    ["white pawn", 4, 6],
    ["white king", 4, 7],
  ]);
  expect(placed(page, "data-square")).toEqual([
    ["d8", 3, 0],
    ["e8", 4, 0],
    ["e8", 4, 0],
    ["e2", 4, 6],
    ["e1", 4, 7],
  ]);
  expect(coordinates(page, "ranks")).toBe("87654321");
  expect(coordinates(page, "files")).toBe("abcdefgh");
  expect(page).not.toContain("<svg");
});

test("turns the pieces and the coordinates with Black at the bottom", () => {
  const page = renderToStaticMarkup(
    <Position {...ending} bottomSide="black" />,
  );
  expect(placed(page, "data-piece")).toEqual([
    ["black king", 3, 7],
    ["white pawn", 3, 1],
    ["white king", 3, 0],
  ]);
  expect(page).not.toContain('data-mark="last"');
  expect(coordinates(page, "ranks")).toBe("12345678");
  expect(coordinates(page, "files")).toBe("hgfedcba");
});

test("draws a circle on its square and an arrow from beside its piece to its target", () => {
  const drawn = {
    squares: [{ color: "red" as const, square: "e5" }],
    arrows: [
      { color: "green" as const, from: "d2", to: "d3" },
      { color: "blue" as const, from: "d2", to: "d4" },
    ],
  };
  const page = renderToStaticMarkup(
    <Position {...ending} bottomSide="white" drawn={drawn} />,
  );
  expect(page).toMatch(
    /<circle [^>]*data-drawing="red e5" cx="4.5" cy="3.5" [^>]*stroke="var\(--board-drawing-red\)"/,
  );
  // The short arrow comes last and so lies on top.
  const arrows = [
    ...page.matchAll(/data-drawing="(\w+ \w+-\w+)" points="([^"]+)"/g),
  ].map(([, name, points = ""]) => [name, points.split(" ")]);
  expect(arrows).toEqual([
    [
      "blue d2-d4",
      [
        "3.425,6.140",
        "3.425,4.900",
        "3.250,4.900",
        "3.500,4.500",
        "3.750,4.900",
        "3.575,4.900",
        "3.575,6.140",
      ],
    ],
    [
      "green d2-d3",
      [
        "3.425,6.140",
        "3.425,5.900",
        "3.250,5.900",
        "3.500,5.500",
        "3.750,5.900",
        "3.575,5.900",
        "3.575,6.140",
      ],
    ],
  ]);
});
