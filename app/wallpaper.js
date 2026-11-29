// @ts-check
/**
 * One monitor's wallpaper surface.
 *
 * The whole of a wallpaper window's code. It is short because of architecture
 * invariant 1: there is nothing to synchronise and nothing to restore. The
 * window is told which rectangle of the span it occupies, and every frame it
 * renders the real now for that rectangle.
 *
 * Note what is *not* here. No channel to the other wallpaper windows, no
 * clock correction, no state carried between frames, no resynchronisation
 * after a pause. Three screens stay in lockstep because each one computes the
 * same pure function of the same wall clock (invariant 3), and a window
 * created at dusk is immediately correct for dusk.
 *
 * @module wallpaper
 */

import { DayNightEngine, defaultPreset } from "./engine/index.js";
import { createContext, resizeToSurface } from "./engine/gl/context.js";
import { makeWindSeries } from "./engine/sky/wind.js";
import { makeConditions } from "./engine/sky/conditions.js";
import { createHorizonSync } from "./ui/horizon-image.js";

/** @typedef {import("./engine/types.js").Place} Place */
/** @typedef {import("./engine/types.js").Preset} Preset */
/** @typedef {import("./engine/types.js").Rect} Rect */
/** @typedef {import("./engine/types.js").Span} Span */

/**
 * What the shell gives a wallpaper window, through desktop/preload.js.
 *
 * @typedef {object} Geometry
 * @property {Rect} crop this monitor's rectangle within the span
 * @property {Span} span
 * @property {number} pixelRatio
 */

/**
 * @typedef {object} WallpaperApi
 * @property {() => Promise<{ geometry: Geometry, preset: Preset, place: Place, fps: number, wind: WindPayload | null }>} getInitial
 * @property {(cb: (c: { preset: Preset, place: Place, fps: number }) => void) => void} onConfig
 * @property {(cb: (g: Geometry) => void) => void} onGeometry
 * @property {(cb: (paused: boolean) => void) => void} onPause
 * @property {(cb: (wind: WindPayload | null) => void) => void} onWind
 */

/**
 * The real wind, if the user has agreed to it: what the shell fetched, and the
 * origin to measure it from. Every surface is handed the same one, which is a
 * distribution of data and not the surfaces talking to each other.
 *
 * @typedef {object} WindPayload
 * @property {{ t: number, east: number, north: number }[]} samples
 * @property {{ east: number, north: number }} origin
 * @property {{ t: number, cloud: number, precip: number, snow: number, fog: number }[]} [conditions]
 *   the weather at each hour of the same forecast
 */

const api = /** @type {{ wallpaper?: WallpaperApi }} */ (/** @type {unknown} */ (globalThis))
  .wallpaper;

const found = /** @type {HTMLCanvasElement | null} */ (document.getElementById("surface"));
if (!found) throw new Error("The wallpaper surface canvas is missing.");

/** @type {HTMLCanvasElement} */
const canvas = found;

/** @type {Geometry} */
let geometry = {
  crop: { x: 0, y: 0, w: 1920, h: 1080 },
  span: { w: 1920, h: 1080 },
  pixelRatio: 1
};

/** @type {Preset} */
let preset = defaultPreset();

/** @type {Place} */
let place = { lat: 39.7, lon: -105 };

let fps = 20;

/**
 * The real wind, or null for the simulated weather. Whatever the shell last
 * said; this surface never asks for it and never fetches anything.
 *
 * @type {import("./engine/sky/wind.js").WindSeries | null}
 */
let wind = null;

/**
 * The real weather, or null. Cloud cover, rain and fog follow it for as long as
 * it covers the moment; the surface only ever receives it.
 *
 * @type {import("./engine/sky/conditions.js").Conditions | null}
 */
let conditions = null;

/** @param {WindPayload | null} payload */
function takeWind(payload) {
  wind = payload ? makeWindSeries(payload.samples, payload.origin) : null;
  conditions = payload ? makeConditions(payload.conditions ?? []) : null;
  shown = null;
}

/** @type {number | null} */
let timer = null;

/**
 * The signature of the frame currently on screen, or null to force a draw.
 *
 * This is where skipping unchanged frames actually earns its keep: a
 * wallpaper redraws for years, and the sky it is drawing changes colour by
 * less than one 8-bit step for seconds at a time. Kept here rather than in
 * the engine, which remembers nothing (architecture invariants 1 and 2).
 *
 * @type {string | null}
 */
let shown = null;

const managed = createContext(canvas, {
  onLost: () => {
    engine.release();
    shown = null;
  },
  onRestored: () => {
    engine.build();
    horizonSync.reset();
    shown = null;
  }
});

const engine = new DayNightEngine(managed.gl);
const horizonSync = createHorizonSync();

function frame() {
  const resized = resizeToSurface(
    managed.gl,
    canvas.clientWidth || geometry.crop.w,
    canvas.clientHeight || geometry.crop.h,
    geometry.pixelRatio
  );
  if (resized) shown = null;

  horizonSync.sync(engine, preset.skylineImage, () => {
    shown = null;
  });
  engine.setPreset(preset);

  /** @type {import("./engine/types.js").FrameRequest} */
  const request = {
    // The live wallpaper always renders the real now. Only the editor ever
    // chooses a different timestamp.
    t: Date.now(),
    place,
    crop: geometry.crop,
    span: geometry.span,
    pixelRatio: geometry.pixelRatio,
    wind,
    conditions
  };

  const signature = engine.signature(request);
  if (signature === shown) return;

  shown = signature;
  engine.render(request);
}

function tick() {
  frame();
  // setTimeout rather than requestAnimationFrame, deliberately: rAF follows
  // the display's refresh rate, so on a 144 Hz panel it would wake seven
  // times for every frame this actually wants. NFR-1.
  timer = window.setTimeout(tick, Math.max(1, Math.round(1000 / fps)));
}

/**
 * Start or stop the loop.
 *
 * Stopping tears the loop down rather than letting it run and return early
 * (invariant 7). That distinction is the entire point of the pause policy: a
 * loop that wakes twenty times a second to decide to do nothing still keeps
 * the CPU out of its deeper idle states, which is most of what a wallpaper
 * costs a laptop.
 *
 * @param {boolean} running
 */
function setRunning(running) {
  if (running) {
    if (timer === null) {
      // The drawing buffer is not guaranteed to survive a pause, so a resumed
      // loop always draws once rather than trusting what is on screen.
      shown = null;
      tick();
    }
    return;
  }
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
}

async function boot() {
  if (api) {
    const initial = await api.getInitial();
    geometry = initial.geometry;
    preset = initial.preset;
    place = initial.place;
    fps = initial.fps;
    takeWind(initial.wind);

    api.onConfig((config) => {
      preset = config.preset;
      place = config.place;
      const changed = fps !== config.fps;
      fps = config.fps;
      // A frame-rate change takes effect on the next tick anyway; redraw now
      // so a preset change is visible immediately rather than up to a frame
      // later, which at 5 fps is a fifth of a second of staleness.
      if (!changed && timer !== null) frame();
      // A new preset changes the signature, so the next frame draws itself;
      // nothing needs forcing here.
    });

    api.onGeometry((next) => {
      geometry = next;
      if (timer !== null) frame();
    });

    api.onPause((paused) => setRunning(!paused));

    // A new forecast arrived, or the user turned it off. Nothing needs forcing
    // here: the signature covers the wind, so the next tick redraws.
    api.onWind((payload) => takeWind(payload));
  }

  setRunning(true);
}

void boot();
