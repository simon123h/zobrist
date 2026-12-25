import { expect, test } from "vitest";
import { trainingResults } from "./training";

/** Collects what Rust would count. */
class BrowserResults {
  counted: string[] = [];
  add(_: string, body: string) {
    this.counted.push(body);
  }
}

function storage(full = false): Storage {
  const kept: Record<string, string> = {};
  const methods = {
    getItem: (key: string) => kept[key] ?? null,
    setItem: (key: string, value: string) => {
      if (full) throw new Error("No room");
      kept[key] = value;
    },
  };
  for (const [name, value] of Object.entries(methods))
    Object.defineProperty(kept, name, { value });
  return kept as unknown as Storage;
}

function page(kept: Storage, owner = "ada") {
  const training = trainingResults(
    owner,
    { BrowserResults: BrowserResults as never },
    () => kept,
  );
  return {
    add: training.add,
    counted: () => (training.read() as unknown as BrowserResults).counted,
  };
}

test("a result counts once, in every tab and on the next visit", () => {
  const kept = storage();
  const here = page(kept);
  const there = page(kept);
  here.add('{"at":1}');
  there.add('{"at":2}');
  expect(here.counted()).toEqual(['{"at":1}', '{"at":2}']);
  expect(here.counted()).toHaveLength(2);
  expect(there.counted().toSorted()).toEqual(['{"at":1}', '{"at":2}']);
  expect(page(kept).counted().toSorted()).toEqual(['{"at":1}', '{"at":2}']);
  for (const key of Object.keys(kept))
    expect(key).toMatch(/^zobrist\.training\.ada\.[A-Za-z0-9_-]{16}$/);
});

test("another account does not see the results", () => {
  const kept = storage();
  page(kept).add('{"at":1}');
  expect(page(kept, "ben").counted()).toEqual([]);
});

test("without room a result lasts until the page is closed", () => {
  const kept = storage(true);
  const here = page(kept);
  here.add('{"at":1}');
  expect(here.counted()).toEqual(['{"at":1}']);
  expect(page(kept).counted()).toEqual([]);
});
