import { Cloud } from "lucide-react";
import {
  createElement,
  type EffectCallback,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import {
  AnalysisTile,
  Answered,
  BoardIdentity,
  FaceIdentity,
  PublishAnalysis,
  StartFaceTasks,
} from "../../component";
import { Menu } from "../../controls/Menu";
import { searchMeasurements } from "../../controls/searchMeasurements";
import type { EngineOffer } from "../../generated/EngineOffer";
import type { Response } from "../../generated/Response";
import { addVariation, EngineAnalysis, followAnalysis } from "./EngineAnalysis";
import { chosenEngines, EnginesPage, EngineTools } from "./EnginesPage";
import { removeCloud, restoreCloud, useCloudLookup } from "./LichessCloud";

const ask = vi.hoisted(() => vi.fn());
vi.mock("../../ipc", () => ({ ask }));
// Static markup never sees a reply arrive, so a test can supply the answer of a finished lookup.
vi.mock("./LichessCloud", async (original) => {
  const cloud = await original<typeof import("./LichessCloud")>();
  return { ...cloud, useCloudLookup: vi.fn(cloud.useCloudLookup) };
});
// Static markup has no events, so the handler of the last rendered button stands in for a click.
const clicks = vi.hoisted(() => new Map<string, () => void>());
vi.mock("../../controls/IconButton", async (original) => {
  const { IconButton } =
    await original<typeof import("../../controls/IconButton")>();
  return {
    IconButton: (properties: Parameters<typeof IconButton>[0]) => {
      clicks.set(properties.name, properties.onClick as () => void);
      return IconButton(properties);
    },
  };
});
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useLayoutEffect: vi.fn(),
  // A store that a test does not replace keeps its real state, such as the cloud engines.
  useSyncExternalStore: vi.fn((_, current: () => unknown) => current()),
}));

type Answer = Extract<Response, { type: "Analysis" }>;

afterEach(() => {
  vi.resetAllMocks();
});

const engine = {
  name: "local-uci",
  path: "/programs/local-uci",
  installed: false,
  is_default: true,
};

function stoppedTile(
  entries: (typeof engine)[] | undefined,
  error = "",
  answered = (_: string) => true,
) {
  vi.mocked(useSyncExternalStore).mockReturnValueOnce({ entries, error });
  const tile = createElement(EngineAnalysis, {
    game: 7,
    origin: { revision: 10, place: [] },
    draw: vi.fn(),
    inCheck: false,
    focused: false,
  });
  return renderToStaticMarkup(
    createElement(Answered, { value: answered }, tile),
  );
}

test("the tile of the web app has no cloud engine", () => {
  const lichess = 'aria-label="Show Lichess line"';
  expect(stoppedTile([engine])).toContain(lichess);
  const web = stoppedTile([engine], "", (type) => type === "Analysis");
  expect(web).not.toContain(lichess);
});

test("a download leaves analysis available on the board and toolbar", () => {
  const state = {
    entries: [engine],
    pending: { type: "Download", engine: "Lc0", variant: "Dnnl" },
    error: "",
  };
  vi.mocked(useSyncExternalStore).mockImplementation((_, current) =>
    Array.isArray(current()) ? [] : state,
  );
  const tile = renderToStaticMarkup(
    createElement(EngineAnalysis, {
      game: 7,
      origin: { revision: 10, place: [] },
      draw: vi.fn(),
      inCheck: false,
      focused: false,
    }),
  );
  expect(tile).toContain('aria-label="Start engine" title="Start engine">');
  const toolbar = renderToStaticMarkup(
    createElement(EngineTools, {
      targets: [],
      add: vi.fn(),
      close: vi.fn(),
      showPage: vi.fn(),
    }),
  );
  expect(toolbar).toContain('aria-pressed="false">');
});

/** The entries that Rust sends for the offers that are installed. */
function installedEntries(offers: EngineOffer[]) {
  return offers.flatMap(({ name, installed }, index) =>
    installed
      ? [{ ...engine, name, path: installed.path, is_default: index === 0 }]
      : [],
  );
}

test("the public catalog shows build choices and only one action for each reviewed project", () => {
  const stockfish: EngineOffer = {
    engine: "Stockfish",
    name: "Stockfish",
    version: "19",
    platform: "Windows x64",
    source:
      "https://github.com/official-stockfish/Stockfish/releases/tag/sf_19",
    builds: [{ variant: "Universal", bytes: 81431614 }],
    installed: null,
  };
  const leela: EngineOffer = {
    engine: "Lc0",
    name: "Leela Chess Zero",
    version: "0.32.1",
    platform: "Windows x64",
    source: "https://github.com/LeelaChessZero/lc0/releases/tag/v0.32.1",
    builds: [
      { variant: "Dnnl", bytes: 24001097 },
      { variant: "Cuda12", bytes: 581970338 },
    ],
    installed: null,
  };
  const render = (offers: EngineOffer[], extra: object = {}) => {
    vi.mocked(useSyncExternalStore).mockReturnValueOnce({
      entries: installedEntries(offers),
      offers,
      error: "",
      ...extra,
    });
    return renderToStaticMarkup(createElement(EnginesPage));
  };
  const page = render([stockfish, leela]);
  expect(page).not.toContain("more engine");
  expect(page).toContain('aria-label="Install Stockfish"');
  expect(page).toContain('aria-label="Install Leela Chess Zero"');
  expect(page).toContain("81.4 MB");
  expect(page).toContain("CPU · DNNL");
  expect(page).toContain("GPU · CUDA 12");
  expect(page).toContain("Cloud engines");
  expect(page).not.toContain("Planned");
  expect(page).toContain("Lichess Engine");
  expect(page).toContain("Local engines");
  expect(page.indexOf("Local engines")).toBeLessThan(
    page.indexOf("Cloud engines"),
  );
  const cloud = page.slice(page.indexOf("Cloud engines"));
  expect(cloud).toContain("Lichess Engine");
  expect(cloud).toContain(">Free</small>");
  expect(cloud).not.toContain("Make default");
  expect(cloud).toContain('aria-label="About Lichess Engine"');
  expect(cloud).toContain("position (FEN)");
  expect(cloud).not.toContain("Use Lichess Engine by default");
  expect(cloud).toContain('aria-label="Remote engines"');
  const remote = cloud.slice(cloud.indexOf('aria-label="Remote engines"'));
  expect(remote).toContain("Paid remote analysis is not available yet.");
  expect(remote).not.toContain("<button");
  expect(page).toContain("local engine");
  expect(ask).not.toHaveBeenCalled();
  const pending = render([stockfish, leela], {
    pending: { type: "Download", engine: "Stockfish", variant: "Universal" },
  });
  expect(pending).toContain("Cancel download");
  expect(pending).not.toContain('aria-label="Install Stockfish"');
  const current = render([
    {
      ...stockfish,
      installed: {
        variant: "Universal",
        path: "/a",
        version: "19",
        update: false,
      },
    },
    { ...leela, builds: [], platform: "Linux x64" },
  ]);
  expect(current).toContain("Installed");
  expect(current).not.toContain('aria-label="Install Stockfish"');
  expect(current).toContain("No download for Linux x64. Use Add engine…");
  const mac = render([
    {
      ...leela,
      version: "0.32.0",
      builds: [{ variant: "Metal", bytes: 29044137 }],
      platform: "macOS ARM64",
    },
  ]);
  expect(mac).toContain("GPU · Metal");
  expect(mac).toContain("29 MB");
  expect(mac).toContain("graphics processor of your Mac");
  expect(mac).not.toContain("Both Windows packages");
  expect(mac).toContain('aria-label="Install Leela Chess Zero"');
  expect(current).not.toContain('aria-label="Install Leela Chess Zero"');
  const update = render([
    {
      ...stockfish,
      installed: {
        variant: "Universal",
        path: "/a",
        version: "18",
        update: true,
      },
    },
    {
      ...leela,
      installed: {
        variant: "Dnnl",
        path: "/b",
        version: "0.32.0",
        update: true,
      },
    },
  ]);
  expect(update).toContain('aria-label="Update Stockfish"');
  expect(update).toContain('aria-label="Update Leela Chess Zero"');
  expect(update).toContain("Update all");
});

