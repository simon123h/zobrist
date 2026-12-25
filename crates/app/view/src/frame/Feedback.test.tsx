import {
  Children,
  type EffectCallback,
  isValidElement,
  type ReactNode,
  type SetStateAction,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Feedback } from "./Feedback";
import { FeedbackSteps, noSteps, type Recording } from "./FeedbackSteps";

// Static rendering keeps no state, so the page finds its state and refs here on the next render.
const kept = vi.hoisted(() => ({
  values: [] as unknown[],
  next: 0,
  effects: [] as EffectCallback[],
}));
vi.mock("react", async (original) => {
  const slot = (initial: unknown) => {
    const index = kept.next++;
    if (index === kept.values.length) kept.values.push(initial);
    return index;
  };
  return {
    ...(await original<typeof import("react")>()),
    useState(initial: unknown) {
      const index = slot(initial);
      return [
        kept.values[index],
        (value: unknown) => {
          kept.values[index] = value;
        },
      ];
    },
    useRef: (initial: unknown) => kept.values[slot({ current: initial })],
    useEffect: (run: EffectCallback) => kept.effects.push(run),
  };
});

class Item {
  constructor(readonly data: { "text/plain": Blob }) {}
}
const write = vi.fn<(items: Item[]) => Promise<void>>();
const previewField = { focus: vi.fn(), select: vi.fn() };

type Control = {
  children?: ReactNode;
  ref?: { current: unknown };
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  autoComplete?: string;
  spellCheck?: boolean;
  onChange?: (event: {
    currentTarget: { value?: string; checked?: boolean };
  }) => void;
  onClick?: () => Promise<void>;
};

let versionAnswer: Promise<{ version: string }>;
let recording = noSteps;
const setRecording = (next: SetStateAction<Recording>) => {
  recording = typeof next === "function" ? next(recording) : next;
};

function show() {
  let message: Control = {};
  let preview: Control = {};
  const inputs: Control[] = [];
  const buttons: Control[] = [];
  const collect = (node: ReactNode) => {
    if (!isValidElement<Control>(node)) return;
    const { props } = node;
    if (node.type === "textarea" && props.readOnly) preview = props;
    else if (node.type === "textarea") message = props;
    if (node.type === "input") inputs.push(props);
    if (node.type === "button") buttons.push(props);
    for (const child of Children.toArray(props.children)) collect(child);
  };
  function Page() {
    const page = Feedback({ version: versionAnswer });
    collect(page);
    return page;
  }
  kept.next = 0;
  kept.effects.length = 0;
  const markup = renderToStaticMarkup(
    <FeedbackSteps value={{ recording, setRecording }}>
      <Page />
    </FeedbackSteps>,
  );
  const [details = {}, stepsChoice] = inputs;
  const button = buttons.at(-1) ?? {};
  if (preview.ref) preview.ref.current = previewField;
  return { markup, message, details, stepsChoice, preview, button, buttons };
}

async function openPage(answer: Promise<{ version: string }>) {
  kept.values.length = 0;
  versionAnswer = answer;
  show();
  for (const effect of kept.effects) effect();
  await Promise.resolve();
}

const typeMessage = (value: string) =>
  show().message.onChange?.({ currentTarget: { value } });
const includeDetails = (checked: boolean) =>
  show().details.onChange?.({ currentTarget: { checked } });
const includeSteps = (checked: boolean) =>
  show().stepsChoice?.onChange?.({ currentTarget: { checked } });
const press = async (name: string) => {
  const button = show().buttons.find(({ children }) => children === name);
  if (!button?.onClick) throw new Error(`${name} is not available`);
  await button.onClick();
};
const visit = (step: Recording["steps"][number]) =>
  setRecording((current) => ({ ...current, steps: [...current.steps, step] }));
const runEffects = () => {
  show();
  for (const effect of kept.effects) effect();
};
const listedSteps = () =>
  [...show().markup.matchAll(/<li>([^<]+)<\/li>/g)].map((match) => match[1]);
