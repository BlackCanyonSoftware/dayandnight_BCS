// @ts-check
/**
 * Would this frame look any different from the last one?
 *
 * The sky moves imperceptibly slowly. At a middling latitude the sun's
 * altitude changes by about a fifth of a degree a minute, which is a change in
 * colour far below one step of 8-bit output over several seconds - yet a
 * 20 fps loop would redraw that identical sky twelve hundred times a minute.
 * Measured on a Ryzen 5 3600 with two screens, that waste was most of the
 * 8.5% of a CPU core the application cost (NFR-1, docs/ARCHITECTURE.md).
 *
 * So the host asks this first, and presents a frame only when the answer has
 * changed - which, over a whole day, is about five thousand times instead of
 * one and three quarter million.
 *
 * **Why this lives outside the engine's render path.** It would be natural to
 * give the engine a `renderIfChanged`, and that would break architecture
 * invariant 1: the engine would be remembering something between frames. This
 * is a pure function instead - same inputs, same signature, no memory - and
 * the *host* keeps the last value and makes the decision, which is also
 * invariant 2 (the engine never decides when to draw).
 *
 * **Why it compares colours rather than timestamps.** A signature built from a
 * quantised timestamp or a rounded sun altitude would need a threshold chosen
 * by guesswork, and the right threshold differs through the day: the sky
 * changes far faster at sunrise than at noon. Sampling the colours the frame
 * would actually be drawn with needs no threshold at all. It is exactly as
 * sensitive as the display is, automatically, and it follows the sky's own
 * pace - lazy at midday, every frame through sunrise.
 *
 * @module engine/signature
 */

import { verticalDegrees } from "./view.js";
import { cloudSteps, cloudsVisible, kmPerPixel } from "./sky/clouds.js";
import { cityActivity, lightsOn, skylineVisible, styleIndex } from "./sky/skyline.js";
import { weatherParts } from "./sky/weather.js";

import { sunPosition } from "./astro/solar.js";
import { moonPosition } from "./astro/lunar.js";
import { toJulianDay } from "./astro/julian.js";
import { localSiderealTime } from "./astro/sidereal.js";
import { resolveBearing } from "./defaults.js";
import { autoExposure, sampleSky } from "./sky/lut.js";
import { tintFor } from "./sky/grade.js";
import { linearToSrgb1 } from "./sky/oklab.js";

/** @typedef {import("./types.js").FrameRequest} FrameRequest */
/** @typedef {import("./types.js").Preset} Preset */

/**
 * Where in the frame the sky is sampled.
 *
 * Fractions across and down the span. Spread so that no single part of the
 * day's change can slip past: along the horizon, where sunrise happens, and
 * up towards the zenith, where it happens last.
 */
const PROBES = [
  [0.02, 0.2],
  [0.5, 0.1],
  [0.98, 0.2],
  [0.02, 0.78],
  [0.5, 0.6],
  [0.98, 0.78],
  [0.5, 0.95]
];

/**
 * The clouds' contribution, or nothing at all when there are none.
 *
 * Returning an empty list at zero cover matters as much as the quantisation
 * does: a clear sky then signs exactly as it did before clouds existed, so it
 * redraws exactly as rarely, and somebody who does not want clouds pays
 * nothing for their existence - not even the redraws.
 *
 * @param {Preset} preset
 * @param {number} t
 * @param {{ w: number, h: number }} span
 * @param {{ lat: number, lon: number }} place the wind depends on where you are
 * @param {import("./sky/wind.js").WindSeries | null} wind real wind, if any
 * @returns {number[]}
 */
function cloudParts(preset, t, span, place, wind) {
  if (!cloudsVisible(preset.cloudCover)) return [];

  return [
    ...cloudSteps(t, place, preset, kmPerPixel(preset.fieldOfView, span.w), wind),
    // The shape settings, which change every cloud without moving any of them.
    Math.round(preset.cloudCover * 1000),
    Math.round(preset.cloudScale * 1000),
    Math.round(preset.cloudSoftness * 1000)
  ];
}

/**
 * How many redraws a second the stars' shimmer is worth. The flicker is a sine of
 * about 0.8 Hz, so four a second is five samples a cycle: enough to read as a
 * shimmer and not as steps, and a good deal cheaper than every frame. It is the
 * one deliberate cost the night sky has beyond its own motion.
 */
const TWINKLE_STEPS_PER_SECOND = 4;