test("Engines starts with the heading of its first section, with no toolbar above it, and keeps Add engine under Local engines", () => {
  vi.mocked(useSyncExternalStore).mockReturnValueOnce({
    entries: [],
    offers: [
      {
        engine: "Stockfish",
        name: "Stockfish",
        version: "19",
        platform: "Windows x64",
        source: "https://example.test/19",
        builds: [{ variant: "Universal", bytes: 81431614 }],
        installed: null,
      },
    ],
    error: "",
  });
  const page = renderToStaticMarkup(createElement(EnginesPage));
  expect(page).toMatch(
    /^<section[^>]* aria-label="Engines"><section aria-label="Local engines"><div[^>]*><h2>/,
  );
  expect(page).not.toContain('role="toolbar"');
  const local = page.slice(
    page.indexOf("Local engines"),
    page.indexOf("Cloud engines"),
  );
  expect(local).toContain("Add engine…");
  expect(ask).not.toHaveBeenCalled();
});

test("a card shows an Elo rating only for the exact release that a rating list tested", () => {
  const offer = (
    engine: EngineOffer["engine"],
    name: string,
    version: string,
  ): EngineOffer => ({
    engine,
    name,
    version,
    platform: "Windows x64",
    source: `https://example.test/${version}`,
    builds: [{ variant: "Universal", bytes: 81431614 }],
    installed: null,
  });
  const render = (offers: EngineOffer[]) => {
    vi.mocked(useSyncExternalStore).mockReturnValueOnce({
      entries: [],
      offers,
      error: "",
    });
    return renderToStaticMarkup(createElement(EnginesPage));
  };
  const rated = render([offer("Stockfish", "Stockfish", "19")]);
  expect(rated).toContain("<strong>3628</strong> Elo</span>");
  expect(rated).toContain("Run on this computer · Elo from CCRL 40/15</span>");
  expect(rated).toContain(
    "<dt>Rating</dt><dd>3628 Elo (+10 −10), comparable only within this list</dd>",
  );
  expect(rated).toContain("<dt>List</dt><dd>CCRL 40/15, 24 December 2026</dd>");
  expect(rated).toContain(
    "<dt>Tested</dt><dd>Stockfish 19 64-bit, 1,805 games</dd>",
  );
  expect(rated).toContain(
    "<dt>Conditions</dt><dd>40 moves in 15 minutes, scaled to an Intel i7-4770K. Ponder off, general opening book up to 12 moves.</dd>",
  );
  expect(rated).toContain(
    "<dt>Source</dt><dd>computerchess.org.uk/4040/rating_list_all.html</dd>",
  );
  for (const [engine, name, version] of [
    ["Stockfish", "Stockfish", "18"],
    ["Stockfish", "Stockfish", "19.1"],
    ["Lc0", "Leela Chess Zero", "0.32.1"],
    ["Lc0", "Leela Chess Zero", "19"],
  ] as const) {
    const unmatched = render([offer(engine, name, version)]);
    expect(unmatched).not.toContain("Elo");
    expect(unmatched).not.toContain("CCRL");
    expect(unmatched).not.toContain("<dl");
    expect(unmatched).toContain(`aria-label="Install ${name}"`);
    expect(unmatched).toContain(
      `<button type="button" title="About ${name}" aria-label="About ${name}" aria-haspopup="dialog">`,
    );
    expect(unmatched).toContain(`<h3>${name} ${version}</h3>`);
    expect(unmatched).toContain(`GPL v3 · example.test/${version}`);
  }
  expect(ask).not.toHaveBeenCalled();
});

// An engine, its displayed name and version, its Elo, margin and games on the list, and its license.
const ratedExtras = [
  ["Reckless", "Reckless", "0.9.0", 3620, 8, "3,529", "AGPL v3"],
  ["PlentyChess", "PlentyChess", "8.0.0", 3616, 9, "2,616", "GPL v3"],
  ["Coda", "Coda", "0.9.5", 3612, 14, "994", "GPL v3"],
  ["Pawnocchio", "pawnocchio", "2.0.1", 3611, 8, "3,064", "GPL v3"],
  ["Hobbes", "Hobbes", "4.0", 3610, 13, "1,159", "MIT"],
  ["Viridithas", "Viridithas", "20.0.0", 3609, 8, "3,098", "MIT"],
  ["Crownd", "Crownd", "1.0", 3608, 15, "803", "GPL v3"],
  ["Cinder", "Cinder", "0.6.1", 3607, 11, "1,760", "GPL v3"],
  ["Stormphrax", "Stormphrax", "8.0.0", 3607, 8, "3,181", "GPL v3"],
  ["Berserk", "Berserk", "14", 3600, 9, "2,266", "GPL v3"],
] as const;

function renderExtras(
  offers: Pick<EngineOffer, "engine" | "name" | "version">[],
) {
  vi.mocked(useSyncExternalStore).mockReturnValueOnce({
    entries: [],
    offers: offers.map((offer) => ({
      ...offer,
      platform: "Linux x64",
      source: `https://example.test/${offer.version}`,
      builds: [{ variant: "Cpu", bytes: 64964984 }],
      installed: null,
    })),
    error: "",
  });
  return renderToStaticMarkup(createElement(EnginesPage));
}

