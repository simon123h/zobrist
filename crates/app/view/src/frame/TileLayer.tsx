import { GripVertical, Maximize, Minimize, X } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Tiles } from "../board/BoardPage";
import { AnalysisTile, FaceIdentity, StartFaceTasks } from "../component";
import { Menu, type MenuPoint } from "../controls/Menu";
import styles from "./TileLayer.module.css";
import {
  addTile,
  arrange,
  closeTile,
  compareTiles,
  evenOut,
  kinds,
  layOutAutomatically,
  mayAdd,
  type Rectangle,
  readTiling,
  resizeAtGap,
  sides,
  startTiling,
  type Tile,
  type TileKind,
  type TileMove,
  type Tiling,
  tileMoveAt,
  tileMoves,
} from "./tiles";

const {
  area: areaClass,
  layer: layerClass,
  gliding: glidingClass,
  empty,
  tile: tileClass,
  added: addedClass,
  leaving: leavingClass,
  name: nameClass,
  controls: controlsClass,
  gap: gapClass,
  grip: gripClass,
  targets,
  preview,
  layoutNotice,
} = styles;

const kindNames = Object.keys(kinds) as TileKind[];
const none: ReadonlySet<string> = new Set();
const moveLabels = {
  above: "Move above",
  below: "Move below",
  left: "Move left of",
  right: "Move right of",
};

const box = ({ x, y, width, height }: Rectangle) => ({
  left: x,
  top: y,
  width,
  height,
});

const workspaces = new WeakMap<object, Tiling>();
// Untouched boards can still open a comparison on split. A saved comparison opens on first display.
const defaults = new WeakMap<object, Tiling>();

const layoutKey = "zobrist.nightly.defaultLayout.v1";
const layoutListeners = new Set<() => void>();

function subscribeLayout(notify: () => void) {
  layoutListeners.add(notify);
  return () => {
    layoutListeners.delete(notify);
  };
}

function storedLayout() {
  try {
    return window.localStorage.getItem(layoutKey);
  } catch {
    return null;
  }
}

function defaultLayout() {
  const saved = storedLayout();
  if (!saved) return;
  try {
    return readTiling(JSON.parse(saved));
  } catch {
    return undefined;
  }
}

/** Capture the preference when the tab opens, even if it stays in the background. */
export function copyTiles(
  from: object | undefined,
  to: object,
  copy: (source: Tile, target: Tile) => void,
) {
  const active = from && workspaces.get(from);
  const workspace = defaultLayout() ?? active;
  if (!workspace) return;
  let newComparison = false;
  const tiles = workspace.tiles.map((tile) => {
    const target = { ...tile };
    const source = active?.tiles.find((tile) =>
      target.comparison
        ? tile.comparison
        : !tile.comparison && tile.name === target.name,
    );
    if (source) copy(source, target);
    else if (target.comparison) newComparison = true;
    return target;
  });
  if (newComparison) defaults.set(to, { ...workspace, tiles });
  else workspaces.set(to, { ...workspace, tiles });
}

