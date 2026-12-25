import type { GamePicture } from "../generated/GamePicture";
import type { NotationMove } from "../generated/NotationMove";

// A reply can have its own alternative at the same ply. Rust gives each
// of these lines a distinct place, regardless of the parentheses in the PGN.
function alternativeLines(move: NotationMove): NotationMove[][] {
  return move.variations.flatMap((line) => {
    const first = line[0];
    return first ? [line, ...alternativeLines(first)] : [];
  });
}

function lineAtPlace({
  place,
  notation,
}: Pick<GamePicture, "place" | "notation">) {
  let line = notation;
  let next = 0;
  for (const choice of place) {
    const move = line[next];
    if (!move) return;
    if (choice === 0) {
      next++;
    } else {
      const branch = alternativeLines(move).find(
        (candidate) => candidate[0]?.place.at(-1) === choice,
      );
      if (!branch) return;
      line = branch;
      next = 1;
    }
  }
  return { line, next };
}

export function continuations(
  picture: Pick<GamePicture, "place" | "notation">,
) {
  const position = lineAtPlace(picture);
  const move = position?.line[position.next];
  return move
    ? [move, ...alternativeLines(move).flatMap((branch) => branch.slice(0, 1))]
    : [];
}

export function placeToAskFor(
  key: string,
  { place, notation }: Pick<GamePicture, "place" | "notation">,
): number[] | undefined {
  switch (key) {
    case "ArrowLeft":
      return place.slice(0, -1);
    case "ArrowRight":
      return [...place, 0];
    case "Home":
      return [];
    case "End":
      return lineAtPlace({ place, notation })?.line.at(-1)?.place ?? place;
    default:
      return undefined;
  }
}

/**
 * Where a step of the move navigation leads, or nothing at the end of the line that it walks. A
 * step can start from a place that the picture does not show yet.
 */
export function placeAfterStep(
  key: string,
  { notation, ...picture }: Pick<GamePicture, "place" | "notation">,
  place = picture.place,
) {
  const from = { place, notation };
  const offered =
    key === "Home" || key === "ArrowLeft"
      ? place.length > 0
      : continuations(from).length > 0;
  return offered ? placeToAskFor(key, from) : undefined;
}
