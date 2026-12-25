# Settings and shortcuts

The page **Settings** is behind the gear at the bottom left. You need none of it to start. Change what bothers you, and Zobrist remembers it.

## Change the colours of the app

Zobrist starts dark. To change that, open **Settings**, choose **Theme**, and click **Light**, **Midnight** or **Sepia**.

![The page Settings with the category Theme. Sepia is chosen beside Dark, Light and Midnight, and the whole window has its colours.](/images/theme.png)

If none of them suits you, make your own:

1. Click the theme that comes closest, and then **Customise…**
2. Choose a background, a text colour and an accent. The window shows them at once.
3. Click **Save**. Your theme now stands beside the others as **Custom**.

If the text would be hard to read, Zobrist says what to change before you can save.

## Change the board and the pieces

Choose **Board appearance** in the settings. The same choices are in the menu **View** above every board.

![Board appearance with a preview of the board, ten board colours and six piece sets.](/images/board-appearance.png)

Further down are two switches that show more on the board. Both are on from the start:

- **Highlight repertoire moves** puts a violet frame on each square to which [your repertoire](repertoire.md) moves the piece that you point at or hold.
- **Colour the squares of a held piece** lets your [default engine](engines.md) rate the moves of a piece while you hold it, from dark green for the best to red for a blunder. Moves of your repertoire keep only their violet frame, unless you also turn on **Rate repertoire moves too**.

## Choose where new files go

For new files, Zobrist offers the folder **Zobrist** in your documents. To use another one, choose **Local library** in the settings and click **Choose folder…** Files you already have stay where they are.

## Make a backup

Your games and databases are ordinary files. Copy them like any other file. Zobrist keeps the rest, such as open boards and your training progress, in a folder of its own:

1. In **Local library**, click **Open data folder**.
2. Close Zobrist.
3. Copy the whole folder to another disk.

If you are signed in to Lichess, this folder can hold your sign-in too. Do not give the copy to anyone.

## Get perfect endgames without a connection

For positions with few pieces, the result with best play is known. It is stored in files that are called tablebases.

1. Choose **Endgame tablebases** in the settings.
2. Click **Download up to 5 pieces**. This takes 984 MB. If you already have Syzygy files, click **Choose folder…** instead.
3. On a board, open the menu **View** and choose **Endgame tablebase**.

The tile shows whether the position is won, drawn or lost, and the same for every move. Your engines use the files as well.

For positions that your files do not cover, the tile can ask Lichess. It does so only after you click **Ask Lichess**, and then sends each position with up to 7 pieces until you stop it.

## Keyboard shortcuts

If a key does nothing, click the board first. On a Mac, use the Control key where the tables say <kbd>Ctrl</kbd>. Command works too for closing a tab and copying games.

### Move through a game

| Key | What it does |
| --- | --- |
| <kbd>←</kbd> <kbd>→</kbd> | go to the previous or next move |
| <kbd>Home</kbd> <kbd>End</kbd> | go to the starting position or the end of the line |
| <kbd>↓</kbd> | choose between the next move and its variations |
| <kbd>X</kbd> | show what the other side threatens, while an engine runs |

### Annotate a move

| Key | What it does |
| --- | --- |
| <kbd>!</kbd> or <kbd>?</kbd> | choose a symbol for the move, such as !! or ?! |
| <kbd>=</kbd> | choose a symbol for the position, such as ± |
| <kbd>C</kbd> | write a comment after the move |
| <kbd>Shift</kbd>+<kbd>C</kbd> | write a comment before the move |
| <kbd>Enter</kbd> | finish the comment |
| <kbd>Shift</kbd>+<kbd>Enter</kbd> | start a new line in the comment |
| <kbd>Esc</kbd> | leave the comment without changing it |

### Save and undo

| Key | What it does |
| --- | --- |
| <kbd>Ctrl</kbd>+<kbd>S</kbd> | save the game |
| <kbd>Ctrl</kbd>+<kbd>Z</kbd> | take back the last change |
| <kbd>Ctrl</kbd>+<kbd>Y</kbd> | bring it back |
| <kbd>F2</kbd> | edit the players, the event and the result |
| <kbd>Ctrl</kbd>+<kbd>W</kbd> | close the tab |

### Choose games in a database

| Key | What it does |
| --- | --- |
| <kbd>↑</kbd> <kbd>↓</kbd> | select the previous or next game |
| <kbd>Shift</kbd>+<kbd>↑</kbd> or <kbd>↓</kbd> | select several games |
| <kbd>Enter</kbd> | open the game |
| <kbd>Ctrl</kbd>+<kbd>C</kbd> | copy the selected games |

The settings list a few more under **Keyboard shortcuts**. The same list is in the Application menu at the top right, under Help.

## Draw on the board

Hold the right mouse button and drag from one square to another to draw an arrow. Hold <kbd>Shift</kbd> and click a square to draw a circle.

Both are green. For another colour, hold a key while you use the right mouse button:

| Key | Colour |
| --- | --- |
| <kbd>Shift</kbd> | red |
| <kbd>Alt</kbd> | blue |
| <kbd>Shift</kbd>+<kbd>Alt</kbd> | yellow |

Draw an arrow or circle again to remove it. Click an empty square to remove them all. They belong to the position and are saved with your game.
