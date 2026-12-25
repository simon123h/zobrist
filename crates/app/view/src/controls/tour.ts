/** What a player can already know. Each one has steps of its own and leaves out the basics. */
export const programs = ["Lichess studies", "ChessBase"] as const;
export type Program = (typeof programs)[number];

export type TourStep = {
  title: string;
  text: string;
  /** Selects the part of the window that the step is about. The first one with a size counts. */
  target: string;
  /** A feature that every player should see, whatever they know. */
  highlight?: true;
  /** Who gets the step. Without it, everyone does. */
  only?: readonly ("Basics" | Program)[];
};

/** The tour for a player who knows these programs, or the basics for one who knows none. */
export function tourFor<Step extends TourStep>(
  steps: readonly Step[],
  known: readonly Program[],
): readonly Step[] {
  const wanted = known.length ? known : (["Basics"] as const);
  return steps.filter(
    ({ only }) => !only || wanted.some((each) => only.includes(each)),
  );
}

type Box = { left: number; top: number; width: number; height: number };
type Size = { width: number; height: number };

const gap = 16;

/**
 * Where the card stands: beside the target on the side with room for it, or in the lower right
 * corner when no side has room. Without a target it stands in the middle. It never leaves the
 * window unless the window is smaller than the card.
 */
export function placeCard(target: Box | undefined, card: Size, window: Size) {
  const within = (start: number, size: number, room: number) =>
    Math.max(gap, Math.min(start, room - size - gap));
  if (!target)
    return {
      left: (window.width - card.width) / 2,
      top: (window.height - card.height) / 2,
    };
  const right = target.left + target.width;
  const bottom = target.top + target.height;
  const below = window.height - bottom >= card.height + 2 * gap;
  const above = target.top >= card.height + 2 * gap;
  const after = window.width - right >= card.width + 2 * gap;
  const before = target.left >= card.width + 2 * gap;
  const left = within(target.left, card.width, window.width);
  const top = within(target.top, card.height, window.height);
  // A tall target has its room at the side, a flat one above or below.
  const beside = after
    ? { left: right + gap, top }
    : before
      ? { left: target.left - gap - card.width, top }
      : undefined;
  const stacked = below
    ? { left, top: bottom + gap }
    : above
      ? { left, top: target.top - gap - card.height }
      : undefined;
  return (
    (target.height > target.width
      ? (beside ?? stacked)
      : (stacked ?? beside)) ?? {
      left: within(window.width, card.width, window.width),
      top: within(window.height, card.height, window.height),
    }
  );
}
