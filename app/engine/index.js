// @ts-check
/**
 * The engine's whole public surface.
 *
 * Deliberately tiny, and deliberately ignorant. It does not know whether it is
 * drawing the editor's preview or a window pinned behind the desktop icons; it
 * does not know what time it is; it has no opinion about when a frame is
 * wanted:
 *
 *     const engine = new DayNightEngine(gl);
 *     engine.setPreset(preset);
 *     engine.render({ t, place, crop, span, pixelRatio });
 *
 * There is no `start`, no `stop` and no `tick`, because the engine never
 * decides when to draw (architecture invariant 2). The host owns the loop, and
 * "pausing" means the host tears its loop down rather than calling a method
 * here (invariant 7).
 *
 * @module engine/index
 */

import { moonPosition } from "./astro/lunar.js";
import { sunPosition, twilightBand } from "./astro/solar.js";
import { createFullScreenTriangle, createProgram } from "./gl/program.js";
import { createRenderTarget } from "./gl/target.js";
import { createHorizonTexture, createSkyTexture } from "./gl/texture.js";
import { localSiderealTime } from "./astro/sidereal.js";
import { toJulianDay } from "./astro/julian.js";
import {
  BODY_FRAG,
  BODY_VERT,
  CLOUD_FRAG,
  COMPOSITE_FRAG,
  FULLSCREEN_VERT,
  SKYLINE_FRAG,
  SKY_FRAG,
  STAR_FRAG,
  STAR_VERT,
  WEATHER_FRAG
} from "./shaders.js";
import { moonBody, sunBody } from "./bodies.js";
import {
  MAGNITUDE_ZERO_RADIANCE,
  buildStarCatalogue,
  createPlanetBuffer,
  createStarBuffer
} from "./stars.js";
import { planetPositions } from "./astro/planets.js";
import { LUT_AZIMUTH, LUT_SUN, LUT_VIEW, ambientFor } from "./sky/atmosphere.js";
import { autoExposure, sampleSky, skyLut, transmittanceFor } from "./sky/lut.js";
import { tintFor } from "./sky/grade.js";
import { defaultPreset, resolveBearing } from "./defaults.js";
import { frameSignature } from "./signature.js";
import { verticalDegrees } from "./view.js";
import {
  CLOUD_MOONLIGHT,
  CLOUD_SUNLIGHT,
  cloudsVisible,
  driftCells,
  evolution
} from "./sky/clouds.js";
import { cityActivity, lightsOn, skylineVisible, styleIndex } from "./sky/skyline.js";
import { kindIndex, phases, slant, weatherVisible } from "./sky/weather.js";
import { effectivePreset } from "./sky/conditions.js";

/** @typedef {import("./types.js").FrameInfo} FrameInfo */
/** @typedef {import("./types.js").FrameRequest} FrameRequest */
/** @typedef {import("./types.js").Preset} Preset */

export { moonPosition, sunPosition, twilightBand };
export { defaultPreset, resolveBearing };
export { frameSignature };

/**
 * The mid-grey the sky is exposed towards, and the most the exposure is
 * allowed to push.
 *
 * The cap is what stops the night turning into grey fog: below nautical
 * twilight there is essentially nothing left to expose for, and an uncapped
 * gain would happily amplify the floor of the model until it was visible.
 */
const EXPOSURE_TARGET = 0.12;
const EXPOSURE_MAX = 4000;

/**
 * Airglow's colour.
 *
 * Real airglow is dominated by a green oxygen line, but a night sky does not
 * look green to a person: adapted eyes see it as a cool grey-blue, and that
 * is what a photograph of one shows too. This is the perceived colour rather
 * than the spectroscopic one, because the product is a picture.
 */
const AIRGLOW_TINT = [0.45, 0.62, 1.0];

/** How long one twinkle cycle takes, in seconds. */
const TWINKLE_PERIOD = 9;

