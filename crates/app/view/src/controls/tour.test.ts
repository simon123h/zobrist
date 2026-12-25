import { expect, test } from "vitest";
import { placeCard } from "./tour";

test("the card stands beside its target and stays in the window", () => {
  const card = { width: 380, height: 200 };
  const window = { width: 1280, height: 800 };
  const place = (left: number, top: number, width: number, height: number) =>
    placeCard({ left, top, width, height }, card, window);
  // Below a wide toolbar, and above a wide row at the bottom.
  expect(place(50, 40, 1200, 40)).toEqual({ left: 50, top: 96 });
  expect(place(50, 700, 1200, 40)).toEqual({ left: 50, top: 484 });
  // Right of the sidebar, and left of a tall tile at the right edge.
  expect(place(0, 48, 48, 752)).toEqual({ left: 64, top: 48 });
  expect(place(620, 90, 650, 700)).toEqual({ left: 224, top: 90 });
  // A button at the right edge pulls the card back into the window.
  expect(place(1210, 10, 30, 30)).toEqual({ left: 884, top: 56 });
  // No side has room.
  expect(place(10, 10, 1260, 780)).toEqual({ left: 884, top: 584 });
  expect(placeCard(undefined, card, window)).toEqual({ left: 450, top: 300 });
});
