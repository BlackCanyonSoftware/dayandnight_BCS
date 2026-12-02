// @ts-check
/**
 * The stars.
 *
 * ## What is real
 *
 * Both the geometry and the bright constellations are real. Indices zero
 * through `BRIGHT_STARS.length - 1` hold real J2000 stars (`astro/catalog.js`)
 * with true right ascension, declination, visual magnitude, and B-V colour
 * index; the remainder fill in the fainter unaided-eye background up to
 * magnitude 6.5 using a deterministic area-uniform distribution.
 *
 * The vertex shader turns every star into altitude and azimuth from the
 * observer's latitude and local sidereal time, so Orion, the Big Dipper,
 * Cassiopeia, and the Southern Cross rise, wheel, and set at the real rate.
 *
 * ## Brightness
 *
 * Stars are emitted into the same linear radiance buffer as the sky, in the
 * same units, and the whole sum is tone mapped once. That is what makes them
 * appear and disappear at the right times without anybody writing a rule for
 * it: at noon the sky is some six thousand times brighter than the brightest
 * star, so they are invisible; through twilight the sky falls away and they
 * emerge in order of brightness, the way they actually do.
 *
 * Magnitudes are the astronomer's backwards logarithmic scale: five
 * magnitudes is a factor of a hundred in brightness, and larger numbers are
 * fainter. Magnitude 6 is roughly what an unaided eye can find on a dark
 * night.
 *
 * @module engine/stars
 */

import { BRIGHT_STARS } from "./astro/catalog.js";

/** How many stars. About what a very dark sky shows to the unaided eye. */
export const STAR_COUNT = 4000;

/** The faintest magnitude generated for background filler stars. */
const FAINTEST_MAGNITUDE = 6.5;

/** Brightest magnitude allowed for procedural filler stars (real bright stars come from catalog.js). */
const FILLER_BRIGHTEST_MAGNITUDE = 2.9;

/**
 * The radiance of a magnitude-zero star, in the same units as the sky.
 *
 * Tuned rather than derived: the sky model's units are radiance from its own
 * integration, and matching a real stellar flux to them would mean calibrating
 * the whole model against absolute photometry, which buys nothing a wallpaper
 * can show. What matters is the ratio - that the brightest stars appear in
 * late civil twilight and the faintest only in full darkness - and that is
 * what this is set by.
 */
export const MAGNITUDE_ZERO_RADIANCE = 7.2e-4;

/**
 * @typedef {object} StarCatalogue
 * @property {Float32Array} data four values per star: right ascension and
 *   declination in degrees, radiance, and a per-star hash used for colour and
 *   twinkling
 * @property {number} count
 */

/**
 * Build the catalogue.
 *
 * Deterministic: the same seed gives the same sky, every process, every run.
 * Architecture invariant 1 forbids unseeded randomness inside the engine, and
 * this is why - two monitors generating different stars would be instantly
 * obvious, and a wallpaper whose constellations changed on every restart would
 * be worse.
 *
 * @param {number} [seed]
 * @returns {StarCatalogue}
 */