export class DayNightEngine {
  /** @param {WebGL2RenderingContext} gl */
  constructor(gl) {
    /** @type {WebGL2RenderingContext} */
    this.gl = gl;

    /** @type {Preset} */
    this.preset = defaultPreset();

    /**
     * GPU objects. Null when they have not been built, or after a context
     * loss has thrown them away.
     * @type {ReturnType<typeof createProgram> | null}
     */
    this.sky = null;

    /** @type {ReturnType<typeof createFullScreenTriangle> | null} */
    this.quad = null;

    /** @type {ReturnType<typeof createSkyTexture> | null} */
    this.skyTexture = null;

    /** @type {ReturnType<typeof createProgram> | null} */
    this.stars = null;

    /** @type {ReturnType<typeof createStarBuffer> | null} */
    this.starBuffer = null;

    /** @type {ReturnType<typeof createProgram> | null} */
    this.bodies = null;

    /**
     * An empty vertex array for the body pass.
     *
     * The sun and the moon are one point each, positioned entirely from
     * uniforms, so there is nothing to put in a buffer - but a vertex array
     * still has to be bound for the draw to be legal.
     * @type {WebGLVertexArrayObject | null}
     */
    this.emptyVao = null;

    /** @type {ReturnType<typeof createProgram> | null} */
    this.composite = null;

    /**
     * Where the passes add their light up before any of it is tone mapped.
     * @type {ReturnType<typeof createRenderTarget> | null}
     */
    this.scene = null;

    /** @type {ReturnType<typeof createHorizonTexture> | null} */
    this.horizonTexture = null;

    /** @type {ReturnType<typeof createHorizonTexture> | null} */
    this.emptyHorizonTexture = null;

    /** @type {{ width: number, height: number, data: Uint8Array } | null} */
    this._horizonPixels = null;
  }

  /**
   * Upload or clear decoded RGBA pixels for a custom PNG/WebP horizon
   * silhouette. Accepts raw pixels so the engine stays free of DOM decoding
   * (architecture invariant 2).
   *
   * @param {number} width
   * @param {number} height
   * @param {Uint8Array | Uint8ClampedArray | null} data
   */
  setHorizonPixels(width, height, data) {
    if (
      !data ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0
    ) {
      this._horizonPixels = null;
      this.horizonTexture?.dispose();
      this.horizonTexture = null;
      return;
    }
    if (data.length !== width * height * 4) return;
    const copy = new Uint8Array(data.length);
    copy.set(data);
    this._horizonPixels = { width, height, data: copy };
    if (this.skyTexture) {
      this.horizonTexture?.dispose();
      this.horizonTexture = createHorizonTexture(this.gl, width, height, copy);
    }
  }

  /**
   * Replace the authored look.
   *
   * The preset is copied, not referenced: a caller that keeps editing its own
   * object must not change what the engine is drawing without saying so.
   *
   * @param {Partial<Preset>} preset
   */
  setPreset(preset) {
    this.preset = { ...defaultPreset(), ...preset };
  }

  /**
   * Build the GPU objects, and the scattering table if this is the first
   * engine in the process to need it.
   *
   * The table takes a few hundred milliseconds and is then shared for the
   * life of the process, which is why it lives in `sky/lut.js` rather than
   * on the instance.
   */
  build() {
    if (
      this.sky &&
      this.quad &&
      this.skyTexture &&
      this.stars &&
      this.bodies &&
      this.composite &&
      this.scene
    ) {
      return;
    }
    this.release();

    const gl = this.gl;

    this.sky = createProgram(gl, FULLSCREEN_VERT, SKY_FRAG, "sky");
    this.stars = createProgram(gl, STAR_VERT, STAR_FRAG, "stars");
    this.bodies = createProgram(gl, BODY_VERT, BODY_FRAG, "bodies");
    this.clouds = createProgram(gl, FULLSCREEN_VERT, CLOUD_FRAG, "clouds");
    this.skyline = createProgram(gl, FULLSCREEN_VERT, SKYLINE_FRAG, "skyline");
    this.weather = createProgram(gl, FULLSCREEN_VERT, WEATHER_FRAG, "weather");
    this.composite = createProgram(gl, FULLSCREEN_VERT, COMPOSITE_FRAG, "composite");
    this.emptyVao = gl.createVertexArray();

    this.quad = createFullScreenTriangle(gl);
    this.skyTexture = createSkyTexture(gl, skyLut().data, LUT_SUN, LUT_VIEW, LUT_AZIMUTH);
    this.emptyHorizonTexture = createHorizonTexture(gl, 1, 1, new Uint8Array([0, 0, 0, 0]));
    if (this._horizonPixels) {
      this.horizonTexture = createHorizonTexture(
        gl,
        this._horizonPixels.width,
        this._horizonPixels.height,
        this._horizonPixels.data
      );
    }
    this.starBuffer = createStarBuffer(gl, buildStarCatalogue());
    this.planetBuffer = createPlanetBuffer(gl);

    this.scene = createRenderTarget(
      gl,
      Math.max(1, gl.drawingBufferWidth),
      Math.max(1, gl.drawingBufferHeight)
    );
  }