const pressCopy = () => {
  const { button } = show();
  if (button.disabled || !button.onClick)
    throw new Error("Copy feedback is not available");
  return button.onClick();
};
const pressCopyOf = (message: string) => {
  typeMessage(message);
  return pressCopy();
};
const clipboardText = () => write.mock.lastCall?.[0][0]?.data["text/plain"];
const alertText = (markup: string) =>
  markup.match(/<p role="alert"[^>]*>([^<]+)<\/p>/)?.[1];

const success =
  "Copied to your clipboard. Paste it where you want to share it.";
const failure =
  "Could not copy your feedback to the clipboard. The preview is selected. Copy it with your usual keyboard shortcut.";
const technicalDetails =
  "\n\nTechnical details\nApp: Zobrist desktop\nVersion: 1.2.3";

beforeEach(async () => {
  recording = noSteps;
  write.mockReset().mockResolvedValue(undefined);
  previewField.focus.mockReset();
  previewField.select.mockReset();
  vi.stubGlobal("navigator", { clipboard: { write } });
  vi.stubGlobal("ClipboardItem", Item);
  await openPage(Promise.resolve({ version: "1.2.3" }));
});
afterEach(() => vi.unstubAllGlobals());

test("the form starts empty, names the clipboard as its only destination and warns against sensitive entries", () => {
  const { markup, message, details, preview } = show();
  expect(message.value).toBe("");
  expect(details.checked).toBe(false);
  expect(details.disabled).toBe(false);
  expect(markup).toContain(">Adds only the app name and version.</p>");
  for (const field of [message, preview]) {
    expect(field.autoComplete).toBe("off");
    expect(field.spellCheck).toBe(false);
  }
  expect(preview.value).toBe("");
  expect(markup).toContain(
    "Copying puts it on your clipboard only. You choose where to paste it, and Zobrist sends nothing.",
  );
  const warning = markup.match(/<textarea[^>]*aria-describedby="([^"]+)"/)?.[1];
  expect(warning).toBeDefined();
  expect(markup.split(`<p id="${warning}"`)[1]).toMatch(
    /^[^>]*>Leave out passwords, access codes, private games and anything else you would not share\.<\/p>/,
  );
});

test("technical details wait for the version", () => {
  kept.values.length = 0;
  expect(show().details.disabled).toBe(true);
});

test("a failed version request leaves technical details unavailable and the message ready to copy", async () => {
  await openPage(Promise.reject(new Error("No answer")));
  const { markup, details } = show();
  expect(details.disabled).toBe(true);
  expect(details.checked).toBe(false);
  expect(markup).toContain(
    ">Technical details are unavailable. You can still copy your message.</p>",
  );
  await pressCopyOf("The clock stops.");
  expect(show().preview.value).toBe("The clock stops.");
  expect(await clipboardText()?.text()).toBe("The clock stops.");
  expect(show().markup).toContain(success);
});

test("a blank message cannot be copied, with or without technical details", () => {
  for (const checked of [false, true]) {
    includeDetails(checked);
    for (const blank of ["", "  \n\t "]) {
      typeMessage(blank);
      expect(show().button.disabled).toBe(true);
      expect(show().preview.value).toBe("");
    }
  }
  typeMessage("The clock stops.");
  expect(show().button.disabled).toBe(false);
});

test("technical details turn on and off again and add only the app and its version", () => {
  typeMessage("The clock stops.");
  expect(show().preview.value).toBe("The clock stops.");
  includeDetails(true);
  expect(show().details.checked).toBe(true);
  expect(show().preview.value).toBe(`The clock stops.${technicalDetails}`);
  includeDetails(false);
  expect(show().details.checked).toBe(false);
  expect(show().preview.value).toBe("The clock stops.");
});

