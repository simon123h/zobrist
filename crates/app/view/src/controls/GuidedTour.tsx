import { useId, useLayoutEffect, useRef, useState } from "react";
import styles from "./GuidedTour.module.css";
import {
  type Program,
  placeCard,
  programs,
  type TourStep,
  tourFor,
} from "./tour";

const {
  choice,
  choices,
  answers,
  tour,
  spot: spotlight,
  card: cardClass,
  closerLook,
  controls,
  count,
} = styles;

type Props<Step> = {
  /** Every step there is. The player's answer decides which of them the tour has. */
  steps: readonly Step[];
  /** Brings the window to what a step is about. */
  show: (step: Step) => void;
  /** What a new player reads first. Without it, the dialog is only about the tour. */
  welcome?: { title: string; text: string } | undefined;
  /** Runs once, whether the player reached the end or left before. */
  onClose: () => void;
};

/** Opens a dialog that React just put on the page. */
function openDialog(dialog: HTMLDialogElement | null) {
  if (dialog && !dialog.open) dialog.showModal();
}

/** Knows neither the app nor the website: both bring their own steps and show them. */
export function GuidedTour<Step extends TourStep>({
  steps,
  show,
  welcome,
  onClose,
}: Props<Step>) {
  const [chosen, setChosen] = useState<readonly Step[]>();
  // The second dialog cannot give the focus back itself, because the first one had it before.
  const [opener] = useState(() => document.activeElement);
  function close() {
    onClose();
    if (opener instanceof HTMLElement) opener.focus();
  }
  return chosen ? (
    <Steps steps={chosen} show={show} onClose={close} />
  ) : (
    <Choice
      steps={steps}
      welcome={welcome}
      onClose={close}
      onStart={(tour) => {
        if (tour[0]) show(tour[0]);
        setChosen(tour);
      }}
    />
  );
}

function Choice<Step extends TourStep>({
  steps,
  welcome,
  onStart,
  onClose,
}: {
  steps: readonly Step[];
  welcome: Props<Step>["welcome"];
  onStart: (tour: readonly Step[]) => void;
  onClose: () => void;
}) {
  const title = useId();
  const question = useId();
  const [known, setKnown] = useState<readonly Program[]>([]);
  const chosen = tourFor(steps, known);
  return (
    <dialog
      className={choice}
      data-block-file-drop=""
      aria-labelledby={title}
      ref={openDialog}
      onKeyDown={(event) => event.stopPropagation()}
      onClose={onClose}
    >
      <h2 id={title}>{welcome?.title ?? "Guided tour"}</h2>
      {welcome && <p>{welcome.text}</p>}
      <p id={question}>
        What do you know already? The tour leaves out what you won't need.
      </p>
      <fieldset className={choices} aria-labelledby={question}>
        {programs.map((program) => (
          <label key={program}>
            <input
              type="checkbox"
              checked={known.includes(program)}
              onChange={({ currentTarget: { checked } }) =>
                setKnown(
                  programs.filter((each) =>
                    each === program ? checked : known.includes(each),
                  ),
                )
              }
            />
            {program}
          </label>
        ))}
      </fieldset>
      <div className={answers}>
        <span className={count} role="status">
          {chosen.length} steps
        </span>
        <button
          type="button"
          className="actionButton"
          onClick={({ currentTarget }) =>
            currentTarget.closest("dialog")?.close()
          }
        >
          Skip
        </button>
        <button
          type="button"
          className="actionButton mainButton"
          onClick={() => onStart(chosen)}
        >
          Start the tour
        </button>
      </div>
    </dialog>
  );
}

type Place = {
  step: number;
  spot: { left: number; top: number; width: number; height: number } | null;
  card: { left: number; top: number };
};

/** How far the light reaches around its target. */
const margin = 5;
/** A page that opens needs a moment. Until then the light stays where it was. */
const patience = 1000;

function measure(target: string) {
  for (const element of document.querySelectorAll(target)) {
    const { left, top, width, height } = element.getBoundingClientRect();
    if (width && height)
      return {
        left: left - margin,
        top: top - margin,
        width: width + 2 * margin,
        height: height + 2 * margin,
      };
  }
  return null;
}

function Steps<Step extends TourStep>({
  steps,
  show,
  onClose,
}: Omit<Props<Step>, "welcome">) {
  const [index, setIndex] = useState(0);
  const [place, setPlace] = useState<Place>();
  const dialog = useRef<HTMLDialogElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const title = useId();
  const text = useId();
  const step = steps[index];
  const target = step?.target;
  const last = index === steps.length - 1;

  useLayoutEffect(() => {
    openDialog(dialog.current);
    next.current?.focus();
  }, []);

  // The target can move at any time: its page opens, a tile glides, the window gets a new size.
  useLayoutEffect(() => {
    if (!target) return;
    const start = performance.now();
    let frame = 0;
    const follow = () => {
      const box = card.current?.getBoundingClientRect();
      const spot = measure(target);
      if (box && (spot || performance.now() - start > patience)) {
        const now: Place = {
          step: index,
          spot,
          card: placeCard(spot ?? undefined, box, {
            width: innerWidth,
            height: innerHeight,
          }),
        };
        setPlace((before) =>
          JSON.stringify(before) === JSON.stringify(now) ? before : now,
        );
      }
      frame = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(frame);
  }, [index, target]);

  if (!step) return null;
  function go(to: number) {
    const chosen = steps[to];
    if (!chosen) return;
    show(chosen);
    // Back is gone on the first step and must not take the keyboard with it.
    if (to === 0) next.current?.focus();
    setIndex(to);
  }
  return (
    <dialog
      className={tour}
      data-block-file-drop=""
      data-lit={place?.spot ? place.step + 1 : undefined}
      aria-labelledby={title}
      aria-describedby={text}
      ref={dialog}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "ArrowRight" && !last) go(index + 1);
        else if (event.key === "ArrowLeft") go(index - 1);
      }}
      onClose={onClose}
    >
      {place?.spot && <div className={spotlight} style={place.spot} />}
      <div
        className={cardClass}
        ref={card}
        // Not hidden before it has its place, because a hidden button takes no focus.
        style={place ? place.card : { opacity: 0 }}
      >
        <div aria-live="polite" aria-atomic="true">
          {step.highlight && <p className={closerLook}>Worth a closer look</p>}
          <h2 id={title}>{step.title}</h2>
          <p id={text}>{step.text}</p>
        </div>
        <div className={controls}>
          <span className={count}>
            {index + 1} of {steps.length}
          </span>
          {!last && (
            <button
              type="button"
              className="actionButton"
              onClick={() => dialog.current?.close()}
            >
              Skip the tour
            </button>
          )}
          {index > 0 && (
            <button
              type="button"
              className="actionButton"
              onClick={() => go(index - 1)}
            >
              Back
            </button>
          )}
          <button
            type="button"
            className="actionButton mainButton"
            ref={next}
            onClick={() => (last ? dialog.current?.close() : go(index + 1))}
          >
            {last ? "Done" : "Next"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
