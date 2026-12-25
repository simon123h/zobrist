import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { ActivityAnswer } from "../controls/activityEvents";
import { ActivitySettings } from "./ActivitySettings";

function settings(answer: ActivityAnswer | null) {
  const page = renderToStaticMarkup(
    <ActivitySettings
      answer={answer}
      unsaved={false}
      change={vi.fn()}
      forget={vi.fn()}
    />,
  );
  expect(page).toContain("Please agree only if you are 16 or older.");
  return {
    switches: [...page.matchAll(/<input[^>]*>/g)].map(([input]) => ({
      on: input.includes("checked"),
      works: !input.includes("disabled"),
    })),
    deletes: page.includes(">Delete what was recorded</button>"),
  };
}

test("the settings show the answer, and the topics only work under a yes", () => {
  const off = {
    switches: [
      { on: false, works: true },
      { on: false, works: false },
    ],
    deletes: false,
  };
  expect(settings(null)).toEqual(off);
  expect(settings({ log: "no", text: 1 })).toEqual(off);
  expect(settings({ log: "yes", topics: false, text: 1 })).toEqual({
    switches: [
      { on: true, works: true },
      { on: false, works: true },
    ],
    deletes: true,
  });
  expect(settings({ log: "yes", topics: true, text: 1 })).toEqual({
    switches: [
      { on: true, works: true },
      { on: true, works: true },
    ],
    deletes: true,
  });
});

test("the settings say that the server could not save it when somebody shares less", () => {
  const page = (unsaved: boolean) =>
    renderToStaticMarkup(
      <ActivitySettings
        answer={{ log: "no", text: 1 }}
        unsaved={unsaved}
        change={vi.fn()}
        forget={vi.fn()}
      />,
    );
  expect(page(false)).not.toContain('role="alert"');
  expect(page(true)).toContain(
    '<p role="alert">Zobrist could not save this change yet and tries again every minute. Until then it records nothing here, but your other devices may still record.</p>',
  );
});