  /**
   * Throw away the GPU objects. Safe to call twice, and safe to call on a
   * context that has already gone.
   */
  release() {
    this.sky?.dispose();
    this.weather?.dispose();
    this.weather = null;
    this.stars?.dispose();
    this.bodies?.dispose();
    this.clouds?.dispose();
    this.clouds = null;
    this.skyline?.dispose();
    this.skyline = null;
    this.composite?.dispose();
    if (this.emptyVao) this.gl.deleteVertexArray(this.emptyVao);
    this.quad?.dispose();
    this.skyTexture?.dispose();
    this.horizonTexture?.dispose();
    this.emptyHorizonTexture?.dispose();
    this.starBuffer?.dispose();
    this.planetBuffer?.dispose();
    this.planetBuffer = null;
    this.scene?.dispose();

    this.sky = null;
    this.stars = null;
    this.bodies = null;
    this.composite = null;
    this.emptyVao = null;
    this.quad = null;
    this.skyTexture = null;
    this.horizonTexture = null;
    this.emptyHorizonTexture = null;
    this.starBuffer = null;
    this.scene = null;
  }

  /**
   * What a frame at this instant *would* be, without drawing it.
   *
   * Cheap and GPU-free. The host needs this every tick even when it is
   * skipping the draw, because the clock keeps moving and the readout must
   * follow it - a time and a sun altitude that froze whenever the colour
   * stopped changing would be a worse bug than the cost they save.
   *
   * @param {FrameRequest} request
   * @returns {FrameInfo}
   */
  describe(request) {
    const sun = sunPosition(request.t, request.place);
    return {
      sunAltitude: sun.altitude,
      sunAzimuth: sun.azimuth,
      band: twilightBand(sun.altitude),
      exposure: this.exposureFor(sun.altitude)
    };
  }

  /**
   * Would a frame drawn now differ from one drawn at the last signature?
   *
   * Pure, and cheap against a full present. The host keeps the previous value
   * and skips the frame when it matches; the engine remembers nothing
   * (architecture invariants 1 and 2).
   *
   * @param {FrameRequest} request
   * @returns {string}
   */
  signature(request) {
    return frameSignature(
      effectivePreset(this.preset, request.conditions, request.t),
      request,
      this.gl.drawingBufferWidth,
      this.gl.drawingBufferHeight
    );
  }

  /**
   * The total gain the sky is drawn with: the automatic part, which follows
   * the sun across the day's enormous range of brightness, times the user's
   * own offset in stops.
   *
   * @param {number} sunAltitude degrees
   * @returns {number}
   */
  exposureFor(sunAltitude) {
    return (
      autoExposure(sunAltitude, EXPOSURE_TARGET, EXPOSURE_MAX) * Math.pow(2, this.preset.exposure)
    );
  }

  /**
   * Draw one frame, and say what it was.
   *
   * Pure in the sense that matters: identical arguments produce identical
   * pixels. Nothing is remembered between calls except the GPU objects and
   * the scattering table, which are caches rather than state - throw them
   * away and the next frame is the same.
   *
   * @param {FrameRequest} request
   * @returns {FrameInfo}
   */
  render(request) {
    // The real weather, where there is a forecast for this instant, stands in
    // for four of the preset's settings for the length of this one frame. The
    // preset the user holds is put back, so nothing is remembered between
    // frames (invariant 1), and this swap is the only place it is done.
    const own = this.preset;
    const followed = effectivePreset(own, request.conditions, request.t);
    if (followed === own) return this.draw(request);

    this.preset = followed;
    try {
      return this.draw(request);
    } finally {
      this.preset = own;
    }
  }