/**
 * What moves in the sky, and so what makes the frame differ though no colour has.
 *
 * The probes cannot see any of this, and for a long time nothing else did
 * either: after dark every probe is the same colour for hours, so the signature
 * was the same for hours, and a host that skips an unchanged frame drew one night
 * sky and then stood still - stars that did not turn, a moon that did not climb,
 * a shimmer that did not shimmer. Each moving thing is here now, quantised to
 * about a pixel of the picture so that it costs a redraw when a person could see
 * it move and not before:
 *
 * - **The stars**, by the sidereal angle, while it is dark enough to see them.
 *   One pixel of a hundred-degree view across 1920 is about 0.05 degrees, and the
 *   sky turns 0.004 a second: a redraw every twelve seconds or so.
 * - **The moon and the sun**, by where they are, while above the horizon or near
 *   it. They are slower than the stars and cost no more.
 * - **The twinkle**, if there is any, while it is dark.
 *
 * Nothing here is in the signature in daylight but the sun, and nothing is when
 * the sky is dark, there is no moon and the twinkle is off.
 *
 * @param {Preset} preset
 * @param {{ altitude: number, azimuth: number }} sun
 * @param {number} t
 * @param {{ lat: number, lon: number }} place
 * @param {{ w: number, h: number }} span
 * @returns {number[]}
 */
function motionParts(preset, sun, t, place, span) {
  /** @type {number[]} */
  const parts = [];

  // A pixel across the whole span, in degrees: the least a thing has to move to
  // be seen to.
  const pixel = preset.fieldOfView / Math.max(1, span.w);

  if (sun.altitude > -2) {
    parts.push(Math.round(sun.azimuth / pixel), Math.round(sun.altitude / pixel));
  }

  const moon = moonPosition(t, place);
  if (moon.altitude > -2) {
    parts.push(
      Math.round(moon.azimuth / pixel),
      Math.round(moon.altitude / pixel),
      Math.round(moon.illumination * 100)
    );
  }

  // Dark enough for stars to be seen at all. Earlier than that the sky's own
  // colour is changing every frame and the probes are already doing the work.
  if (sun.altitude < -4) {
    parts.push(Math.round(localSiderealTime(toJulianDay(t), place.lon) / pixel));

    if (preset.twinkle > 0.01) {
      parts.push(Math.round((t / 1000) * TWINKLE_STEPS_PER_SECOND));
    }
  }

  return parts;
}

