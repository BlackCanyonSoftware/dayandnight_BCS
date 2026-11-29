// @ts-check
/**
 * The editor's preview loop.
 *
 * The preview shows the whole span, so what the editor draws is exactly what
 * the desktop draws, through the same engine and the same crop arithmetic. The
 * only difference is the timestamp, which the editor may choose and the
 * wallpaper never does.
 *
 * The loop lives here rather than in the engine because the engine never
 * decides when to draw (architecture invariant 2), and stopping it means
 * tearing it down rather than letting it run and return early (invariant 7).
 *
 * @module ui/preview
 */

import { DayNightEngine } from "../engine/index.js";
import { createContext, resizeToSurface } from "../engine/gl/context.js";
import { advance, currentT } from "./clock.js";
import { createHorizonSync } from "./horizon-image.js";
import { MAX_PREVIEW_WIDTH, starScale } from "./scale.js";
import { conditions, fps, place, preset, span, wind } from "./state.js";

/** @typedef {import("../engine/types.js").FrameInfo} FrameInfo */

/**
 * @typedef {object} Preview
 * @property {() => void} start
 * @property {() => void} stop
 * @property {() => void} resize
 * @property {() => FrameInfo | null} lastFrame
 */

/**
 * @param {HTMLCanvasElement} canvas
 * @param {(info: FrameInfo, t: number) => void} onFrame called after each frame
 * @returns {Preview}
 */
export function createPreview(canvas, onFrame) {
  const managed = createContext(canvas, {
    onLost: () => {
      // Nothing to save. The engine's GPU objects are gone, so drop our
      // handles on them and let the next frame rebuild (ADR 0005).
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

  /** @type {number | null} */
  let timer = null;
  /** @type {FrameInfo | null} */
  let last = null;
  let lastRealNow = 0;

  /**
   * The signature of the frame currently on screen, or null to force a draw.
   * Kept by the host rather than the engine, which remembers nothing.
   * @type {string | null}
   */
  let shown = null;

  function sizeCanvas() {
    const s = span();
    const aspect = s.h === 0 ? 16 / 9 : s.w / s.h;
    const w = Math.min(MAX_PREVIEW_WIDTH, s.w);
    const h = Math.max(1, Math.round(w / aspect));
    canvas.style.aspectRatio = `${s.w} / ${s.h}`;
    if (resizeToSurface(managed.gl, w, h, 1)) shown = null;
  }

  function frame() {
    const realNow = Date.now();
    const elapsed = lastRealNow === 0 ? 0 : realNow - lastRealNow;
    lastRealNow = realNow;

    advance(elapsed);

    const t = currentT(realNow);
    const s = span();

    horizonSync.sync(engine, preset.skylineImage, () => {
      shown = null;
    });
    engine.setPreset(preset);

    /** @type {import("../engine/types.js").FrameRequest} */
    const request = {
      t,
      place,
      // The preview is the whole span, so its crop is the span itself.
      crop: { x: 0, y: 0, w: s.w, h: s.h },
      span: s,
      // The buffer is narrower than the span it stands for, and a star is
      // sized in pixels of the span: see ui/scale.js.
      pixelRatio: starScale(Math.min(MAX_PREVIEW_WIDTH, s.w), s.w),
      // The real wind and weather, when there are some: so that the preview
      // carries the clouds and the rain the way the wallpaper does.
      wind,
      conditions
    };

    // The readout follows the clock every tick, whether or not anything is
    // redrawn: a frozen time would be a worse bug than the cost it saves.
    last = engine.describe(request);

    // The draw is skipped when the result would be identical to what is
    // already on screen - which, for a sky, is most ticks.
    const signature = engine.signature(request);
    if (signature !== shown) {
      shown = signature;
      engine.render(request);
    }

    onFrame(last, t);
  }

  function tick() {
    frame();
    // setTimeout rather than requestAnimationFrame: rAF is tied to the
    // display's refresh rate, and this wants 20 frames a second, not 144.
    // Asking for 144 and throwing six sevenths of them away is how a
    // wallpaper costs a laptop its battery (NFR-1).
    timer = window.setTimeout(tick, Math.max(1, Math.round(1000 / fps)));
  }

  return {
    start() {
      if (timer !== null) return;
      lastRealNow = 0;
      // A hidden preview's drawing buffer is not guaranteed to survive, so a
      // resumed loop always draws once rather than trusting what is there.
      shown = null;
      sizeCanvas();
      tick();
    },

    stop() {
      if (timer === null) return;
      window.clearTimeout(timer);
      timer = null;
    },

    resize() {
      sizeCanvas();
      // Redraw at once rather than waiting up to a frame: a resize that
      // leaves a stale buffer on screen reads as a stutter.
      if (timer !== null) frame();
    },

    lastFrame() {
      return last;
    }
  };
}
