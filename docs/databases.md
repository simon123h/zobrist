# Keep your games in a database

A database is one file that holds many games. You can search it by player, year, opening or material, and look up the position on your board in it.

If you have no games at hand, use <a href="/famous-games.pgn" download>famous-games.pgn</a>. It holds twelve games from 1834 to 1918, and the examples below use it.

## 1. Create a database

1. On the page **Files**, open **Open**, choose **Open file…** and pick your PGN file.
2. Click **Convert to database…** above the list of games.
3. Choose a name and a folder.

The database opens when it is ready. Your PGN file stays as it was. The name of a database file ends in `.zobrist`, and **Files** lists your databases under **Databases**.

**Open file…** also takes a PGN file in a ZIP file or one that ends in `.pgn.zst`. To start without games, choose **New database…** in the menu **New**.

## 2. Find a game

![The twelve games in a table. The game Morphy against Duke Karl and Count Isouard is selected, and its board and moves are shown on the right.](/images/database.png)

Click a game to see it on the right. Double-click it to open it on a board. A click on the heading of a column sorts the table, and a second click turns the order around.

To see only some of the games, click **Filter**. It has four pages.

| Page | Finds games by |
| --- | --- |
| **Game** | player, event, year, ECO code, Elo and result |
| **Annotations** | comments, variations, arrows, and symbols such as ?? |
| **Material** | the pieces left, for example a rook ending |
| **Position** | pieces that you put on a board |

The button at the bottom counts the games while you type. With *Morphy* as the player, it says **Show 2 games**. Click it to see them. Each filter then stands above the table, where you can remove it.

If you need the same search again, click **Save search…** in the filter window and give it a name. It then waits above the table of this database.

**Players** and **Tournaments** list the names in the database. Click a name to see its games.

## 3. Look up a position

1. Open a game and go to a position, for example the one after 1. e4 e5 2. Nf3 Nc6.
2. Click the small arrow beside the database icon above the board, and choose your database.

![A game on the board after 2... Nc6. Below its moves, a table shows the next moves Bc4, Bb5 and Nc3 with their numbers of games, and the four games beside it.](/images/position.png)

The table shows what was played next, how often, and how White scored. The games themselves are beside it. Both follow you when you go to another move.

- Click a move to play it on your board. If your game went another way, the move becomes a variation.
- Click its number of games to see only those games.
- Double-click a game to open it at this position.

## 4. Add a game

1. Open the game, or play it on a new board.
2. Open the menu **Game** and choose **Save as new game**.
3. Under **Database…**, choose your database.
4. Fill in the names and the result, and click **Add game**.

When you change a game that you opened from a database, <kbd>Ctrl</kbd>+<kbd>S</kbd> saves it back to its place there.

## 5. Look after your databases

Under **Databases** on the page **Files**, click the three dots of a database.

| Entry | What it does |
| --- | --- |
| **Use as** | says what the database is for, such as **My games** or **White repertoire**. You can tick several |
| **Rename in Files…** | changes the name shown in Zobrist, not the name of the file |
| **Make a copy…** | creates a second database to work on |
| **Merge into a new database…** | puts the games of several databases into a new one and keeps games that occur twice |
| **Save backup…** | saves a copy with the date in its name, which **Files** does not list |
| **Remove from Files** | takes the database off the list and keeps the file |
