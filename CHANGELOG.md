# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0](https://github.com/echo8134/zobrist/compare/v0.4.0...v0.5.0) - 2026-12-24

### Added

- find names without typing their accents ([#489](https://github.com/echo8134/zobrist/pull/489))
- analyse the open game and show its evaluation as a graph ([#512](https://github.com/echo8134/zobrist/pull/512))
- filter a database by comments, variations and move judgements ([#510](https://github.com/echo8134/zobrist/pull/510))
- show last moves, arrows and a framed board in the game preview ([#479](https://github.com/echo8134/zobrist/pull/479))
- filter a database by material ([#517](https://github.com/echo8134/zobrist/pull/517))
- learn from the mistakes in your own games on the page Tactics ([#513](https://github.com/echo8134/zobrist/pull/513))
- list the players and tournaments of a database ([#484](https://github.com/echo8134/zobrist/pull/484))
- analyse a position with Stockfish in the web client ([#515](https://github.com/echo8134/zobrist/pull/515))
- offer Leela Chess Zero on Macs ([#525](https://github.com/echo8134/zobrist/pull/525))
- help players start on empty Files and My games pages ([#524](https://github.com/echo8134/zobrist/pull/524))
- highlight the moves of the opening repertoire on the board ([#514](https://github.com/echo8134/zobrist/pull/514))
- give every dialog the same look and button order ([#519](https://github.com/echo8134/zobrist/pull/519))
- use one database as the opening repertoire for both colors ([#506](https://github.com/echo8134/zobrist/pull/506))
- offer the same engines on Windows and Mac as on Linux ([#516](https://github.com/echo8134/zobrist/pull/516))
- filter the games of a database in a window ([#481](https://github.com/echo8134/zobrist/pull/481))
- put the tools of a database in one bar above its games ([#477](https://github.com/echo8134/zobrist/pull/477))
- show comments and variations in the game preview ([#464](https://github.com/echo8134/zobrist/pull/464))

### Fixed

- keep the analysed games when their database cannot be saved ([#495](https://github.com/echo8134/zobrist/pull/495))
- *(deps)* override cross-spawn to ^7.1.1 ([#492](https://github.com/echo8134/zobrist/pull/492))
- say why an analysis of selected games did not start and keep the choice ([#488](https://github.com/echo8134/zobrist/pull/488))

### Performance

- filter and sort the games of large databases faster ([#490](https://github.com/echo8134/zobrist/pull/490))
- add downloaded games to large databases in seconds ([#480](https://github.com/echo8134/zobrist/pull/480))

## [0.4.0](https://github.com/echo8134/zobrist/compare/v0.3.0...v0.4.0) - 2026-12-24

### Added

- show the new move of each analysed game ([#459](https://github.com/echo8134/zobrist/pull/459))
- find the first new move of each game ([#452](https://github.com/echo8134/zobrist/pull/452))
- analyse selected games with your engine ([#450](https://github.com/echo8134/zobrist/pull/450))
- analyse the games of a database with a local engine ([#444](https://github.com/echo8134/zobrist/pull/444))
- save games at once and keep the search index in the collection file ([#423](https://github.com/echo8134/zobrist/pull/423))
- *(store)* find any position in a large database within milliseconds ([#397](https://github.com/echo8134/zobrist/pull/397))
- *(app)* explore games, analyse positions and follow live chess in the full app
- mark mistakes and show better moves in analysed games ([#461](https://github.com/echo8134/zobrist/pull/461))
- *(notation)* view and edit the time left and time spent on each move ([#276](https://github.com/echo8134/zobrist/pull/276))
- *(desktop)* search large databases without a wait, also after a restart ([#404](https://github.com/echo8134/zobrist/pull/404))
- *(store)* search several databases at once without a wait ([#414](https://github.com/echo8134/zobrist/pull/414))
- *(desktop)* see which moves were played from the current position
- *(desktop)* customise the window, browse engines and copy lines from matching games ([#310](https://github.com/echo8134/zobrist/pull/310))
- *(app)* start the engine with its pane and choose how many lines it shows ([#187](https://github.com/echo8134/zobrist/pull/187))
- *(desktop)* manage sign-in and import public Chess.com games in My games ([#372](https://github.com/echo8134/zobrist/pull/372))
- print selected games with a preview of the pages ([#454](https://github.com/echo8134/zobrist/pull/454))
- show a note after an import only when it had problems ([#449](https://github.com/echo8134/zobrist/pull/449))
- choose the columns of a game list at the cursor ([#446](https://github.com/echo8134/zobrist/pull/446))
- *(desktop)* offer to save an edited game before closing its tab ([#389](https://github.com/echo8134/zobrist/pull/389))
- *(desktop)* separate sign-in from public Chess.com imports ([#390](https://github.com/echo8134/zobrist/pull/390))
- *(desktop)* copy, export or train from selected games ([#375](https://github.com/echo8134/zobrist/pull/375))
- *(desktop)* open and convert a PGN from its folder in Files ([#373](https://github.com/echo8134/zobrist/pull/373))
- *(desktop)* record optional local navigation steps for feedback ([#378](https://github.com/echo8134/zobrist/pull/378))
- *(web)* search the current position from Cloud and choose collections with the arrow ([#377](https://github.com/echo8134/zobrist/pull/377))
- *(web)* find saved analyses by title ([#365](https://github.com/echo8134/zobrist/pull/365))
- *(app)* compare ten open-source engines and tune analysis memory ([#371](https://github.com/echo8134/zobrist/pull/371))
- *(desktop)* preview app colours and group board and library settings ([#368](https://github.com/echo8134/zobrist/pull/368))
- *(desktop)* prepare and copy beta feedback in Assistant ([#367](https://github.com/echo8134/zobrist/pull/367))
- *(desktop)* choose Lichess and reach engine options from Cloud ([#370](https://github.com/echo8134/zobrist/pull/370))
- *(desktop)* search a position with one click on Cloud ([#352](https://github.com/echo8134/zobrist/pull/352))
- *(web)* open saved analyses, User and Settings from the sidebar ([#353](https://github.com/echo8134/zobrist/pull/353))
- *(desktop)* explain a Cloud collection beside its name ([#349](https://github.com/echo8134/zobrist/pull/349))
- *(desktop)* see matching games below the moves on the board ([#346](https://github.com/echo8134/zobrist/pull/346))
- *(web)* search Cloud beside the board without leaving your analysis ([#341](https://github.com/echo8134/zobrist/pull/341))
- *(desktop)* search Cloud beside the board without leaving analysis ([#340](https://github.com/echo8134/zobrist/pull/340))
- *(web)* analyze a game from the selected move on the desktop board ([#336](https://github.com/echo8134/zobrist/pull/336))
- *(web)* step between matching games with the desktop board controls ([#322](https://github.com/echo8134/zobrist/pull/322))
- *(web)* step through reference games with the desktop keys ([#320](https://github.com/echo8134/zobrist/pull/320))
- *(web)* sign in with Google or a personal access code from one card ([#317](https://github.com/echo8134/zobrist/pull/317))
- *(web)* play through your first game and download Zobrist before signing in ([#313](https://github.com/echo8134/zobrist/pull/313))
- *(board)* see both players’ times, titles, flags and ratings beside the board ([#302](https://github.com/echo8134/zobrist/pull/302))
- *(files)* search all your Lichess studies from a list of ten ([#287](https://github.com/echo8134/zobrist/pull/287))
- *(desktop)* explore six sample collections in a separate demo profile ([#286](https://github.com/echo8134/zobrist/pull/286))
- *(app)* show the notation, the engine and the other panes as tiles ([#198](https://github.com/echo8134/zobrist/pull/198))
- *(app)* show a board tab as tiles with the real board in its tile ([#196](https://github.com/echo8134/zobrist/pull/196))
- *(app)* arrange empty tiles on the new page Tiles ([#191](https://github.com/echo8134/zobrist/pull/191))
- *(app)* right-click a move for its variation tools and its symbols ([#186](https://github.com/echo8134/zobrist/pull/186))
- *(app)* switch on an empty pane for databases beside the board ([#185](https://github.com/echo8134/zobrist/pull/185))
- *(app)* switch the panes beside the board on and off in View ([#181](https://github.com/echo8134/zobrist/pull/181))
- *(app)* find every tool of the board page in the menus Game, Edit, and View ([#177](https://github.com/echo8134/zobrist/pull/177))

### Fixed

- read moves in long notation, figurines and German letters, and report unreadable ones ([#443](https://github.com/echo8134/zobrist/pull/443))
- read games to the end when a capture mark is missing or a FEN tag has wrong castling rights ([#437](https://github.com/echo8134/zobrist/pull/437))
- limit the size of one game ([#433](https://github.com/echo8134/zobrist/pull/433))
- *(core)* keep the result of a game whose moves end without one ([#431](https://github.com/echo8134/zobrist/pull/431))
- *(core)* keep a move symbol that ends a PGN ([#413](https://github.com/echo8134/zobrist/pull/413))
- convert large databases with a quarter of the memory ([#462](https://github.com/echo8134/zobrist/pull/462))
- answer every position search when many arrive at once ([#428](https://github.com/echo8134/zobrist/pull/428))
- *(store)* keep searching when a position index holds impossible lengths ([#408](https://github.com/echo8134/zobrist/pull/408))
- *(store)* clean up unfinished files after a crash ([#421](https://github.com/echo8134/zobrist/pull/421))
- *(store)* answer at once when a database has no game with that number ([#416](https://github.com/echo8134/zobrist/pull/416))
- *(engine)* keep analyzing when an engine writes text that is not UTF-8 ([#407](https://github.com/echo8134/zobrist/pull/407))
- *(app)* say how to withdraw the Lichess access when the account cannot be saved ([#210](https://github.com/echo8134/zobrist/pull/210))
- *(app)* say how to withdraw the Lichess access when Connect stops halfway ([#203](https://github.com/echo8134/zobrist/pull/203))
- show the games of a collection once its conversion is done ([#448](https://github.com/echo8134/zobrist/pull/448))
- *(desktop)* keep tabs within reach when the window narrows ([#369](https://github.com/echo8134/zobrist/pull/369))
- *(desktop)* save converted databases in the Databases folder ([#447](https://github.com/echo8134/zobrist/pull/447))
- *(desktop)* align engine headings and keep engine options in their own menu ([#388](https://github.com/echo8134/zobrist/pull/388))
- *(web)* explain how to retry a failed analysis save ([#325](https://github.com/echo8134/zobrist/pull/325))
- *(desktop)* open only games that still match your selected continuation
- *(app)* keep User and Settings in the icon bar when Home lists many recent files ([#208](https://github.com/echo8134/zobrist/pull/208))

### Performance

- *(store)* open a database with added games without reading all its tags ([#424](https://github.com/echo8134/zobrist/pull/424))
- *(store)* check a line for novelties without replaying the database ([#418](https://github.com/echo8134/zobrist/pull/418))
- *(store)* open large databases on all cores ([#417](https://github.com/echo8134/zobrist/pull/417))
- *(store)* save a game to a large database in under a second ([#403](https://github.com/echo8134/zobrist/pull/403))
- *(store)* filter, sort and open games of large databases without a wait ([#401](https://github.com/echo8134/zobrist/pull/401))
- *(store)* wait less for the first position search in a collection ([#386](https://github.com/echo8134/zobrist/pull/386))
- *(store)* prepare large collections for faster position searches ([#356](https://github.com/echo8134/zobrist/pull/356))
- *(store)* speed up repeat visits to the same position ([#351](https://github.com/echo8134/zobrist/pull/351))

## [0.3.0](https://github.com/echo8134/zobrist/compare/v0.2.0...v0.3.0) - 2026-12-07

### Added

- *(app)* connect a Lichess account from User in the browser ([#167](https://github.com/echo8134/zobrist/pull/167))
- *(app)* enter the game data in a dialog in the middle of the window ([#168](https://github.com/echo8134/zobrist/pull/168))

## [0.2.0](https://github.com/echo8134/zobrist/compare/v0.1.0...v0.2.0) - 2026-12-07

### Added

- *(databases)* find and open games in your collections ([#141](https://github.com/echo8134/zobrist/pull/141))
- *(databases)* import a PGN as a new local collection ([#131](https://github.com/echo8134/zobrist/pull/131))
- download a player's public Lichess games into a PGN file ([#114](https://github.com/echo8134/zobrist/pull/114))
- *(app)* restore an earlier state of a PGN from Files ([#115](https://github.com/echo8134/zobrist/pull/115))
- *(databases)* keep local chess collections on this device ([#101](https://github.com/echo8134/zobrist/pull/101))
- open a finished Lichess game from its link ([#96](https://github.com/echo8134/zobrist/pull/96))
- *(app)* open a PGN file on the page Files and list its games ([#71](https://github.com/echo8134/zobrist/pull/71))
- *(pgn)* replace one game in a PGN file ([#67](https://github.com/echo8134/zobrist/pull/67))
- *(pgn)* list games and add them to a PGN file ([#42](https://github.com/echo8134/zobrist/pull/42))
- show the recorded evaluation and clock for the selected move ([#124](https://github.com/echo8134/zobrist/pull/124))
- *(app)* add an engine line to the game as a variation ([#129](https://github.com/echo8134/zobrist/pull/129))
- *(app)* start and stop the default engine on the board ([#113](https://github.com/echo8134/zobrist/pull/113))
- *(app)* set up positions and copy and paste chess games ([#86](https://github.com/echo8134/zobrist/pull/86))
- *(app)* set up a position and exchange games as PGN text ([#74](https://github.com/echo8134/zobrist/pull/74))
- *(app)* keep arrows and colored squares at each position ([#72](https://github.com/echo8134/zobrist/pull/72))
- *(app)* edit game details and results ([#70](https://github.com/echo8134/zobrist/pull/70))
- *(app)* undo and redo changes to an open game ([#68](https://github.com/echo8134/zobrist/pull/68))
- *(app)* set comments and annotation symbols in open games ([#66](https://github.com/echo8134/zobrist/pull/66))
- *(app)* keep each open game's position and notation together ([#63](https://github.com/echo8134/zobrist/pull/63))
- *(core)* read and write arrows and colored squares in PGN comments ([#61](https://github.com/echo8134/zobrist/pull/61))
- *(core)* promote variations and delete moves from a game ([#49](https://github.com/echo8134/zobrist/pull/49))
- *(core)* play moves and variations anywhere in a game ([#41](https://github.com/echo8134/zobrist/pull/41))
- *(app)* close again to stop a game import or download ([#145](https://github.com/echo8134/zobrist/pull/145))
- *(app)* delete a game from a PGN on Files ([#136](https://github.com/echo8134/zobrist/pull/136))
- *(app)* open a game of a PGN file and save it back ([#77](https://github.com/echo8134/zobrist/pull/77))
- check endgame positions and moves with the Lichess tablebase ([#140](https://github.com/echo8134/zobrist/pull/140))
- *(app)* reopen your boards after an unexpected shutdown ([#143](https://github.com/echo8134/zobrist/pull/143))
- *(app)* add your public Lichess games to a PGN from User ([#139](https://github.com/echo8134/zobrist/pull/139))
- *(app)* drop a PGN file on the window to open its games ([#137](https://github.com/echo8134/zobrist/pull/137))
- *(app)* keep one copy of zobrist open per data folder ([#134](https://github.com/echo8134/zobrist/pull/134))
- *(app)* reopen a recent PGN file from Home ([#126](https://github.com/echo8134/zobrist/pull/126))
- *(app)* reopen your boards where you left them ([#104](https://github.com/echo8134/zobrist/pull/104))
- *(app)* recover your file list from its last good copy ([#122](https://github.com/echo8134/zobrist/pull/122))
- *(app)* choose your pieces, board colours, and coordinates ([#109](https://github.com/echo8134/zobrist/pull/109))
- *(app)* remember your Lichess name on this device ([#103](https://github.com/echo8134/zobrist/pull/103))
- *(app)* remember installed engines and choose the default ([#102](https://github.com/echo8134/zobrist/pull/102))
- *(app)* keep your PGN files and folders together on the Files page ([#88](https://github.com/echo8134/zobrist/pull/88))
- *(app)* show Lichess and Chess.com on the User page ([#95](https://github.com/echo8134/zobrist/pull/95))
- *(app)* open the game data form on the first save ([#85](https://github.com/echo8134/zobrist/pull/85))
- *(app)* open a game of a file with a click and save it from its tab ([#82](https://github.com/echo8134/zobrist/pull/82))
- *(app)* write comments and set symbols below the notation ([#81](https://github.com/echo8134/zobrist/pull/81))
- *(app)* fill in the data of a game in a form above the notation ([#80](https://github.com/echo8134/zobrist/pull/80))
- *(app)* undo, redo, promote, and delete with buttons above the notation ([#79](https://github.com/echo8134/zobrist/pull/79))
- *(app)* walk through the game and show its variations ([#75](https://github.com/echo8134/zobrist/pull/75))
- *(app)* draw arrows and mark squares on the board ([#76](https://github.com/echo8134/zobrist/pull/76))
- *(app)* make moves on the board ([#73](https://github.com/echo8134/zobrist/pull/73))
- *(app)* show a board in a tab ([#69](https://github.com/echo8134/zobrist/pull/69))
- *(app)* open and close tabs in the top bar ([#44](https://github.com/echo8134/zobrist/pull/44))
- *(app)* add Events and User to the icon bar ([#40](https://github.com/echo8134/zobrist/pull/40))
- *(app)* collapse the icon bar to a strip of icons ([#31](https://github.com/echo8134/zobrist/pull/31))
- *(app)* give the window a top bar, an icon bar, and pages ([#29](https://github.com/echo8134/zobrist/pull/29))

### Fixed

- *(pgn)* keep the original file when added games would be lost ([#108](https://github.com/echo8134/zobrist/pull/108))
- *(app)* show how to recover damaged engine and account lists ([#123](https://github.com/echo8134/zobrist/pull/123))
- *(app)* save one copy of a game on a double-click ([#105](https://github.com/echo8134/zobrist/pull/105))

## [0.1.0](https://github.com/echo8134/zobrist/releases/tag/v0.1.0) - 2026-11-24

### Added

- *(store)* create a database from PGN and export its games ([#20](https://github.com/echo8134/zobrist/pull/20))
- *(pgn)* write games as PGN ([#11](https://github.com/echo8134/zobrist/pull/11))
- read games from a PGN file ([#7](https://github.com/echo8134/zobrist/pull/7))