test.each(ratedExtras)(
  "%s shows its approximate rating, test evidence and license",
  (engine, name, version, elo, margin, games, license) => {
    const page = renderExtras([{ engine, name, version }]);
    expect(page).toContain(`<strong>${elo}</strong> Elo</span>`);
    expect(page).toContain("Run on this computer · Elo from CCRL 40/15</span>");
    expect(page).toContain(`aria-label="About ${name}" aria-haspopup="dialog"`);
    expect(page).toContain(
      `<dt>Rating</dt><dd>${elo} Elo (+${margin} −${margin}), comparable only within this list</dd>`,
    );
    expect(page).toContain(
      "<dt>List</dt><dd>CCRL 40/15, 24 December 2026</dd>",
    );
    expect(page).toContain(
      `<dt>Tested</dt><dd>${name} ${version} 64-bit, ${games} games</dd>`,
    );
    expect(page).toContain("<dt>Conditions</dt><dd>40 moves in 15 minutes");
    expect(page).toContain(
      "<dt>Source</dt><dd>computerchess.org.uk/4040/rating_list_all.html</dd>",
    );
    expect(page).toContain(`<span>${license} · example.test/${version}</span>`);

    const other = renderExtras([{ engine, name, version: `${version}.1` }]);
    expect(other).toContain("Unrated");
    expect(other).not.toContain("Elo");
    expect(other).not.toContain("<dl");
    expect(other).toContain(
      `<span>${license} · example.test/${version}.1</span>`,
    );
    expect(ask).not.toHaveBeenCalled();
  },
);

test("the extra engines run from the highest rating to the lowest with unrated releases last", () => {
  const offers = ratedExtras.map(([engine, name, version]) => ({
    engine,
    name,
    version,
  }));
  const names = (page: string) =>
    [...page.matchAll(/aria-label="Install ([^"]+)"/g)].map(([, name]) => name);
  const ratings = (page: string) =>
    [...page.matchAll(/<strong>(\d+)<\/strong> Elo/g)].map(([, elo]) =>
      Number(elo),
    );
  const reversed = renderExtras(offers.toReversed());
  expect(names(reversed)).toHaveLength(offers.length);
  expect(ratings(reversed)).toEqual([
    3620, 3616, 3612, 3611, 3610, 3609, 3608, 3607, 3607, 3600,
  ]);
  const untested = offers.map((offer) =>
    offer.engine === "Reckless" ? { ...offer, version: "0.10.0" } : offer,
  );
  expect(names(renderExtras(untested))).toEqual([
    "PlentyChess",
    "Coda",
    "pawnocchio",
    "Hobbes",
    "Viridithas",
    "Crownd",
    "Cinder",
    "Stormphrax",
    "Berserk",
    "Reckless",
  ]);
});

test("every catalog engine has a local logo or the first letter of its name", () => {
  const page = renderExtras([
    { engine: "Stockfish", name: "Stockfish", version: "19" },
    { engine: "Lc0", name: "Leela Chess Zero", version: "0.32.1" },
    ...ratedExtras.map(([engine, name, version]) => ({
      engine,
      name,
      version,
    })),
  ]);
  const logos = [...page.matchAll(/<img[^>]* src="([^"]+)"/g)].map(
    ([, source]) => source?.split("/").at(-1),
  );
  expect(logos).toEqual([
    "stockfish.png",
    "leela.png",
    "pawnocchio.png",
    "cinder.png",
  ]);
  const letters = [
    ...page.matchAll(/<span[^>]* aria-hidden="true">(\w)<\/span>/g),
  ].map(([, letter]) => letter);
  expect(letters).toEqual(["R", "P", "C", "H", "V", "C", "S", "B"]);
});

test.each([
  ["Lichess Engine", "ChessDB"],
  ["ChessDB", "Lichess"],
] as const)(
  "%s stays free with the other one off and can never be the default",
  (name, off) => {
    vi.mocked(useSyncExternalStore)
      .mockReturnValueOnce({ entries: [], error: "" })
      .mockReturnValueOnce([off]);
    const page = renderToStaticMarkup(createElement(EnginesPage));
    expect(page).toContain(`<strong>${name}</strong><small>Free</small>`);
    expect(page.match(/>Free<\/small>/g)).toHaveLength(2);
    expect(page).not.toContain(">Default</span>");
    expect(page).not.toContain("Make default");
  },
);

test("the engines without a card sit in a collapsed list below the cards and share their download state", () => {
  const reckless: EngineOffer = {
    engine: "Reckless",
    name: "Reckless",
    version: "0.9.0",
    platform: "Linux x64",
    source:
      "https://github.com/codedeliveryservice/Reckless/releases/tag/v0.9.0",
    builds: [{ variant: "Cpu", bytes: 64964984 }],
    installed: null,
  };
  const featured = (engine: "Stockfish" | "Lc0"): EngineOffer => ({
    ...reckless,
    engine,
    name: engine,
  });
  // Stockfish and Leela take the two cards, so Reckless is left for the list.
  const render = (offer: EngineOffer, extra: object = {}) => {
    const offers = [featured("Stockfish"), featured("Lc0"), offer];
    vi.mocked(useSyncExternalStore).mockReturnValueOnce({
      entries: installedEntries(offers),
      offers,
      error: "",
      ...extra,
    });
    return renderToStaticMarkup(createElement(EnginesPage));
  };
  const catalogMarkup = (page: string) => {
    const name = page.indexOf("1 more engine<");
    const label = page.indexOf('aria-label="More engines"');
    const cloud = page.indexOf("Cloud engines");
    expect(name).toBeGreaterThan(0);
    expect(name).toBeLessThan(label);
    expect(label).toBeLessThan(cloud);
    return {
      trigger: page.slice(
        page.lastIndexOf("<button", name),
        page.indexOf("</button>", name),
      ),
      list: page.slice(page.lastIndexOf("<", label), cloud),
    };
  };
  expect(render({ ...reckless, builds: [] })).not.toContain("more engine");
  const page = render(reckless);
  expect(page.match(/<article/g)).toHaveLength(2);
  expect(page.lastIndexOf("</article>")).toBeLessThan(
    page.indexOf("1 more engine<"),
  );
  const { trigger, list } = catalogMarkup(page);
  expect(trigger).toContain('aria-expanded="false"');
  expect(trigger).not.toContain("aria-haspopup");
  expect(trigger).not.toContain("Downloading");
  const controlled = /aria-controls="([^"]+)"/.exec(trigger)?.[1];
  expect(controlled).toBeTruthy();
  const container = list.slice(0, list.indexOf(">"));
  expect(container.startsWith("<section ")).toBe(true);
  expect(container).toContain(`id="${controlled}"`);
  expect(container).toContain('hidden=""');
  expect(list).toContain("0.9.0");
  expect(list).toContain("65 MB");
  expect(list).toContain('aria-label="Install Reckless"');
  expect(list).not.toContain('aria-label="Install Stockfish"');
  const pending = catalogMarkup(
    render(reckless, {
      pending: { type: "Download", engine: "Reckless", variant: "Cpu" },
    }),
  );
  expect(pending.trigger).toContain('aria-expanded="false"');
  expect(pending.trigger).toContain("Downloading Reckless…");
  expect(pending.list).toContain('hidden=""');
  expect(pending.list).toContain('<progress aria-label="Download"');
  expect(pending.list).toContain("Cancel download");
  expect(pending.list).not.toContain('aria-label="Install Reckless"');
  const failed = catalogMarkup(
    render(reckless, {
      error: "Download failed.",
      retry: "Reckless",
    }),
  );
  expect(failed.list).toContain("Download failed.");
  expect(failed.list).toContain('aria-label="Retry Reckless"');
  const installed = {
    path: "/programs/reckless",
    variant: "Cpu",
    version: "0.9.0",
    update: false,
  } as const;
  const current = render({ ...reckless, installed });
  expect(current).toContain(">Installed</span>");
  expect(current).toContain("<strong>Reckless</strong><span>0.9.0</span>");
  expect(current).not.toContain('aria-label="Install Reckless"');
  const update = render({
    ...reckless,
    installed: { ...installed, version: "0.8.0", update: true },
  });
  expect(update).toContain('aria-label="Update Reckless"');
  expect(ask).not.toHaveBeenCalled();
});

