# Open your first game

This page takes one game from opening it to saving your own notes. If you have no game at hand, use the one below.

## 1. Get a game on the board

The first time, Zobrist welcomes you and offers a guided tour. Click **Start the tour** or **Skip**. The tour stays in the Application menu under Help.

Behind the welcome is the page **Files**. Its menu **Open** lists the ways to bring in a game. The icons on the left lead to the other pages. Point at one to see its name.

![The page Files with the menu Open. Its entries are Open file, Open folder, Paste PGN, Open Lichess link, and Recent files and boards.](/images/files.png)

- **You have a PGN file.** Drag it into the window, or choose **Open file…** and pick it. Zobrist lists its games. Double-click one to open it.
- **You have a link to a Lichess game.** Choose **Open Lichess link…** and paste it.
- **You have the moves as text.** Choose **Paste PGN…**, paste them, and click **Open as new game**.

To try the last one, copy this game. Paul Morphy played it at the Paris Opera in 1858.

```text
[Event "Paris Opera"]
[Site "Paris"]
[Date "1858.??.??"]
[White "Morphy, Paul"]
[Black "Duke Karl / Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6
7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7
12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7
16. Qb8+ Nxb8 17. Rd8# 1-0
```

## 2. Play through it

Click a move in the notation to see its position, or use the keys.

| Key | Goes to |
| --- | --- |
| <kbd>→</kbd> | the next move |
| <kbd>←</kbd> | the previous move |
| <kbd>End</kbd> | the end of the line |
| <kbd>Home</kbd> | the starting position |

The other keys are in [Settings and shortcuts](settings.md#keyboard-shortcuts).

## 3. Add your own move and a comment

1. Go to 7. Qb3. Black now played 7... Qe7. What if the knight takes on e4?
2. Play the move on the board. Zobrist adds 7... Nxe4 as a variation and keeps the game as it was.
3. Press <kbd>?</kbd> and choose **Blunder**. The move becomes 7... Nxe4??
4. Press <kbd>C</kbd>, write your comment, and press <kbd>Enter</kbd>.

To take back the last change, press <kbd>Ctrl</kbd>+<kbd>Z</kbd>.

## 4. Ask an engine

1. Click the chip icon above the board, **Start engine analysis**.
2. The first time, Zobrist offers Stockfish. Click **Install** and wait until it is ready.
3. Click the chip icon again. The best lines appear below the board and follow you from move to move.

In the position after 7... Nxe4, Stockfish finds a mate in two: 8. Bxf7+ and 9. Qe6#.

Click the icon once more to stop the engine. [Analyse with an engine](engines.md) shows what else it can do.

## 5. Save it

A dot in the tab means that the game has changes you have not saved.

1. Press <kbd>Ctrl</kbd>+<kbd>S</kbd>.
2. A pasted game has no file yet, so Zobrist asks for one. Click **New PGN…** and choose a name and a folder. **Existing PGN…** adds the game to a file you already have.
3. Click **Save**.

From now on, <kbd>Ctrl</kbd>+<kbd>S</kbd> saves to that file without asking. On a Mac, use the Control key for these shortcuts too, not Command.

If you quit before you save, Zobrist opens your boards again at the next start, with their unsaved changes.

Next: [keep your games in a database](databases.md).
