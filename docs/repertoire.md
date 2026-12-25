# Train your opening repertoire

A repertoire is the set of opening moves that you want to play. In Zobrist it is a database with your lines. Zobrist shows its moves on the board and asks you for them until you know them.

## 1. Make a repertoire

To try it, use <a href="/e4-repertoire.pgn" download>e4-repertoire.pgn</a>, a small repertoire for White that begins with 1. e4.

1. [Create a database](databases.md#_1-create-a-database) from the PGN file.
2. On the page **Files**, click the three dots of the database.
3. Choose **Use as**, then **White repertoire**.

There is also **Black repertoire**, and **Repertoire for both colours** for a database that holds lines for both sides.

To build your own, choose **New database…** in the menu **New** on the page **Files**. Then play a line on a new board and [save it as a new game](databases.md#_4-add-a-game) in this database. If the other side has several good replies, go back and play the next one. It becomes a variation, and variations belong to your repertoire too.

You can also keep a warning in your lines. If you mark one of your own moves with ?!, ? or ??, the training never takes it as right.

## 2. See your moves on the board

Point at a piece on any board. A violet frame marks each square to which your repertoire moves this piece. The frames also show while you hold the piece.

![A board after 1. e4 c5 2. Nf3 Nc6. The bishop on f1 is selected, and a violet frame on b5 shows the move of the repertoire.](/images/repertoire.png)

Zobrist does not save these frames in your game. The open book above the board, **Repertoire moves**, hides them there and shows them again. If you do not want them on any board, turn off **Highlight repertoire moves** in the [settings](settings.md#change-the-board-and-the-pieces). In a game against an engine you see them only after a click on the open book.

## 3. Train your moves

1. Click the open book on the left to open the page **Opening repertoire**.
2. Click **Train** beside your repertoire.
3. Play the move of your repertoire on the board. **Show move** tells you if you do not know it.

![The training after 1. e4 e5. It says that 1. e4 is right and that 19 of 26 positions are left. The choice New positions stands at 20 a day.](/images/training.png)

After a right move, Zobrist plays a reply from your repertoire and asks for the next move. How soon a position comes back depends on your answer.

| Your answer | The position comes back |
| --- | --- |
| right at the first try | after 1 day, and later after 3, 7, 14, 30 and 90 days |
| wrong, or you let Zobrist show the move | in the same training, when the others are done |

Zobrist asks for at most 20 new positions a day, in all your repertoires together. To change that, choose another number or **All at once** under **New positions**. Positions that come back do not count.

When positions are waiting, you see **Train your repertoire** on the page **Files**, under **For you today**.

In a repertoire for both colours, choose the side under **Play**. If a line is for one side only, open the database and click the line. Then choose **White** or **Black** in the menu **Actions**.

To go through a single line, for example before a game, open the database and right-click the line. Then choose **Train this line**. Zobrist asks for all its positions in their order, also for those that you know. Your right answers there do not change when a known position comes back, but a mistake brings it back soon. With several lines selected, the entry is called **Train selected lines**.

## 4. Change a line

1. Open the line from your database and go to the position where you want to add something.
2. Play the new moves on the board.
3. Press <kbd>Ctrl</kbd>+<kbd>S</kbd>.

The training then asks for the new positions too. It remembers what you already know.

## 5. Find moves for your repertoire

Your own databases show [what was played in a position](databases.md#_3-look-up-a-position), how often, and how White scored. For more games, click the small arrow beside **Cloud** above the board.

- **Lichess Masters** shows games of strong players.
- **Lichess Online** shows games that were played on Lichess. You can filter them by time control and rating.

For both, you sign in with a Lichess account, and Zobrist sends the position on your board to Lichess. The sign-in also lets Zobrist read your studies.

## 6. Prepare against a player

1. Open a database with games of your opponent and click **Prepare** above the list.
2. Type the name and click it in the list.
3. Choose **You play White** or **You play Black**.

You see which openings this player chose, how often, and how the player scored with them. Click an opening to see its variations and latest games. **Open on the board** shows the line that was played most.
