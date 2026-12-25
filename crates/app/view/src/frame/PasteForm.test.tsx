import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { PasteForm } from "./PageArea";

type Action = () => Promise<unknown>;
const form = vi.hoisted(() => ({
  submit: undefined as Action | undefined,
  state: undefined as unknown,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: (submit: Action) => {
    form.submit = submit;
    return [form.state, submit, false];
  },
}));
const ask = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({})));
vi.mock("../ipc", () => ({ ask, errorText: String }));

const change = vi.fn();
const close = vi.fn();

async function submitted() {
  const drawn = () =>
    renderToStaticMarkup(<PasteForm change={change} close={close} visible />);
  drawn();
  form.state = await form.submit?.();
  return /role="alert">([^<]*)</.exec(drawn())?.[1];
}

test("a pasted text that does not open says why and leaves the form open", async () => {
  ask.mockResolvedValueOnce({ opened: null, further: 0 });
  expect(await submitted()).toBe("This text holds no game.");
  ask.mockRejectedValueOnce("This game is too large for Zobrist.");
  expect(await submitted()).toBe("This game is too large for Zobrist.");
  expect(change).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
