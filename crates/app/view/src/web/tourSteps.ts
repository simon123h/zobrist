import { steps as appSteps } from "../frame/tourSteps";

export { samplePgn } from "../frame/tourSteps";

type Step = (typeof appSteps)[number];

/** What is as true on the website as in the desktop app keeps the words of the app. */
function shared(title: string) {
  return appSteps.filter((step) => step.title === title);
}

const filesToolbar = 'main[data-files] [role="toolbar"]';

/** The first thing that a new player reads. */
export const welcome = {
  title: "Welcome to Zobrist",
  text: "Analyse your games in the browser. What you save is in your account, so you find it again on every computer.",
};

/** All that a new player reads in the phone view. It has no tour, so this names its buttons. */
export const phoneWelcome = {
  title: welcome.title,
  sentences: [
    "Play moves on the board, and Zobrist writes them down. Go back and play another move to start a variation.",
    "To bring in a game, choose Paste PGN under More.",
    "Save keeps the game in your account. Files opens it again.",
    "A wide window has a guided tour in its Application menu.",
  ],
};

/**
 * The tour of the web app. The build puts this file in the place of `frame/tourSteps.ts`. A step
 * about a feature comes here together with that feature.
 */
export const steps: readonly Step[] = [
  {
    title: "Files is where you start",
    text: "The plus at the top opens a new board, and Open takes a game that you paste as PGN. My analyses holds the games you saved. The last game you worked on stands at the top.",
    scene: "Files",
    target: "main[data-files]",
    only: ["Basics"],
  },
  {
    title: "The other pages",
    text: "Settings changes the board, the pieces and the colors. User is where you sign out. Feedback is the place for problems and ideas. The button at the top left shows the names of the pages.",
    scene: "Files",
    target: 'nav[aria-label="Pages"]',
    only: ["Basics"],
  },
  {
    title: "Bring your Lichess studies",
    text: "Copy the PGN of a chapter on Lichess. Here, choose Open and then Paste PGN. Variations, comments and arrows come along. Paste one chapter at a time, because only the first game opens.",
    scene: "Files",
    target: filesToolbar,
    only: ["Lichess studies"],
  },
  {
    title: "Games come in as PGN",
    text: "Copy a game as PGN in your other program. Here, choose Open and then Paste PGN. Variations, comments and symbols come along. Paste one game at a time, because only the first one opens.",
    scene: "Files",
    target: filesToolbar,
    only: ["ChessBase"],
  },
  ...shared("Play through a game"),
  ...shared("Moves, variations and comments"),
  {
    title: "An engine in your browser",
    text: "This button opens an engine beside the game. Stockfish runs in the browser on your own computer, and there is nothing to install.",
    scene: "Sample game",
    target: 'main[data-game] [aria-label="Start engine analysis"]',
  },
  {
    title: "Games with this position",
    text: "Zobrist Cloud searches a game collection for the position on the board and shows which moves were played. The position is sent only while Cloud is open.",
    scene: "Sample game",
    target: 'main[data-game] [aria-label="Zobrist Cloud"]',
    highlight: true,
  },
  {
    title: "Arrange the page your way",
    text: "Board, notation, engine and Cloud are tiles. Drag a tile to move it and the gap between two tiles to resize them. View opens and closes them, and Layout saves your arrangement for new boards.",
    scene: "Sample game",
    target: 'main[data-game] [aria-label="Layout"]',
    highlight: true,
  },
  {
    title: "Save when you are ready",
    text: "A game goes into your account when you choose Save, and you find it in Files under My analyses. Each save keeps the version before, so you can go back.",
    scene: "Sample game",
    target: 'main[data-game] [aria-label="Save"]',
  },
  ...shared("Take the tour again"),
];
