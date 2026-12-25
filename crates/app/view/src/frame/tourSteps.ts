import type { TourStep } from "../controls/tour";

type Step = TourStep & {
  /** What the window has to show for the step. */
  scene: "Files" | "Sample game";
};

/** The first thing that a new player reads. */
export const welcome = {
  title: "Welcome to Zobrist",
  text: "Your games, databases and engines work on this computer, also without internet.",
};

const pageEntry = (name: string) =>
  `nav[aria-label="Pages"] [aria-label="${name}"]`;
const onBoard = (selector: string) => `main[data-game] ${selector}`;

/** The tour of the app, in its order. */
export const steps: readonly Step[] = [
  {
    title: "Files is where you start",
    text: "Open takes a PGN file, a database or a whole folder. You can also drop a PGN anywhere in the window. The last game you worked on stands at the top.",
    scene: "Files",
    target: 'main[data-files] [role="toolbar"]',
    only: ["Basics"],
  },
  {
    title: "The other pages",
    text: "Events follows live tournaments and Engines installs chess engines. Opening repertoire, My games and Tactics help you train. The button at the top left shows their names.",
    scene: "Files",
    target: 'nav[aria-label="Pages"]',
    only: ["Basics"],
  },
  {
    title: "Bring your Lichess studies",
    text: "Connect Lichess on the page User, then import a study in Files. It becomes a database, and each chapter becomes a game. A Lichess study ends at 64 chapters. A database here goes on.",
    scene: "Files",
    target: pageEntry("User"),
    only: ["Lichess studies"],
  },
  {
    title: "Databases and PGN files",
    text: "A database is one file that holds the games and their search index. A PGN file opens where it is, and saving writes back to it. Games from other programs come in as PGN.",
    scene: "Files",
    target: 'main[data-files] [role="toolbar"]',
    only: ["ChessBase"],
  },
  {
    title: "Search a database",
    text: "Open a database and choose Filter to search by player, rating, material or pieces on their squares. Players and Tournaments list who and what is in it. Prepare shows what an opponent plays.",
    scene: "Files",
    target: pageEntry("Files"),
    only: ["ChessBase"],
  },
  {
    title: "Your repertoire on the board",
    text: "In Files, use a database as your repertoire for White, Black or both colours. The board can highlight its moves, and training brings back the lines you missed sooner.",
    scene: "Files",
    target: pageEntry("Opening repertoire"),
    highlight: true,
  },
  {
    title: "Play through a game",
    text: "This is a sample game. The arrow keys and the buttons below the board go through it. To play a move, drag a piece or click it and then a square.",
    scene: "Sample game",
    target: onBoard('section[aria-label="Board"]'),
    only: ["Basics"],
  },
  {
    title: "Moves, variations and comments",
    text: "Another move becomes a variation. Right-click a move to add a comment or a symbol. On the board, drag with the right mouse button to draw an arrow.",
    scene: "Sample game",
    target: onBoard('section[aria-label="Notation"]'),
    only: ["Basics"],
  },
  {
    title: "Engines on your own computer",
    text: "This button opens an engine beside the game. The first time it offers Stockfish to download. After that it works without internet, and you can run several engines at once.",
    scene: "Sample game",
    target: onBoard('[aria-label="Start engine analysis"]'),
  },
  {
    title: "All your databases in one table",
    text: "Compare shows which moves were played in this position, with a column for each database you choose. Lichess can be one of them, and it gets the position only if you choose it.",
    scene: "Sample game",
    target: onBoard('[aria-label="Compare"]'),
    highlight: true,
  },
  {
    title: "Arrange the page your way",
    text: "Board, notation, engines and databases are tiles. Drag a tile to move it and the gap between two tiles to resize them. View adds more, and Layout saves your arrangement for new boards.",
    scene: "Sample game",
    target: onBoard('[aria-label="Layout"]'),
    highlight: true,
  },
  {
    title: "Learn from your own games",
    text: "Analyse this game draws the evaluation and marks the mistakes. For many games at once, select them in a list. Tactics turns the mistakes into exercises.",
    scene: "Sample game",
    target: onBoard('[aria-label="Analysis"]'),
    highlight: true,
  },
  {
    title: "Save when you are ready",
    text: "A game goes into its PGN file or database when you choose Save. The app keeps earlier states of a PGN file, so you can go back.",
    scene: "Sample game",
    target: onBoard('[aria-label="Save"]'),
  },
  {
    title: "Take the tour again",
    text: "You find the guided tour and all keyboard shortcuts in this menu, under Help.",
    scene: "Sample game",
    target: 'header [aria-label="Application menu"]',
  },
];

/** Morphy's opera game of 1858, with a comment and a variation to show in the notation. */
export const samplePgn = `[Event "Paris Opera"]
[Site "Paris"]
[Date "1858.??.??"]
[White "Morphy, Paul"]
[Black "Duke Karl / Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 $6 {The bishop will have to leave again.}
4. dxe5 Bxf3 (4... dxe5 5. Qxd8+ Kxd8 6. Nxe5 {wins a pawn.}) 5. Qxf3 dxe5
6. Bc4 Nf6 7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7
12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7
16. Qb8+ $3 {White gives the queen for mate.} Nxb8 17. Rd8# 1-0
`;
