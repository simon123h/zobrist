import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import {
  type AccountFilter,
  AccountList,
  enteredSize,
  NewAccounts,
  StorageBar,
  StorageByPlan,
  size,
} from "./Accounts";
import { type Account, client, type Register } from "./api";
import { NoAccess } from "./Login";

const GB = 1_073_741_824;
const ada: Account = {
  id: "ada",
  name: "Ada",
  state: "active",
  storageBytes: GB,
  usedBytes: 4096,
  administrator: true,
  tier: "free",
};
const bob: Account = {
  id: "workos:1",
  name: "Bob",
  email: "bob@example.test",
  state: "waiting",
  usedBytes: 0,
  administrator: false,
  tier: "plus",
};
const cleo: Account = {
  id: "cleo",
  name: "Cleo",
  state: "blocked",
  storageBytes: 0.5 * GB,
  usedBytes: 0,
  administrator: false,
  tier: "plus",
};
const register: Register = {
  totalBytes: 10 * GB,
  assignedBytes: 1.5 * GB,
  freeBytes: 0.25 * GB,
  plusBytes: 2 * GB,
  accounts: [ada, cleo, bob],
  invited: [{ email: "new+1@example.test", storageBytes: 0.5 * GB }],
};

test("sizes use the largest unit that keeps the number readable", () => {
  expect(size(0)).toBe("0 KB");
  expect(size(4096)).toBe("4 KB");
  expect(size(1_048_576)).toBe("1 MB");
  expect(size(1_610_612_736)).toBe("1.5 GB");
  expect(size(2048 * GB)).toBe("2,048 GB");
});

test("the accounts show their storage and plan, and nobody who still waits", () => {
  const page = renderToStaticMarkup(
    <AccountList register={register} busy={false} decide={vi.fn()} />,
  );
  expect(page).toContain("1.5 GB of 10 GB given to accounts");
  const [first, second, ...others] = page.split("<li>").slice(1);
  expect(others).toEqual([]);
  expect(first).toContain('<select aria-label="Plan of Ada">');
  expect(first).toContain('<option value="free" selected="">Free</option>');
  expect(first).toContain(">Administrator<");
  expect(first).toContain("4 KB of 1 GB used");
  expect(first).toContain(">Save limit</button>");
  expect(first).not.toContain(">Block</button>");
  expect(second).toContain('<option value="plus" selected="">Plus</option>');
  expect(second).toContain(">Blocked<");
  expect(second).toContain(">Unblock</button>");
});

test("the filters combine state, plan and words of the name or address", () => {
  const all = { state: "all", tier: "all", term: "" } as const;
  const dora: Account = {
    ...cleo,
    id: "workos:2",
    name: "Dóra",
    email: "d@example.test",
    state: "active",
  };
  const shown = (accounts: Account[], initial: AccountFilter) => {
    const page = renderToStaticMarkup(
      <AccountList
        register={{ ...register, accounts }}
        busy={false}
        decide={vi.fn()}
        initial={initial}
      />,
    );
    const names = page.matchAll(/<strong[^>]*>([^<]*)</g);
    return [
      page.match(/role="status">([^<]*)</)?.[1],
      ...[...names].map(([, name]) => name),
    ];
  };
  const accounts = [ada, bob, cleo, dora];
  expect(shown(accounts, all)).toEqual(["3 of 3 shown", "Ada", "Dóra", "Cleo"]);
  expect(shown(accounts, { ...all, state: "blocked" })).toEqual([
    "1 of 3 shown",
    "Cleo",
  ]);
  expect(shown(accounts, { ...all, tier: "plus" })).toEqual([
    "2 of 3 shown",
    "Dóra",
    "Cleo",
  ]);
  expect(shown(accounts, { ...all, tier: "plus", term: " DORA " })).toEqual([
    "1 of 3 shown",
    "Dóra",
  ]);
  expect(shown(accounts, { ...all, term: "d@example" })).toHaveLength(2);
  const many = Array.from({ length: 101 }, (_, index) => ({
    ...dora,
    id: `workos:${index}`,
  }));
  const [status, ...names] = shown(many, all);
  expect(status).toBe("100 of 101 matches shown");
  expect(names).toHaveLength(100);
});

