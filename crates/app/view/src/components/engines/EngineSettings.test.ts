import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { Answered } from "../../component";
import type { EngineOption } from "../../generated/EngineOption";
import {
  EngineSettings,
  engineOverrides,
  performanceSlider,
} from "./EngineSettings";

const threads: EngineOption = {
  kind: "spin",
  name: "Threads",
  initial: "1",
  value: "1",
  min: 1,
  max: 1024,
  comfortable: 12,
  choices: [],
  managed: null,
};
const hash = {
  ...threads,
  name: "Hash",
  initial: "16",
  value: "16",
  max: 33_554_432,
  comfortable: 1_500,
};

function settings(options: EngineOption[], answered = (_: string) => true) {
  const dialog = createElement(EngineSettings, {
    name: "Stockfish 19",
    path: "/engines/stockfish",
    options,
    saving: false,
    error: "",
    onCancel: vi.fn(),
    onSave: vi.fn(),
  });
  return renderToStaticMarkup(
    createElement(Answered, { value: answered }, dialog),
  );
}

test("the web app shows the license of the engine that it brings with it", () => {
  const license = 'href="/assets/stockfish-license.txt"';
  expect(settings([hash], (type) => type === "Analysis")).toContain(license);
  expect(settings([hash])).not.toContain("license");
});

function input(markup: string, type: string) {
  const [element = ""] =
    markup.match(new RegExp(`<input [^>]*type="${type}"[^>]*>`)) ?? [];
  return Object.fromEntries(
    [...element.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [
      name,
      value,
    ]),
  );
}

test("the threads slider is linear and stops at the processors of this computer", () => {
  expect(performanceSlider({ ...threads, value: "3" })).toMatchObject({
    min: 1,
    max: 12,
    position: 3,
    limit: 12,
    text: undefined,
  });
  expect(performanceSlider({ ...threads, max: 4 })?.max).toBe(4);
  expect(performanceSlider({ ...threads, value: "32" })?.position).toBe(12);
  expect(performanceSlider(threads)?.valueAt(5)).toBe("5");
  expect(performanceSlider({ ...threads, comfortable: 1 })).toBeNull();
});

function memorySizes(option: EngineOption) {
  const slider = performanceSlider(option);
  if (!slider) return null;
  return Array.from({ length: slider.max - slider.min + 1 }, (_, index) =>
    slider.valueAt(slider.min + index),
  );
}

test("the memory slider steps through every power of two up to what the computer carries", () => {
  const sizes = memorySizes(hash);
  expect(sizes).toEqual([
    "1",
    "2",
    "4",
    "8",
    "16",
    "32",
    "64",
    "128",
    "256",
    "512",
    "1024",
  ]);
  for (const value of sizes ?? []) {
    const slider = performanceSlider({ ...hash, value });
    expect(slider?.valueAt(slider.position)).toBe(value);
  }
  expect(performanceSlider(hash)?.limit).toBe(1024);
  expect(performanceSlider({ ...hash, comfortable: 12_000 })?.limit).toBe(8192);
});

test("the memory slider stays within the range of the engine", () => {
  expect(memorySizes({ ...hash, min: 0, max: 4 })).toEqual(["1", "2", "4"]);
  expect(memorySizes({ ...hash, max: 512 })?.at(-1)).toBe("512");
  expect(memorySizes({ ...hash, max: 1023 })?.at(-1)).toBe("512");
  expect(memorySizes({ ...hash, min: 100, max: 9000 })).toEqual([
    "128",
    "256",
    "512",
    "1024",
  ]);
  expect(memorySizes({ ...hash, min: 512 })).toEqual(["512", "1024"]);
});

test("memory with fewer than two slider sizes keeps only its number field", () => {
  expect(memorySizes({ ...hash, min: 100, max: 200 })).toBeNull();
  expect(memorySizes({ ...hash, min: 1024 })).toBeNull();
  expect(memorySizes({ ...hash, min: 2048, max: 9000 })).toBeNull();
  const large = { ...hash, min: 2048, value: "4096" };
  expect(memorySizes(large)).toBeNull();
  const markup = settings([large]);
  expect(input(markup, "range")).toEqual({});
  expect(input(markup, "number")).toMatchObject({
    value: "4096",
    min: "2048",
    max: "33554432",
  });
});