test.each([
  [false, "  Line one\n\nLíne <two> & ♞ \n"],
  [true, `  Line one\n\nLíne <two> & ♞ \n${technicalDetails}`],
])(
  "Copy feedback writes exactly the preview when technical details are %s",
  async (checked, expected) => {
    typeMessage("  Line one\n\nLíne <two> & ♞ \n");
    includeDetails(checked);
    expect(write).not.toHaveBeenCalled();
    expect(show().markup).not.toContain(success);
    await pressCopy();
    expect(write).toHaveBeenCalledOnce();
    expect(show().preview.value).toBe(expected);
    expect(clipboardText()?.type).toBe("text/plain");
    expect(await clipboardText()?.text()).toBe(expected);
    const { markup } = show();
    expect(markup).toContain(`>${success}</p>`);
    expect(alertText(markup)).toBeUndefined();
    expect(previewField.select).not.toHaveBeenCalled();
  },
);

test.each([
  ["denied", () => write.mockRejectedValueOnce(new Error("Permission denied"))],
  ["missing", () => vi.stubGlobal("navigator", {})],
])(
  "a %s clipboard selects the preview for a manual copy, and a retry can succeed",
  async (_, refuse) => {
    refuse();
    await pressCopyOf("The clock stops.");
    const { markup, preview } = show();
    expect(alertText(markup)).toBe(failure);
    expect(markup).not.toContain(success);
    expect(preview.value).toBe("The clock stops.");
    expect(previewField.focus).toHaveBeenCalledOnce();
    expect(previewField.select).toHaveBeenCalledOnce();

    vi.stubGlobal("navigator", { clipboard: { write } });
    await pressCopy();
    expect(show().markup).toContain(success);
    expect(alertText(show().markup)).toBeUndefined();
    expect(await clipboardText()?.text()).toBe("The clock stops.");
  },
);

test("editing the message or its details removes the last result", async () => {
  for (const edit of [
    () => typeMessage("The clock stops at move 40."),
    () => includeDetails(true),
    () => includeDetails(false),
  ]) {
    await pressCopyOf("The clock stops.");
    expect(show().markup).toContain(success);
    edit();
    expect(show().markup).not.toContain(success);

    write.mockRejectedValueOnce(new Error("Permission denied"));
    await pressCopyOf("The clock stops.");
    expect(alertText(show().markup)).toBe(failure);
    edit();
    expect(alertText(show().markup)).toBeUndefined();
  }
});

test("a clipboard answer that arrives after an edit is ignored", async () => {
  for (const fails of [false, true]) {
    let answer = () => {};
    write.mockReturnValueOnce(
      new Promise<void>((resolve, reject) => {
        answer = () =>
          fails ? reject(new Error("Permission denied")) : resolve();
      }),
    );
    const copying = pressCopyOf("The clock stops.");
    typeMessage("The clock stops at move 40.");
    answer();
    await copying;
    expect(show().markup).not.toContain(success);
    expect(alertText(show().markup)).toBeUndefined();
    expect(previewField.focus).not.toHaveBeenCalled();
    expect(previewField.select).not.toHaveBeenCalled();
  }
});

test("recorded steps join the preview and the copy only after the stop and an explicit choice", async () => {
  typeMessage("The clock stops.");
  expect(show().stepsChoice).toBeUndefined();
  await press("Record steps");
  expect(recording).toEqual({ active: true, steps: [] });
  visit("Opened Files");
  visit("Opened a board");
  expect(show().stepsChoice).toBeUndefined();
  expect(show().preview.value).toBe("The clock stops.");

  await press("Stop recording");
  expect(recording).toEqual({
    active: false,
    steps: ["Opened Files", "Opened a board"],
  });
  expect(show().stepsChoice?.checked).toBe(false);
  expect(show().preview.value).toBe("The clock stops.");

  includeSteps(true);
  expect(show().stepsChoice?.checked).toBe(true);
  expect(show().preview.value).toBe(
    "The clock stops.\n\nRecorded steps\n1. Opened Files\n2. Opened a board",
  );
  includeDetails(true);
  const report =
    "The clock stops.\n\nTechnical details\nApp: Zobrist desktop\nVersion: 1.2.3\n\nRecorded steps\n1. Opened Files\n2. Opened a board";
  expect(show().preview.value).toBe(report);
  expect(write).not.toHaveBeenCalled();
  await pressCopy();
  expect(await clipboardText()?.text()).toBe(report);
  expect(show().markup).toContain(success);

  includeSteps(false);
  expect(show().markup).not.toContain(success);
  expect(show().preview.value).toBe(`The clock stops.${technicalDetails}`);
});

