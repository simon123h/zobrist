# Analyse with an engine

An engine is a program that looks for the best moves. Zobrist runs it on your own computer, so it also works without an internet connection.

## 1. Install an engine

1. Click the chip icon on the left to open the page **Engines**.
2. Click **Install** on the card of Stockfish.
3. Wait until the card says **Ready**.

![The page Engines. Under Local engines are two cards. Stockfish is installed, ready and the default. Reckless can be installed.](/images/engines.png)

Stockfish is very strong and needs no graphics card, so it is a good first choice. The line with the number of **more engines** below the cards opens the list of the others. Zobrist gets each engine from its own project and checks the files before it uses them.

If an engine is already on your computer, click **Add engine…** and choose its program. It has to understand UCI, the usual language between chess programs and engines.

If you have several engines, click **Make default** on the card of the one that you want to use most.

## 2. Analyse a position

Open a game and click the chip icon above the board, **Start engine analysis**. Your default engine starts, and its best lines appear below the board. They follow you from move to move. Click the icon again to stop.

Each line begins with its evaluation, always as White sees it.

| Evaluation | Meaning |
| --- | --- |
| +0.50 | White is better by about half a pawn |
| −0.50 | Black is better by about half a pawn |
| White mates in 2 | White can force mate in two moves |

While the engine runs, you can do more with its lines.

| You want to | Do this |
| --- | --- |
| see more or fewer lines | click + or − above the lines |
| see a move of a line on the board | point at the move |
| put a line into your game | click the line and choose **Copy to notation** |
| see what the other side threatens | press <kbd>X</kbd>, and again to go back |
| give the engine more threads or memory | click the gear above the lines, and start the engine again after you save |
| use another engine | click the small arrow beside the chip icon and choose it |

### See how good a move is before you play it

Pick up a piece. Your default engine puts a frame inside each square that the piece can go to, from dark green for the best move to red for a blunder. A move of your opening repertoire has a violet frame, which also shows when you only point at the piece.

You can turn both off in **Settings**, on the page **Board appearance**, under **Live analysis** and **Opening repertoire**.

## 3. Analyse a whole game

1. Open the game and choose **Analyse this game…** in the menu **Analysis**.
2. Choose how long the engine thinks about each position: **Quick** for 0.2 seconds, **Standard** for 1 second, or **Thorough** for 5 seconds.
3. Click **Analyse this game**.

![The Opera game after the analysis. The moves have marks such as 9... b5 with a question mark and a better line below. A graph below the board shows how White's advantage grows.](/images/analysis.png)

Your default engine marks the mistakes with ?!, ? or ??, and adds the better line to each. The more white there is in the graph, the better White stands. The dots are the mistakes. Click in the graph to go to a move.

The marks and lines are now part of your game. Press <kbd>Ctrl</kbd>+<kbd>S</kbd> to keep them, or <kbd>Ctrl</kbd>+<kbd>Z</kbd> to take them all back.

To analyse several games at once, open their [database](databases.md) or PGN file. Click the first game, hold <kbd>Shift</kbd> and click the last. Then click one of them with the right mouse button. **Analyse selected games…** starts the analysis. The results go into a new database, and your own file stays as it is. With the marks, you can [learn from your own mistakes](my-games.md).

## 4. Play against an engine

1. Open a new board, or go to the position where the game should begin.
2. Choose **Play against the engine…** in the menu **Training**.
3. Choose the engine, its strength and your colour, and click **Start game**.

Some engines only play at their full strength. **Take back** undoes your last move.

## 5. Look up stored analysis

**Lichess Engine** and **ChessDB** are in the same menu as your engines, behind the small arrow beside the chip icon. They calculate nothing. They look up evaluations that are already stored on the internet, and know many standard positions but not every one.

While one of them runs, Zobrist sends each position on that board to the service. If you do not want to see them in the menu, turn them off under **Cloud engines** on the page **Engines**.