test("only bounded thread and memory numbers get a slider", () => {
  expect(performanceSlider({ ...hash, max: null })).toBeNull();
  expect(performanceSlider({ ...hash, min: null })).toBeNull();
  expect(performanceSlider({ ...hash, kind: "string" })).toBeNull();
  expect(performanceSlider({ ...hash, name: "Move Overhead" })).toBeNull();
  expect(performanceSlider({ ...hash, name: "hash" })?.max).toBe(10);
});

test("the memory slider announces megabytes instead of its position", () => {
  const markup = settings([{ ...hash, value: "1024" }]);
  expect(input(markup, "range")).toMatchObject({
    "aria-label": "Memory (Hash, MB) slider",
    "aria-valuetext": "1,024 MB",
    min: "0",
    max: "10",
    value: "10",
  });
});

test("memory above the slider stays exact in the number field and when saved", () => {
  for (const { value, text } of [
    { value: "4096", text: "4,096 MB" },
    { value: "33554432", text: "33,554,432 MB" },
  ]) {
    const large = { ...hash, value };
    const markup = settings([large]);
    expect(input(markup, "number")).toMatchObject({
      value,
      min: "1",
      max: "33554432",
    });
    expect(input(markup, "range")).toMatchObject({
      "aria-valuetext": text,
      max: "10",
      value: "10",
    });
    expect(engineOverrides([large])).toEqual({ Hash: value });
  }
  expect(engineOverrides([{ ...hash, value: "33554433" }])).toBeUndefined();
});

test("a custom memory size stays exact beside the slider and when saved", () => {
  const custom = { ...hash, value: "192" };
  const markup = settings([custom]);
  expect(input(markup, "number")).toMatchObject({
    value: "192",
    min: "1",
    max: "33554432",
    step: "1",
  });
  expect(input(markup, "range")).toMatchObject({
    "aria-valuetext": "192 MB",
    value: "7",
  });
  expect(engineOverrides([custom])).toEqual({ Hash: "192" });
});

test("an empty or out of range memory size keeps the slider within its stops", () => {
  const limited = { ...hash, min: 16, max: 1024 };
  expect(input(settings([{ ...limited, value: "" }]), "range")).toMatchObject({
    "aria-valuetext": "Invalid size",
    value: "0",
  });
  expect(input(settings([{ ...limited, value: "8" }]), "range")).toMatchObject({
    "aria-valuetext": "Invalid size",
    value: "0",
  });
  expect(
    input(settings([{ ...limited, value: "4096" }]), "range"),
  ).toMatchObject({ "aria-valuetext": "Invalid size", value: "6" });
});

test("typed values are not limited by the sliders", () => {
  expect(
    engineOverrides([
      { ...threads, value: "32" },
      { ...hash, value: "4096" },
    ]),
  ).toEqual({
    Threads: "32",
    Hash: "4096",
  });
});

test("an invalid number prevents saving the entire draft", () => {
  for (const value of ["", "0", "1.5", "1025"]) {
    expect(
      engineOverrides([
        { ...hash, value: "64" },
        { ...threads, value },
      ]),
    ).toBeUndefined();
  }
});

test("only editable overrides are saved under the engine's own option names", () => {
  const option = { ...threads, min: null, max: null };
  expect(
    engineOverrides([
      threads,
      { ...hash, value: "00016" },
      {
        ...threads,
        name: "MultiPV",
        managed: "Use the analysis pane.",
        value: "5",
      },
      {
        ...option,
        name: "Clear Hash",
        kind: "button",
        initial: "",
        value: "true",
      },
      {
        ...option,
        name: "Use book",
        kind: "check",
        initial: "true",
        value: "false",
      },
      {
        ...option,
        name: "Style",
        kind: "combo",
        choices: ["Quiet", "Active"],
        initial: "Quiet",
        value: "Active",
      },
      {
        ...option,
        name: "Book file",
        kind: "string",
        initial: "",
        value: "My lines.bin",
      },
    ]),
  ).toEqual({
    "Use book": "false",
    Style: "Active",
    "Book file": "My lines.bin",
  });
  expect(engineOverrides([threads, hash])).toEqual({});
});
