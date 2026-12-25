<script setup>
import { data as changes } from "./changelog.data";
</script>

# Changelog

What is new in each version of Zobrist. Below each version, you can open the full list of its changes. To get the newest version, [update Zobrist](install.md#update).

## 0.5.0

Released on 24 December 2026.

- The page **Tactics** turns the mistakes in your analysed games into exercises. You see the position and the move that you played, and [look for a better one](my-games.md#_3-look-for-the-better-moves).
- **Analyse this game…** sends your engine through the game on the board. It marks the mistakes, adds the better line beside each, and draws a graph that shows where the game turned.
- You can [search a database](databases.md#_2-find-a-game) by material, such as rook endings, and by its comments, variations and symbols. A database also lists its players and tournaments.
- You no longer have to type accents. A search for Muller finds Müller too.
- The board can show the moves of [your repertoire](repertoire.md), and one database can hold the lines for both colours.
- The preview beside a list of games shows comments, variations and arrows.
- Large databases are faster. Zobrist adds downloaded games to them within seconds, and filters and sorts them in less time.

::: details All changes in 0.5.0
<div v-html="changes['0.5.0']"></div>
:::

## 0.4.0

Released on 24 December 2026.

- For the position on the board, Zobrist shows [which moves were played](databases.md#_3-look-up-a-position) and the games behind them. Even in a large database this takes only milliseconds, and you can ask several databases at once.
- **Analyse selected games…** sends your engine through [several games](engines.md) while you do something else. It marks the mistakes and finds the first new move of each game.
- The notation, the engine, the databases and the comments are now tiles around the board. You choose which of them you see.
- You can choose between ten free engines and compare their strength before you install one.
- You can [import your public games](my-games.md) from Chess.com, one month at a time.
- You can print the games that you select, with diagrams, and see the pages before you do. You can also copy or export them.
- The board shows the time, title, country and rating of both players. You can enter the times from your scoresheet.
- You can change the [colours of the app](settings.md#change-the-colours-of-the-app).
- Zobrist reads PGN files that it could not read to the end before, such as games in long notation, with figurines or with German letters for the pieces.

::: details All changes in 0.4.0
<div v-html="changes['0.4.0']"></div>
:::

## 0.3.0

Released on 7 December 2026.

- You sign in to Lichess in your browser, instead of typing your name into Zobrist.
- The players, the event and the result of a game have a window of their own.

::: details All changes in 0.3.0
<div v-html="changes['0.3.0']"></div>
:::

## 0.2.0

Released on 7 December 2026.

This is the first version with a board.

- You can play through a game, add moves, variations, comments and symbols, and draw arrows and circles. Every change can be undone.
- You can open a PGN file, change its games and save them back to it. If something goes wrong, Zobrist can restore an earlier state of the file.
- You can keep games in a database and search it.
- You can open a Lichess game from its link, and download all public games of a player.
- An engine can analyse the position on the board, and you can add its lines to your game.
- In an endgame with few pieces, the Lichess tablebase tells you which moves win or draw.
- When you start Zobrist, your boards are open where you left them, even after a crash.

::: details All changes in 0.2.0
<div v-html="changes['0.2.0']"></div>
:::

## 0.1.0

Released on 24 November 2026.

The first version reads and writes PGN files and makes a database from them.

::: details All changes in 0.1.0
<div v-html="changes['0.1.0']"></div>
:::
