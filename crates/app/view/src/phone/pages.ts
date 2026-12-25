/** The pages over the board. The back key of the system closes the last one. */
export function pageStack<Page>(draw: (pages: readonly Page[]) => void) {
  // An answer can come long after the player left the page where they asked for it.
  let pages: readonly Page[] = [];
  const show = (next: readonly Page[]) => {
    pages = next;
    draw(next);
  };
  return {
    /** The history now stands at this many pages. */
    reached(count: number) {
      // A browser can go forward again, but the page of that step is gone.
      if (count > pages.length) history.go(pages.length - count);
      else show(pages.slice(0, count));
    },
    open(page: Page) {
      if (pages.at(-1) === page) return;
      show([...pages, page]);
      history.pushState(pages.length, "");
    },
    back: () => history.back(),
    toBoard() {
      const steps = pages.length;
      show([]);
      // Going no step back would load the page again, and one too many would leave the app.
      if (steps > 0) history.go(-steps);
    },
  };
}
