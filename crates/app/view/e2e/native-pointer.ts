import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

type Target = ReturnType<WebdriverIO.Browser["$"]>;

/** Sends real pointer input to the virtual display: `move X Y` in screen pixels, `press BUTTON`, `release BUTTON` and `click BUTTON TIMES`. */
export function nativePointer(...steps: string[]) {
  execFileSync("python3", [
    fileURLToPath(new URL("./native-pointer.py", import.meta.url)),
    ...steps,
  ]);
}

// The button of the display and the number of presses for each kind of click.
const clicks = {
  left: ["1", "1"],
  double: ["1", "2"],
  middle: ["2", "1"],
  right: ["3", "1"],
} as const;

// Answers "X Y", a screen point where the pointer hits the target, or "" while every tried point hits something else.
// A pane can cut a row off and a sticky header can cover it, so after the middle of the target comes
// a grid over the part that no ancestor clips, and then the same points with the target scrolled to the centre.
const pointOnScreen = `
  const target = arguments[0];
  const parts = [0.5, 0.25, 0.75, 0.1, 0.9];
  for (const block of ["nearest", "center"]) {
    target.scrollIntoView({ block, inline: block, behavior: "instant" });
    let { left, top, right, bottom } = target.getBoundingClientRect();
    const points = [[(left + right) / 2, (top + bottom) / 2]];
    const clip = (edge) => {
      left = Math.max(left, edge.left);
      top = Math.max(top, edge.top);
      right = Math.min(right, edge.right);
      bottom = Math.min(bottom, edge.bottom);
    };
    clip({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
    for (let box = target.parentElement; box && box !== document.body; box = box.parentElement) {
      if (getComputedStyle(box).overflow !== "visible") clip(box.getBoundingClientRect());
    }
    for (const down of parts) {
      for (const across of parts) {
        points.push([left + (right - left) * across, top + (bottom - top) * down]);
      }
    }
    for (const point of points) {
      const [x, y] = point.map(Math.floor);
      if (target.contains(document.elementFromPoint(x, y))) {
        return [screenX + x, screenY + y].join(" ");
      }
    }
  }
  return "";
`;

let lastDoubleClick = 0;

/** Waits for a point of the target that the pointer can reach, and answers its place on the screen. */
async function placeOf(app: WebdriverIO.Browser, target: Target) {
  await target.waitForExist();
  const element = await target.getElement();
  let place = "";
  await app.waitUntil(
    async () => {
      place = String(await app.execute(pointOnScreen, element));
      return place !== "";
    },
    { timeoutMsg: `The pointer cannot reach ${String(element.selector)}` },
  );
  return place.split(" ");
}

/** Moves the real pointer to the target. The driver's `moveTo` only sends events, so no `:hover` applies. */
export async function nativeHover(app: WebdriverIO.Browser, target: Target) {
  nativePointer("move", ...(await placeOf(app, target)));
}

/**
 * Clicks a point of the target with the real pointer. The driver's click only dispatches a `click`
 * event and then focuses the target: it sends no press and no `dblclick`, `auxclick` or `contextmenu`.
 */
export async function nativeClick(
  app: WebdriverIO.Browser,
  target: Target,
  kind: keyof typeof clicks = "left",
) {
  const place = await placeOf(app, target);
  // WebKit counts quick presses in one place together, so a double-click right after another
  // would be its third and fourth click and send no `dblclick`.
  if (kind === "double") {
    await app.pause(Math.max(0, lastDoubleClick + 1000 - Date.now()));
  }
  nativePointer("move", ...place, "click", ...clicks[kind]);
  if (kind === "double") lastDoubleClick = Date.now();
}

/**
 * Resizes the window and brings the pointer into it. The display has no window manager, so a native
 * key goes to the window under the pointer: beside a window that got smaller, that is the other app.
 */
export async function resizeUnderPointer(
  app: WebdriverIO.Browser,
  width: number,
  height: number,
) {
  await app.setWindowSize(width, height);
  let corner = "";
  await app.waitUntil(
    async () => {
      corner = String(
        await app.execute(
          `return innerWidth === arguments[0] ? [screenX + innerWidth - 2, screenY + innerHeight - 2].join(" ") : "";`,
          width,
        ),
      );
      return corner !== "";
    },
    { timeoutMsg: `The window does not get ${String(width)}px wide` },
  );
  nativePointer("move", ...corner.split(" "));
}
