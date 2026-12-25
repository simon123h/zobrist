# Learn from your own games

Zobrist can fetch your games from Lichess and Chess.com, mark the mistakes in them, and let you look for the better moves.

## 1. Import your games

1. Click the icon **My games** on the left, a person with a tick.
2. Click **Import** and choose **Import from Lichess** or **Import from Chess.com**.
3. The first time, say who you are.
   - **Lichess**: Click **Open User**, then **Connect**, and allow the access in your browser. Then go back to the import. The access also lets Zobrist read your public and private studies, so that you can import those too.
   - **Chess.com**: Type your username and click **Save username**. Zobrist does not need your password.
4. Choose the first and last day for Lichess, or one month for Chess.com. Then click **Import games**.

![The page for the import from Chess.com. November 2026 is chosen, and below the button Import games it says: Added 4 games to Chess.com rookexample.](/images/import-games.png)

Each account gets its own database, which you find on the page **My games**. If you import the same days again, only games that are not in it yet are added. Zobrist asks for your games only when you click **Import games**.

If you already have a [database](databases.md) with your games, click its three dots on the page **Files**, then **Use as** and **My games**.

## 2. Mark your mistakes

For this you need [an engine](engines.md#_1-install-an-engine).

1. Open the database with your games. Click the first game, hold <kbd>Shift</kbd> and click the last.
2. Click one of them with the right mouse button, and then **Analyse selected games…** in the menu that opens.
3. Leave **Mark mistakes** on, click **Analyse…**, and choose a name for the new database. Your own database stays as it is.
4. When the analysis is over, go to the page **Files** and click the three dots of the new database. Choose **Use as**, then **My games**.

With **Standard**, the engine thinks for one second about each position. A game of 40 moves takes about a minute and a half. You can click **Hide** and do something else in Zobrist until it is done.

## 3. Look for the better moves

On the page **Files**, you now see **Learn from your mistakes** under **For you today**. Click **Solve**.

The board shows a position from one of your games, and beside it is the move that you played. Play a better one.

![A position from the game RookExample against Aster on the page Tactics. The game went 4. Nxe5, a blunder. 4. Nxd4 is right, and the better line stands below it.](/images/tactics.png)

| Zobrist says | What it means |
| --- | --- |
| *4. Nxd4 is right.* | You found the engine's move. Its line and evaluation appear below. |
| *That is the move from the game.* | You made the same mistake again. Try another move. |
| *4. d3 is not marked as better here.* | The analysis holds another move. Yours may still be playable, so look at it with an engine. |

**Show solution** tells you the move. **Open game** opens the whole game at this position.

You find the same exercises on the page **Tactics**, behind the puzzle piece on the left. There you can choose another database under **Open**. Zobrist takes the player with the most games for you. If that is wrong, click the name in the bar at the top and choose yours, or **Both sides** to use the mistakes of your opponents too.

Zobrist does not remember which mistakes you have solved.

## 4. Solve puzzles

**Tactics** also takes puzzles that you have as a PGN file. To try it, use <a href="/famous-puzzles.pgn" download>famous-puzzles.pgn</a>. It holds five finishes from famous games.

1. [Create a database](databases.md#_1-create-a-database) from the PGN file.
2. On the page **Tactics**, click **Open** and choose it.
3. Play the solution on the board. Zobrist plays the moves of the other side.

A puzzle that you solve at the first try comes back after 1 day, and later after 3, 7, 14, 30 and 90 days. One that you miss stays in the list. To see the others as well, click **Left to solve** in the bar at the top and choose **All puzzles**.

In such a file, each puzzle is a game that starts from a set position and has the solution as its moves. Zobrist shows a comment before the first move as the task.