/** @param {string} text */
function hashImageKey(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * The skyline's contribution, or nothing when there is no skyline.
 *
 * @param {Preset} preset
 * @param {number} sunAltitude
 * @param {number} t
 * @param {number} longitude
 * @returns {number[]}
 */
function skylineParts(preset, sunAltitude, t, longitude) {
  const style = styleIndex(preset.skyline);
  const hasCustom = style === 4 ? Boolean(preset.skylineImage) : true;
  if (!skylineVisible(preset.skyline, preset.skylineHeight, hasCustom)) return [];

  const parts = [
    style,
    Math.round(preset.skylineHeight * 100),
    preset.skylineSeed,
    // Quantised to a hundred steps across the dusk it fades over, which is
    // about one step every twenty seconds - far below anything the clouds or
    // the sky itself ask for, so it never becomes the thing driving redraws.
    Math.round(lightsOn(sunAltitude) * cityActivity(t, longitude) * preset.skylineLights * 100)
  ];
  if (style === 4 && preset.skylineImage) parts.push(hashImageKey(preset.skylineImage));
  return parts;
}

/**
 * A value that changes exactly when the rendered frame would.
 *
 * Anything added to the shader that changes what a pixel ends up being has to
 * be reachable from here too, or the frame will stop updating - which is why
 * this file sits next to the shader in review. The probes cover anything that
 * changes the *sky*; the framing settings are listed explicitly because they
 * move the picture without changing the sky at all.
 *
 * @param {Preset} preset
 * @param {FrameRequest} request
 * @param {number} bufferWidth the drawing buffer, which the dither depends on
 * @param {number} bufferHeight
 * @returns {string}
 */
export function frameSignature(preset, request, bufferWidth, bufferHeight) {
  const { t, place, crop, span } = request;

  const sun = sunPosition(t, place);
  const bearing = resolveBearing(preset, place);
  // The same number the shader is given, from the same function, because a
  // signature computed from a different projection than the one drawn would
  // skip a frame that does not match what is on screen.
  const degreesPerSpanY = verticalDegrees(preset.fieldOfView, preset.horizon, span);

  // The same exposure and tone curve the shader applies, so that what is
  // compared is what a pixel would actually end up being rather than raw
  // radiance - which spans ten orders of magnitude and cannot be quantised
  // usefully.
  const exposure = autoExposure(sun.altitude, 0.12, 4000) * Math.pow(2, preset.exposure);
  const tint = tintFor(preset, sun.altitude);

  /** @type {number[]} */
  const parts = [];

  for (const [fx, fy] of PROBES) {
    const azimuth = bearing + (fx - 0.5) * preset.fieldOfView;
    const elevation = (preset.horizon - fy) * degreesPerSpanY;
    const fromSun = Math.abs(((azimuth - sun.azimuth + 540) % 360) - 180);

    const colour = sampleSky(sun.altitude, elevation, fromSun);

    // Quantised to the 8 bits a display can show. A change smaller than one
    // step is invisible by definition, and the output dither turns what is
    // left into noise rather than a band.
    colour.forEach((channel, i) => {
      const mapped = toneMap(Math.max(0, channel) * exposure * tint[i], preset.whitePoint);
      parts.push(Math.round(linearToSrgb1(Math.min(1, mapped)) * 255));
    });
  }

  return [
    ...parts,
    // Framing: these move the picture without the sky itself changing, so the
    // probes alone would not notice them. Exposure and the white point are
    // deliberately absent - they are already inside every probe, and listing
    // them again would force redraws that change no pixel.
    Math.round(bearing * 100),
    Math.round(preset.horizon * 10000),
    Math.round(preset.fieldOfView * 100),
    // Turbidity and the Oklab grade change every pixel but are not inside the
    // probes: the probes sample the table, and turbidity scales the Mie term
    // in the shader while saturation and contrast are applied after the tone
    // curve. The tint *is* in the probes, so it is not listed again.
    Math.round(preset.turbidity * 1000),
    Math.round(preset.saturation * 1000),
    Math.round(preset.contrast * 1000),
    // The clouds, which are the only thing in this scene that moves on its own
    // and so the only thing that can make this value change while nothing else
    // has. The probes cannot see them: they sample the scattering table, and
    // the clouds are made on the GPU out of noise that is not worth evaluating
    // twice.
    //
    // They do not need to be seen. The field translates and evolves and does
    // nothing else, so "would this frame differ" is answered by how far it has
    // done each - quantised, in clouds.js, to a pixel of the fastest layer and
    // to a step of the evolution. That quantum is the redraw rate, which is
    // why it is stated there in units rather than discovered here in
    // behaviour.
    ...cloudParts(preset, t, span, place, request.wind ?? null),
    // The skyline, which never moves - so unlike the clouds it costs no
    // redraws at all and only its settings need to be here. Except for the
    // windows: a city lighting up at dusk changes every pixel along the bottom
    // of the picture, and every probe is in the sky, where nothing has
    // happened. Without the last term the lights would come on only when
    // something else happened to force a draw.
    ...skylineParts(preset, sun.altitude, t, place.lon),
    // Everything that moves on its own, which the probes cannot see.
    ...motionParts(preset, sun, t, place, span),
    // Fog and what falls out of it. Fog is still, so its setting is all that is
    // needed; rain and snow move, so their phases are here, which is what
    // makes them redraw every frame while they fall and not otherwise.
    ...weatherParts(preset, t, place, bearing, request.wind ?? null),
    // Geometry: a window that moved or resized must redraw even if the sky
    // has not changed at all.
    crop.x,
    crop.y,
    crop.w,
    crop.h,
    span.w,
    span.h,
    bufferWidth,
    bufferHeight
  ].join(",");
}

/**
 * The shader's tone curve, on a single channel.
 *
 * The shader maps luminance and scales the colour by the result, to keep hue;
 * here each probe channel is treated on its own, which is close enough for
 * deciding whether a pixel moved by a whole 8-bit step and avoids carrying the
 * luminance arithmetic twice.
 *
 * @param {number} value linear, after exposure
 * @param {number} whitePoint
 * @returns {number}
 */
function toneMap(value, whitePoint) {
  if (value <= 0) return 0;
  return (value * (1 + value / (whitePoint * whitePoint))) / (1 + value);
}