test("the recorded steps can be read in order without a message, during the recording and after it", async () => {
  expect(show().markup).not.toContain("<details");
  await press("Record steps");
  expect(show().markup).not.toContain("<details");
  visit("Opened Settings");
  visit("Opened Files");
  visit("Opened Settings");
  expect(show().markup).toContain("<summary>Recorded steps</summary>");
  expect(listedSteps()).toEqual([
    "1. Opened Settings",
    "2. Opened Files",
    "3. Opened Settings",
  ]);
  await press("Stop recording");
  expect(listedSteps()).toEqual([
    "1. Opened Settings",
    "2. Opened Files",
    "3. Opened Settings",
  ]);
  expect(show().preview.value).toBe("");
  expect(show().button.disabled).toBe(true);
  await press("Clear steps");
  expect(show().markup).not.toContain("<details");
});

test("Clear steps also stops the recording, and a new recording starts empty", async () => {
  await press("Record steps");
  visit("Opened Files");
  const toggle = show().buttons[0]?.ref;
  if (!toggle) throw new Error("Missing recording control");
  const focus = vi.fn(() => recording.active);
  toggle.current = { focus };
  await press("Clear steps");
  expect(focus).toHaveBeenCalledOnce();
  expect(focus).toHaveReturnedWith(false);
  expect(recording).toEqual({ active: false, steps: [] });
  expect(
    show().buttons.some(({ children }) => children === "Clear steps"),
  ).toBe(false);

  await press("Record steps");
  visit("Opened Settings");
  await press("Stop recording");
  await press("Record steps");
  expect(recording).toEqual({ active: true, steps: [] });
});

test.each([
  ["clearing", { active: false, steps: [] }],
  ["starting again", { active: true, steps: [] }],
])(
  "%s in another Feedback tab takes the steps out of the draft and removes the last result",
  async (_, next) => {
    recording = { active: false, steps: ["Opened Settings"] };
    includeSteps(true);
    await pressCopyOf("The clock stops.");
    expect(show().preview.value).toBe(
      "The clock stops.\n\nRecorded steps\n1. Opened Settings",
    );
    expect(show().markup).toContain(success);

    recording = next;
    runEffects();
    expect(show().markup).not.toContain(success);
    expect(show().preview.value).toBe("The clock stops.");

    recording = { active: false, steps: ["Opened Settings"] };
    expect(show().stepsChoice?.checked).toBe(false);
    expect(show().preview.value).toBe("The clock stops.");
  },
);

test("a clipboard answer that arrives after the steps are cleared is ignored", async () => {
  for (const fails of [false, true]) {
    let answer = () => {};
    write.mockReturnValueOnce(
      new Promise<void>((resolve, reject) => {
        answer = () =>
          fails ? reject(new Error("Permission denied")) : resolve();
      }),
    );
    recording = { active: false, steps: ["Opened Settings"] };
    includeSteps(true);
    const copying = pressCopyOf("The clock stops.");
    recording = noSteps;
    runEffects();
    answer();
    await copying;
    expect(show().markup).not.toContain(success);
    expect(alertText(show().markup)).toBeUndefined();
    expect(previewField.focus).not.toHaveBeenCalled();
    expect(previewField.select).not.toHaveBeenCalled();
  }
});

test("a late refusal cannot replace a newer copy", async () => {
  let refuse = () => {};
  write.mockReturnValueOnce(
    new Promise<void>((_, reject) => {
      refuse = () => reject(new Error("Permission denied"));
    }),
  );
  const first = pressCopyOf("The clock stops.");
  await pressCopy();
  refuse();
  await first;
  expect(show().markup).toContain(success);
  expect(alertText(show().markup)).toBeUndefined();
  expect(previewField.select).not.toHaveBeenCalled();
});
