// @ts-check
/**
 * Custom horizon PNG/WebP decoding and upload helper for the UI and wallpaper hosts.
 *
 * Lives in `app/ui/` rather than `app/engine/` so the renderer stays free of
 * DOM image codecs and canvases (architecture invariant 2). Both the editor
 * preview and each wallpaper window decode the validated data URL into raw
 * RGBA pixels and hand them to `engine.setHorizonPixels()`.
 *
 * @module ui/horizon-image
 */

import { sanitiseSkylineImage } from "../engine/defaults.js";

const MAX_WIDTH = 2048;
const MAX_HEIGHT = 512;

/**
 * Downscale a user-picked PNG or WebP file and re-encode it as a compact
 * transparent PNG data URL bounded cleanly for settings.json and IPC.
 *
 * @param {File} file
 * @returns {Promise<string | null>}
 */
export async function encodeHorizonFile(file) {
  const validMime =
    file.type === "image/png" || file.type === "image/webp" || /\.(png|webp)$/i.test(file.name);
  if (!validMime) return null;

  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(
      1,
      MAX_WIDTH / Math.max(1, bitmap.width),
      MAX_HEIGHT / Math.max(1, bitmap.height)
    );
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);

    return sanitiseSkylineImage(canvas.toDataURL("image/png"));
  } finally {
    bitmap.close();
  }
}

/**
 * Decode a validated data URL once per change and upload raw RGBA pixels into an
 * engine instance without stalling the render loop.
 */
export function createHorizonSync() {
  /** @type {string | null} */
  let loadedUrl = null;
  /** @type {string | null} */
  let pendingUrl = null;

  return {
    reset() {
      loadedUrl = null;
      pendingUrl = null;
    },

    /**
     * @param {import("../engine/index.js").DayNightEngine} engine
     * @param {string | null} dataUrl
     * @param {() => void} onReady called once async decode finishes
     */
    sync(engine, dataUrl, onReady) {
      const clean = sanitiseSkylineImage(dataUrl);
      if (clean === loadedUrl) return;

      if (!clean) {
        loadedUrl = null;
        pendingUrl = null;
        engine.setHorizonPixels(0, 0, null);
        return;
      }

      if (clean === pendingUrl) return;
      pendingUrl = clean;

      const img = new Image();
      img.src = clean;
      void img
        .decode()
        .then(() => {
          if (pendingUrl !== clean) return;
          const width = Math.max(1, Math.min(MAX_WIDTH, img.naturalWidth || 1));
          const height = Math.max(1, Math.min(MAX_HEIGHT, img.naturalHeight || 1));
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;

          ctx.clearRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          const pixels = ctx.getImageData(0, 0, width, height).data;
          loadedUrl = clean;
          engine.setHorizonPixels(width, height, pixels);
          onReady();
        })
        .catch(() => {
          if (pendingUrl === clean) pendingUrl = null;
        });
    }
  };
}