test("the cards of installed engines leave room for suggestions only up to two", () => {
  const offers = [
    offeredStockfish,
    { ...offeredStockfish, engine: "Lc0", name: "Leela", builds: [] } as const,
    offeredReckless,
  ];
  const own = (path: string, is_default = false) => ({
    ...engine,
    name: path,
    path,
    is_default,
  });
  const cards = (entries: object[]) => {
    vi.mocked(useSyncExternalStore).mockReturnValueOnce({
      entries,
      offers,
      error: "",
    });
    const page = renderToStaticMarkup(createElement(EnginesPage));
    return {
      local: page.match(/<li /g)?.length ?? 0,
      suggested: [...page.matchAll(/<article[^>]* data-engine="(\w+)"/g)].map(
        ([, name]) => name,
      ),
      listed: [...page.matchAll(/<div[^>]* data-engine="(\w+)"/g)].map(
        ([, name]) => name,
      ),
    };
  };
  // Leela has no download for this computer, so it never takes a card.
  expect(cards([])).toEqual({
    local: 0,
    suggested: ["Stockfish", "Reckless"],
    listed: ["Lc0"],
  });
  expect(cards([own("/a", true)])).toEqual({
    local: 1,
    suggested: ["Stockfish"],
    listed: ["Reckless", "Lc0"],
  });
  expect(cards([own("/a", true), own("/b"), own("/c")])).toEqual({
    local: 3,
    suggested: [],
    listed: ["Stockfish", "Reckless", "Lc0"],
  });
});

test("the card of an installed engine shows its result, its update and its controls", () => {
  const installed = {
    path: "/programs/stockfish",
    variant: "Universal",
    version: "18",
    update: true,
  } as const;
  const card = (extra: object, state: object = {}) => {
    vi.mocked(useSyncExternalStore).mockReturnValueOnce({
      entries: [{ ...engine, path: installed.path, ...extra }],
      offers: [{ ...offeredStockfish, installed }],
      error: "",
      ...state,
    });
    const page = renderToStaticMarkup(createElement(EnginesPage));
    return page.slice(page.indexOf("<li"), page.indexOf("</li>"));
  };
  const ready = card({ test: { type: "Ready", name: "Stockfish 18" } });
  expect(ready).toContain("<strong>Stockfish</strong><span>18</span>");
  expect(ready).toContain(">Default</span>");
  expect(ready).toContain("</svg>Ready</span>");
  expect(ready).toContain('aria-label="Update Stockfish"');
  expect(ready).toContain('aria-label="Settings for Stockfish"');
  expect(ready).toContain('aria-label="More for Stockfish"');
  expect(ready).not.toContain("Make default");
  // The list tested version 19, so version 18 has no rating.
  expect(ready).toContain(">Unrated</span>");
  const failed = card({ test: { type: "Failed", message: "No answer." } });
  expect(failed).toContain('<span role="alert">No answer.</span>');
  const pending = {
    type: "Download",
    engine: "Stockfish",
    variant: "Universal",
  };
  const updating = card({}, { pending });
  expect(updating).toContain('aria-label="Cancel download"');
  expect(updating).not.toContain('aria-label="Update Stockfish"');
});

const offeredStockfish: EngineOffer = {
  engine: "Stockfish",
  name: "Stockfish",
  version: "19",
  platform: "Linux x64",
  source: "https://github.com/official-stockfish/Stockfish/releases/tag/sf_19",
  builds: [{ variant: "Universal", bytes: 81431614 }],
  installed: null,
};
const offeredReckless: EngineOffer = {
  engine: "Reckless",
  name: "Reckless",
  version: "0.9.0",
  platform: "Linux x64",
  source: "https://github.com/codedeliveryservice/Reckless/releases/tag/v0.9.0",
  builds: [{ variant: "Cpu", bytes: 65000000 }],
  installed: null,
};

function setupTile(extra: object = {}) {
  vi.mocked(useSyncExternalStore).mockReturnValueOnce({
    entries: [],
    offers: [offeredReckless, offeredStockfish],
    error: "",
    ...extra,
  });
  return renderToStaticMarkup(
    createElement(EngineAnalysis, {
      game: 7,
      origin: { revision: 10, place: [] },
      draw: vi.fn(),
      inCheck: false,
      focused: false,
    }),
  );
}

test("an empty tile installs an engine from the catalog and names its size and license", () => {
  const markup = setupTile();
  expect(markup).toContain('aria-label="Install Stockfish"');
  expect(markup).toContain("81.4 MB");
  expect(markup).toContain("3628");
  expect(markup).toContain("GPL v3");
  expect(markup).toContain('<option value="Reckless">Reckless 0.9.0</option>');
  expect(markup).toContain("Add engine…");
  expect(markup).not.toContain("Install engine…");
  expect(markup).not.toContain('role="alert"');
  expect(markup).not.toContain('aria-label="Start engine"');
  expect(ask).not.toHaveBeenCalled();
});

test("an empty tile follows the engine that is downloading", () => {
  const markup = setupTile({
    pending: { type: "Download", engine: "Reckless", variant: "Cpu" },
  });
  expect(markup).toContain("<strong>Reckless</strong> 0.9.0");
  expect(markup).toContain('<progress aria-label="Download"');
  expect(markup).toContain('aria-label="Cancel download"');
  expect(markup).not.toContain('aria-label="Install');
});

test("an empty tile tells once why an install failed and offers Retry", () => {
  const markup = setupTile({ error: "Download failed.", retry: "Reckless" });
  expect(markup.match(/Download failed\./g)).toHaveLength(1);
  expect(markup).toContain('role="alert"');
  expect(markup).toContain('aria-label="Retry Reckless"');
});

