import { ArrowLeft, Bot, KeyRound, SquarePen, X } from "lucide-react";
import {
  type CSSProperties,
  type SubmitEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { IconButton } from "../controls/IconButton";
import type { AssistantAction } from "../generated/AssistantAction";
import type { AssistantConnection } from "../generated/AssistantConnection";
import type { AssistantExchange } from "../generated/AssistantExchange";
import type { AssistantProvider } from "../generated/AssistantProvider";
import type { AssistantSnapshot } from "../generated/AssistantSnapshot";
import { ask, errorText } from "../ipc";
import styles from "./Assistant.module.css";

const {
  assistant: popup,
  corner,
  head,
  conversation,
  exchange: exchangeRow,
  question: questionText,
  model: modelName,
  answer: answerText,
  note,
  refusal,
  keys,
  provider: providerRow,
  key: keyRow,
  composer,
  board: boardRow,
  send,
} = styles;

const providers: readonly {
  provider: AssistantProvider;
  name: string;
  site: string;
}[] = [
  {
    provider: "Anthropic",
    name: "Anthropic",
    site: "platform.claude.com",
  },
  { provider: "OpenAi", name: "OpenAI", site: "platform.openai.com" },
];

function nameOf(provider: AssistantProvider) {
  return providers.find((each) => each.provider === provider)?.name;
}

function Exchange({ exchange }: { exchange: AssistantExchange }) {
  const { question, model, lookups, answer, state } = exchange;
  return (
    <li className={exchangeRow}>
      <p className={questionText}>{question}</p>
      <p className={modelName}>{model}</p>
      {answer && <p className={answerText}>{answer}</p>}
      {state.type === "Answering" && !answer && (
        <p className={note}>Thinking…</p>
      )}
      {lookups.length > 0 && (
        <p className={note}>Looked up: {lookups.join(", ")}.</p>
      )}
      {state.type === "Stopped" && <p className={note}>Stopped.</p>}
      {state.type === "Failed" && (
        <p role="alert" className={refusal}>
          {state.message}
        </p>
      )}
    </li>
  );
}

function Provider({
  provider,
  name,
  site,
  connection,
  busy,
  act,
}: (typeof providers)[number] & {
  connection: AssistantConnection | undefined;
  busy: boolean;
  act: (action: AssistantAction) => Promise<boolean>;
}) {
  const field = useId();
  async function connect(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const key = String(new FormData(form).get("key"));
    if (await act({ type: "Connect", provider, key })) form.reset();
  }
  return (
    <section className={providerRow} aria-label={name}>
      <h3>{name}</h3>
      {connection ? (
        <>
          <p className={note}>
            {connection.saved
              ? "Connected. Your key is in the key store of this computer."
              : "Connected until Zobrist closes, because it could not save your key in a key store of this computer."}
          </p>
          {connection.saved && navigator.platform.startsWith("Mac") && (
            <p className={note}>
              After an update of Zobrist, macOS may ask whether it may use this
              key. Zobrist needs it to reach {name}.
            </p>
          )}
          <button
            type="button"
            className="actionButton"
            disabled={busy}
            onClick={() => act({ type: "Disconnect", provider })}
          >
            Disconnect
          </button>
        </>
      ) : (
        <form onSubmit={connect}>
          <label htmlFor={field}>API key</label>
          <div className={keyRow}>
            <input
              id={field}
              name="key"
              type="password"
              required
              autoComplete="off"
              spellCheck={false}
              aria-describedby={`${field}-site`}
            />
            <button type="submit" className="actionButton" disabled={busy}>
              Connect
            </button>
          </div>
          <p id={`${field}-site`} className={note}>
            Create a key at {site}.
          </p>
        </form>
      )}
    </section>
  );
}

/** The steps to the right and down for each arrow key. */
const arrows: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** The pop-up window over the page. It stays in place while closed, so a draft survives. */
export function Assistant({
  open,
  board,
  onClose,
}: {
  open: boolean;
  /** The game on the board that the player sees. */
  board: { game: number; name: string } | undefined;
  onClose: () => void;
}) {
  const [assistant, setAssistant] = useState<AssistantSnapshot>();
  const [showsKeys, setShowsKeys] = useState(false);
  const [question, setQuestion] = useState("");
  const [leftOut, setLeftOut] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const latest = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const popupWindow = useRef<HTMLElement>(null);
  const follows = useRef(true);
  /** How far the player has moved the window from the right and the lower edge. */
  const [place, setPlace] = useState<{ right: number; bottom: number }>();
  const [size, setSize] = useState<{ width: number; height: number }>();
  const grip = useRef({ x: 0, y: 0 });
  const id = useId();

  const update = useCallback(async (action: AssistantAction) => {
    const request = ++latest.current;
    const answer = await ask({ type: "Assistant", action });
    // An older answer must not undo what a newer one shows.
    if (request === latest.current) setAssistant(answer.assistant);
  }, []);

  useEffect(() => {
    if (!open) return;
    // The list of models can take long, so what is known shows first.
    void update({ type: "State" })
      .then(() => ask({ type: "Assistant", action: { type: "LoadModels" } }))
      .then(() => update({ type: "State" }))
      .catch((reason: unknown) => setProblem(errorText(reason)));
  }, [open, update]);

  const exchanges = assistant?.exchanges ?? [];
  const answering = exchanges.at(-1)?.state.type === "Answering";
  // Each snapshot asks for the next one until the answer is complete.
  useEffect(() => {
    if (!assistant || !answering) return;
    const timer = setTimeout(() => {
      update({ type: "State" }).catch((reason: unknown) =>
        setProblem(errorText(reason)),
      );
    }, 150);
    return () => clearTimeout(timer);
  }, [assistant, answering, update]);

  useLayoutEffect(() => {
    if (assistant && follows.current)
      list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [assistant]);

  async function act(action: AssistantAction) {
    setBusy(true);
    setProblem("");
    try {
      await update(action);
      return true;
    } catch (reason) {
      setProblem(errorText(reason));
      await update({ type: "State" }).catch(() => {});
      return false;
    } finally {
      setBusy(false);
    }
  }

  const connections = assistant?.connections ?? [];
  const chosen = assistant?.chosen;
  const models = connections.flatMap(({ provider, models }) =>
    models.map((model) => ({ provider, ...model })),
  );
  // The remembered model counts before the list of its provider has arrived.
  if (
    chosen &&
    !models.some(
      ({ provider, id }) => provider === chosen.provider && id === chosen.id,
    )
  )
    models.unshift(chosen);
  const keysShown = showsKeys || (assistant && connections.length === 0);
  const loaded = assistant !== undefined;
  useLayoutEffect(() => {
    if (!open || !loaded) return;
    const page = popupWindow.current;
    (page?.querySelector<HTMLElement>("textarea, input") ?? page)?.focus();
  }, [open, loaded, keysShown]);

  async function submit() {
    if (busy || answering || !chosen || !question.trim()) return;
    follows.current = true;
    const seen = board && board.game !== leftOut ? { board: board.game } : {};
    if (await act({ type: "Ask", question, ...seen })) setQuestion("");
  }

  /** Moves the upper left corner of the window. The lower right one stays where it is. */
  function moveCorner(left: number, top: number) {
    const page = popupWindow.current;
    if (!page) return;
    const { right, bottom } = page.getBoundingClientRect();
    // The style sheet knows how far the window may reach.
    const { maxWidth, maxHeight } = getComputedStyle(page);
    const gap = (window.innerWidth - Number.parseFloat(maxWidth)) / 2;
    const highest = window.innerHeight - gap - Number.parseFloat(maxHeight);
    setPlace({
      right: window.innerWidth - right,
      bottom: window.innerHeight - bottom,
    });
    setSize({
      width: right - Math.max(left, gap),
      height: bottom - Math.max(top, highest),
    });
  }

  return (
    <section
      ref={popupWindow}
      role="dialog"
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      className={popup}
      hidden={!open}
      style={
        {
          ...(place && {
            "--from-right": `${place.right}px`,
            "--from-bottom": `${place.bottom}px`,
          }),
          ...(size && {
            "--wide": `${size.width}px`,
            "--high": `${size.height}px`,
          }),
        } as CSSProperties
      }
      onKeyDown={(event) => {
        // The page behind the window has its own use for Escape.
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        onClose();
      }}
      onDragStart={(event) => {
        // From the second time on, WebKit would drag the text of the title and not the window.
        if (event.target instanceof Element && event.target.closest("header"))
          event.preventDefault();
      }}
    >
      <header
        className={head}
        onPointerDown={(event) => {
          if (
            event.button !== 0 ||
            (event.target instanceof Element && event.target.closest("button"))
          )
            return;
          const edge = event.currentTarget.parentElement ?? event.currentTarget;
          const { right, bottom } = edge.getBoundingClientRect();
          grip.current = {
            x: event.clientX - right,
            y: event.clientY - bottom,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={({ currentTarget, pointerId, clientX, clientY }) => {
          if (!currentTarget.hasPointerCapture(pointerId)) return;
          setPlace({
            right: window.innerWidth - (clientX - grip.current.x),
            bottom: window.innerHeight - (clientY - grip.current.y),
          });
        }}
      >
        <button
          type="button"
          className={corner}
          aria-label="Resize Assistant"
          title="Drag or use arrow keys to resize."
          onPointerDown={(event) => {
            const page = popupWindow.current;
            if (event.button !== 0 || !page) return;
            const { left, top } = page.getBoundingClientRect();
            grip.current = { x: event.clientX - left, y: event.clientY - top };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={({ currentTarget, pointerId, clientX, clientY }) => {
            if (!currentTarget.hasPointerCapture(pointerId)) return;
            moveCorner(clientX - grip.current.x, clientY - grip.current.y);
          }}
          onKeyDown={(event) => {
            const [right, down] = arrows[event.key] ?? [];
            const page = popupWindow.current;
            if (right === undefined || down === undefined || !page) return;
            event.preventDefault();
            event.stopPropagation();
            const { left, top } = page.getBoundingClientRect();
            moveCorner(left + 20 * right, top + 20 * down);
          }}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="M1 11 11 1M1 6 6 1" stroke="currentColor" />
          </svg>
        </button>
        {showsKeys && connections.length > 0 && (
          <IconButton
            name="Back to the conversation"
            icon={ArrowLeft}
            onClick={() => setShowsKeys(false)}
          />
        )}
        <Bot aria-hidden="true" />
        <h2 id={`${id}-title`}>
          {keysShown ? "Assistant: API keys" : "Assistant"}
        </h2>
        {!keysShown && (
          <>
            <IconButton
              name="New conversation"
              icon={SquarePen}
              disabled={busy || exchanges.length === 0}
              onClick={() => act({ type: "Clear" })}
            />
            <IconButton
              name="API keys"
              icon={KeyRound}
              onClick={() => setShowsKeys(true)}
            />
          </>
        )}
        <IconButton name="Close Assistant" icon={X} onClick={onClose} />
      </header>
      {(problem || assistant?.notice) && (
        <p role="alert" className={refusal}>
          {problem || assistant?.notice}
        </p>
      )}
      {keysShown ? (
        <div className={keys}>
          <p className={note}>
            The Assistant runs on a language model that you pay for. Connect a
            provider with an API key of your own. The provider charges you for
            each question, and Zobrist adds nothing.
          </p>
          {providers.map((each) => (
            <Provider
              key={each.provider}
              {...each}
              connection={connections.find(
                ({ provider }) => provider === each.provider,
              )}
              busy={busy}
              act={act}
            />
          ))}
        </div>
      ) : (
        <>
          <div
            ref={list}
            className={conversation}
            onScroll={({
              currentTarget: { scrollHeight, scrollTop, clientHeight },
            }) => {
              follows.current = scrollHeight - scrollTop - clientHeight < 24;
            }}
          >
            {exchanges.length > 0 ? (
              <ol aria-label="Conversation" aria-busy={answering}>
                {exchanges.map((exchange, index) => (
                  <Exchange key={index} exchange={exchange} />
                ))}
              </ol>
            ) : (
              chosen && (
                <p className={note}>
                  Your questions and this conversation go to{" "}
                  {nameOf(chosen.provider)}, who charges you for them. The
                  Assistant knows this version of Zobrist and can look up your
                  setup, the games in your databases and files, and the game on
                  your board, unless you leave it out. What it looks up goes to{" "}
                  {nameOf(chosen.provider)} too. It cannot change anything.
                </p>
              )
            )}
            {connections.map(
              ({ provider, problem }) =>
                problem && (
                  <p key={provider} role="alert" className={refusal}>
                    Could not load the models of {nameOf(provider)}. {problem}
                  </p>
                ),
            )}
          </div>
          <form
            className={composer}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {board &&
              (board.game === leftOut ? (
                <button
                  type="button"
                  className="actionButton"
                  onClick={() => setLeftOut(undefined)}
                >
                  Let it read the game on the board
                </button>
              ) : (
                <div className={boardRow}>
                  <p className={note}>Can read: {board.name}</p>
                  <IconButton
                    name="Leave the game out"
                    icon={X}
                    onClick={() => setLeftOut(board.game)}
                  />
                </div>
              ))}
            <textarea
              aria-label="Question"
              placeholder="Ask the Assistant"
              value={question}
              onChange={(event) => setQuestion(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter" ||
                  event.shiftKey ||
                  event.nativeEvent.isComposing
                )
                  return;
                event.preventDefault();
                void submit();
              }}
            />
            <div className={send}>
              <select
                aria-label="Model"
                value={models.findIndex(
                  (model) =>
                    model.provider === chosen?.provider &&
                    model.id === chosen.id,
                )}
                disabled={busy || !assistant}
                onChange={(event) => {
                  const model = models[Number(event.currentTarget.value)];
                  if (model)
                    void act({
                      type: "Choose",
                      provider: model.provider,
                      model: model.id,
                    });
                }}
              >
                {!chosen && (
                  <option value={-1} disabled>
                    Choose a model
                  </option>
                )}
                {models.map(({ provider, id, name }, index) => (
                  <option key={`${provider} ${id}`} value={index}>
                    {name}
                  </option>
                ))}
              </select>
              {answering ? (
                <button
                  type="button"
                  className="actionButton"
                  onClick={() => act({ type: "Stop" })}
                >
                  Stop
                </button>
              ) : (
                <button
                  type="submit"
                  className="actionButton mainButton"
                  disabled={busy || !chosen || !question.trim()}
                >
                  Ask
                </button>
              )}
            </div>
          </form>
        </>
      )}
    </section>
  );
}