  /**
   * One frame, with `this.preset` already being what is to be drawn.
   *
   * @param {FrameRequest} request
   * @returns {FrameInfo}
   */
  draw(request) {
    const { t, place, crop, span } = request;
    const gl = this.gl;

    this.build();
    const sky = this.sky;
    const stars = this.stars;
    const bodies = this.bodies;
    const clouds = this.clouds;
    const skyline = this.skyline;
    const weather = this.weather;
    const composite = this.composite;
    const quad = this.quad;
    const skyTexture = this.skyTexture;
    const starBuffer = this.starBuffer;
    const scene = this.scene;
    const emptyVao = this.emptyVao;

    if (
      !sky ||
      !stars ||
      !bodies ||
      !clouds ||
      !skyline ||
      !weather ||
      !composite ||
      !quad ||
      !skyTexture ||
      !starBuffer ||
      !scene ||
      !emptyVao
    ) {
      throw new Error("The sky program could not be built.");
    }

    const sun = sunPosition(t, place);

    /** @type {FrameInfo} */
    const info = {
      sunAltitude: sun.altitude,
      sunAzimuth: sun.azimuth,
      band: twilightBand(sun.altitude),
      exposure: this.exposureFor(sun.altitude)
    };

    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    scene.resize(width, height);

    const bearing = resolveBearing(this.preset, place);

    // One number for all three programs, so the sky, the stars and the bodies
    // cannot disagree about where the horizon is.
    const verticalSpread = verticalDegrees(this.preset.fieldOfView, this.preset.horizon, span);

    gl.disable(gl.DEPTH_TEST);

    /* ------------------------------------------------- 1. the sky, as light */

    scene.bindForDrawing();
    gl.disable(gl.BLEND);

    sky.use();
    skyTexture.bind(0);
    gl.uniform1i(sky.uniform("uSky"), 0);

    gl.uniform2f(sky.uniform("uResolution"), width, height);
    gl.uniform4f(sky.uniform("uCrop"), crop.x, crop.y, crop.w, crop.h);
    gl.uniform2f(sky.uniform("uSpan"), span.w, span.h);

    gl.uniform1f(sky.uniform("uSunAltitude"), sun.altitude);
    gl.uniform1f(sky.uniform("uSunAzimuth"), sun.azimuth);

    gl.uniform1f(sky.uniform("uBearing"), bearing);
    gl.uniform1f(sky.uniform("uHorizon"), this.preset.horizon);
    gl.uniform1f(sky.uniform("uFieldOfView"), this.preset.fieldOfView);
    gl.uniform1f(sky.uniform("uDegreesPerSpanY"), verticalSpread);

    gl.uniform1f(sky.uniform("uGroundAlbedo"), this.preset.groundAlbedo);
    gl.uniform1f(sky.uniform("uTurbidity"), this.preset.turbidity);
    gl.uniform3f(
      sky.uniform("uAirglow"),
      this.preset.airglow * AIRGLOW_TINT[0],
      this.preset.airglow * AIRGLOW_TINT[1],
      this.preset.airglow * AIRGLOW_TINT[2]
    );

    quad.bind();
    quad.draw();

    /* --------------------------------------- 2. the stars, added as more light */

    // Additive, into the same linear buffer. This is the whole reason stars
    // vanish at noon without anybody writing a rule for it: they are simply
    // outshone.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);

    stars.use();
    gl.uniform4f(stars.uniform("uCrop"), crop.x, crop.y, crop.w, crop.h);
    gl.uniform2f(stars.uniform("uSpan"), span.w, span.h);

    gl.uniform1f(stars.uniform("uLatitude"), place.lat);
    gl.uniform1f(stars.uniform("uSiderealTime"), localSiderealTime(toJulianDay(t), place.lon));

    gl.uniform1f(stars.uniform("uBearing"), bearing);
    gl.uniform1f(stars.uniform("uHorizon"), this.preset.horizon);
    gl.uniform1f(stars.uniform("uFieldOfView"), this.preset.fieldOfView);
    gl.uniform1f(stars.uniform("uDegreesPerSpanY"), verticalSpread);

    gl.uniform1f(stars.uniform("uBrightness"), this.preset.starBrightness);
    // Point size is in device pixels, so it has to follow the display's
    // density or stars are half the size they should be on a 4K screen.
    gl.uniform1f(stars.uniform("uSize"), this.preset.starSize * (request.pixelRatio || 1));
    gl.uniform1f(stars.uniform("uTwinkle"), this.preset.twinkle);
    gl.uniform1f(stars.uniform("uTurbidity"), this.preset.turbidity);
    // A phase in 0..1 rather than a raw time: sine is periodic, so the wrap
    // from 1 back to 0 is continuous, and no float has to hold a timestamp in
    // milliseconds at single precision.
    gl.uniform1f(stars.uniform("uTwinklePhase"), twinklePhase(t));

    // A star's tint attribute is not an array, so it takes this value: zero, which
    // is what says "colour it from the hash".
    gl.vertexAttrib4f(1, 0, 0, 0, 1);

    starBuffer.bind();
    starBuffer.draw();

    /* the planets, which are real: the same program, a colour of their own */
    const planetBuffer = this.planetBuffer;
    if (planetBuffer && this.preset.planets > 0) {
      const sightings = planetPositions(t);
      const data = new Float32Array(sightings.length * 7);

      sightings.forEach((p, i) => {
        const o = i * 7;
        data[o] = p.rightAscension;
        data[o + 1] = p.declination;
        data[o + 2] = MAGNITUDE_ZERO_RADIANCE * Math.pow(10, -0.4 * p.magnitude);
        data[o + 3] = 0.5;
        data[o + 4] = p.colour[0];
        data[o + 5] = p.colour[1];
        data[o + 6] = p.colour[2];
      });

      // The planets' own multiple stands where the stars' does, since a planet's
      // brightness is a fact and the stars' is a look.
      gl.uniform1f(stars.uniform("uBrightness"), this.preset.planets);

      planetBuffer.update(data, sightings.length);
      planetBuffer.bind();
      planetBuffer.draw();
    }

    /* ------------------------- 3. the sun and the moon, added as more light */

    bodies.use();
    gl.bindVertexArray(emptyVao);

    gl.uniform4f(bodies.uniform("uCrop"), crop.x, crop.y, crop.w, crop.h);
    gl.uniform2f(bodies.uniform("uSpan"), span.w, span.h);
    gl.uniform1f(bodies.uniform("uBearing"), bearing);
    gl.uniform1f(bodies.uniform("uHorizon"), this.preset.horizon);
    gl.uniform1f(bodies.uniform("uFieldOfView"), this.preset.fieldOfView);
    gl.uniform1f(bodies.uniform("uDegreesPerSpanY"), verticalSpread);
    gl.uniform1f(bodies.uniform("uGlare"), this.preset.glare);

    const moon = moonBody(
      t,
      place,
      transmittanceFor(moonPosition(t, place).altitude, this.preset.turbidity)
    );
    const sunDisc = sunBody(t, place, transmittanceFor(sun.altitude, this.preset.turbidity));

    // The moon first, so that on the rare occasions they overlap the sun is
    // in front - which, for an eclipse, is the right way round.
    for (const body of [moon, sunDisc]) {
      // Nothing to draw once a body is far enough down that even its glare
      // is below the horizon.
      if (body.altitude < -3) continue;

      const discRadius = body.angularRadius * this.preset.bodyScale;

      gl.uniform1f(bodies.uniform("uAltitude"), body.altitude);
      gl.uniform1f(bodies.uniform("uAzimuth"), body.azimuth);
      gl.uniform1f(bodies.uniform("uAngularRadius"), discRadius);
      // The sprite has to be far wider than the disc or the glare has
      // nowhere to go.
      gl.uniform1f(bodies.uniform("uSpriteRadius"), discRadius * 14);
      gl.uniform3f(
        bodies.uniform("uRadiance"),
        body.radiance[0],
        body.radiance[1],
        body.radiance[2]
      );
      gl.uniform1f(bodies.uniform("uPhase"), body.phase);
      gl.uniform1f(bodies.uniform("uPixelsPerDegree"), span.w / this.preset.fieldOfView);
      gl.uniform1f(bodies.uniform("uLimbAngle"), body.limbAngle);
      gl.uniform1f(bodies.uniform("uIsMoon"), body === moon ? 1 : 0);

      gl.drawArrays(gl.POINTS, 0, 1);
    }

    gl.bindVertexArray(null);

    const moonLit = moon.altitude > -2 ? (1 + moon.phase) * 0.5 : 0;

    /* --------------------------------------------- 4. the clouds, over it all */

    // After the stars and the bodies, because a cloud in front of the moon
    // should hide the moon. Skipped entirely at zero cover, which is what
    // keeps a clear sky costing exactly what it cost before clouds existed.
    if (cloudsVisible(this.preset.cloudCover)) {
      clouds.use();

      // ONE, SRC_ALPHA: source + destination * sourceAlpha. The shader emits
      // the cloud's light as colour and its transmittance as alpha, which
      // makes this the compositing equation without a second target or a copy
      // of the frame. See the note at the end of CLOUD_FRAG.
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.SRC_ALPHA);

      gl.uniform2f(clouds.uniform("uResolution"), width, height);
      gl.uniform4f(clouds.uniform("uCrop"), crop.x, crop.y, crop.w, crop.h);
      gl.uniform2f(clouds.uniform("uSpan"), span.w, span.h);

      gl.uniform1f(clouds.uniform("uBearing"), bearing);
      gl.uniform1f(clouds.uniform("uHorizon"), this.preset.horizon);
      gl.uniform1f(clouds.uniform("uFieldOfView"), this.preset.fieldOfView);
      gl.uniform1f(clouds.uniform("uDegreesPerSpanY"), verticalSpread);

      gl.uniform1f(clouds.uniform("uSunAltitude"), sun.altitude);
      gl.uniform1f(clouds.uniform("uSunAzimuth"), sun.azimuth);

      // The same sunlight the discs are drawn with, so a cloud at dawn is lit
      // in the colour the dawn actually is - which is where the rim-lighting
      // US-030 asks for comes from, rather than from a rule about sunrises.
      const sunlight = transmittanceFor(sun.altitude, this.preset.turbidity);
      gl.uniform3f(
        clouds.uniform("uSunColour"),
        sunlight[0] * CLOUD_SUNLIGHT,
        sunlight[1] * CLOUD_SUNLIGHT,
        sunlight[2] * CLOUD_SUNLIGHT
      );

      // What the sky itself puts on them from every other direction. Without
      // it the shadowed side of a cloud is black, which no cloud has ever
      // been.
      const ambient = ambientFor(sun.altitude);
      gl.uniform3f(clouds.uniform("uAmbient"), ambient[0], ambient[1], ambient[2]);

      gl.uniform1f(clouds.uniform("uMoonAltitude"), moon.altitude);
      gl.uniform1f(clouds.uniform("uMoonAzimuth"), moon.azimuth);
      gl.uniform3f(
        clouds.uniform("uMoonColour"),
        moon.radiance[0] * moonLit * CLOUD_MOONLIGHT,
        moon.radiance[1] * moonLit * CLOUD_MOONLIGHT,
        moon.radiance[2] * moonLit * CLOUD_MOONLIGHT
      );

      gl.uniform1f(clouds.uniform("uCover"), this.preset.cloudCover);
      gl.uniform1f(clouds.uniform("uSoftness"), this.preset.cloudSoftness);
      gl.uniform1f(clouds.uniform("uScale"), this.preset.cloudScale);
      gl.uniform1f(clouds.uniform("uEvolution"), evolution(t));

      // One drift per layer, which is what makes the parallax: the layers are
      // at different heights and move at different rates, so they slide past
      // each other instead of together.
      const drifts = [0, 1, 2].map((layer) =>
        driftCells(t, place, this.preset, layer, request.wind ?? null)
      );
      gl.uniform3f(clouds.uniform("uDriftX"), drifts[0][0], drifts[1][0], drifts[2][0]);
      gl.uniform3f(clouds.uniform("uDriftZ"), drifts[0][1], drifts[1][1], drifts[2][1]);

      quad.bind();
      quad.draw();
    }