test("an empty tile without a package for the computer still adds a program", () => {
  const markup = setupTile({
    offers: [{ ...offeredStockfish, builds: [] }],
  });
  expect(markup).toContain("There is no engine to download for this computer.");
  expect(markup).toContain("Add engine…");
  expect(markup).not.toContain("<select");
});

test("the empty engine tile has no dormant lookup controls", () => {
  const markup = stoppedTile([]);
  expect(markup).not.toContain("Lichess");
  expect(markup).not.toContain("Auto…");
  expect(ask).not.toHaveBeenCalled();
});

test("the toolbar keeps its CPU icon beside the cloud engines", () => {
  vi.mocked(useSyncExternalStore)
    .mockReturnValueOnce({ entries: [], error: "" })
    .mockReturnValueOnce([]);
  const toolbar = renderToStaticMarkup(
    createElement(EngineTools, {
      targets: [],
      add: vi.fn(),
      close: vi.fn(),
      showPage: vi.fn(),
    }),
  );
  expect(toolbar).toContain("lucide-cpu");
  expect(toolbar).not.toContain("lucide-cloud");
});

test.each([true, false])(
  "the Lichess icon follows its label when checked is %s",
  (checked) => {
    const markup = renderToStaticMarkup(
      createElement(Menu, {
        name: "Engine options",
        entries: [
          {
            name: "Lichess Engine",
            trailingIcon: Cloud,
            checked,
            disabled: false,
            run: vi.fn(),
          },
        ],
        placement: { titles: { current: null } },
        onClose: vi.fn(),
      }),
    );
    expect(markup).toContain("lucide-cloud");
    expect(markup.indexOf(">Lichess Engine")).toBeGreaterThan(0);
    expect(markup.indexOf(">Lichess Engine")).toBeLessThan(
      markup.indexOf("lucide-cloud"),
    );
  },
);

test("a failed inventory lookup offers Retry and leaves the selection alone", () => {
  const markup = stoppedTile(undefined, "Cannot read the engine list.");
  expect(markup).toContain("Cannot read the engine list.");
  expect(markup).toContain("Retry");
  expect(markup).not.toContain("Install engine…");
  expect(markup).not.toContain('aria-label="Start engine"');
  vi.mocked(useSyncExternalStore).mockReturnValueOnce({
    entries: undefined,
    error: "Cannot read the engine list.",
  });
  const page = renderToStaticMarkup(createElement(EnginesPage));
  expect(page).toContain("Cannot read the engine list.");
  expect(page).toContain("Retry");
});

test("the stopped tile identifies the selected program and its settings", () => {
  const markup = stoppedTile([engine]);
  expect(markup).toContain("local-uci</h2>");
  expect(markup).toContain('aria-label="Settings for local-uci"');
  expect(markup).toContain('aria-label="Start engine"');
  expect(markup).toContain('aria-label="Show Lichess line"');
  expect(markup).toContain('aria-pressed="false"');
  expect(ask).not.toHaveBeenCalled();
});

test("the stopped tile uses the local default even when it is listed second", () => {
  const markup = stoppedTile([
    { ...engine, is_default: false },
    { ...engine, name: "second", path: "/programs/second" },
  ]);
  expect(markup).toContain("second</h2>");
  expect(markup).toContain('aria-label="Settings for second"');
  expect(markup).not.toContain('aria-label="Settings for local-uci"');
});

test("the selected path stays fixed until Rust has answered Start", async () => {
  const second = { ...engine, path: "/other/local-uci", is_default: false };
  vi.mocked(useSyncExternalStore).mockImplementation((_, current) =>
    Array.isArray(current())
      ? []
      : Object.assign({}, current(), { entries: [engine, second] }),
  );
  const page = () => renderToStaticMarkup(createElement(EnginesPage));
  const origin = { revision: 10, place: [] };
  ask.mockResolvedValue({
    type: "Analysis",
    snapshot: { game: 7, ...origin, generation: 1, state: { type: "Stopped" } },
  });
  const search = followAnalysis(7, origin, 2, vi.fn());
  try {
    expect(page()).toContain(
      'disabled="" aria-describedby="engine-1">Make default',
    );
  } finally {
    search.stop();
    await Promise.resolve();
  }
  expect(page()).toContain(
    'type="button" aria-describedby="engine-1">Make default',
  );
});

test("revealing an engine through Compare or Split waits for Start", () => {
  const effects: EffectCallback[] = [];
  vi.mocked(useLayoutEffect).mockImplementation((effect) => {
    effects.push(effect);
  });
  ask.mockReturnValue(new Promise(() => {}));
  vi.mocked(useSyncExternalStore).mockReturnValueOnce({
    entries: [engine],
    error: "",
  });
  const markup = renderToStaticMarkup(
    createElement(
      StartFaceTasks,
      { value: false },
      createElement(EngineAnalysis, {
        game: 7,
        origin: { revision: 10, place: [] },
        draw: vi.fn(),
        inCheck: false,
        focused: false,
      }),
    ),
  );
  const cleanups = effects.map((effect) => effect());
  try {
    expect(markup).toContain('aria-label="Start engine"');
    expect(ask).not.toHaveBeenCalled();
  } finally {
    for (const cleanup of cleanups) cleanup?.();
  }
});

test("duplicate and refused variations give feedback without redrawing the game", async () => {
  const row: Answer["snapshot"] = {
    game: 7,
    generation: 2,
    revision: 10,
    place: [0],
    state: { type: "Stopped" },
  };
  const draw = vi.fn();
  ask.mockResolvedValueOnce({ answer: { type: "Present" } });
  expect(await addVariation(row, ["e7e5"], draw)).toBe("Already in notation.");
  ask.mockResolvedValueOnce({ answer: { type: "Refused" } });
  expect(await addVariation(row, ["c7c5"], draw)).toBe(
    "Variation no longer available.",
  );
  expect(draw).not.toHaveBeenCalled();
  expect(ask).toHaveBeenLastCalledWith({
    type: "AddEngineVariation",
    game: 7,
    generation: 2,
    revision: 10,
    place: [0],
    moves: ["c7c5"],
  });
  ask.mockResolvedValueOnce({
    answer: { type: "Added", picture: { revision: 10 } },
  });
  expect(await addVariation(row, ["d7d5"], draw)).toBeUndefined();
  expect(draw).toHaveBeenCalledExactlyOnceWith({ revision: 10 }, row);
});

