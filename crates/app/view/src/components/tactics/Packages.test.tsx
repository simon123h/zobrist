import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import type { DesktopRequest } from "../../generated/DesktopRequest";
import type { PuzzlePackage } from "../../generated/PuzzlePackage";
import { offered, PackageList, packageStore, ratings } from "./Packages";

const invoke =
  vi.fn<(command: string, args: { request: DesktopRequest }) => unknown>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args: { request: DesktopRequest }) =>
    invoke(command, args),
}));

function ready(
  minRating: number,
  maxRating: number | null,
  part = 1,
  downloaded = false,
): PuzzlePackage {
  return {
    id: `${minRating}-${part}`,
    minRating,
    maxRating,
    part,
    puzzles: 91_239,
    bytes: 3_767_349,
    downloaded,
  };
}

test("a package is named by its ratings", () => {
  expect(ratings(ready(0, 799))).toBe("Up to 799");
  expect(ratings(ready(1400, 1599))).toBe("1400–1599");
  expect(ratings(ready(1400, 1599, 2))).toBe("1400–1599, part 2");
  expect(ratings(ready(2400, null))).toBe("2400 and up");
});

test("the next part of a range follows once the player has the one before", () => {
  const ids = (first: boolean) =>
    offered([
      ready(1400, 1599, 1, first),
      ready(1400, 1599, 2),
      ready(1400, 1599, 3),
      ready(1600, 1799),
      ready(1600, 1799, 2),
    ]).map(({ id }) => id);
  expect(ids(false)).toEqual(["1400-1", "1600-1"]);
  expect(ids(true)).toEqual(["1400-1", "1400-2", "1600-1"]);
});

test("a package offers its download, and then its puzzles", () => {
  const run = vi.fn();
  const list = renderToStaticMarkup(
    <PackageList
      packages={[ready(0, 799), ready(1400, 1599, 1, true)]}
      loading={undefined}
      download={run}
      remove={run}
      solve={run}
    />,
  );
  const rows = [...list.matchAll(/<li>(.*?)<\/li>/g)].map(([, row = ""]) => ({
    text: row.split(/<[^>]+>/).filter(Boolean),
    buttons: [...row.matchAll(/aria-label="([^"]+)"/g)].map(([, name]) => name),
  }));
  expect(rows).toEqual([
    {
      text: ["Up to 799", "91,239 puzzles · 3.8 MB", "Download"],
      buttons: ["Download Up to 799"],
    },
    {
      text: ["1400–1599", "91,239 puzzles", "Solve"],
      buttons: ["Solve 1400–1599", "Delete 1400–1599"],
    },
  ]);
});

test("a part that is on its way stays in the list without the part before it", () => {
  const packages = [ready(1400, 1599), ready(1400, 1599, 2)];
  expect(offered(packages, "1400-2")).toEqual(packages);
});

test("a download that failed says so until the next step", async () => {
  const packages = [ready(1400, 1599)];
  const answers = {
    ListPuzzlePackages: () => ({ packages }),
    DownloadPuzzlePackage: () => {
      throw new Error("Could not reach Zobrist. Try again.");
    },
  };
  invoke.mockImplementation(async (_, { request }) =>
    answers[request.type as keyof typeof answers](),
  );
  const download = packageStore.download("1400-1");
  expect(packageStore.state().loading).toBe("1400-1");
  await download;
  const failed = {
    packages,
    loading: undefined,
    problem: "Could not reach Zobrist. Try again.",
  };
  expect(packageStore.state()).toMatchObject(failed);
  // The player comes back to the page.
  await packageStore.read();
  expect(packageStore.state()).toMatchObject(failed);
  packageStore.forgetProblem();
  expect(packageStore.state().problem).toBeUndefined();
});

test("a list that did not come is told until it comes", async () => {
  invoke.mockRejectedValueOnce(new Error("Could not reach Zobrist."));
  await packageStore.read();
  expect(packageStore.state().unread).toBe("Could not reach Zobrist.");
  invoke.mockResolvedValueOnce({ packages: [] });
  await packageStore.read();
  expect(packageStore.state()).toMatchObject({
    packages: [],
    unread: undefined,
  });
});