    /* ------------------------ 5. what stands between you and the horizon */

    // After the clouds, so a building in front of one hides it, and before the
    // tone map, so the silhouette is exposed with the rest of the frame. A
    // foreground tone-mapped separately is the one part of a picture that does
    // not respond to the light, which is what makes a pasted-on foreground
    // look pasted on.
    if (
      skylineVisible(this.preset.skyline, this.preset.skylineHeight, this.horizonTexture !== null)
    ) {
      skyline.use();

      // ONE, SRC_ALPHA again, and alpha is zero wherever the silhouette is -
      // so it replaces the sky there rather than adding to it. Outside it the
      // shader emits black with an alpha of one, which leaves the frame alone.
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.SRC_ALPHA);

      skyTexture.bind(0);
      gl.uniform1i(skyline.uniform("uSky"), 0);
      const customTex = this.horizonTexture ?? this.emptyHorizonTexture;
      customTex?.bind(1);
      gl.uniform1i(skyline.uniform("uCustomHorizon"), 1);
      gl.uniform1f(skyline.uniform("uTurbidity"), this.preset.turbidity);

      gl.uniform2f(skyline.uniform("uResolution"), width, height);
      gl.uniform4f(skyline.uniform("uCrop"), crop.x, crop.y, crop.w, crop.h);
      gl.uniform2f(skyline.uniform("uSpan"), span.w, span.h);