test("the header shows only measured depth and speed, and the threads", () => {
  expect(
    searchMeasurements({
      depth: 30,
      nodes: null,
      nodesPerSecond: 7_555_000,
      threads: 6,
    }),
  ).toBe("depth 30 · 7,555 kN/s · 6 threads");
  expect(
    searchMeasurements({
      depth: 8,
      nodes: null,
      nodesPerSecond: null,
      threads: 1,
    }),
  ).toBe("depth 8 · 1 thread");
  expect(
    searchMeasurements({
      depth: null,
      nodes: null,
      nodesPerSecond: 7_555_000,
      threads: null,
    }),
  ).toBe("7,555 kN/s");
  expect(
    searchMeasurements({
      depth: 8,
      nodes: null,
      nodesPerSecond: null,
      threads: null,
    }),
  ).toBe("depth 8");
  expect(
    searchMeasurements({
      depth: null,
      nodes: null,
      nodesPerSecond: null,
      threads: null,
    }),
  ).toBe("");
  expect(
    searchMeasurements({
      depth: null,
      nodes: null,
      nodesPerSecond: 345,
      threads: null,
    }),
  ).toBe("345 N/s");
  expect(
    searchMeasurements({
      depth: 8,
      nodes: 25_310_000,
      nodesPerSecond: 1_100_000,
      threads: null,
    }),
  ).toBe("depth 8 · 25,310 kN · 1,100 kN/s");
});

test("only the start of a run asks for the threat", async () => {
  ask.mockClear();
  ask.mockReturnValue(new Promise(() => {}));
  const origin = { revision: 10, place: [] };
  const search = followAnalysis(
    7,
    origin,
    2,
    vi.fn(),
    "Engine A",
    1,
    undefined,
    10,
  );
  search.stop();
  expect(ask.mock.calls).toEqual([
    [expect.objectContaining({ action: "Start", threat: 10 })],
    [expect.not.objectContaining({ threat: 10 })],
  ]);
});

test("only the start of a run asks for the threat", async () => {
  ask.mockClear();
  ask.mockReturnValue(new Promise(() => {}));
  const origin = { revision: 10, place: [] };
  const search = followAnalysis(
    7,
    origin,
    2,
    vi.fn(),
    "Engine A",
    1,
    undefined,
    10,
  );
  search.stop();
  expect(ask.mock.calls).toEqual([
    [expect.objectContaining({ action: "Start", threat: 10 })],
    [expect.not.objectContaining({ threat: 10 })],
  ]);
});

test("a poll from the first visit cannot put its lines on the board after the player returns", async () => {
  vi.useFakeTimers();
  const shown: Answer["snapshot"][] = [];
  let answer = (_response: Answer) => {};
  ask.mockImplementation(
    () =>
      new Promise<Answer>((resolve) => {
        answer = resolve;
      }),
  );
  const search = followAnalysis(7, { revision: 10, place: [] }, 2, (snapshot) =>
    shown.push(snapshot),
  );
  try {
    const start = shown[0];
    if (!start) throw new Error("The board did not start the engine.");
    const { generation } = start;
    function lines(revision: number, evaluation: string): Answer {
      return {
        type: "Analysis",
        snapshot: {
          game: 7,
          revision,
          place: [],
          generation,
          state: {
            type: "Searching",
            name: "Engine A",
            depth: 30,
            nodes: null,
            nodes_per_second: 7_555_000,
            threads: null,
            hash: null,
            line_count: 2,
            maximum_lines: 5,
            lines: [
              {
                evaluation,
                chances: null,
                notation: "1. e4 e5",
                moves: ["e2e4", "e7e5"],
                steps: [],
              },
            ],
            ending: null,
          },
        },
      };
    }

    answer(lines(10, "+0.34"));
    await Promise.resolve();
    await vi.advanceTimersToNextTimerAsync();
    expect(shown.at(-1)).toEqual(lines(10, "+0.34").snapshot);
    expect(ask).toHaveBeenLastCalledWith({
      type: "Analysis",
      game: 7,
      action: "Status",
      line_count: 2,
      generation,
    });

    search.follow({ revision: 11, place: [0] }, 2);
    search.follow({ revision: 12, place: [] }, 2);
    expect(shown.at(-1)?.state).toEqual({
      type: "Searching",
      name: "Engine A",
      depth: null,
      nodes: null,
      nodes_per_second: null,
      threads: null,
      hash: null,
      line_count: 2,
      maximum_lines: 5,
      lines: [],
      ending: null,
    });
    expect(ask).toHaveBeenCalledTimes(2);
    answer(lines(10, "+9.99"));
    await Promise.resolve();
    expect(shown.at(-1)?.state).toEqual({
      type: "Searching",
      name: "Engine A",
      depth: null,
      nodes: null,
      nodes_per_second: null,
      threads: null,
      hash: null,
      line_count: 2,
      maximum_lines: 5,
      lines: [],
      ending: null,
    });
    expect(ask).toHaveBeenCalledTimes(3);
    answer(lines(12, "+0.41"));
    await Promise.resolve();
    expect(shown.at(-1)).toEqual(lines(12, "+0.41").snapshot);

    await vi.advanceTimersToNextTimerAsync();
    const last = shown.length;
    const late = answer;
    search.stop();
    expect(ask).toHaveBeenLastCalledWith({
      type: "Analysis",
      game: 7,
      action: "Stop",
      line_count: 2,
      generation,
    });
    late(lines(12, "+8.88"));
    await Promise.resolve();
    expect(shown).toHaveLength(last);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    search.stop();
    vi.useRealTimers();
  }
});

test("idle headers use installed versions and recognized binary names without a probe", () => {
  const local = (name: string) => ({ ...engine, name, path: `/bin/${name}` });
  expect(
    stoppedTile([local("stockfish-windows-x86-64-universal.exe")]),
  ).toContain("Stockfish</h2>");
  expect(stoppedTile([local("stockfish_17.1_win_x64_avx2.exe")])).toContain(
    "Stockfish 17.1</h2>",
  );
  const tested = {
    ...local("stockfish.exe"),
    test: { type: "Ready", name: "Stockfish 18", author: null },
  };
  expect(stoppedTile([tested])).toContain("Stockfish 18</h2>");
  expect(stoppedTile([{ ...tested, ...local("My engine") }])).toContain(
    "My engine</h2>",
  );
  expect(stoppedTile([local("lc0.exe")])).toContain("Leela Chess Zero</h2>");
  expect(stoppedTile([local("stockfish-personal.exe")])).toContain(
    "stockfish-personal.exe</h2>",
  );
  expect(stoppedTile([local("custom.exe")])).toContain("custom.exe</h2>");
  vi.mocked(useSyncExternalStore).mockReturnValueOnce({
    entries: [local("lc0.exe")],
    error: "",
    offers: [
      {
        name: "Leela Chess Zero",
        version: "0.32.1",
        installed: { path: "/bin/lc0.exe", version: "0.32.0" },
      },
    ],
  });
  const tile = renderToStaticMarkup(
    createElement(EngineAnalysis, {
      game: 7,
      origin: { revision: 10, place: [] },
      draw: vi.fn(),
      inCheck: false,
      focused: false,
    }),
  );
  expect(tile).toContain("Leela Chess Zero 0.32.0</h2>");
  expect(ask).not.toHaveBeenCalled();
});