test("a saved limit shows the number that was entered", () => {
  const page = renderToStaticMarkup(
    <AccountList
      register={{
        ...register,
        accounts: [
          { ...ada, storageBytes: 104_857_600 },
          { ...cleo, storageBytes: 1_181_116_006 },
        ],
      }}
      busy={false}
      decide={vi.fn()}
    />,
  );
  const [first, second] = page.split("<li>").slice(1);
  expect(first).toContain('value="100 MB"');
  expect(second).toContain('value="1.1 GB"');
});

test("an account that follows its plan shows the plan's limit in an empty field", () => {
  const page = renderToStaticMarkup(
    <AccountList
      register={{
        ...register,
        accounts: [
          { ...ada, storageBytes: 0.25 * GB, byPlan: true },
          { ...cleo, storageBytes: 2 * GB, byPlan: true },
        ],
      }}
      busy={false}
      decide={vi.fn()}
    />,
  );
  const [first, second] = page.split("<li>").slice(1);
  expect(first).toContain('placeholder="256 MB by plan"');
  expect(first).toContain('value=""');
  expect(first).toContain("4 KB of 256 MB used");
  expect(second).toContain('placeholder="2 GB by plan"');
  expect(second).toContain('value=""');
});

test("a size is entered with its unit, and an empty field has none", () => {
  const entered = (text: string) => {
    const form = new FormData();
    form.set("limit", text);
    return enteredSize(form, "limit");
  };
  expect(entered("100 MB")).toBe(104_857_600);
  expect(entered(" 1.5gb ")).toBe(1_610_612_736);
  expect(entered("0 MB")).toBe(0);
  expect(entered("1.1 GB")).toBe(1_181_116_006);
  expect(entered(" ")).toBeUndefined();
});

test("a field takes only sizes with a unit", () => {
  const page = renderToStaticMarkup(
    <StorageByPlan limits={register} busy={false} save={vi.fn()} />,
  );
  const pattern = new RegExp(
    `^(?:${page.match(/pattern="([^"]*)"/)?.[1]})$`,
    "v",
  );
  for (const size of ["100 MB", "1.5 GB", " 2gb ", "0 MB"])
    expect(size).toMatch(pattern);
  for (const other of ["100", "1,5 GB", "GB", "-1 GB", "1 TB", "1 GB 2"])
    expect(other).not.toMatch(pattern);
});

test("the storage of the plans and of all accounts can be changed together", () => {
  const page = renderToStaticMarkup(
    <StorageByPlan limits={register} busy={false} save={vi.fn()} />,
  );
  expect(page).toContain("Storage by plan");
  expect(page).toMatch(/Free<input[^>]* required=""[^>]* value="256 MB"/);
  expect(page).toMatch(/Plus<input[^>]* required=""[^>]* value="2 GB"/);
  expect(page).toMatch(
    /All accounts<input[^>]* required=""[^>]* value="10 GB"/,
  );
  expect(page).toContain(">Save</button>");
});

test("the limits go to the server as bytes, and a missing limit is left out", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json(register));
  try {
    const api = client("code", vi.fn());
    const limits = { freeBytes: 1, plusBytes: 2, totalBytes: 3 };
    expect(await api.setLimits(limits)).toEqual(register);
    await api.decide("ada", { state: "active", storageBytes: undefined });
    expect(
      request.mock.calls.map(([url, options]) => [
        url,
        options?.method,
        options?.body,
      ]),
    ).toEqual([
      [
        "/api/admin/limits",
        "PUT",
        '{"freeBytes":1,"plusBytes":2,"totalBytes":3}',
      ],
      ["/api/admin/accounts/ada", "PUT", '{"state":"active"}'],
    ]);
  } finally {
    request.mockRestore();
  }
});

test("an account without a limit still shows its storage", () => {
  const page = renderToStaticMarkup(
    <StorageBar account={{ ...cleo, storageBytes: 0 }} />,
  );
  expect(page).toContain('max="1"');
  expect(page).toContain("0 KB of 0 KB used");
});