export function buildStarCatalogue(seed = 0x5eed1e) {
  const random = mulberry32(seed);
  const data = new Float32Array(STAR_COUNT * 4);
  const realCount = Math.min(BRIGHT_STARS.length, STAR_COUNT);

  for (let i = 0; i < realCount; i += 1) {
    const entry = BRIGHT_STARS[i];
    const radiance = MAGNITUDE_ZERO_RADIANCE * Math.pow(10, -0.4 * entry.vmag);
    // Map B-V (-0.3..1.85) into starColour()'s blue-white -> white -> amber ramp,
    // keeping a small deterministic scintillation offset so close stars never lock in step.
    const baseHue = Math.min(0.985, Math.max(0.015, (entry.bv + 0.3) / 2.15));
    const phaseNudge = (((i * 37) % 13) - 6) * 0.0025;
    const hash = Math.min(0.999, Math.max(0.0, baseHue + phaseNudge));

    const i4 = i * 4;
    data[i4] = entry.ra;
    data[i4 + 1] = entry.dec;
    data[i4 + 2] = radiance;
    data[i4 + 3] = hash;
  }

  for (let i = realCount; i < STAR_COUNT; i += 1) {
    // Uniform over the sphere's *area*. Drawing declination uniformly in
    // degrees instead would crowd the poles, which is the classic way to make
    // a star field that looks subtly wrong without anyone being able to say
    // why.
    const rightAscension = random() * 360;
    const declination = (Math.asin(2 * random() - 1) * 180) / Math.PI;

    // Real skies hold far more faint stars than bright ones - roughly four
    // times as many with each magnitude step - bounded fainter than the real
    // navigation catalogue so synthetic dots never overwhelm real constellations.
    const uMin = Math.pow(10, -0.6 * (FAINTEST_MAGNITUDE - FILLER_BRIGHTEST_MAGNITUDE));
    const u = uMin + (1 - uMin) * random();
    const magnitude = FAINTEST_MAGNITUDE + Math.log10(Math.max(u, 1e-6)) / 0.6;
    const radiance = MAGNITUDE_ZERO_RADIANCE * Math.pow(10, -0.4 * magnitude);

    const i4 = i * 4;
    data[i4] = rightAscension;
    data[i4 + 1] = declination;
    data[i4 + 2] = radiance;
    data[i4 + 3] = random();
  }

  return { data, count: STAR_COUNT };
}

/**
 * The planets' buffer: a handful of points drawn by the same program as the
 * stars, with one more attribute, a colour. A star takes its colour from its
 * hash; a planet has a colour of its own, and a nonzero tint is what tells the
 * shader which it is.
 *
 * Dynamic, unlike the stars': the planets are the one part of the sky that is
 * worked out on the CPU every frame, which is nothing at all for five of them.
 *
 * @param {WebGL2RenderingContext} gl
 * @returns {{ update: (data: Float32Array, count: number) => void, bind: () => void, draw: () => void, dispose: () => void }}
 */
export function createPlanetBuffer(gl) {
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  let count = 0;

  // Seven floats a planet: right ascension, declination, radiance, hash, and
  // the colour.
  const STRIDE = 7 * 4;

  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, 16 * STRIDE, gl.DYNAMIC_DRAW);

  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, STRIDE, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, STRIDE, 16);
  gl.bindVertexArray(null);

  return {
    update(data, n) {
      count = n;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    },
    bind() {
      gl.bindVertexArray(vao);
    },
    draw() {
      gl.drawArrays(gl.POINTS, 0, count);
    },
    dispose() {
      gl.deleteBuffer(buffer);
      gl.deleteVertexArray(vao);
    }
  };
}

/**
 * A small, fast, seeded generator.
 *
 * `Math.random` is banned inside the engine by a lint rule, for the reason in
 * the doc comment above.
 *
 * @param {number} seed
 * @returns {() => number} values in [0, 1)
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Upload the catalogue, ready to draw as points.
 *
 * One static buffer, uploaded once. Everything that moves - the rotation of
 * the sky, the twinkling, the way stars brighten as the sun sets - is a
 * function of uniforms and of each star's own hash, computed in the vertex
 * shader. Nothing about a star is touched on the CPU after this, which is why
 * four thousand of them cost nothing per frame.
 *
 * @param {WebGL2RenderingContext} gl
 * @param {StarCatalogue} catalogue
 * @returns {{ bind: () => void, draw: () => void, dispose: () => void }}
 */
export function createStarBuffer(gl, catalogue) {
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();

  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, catalogue.data, gl.STATIC_DRAW);

  // One attribute of four: right ascension, declination, radiance, hash.
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  return {
    bind() {
      gl.bindVertexArray(vao);
    },
    draw() {
      gl.drawArrays(gl.POINTS, 0, catalogue.count);
    },
    dispose() {
      gl.deleteBuffer(buffer);
      gl.deleteVertexArray(vao);
    }
  };
}