      gl.uniform1f(skyline.uniform("uBearing"), bearing);
      gl.uniform1f(skyline.uniform("uHorizon"), this.preset.horizon);
      gl.uniform1f(skyline.uniform("uFieldOfView"), this.preset.fieldOfView);
      gl.uniform1f(skyline.uniform("uDegreesPerSpanY"), verticalSpread);

      gl.uniform1i(skyline.uniform("uStyle"), styleIndex(this.preset.skyline));
      gl.uniform1f(skyline.uniform("uHeight"), this.preset.skylineHeight);
      gl.uniform1f(skyline.uniform("uSeed"), this.preset.skylineSeed);
      gl.uniform1f(
        skyline.uniform("uLights"),
        lightsOn(sun.altitude) * cityActivity(t, place.lon) * this.preset.skylineLights
      );

      // The same ambient the clouds are lit by: a silhouette is lit by the
      // whole sky above it, which is why a ridge against a red sunset is a
      // deep red-brown rather than a hole in the picture.
      const skyAmbient = ambientFor(sun.altitude);
      gl.uniform3f(skyline.uniform("uAmbient"), skyAmbient[0], skyAmbient[1], skyAmbient[2]);

      // What a far range fades towards: the sky just above the horizon, which
      // is what aerial perspective actually mixes distant things into. Two
      // samples rather than one, because that sky is warm towards the sun and
      // cold away from it, and a ridge below a sunset should glow while the
      // same ridge behind you stays grey.
      gl.uniform1f(skyline.uniform("uSunAzimuth"), sun.azimuth);