test("a long list shows the first 100 accounts and how many there are", () => {
  const list = (count: number) =>
    renderToStaticMarkup(
      <AccountList
        register={{
          ...register,
          accounts: Array.from({ length: count }, (_, index) => ({
            ...cleo,
            id: `workos:${index}`,
          })),
        }}
        busy={false}
        decide={vi.fn()}
      />,
    );
  expect(list(100).split("<li>").length - 1).toBe(100);
  expect(list(100)).toContain("100 of 100 shown");
  const page = list(10_000);
  expect(page.split("<li>").length - 1).toBe(100);
  expect(page).toContain('aria-label="Search accounts"');
  expect(page).toContain("100 of 10,000 matches shown");
});

test("a decision goes to the account with its colon escaped", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(register));
  try {
    const api = client("code", vi.fn());
    const decision = { state: "active", storageBytes: GB } as const;
    expect(await api.decide("workos:1", decision)).toEqual(register);
    const [url, options] = request.mock.calls[0] ?? [];
    expect(url).toBe("/api/admin/accounts/workos%3A1");
    expect(options?.method).toBe("PUT");
    expect(options?.body).toBe('{"state":"active","storageBytes":1073741824}');
  } finally {
    request.mockRestore();
  }
});

test("a refused request asks to check the account, but the check itself does not", async () => {
  const refusal = () =>
    Response.json({ error: "This account is blocked." }, { status: 403 });
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => refusal());
  try {
    const api = client("code", vi.fn());
    const check = vi.fn();
    const stop = api.watchAccess(check);
    await expect(api.me()).rejects.toMatchObject({ status: 403 });
    expect(check).not.toHaveBeenCalled();
    await expect(api.analyses()).rejects.toMatchObject({
      message: "This account is blocked.",
    });
    expect(check).toHaveBeenCalledTimes(1);
    stop();
    await expect(api.analyses()).rejects.toMatchObject({ status: 403 });
    expect(check).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
  }
});

test("an account without access sees why and can check again or sign out", () => {
  const card = (user: Account, nonce: string | null) =>
    renderToStaticMarkup(
      <NoAccess
        user={{ ...user, collections: [] }}
        nonce={nonce}
        dirty={false}
        check={vi.fn()}
        signOut={vi.fn()}
      />,
    );
  const waiting = card(bob, "secret");
  expect(waiting).toContain("Your account is waiting for approval.");
  expect(waiting).toContain("Signed in as bob@example.test");
  expect(waiting).toContain(">Check again</button>");
  expect(waiting).toContain('name="nonce" value="secret"');
  const blocked = card(cleo, null);
  expect(blocked).toContain("Your account is blocked.");
  expect(blocked).not.toContain('name="nonce"');
});

test("a created account waits for its first sign-in with an email to its owner", () => {
  const page = renderToStaticMarkup(
    <NewAccounts
      register={register}
      site="https://chess.example"
      busy={false}
      invite={vi.fn()}
      uninvite={vi.fn()}
    />,
  );
  const [form, row] = page.split("<li>");
  expect(form).toContain('placeholder="256 MB by plan"');
  expect(form).toContain(">Create account</button>");
  expect(row).toContain(">new+1@example.test<");
  expect(row).toContain(">Not signed up yet<");
  expect(row).toContain(">512 MB<");
  expect(row).toContain(">Remove</button>");
  const link = new URL(
    (row?.match(/href="([^"]*)"/)?.[1] ?? "").replaceAll("&amp;", "&"),
  );
  expect(link.pathname).toBe("new%2B1@example.test");
  expect(link.searchParams.get("subject")).toBe("Your Zobrist account");
  expect(link.searchParams.get("body")).toContain(
    "Open https://chess.example and sign up with the address new+1@example.test",
  );
});

test("an address is sent as it is and removed by its own path", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json(register));
  try {
    const api = client("code", vi.fn());
    await api.invite({ email: "new+1@example.test", storageBytes: 5 });
    await api.uninvite("new+1@example.test");
    expect(
      request.mock.calls.map(([url, options]) => [
        url,
        options?.method,
        options?.body,
      ]),
    ).toEqual([
      [
        "/api/admin/accounts",
        "POST",
        '{"email":"new+1@example.test","storageBytes":5}',
      ],
      [
        "/api/admin/accounts/invited/new%2B1%40example.test",
        "DELETE",
        undefined,
      ],
    ]);
  } finally {
    request.mockRestore();
  }
});