/** A tab keeps its layout and face identities while another tab or page is on screen. */
export function useTiles(
  copySelection: (tile: Tile) => void,
  identity: object,
  compare: boolean,
  startComparison: (tile: Tile) => void,
): Tiles {
  const saved = useSyncExternalStore(
    subscribeLayout,
    storedLayout,
    storedLayout,
  );
  const [workspace, setWorkspace] = useState(() => workspaces.get(identity));
  const [notice, setNotice] = useState<{
    message: string;
    error: boolean;
  } | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(
      () => setNotice(null),
      notice.error ? 5000 : 2000,
    );
    return () => window.clearTimeout(timer);
  }, [notice]);
  function setDefault(layout: Tiling | undefined) {
    try {
      if (layout)
        window.localStorage.setItem(layoutKey, JSON.stringify(layout));
      else window.localStorage.removeItem(layoutKey);
    } catch {
      setNotice({
        message: layout
          ? "Could not save the default layout."
          : "Could not forget the default layout.",
        error: true,
      });
      return;
    }
    for (const notify of layoutListeners) notify();
    setNotice({
      message: layout ? "Default layout saved." : "Default layout forgotten.",
      error: false,
    });
  }
  const initial = useMemo(
    () =>
      defaults.get(identity) ?? {
        ...startTiling,
        tiles: startTiling.tiles.map((tile) => ({ ...tile })),
      },
    [identity],
  );
  const tiling = workspace ?? initial;
  const comparison = useMemo(() => compareTiles(tiling), [tiling]);
  const comparisonTile = tiling.tiles.find((tile) => tile.comparison);
  const comparing = comparisonTile !== undefined;
  const opening =
    !workspace && (comparisonTile ? tiling : compare && comparison);
  const [maximized, setMaximized] = useState<Tile | null>(null);
  const [tileMenu, setTileMenu] = useState<{
    tile: Tile;
    point: MenuPoint;
    trigger?: HTMLButtonElement;
    submenu?: string | null;
  } | null>(null);
  const [moving, setMoving] = useState<{
    tile: Tile;
    moves: readonly TileMove[];
    active: TileMove | undefined;
  } | null>(null);
  const tileDrag = useRef<AbortController | null>(null);
  const skipClick = useRef(false);
  // A finger cannot point at the handle, so its first tap only opens the buttons of the tile.
  const [opened, setOpened] = useState<Tile | null>(null);
  const tapOpens = useRef(false);
  const requestedTasks = useRef(new WeakSet<Tile>());
  const drag = useRef<AbortController | undefined>(undefined);
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const [page, setPage] = useState<{
    width: number;
    height: number;
    gap: number;
  }>();
  const [gliding, setGliding] = useState(false);
  const [added, setAdded] = useState(none);
  const [leaving, setLeaving] = useState<
    readonly { tile: Tile; rectangle: Rectangle }[]
  >([]);

  useLayoutEffect(() => {
    if (opening) {
      const reference = opening.tiles.find((tile) => tile.comparison);
      if (reference) {
        copySelection(reference);
        startComparison(reference);
      }
      setWorkspace(opening);
    } else if (workspace) {
      defaults.delete(identity);
      workspaces.set(identity, workspace);
    } else defaults.set(identity, initial);
  }, [workspace, identity, initial, opening, copySelection, startComparison]);

  useEffect(() => {
    if (!opened) return;
    const closeOutside = ({ target }: PointerEvent) => {
      if (!(target instanceof Element && target.closest("[data-open]")))
        setOpened(null);
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () =>
      document.removeEventListener("pointerdown", closeOutside, true);
  }, [opened]);

  useLayoutEffect(() => () => drag.current?.abort(), []);
  useLayoutEffect(
    () => () => tileDrag.current?.abort(),
    [layer, page, tiling, maximized],
  );

  useLayoutEffect(() => {
    const area = layer?.parentElement;
    if (!layer || !area) return;
    // The tiles of a layer that is shown again were open before, so none of them fades or glides.
    setGliding(false);
    setAdded(none);
    setLeaving([]);
    const gap = Number.parseFloat(
      getComputedStyle(layer).getPropertyValue("--tile-gap"),
    );
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = layer;
      // A layer that a mode hides has no size. The tiles keep their places for the time after it.
      if (width === 0 && height === 0) return;
      setPage((before) =>
        before?.width === width && before.height === height
          ? before
          : { width, height, gap },
      );
    };
    measure();
    const sizes = new ResizeObserver((entries) => {
      // The layer also grows when the tiles need more room. Only a new size of the window ends a glide.
      if (entries.some(({ target }) => target === area)) setGliding(false);
      measure();
    });
    sizes.observe(layer);
    sizes.observe(area, { box: "border-box" });
    return () => sizes.disconnect();
  }, [layer]);

  const draw = (shown: Tiling) =>
    arrange(shown, page ?? { width: 0, height: 0 }, page?.gap ?? 0);
  const drawn = draw(tiling);
  function change(next: Tiling, glide = true) {
    setMaximized(null);
    setGliding(glide && !maximized);
    setWorkspace(next);
  }
  function open(next: Tiling) {
    const names = next.tiles.slice(tiling.tiles.length).map(({ name }) => name);
    setAdded(new Set([...added, ...names]));
    // A tile that opens again while it fades out is the same tile, so its face goes on.
    setLeaving(leaving.filter(({ tile }) => !names.includes(tile.name)));
    change(next);
  }
  function add(kind: TileKind) {
    const next = addTile(tiling, kind, drawn);
    const tile = next.tiles.at(-1);
    if (tile && kind === "Engine") requestedTasks.current.add(tile);
    open(next);
    return tile;
  }
  function showCompare() {
    if (!comparison) return;
    const reference = comparison.tiles.find((tile) => tile.comparison);
    if (reference) {
      if (!tiling.tiles.includes(reference)) copySelection(reference);
      startComparison(reference);
    }
    open(comparison);
    return reference;
  }
  function close(...closing: readonly Tile[]) {
    setTileMenu(null);
    let next = tiling;
    let ghosts = leaving;
    for (const tile of closing) {
      const { name, kind } = tile;
      const rectangle = drawn.rectangles[name];
      // Engines and databases must stop following the board as soon as the tile closes.
      // Without motion no animation ends, so nothing would take the leaving tile away.
      if (
        kind !== "Engine" &&
        kind !== "Database" &&
        rectangle &&
        !matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        ghosts = [
          ...ghosts.filter((each) => each.tile.name !== name),
          { tile, rectangle },
        ];
      next = closeTile(next, name, draw(next));
    }
    setLeaving(ghosts);
    change(next);
  }

  function focusTile(tile: Tile | null) {
    drag.current?.abort();
    setTileMenu(null);
    setLeaving([]);
    setGliding(false);
    setMaximized(tile);
  }
  const minimum = maximized ? kinds[maximized.kind].minimum : drawn.needs;
  const outerGaps = maximized ? 2 * (page?.gap ?? 0) : 0;
  const count = tiling.tiles.length;
  // Without a move under the pointer the tile stays, so its own place is where it lands.
  const landing =
    moving && (moving.active?.preview ?? drawn.rectangles[moving.tile.name]);
  const movable = !maximized && count > 1;
  const menuTile = tileMenu?.tile;
  const placements = useMemo(() => {
    if (!page || !movable || !menuTile) return [];
    const moves = tileMoves(tiling, menuTile.name, page);
    return sides.flatMap((side) => {
      const entries = moves
        .filter((move) => move.side === side)
        .map((move) => ({
          name: move.target ?? "Whole page",
          disabled: false,
          run: () => change(move.result),
        }));
      return entries.length ? [{ name: moveLabels[side], entries }] : [];
    });
  }, [menuTile, movable, page, tiling]);

  /** A tile that cannot move anywhere has no menu, also not later when it can. */
  function openTileMenu(
    tile: Tile,
    point: MenuPoint,
    trigger?: HTMLButtonElement,
  ) {
    if (page && movable && tileMoves(tiling, tile.name, page).length > 0)
      setTileMenu(trigger ? { tile, point, trigger } : { tile, point });
  }

  function startMove(tile: Tile, press: ReactPointerEvent<HTMLButtonElement>) {
    if (!layer || !page || !press.isPrimary || press.button !== 0) return;
    drag.current?.abort();
    tileDrag.current?.abort();
    skipClick.current = true;
    const grip: HTMLButtonElement = press.currentTarget;
    grip.setPointerCapture(press.pointerId);
    const controller = new AbortController();
    tileDrag.current = controller;
    const during = { signal: controller.signal };
    const cancel = () => controller.abort();
    const moves = tileMoves(tiling, tile.name, page);
    const destination = ({ clientX, clientY }: PointerEvent) => {
      if (!layer.contains(document.elementFromPoint(clientX, clientY)))
        return undefined;
      const { left, top } = layer.getBoundingClientRect();
      return tileMoveAt(
        moves,
        drawn,
        page,
        tile.name,
        clientX - left,
        clientY - top,
      );
    };
    let active: TileMove | undefined;
    let dragging = false;
    grip.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerId !== press.pointerId) return;
        if (
          !dragging &&
          Math.hypot(
            event.clientX - press.clientX,
            event.clientY - press.clientY,
          ) < 4
        )
          return;
        const next = destination(event);
        if (dragging && next === active) return;
        dragging = true;
        active = next;
        setMoving({ tile, moves, active });
      },
      during,
    );
    grip.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerId !== press.pointerId) return;
        cancel();
        skipClick.current = dragging;
        const move = dragging && destination(event);
        if (move) change(move.result);
      },
      during,
    );
    grip.addEventListener("lostpointercapture", cancel, during);
    grip.addEventListener("pointercancel", cancel, during);
    window.addEventListener("blur", cancel, during);
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
      },
      { ...during, capture: true },
    );
    controller.signal.addEventListener("abort", () => {
      tileDrag.current = null;
      setMoving(null);
    });
  }
  // A closed tile stays the same element while it fades out, so its face lives until the end
  // of the fade and no second face starts beside it.
  const drawnTiles = [
    ...tiling.tiles.map((tile) => ({
      tile,
      rectangle: drawn.rectangles[tile.name],
      leaves: false,
    })),
    ...leaving.map((ghost) => ({ ...ghost, leaves: true })),
  ];

  const evaluation = tiling.tiles.find(
    ({ kind }) => kind === "Evaluation graph",
  );

  return {
    showEvaluation: evaluation
      ? () => {
          if (maximized && maximized !== evaluation) focusTile(null);
        }
      : mayAdd(tiling, "Evaluation graph")
        ? () => void add("Evaluation graph")
        : undefined,
    restore: maximized ? () => focusTile(null) : undefined,
    analysis: {
      targets: tiling.tiles
        .filter((tile) => tile.kind === "Engine")
        .map((tile) => ({
          tile,
          reveal: () => {
            if (maximized && maximized !== tile) focusTile(null);
          },
        })),
      add: mayAdd(tiling, "Engine") ? () => add("Engine") : undefined,
      close: (closing) =>
        close(...tiling.tiles.filter((tile) => closing.includes(tile))),
    },
    databases: {
      comparisonTarget: comparisonTile,
      showComparison: comparisonTile
        ? () => {
            if (maximized && maximized !== comparisonTile) focusTile(null);
            startComparison(comparisonTile);
            return comparisonTile;
          }
        : comparison
          ? showCompare
          : undefined,
      closeComparison: comparisonTile ? () => close(comparisonTile) : undefined,
      addReference: mayAdd(tiling, "Database")
        ? () => add("Database")
        : undefined,
      references: tiling.tiles
        .filter((tile) => tile.kind === "Database" && !tile.comparison)
        .map((tile) => ({
          tile,
          reveal: () => {
            if (maximized && maximized !== tile) focusTile(null);
          },
          close: () => close(tile),
        })),
    },
    view: [
      ...kindNames
        .filter((kind) => kind === "Engine" || kinds[kind].limit === 1)
        .map((kind) => {
          const open = tiling.tiles.find((tile) => tile.kind === kind);
          return {
            name: kind,
            checked: open !== undefined,
            disabled: open === undefined && !mayAdd(tiling, kind),
            run: () => (open ? close(open) : add(kind)),
          };
        }),
      { separator: "add" },
      ...kindNames
        .filter((kind) => kind !== "Engine" && kinds[kind].limit !== 1)
        .map((kind) => ({
          name: `Add ${kind.charAt(0).toLowerCase()}${kind.slice(1)}`,
          disabled: !mayAdd(tiling, kind),
          run: () => add(kind),
        })),
    ],
    layout: [
      {
        name: "Compare below board",
        disabled: !comparison,
        run: showCompare,
      },
      {
        name: "Arrange automatically",
        disabled: false,
        run: () => change(layOutAutomatically(tiling)),
      },
      { separator: "default" },
      {
        name: "Save as default layout",
        disabled: count === 0,
        run: () => setDefault(tiling),
      },
      {
        name: "Forget default layout",
        disabled: saved === null,
        run: () => setDefault(undefined),
      },
    ],
    layer: (contents, hidden) => (
      <div className={areaClass} hidden={hidden}>
        <div
          ref={setLayer}
          data-comparison={comparing || undefined}
          data-moving={moving?.tile.name}
          className={gliding ? `${layerClass} ${glidingClass}` : layerClass}
          style={{
            minWidth: minimum.width + outerGaps,
            minHeight: minimum.height + outerGaps,
          }}
        >
          {notice && (
            <p
              role={notice.error ? "alert" : "status"}
              className={layoutNotice}
            >
              {notice.message}
            </p>
          )}
          {!hidden && tileMenu && tiling.tiles.includes(tileMenu.tile) && (
            <Menu
              name="Tile"
              placement={{
                point: tileMenu.point,
                submenu: tileMenu.submenu ?? null,
                onSubmenu: (submenu) => setTileMenu({ ...tileMenu, submenu }),
              }}
              entries={placements}
              onClose={(reason) => {
                if (reason === "dismiss") tileMenu.trigger?.focus();
                setTileMenu(null);
              }}
            />
          )}
          {count === 0 && (
            <p className={empty}>No tile is open. The View menu adds one.</p>
          )}
          {page &&
            drawnTiles.map(
              ({ tile, rectangle, leaves }) =>
                rectangle && (
                  <section
                    key={tile.name}
                    aria-label={leaves ? undefined : tile.name}
                    hidden={maximized !== null && maximized !== tile}
                    data-maximized={maximized === tile || undefined}
                    aria-hidden={leaves || undefined}
                    inert={leaves}
                    className={
                      leaves
                        ? `${tileClass} ${leavingClass}`
                        : added.has(tile.name)
                          ? `${tileClass} ${addedClass}`
                          : tileClass
                    }
                    style={maximized === tile ? undefined : box(rectangle)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      openTileMenu(tile, {
                        x: event.clientX,
                        y: event.clientY,
                      });
                    }}
                    onAnimationEnd={({ target, currentTarget }) => {
                      // An animation of the face ends here too.
                      if (target !== currentTarget) return;
                      if (leaves)
                        setLeaving((ghosts) =>
                          ghosts.filter((ghost) => ghost.tile !== tile),
                        );
                      // A tile that a mode hides and shows again must not fade in again.
                      else
                        setAdded(
                          (names) =>
                            new Set(
                              [...names].filter((name) => name !== tile.name),
                            ),
                        );
                    }}
                  >
                    {/* A kind without content shows the name of its tile. */}
                    <StartFaceTasks value={requestedTasks.current.has(tile)}>
                      <AnalysisTile
                        value={
                          tile.kind === "Engine"
                            ? Number(tile.name.split(" ")[1] ?? 1)
                            : 1
                        }
                      >
                        <FaceIdentity value={tile}>
                          {contents[tile.kind]?.content ?? (
                            <p className={nameClass}>{tile.name}</p>
                          )}
                        </FaceIdentity>
                      </AnalysisTile>
                    </StartFaceTasks>
                    <div
                      className={controlsClass}
                      data-open={opened === tile || undefined}
                      onPointerDownCapture={({ pointerType }) => {
                        skipClick.current = false;
                        tapOpens.current =
                          pointerType === "touch" &&
                          opened !== tile &&
                          maximized !== tile;
                      }}
                      onClickCapture={(event) => {
                        if (!tapOpens.current || skipClick.current) return;
                        tapOpens.current = false;
                        event.stopPropagation();
                        setOpened(tile);
                      }}
                    >
                      {movable && (
                        <button
                          type="button"
                          aria-label={`Move ${tile.name}`}
                          aria-haspopup="menu"
                          aria-expanded={tileMenu?.tile === tile}
                          title={`Drag to move ${tile.name} or click for placement options`}
                          className={gripClass}
                          onPointerDown={(event) => startMove(tile, event)}
                          onClick={(event) => {
                            if (event.detail && skipClick.current) return;
                            const trigger = event.currentTarget;
                            const { left, bottom } =
                              trigger.getBoundingClientRect();
                            openTileMenu(tile, { x: left, y: bottom }, trigger);
                          }}
                        >
                          <GripVertical />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`${maximized === tile ? "Restore" : "Maximize"} ${tile.name}`}
                        title={
                          maximized === tile
                            ? "Restore layout (Esc)"
                            : "Maximize tile"
                        }
                        onClick={() =>
                          focusTile(maximized === tile ? null : tile)
                        }
                      >
                        {maximized === tile ? <Minimize /> : <Maximize />}
                      </button>
                      {contents[tile.kind]?.controls.map(
                        ({ name, icon: Icon, run }) => (
                          <button
                            key={name}
                            type="button"
                            aria-label={name}
                            title={name}
                            onClick={run}
                          >
                            <Icon />
                          </button>
                        ),
                      )}
                      <button
                        type="button"
                        aria-label={`Close ${tile.name}`}
                        title={`Close ${tile.name}`}
                        onClick={() => close(tile)}
                      >
                        <X />
                      </button>
                    </div>
                  </section>
                ),
            )}
          {moving && (
            <div className={targets} aria-hidden="true">
              {landing && (
                <div className={preview} style={box(landing)}>
                  <span>{moving.tile.name}</span>
                </div>
              )}
              {moving.moves.map((move) => {
                const target =
                  move.target === undefined
                    ? page && { x: 0, y: 0, ...page }
                    : drawn.rectangles[move.target];
                return (
                  target && (
                    <div
                      key={`${move.target ?? ""}:${move.side}`}
                      style={box(target)}
                      data-side={move.side}
                      data-active={move === moving.active || undefined}
                    />
                  )
                );
              })}
            </div>
          )}
          {page &&
            !maximized &&
            drawn.gaps.map((gap) => {
              const along = gap.direction === "row" ? "clientX" : "clientY";
              const vertical = gap.direction === "row";
              const size = gap.sizes[gap.after] ?? 0;
              return (
                <hr
                  key={`${gap.split.join()}:${gap.after}`}
                  tabIndex={0}
                  aria-label={
                    vertical ? "Resize tile widths" : "Resize tile heights"
                  }
                  aria-valuenow={size}
                  aria-valuemin={size - gap.back}
                  aria-valuemax={size + gap.forward}
                  aria-valuetext={`${size} pixels`}
                  aria-orientation={
                    gap.direction === "row" ? "vertical" : "horizontal"
                  }
                  title="Drag or use arrow keys to resize. Double-click to even out."
                  className={gapClass}
                  style={box(gap)}
                  onKeyDown={(event) => {
                    if (
                      ![
                        "ArrowLeft",
                        "ArrowRight",
                        "ArrowUp",
                        "ArrowDown",
                        "Home",
                        "End",
                      ].includes(event.key)
                    )
                      return;
                    event.preventDefault();
                    event.stopPropagation();
                    const step = event.shiftKey ? 40 : 10;
                    const distance =
                      event.key === "Home"
                        ? -gap.back
                        : event.key === "End"
                          ? gap.forward
                          : event.key ===
                              (vertical ? "ArrowRight" : "ArrowDown")
                            ? step
                            : event.key === (vertical ? "ArrowLeft" : "ArrowUp")
                              ? -step
                              : 0;
                    if (distance)
                      change(resizeAtGap(tiling, gap, distance), false);
                  }}
                  onPointerDown={(press) => {
                    if (press.button !== 0) return;
                    drag.current?.abort();
                    setGliding(false);
                    const from = press[along];
                    // A tile at its minimum size stops the gap, so the pointer leaves the gap
                    // during a drag. The window hears it everywhere and keeps the cursor.
                    const pointer = new AbortController();
                    drag.current = pointer;
                    const during = { signal: pointer.signal };
                    const { style } = document.body;
                    const cursor = style.cursor;
                    pointer.signal.addEventListener("abort", () => {
                      style.cursor = cursor;
                    });
                    const end = () => pointer.abort();
                    style.cursor = getComputedStyle(press.currentTarget).cursor;
                    window.addEventListener(
                      "pointermove",
                      (move) =>
                        change(
                          resizeAtGap(tiling, gap, move[along] - from),
                          false,
                        ),
                      during,
                    );
                    window.addEventListener("pointerup", end, during);
                    window.addEventListener("pointercancel", end, during);
                    window.addEventListener("blur", end, during);
                  }}
                  onDoubleClick={() => change(evenOut(tiling, gap))}
                />
              );
            })}
        </div>
      </div>
    ),
  };
}