test("the main button can reopen the tile while the first inventory read is pending", () => {
  vi.mocked(useSyncExternalStore).mockReturnValueOnce({
    pending: { type: "List" },
    error: "",
  });
  const button = renderToStaticMarkup(
    createElement(EngineTools, {
      targets: [],
      add: vi.fn(),
      close: vi.fn(),
      showPage: vi.fn(),
    }),
  );
  expect(button).toContain('aria-pressed="false">');
  expect(ask).not.toHaveBeenCalled();
});

test("opening Lichess Engine explicitly starts analysis without a local default or a prompt", async () => {
  vi.useFakeTimers();
  ask.mockResolvedValue({ answer: { type: "Missing" } });
  const effects: EffectCallback[] = [];
  const publish = vi.fn();
  const tile = {};
  vi.mocked(useLayoutEffect).mockImplementation((effect) => {
    effects.push(effect);
  });
  vi.mocked(useSyncExternalStore)
    .mockReturnValueOnce({ entries: [], error: "" })
    .mockReturnValueOnce([]);
  chosenEngines.set(tile, "Lichess");
  const markup = renderToStaticMarkup(
    createElement(
      PublishAnalysis,
      { value: publish },
      createElement(
        FaceIdentity,
        { value: tile },
        createElement(EngineAnalysis, {
          game: 7,
          origin: { revision: 10, place: [] },
          draw: vi.fn(),
          inCheck: false,
          focused: false,
        }),
      ),
    ),
  );
  const cleanups = effects.map((effect) => effect());
  try {
    expect(markup).toContain("Lichess Engine");
    expect(markup).toContain('aria-label="Stop engine"');
    expect(markup).not.toContain("Allow auto updates");
    expect(markup).not.toContain("Manual only");
    expect(markup).not.toContain("Set up an engine");
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      tile,
      expect.objectContaining({ engine: "Lichess", running: true }),
    );
    expect(ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(ask).toHaveBeenCalledExactlyOnceWith({
      type: "LookupCloud",
      game: 7,
      revision: 10,
      provider: "Lichess",
    });
  } finally {
    for (const cleanup of cleanups) cleanup?.();
    vi.useRealTimers();
  }
});

test("opening ChessDB offers more lines and sends the position only to ChessDB", async () => {
  vi.useFakeTimers();
  ask.mockResolvedValue({ answer: { type: "Missing" } });
  const effects: EffectCallback[] = [];
  const publish = vi.fn();
  const tile = {};
  vi.mocked(useLayoutEffect).mockImplementation((effect) => {
    effects.push(effect);
  });
  vi.mocked(useSyncExternalStore)
    .mockReturnValueOnce({ entries: [engine], error: "" })
    .mockReturnValueOnce([]);
  chosenEngines.set(tile, "ChessDB");
  const markup = renderToStaticMarkup(
    createElement(
      PublishAnalysis,
      { value: publish },
      createElement(
        FaceIdentity,
        { value: tile },
        createElement(EngineAnalysis, {
          game: 7,
          origin: { revision: 10, place: [] },
          draw: vi.fn(),
          inCheck: false,
          focused: false,
        }),
      ),
    ),
  );
  const cleanups = effects.map((effect) => effect());
  try {
    expect(markup).toContain(' aria-label="ChessDB"><header>');
    expect(markup).toContain("ChessDB</h2>");
    expect(markup).toContain('aria-label="Stop engine"');
    expect(markup).toContain("Looking up saved analysis…");
    expect(markup).toContain('<output aria-label="Engine lines">2</output>');
    expect(markup).not.toMatch(/aria-label="More lines"[^>]* disabled=""/);
    expect(markup).not.toMatch(/aria-label="Fewer lines"[^>]* disabled=""/);
    expect(markup).not.toContain("Lichess");
    expect(markup).not.toContain("local-uci");
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      tile,
      expect.objectContaining({ engine: "ChessDB", running: true }),
    );
    expect(ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(ask).toHaveBeenCalledExactlyOnceWith({
      type: "LookupCloud",
      game: 7,
      revision: 10,
      provider: "ChessDB",
    });
  } finally {
    for (const cleanup of cleanups) cleanup?.();
    vi.useRealTimers();
  }
});

test("a ChessDB tablebase answer shows its result in place of a depth", () => {
  const stored = (depth: number | null, evaluation: string) => {
    vi.mocked(useSyncExternalStore)
      .mockReturnValueOnce({ entries: [engine], error: "" })
      .mockReturnValueOnce([]);
    const tile = {};
    chosenEngines.set(tile, "ChessDB");
    vi.mocked(useCloudLookup).mockReturnValue({
      type: "Evaluated",
      depth,
      lines: [
        {
          moves: ["e8d7"],
          evaluation,
          chances: null,
          notation: "42... Kxd7",
          steps: [
            {
              text: "42... Kxd7",
              fen: "8/3k4/8/8/8/8/8/K7 w - - 0 43",
              lastMove: { from: "e8", to: "d7" },
            },
          ],
        },
      ],
    });
    return renderToStaticMarkup(
      createElement(
        FaceIdentity,
        { value: tile },
        createElement(EngineAnalysis, {
          game: 7,
          origin: { revision: 10, place: [] },
          draw: vi.fn(),
          inCheck: false,
          focused: false,
        }),
      ),
    );
  };
  const tablebase = stored(null, "Draw");
  expect(tablebase).toContain("<small>Stored · tablebase</small>");
  expect(tablebase).toContain(
    '<strong>Draw</strong><span><span data-step="0">42... Kxd7</span></span>',
  );
  expect(tablebase).not.toContain("depth");
  const searched = stored(44, "0.00");
  expect(searched).toContain("<small>Stored · depth 44</small>");
  expect(searched).toContain(
    '<strong>0.00</strong><span><span data-step="0">42... Kxd7</span></span>',
  );
  expect(searched).not.toContain("tablebase");
  expect(useCloudLookup).toHaveBeenLastCalledWith("ChessDB", 7, 10);
  expect(ask).not.toHaveBeenCalled();
});

test("an idle tile previews its chosen cloud engine and the disclosure without a lookup", () => {
  vi.mocked(useSyncExternalStore)
    .mockReturnValueOnce({ entries: [engine], error: "" })
    .mockReturnValueOnce([]);
  const tile = {};
  chosenEngines.set(tile, "ChessDB");
  const markup = renderToStaticMarkup(
    createElement(
      StartFaceTasks,
      { value: false },
      createElement(
        FaceIdentity,
        { value: tile },
        createElement(EngineAnalysis, {
          game: 7,
          origin: { revision: 10, place: [] },
          draw: vi.fn(),
          inCheck: false,
          focused: false,
        }),
      ),
    ),
  );
  expect(markup).toContain("ChessDB</h2>");
  expect(markup).toContain('aria-label="Start engine"');
  expect(markup).toContain(
    "Automatically sends each position (FEN) on this board to ChessDB until stopped or closed.",
  );
  expect(markup).not.toContain("Lichess");
  expect(ask).not.toHaveBeenCalled();
});

