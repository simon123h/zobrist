import { type ComponentProps, use } from "react";
import { BoardIdentity, type Component } from "../component";
import { changeEditor, commentEdit } from "../controls/Notation";
import type { Games } from "./games";

type Beside = NonNullable<Component["beside"]>;

/** The notation keeps an unfinished comment under the identity of the board, also out of view. */
const boards = new Map<number, WeakRef<object>>();
let hasDraft: Beside["hasDraft"];

/** Remembers which board shows which game, so that a sign-out finds the unfinished comments. */
export function watchDrafts<Face extends { beside: Beside }>(face: Face): Face {
  const { view: View } = face.beside;
  hasDraft = face.beside.hasDraft;
  function Watched(props: ComponentProps<Beside["view"]>) {
    boards.set(props.game.id, new WeakRef(use(BoardIdentity)));
    return <View {...props} />;
  }
  return { ...face, beside: { ...face.beside, view: Watched } };
}

/** Whether one of these open games has a comment that the player has not finished. */
export function hasUnfinishedComment(games: readonly number[]) {
  return games.some((game) => {
    const board = boards.get(game)?.deref();
    return !!board && !!hasDraft?.(board, true);
  });
}

/**
 * Writes the unfinished comment of one game into this game, which has the same moves. Returns
 * the text if that is not possible, so that the player does not lose it.
 */
function addComment(games: Games, from: number, into: number) {
  const board = boards.get(from)?.deref();
  const edit = board && commentEdit(board);
  if (!edit) return undefined;
  const picture = games.picture(into);
  // A comment from before the last change can belong to another move.
  if (picture && games.picture(from)?.editRevision === edit.editRevision) {
    const { revision, editRevision } = picture;
    const answer = games.answers.EditMove({
      type: "EditMove",
      game: into,
      ...edit,
      revision,
      editRevision,
    });
    if (answer.picture) return undefined;
  }
  return edit.action.text;
}

/** An open game with its unfinished comment, or with the text that it cannot take. */
export function textWithComment(games: Games, game: number) {
  const text = games.text(game);
  if (!text || !hasUnfinishedComment([game])) return { text };
  const copy = games.open(text).game;
  const refused = addComment(games, game, copy);
  const { pgn } = games.text(copy) ?? text;
  games.answers.CloseGame({ type: "CloseGame", game: copy });
  return { text: { ...text, pgn }, refused };
}

/** Puts the unfinished comments into their games. Returns those that stay open. */
export function finishComments(games: Games) {
  return games.numbers().flatMap((game) => {
    const refused = addComment(games, game, game);
    if (refused !== undefined) return refused;
    dropComment(game);
    return [];
  });
}

/** Closes the unfinished comment of a game without a change to the game. */
export function dropComment(game: number) {
  const board = boards.get(game)?.deref();
  if (board) changeEditor(board, null);
}