      const toSun = sampleSky(sun.altitude, 1.5, 12);
      const away = sampleSky(sun.altitude, 1.5, 168);
      gl.uniform3f(skyline.uniform("uHazeToSun"), toSun[0], toSun[1], toSun[2]);
      gl.uniform3f(skyline.uniform("uHazeAway"), away[0], away[1], away[2]);

      // A wall takes the sun as a cloud does, in the same colour: so a face the
      // sun reaches is warm at the ends of the day and white at noon, and one
      // it does not reach has only the sky.
      const wallSun = transmittanceFor(sun.altitude, this.preset.turbidity);
      gl.uniform3f(
        skyline.uniform("uSunColour"),
        wallSun[0] * CLOUD_SUNLIGHT,
        wallSun[1] * CLOUD_SUNLIGHT,
        wallSun[2] * CLOUD_SUNLIGHT
      );
      gl.uniform1f(skyline.uniform("uSunAltitude"), sun.altitude);

      gl.uniform1f(skyline.uniform("uMoonAltitude"), moon.altitude);
      gl.uniform1f(skyline.uniform("uMoonAzimuth"), moon.azimuth);
      gl.uniform3f(
        skyline.uniform("uMoonColour"),
        moon.radiance[0] * moonLit,
        moon.radiance[1] * moonLit,
        moon.radiance[2] * moonLit
      );