test("removing the running cloud engine stops its tile and starts nothing else", () => {
  const tile = {};
  chosenEngines.set(tile, "ChessDB");
  const publish = vi.fn();
  let reads = 0;
  vi.mocked(useLayoutEffect).mockImplementation((effect) => {
    effect();
  });
  vi.mocked(useSyncExternalStore).mockImplementation((_, current) =>
    Array.isArray(current())
      ? reads++ === 0
        ? []
        : ["ChessDB"]
      : { entries: [engine], error: "" },
  );
  vi.useFakeTimers();
  try {
    const markup = renderToStaticMarkup(
      createElement(
        PublishAnalysis,
        { value: publish },
        createElement(
          FaceIdentity,
          { value: tile },
          createElement(EngineAnalysis, {
            game: 7,
            origin: { revision: 10, place: [] },
            draw: vi.fn(),
            inCheck: false,
            focused: false,
          }),
        ),
      ),
    );
    expect(publish).toHaveBeenNthCalledWith(
      1,
      tile,
      expect.objectContaining({ engine: "ChessDB", running: true }),
    );
    expect(publish).toHaveBeenLastCalledWith(
      tile,
      expect.objectContaining({ engine: engine.path, running: false }),
    );
    expect(markup).toContain("local-uci</h2>");
    expect(markup).toContain('aria-label="Start engine"');
    expect(markup).not.toContain('aria-label="Stop engine"');
    expect(markup).not.toContain("ChessDB");
    expect(markup).not.toContain("Lichess Engine");
    expect(ask).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("removing Lichess takes its extra line off local analysis", () => {
  vi.mocked(useSyncExternalStore)
    .mockReturnValueOnce({ entries: [engine], error: "" })
    .mockReturnValueOnce(["Lichess"]);
  const markup = renderToStaticMarkup(
    createElement(EngineAnalysis, {
      game: 7,
      origin: { revision: 10, place: [] },
      draw: vi.fn(),
      inCheck: false,
      focused: false,
    }),
  );
  expect(markup).toContain("local-uci</h2>");
  expect(markup).toContain('aria-label="Settings for local-uci"');
  expect(markup).not.toContain("Lichess");
  expect(ask).not.toHaveBeenCalled();
});

test("removing Lichess forgets Show Lichess line on the closed tiles of every board", () => {
  vi.mocked(useSyncExternalStore).mockImplementation((_, current) =>
    Array.isArray(current()) ? current() : { entries: [engine], error: "" },
  );
  const reopen = (board: object, number: number) =>
    renderToStaticMarkup(
      createElement(
        StartFaceTasks,
        { value: false },
        createElement(
          BoardIdentity,
          { value: board },
          createElement(
            AnalysisTile,
            { value: number },
            createElement(EngineAnalysis, {
              game: 7,
              origin: { revision: 10, place: [] },
              draw: vi.fn(),
              inCheck: false,
              focused: false,
            }),
          ),
        ),
      ),
    );
  const shown = (board: object, number: number) =>
    /aria-label="Show Lichess line"[^>]* aria-pressed="(\w+)"/.exec(
      reopen(board, number),
    )?.[1];
  const toggle = (board: object, number: number) => {
    reopen(board, number);
    clicks.get("Show Lichess line")?.();
  };
  const [first, second] = [{}, {}];
  try {
    toggle(first, 1);
    toggle(second, 2);
    expect(shown(first, 1)).toBe("true");
    expect(shown(second, 2)).toBe("true");
    expect(shown(first, 2)).toBe("false");

    removeCloud("ChessDB");
    expect(shown(first, 1)).toBe("true");
    expect(shown(second, 2)).toBe("true");

    removeCloud("Lichess");
    expect(reopen(first, 1)).not.toContain("Lichess");
    restoreCloud("Lichess");
    expect(shown(first, 1)).toBe("false");
    expect(shown(second, 2)).toBe("false");

    toggle(second, 2);
    expect(shown(second, 2)).toBe("true");
    expect(shown(first, 1)).toBe("false");
    expect(ask).not.toHaveBeenCalled();
  } finally {
    restoreCloud("Lichess");
    restoreCloud("ChessDB");
  }
});

test("only the default local engine is marked and only local engines can become it", () => {
  const entries = [
    { ...engine, is_default: false },
    { ...engine, name: "lc0.exe", path: "/programs/lc0.exe" },
  ];
  vi.mocked(useSyncExternalStore)
    .mockReturnValueOnce({ entries, error: "" })
    .mockReturnValueOnce([]);
  const page = renderToStaticMarkup(createElement(EnginesPage));
  expect(page.match(/>Default<\/span>/g)).toHaveLength(1);
  expect(page).toContain('data-default="true"><div');
  expect(page.indexOf("local-uci")).toBeLessThan(
    page.indexOf('data-default="true"'),
  );
  expect(page.match(/>Make default<\/button>/g)).toHaveLength(1);
  expect(page.slice(page.indexOf("Cloud engines"))).not.toContain(
    "Make default",
  );
  expect(stoppedTile(entries)).toContain("Leela Chess Zero</h2>");
  expect(ask).not.toHaveBeenCalled();
});

test("a pending local start keeps its engine until it answers", async () => {
  const tile = {};
  const publish = vi.fn();
  const local = { ...engine, name: "lc0.exe", path: "/programs/lc0.exe" };
  const state = {
    entries: [{ ...engine, is_default: false }, local],
    error: "",
  };
  ask
    .mockRejectedValueOnce(new Error("Handshake failed"))
    .mockResolvedValue({});
  vi.mocked(useLayoutEffect).mockImplementation((effect) => {
    effect();
  });
  vi.mocked(useSyncExternalStore).mockImplementation((_, current) =>
    Array.isArray(current()) ? [] : state,
  );
  try {
    const markup = renderToStaticMarkup(
      createElement(
        PublishAnalysis,
        { value: publish },
        createElement(
          FaceIdentity,
          { value: tile },
          createElement(EngineAnalysis, {
            game: 7,
            origin: { revision: 10, place: [] },
            draw: vi.fn(),
            inCheck: false,
            focused: false,
          }),
        ),
      ),
    );
    expect(markup).toContain("Leela Chess Zero</h2>");
    expect(markup).toContain('aria-label="Stop engine"');
    expect(ask).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "Start" }),
    );
    expect(publish).toHaveBeenLastCalledWith(
      tile,
      expect.objectContaining({ engine: local.path, running: true }),
    );
    expect(markup).toContain('aria-label="Show Lichess line"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).not.toContain("Allow auto updates");
  } finally {
    await Promise.resolve();
  }
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask).toHaveBeenLastCalledWith(
    expect.objectContaining({
      game: 7,
      action: "Stop",
      generation: ask.mock.calls[0]?.[0].generation,
    }),
  );
});