      quad.bind();
      quad.draw();
    }

    /* ------------------------- 6. the weather, in front of all of it */

    // Last of the scene passes, because fog and rain are between you and
    // everything else, the skyline included. Skipped at zero of both, so a dry
    // clear day costs what it did before this existed.
    if (weatherVisible(this.preset)) {
      weather.use();

      // ONE, SRC_ALPHA, as the clouds and the skyline: light in the colour, what
      // is left of what is behind in the alpha.
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.SRC_ALPHA);

      gl.uniform2f(weather.uniform("uResolution"), width, height);
      gl.uniform4f(weather.uniform("uCrop"), crop.x, crop.y, crop.w, crop.h);
      gl.uniform2f(weather.uniform("uSpan"), span.w, span.h);

      gl.uniform1f(weather.uniform("uBearing"), bearing);
      gl.uniform1f(weather.uniform("uHorizon"), this.preset.horizon);
      gl.uniform1f(weather.uniform("uFieldOfView"), this.preset.fieldOfView);
      gl.uniform1f(weather.uniform("uDegreesPerSpanY"), verticalSpread);

      gl.uniform1f(weather.uniform("uFog"), this.preset.fog);
      gl.uniform1f(weather.uniform("uPrecip"), this.preset.precipitation);
      gl.uniform1i(weather.uniform("uKind"), kindIndex(this.preset.precipitationKind));

      const falling = phases(t, this.preset.precipitationKind);
      gl.uniform3f(weather.uniform("uFall"), falling.fall[0], falling.fall[1], falling.fall[2]);
      gl.uniform1f(weather.uniform("uSway"), falling.sway);
      gl.uniform1f(
        weather.uniform("uSlant"),
        slant(t, place, this.preset, bearing, request.wind ?? null)
      );

      // The same light everything else in the scene is lit by, and the same two
      // samples of the horizon the skyline's haze uses.
      const weatherAmbient = ambientFor(sun.altitude);
      gl.uniform3f(
        weather.uniform("uAmbient"),
        weatherAmbient[0],
        weatherAmbient[1],
        weatherAmbient[2]
      );
      gl.uniform1f(weather.uniform("uSunAzimuth"), sun.azimuth);

      // How much a city is lit, for the weather to be lit by. Nothing when there
      // is no city, since a mountain range has no windows.
      const cityLit =
        this.preset.skyline === "city" &&
        skylineVisible(this.preset.skyline, this.preset.skylineHeight)
          ? lightsOn(sun.altitude) * cityActivity(t, place.lon) * this.preset.skylineLights
          : 0;
      gl.uniform1f(weather.uniform("uCityGlow"), cityLit);
      gl.uniform1f(weather.uniform("uCitySeed"), this.preset.skylineSeed);

      const airToSun = sampleSky(sun.altitude, 1.5, 12);
      const airAway = sampleSky(sun.altitude, 1.5, 168);
      gl.uniform3f(weather.uniform("uHazeToSun"), airToSun[0], airToSun[1], airToSun[2]);
      gl.uniform3f(weather.uniform("uHazeAway"), airAway[0], airAway[1], airAway[2]);

      quad.bind();
      quad.draw();
    }

    /* ------------------------------- 7. expose and tone map the sum, once */

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);

    composite.use();
    scene.bindAsTexture(0);
    gl.uniform1i(composite.uniform("uScene"), 0);
    gl.uniform2f(composite.uniform("uResolution"), width, height);
    gl.uniform1f(composite.uniform("uExposure"), info.exposure);
    gl.uniform1f(composite.uniform("uWhite"), this.preset.whitePoint);

    const tint = tintFor(this.preset, sun.altitude);
    gl.uniform3f(composite.uniform("uTint"), tint[0], tint[1], tint[2]);
    gl.uniform1f(composite.uniform("uSaturation"), this.preset.saturation);
    gl.uniform1f(composite.uniform("uContrast"), this.preset.contrast);

    quad.bind();
    quad.draw();

    return info;
  }
}

/**
 * Where the twinkle is in its cycle, as a fraction.
 *
 * A fraction rather than a time because `sin` is periodic: the wrap from 1
 * back to 0 is continuous, so there is no jump, and a single-precision
 * uniform never has to hold a Unix timestamp in milliseconds - which it
 * cannot, to anything like the resolution a flicker needs.
 *
 * @param {number} t
 * @returns {number} 0..1
 */
function twinklePhase(t) {
  const seconds = t / 1000 / TWINKLE_PERIOD;
  return seconds - Math.floor(seconds);
}
