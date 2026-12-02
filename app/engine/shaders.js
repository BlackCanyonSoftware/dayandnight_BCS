// @ts-check
/**
 * The shaders, as strings.
 *
 * Strings in a `.js` file rather than `.glsl` files because the project has no
 * build step (ADR 0001): there is no bundler to turn an import of a `.glsl`
 * file into text, and fetching them at run time would mean the first frame
 * waits on the network stack for files that are already on disk.
 *
 * Three passes, and the order matters:
 *
 * 1. **Sky** fills a half-float buffer with linear radiance.
 * 2. **Stars** add into the same buffer, in the same units.
 * 3. **Bodies** - the sun and the moon - add into it too.
 * 4. **Composite** exposes the sum, tone maps it once, and writes sRGB.
 *
 * Summing before tone mapping is what makes the stars behave. A star drawn
 * over an already tone-mapped sky could never be dimmer than the sky it sits
 * on, so stars would still be there at noon. Added as light, they are simply
 * swamped, exactly as they are in life.
 *
 * @module engine/shaders
 */

import {
  LUT_AZIMUTH,
  LUT_SUN,
  LUT_VIEW,
  MIE_G,
  SUN_MAX,
  SUN_MIN,
  VIEW_MAX,
  VIEW_MIN
} from "./sky/atmosphere.js";
import { LAYERS, PERIOD } from "./sky/clouds.js";
import { CELL_HEIGHT } from "./sky/weather.js";

/**
 * Shared GLSL: the table's axes, and the view mapping the sky and the stars
 * have to agree on.
 *
 * They agree because it is written once. A star that used a slightly
 * different projection from the sky would drift across it through the day,
 * which is the kind of bug that takes a week to notice and a minute to fix.
 */
const VIEW = /* glsl */ `
const float PI = 3.14159265358979;
const float RADIANS = PI / 180.0;

const float LUT_SUN = ${LUT_SUN}.0;
const float LUT_VIEW = ${LUT_VIEW}.0;
const float LUT_AZIMUTH = ${LUT_AZIMUTH}.0;
const float SUN_MIN = ${SUN_MIN}.0;
const float SUN_MAX = ${SUN_MAX}.0;
const float VIEW_MIN = ${VIEW_MIN}.0;
const float VIEW_MAX = ${VIEW_MAX}.0;
const float MIE_G = ${MIE_G};

// Resolution is concentrated near the horizon, because that is where the sky
// changes. Must match encodeElevation() in sky/atmosphere.js exactly.
float encodeElevation(float degrees, float lo, float hi) {
  float c = clamp(degrees, lo, hi);
  return c >= 0.0 ? 0.5 + 0.5 * sqrt(c / hi) : 0.5 - 0.5 * sqrt(c / lo);
}

// Fold an angle into -180..180.
float wrap180(float degrees) {
  return mod(degrees + 540.0, 360.0) - 180.0;
}

// Henyey-Greenstein, for the clouds. The sky's own Mie phase is folded into
// the scattering table and applied there; this is the same function at a
// different asymmetry, which is why it is written out rather than shared.
float miePhaseCloud(float cosTheta, float g) {
  float gg = g * g;
  float d = 1.0 + gg - 2.0 * g * cosTheta;
  return (1.0 - gg) / (4.0 * PI * max(d * sqrt(max(d, 1e-4)), 1e-4));
}

// How many degrees of sky the span covers vertically arrives as the uniform
// uDegreesPerSpanY, computed by engine/view.js. It used to be worked out here
// AND in signature.js, and the two had to agree exactly for architecture
// invariant 1 to hold - so now it is worked out once, on the CPU, and the cap
// that a tall span needs lives in one place with its reasoning.
`;

/**
 * Shared 3D scattering-table lookup for any pass that reads the sky directly
 * (the sky pass itself, and reflective glass and water in the skyline pass).
 */
const SKY_LOOKUP = /* glsl */ `
uniform sampler3D uSky;
uniform float uSunAltitude;
uniform float uTurbidity;

float rayleighPhase(float cosTheta) {
  return (3.0 / (16.0 * PI)) * (1.0 + cosTheta * cosTheta);
}

float miePhase(float cosTheta, float g) {
  float g2 = g * g;
  float numerator = 3.0 * (1.0 - g2) * (1.0 + cosTheta * cosTheta);
  float denominator = 8.0 * PI * (2.0 + g2) * pow(1.0 + g2 - 2.0 * g * cosTheta, 1.5);
  return numerator / denominator;
}

// Look the table up and apply the phase functions, for one direction.
vec3 skyRadiance(float elevation, float fromSun) {
  // The two elevation axes are sampled at texel centres, so the encoded value
  // is already the right coordinate. The azimuth axis stores its endpoints
  // exactly instead, so it needs the half-texel shift spelled out.
  vec3 uvw = vec3(
    encodeElevation(uSunAltitude, SUN_MIN, SUN_MAX),
    encodeElevation(elevation, VIEW_MIN, VIEW_MAX),
    ((fromSun / 180.0) * (LUT_AZIMUTH - 1.0) + 0.5) / LUT_AZIMUTH
  );

  vec4 entry = texture(uSky, uvw);

  // The angle between the view direction and the sun, which both phase
  // functions turn on. Constant along a view ray, which is exactly why it
  // could be taken out of the integral and left until now.
  float cosTheta =
    sin(elevation * RADIANS) * sin(uSunAltitude * RADIANS) +
    cos(elevation * RADIANS) * cos(uSunAltitude * RADIANS) * cos(fromSun * RADIANS);

  // Haze is the Mie term, and the table keeps it in its own channel - which
  // it does because the phase functions had to be applied separately anyway.
  // So turbidity costs one multiply here, where changing it in the model
  // would mean rebuilding the table and most of a second of waiting.
  return entry.rgb * rayleighPhase(cosTheta) +
         vec3(entry.a) * uTurbidity * miePhase(cosTheta, MIE_G);
}
`;

/** The sRGB transfer function and the output dither. Composite pass only. */
const OUTPUT = /* glsl */ `
// Exactly the IEC 61966-2-1 transfer function, not the 2.2 power
// approximation. The approximation is visibly wrong in the darkest few
// percent, which for a night sky is most of the picture.
vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0031308)), vec3(1.0 / 2.4)) - 0.055;
  return mix(hi, lo, step(c, vec3(0.0031308)));
}

// Interleaved gradient noise (Jimenez, SIGGRAPH 2014). One fract and a dot
// product, and it looks better than an ordered Bayer matrix at this cost.
//
// Dither is not a nicety here. A sky is a wide, shallow gradient, which is the
// exact case 8-bit output bands on: without this, a clear twilight shows a
// dozen visible steps across a 1440p screen. NFR-3.
float ditherNoise(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

vec3 dither(vec3 srgb, vec2 fragCoord) {
  return srgb + (ditherNoise(fragCoord) - 0.5) / 255.0;
}
`;

/** One full-screen triangle, no transforms. Used by the sky and composite. */
export const FULLSCREEN_VERT = /* glsl */ `#version 300 es
layout(location = 0) in vec2 aPosition;

void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

/**
 * The sky pass: writes linear radiance, no tone mapping.
 *
 * The picture is a function of position in the **span** - the bounding box of
 * every monitor - not of position in this window. That is what makes one sky
 * stretch across three screens instead of three skies (US-012).
 */
export const SKY_FRAG = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler3D;
${VIEW}
${SKY_LOOKUP}

uniform vec2 uResolution;
uniform vec4 uCrop;
uniform vec2 uSpan;

uniform float uSunAzimuth;

uniform float uBearing;
uniform float uHorizon;
uniform float uDegreesPerSpanY;
uniform float uFieldOfView;

uniform float uGroundAlbedo;
uniform vec3 uAirglow;

out vec4 fragColor;

void main() {
  // gl_FragCoord is in device pixels with the origin bottom-left. Flip y so
  // that 0 is the top of the picture, which is how the span is described.
  vec2 inWindow = gl_FragCoord.xy / uResolution;
  vec2 inSpan = (uCrop.xy + vec2(inWindow.x, 1.0 - inWindow.y) * uCrop.zw) / uSpan;

  float azimuth = uBearing + (inSpan.x - 0.5) * uFieldOfView;
  float elevation = (uHorizon - inSpan.y) * uDegreesPerSpanY;

  // How far round from the sun, folded into 0..180: the sky is mirror
  // symmetric about the sun's own meridian, which is why the table only
  // stores half a turn.
  float fromSun = abs(wrap180(azimuth - uSunAzimuth));

  vec3 radiance = skyRadiance(elevation, fromSun);

  // Antisolar Earth's shadow and Belt of Venus during twilight (confined below
  // 0° solar altitude so daylight/sunrise references remain unchanged).
  if (elevation >= -1.2 && uSunAltitude < 0.0) {
    float antiSun = smoothstep(75.0, 155.0, fromSun);
    float twiWin = smoothstep(0.0, -1.5, uSunAltitude) * smoothstep(-8.2, -3.2, uSunAltitude);
    float shadowElev = max(0.5, (-uSunAltitude) * 1.8 + 0.8);
    float inShadow = smoothstep(shadowElev + 2.5, max(shadowElev - 3.5, 0.0), elevation);
    float dBelt = (elevation - shadowElev) / 4.2;
    float belt = exp(-(dBelt * dBelt));
    float shadowScale = 1.0 - smoothstep(0.0, -1.2, elevation);
    radiance *= mix(vec3(1.0), vec3(0.76, 0.84, 1.06), inShadow * antiSun * twiWin * 0.65 * shadowScale);
    radiance *= mix(vec3(1.0), vec3(1.26, 0.90, 1.02), belt * antiSun * twiWin * 0.72 * shadowScale);
  }

  // Below the horizon there is ground, and the model has none: a view ray
  // that meets the Earth carries only the short column of air in front of it,
  // which is nearly nothing, so without this the bottom of the picture is a
  // black void rather than a landscape.
  //
  // The stand-in is the sky just above the horizon in the same direction,
  // dimmed by an albedo. That is roughly what ground does - it returns the
  // light falling on it - and it behaves correctly without being asked to:
  // dark at night, warm under a sunset, bright at noon, and darker away from
  // the sun than towards it. A real surface, with a silhouette on it, is
  // Milestone 4.
  float belowHorizon = smoothstep(0.0, -1.2, elevation);
  if (belowHorizon > 0.0) {
    radiance = mix(radiance, skyRadiance(0.75, fromSun) * uGroundAlbedo, belowHorizon);
  }

  // Airglow: the faint light a night sky has of its own, from oxygen and
  // sodium high in the atmosphere, plus the combined glow of stars too faint
  // to resolve. Without it the scattering model reaches exactly zero once the
  // sun is more than about eight degrees down, and nautical twilight renders
  // as a dead black rectangle - which is both wrong and ugly. Above the
  // horizon only; the ground does not glow.
  radiance += uAirglow * (1.0 - belowHorizon);

  fragColor = vec4(max(radiance, vec3(0.0)), 1.0);
}
`;

/**
 * The star pass, vertex half.
 *
 * Each star carries a real right ascension and declination, and this turns
 * them into what the observer sees - the same transform `astro/coords.js`
 * does on the CPU for the sun. That is where the whole of US-005 comes from:
 * the field turns about the celestial pole at the sidereal rate, tilted by
 * the observer's latitude, without any of that being written down as a rule.
 */
export const STAR_VERT = /* glsl */ `#version 300 es
precision highp float;
${VIEW}

// right ascension, declination, radiance, per-star hash
layout(location = 0) in vec4 aStar;

// A planet's own colour. Zero, which is what a star's attribute is left at,
// means "colour it from the hash".
layout(location = 1) in vec3 aTint;

uniform vec4 uCrop;
uniform vec2 uSpan;

uniform float uLatitude;
uniform float uSiderealTime;   // local apparent sidereal time, degrees

uniform float uBearing;
uniform float uHorizon;
uniform float uDegreesPerSpanY;
uniform float uFieldOfView;

uniform float uBrightness;
uniform float uSize;           // base point size, device pixels
uniform float uTwinkle;        // 0 none, 1 plenty
uniform float uTwinklePhase;   // 0..1, wraps continuously
uniform float uTurbidity;      // atmospheric haziness for low-elevation extinction

out vec3 vColour;
out float vRadiance;
out float vSize;

// A sprite under about a pixel and a quarter can fall between pixel centres and
// not be drawn at all, so a star in a small picture - a gallery thumbnail, a
// README tile - would vanish rather than shrink. This is the least a star is
// ever drawn at, whatever the picture is a picture of.
const float MIN_STAR_PX = 1.3;

// A star's colour from its hash. Real visible stars run from blue-white
// through white to orange, weighted towards the warm end; this is that ramp,
// not a hue wheel, because a sky with green and purple stars in it reads as a
// screensaver.
vec3 starColour(float hash) {
  vec3 hot = vec3(0.70, 0.80, 1.00);
  vec3 white = vec3(1.00, 0.98, 0.95);
  vec3 cool = vec3(1.00, 0.80, 0.62);
  return hash < 0.5 ? mix(hot, white, hash * 2.0) : mix(white, cool, (hash - 0.5) * 2.0);
}

void main() {
  float rightAscension = aStar.x;
  float declination = aStar.y;
  float radiance = aStar.z;
  float hash = aStar.w;

  // The hour angle: how far the star is past the observer's meridian. This
  // one subtraction is what makes the sky turn, because sidereal time
  // advances a little over 15 degrees an hour.
  float H = (uSiderealTime - rightAscension) * RADIANS;
  float lat = uLatitude * RADIANS;
  float dec = declination * RADIANS;

  float sinAltitude = sin(lat) * sin(dec) + cos(lat) * cos(dec) * cos(H);
  float altitude = asin(clamp(sinAltitude, -1.0, 1.0)) / RADIANS;

  float azimuthFromSouth = atan(sin(H), cos(H) * sin(lat) - tan(dec) * cos(lat));
  float azimuth = mod(azimuthFromSouth / RADIANS + 180.0, 360.0);

  // Below the horizon there is ground in the way. Pushed off-screen rather
  // than discarded in the fragment shader, which is cheaper and avoids half a
  // star sitting on the horizon line.
  if (altitude < -0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }

  // The same projection the sky uses, run backwards.
  float spanFracX = wrap180(azimuth - uBearing) / uFieldOfView + 0.5;
  float spanFracY = uHorizon - altitude / uDegreesPerSpanY;

  vec2 spanPixel = vec2(spanFracX * uSpan.x, spanFracY * uSpan.y);
  vec2 inWindow = (spanPixel - uCrop.xy) / uCrop.zw;

  gl_Position = vec4(inWindow.x * 2.0 - 1.0, (1.0 - inWindow.y) * 2.0 - 1.0, 0.0, 1.0);

  // Twinkling is refraction in moving air, so it is strongest near the
  // horizon where the light has come through most of it, and almost absent
  // overhead. Faking it evenly across the sky is the usual mistake and reads
  // as flickering rather than as stars.
  //
  // A planet twinkles much less than a star, and that is a fact about the sky
  // and not a style choice: a star is a point and a planet is a small disc, so
  // the air's shimmer averages out across it. The old advice that the ones that
  // do not twinkle are planets is true.
  bool planet = dot(aTint, vec3(1.0)) > 0.0;
  float nearHorizon = 1.0 - smoothstep(0.0, 40.0, altitude);
  float flicker = 1.0 + uTwinkle * (planet ? 0.3 : 1.0) * nearHorizon * 0.55 *
    sin((uTwinklePhase + hash) * 2.0 * PI * 7.0 + hash * 31.0);

  // Kasten-Young optical airmass extinction: zenith stays crystal clear while
  // low stars attenuate and redden subtly through the horizon airmass.
  float altC = max(altitude, 0.2);
  float airmass = 1.0 / (sin(altC * RADIANS) + 0.15 * pow(altC + 3.885, -1.253));
  float dm = max(airmass - 1.0, 0.0) * (0.45 + 0.35 * max(uTurbidity, 0.2));
  float horizonFade = smoothstep(-0.35, 1.5, altitude);
  vec3 extinction = exp(-vec3(0.055, 0.082, 0.125) * dm) * horizonFade;

  vRadiance = radiance * uBrightness * max(flicker, 0.0);
  vColour = (planet ? aTint : starColour(hash)) * extinction;

  // Brighter stars are drawn larger as well as more intensely, which is how
  // both a camera and an eye behave. Without it the bright stars clip to
  // white at the same size as the faint ones and the sky loses its depth.
  //
  // But only a little larger. It was 2.2, which made the brightest star 3.2
  // times the size of the faintest: eight pixels at the default, which on a
  // single 1080p screen is wider than the moon and on two is about three fifths
  // of it. A bright star is a brighter point, not a disc. 0.6 makes the
  // brightest 1.6 times the faintest, so the sky's depth comes from how bright
  // they are and not from a few of them being swollen. (1.4 was tried and the
  // brightest were still moons in a small picture, where a single pixel is
  // already half the moon's width.)
  float size = max(MIN_STAR_PX, uSize * (1.0 + 0.6 * sqrt(clamp(radiance * 3200.0, 0.0, 1.0))));

  // The brightest planets are a good deal brighter than any star, and a
  // camera's glare on them is wider: Venus is a small blaze and not a bigger
  // dot. Up to a little over half as large again, for the very brightest.
  if (planet) size *= 1.0 + 0.5 * clamp(log(radiance / 2.7e-3) / 2.3026, 0.0, 1.2);
  gl_PointSize = size;
  vSize = size;
}
`;

/**
 * The star pass, fragment half: a soft round point.
 *
 * The falloff matters more than it looks. A hard-edged disc reads as a
 * sticker; a tight core with a wide faint skirt reads as a point of light
 * seen through air, and it is what gives the brighter stars their glow
 * without a separate bloom pass.
 */
export const STAR_FRAG = /* glsl */ `#version 300 es
precision highp float;

in vec3 vColour;
in float vRadiance;
in float vSize;

out vec4 fragColor;

void main() {
  vec2 offset = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(offset, offset);
  if (r2 > 1.0) discard;

  // A tight core plus a broad halo: the sum of two falloffs rather than one,
  // because a single Gaussian gives either no glow or no definition.
  //
  // The core is gentler than it looks like it should be, and that is
  // deliberate. A star is only a couple of pixels across, so a sharp falloff
  // drops most of its light *between* pixel centres: measured, the brightest
  // star in the sky was reaching 97 of 255 instead of nearly white, purely
  // because the peak kept landing in a gap. Spreading it over the pixels it
  // actually covers is what makes a star look like a star rather than a
  // flickering speck.
  //
  // And flatter still when the sprite is small. A sprite a pixel or so wide is
  // sampled at a single point wherever its centre happens to fall, so a sharp
  // core makes the same star anything from full brightness to nothing
  // depending on where it landed. Flatten the falloff as the sprite shrinks;
  // at the size a star is on a real desktop it is the core it always was.
  float small = 1.0 - smoothstep(1.3, 3.0, vSize);
  float core = exp(-r2 * mix(4.5, 0.9, small));
  float halo = exp(-r2 * 1.2) * 0.25;

  fragColor = vec4(vColour * vRadiance * (core + halo), 1.0);
}
`;

/**
 * The sun and the moon, vertex half.
 *
 * One point, positioned entirely from uniforms - there is no vertex buffer,
 * because there is nothing to put in it. The sprite is made far larger than
 * the disc so that the glare has somewhere to live: at a wide field of view
 * the sun is only a handful of pixels across, and what makes it read as the
 * sun is everything around it rather than the disc itself.
 */
export const BODY_VERT = /* glsl */ `#version 300 es
precision highp float;
${VIEW}

uniform vec4 uCrop;
uniform vec2 uSpan;

uniform float uAltitude;
uniform float uAzimuth;
uniform float uSpriteRadius;   // half the sprite, in degrees

uniform float uBearing;
uniform float uHorizon;
uniform float uDegreesPerSpanY;
uniform float uFieldOfView;

void main() {
  // Degrees of sky to pixels of span, which is the scale everything here
  // works in.
  float pixelsPerDegree = uSpan.x / uFieldOfView;

  float spanFracX = wrap180(uAzimuth - uBearing) / uFieldOfView + 0.5;
  float spanFracY = uHorizon - uAltitude / uDegreesPerSpanY;

  vec2 spanPixel = vec2(spanFracX * uSpan.x, spanFracY * uSpan.y);
  vec2 inWindow = (spanPixel - uCrop.xy) / uCrop.zw;

  gl_Position = vec4(inWindow.x * 2.0 - 1.0, (1.0 - inWindow.y) * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 2.0 * uSpriteRadius * pixelsPerDegree;
}
`;

/**
 * The sun and the moon, fragment half.
 *
 * Three things happen here, and the second is the interesting one.
 *
 * **The disc** is a circle of the body's true angular radius - about a
 * quarter of a degree for both, which is far smaller than people remember.
 *
 * **The phase** is drawn as geometry, not as brightness. The terminator - the
 * line between lit and unlit - is the edge of a sphere's shadow seen in
 * projection, which is half an ellipse: its width across the disc is the
 * cosine of the phase angle. So a quarter moon is a straight line, a crescent
 * bows one way and a gibbous moon the other, and all three come out of the
 * same expression without being special-cased. The whole figure is then
 * turned to face the sun as the *observer* sees it, which is why the same
 * crescent stands upright in the tropics and lies on its side in Norway.
 *
 * **The glare** is the wide falloff outside the disc. Two power curves rather
 * than one: a tight one for the bright ring that hugs the sun, and a broad
 * shallow one for the haze that reaches across the sky.
 */
export const BODY_FRAG = /* glsl */ `#version 300 es
precision highp float;

uniform float uAltitude;
uniform float uSpriteRadius;   // half the sprite, in degrees
uniform float uAngularRadius;  // the disc itself, in degrees
uniform vec3 uRadiance;
uniform float uPhase;          // cos of the phase angle: 1 full, 0 half, -1 new
uniform float uLimbAngle;      // degrees from up, towards the lit side
uniform float uGlare;
uniform float uPixelsPerDegree;
uniform float uIsMoon;         // 1 for the moon (maria and earthshine), 0 for the sun

out vec4 fragColor;

const float RADIANS = 3.14159265358979 / 180.0;

float moonHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float moonNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(moonHash(i), moonHash(i + vec2(1.0, 0.0)), u.x),
    mix(moonHash(i + vec2(0.0, 1.0)), moonHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float moonFbm(vec2 p, int octaves) {
  float sum = 0.0;
  float amp = 0.5;
  float tot = 0.0;
  for (int i = 0; i < 3; i++) {
    if (i >= octaves) break;
    sum += amp * moonNoise(p);
    tot += amp;
    p = p * 2.07 + vec2(13.1, 7.7);
    amp *= 0.5;
  }
  return sum / max(tot, 1e-5);
}

void main() {
  // gl_PointCoord runs down the sprite, so y is flipped to put up at the top.
  vec2 offset = vec2(gl_PointCoord.x, 1.0 - gl_PointCoord.y) * 2.0 - 1.0;
  vec2 fromCentre = offset * uSpriteRadius;
  float distance = length(fromCentre);

  // The sprite is a square and the glare is not. Without this the glare is
  // cut off at the square's edge and the sun wears a visible box.
  float inSprite = distance / uSpriteRadius;
  if (inSprite > 1.0) discard;

  // Anything below the horizon is behind the ground, which is how a body
  // sets: the disc is cut off rather than fading out.
  if (uAltitude + fromCentre.y < 0.0) discard;

  // A soft edge about a pixel wide, so the disc is anti-aliased without being
  // blurred. Measured against the *sprite* instead, as this first did, the
  // edge came out at a sixth of the disc's radius - the moon was mostly
  // gradient, and its lit area read about ten per cent too large.
  float edge = max(uAngularRadius * 0.02, 0.7 / max(uPixelsPerDegree, 0.001));
  float disc = 1.0 - smoothstep(uAngularRadius - edge, uAngularRadius + edge, distance);

  float lit = disc;
  if (disc > 0.0 && uPhase < 0.999) {
    // Into the frame where the lit side is +x, so the terminator is an
    // ellipse about the origin.
    float limb = uLimbAngle * RADIANS;
    vec2 towardsSun = vec2(sin(limb), cos(limb));
    vec2 unit = fromCentre / max(uAngularRadius, 1e-6);

    float along = dot(unit, towardsSun);
    float across = dot(unit, vec2(towardsSun.y, -towardsSun.x));

    // The terminator: half an ellipse whose width is the cosine of the phase
    // angle. Full moon (uPhase = 1) puts it off the disc entirely; new moon
    // (-1) puts it on the far limb and nothing is lit.
    float terminator = -uPhase * sqrt(max(0.0, 1.0 - across * across));

    // Softened a little, because a real terminator is a gradient: that line
    // is sunrise crossing the moon, striking the ground at a grazing angle,
    // not a switch. Centred on the true terminator, so the lit area is still
    // exactly right.
    lit = disc * smoothstep(terminator - 0.035, terminator + 0.035, along);
  }

  vec3 discTint = vec3(1.0);
  float earthshine = 0.0;
  if (uIsMoon > 0.5 && disc > 0.0) {
    vec2 uv = fromCentre / max(uAngularRadius, 1e-6);
    float z = sqrt(max(0.0, 1.0 - min(dot(uv, uv), 1.0)));
    vec2 p = uv + vec2(0.14, -0.09);
    float m1 = moonFbm(p * 2.1 + vec2(1.4, 2.7), 3);
    float m2 = moonFbm(p * 6.4 + vec2(4.2, 1.9), 2);
    float basin = smoothstep(0.42, 0.68, m1 * 0.72 + (1.0 - m2) * 0.28);
    float craters = 0.93 + 0.13 * moonFbm(p * 13.5 + vec2(8.3, 5.1), 2);
    // Keep maria basalt well above 0.58 linear so lit-area phase checks match exact geometry.
    float rimCurve = pow(max(z, 1e-5), 0.20);
    float mariaAlb = mix(1.0, 0.62, basin) * craters * mix(0.90, 1.0, rimCurve);
    discTint = mix(vec3(1.02, 1.00, 0.96), vec3(0.92, 0.95, 1.00), basin) * mariaAlb;
    earthshine = (disc - lit) * 0.022 * (0.45 + 0.55 * mariaAlb) * max(1.0 - max(uPhase, 0.0), 0.0);
  }

  // Glare. A tight ring plus a broad haze; both fall away from the disc's own
  // edge rather than from its centre, so a larger body glares more.
  float beyond = max(distance, uAngularRadius) / uAngularRadius;
  float tight = pow(beyond, -3.4);
  float broad = pow(beyond, -1.5) * 0.22;

  // Faded out well before the sprite's edge. A power falloff never actually
  // reaches zero, and at the sun's brightness even a thousandth of it is a
  // visible rim - which is the box this used to draw.
  float fade = 1.0 - smoothstep(0.5, 1.0, inSprite);

  float glare = uGlare * (tight + broad) * (1.0 - disc) * fade;

  fragColor = vec4(uRadiance * (lit * discTint + earthshine * vec3(0.76, 0.86, 1.05) + glare), 1.0);
}
`;

/** The composite pass: expose the summed light, tone map once, write sRGB. */

/**
 * The three layers, written into the shader from `clouds.js` rather than
 * retyped - the same reason the LUT dimensions are injected above. A fourth
 * layer would need `uDriftX` and `uDriftZ` to stop being vec3s, which is why this asserts
 * rather than silently dropping one.
 */
const LAYER_CALLS = (() => {
  if (LAYERS.length !== 3) {
    throw new Error(`the cloud shader carries drift for 3 layers, not ${LAYERS.length}`);
  }
  // Every number written with a decimal point. GLSL ES 3.00 does not convert
  // an int to a float at a call site, so a layer whose scale happens to be a
  // round 1.0 serialises as "1" and the whole shader fails to compile with
  // "no matching overloaded function" - which names the function rather than
  // the argument, and so points at the wrong thing entirely.
  const float = (/** @type {number} */ value) =>
    Number.isInteger(value) ? `${value}.0` : String(value);

  return LAYERS.map(
    (layer, i) =>
      `acc += layerSample(dir, lightDir, ${float(layer.height)}, ${float(layer.scale)}, ` +
      `vec2(uDriftX[${i}], uDriftZ[${i}]), ${float(layer.weight)});`
  ).join("\n  ");
})();

/**
 * The clouds: a plane of domain-warped noise, lit by the real sun.
 *
 * Drawn over the accumulated radiance rather than added to it, because a cloud
 * is the one thing in this scene that takes light away as well as giving it.
 * It runs after the stars and the bodies for the same reason: a cloud in front
 * of the moon should hide the moon, and one in front of the sun should both
 * hide it and light up.
 *
 * **The geometry is the half that matters.** Sampling noise by azimuth and
 * elevation is the obvious thing and it looks wrong immediately: the features
 * stay the same size all the way up, so the sky reads as a wall with a texture
 * on it. Clouds sit on a plane at a height, so the view ray is intersected
 * with that plane and the noise is sampled where it lands. Everything else
 * follows - features shrink and crowd towards the horizon, the layers slide
 * past each other at rates their heights decide, and a low sheet reaches the
 * horizon sooner than a high one. That is the parallax US-030 asks for, and it
 * is one divide.
 *
 * Near the horizon the ray turns parallel to the plane and the intersection
 * runs away to infinity, so the sample fades out over the last stretch. Real
 * cloudscapes do the same thing for the same reason - the far ones merge into
 * haze - so the limit of the model and the look of the sky agree for once.
 */
export const CLOUD_FRAG = /* glsl */ `#version 300 es
precision highp float;

${VIEW}

uniform vec2 uResolution;
uniform vec4 uCrop;
uniform vec2 uSpan;

uniform float uBearing;
uniform float uHorizon;
uniform float uFieldOfView;
uniform float uDegreesPerSpanY;

uniform float uSunAltitude;
uniform float uSunAzimuth;
uniform vec3 uSunColour;
uniform vec3 uAmbient;

uniform float uMoonAltitude;
uniform float uMoonAzimuth;
uniform vec3 uMoonColour;

uniform float uCover;
uniform float uSoftness;
uniform vec3 uDriftX;
uniform vec3 uDriftZ;
uniform float uEvolution;
uniform float uScale;

out vec4 outColour;

const float EARTH_RADIUS = 6371000.0;

// A hash with no trigonometry in it. sin-based hashes band visibly on some
// drivers at the precision this needs, and the banding looks exactly like a
// cloud edge - the worst artefact available here.
vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}

// Value noise on a lattice, smoothed with the quintic so the second
// derivative is continuous. The cubic leaves creases that read as faint
// straight lines across a cloud, which is the artefact that gives a procedural
// sky away second-fastest.
//
// **Periodic, which is not decoration.** The lattice index is wrapped to
// the period before it is hashed, so the field repeats exactly. That is what
// lets the drift be wrapped on the CPU without the sky jumping: a single
// precision uniform cannot hold an offset that grows from the Unix epoch, and
// the alternative to a seamless wrap is a visible discontinuity every few
// days.
float noise3(vec3 p, float period) {
  vec3 i = floor(p);
  vec3 f = p - i;
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);

  // Both corners wrapped, so a cell straddling the seam reads the same two
  // hashes from either side of it.
  vec3 lo = mod(i, period);
  vec3 hi = mod(i + 1.0, period);

  float n000 = hash33(vec3(lo.x, lo.y, lo.z)).x;
  float n100 = hash33(vec3(hi.x, lo.y, lo.z)).x;
  float n010 = hash33(vec3(lo.x, hi.y, lo.z)).x;
  float n110 = hash33(vec3(hi.x, hi.y, lo.z)).x;
  float n001 = hash33(vec3(lo.x, lo.y, hi.z)).x;
  float n101 = hash33(vec3(hi.x, lo.y, hi.z)).x;
  float n011 = hash33(vec3(lo.x, hi.y, hi.z)).x;
  float n111 = hash33(vec3(hi.x, hi.y, hi.z)).x;

  return mix(
    mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y),
    mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y),
    u.z
  );
}

// Lacunarity of exactly two, and whole-number offsets, so that every octave
// shares the field's period. A lacunarity of 2.02 hides the octave alignment
// slightly better and destroys the periodicity completely, which is a bad
// trade: the alignment is invisible behind the domain warp, and the
// periodicity is what keeps the sky from jumping.
float fbm(vec3 p, int octaves) {
  float sum = 0.0;
  float amplitude = 0.5;
  float total = 0.0;
  float period = ${PERIOD}.0;

  for (int i = 0; i < 6; i++) {
    if (i >= octaves) break;
    sum += amplitude * noise3(p, period);
    total += amplitude;

    // The offset is integral, so wrapping stays consistent; it exists only to
    // stop the octaves sharing their lattice corners.
    p = p * 2.0 + vec3(17.0, 9.0, 23.0);
    period *= 2.0;
    amplitude *= 0.5;
  }

  return sum / max(total, 1e-5);
}

// The warp is what turns fBm from a grey crust into something with billows in
// it. Two octaves is enough; a third costs four more noise evaluations for a
// difference nobody sees at this scale.
float cloudDensity(vec3 p, float height) {
  // Whole-number offsets again: a fractional one shifts the lattice relative
  // to the period and reintroduces the seam the wrapping exists to remove.
  vec3 warp = vec3(
    fbm(p, 2),
    fbm(p + vec3(37.0, 11.0, 19.0), 2),
    fbm(p + vec3(73.0, 29.0, 53.0), 2)
  );

  // High cirrus layers stretch into silky ice-shear filaments; lower cumulus
  // puffs bulge isotropically. Both keep p tied directly to driftCells().
  vec3 disp = 1.9 * (warp - 0.5);
  if (height > 5000.0) disp *= vec3(1.55, 1.0, 0.55);

  return fbm(p + disp, 4);
}

// One layer's optical depth and volumetric self-shadow occlusion. Curved Earth
// shell intersection lets clouds reach all the way down into horizon haze
// smoothly instead of snapping off at 1.15 degrees.
vec2 layerSample(vec3 dir, vec3 lightDir, float height, float scale, vec2 drift, float weight) {
  if (dir.y < 0.001) return vec2(0.0);

  float distance =
    -EARTH_RADIUS * dir.y +
    sqrt(EARTH_RADIUS * EARTH_RADIUS * dir.y * dir.y + height * (2.0 * EARTH_RADIUS + height));

  // Where the ray meets the shell, in kilometres, so the noise scale is a
  // number a person can reason about.
  vec2 at = dir.xz * (distance / 1000.0);

  // Divided into lattice cells FIRST, then offset. The drift arrives already
  // counted in cells, along both axes, because that is the only place the wrap
  // can be exactly one period.
  float cellKm = max(scale * uScale, 0.05);
  vec3 p = vec3(at.x / cellKm + drift.x, uEvolution, at.y / cellKm + drift.y);
  float distKm = distance / 1000.0;
  float raw = cloudDensity(p, height);

  // One periodic tap shifted toward the light (sun or moon) detects thicker
  // neighbouring billows that cast undersides and leeward bellies into shadow.
  float stepLen = height < 2000.0 ? 0.34 : 0.20;
  float litSample = fbm(p + vec3(lightDir.x * stepLen, 0.0, lightDir.z * stepLen), 2);
  float occl = clamp((litSample - raw) * 3.4 + 0.18, 0.0, 1.0);
  if (height > 5000.0) occl *= 0.35;

  float edge = mix(0.70, 0.40, uCover);
  float soft = height > 5000.0 ? uSoftness * 1.45 : uSoftness;
  float density = smoothstep(edge, edge + soft, raw);

  float s = smoothstep(22.0, 112.0, distKm);
  float far = (1.0 - s) * (1.0 - s);

  float depth = density * weight * far;
  return vec2(depth, occl * depth);
}

void main() {
  vec2 inWindow = gl_FragCoord.xy / uResolution;
  vec2 inSpan = (uCrop.xy + vec2(inWindow.x, 1.0 - inWindow.y) * uCrop.zw) / uSpan;

  float azimuth = uBearing + (inSpan.x - 0.5) * uFieldOfView;
  float elevation = (uHorizon - inSpan.y) * uDegreesPerSpanY;

  // The view direction, y up, azimuth measured from north and going clockwise.
  float ce = cos(elevation * RADIANS);
  vec3 dir = vec3(
    ce * sin(azimuth * RADIANS),
    sin(elevation * RADIANS),
    ce * cos(azimuth * RADIANS)
  );

  float sce = cos(uSunAltitude * RADIANS);
  vec3 toSun = vec3(
    sce * sin(uSunAzimuth * RADIANS),
    sin(uSunAltitude * RADIANS),
    sce * cos(uSunAzimuth * RADIANS)
  );

  float mce = cos(uMoonAltitude * RADIANS);
  vec3 toMoon = vec3(
    mce * sin(uMoonAzimuth * RADIANS),
    sin(uMoonAltitude * RADIANS),
    mce * cos(uMoonAzimuth * RADIANS)
  );

  vec3 lightDir = uSunAltitude > -4.0 ? toSun : toMoon;

  vec2 acc = vec2(0.0);
  ${LAYER_CALLS}

  float depth = acc.x;

  // Nothing here. Alpha of one leaves what is already in the target exactly
  // as it was - see the blend note at the bottom.
  if (depth <= 0.0) {
    outColour = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  float shade = clamp(acc.y / max(depth, 1e-4), 0.0, 1.0);

  // How much of the sky behind still gets through, softened into atmospheric
  // clarity near the horizon so thick cloud banks dissolve smoothly rather than
  // stepping abruptly right above elevation = 0.
  float horizClarity = smoothstep(0.001, 0.085, dir.y);
  float transmittance = mix(1.0, exp(-depth * 3.2), horizClarity);

  float cosTheta = dot(dir, toSun);

  // Strong forward scattering, which is why a cloud in front of the sun has a
  // bright edge and the same cloud with the sun behind you is flat and white.
  // Rim-lighting at sunrise falls out of this: uSunColour is already reddened
  // by the long path through the atmosphere, so a cloud lit edge-on at dawn is
  // lit in the colour the dawn actually is.
  float forward = miePhaseCloud(cosTheta, 0.72);
  float moonFwd = miePhaseCloud(dot(dir, toMoon), 0.70);

  // Deeper parts and thick leeward bases are darker, keeping exposed cloud tops
  // bright while sculpting puffy undersides with 3D relief.
  float lit = exp(-depth * 1.1);
  float directShade = mix(1.22, 0.45, shade);
  float lowSun = smoothstep(-3.0, 2.0, uSunAltitude) * smoothstep(28.0, 6.0, uSunAltitude);
  float fringe = smoothstep(0.04, 0.34, depth) * smoothstep(1.35, 0.28, depth);
  float rimBoost = 0.42 * lowSun * fringe * (1.0 - 0.65 * shade);

  vec3 sunlit = uSunColour * (forward * (1.0 + rimBoost) + 0.22) * lit * directShade;
  vec3 moonlit = uMoonColour * (moonFwd + 0.26) * lit * mix(1.15, 0.55, shade);
  vec3 ambient = uAmbient * (0.42 + 0.58 * lit * mix(1.0, 0.65, shade));
  vec3 cloud = sunlit + moonlit + ambient;

  // Written as a blend rather than by reading the target back.
  //
  // A pass cannot sample the texture it is drawing into, so the obvious
  // version of this - read the sky, mix, write - needs a second full-size
  // float target and a copy of the whole frame. It does not need either.
  // glBlendFunc(ONE, SRC_ALPHA) computes
  //
  //     result = source + destination * sourceAlpha
  //
  // so emitting the cloud's own light as the colour and its transmittance as
  // the alpha gives exactly sky * T + cloud * (1 - T), which is the
  // compositing equation this pass wanted in the first place. No second
  // target, no copy, and the sum stays in linear light where invariant 4
  // requires it.
  outColour = vec4(cloud * (1.0 - transmittance), transmittance);
}
`;

/**
 * What stands between you and the horizon.
 *
 * Drawn after the clouds and before the tone map, so it occludes everything -
 * a building in front of the moon hides the moon - and so it is exposed with
 * the rest of the frame rather than separately. A silhouette tone-mapped on
 * its own would be the one part of the picture that did not respond to the
 * light, which is exactly what makes a pasted-on foreground look pasted on.
 *
 * **It is not black.** A real silhouette at dusk is very dark and not actually
 * black: it is lit by the whole sky above it, which is why a ridge against a
 * red sunset is a deep red-brown rather than a hole in the picture. So it is
 * shaded by the ambient sky light with a very low albedo, and it goes the
 * colour of whatever the sky is doing - for nothing, because the ambient term
 * is already computed for the clouds.
 *
 * **Aerial perspective is the depth.** The far mountain range is mixed towards
 * the sky colour by distance. That single blend is what separates two ranges
 * into near and far; without it they read as one jagged shape, however
 * different their outlines are.
 */
export const SKYLINE_FRAG = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler3D;

${VIEW}
${SKY_LOOKUP}

uniform vec2 uResolution;
uniform vec4 uCrop;
uniform vec2 uSpan;

uniform float uBearing;
uniform float uHorizon;
uniform float uFieldOfView;
uniform float uDegreesPerSpanY;

uniform int uStyle;
uniform float uHeight;
uniform float uSeed;
uniform float uLights;
uniform vec3 uAmbient;
uniform float uSunAzimuth;
uniform vec3 uHazeToSun;
uniform vec3 uHazeAway;
uniform vec3 uSunColour;

uniform float uMoonAltitude;
uniform float uMoonAzimuth;
uniform vec3 uMoonColour;

uniform sampler2D uCustomHorizon;

out vec4 outColour;

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Smooth value noise that repeats after period steps, so that what it drives
// is continuous all the way round the horizon.
float pnoise(float x, float period, float seed) {
  float i = floor(x);
  float f = x - i;
  float u = f * f * (3.0 - 2.0 * f);
  float a = hash11(mod(i, period) + seed * 19.0);
  float b = hash11(mod(i + 1.0, period) + seed * 19.0);
  return mix(a, b, u);
}

// Smooth periodic value noise returning (value, dValue/dx).
vec2 pnoiseD(float x, float period, float seed) {
  float i = floor(x);
  float f = x - i;
  float u = f * f * (3.0 - 2.0 * f);
  float du = 6.0 * f * (1.0 - f);
  float a = hash11(mod(i, period) + seed * 19.0);
  float b = hash11(mod(i + 1.0, period) + seed * 19.0);
  return vec2(mix(a, b, u), (b - a) * du);
}

// 2D smooth value noise for isotropic perspective ground textures.
float noise2Val(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Periodic ridged multifractal in azimuth turns [0, 1), returning
// (height in 0..1, signed crest slope across azimuth).
vec2 periodicRidges(float az, float basePeriod, float seed, int octaves) {
  float sum = 0.0;
  float slope = 0.0;
  float amp = 0.5;
  float total = 0.0;
  float per = basePeriod;
  float weight = 1.0;

  for (int i = 0; i < 5; i++) {
    if (i >= octaves) break;
    vec2 n = pnoiseD(az * per, per, seed + float(i) * 3.17);
    float s = 2.0 * n.x - 1.0;
    float r = 1.0 - abs(s);
    float shaped = r * r * weight;
    weight = clamp(shaped * 1.65, 0.22, 1.0);
    sum += amp * (r * 0.65 + shaped * 0.35);
    // Smoothly sharp crest sign so peak aretes crisp up without 1-bit vertical seams.
    float smoothS = s / sqrt(s * s + 0.035);
    slope += amp * (-2.0 * smoothS * n.y * (0.45 + 0.55 * r));
    total += amp;
    per *= 2.0;
    amp *= 0.5;
  }

  return vec2(sum / max(total, 1e-5), slope / max(total, 1e-5));
}

// ---------------------------------------------------------------- the city
//
// A skyline is not a row of boxes, and the first three versions of this were.
// What makes one read as a city, built in here:
//
//   layout     buildings of every width, set by jittered edges rather than a
//              grid of equal slots, because equal spacing is what made it a
//              barcode; some touch, some stand apart;
//   heights    a district sets how tall the neighbourhood is, a downtown gathers
//              the towers, and the few tallest stand well above the rest;
//   form       a podium with a tower on it, setbacks that step in as it climbs,
//              and a roof that is flat, a plant room, slanted, a gable, a dome,
//              or a spire; and now and then a mast;
//   faces      a building is turned a little to the view, so it shows a broad
//              face and a narrow side. The streets in a district run one way,
//              so the turn is shared. Each face takes the sun as a wall does:
//              the one the sun reaches is bright, the other is in shade, and
//              which is which follows the sun round the sky. Some towers are
//              round, and shade smoothly across;
//   facades    glass, stone, brick and dark glass, each with its floors and its
//              windows. Glass shows the sky; stone has dark windows set in it;
//              the pattern is drawn when the pixels can resolve it and fades to
//              its average when they cannot;
//   depth      four rows, from a far haze to a near row, the farther paler;
//   night      lit rooms, floodlit crowns, a warm glow at the foot, and a red
//              light on the tallest masts.
//
// All of it is a function of the azimuth alone, so every screen draws the same
// city and nothing is stored.

const float DEG = 0.017453292;

// How much of the interval [lo, hi] a pixel centred on x and px wide covers.
// Exact for a box, which is what makes a one-pixel spire a faint line rather
// than either a stripe or nothing.
float boxCover(float x, float lo, float hi, float px) {
  return clamp(min(x + 0.5 * px, hi) - max(x - 0.5 * px, lo), 0.0, px) / px;
}

// Where building i begins. Jittered by up to 0.35 of a slot either way, so a
// building is between 0.3 and 1.7 slots wide and the edges never cross.
float edgeAt(float i, float slots, float seed) {
  return i + (hash11(mod(i, slots) * 5.13 + seed * 3.7) - 0.5) * 0.7;
}

// Perspective height drop away from the building's front vertical corner.
// Turning a building puts that corner closest to the camera, so roofs and
// floor lines slope gently downward toward the outer side edges rather than
// staying strictly horizontal like 2D cutouts.
float faceDrop(float ut, float yaw, float sideFrac, float isRound, float H) {
  if (isRound > 0.5 || sideFrac <= 0.0) return 0.0;
  bool left = yaw > 0.0;
  float corner = left ? sideFrac : 1.0 - sideFrac;
  bool inSide = left ? ut < sideFrac : ut > 1.0 - sideFrac;
  float dist = inSide
    ? abs(ut - corner) / max(sideFrac, 0.05)
    : abs(ut - corner) / max(1.0 - sideFrac, 0.05);
  return clamp(dist, 0.0, 1.0) * (inSide ? 0.045 : 0.022) * (abs(yaw) / 45.0) * H;
}

struct Building {
  float cover;     // how much of this pixel the building covers, 0 to 1
  float body;      // how much of it is the windowed body rather than a spire
  float top;       // the very top, spire included, in degrees
  float height;    // the tower's height, degrees
  float elev;      // perspective-adjusted elevation on this face
  float floorDeg;  // one storey, degrees
  float id;
  float u;         // 0 to 1 across the whole building
  float pxU;       // a pixel, in the building's width
  float ut;        // 0 to 1 across the tier this pixel is in
  float pxUt;      // a pixel, in the tier's width
  float tone;      // this building's own brightness
  float tall;
  float material;  // 0 glass, 1 stone, 2 brick, 3 dark glass
  float yaw;       // how far it is turned to the view, degrees
  float sideFrac;  // the share of its width that is the narrow side face
  float round;     // 1 for a cylinder
  float cols;      // window columns across the tier
  float beacon;
  float beaconU;
  float flood;     // floodlit crown
};

Building cityBuilding(
  float az, float elevation, float seed, float slots, float scale, float district,
  float crowd, float towers, float pxAzTurns, float pxE
) {
  Building b;

  float x = az * slots;
  float i = floor(x);
  if (x < edgeAt(i, slots, seed)) i -= 1.0;
  else if (x >= edgeAt(i + 1.0, slots, seed)) i += 1.0;
  float e0 = edgeAt(i, slots, seed);
  float e1 = edgeAt(i + 1.0, slots, seed);
  float id = mod(i, slots);

  float width = e1 - e0;
  float joined = hash11(id * 3.17 + seed * 5.9);
  float gap = joined < crowd ? 0.0 : (0.06 + 0.34 * hash11(id * 8.3 + seed * 2.1)) * width;
  float used = width - gap;
  float u = (x - e0 - 0.5 * gap) / used;
  float pxU = pxAzTurns * slots / used;

  float azf = fract(az);
  float core = smoothstep(0.34, 0.72, pnoise(azf * 6.0, 6.0, seed + district));
  float mid = pnoise(azf * 17.0, 17.0, seed + district * 2.0);
  float r1 = hash11(id * 7.31 + seed * 11.3);
  float tall = step(0.7, hash11(id * 13.9 + seed * 2.7)) * smoothstep(0.2, 0.55, core) * smoothstep(0.32, 0.78, used);
  float nominal = (mix(0.05, 0.24, mid) + 0.32 * core) * (0.3 + 1.3 * pow(max(r1, 1e-6), 1.7))
                + tall * towers * (0.42 + 0.85 * hash11(id * 19.3 + seed * 1.7));
  float H = nominal * scale * uHeight;

  float rA = hash11(id * 17.1 + seed * 4.3);
  float rB = hash11(id * 31.7 + seed * 6.1);
  float rC = hash11(id * 43.3 + seed * 8.9);
  float rD = hash11(id * 59.9 + seed * 2.3);
  float rE = hash11(id * 71.3 + seed * 12.7);
  float rF = hash11(id * 97.1 + seed * 5.3);
  float rK = hash11(id * 5.9 + seed * 13.1);

  float big = step(0.28, nominal);

  // Streets in a district run the same way, so its buildings are turned the
  // same way; a few are not.
  float grid = (pnoise(azf * 5.0, 5.0, seed + 9.0) - 0.5) * 70.0;
  float yaw = hash11(id * 3.7 + seed * 21.0) < 0.15
    ? (hash11(id * 9.9 + seed) - 0.5) * 80.0
    : grid + (rD - 0.5) * 10.0;
  yaw = clamp(yaw, -44.0, 44.0);
  float sn = abs(sin(yaw * DEG));
  float fs = sn / (abs(cos(yaw * DEG)) + sn);
  float sideFrac = fs < 0.07 ? 0.0 : fs;

  // A podium the width of the plot, with a narrower tower standing on it.
  float podium = step(0.5, rB) * big * (0.14 + 0.2 * rC);
  float tw = podium > 0.0 ? 0.44 + 0.38 * rD : 1.0;
  float c = 0.5 + (rE - 0.5) * (1.0 - tw) * 0.9;
  float hwBase = 0.5 * tw;
  float roundTower = (tw > 0.6 && rA >= 0.62 && hash11(id * 6.7 + seed * 17.0) < 0.14) ? 1.0 : 0.0;

  // Setbacks: the tower steps in as it climbs, and the steps are not centred.
  float steps = big > 0.5 ? (rA < 0.35 ? 2.0 : rA < 0.62 ? 1.0 : 0.0) : (rA < 0.12 ? 1.0 : 0.0);
  float hA = 0.0;
  float hwA = hwBase;
  float hB = 0.0;
  float hwB = hwBase;
  float cB = c;
  float hT = H;
  float hwT = hwBase;
  float cT = c;
  if (steps == 1.0) {
    hA = 0.78 * H;
    hwT = hwBase * 0.68;
    cT = c + (rF - 0.5) * (hwA - hwT) * 1.6;
  } else if (steps == 2.0) {
    hA = 0.6 * H;
    hB = 0.83 * H;
    hwB = hwBase * 0.74;
    cB = c + (rF - 0.5) * (hwA - hwB) * 1.6;
    hwT = hwBase * 0.5;
    cT = cB + (rC - 0.5) * (hwB - hwT) * 1.6;
  }

  // Perspective height drop for each tier so rooflines and window rows pitch
  // gently away from the vertical front corner.
  float dropPod = faceDrop(u, yaw, sideFrac, 0.0, H);
  float dropA = faceDrop((u - (c - hwA)) / (2.0 * hwA), yaw, sideFrac, roundTower, H);
  float dropB = faceDrop((u - (cB - hwB)) / (2.0 * hwB), yaw, sideFrac, roundTower, H);
  float uTt = (u - (cT - hwT)) / (2.0 * hwT);
  float dropT = faceDrop(uTt, yaw, sideFrac, roundTower, H);

  // The roof of the top tier: penthouse, twin HVAC units, water tank, wedge,
  // gable, dome, or proportional spire.
  float uTf = rE < 0.5 ? uTt : 1.0 - uTt;
  float ridge = clamp(2.0 * uTt - 1.0, -1.0, 1.0);
  float lift = 0.0;
  float plant = 0.0;
  float twinHvac = 0.0;
  float tank = 0.0;
  float spire = 0.0;
  if (rK < 0.34) {
    if (rD < 0.52) plant = 1.0;
    else if (rD < 0.82 || big > 0.5) twinHvac = 1.0;
    else tank = 1.0;
  } else if (rK < 0.46) {
    lift = -0.10 * H * clamp(uTf, 0.0, 1.0);
  } else if (rK < 0.58) {
    lift = (big > 0.5 ? 0.11 : 0.18) * H * (1.0 - abs(ridge));
  } else if (rK < 0.66) {
    lift = 0.08 * H * sqrt(max(0.0, 1.0 - ridge * ridge));
  } else if (rK < 0.86 && nominal > 0.32) {
    spire = 1.0;
  }
  float mast = step(0.84, rF) * big;

  float spireTop = hT + (0.16 + 0.12 * rC) * H;
  float mastTop = hT + (0.24 + 0.16 * rB) * H;
  float mastU = cT + 0.3 * hwT;

  float cPod = podium > 0.0
    ? boxCover(u, 0.0, 1.0, pxU) * boxCover(elevation + dropPod, -1000.0, podium * H, pxE) : 0.0;
  float cA = hA > 0.0
    ? boxCover(u, c - hwA, c + hwA, pxU) * boxCover(elevation + dropA, -1000.0, hA, pxE) : 0.0;
  float cBt = hB > 0.0
    ? boxCover(u, cB - hwB, cB + hwB, pxU) * boxCover(elevation + dropB, -1000.0, hB, pxE) : 0.0;
  float insideT = boxCover(u, cT - hwT, cT + hwT, pxU);
  float cTop = insideT * clamp((hT + lift - (elevation + dropT)) / pxE + 0.5, 0.0, 1.0);

  float pxUT = pxU / (2.0 * hwT);
  float cPlant = plant * boxCover(uTt, 0.28, 0.64, pxUT)
               * boxCover(elevation + dropT, -1000.0, hT + 0.055 * H, pxE);
  float cHvac = twinHvac
              * max(boxCover(uTt, 0.18, 0.34, pxUT), boxCover(uTt, 0.58, 0.74, pxUT))
              * boxCover(elevation + dropT, -1000.0, hT + 0.036 * H, pxE);
  float cTank = tank * boxCover(uTt, 0.60, 0.74, pxUT)
              * boxCover(elevation + dropT, hT + 0.014 * H, hT + 0.068 * H, pxE);
  float cTankLegs = tank
                  * max(boxCover(uTt, 0.61, 0.635, pxUT), boxCover(uTt, 0.705, 0.73, pxUT))
                  * boxCover(elevation + dropT, hT - 0.005 * H, hT + 0.02 * H, pxE);
  float cRoof = max(cPlant, max(cHvac, max(cTank, cTankLegs)));

  float cSpire = spire * boxCover(u, cT - 0.022, cT + 0.022, pxU)
               * boxCover(elevation, -1000.0, spireTop, pxE);
  float cMast = mast * boxCover(u, mastU - 0.012, mastU + 0.012, pxU)
              * boxCover(elevation, -1000.0, mastTop, pxE);

  float body = max(max(cPod, cA), max(cBt, max(cTop, cRoof)));
  b.body = body;
  b.cover = max(body, max(cSpire, cMast));

  // Which tier this pixel is in decides the width its faces are measured across.
  float ctr = 0.5;
  float hw = 0.5;
  float drop = dropT;
  if (cTop > 0.5 || cRoof > 0.5) { ctr = cT; hw = hwT; drop = dropT; }
  else if (cBt > 0.5) { ctr = cB; hw = hwB; drop = dropB; }
  else if (cA > 0.5) { ctr = c; hw = hwA; drop = dropA; }
  else if (cPod > 0.5) { ctr = 0.5; hw = 0.5; drop = dropPod; }
  else { ctr = cT; hw = hwT; drop = dropT; }

  b.u = u;
  b.pxU = pxU;
  b.ut = (u - (ctr - hw)) / (2.0 * hw);
  b.pxUt = pxU / (2.0 * hw);
  b.elev = elevation + drop;

  b.top = max(hT + max(lift, 0.0) + max(plant, tank) * 0.06 * H, max(spire * spireTop, mast * mastTop));
  b.height = H;
  b.floorDeg = scale * uHeight / (28.0 + 18.0 * hash11(id * 13.1 + seed));
  b.id = id;
  b.tone = 0.78 + 0.5 * hash11(id * 37.0 + seed * 3.1);
  b.tall = tall;

  float m = hash11(id * 83.1 + seed * 15.3);
  b.material = big > 0.5
    ? (m < 0.55 ? 0.0 : m < 0.85 ? 1.0 : 3.0)
    : (m < 0.2 ? 0.0 : m < 0.6 ? 1.0 : m < 0.9 ? 2.0 : 3.0);

  b.yaw = yaw;
  b.sideFrac = sideFrac;
  b.round = roundTower;
  b.cols = max(2.0, floor((4.0 + 7.0 * hash11(id * 29.0 + seed * 3.0)) * 2.0 * hw * used + 0.5));

  b.beacon = (spire > 0.5 || mast > 0.5) && tall > 0.5 ? 1.0 : 0.0;
  b.beaconU = mast > 0.5 ? mastU : cT;
  b.flood = (tall > 0.5 && hash11(id * 11.9 + seed * 7.0) < 0.45) ? 1.0 : 0.0;
  if (b.beacon > 0.5) b.top = max(b.top, mast > 0.5 ? mastTop : spireTop);
  return b;
}

// What a building looks like in the sky's light and its own: the facade of one
// face, its windows and its floors, then the air in front of it.
vec3 cityShade(Building b, float layer, float elevation, float azimuth, float lights,
               float seed, float pxE, float haze, bool isReflection) {
  // Which face this pixel is on, and which way that face points.
  float yawDeg = b.yaw;
  float uf = b.ut;
  float faceW = 1.0;
  float pxUf = b.pxUt;
  float cornerDist = 1.0;
  if (b.round > 0.5) {
    float a = clamp(2.0 * b.ut - 1.0, -0.98, 0.98);
    yawDeg = asin(a) / DEG;
    uf = asin(a) / 3.14159 + 0.5;
    pxUf = b.pxUt * 2.0 / (3.14159 * sqrt(1.0 - a * a));
  } else if (b.sideFrac > 0.0) {
    float s = b.sideFrac;
    bool left = b.yaw > 0.0;
    bool inSide = left ? b.ut < s : b.ut > 1.0 - s;
    float corner = left ? s : 1.0 - s;
    cornerDist = abs(b.ut - corner);
    if (inSide) {
      faceW = s;
      yawDeg = b.yaw + (left ? -90.0 : 90.0);
      uf = left ? b.ut / s : (b.ut - (1.0 - s)) / s;
    } else {
      faceW = 1.0 - s;
      uf = left ? (b.ut - s) / (1.0 - s) : b.ut / (1.0 - s);
    }
    pxUf = b.pxUt / faceW;
  }

  // The light on it: the sky from every side, the sun if the face is turned
  // towards it, and faint moonlight on clear nights.
  float facing = -cos((uSunAzimuth - azimuth - yawDeg) * DEG);
  float sunOn = max(facing, 0.0) * max(cos(uSunAltitude * DEG), 0.0)
              * smoothstep(-2.0, 2.0, uSunAltitude);
  float moonFacing = -cos((uMoonAzimuth - azimuth - yawDeg) * DEG);
  vec3 moonWall = uMoonColour * (0.45 + 1.1 * max(moonFacing, 0.0)) * smoothstep(-1.0, 4.0, uMoonAltitude);
  vec3 incoming = uAmbient * 0.85 + uSunColour * (0.14 * sunOn) + moonWall;

  float fromSun = abs(wrap180(azimuth - uSunAzimuth)) / 180.0;
  float glowNear = smoothstep(0.35, 0.0, fromSun);
  vec3 air = 0.6 * mix(uHazeAway, uHazeToSun, glowNear * glowNear);
  float el = b.elev;
  float up = clamp(el / max(b.top, 1e-4), 0.0, 1.0);

  // Corner, alley, and cornice ambient occlusion so adjacent volumes separate.
  float edgeAO = mix(0.74, 1.0, smoothstep(0.0, 0.11, min(uf, 1.0 - uf)));
  float creaseAO = b.sideFrac > 0.0 ? mix(0.8, 1.0, smoothstep(0.0, 0.08, cornerDist)) : 1.0;
  float baseAO = mix(0.75, 1.0, smoothstep(0.0, b.floorDeg * 2.0, elevation));
  float ao = edgeAO * creaseAO * baseAO;

  // The window grid: columns across the face, storeys up the building.
  float cols = max(1.0, floor(b.cols * faceW + 0.5));
  bool isLobby = elevation >= 0.0 && elevation < b.floorDeg * 2.1 && b.height > b.floorDeg * 4.0;
  float floorY = isLobby ? elevation / (b.floorDeg * 2.1) : el / b.floorDeg;
  vec2 grid = vec2(uf * cols, floorY);
  vec2 index = floor(grid);
  vec2 cell = fract(grid);
  vec2 pix = clamp(vec2(pxUf * cols, pxE / (isLobby ? b.floorDeg * 2.1 : b.floorDeg)), vec2(0.0), vec2(0.5));

  // Mechanical floor every ~11-17 stories on tall towers, plus parapet top trim.
  float mechPeriod = 11.0 + floor(hash11(b.id * 23.0 + seed) * 7.0);
  bool isMech = !isLobby && b.tall > 0.5 && index.y >= 4.0 && mod(index.y, mechPeriod) < 1.0
              && el < b.height - b.floorDeg * 2.5;
  bool isParapet = el > b.height - b.floorDeg * 0.65 && el <= b.height + b.floorDeg * 0.4;

  // The window, as a share of its cell, by material (lobbies are tall glass).
  vec2 wx = vec2(0.22, 0.78);
  vec2 wy = vec2(0.2, 0.78);
  if (isLobby) { wx = vec2(0.08, 0.92); wy = vec2(0.06, 0.88); }
  else if (b.material < 0.5) { wx = vec2(0.04, 0.96); wy = vec2(0.15, 0.82); }
  else if (b.material > 2.5) { wx = vec2(0.06, 0.94); wy = vec2(0.12, 0.85); }

  float inWin = (isMech || isParapet)
    ? 0.0
    : boxCover(cell.x, wx.x, wx.y, pix.x) * boxCover(cell.y, wy.x, wy.y, pix.y);
  float average = (isMech || isParapet) ? 0.0 : (wx.y - wx.x) * (wy.y - wy.x);
  float resolved = 1.0 - smoothstep(0.35, 0.9, max(pix.x, pix.y));
  float win = mix(average, inWin, resolved);

  // Each window is a little different: blinds, a light behind it, slight pane tilt.
  float vary = hash11(b.id * 101.0 + index.x * 17.0 + index.y * 3.7 + seed * 29.0);
  float lum = mix(1.0, 0.82 + 0.4 * vary, resolved);
  float band = hash11(b.id * 7.0 + floor(index.y / 7.0) * 13.0 + seed);
  lum *= mix(1.0, 0.9 + 0.2 * band, 0.8);

  // Glass reflects the sky gradient with per-pane tilt shimmer (computed from
  // the horizon air and sky ambient so the 4-layer loop needs no 3D texture fetch).
  float paneJitAz = mix(0.0, (hash11(b.id * 53.0 + index.x * 13.0 + index.y * 7.1 + seed) - 0.5) * 6.0, resolved);
  float paneJitEl = mix(0.0, (hash11(b.id * 89.0 + index.x * 19.0 + index.y * 11.3 + seed) - 0.5) * 0.35, resolved);
  vec3 skyGrad = mix(air * 1.15, uAmbient * 1.25 + air * 0.35, clamp(up + paneJitEl, 0.0, 1.0));
  vec3 reflected = skyGrad * mix(1.05, 0.72, up);

  vec3 albedo;
  vec3 windowRad;
  if (b.material < 0.5) {
    float t = hash11(b.id * 61.0 + seed);
    vec3 tint = t < 0.35 ? vec3(0.5, 0.74, 0.9)
              : t < 0.6 ? vec3(0.5, 0.8, 0.74)
              : t < 0.85 ? vec3(0.7, 0.72, 0.74)
              : vec3(0.85, 0.7, 0.52);
    albedo = 0.085 * tint;
    windowRad = reflected * tint * 0.34 * lum + albedo * incoming * 0.45;

    // The sun in the glass: a face turned to throw it back at the viewer
    // flashes, and only when the sun is as low as the part of the face being
    // looked at, which is why it is a sunrise and sunset thing.
    float away = wrap180(uSunAzimuth - (azimuth + 180.0 + 2.0 * yawDeg + paneJitAz * 0.5));
    float glintEl = (uSunAltitude - elevation) / 7.0;
    float glint = exp(-away * away / 40.0) * exp(-(glintEl * glintEl));
    windowRad += uSunColour * 0.24 * glint * smoothstep(-1.0, 2.0, uSunAltitude);
  } else if (b.material < 1.5) {
    float t = hash11(b.id * 61.0 + seed);
    albedo = (t < 0.5 ? vec3(0.36, 0.34, 0.31) : vec3(0.3, 0.31, 0.33)) * b.tone;
    windowRad = reflected * 0.14 * lum + albedo * incoming * 0.1;
  } else if (b.material < 2.5) {
    albedo = vec3(0.2, 0.125, 0.1) * b.tone;
    windowRad = reflected * 0.11 * lum + albedo * incoming * 0.1;
  } else {
    albedo = vec3(0.035, 0.04, 0.05);
    windowRad = reflected * 0.24 * lum + albedo * incoming * 0.28;
  }

  vec3 wallTint = isMech ? vec3(0.58) : isParapet ? vec3(0.72) : vec3(1.0);
  vec3 wall = albedo * wallTint * incoming * mix(0.88, 1.12, up) * ao;
  vec3 body = mix(wall, windowRad * mix(0.85, 1.0, ao), win);

  // Subtle sun-grazing silhouette rim so backlit towers separate at sunrise/sunset.
  float rimSide = smoothstep(0.12, 0.0, min(b.ut, 1.0 - b.ut));
  float sunGrazing = smoothstep(-2.0, 3.0, uSunAltitude) * (1.0 - sunOn) * glowNear;
  body += uSunColour * 0.045 * rimSide * sunGrazing * (1.0 - haze);

  // Air in front of the farther rows, thicker at the foot.
  body = mix(body, air, haze * mix(1.0, 0.6, up));

  // Lights shine through the haze rather than being dulled by it.
  vec3 lit = vec3(0.0);
  if (lights > 0.0) {
    float character = hash11(b.id * 57.0 + seed * 13.0);
    float busy = character < 0.06 ? 0.0 : mix(0.2, 1.0, hash11(b.id * 29.0 + seed * 3.0));
    float floorKey = hash11(b.id * 131.0 + index.y * 7.9 + seed * 17.0);
    float key = mix(vary, floorKey, 0.6);
    float on = (isMech || isParapet) ? 0.0 : isLobby ? step(vary, lights * 0.72) : step(key, lights * busy * 0.5);

    float tone = hash11(b.id * 41.0 + index.x * 11.3 + index.y * 5.7 + seed * 31.0);
    float level = mix(0.45, 1.0, hash11(index.x * 3.3 + index.y * 9.1 + b.id * 67.0));
    vec3 lamp = vec3(2.0e-4, 1.45e-4, 0.78e-4);
    vec3 office = vec3(1.75e-4, 1.6e-4, 1.2e-4);
    vec3 cool = vec3(1.3e-4, 1.5e-4, 1.8e-4);
    vec3 screen = vec3(0.7e-4, 1.0e-4, 2.1e-4);
    vec3 colour = isLobby ? lamp * 0.9 : (tone < 0.55 ? lamp : tone < 0.8 ? office : tone < 0.95 ? cool : screen);

    // A rounded room with a soft glow past its edge (stretched vertically in
    // water reflections to read as shimmering vertical streaks).
    vec2 outside = max(abs(cell - 0.5) - vec2(0.3), 0.0);
    float room = max(
      1.0 - smoothstep(0.0, 1.0, length(outside / max(pix, vec2(1e-3)))),
      0.24 * exp(-dot(outside, outside) * (isReflection ? 22.0 : 60.0))
    );
    float avg = (isMech || isParapet) ? 0.0 : lights * busy * 0.2;
    float shown = mix(avg, on * room, resolved);
    lit = colour * level * shown * lights;

    // Street-canyon sodium warmth rising up the lower stories, and floodlit crowns.
    float foot = exp(-max(elevation, 0.0) / max(b.floorDeg * 7.5, 1e-4));
    lit += vec3(1.0, 0.62, 0.32) * 5.2e-6 * foot * lights * (1.0 - haze);
    float crown = smoothstep(b.top - b.height * 0.24, b.top, elevation);
    lit += b.flood * vec3(1.0, 0.88, 0.68) * 5.5e-5 * crown * lights * (1.0 - haze);

    lit *= b.body > 0.0 ? 1.0 : 0.0;
    lit *= layer < 0.5 ? 0.35 : layer < 1.5 ? 0.5 : layer < 2.5 ? 0.65 : 1.0;
  }
  return body + lit;
}

// The red light on the tallest masts, which is what an aircraft sees of a city.
vec3 cityBeacon(Building b, float elevation, float pxE, float lights) {
  if (b.beacon < 0.5 || lights <= 0.0) return vec3(0.0);
  float dx = (b.u - b.beaconU) / max(b.pxU, 1e-6);
  float dy = (elevation - b.top) / pxE;
  return vec3(2.6e-4, 0.2e-4, 0.12e-4) * exp(-(dx * dx + dy * dy) / 1.5) * min(lights * 2.0, 1.0);
}

// Evaluate the multi-row city silhouette at a given azimuth and positive elevation.
// Only called from one site in main() so drivers do not inline the loop twice.
vec4 evalCity(float az, float elevation, float azimuth, float pxAzTurns, float pxElev,
              float lights, bool isReflection) {
  vec3 colour = vec3(0.0);
  float opacity = 0.0;

  for (int layer = 0; layer < 4; layer++) {
    if (isReflection && (layer == 0 || layer == 2)) continue;
    float l = float(layer);
    float slots = layer == 0 ? 155.0 : layer == 1 ? 105.0 : layer == 2 ? 190.0 : 72.0;
    float scale = layer == 0 ? 1.05 : layer == 1 ? 0.78 : layer == 2 ? 0.34 : 1.15;
    float towers = layer == 2 ? 0.15 : layer == 3 ? 0.65 : 1.0;
    float haze = layer == 0 ? 0.52 : layer == 1 ? 0.26 : layer == 2 ? 0.12 : 0.0;
    float crowd = layer == 0 ? 0.32 : layer == 1 ? 0.45 : layer == 2 ? 0.65 : 0.56;
    float seed = uSeed + l * 41.0;

    Building b = cityBuilding(az, elevation, seed, slots, scale, 3.0 + l * 0.8, crowd, towers, pxAzTurns, pxElev);
    b.cover *= boxCover(elevation, 0.0, 1000.0, pxElev);

    if (b.cover > 0.0) {
      vec3 shaded = cityShade(b, l, elevation, azimuth, lights, seed, pxElev, haze, isReflection);
      colour = colour * (1.0 - b.cover) + shaded * b.cover;
      opacity = 1.0 - (1.0 - opacity) * (1.0 - b.cover);
    }

    if (layer > 0) colour += cityBeacon(b, elevation, pxElev, lights) * (isReflection ? 0.45 : 1.0);
  }

  return vec4(colour, opacity);
}

// Analytic gradient of 2D value noise, for single-pass water normals.
vec2 noise2Grad(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  float k1 = b - a;
  float k2 = c - a;
  float k4 = a - b - c + d;
  return du * vec2(k1 + k4 * u.y, k2 + k4 * u.x);
}

// Rippled wave slope on a planar water surface, built from isotropic periodic
// world coordinates (cos/sin azimuth) so ripples foreshorten naturally at any
// compass bearing and never show radial spokes or a north seam.
vec2 waterWave(vec2 wPos, float dist) {
  float atten = min(0.85, 0.4 + 1.5 / (1.0 + dist * 0.02));
  vec2 g1 = noise2Grad(wPos * 8.5) * 0.95;
  vec2 g2 = noise2Grad(wPos * 21.0 + vec2(7.3, 2.1)) * 0.7;
  return (0.6 * g1 + 0.4 * g2) * atten;
}

// Specular sun/moon glitter path across rippled water facets.
vec3 waterGlint(vec3 reflDir, float bodyAlt, float bodyAz, vec3 bodyColour, float spread) {
  if (bodyAlt < -1.5) return vec3(0.0);
  float cb = cos(bodyAlt * RADIANS);
  vec3 toBody = vec3(cb * sin(bodyAz * RADIANS), sin(bodyAlt * RADIANS), cb * cos(bodyAz * RADIANS));
  float d = clamp(dot(reflDir, toBody), 1e-6, 1.0);
  float tight = pow(d, spread);
  float broad = pow(d, spread * 0.14) * 0.12;
  return bodyColour * (tight * 0.45 + broad) * smoothstep(-1.5, 2.0, bodyAlt);
}

// Three periodic mountain ranges with 2.5D polar spur/couloir normal shading,
// snowfields, timberline foliage, valley mist, and directional sun/moon lighting.
// Only called from one site in main() so SwiftShader never compiles duplicates.
vec4 evalMountains(float az, float elevation, float azimuth, float pxElev, bool isReflection) {
  vec3 colour = vec3(0.0);
  float opacity = 0.0;

  float azR = azimuth * RADIANS;
  vec3 toH = vec3(sin(azR), 0.0, cos(azR));
  vec3 right = vec3(cos(azR), 0.0, -sin(azR));

  float sunAzR = uSunAzimuth * RADIANS;
  float sunAlR = uSunAltitude * RADIANS;
  vec3 sunDir = vec3(cos(sunAlR) * sin(sunAzR), sin(sunAlR), cos(sunAlR) * cos(sunAzR));

  float mAzR = uMoonAzimuth * RADIANS;
  float mAlR = uMoonAltitude * RADIANS;
  vec3 mDir = vec3(cos(mAlR) * sin(mAzR), sin(mAlR), cos(mAlR) * cos(mAzR));

  float fromSun = abs(wrap180(azimuth - uSunAzimuth)) / 180.0;
  vec3 air = mix(uHazeAway, uHazeToSun, pow(clamp(1.0 - fromSun, 1e-6, 1.0), 1.35));

  for (int layer = 2; layer >= 0; layer--) {
    float l = float(layer);
    float per = layer == 2 ? 16.0 : layer == 1 ? 11.0 : 7.0;
    float seed = uSeed + l * 19.3;
    int oct = isReflection ? 3 : (layer == 0 ? 4 : 5);
    vec2 r = periodicRidges(az, per, seed, oct);

    float h = layer == 0
      ? 0.44 + 0.56 * pow(max(r.x, 1e-6), 1.35)
      : layer == 1
        ? 0.18 + 0.80 * pow(max(r.x, 1e-6), 1.55)
        : 0.04 + 0.65 * pow(max(r.x, 1e-6), 1.72);
    float top = h * uHeight;
    float cover = boxCover(elevation, -1000.0, top, pxElev);
    if (cover <= 0.0) continue;

    float drop = clamp((top - elevation) / max(uHeight, 0.2), 0.0, 1.2);
    float elevFrac = clamp(elevation / max(uHeight, 0.2), 0.0, 1.2);

    // Sample eroded spurs and couloirs in periodic polar circle coordinates so
    // ridges fan outward down the flank without vertical seams or north tears.
    vec2 radPos = toH.xz * (per * 0.42) * (1.0 - drop * 0.24) + vec2(l * 3.7, fract(uSeed * 0.13) * 11.0);
    vec2 spurG = noise2Grad(radPos);
    vec2 cragG = noise2Grad(radPos * 2.5 + vec2(7.3, 4.1));
    float rockVar = noise2Val(radPos * 3.2 + vec2(2.9, 5.7));
    float snowMaskNoise = noise2Val(radPos * 1.4 + vec2(9.1, 3.4));

    vec2 totG = spurG * 0.65 + cragG * 0.35;
    float crestMix = exp(-drop * 3.2);
    float nx = clamp(r.y * 0.65 * crestMix + dot(totG, right.xz) * 0.58, -1.6, 1.6);
    float ny = 0.56 + 0.24 * (1.0 - smoothstep(0.0, 1.3, abs(nx)));
    float nz = 0.68 + dot(totG, toH.xz) * 0.22;
    vec3 N = normalize(right * nx + vec3(0.0, ny, 0.0) - toH * max(nz, 0.35));

    float ndotl = max(dot(N, sunDir), 0.0) * smoothstep(-2.0, 2.5, uSunAltitude);
    float sunRimCos = max(dot(toH, sunDir), 0.0);
    float behindSun = sunRimCos * sunRimCos * sunRimCos * smoothstep(-3.0, 12.0, uSunAltitude);
    float rim = exp(-max(top - elevation, 0.0) / max(pxElev * 2.5, 0.04)) * behindSun * 0.45;
    float mNdotl = max(dot(N, mDir), 0.0) * smoothstep(-1.0, 4.0, uMoonAltitude);

    float snowThresh = layer == 2 ? 0.68 : layer == 1 ? 0.45 : 0.42;
    float snowField = smoothstep(snowThresh, snowThresh + 0.22, elevFrac + (snowMaskNoise - 0.5) * 0.18);
    float ledgeMask = smoothstep(0.32, 0.60, N.y + (0.5 - rockVar) * 0.18);
    float snow = snowField * ledgeMask;

    float forest = (layer == 2 ? 1.0 : layer == 1 ? 0.55 : 0.0)
                 * smoothstep(0.48, 0.14, elevFrac + (rockVar - 0.5) * 0.14);
    float grain = 0.82 + 0.36 * rockVar;
    vec3 rockAlb = mix(vec3(0.13, 0.125, 0.14), vec3(0.23, 0.21, 0.19), snowMaskNoise) * grain;
    vec3 timberAlb = vec3(0.036, 0.060, 0.030) * grain;
    vec3 snowAlb = vec3(0.72, 0.77, 0.85);
    vec3 albedo = mix(mix(rockAlb, timberAlb, forest), snowAlb, snow);

    vec3 skyUp = uAmbient * mix(0.18, 0.32, N.y);
    vec3 sunLit = uSunColour * (0.20 * ndotl + rim);
    vec3 moonLit = uMoonColour * (0.02 + 0.20 * mNdotl);
    vec3 lit = albedo * (skyUp + sunLit + moonLit);

    float hazeAmt = layer == 0 ? 0.46 : layer == 1 ? 0.22 : 0.04;
    float valleyMist = (layer == 0 ? 0.20 : layer == 1 ? 0.14 : 0.05)
                     * exp(-max(elevation, 0.0) / max(uHeight * 0.24, 0.25));
    float mixHaze = clamp(hazeAmt + valleyMist * (1.0 - hazeAmt), 0.0, 0.78);
    vec3 layerCol = mix(lit, air * 0.72, mixHaze);

    float w = cover * (1.0 - opacity);
    colour += layerCol * w;
    opacity += w;
    if (opacity >= 0.998) break;
  }

  return vec4(colour, opacity);
}

// Multi-layer overlapping organic treeline combining dense ragged conifers,
// multi-lobed broadleaf crowns, continuous brush undergrowth, and rim glow.
vec4 evalTrees(float az, float elevation, float azimuth, float pxAzTurns, float pxElev) {
  vec3 colour = vec3(0.0);
  float opacity = 0.0;

  float fromSun = abs(wrap180(azimuth - uSunAzimuth)) / 180.0;
  vec3 air = mix(uHazeAway, uHazeToSun, pow(clamp(1.0 - fromSun, 1e-6, 1.0), 1.35));
  float sunSide = sin((uSunAzimuth - azimuth) * RADIANS);
  float fromViewer = -cos((uSunAzimuth - azimuth) * RADIANS) * cos(uSunAltitude * RADIANS);
  float sunUp = smoothstep(-1.5, 4.0, uSunAltitude);
  float moonUp = smoothstep(-1.0, 4.0, uMoonAltitude);
  float backSunCos = max(cos((azimuth - uSunAzimuth) * RADIANS), 0.0);
  float backGlow = backSunCos * backSunCos * backSunCos * smoothstep(-3.0, 14.0, uSunAltitude);

  // Continuous global shrub/brush base under both tree belts (zero cell cuts).
  float brushTex = 0.72 + 0.56 * pnoise(az * 360.0 + elevation * 8.0, 360.0, uSeed + 9.3);

  for (int layer = 1; layer >= 0; layer--) {
    float l = float(layer);
    float slots = layer == 1 ? 128.0 : 185.0;
    float scale = layer == 1 ? 1.0 : 0.88;
    float hazeAmt = layer == 1 ? 0.04 : 0.36;
    float seed = uSeed + l * 31.7 + 5.0;

    float underTop = (0.26 + 0.16 * pnoise(az * 68.0, 68.0, seed + 1.9)
                    + 0.08 * pnoise(az * 210.0, 210.0, seed + 4.3)) * scale * uHeight;
    float underCov = boxCover(elevation, -1000.0, underTop, pxElev);

    float x = az * slots;
    float baseI = floor(x);
    float treeCov = 0.0;
    float bestLit = 0.35;
    float bestRelH = clamp(elevation / max(underTop, 0.1), 0.0, 1.0);
    float bestEdge = 0.0;
    float bestWarm = 0.5;
    float bestType = 0.0;
    float bestTop = 0.0;

    // Check adjacent jittered slots so neighboring crowns naturally overlap.
    for (int k = -1; k <= 1; k++) {
      float j = baseI + float(k);
      float id = mod(j, slots);

      float ctr = j + 0.5 + (hash11(id * 5.13 + seed * 3.7) - 0.5) * 0.7;
      float H = (0.36 + 0.64 * pow(max(hash11(id * 17.3 + seed), 1e-6), 0.72)) * scale * uHeight;
      if (elevation > H * 1.12 + pxElev) continue;

      float rType = hash11(id * 11.7 + seed * 4.3);
      float dxSlots = x - ctr;
      float pxSlots = pxAzTurns * slots;
      float halfSlot = (rType < 0.60 ? 0.66 : 0.88) * (0.78 + 0.44 * hash11(id * 21.1 + seed));
      if (abs(dxSlots) > halfSlot * 1.45 + pxSlots) continue;

      float v = clamp(elevation / max(H, 1e-4), 0.0, 1.2);
      float cov = 0.0;
      float edgeP = 0.0;
      float dxNorm = clamp(dxSlots / halfSlot, -1.5, 1.5);

      if (rType < 0.60) {
        // Bushy asymmetric spruce/pine silhouette broken by ragged needle clusters.
        float foliageJit = (pnoise(az * 420.0 + v * 19.0, 420.0, seed + id * 0.17) - 0.5) * 0.34
                         + (pnoise(az * 180.0 - v * 11.0, 180.0, seed) - 0.5) * 0.18;
        float whorls = 5.0 + floor(hash11(id * 41.3 + seed) * 4.0);
        float phase = fract(v * whorls);
        float bough = 0.72 + 0.32 * min(phase / 0.22, 1.0) * (1.0 - 0.72 * phase);
        float halfW = (pow(max(1.0 - v, 1e-6), 0.88) * bough + foliageJit * (0.35 + 0.65 * (1.0 - v)))
                    * smoothstep(0.0, 0.05, 1.0 - v);
        halfW = max(halfW, 0.02);
        float distIn = (halfW - abs(dxNorm)) * halfSlot;
        cov = clamp(distIn / max(pxSlots, 1e-5) + 0.5, 0.0, 1.0) * boxCover(elevation, -1000.0, H, pxElev);
        edgeP = 1.0 - clamp(distIn / max(halfW * halfSlot, 0.08), 0.0, 1.0);
      } else {
        // Asymmetric billowy deciduous foliage clusters.
        float asym = (hash11(id * 33.7 + seed) - 0.5) * 0.35;
        float lob = 1.0
                  + 0.24 * (pnoise(az * 340.0 + v * 14.0, 340.0, seed) - 0.5)
                  + 0.14 * sin((dxNorm - asym) * 7.5 + id * 3.1)
                  + 0.10 * cos((v - 0.56) * 9.0 + id * 7.3);
        vec2 q = vec2((dxNorm - asym * 0.4) / 0.88, (v - 0.54) / 0.44);
        float dLeaf = length(q) - lob;
        float pxQ = max(length(vec2(pxSlots / (halfSlot * 0.88), (pxElev / max(H, 1e-4)) / 0.44)), 1e-4);
        cov = clamp(-dLeaf / pxQ + 0.5, 0.0, 1.0) * boxCover(elevation, -1000.0, H * 1.10, pxElev);
        edgeP = 1.0 - clamp(-dLeaf, 0.0, 1.0);
      }

      // Take whichever overlapping crown rises tallest or strongest here.
      if (cov > 0.0 && (cov > treeCov || (cov > 0.5 && H > bestTop))) {
        treeCov = max(treeCov, cov);
        bestTop = H;
        bestLit = clamp(
          0.30 + 0.65 * (dxNorm * sunSide * 0.8 + max(fromViewer, 0.0) * 0.45 + 0.3 * sin(uSunAltitude * RADIANS)),
          0.0,
          1.0
        ) * sunUp;
        bestRelH = clamp(elevation / max(H, 1e-4), 0.0, 1.0);
        bestEdge = edgeP;
        bestWarm = hash11(id * 67.3 + seed);
        bestType = rType;
      }
    }

    float cover = max(treeCov, underCov);
    if (cover <= 0.0) continue;

    bool hasTree = treeCov > underCov * 0.5;
    float clump = 0.66 + 0.68 * pnoise(az * 460.0 + bestRelH * 16.0, 460.0, seed + 5.1);

    vec3 canopyAlb = bestType < 0.60
      ? mix(vec3(0.018, 0.038, 0.017), vec3(0.028, 0.048, 0.022), bestWarm)
      : mix(vec3(0.028, 0.048, 0.018), vec3(0.044, 0.056, 0.020), bestWarm);
    vec3 brushAlb = vec3(0.020, 0.036, 0.017) * brushTex;
    vec3 albedo = hasTree ? canopyAlb * clump : brushAlb;

    float litFactor = hasTree ? bestLit : clamp(0.28 + 0.4 * max(fromViewer, 0.0), 0.0, 1.0) * sunUp;
    float upFactor = hasTree ? bestRelH : 0.25;

    vec3 lit = albedo * (
      uAmbient * (0.34 + 0.38 * upFactor)
      + uSunColour * 0.11 * litFactor * (0.45 + 0.65 * upFactor)
      + uMoonColour * (0.02 + 0.14 * moonUp)
    );
    if (hasTree) {
      lit += uSunColour * vec3(0.06, 0.075, 0.022) * backGlow * smoothstep(0.25, 0.85, bestRelH) * smoothstep(0.35, 0.95, bestEdge);
    }

    float mist = (layer == 0 ? 0.14 : 0.06) * exp(-max(elevation, 0.0) / max(uHeight * 0.22, 0.2));
    vec3 layerCol = mix(lit, air * 0.65, clamp(hazeAmt + mist * (1.0 - hazeAmt), 0.0, 0.82));

    float w = cover * (1.0 - opacity);
    colour += layerCol * w;
    opacity += w;
    if (opacity >= 0.998) break;
  }

  return vec4(colour, opacity);
}

// Rolling mossy meadow and ground mist extending downward below a treeline.
vec3 evalMeadow(float azimuth, float elevation) {
  float groundY = max(-elevation, 0.015);
  float dist = min(1.0 / max(groundY * RADIANS, 0.004), 220.0);
  float azR = azimuth * RADIANS;
  vec2 dirXZ = vec2(cos(azR), sin(azR));
  vec2 wPos = dirXZ * dist * 0.08;

  float swell = noise2Val(wPos * 1.4 + vec2(uSeed * 3.1, 1.7));
  float tufts = noise2Val(wPos * 9.5 + vec2(7.3, uSeed * 5.2));
  float fine = noise2Val(wPos * 28.0);
  float patchTex = 0.55 * tufts + 0.45 * fine;

  vec3 albedo = mix(vec3(0.025, 0.044, 0.020), vec3(0.062, 0.086, 0.030), patchTex);
  float sunUp = smoothstep(-1.5, 4.0, uSunAltitude);
  float moonUp = smoothstep(-1.0, 4.0, uMoonAltitude);
  float slopeSun = (0.42 + 0.58 * swell) * max(sin(uSunAltitude * RADIANS) * 0.8 + 0.2, 0.0);

  vec3 lit = albedo * (
    uAmbient * (0.40 + 0.25 * swell)
    + uSunColour * 0.14 * sunUp * slopeSun
    + uMoonColour * (0.02 + 0.16 * moonUp)
  );

  float shoreAO = mix(0.45, 1.0, smoothstep(0.0, -0.45, elevation));
  lit *= shoreAO;

  float fromSun = abs(wrap180(azimuth - uSunAzimuth)) / 180.0;
  vec3 air = mix(uHazeAway, uHazeToSun, pow(clamp(1.0 - fromSun, 1e-6, 1.0), 1.35));
  float mist = 0.07 * exp(-groundY / 0.9);
  return mix(lit, air * 0.55, mist);
}

void main() {
  vec2 inWindow = gl_FragCoord.xy / uResolution;
  vec2 inSpan = (uCrop.xy + vec2(inWindow.x, 1.0 - inWindow.y) * uCrop.zw) / uSpan;

  float azimuth = uBearing + (inSpan.x - 0.5) * uFieldOfView;
  float elevation = (uHorizon - inSpan.y) * uDegreesPerSpanY;

  // Azimuth in turns, so the profile is continuous all the way round and a
  // span that wraps past north does not meet a seam.
  float az = azimuth / 360.0;

  // The size of a pixel, taken before anything diverges, and used to give
  // every edge a pixel's width of softness.
  float pxAzTurns = fwidth(azimuth) / 360.0;
  float pxElev = max(fwidth(elevation), 1e-5);

  if (uStyle == 4) {
    if (elevation > uHeight + pxElev) {
      outColour = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }
    float sunUp = smoothstep(-1.5, 4.0, uSunAltitude);
    float moonUp = smoothstep(-1.0, 4.0, uMoonAltitude);
    vec3 direct = uAmbient * 0.65
                + uSunColour * 0.16 * max(sin(uSunAltitude * RADIANS), 0.12) * sunUp
                + uMoonColour * 0.20 * moonUp;
    float fromSun = abs(wrap180(azimuth - uSunAzimuth)) / 180.0;
    vec3 air = mix(uHazeAway, uHazeToSun, pow(clamp(1.0 - fromSun, 1e-6, 1.0), 1.35));

    if (elevation < -0.14) {
      float waterY = max(-(elevation + 0.14), 0.015);
      float dist = 1.0 / max(waterY * RADIANS, 0.0025);
      float azRad = azimuth * RADIANS;
      vec2 dirXZ = vec2(cos(azRad), sin(azRad));
      vec2 acrossXZ = vec2(-dirXZ.y, dirXZ.x);
      vec2 grad = waterWave(dirXZ * dist * 0.22, dist);
      vec2 wave = vec2(dot(grad, acrossXZ), dot(grad, dirXZ));
      float reflElev = max(0.06, waterY + wave.y * 0.55);
      float reflAzimuth = azimuth + wave.x * 0.38;
      float reflV = clamp(1.0 - reflElev / max(uHeight, 0.01), 0.0, 1.0);
      vec4 texR = reflElev <= uHeight
        ? texture(uCustomHorizon, vec2(reflAzimuth / 360.0, reflV))
        : vec4(0.0);

      vec3 rLin = pow(max(texR.rgb, vec3(1e-5)), vec3(2.2));
      vec3 silR = mix(
        rLin * 0.42 * direct,
        air * 0.62,
        mix(0.06, 0.22, clamp(reflElev / max(uHeight, 0.2), 0.0, 1.0))
      );
      if (uLights > 0.0) {
        float rWarm = smoothstep(0.45, 0.85, rLin.r) * smoothstep(0.04, 0.38, rLin.r - rLin.b * 0.85);
        float rBright = smoothstep(0.75, 0.96, dot(rLin, vec3(0.2126, 0.7152, 0.0722)));
        silR += vec3(1.6e-4, 1.15e-4, 0.55e-4) * rLin * max(rWarm, rBright) * uLights * 0.75;
      }
      float ce = cos(reflElev * RADIANS);
      vec3 reflDir = vec3(ce * sin(reflAzimuth * RADIANS), sin(reflElev * RADIANS), ce * cos(reflAzimuth * RADIANS));
      vec3 skyR = air * 0.76
                + waterGlint(reflDir, uSunAltitude, uSunAzimuth, uSunColour, 200.0)
                + waterGlint(reflDir, uMoonAltitude, uMoonAzimuth, uMoonColour, 160.0);
      vec3 refl = mix(skyR, silR, texR.a * 0.88);
      float fBase = clamp(1.0 - waterY / 32.0, 0.0, 1.0);
      float fresnel = 0.06 + 0.86 * (fBase * fBase * fBase * fBase);
      vec3 deepWater = uAmbient * 0.035 + vec3(0.003, 0.007, 0.011) * max(uAmbient.b, 1e-6);
      float shoreAO = mix(0.50, 1.0, smoothstep(-0.14, -0.65, elevation));
      outColour = vec4(mix(deepWater, refl, fresnel) * shoreAO, 0.0);
      return;
    }

    float v = clamp(1.0 - elevation / max(uHeight, 0.01), 0.0, 1.0);
    vec4 tex = texture(uCustomHorizon, vec2(az, v));
    float topFade = clamp((uHeight - elevation) / pxElev + 0.5, 0.0, 1.0);
    float bank = boxCover(elevation, -0.14, 0.0, pxElev);
    float cov = elevation >= 0.0 ? tex.a * topFade : max(tex.a, bank);
    if (cov <= 0.002) {
      outColour = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }

    vec3 rawLin = pow(max(tex.rgb, vec3(1e-5)), vec3(2.2));
    vec3 lit = rawLin * 0.42 * direct;
    float upper = clamp(elevation / max(uHeight, 0.2), 0.0, 1.0);
    lit = mix(lit, air * 0.62, mix(0.06, 0.22, upper));
    if (elevation < 0.0) {
      lit = mix(uAmbient * 0.05, lit, tex.a * 0.6);
    }

    if (uLights > 0.0 && elevation >= 0.0) {
      float warmSpot = smoothstep(0.45, 0.85, rawLin.r) * smoothstep(0.04, 0.38, rawLin.r - rawLin.b * 0.85);
      float brightSpot = smoothstep(0.75, 0.96, dot(rawLin, vec3(0.2126, 0.7152, 0.0722)));
      lit += vec3(1.8e-4, 1.3e-4, 0.65e-4) * rawLin * max(warmSpot, brightSpot) * uLights;
    }

    outColour = vec4(lit * cov, 1.0 - cov);
    return;
  }

  if (uStyle == 3) {
    if (elevation > uHeight * 1.35) {
      outColour = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }
    vec4 trees = elevation > -pxElev
      ? evalTrees(az, elevation, azimuth, pxAzTurns, pxElev)
      : vec4(0.0);
    if (elevation >= 0.0) {
      outColour = vec4(trees.rgb, 1.0 - trees.a);
      return;
    }
    vec3 meadow = evalMeadow(azimuth, elevation);
    float tCov = trees.a;
    outColour = vec4(meadow * (1.0 - tCov) + trees.rgb, 0.0);
    return;
  }

  // Mountains (uStyle == 1) and City (uStyle == 2) both sit behind a body of
  // water and share one projection/reflection evaluation site so drivers never
  // duplicate the sky lookup or ripple pass.
  float maxCover = uStyle == 1 ? uHeight * 1.12 : uHeight * 4.2;
  if (elevation > maxCover) {
    outColour = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  float shoreScale = clamp(uHeight / 8.0, 0.4, 1.35);
  float shoreElev = uStyle == 1
    ? -(0.07 + 0.12 * pnoise(az * 18.0, 18.0, uSeed + 7.4)) * shoreScale
    : -0.22 * shoreScale;
  bool isWater = elevation < shoreElev;

  float waterY = max(-(elevation - shoreElev), 0.015);
  float sampleAz = az;
  float sampleElev = elevation;
  float sampleAzimuth = azimuth;
  float samplePxElev = pxElev;
  vec3 reflSky = vec3(0.0);

  if (isWater) {
    float dist = 1.0 / max(waterY * RADIANS, 0.0025);
    float azRad = azimuth * RADIANS;
    vec2 dirXZ = vec2(cos(azRad), sin(azRad));
    vec2 acrossXZ = vec2(-dirXZ.y, dirXZ.x);
    vec2 wPos = dirXZ * dist * 0.22;
    vec2 grad = waterWave(wPos, dist);
    vec2 wave = vec2(dot(grad, acrossXZ), dot(grad, dirXZ));
    float waveScale = uStyle == 1 ? 0.50 : 1.0;

    sampleElev = max(0.18, waterY + wave.y * 0.8 * waveScale);
    sampleAzimuth = azimuth + wave.x * 0.45 * waveScale;
    sampleAz = sampleAzimuth / 360.0;
    samplePxElev = pxElev * 2.5;

    reflSky = skyRadiance(sampleElev, abs(wrap180(sampleAzimuth - uSunAzimuth)));
    float ce = cos(sampleElev * RADIANS);
    vec3 reflDir = vec3(ce * sin(sampleAzimuth * RADIANS), sin(sampleElev * RADIANS), ce * cos(sampleAzimuth * RADIANS));
    reflSky += waterGlint(reflDir, uSunAltitude, uSunAzimuth, uSunColour, 240.0);
    reflSky += waterGlint(reflDir, uMoonAltitude, uMoonAzimuth, uMoonColour, 180.0);
  }

  vec4 fg = vec4(0.0);
  if (isWater || elevation > -pxElev) {
    fg = uStyle == 2
      ? evalCity(sampleAz, sampleElev, sampleAzimuth, pxAzTurns, samplePxElev, uLights, isWater)
      : evalMountains(sampleAz, sampleElev, sampleAzimuth, samplePxElev, isWater);
  }

  if (!isWater) {
    // Bank between 0 and shoreElev: concrete seawall for city, rocky/mossy bank for mountains.
    float bank = boxCover(elevation, shoreElev, 0.0, pxElev);
    vec3 colour = uStyle == 2
      ? uAmbient * 0.055 * bank
      : mix(vec3(0.10, 0.105, 0.095), vec3(0.06, 0.075, 0.045), pnoise(az * 84.0, 84.0, uSeed + 3.1))
        * (uAmbient * 0.5 + uSunColour * 0.10 * smoothstep(-1.5, 4.0, uSunAltitude))
        * bank;
    float opacity = bank;

    if (uStyle == 2 && bank > 0.0 && uLights > 0.0) {
      float lampAz = fract(az * 420.0);
      float dx = (lampAz - 0.5) / max(pxAzTurns * 420.0, 1e-3);
      float dy = (elevation - shoreElev * 0.35) / pxElev;
      colour += vec3(2.2e-4, 1.5e-4, 0.75e-4) * exp(-(dx * dx + dy * dy) / 2.2) * uLights * bank;
    }

    colour = colour * (1.0 - fg.a) + fg.rgb;
    opacity = 1.0 - (1.0 - opacity) * (1.0 - fg.a);
    outColour = vec4(colour, 1.0 - opacity);
    return;
  }

  float reflAtten = uStyle == 2 ? 0.92 : 0.88;
  vec3 reflected = reflSky * (1.0 - fg.a * reflAtten) + fg.rgb * reflAtten;
  float fresnelBase = clamp(1.0 - waterY / (uStyle == 2 ? 42.0 : 18.0), 0.0, 1.0);
  float fresnelPow = fresnelBase * fresnelBase * fresnelBase * fresnelBase;
  float fresnel = uStyle == 2 ? 0.05 + 0.95 * fresnelPow : 0.04 + 0.56 * fresnelPow;
  vec3 deepWater = uStyle == 2
    ? uAmbient * 0.04 + vec3(0.004, 0.008, 0.012) * max(uAmbient.b, 1e-6)
    : uAmbient * 0.025 + vec3(0.002, 0.0065, 0.0095) * max(uAmbient.b, 1e-6);
  float shoreAO = mix(0.45, 1.0, smoothstep(shoreElev, shoreElev - 0.55, elevation));
  vec3 waterCol = mix(deepWater, reflected, fresnel) * shoreAO;

  if (uStyle == 2 && uLights > 0.0) {
    float under = exp(-waterY / 1.4);
    waterCol += vec3(0.9e-5, 0.6e-5, 0.28e-5) * under * uLights;
  }

  outColour = vec4(waterCol, 0.0);
}
`;

/**
 * Fog, rain and snow: the weather near, drawn over everything else and before
 * the tone map, as light.
 *
 * Output is the premultiplied pair the clouds and the skyline use - light in the
 * colour, what is left of what is behind in the alpha - so fog is a veil
 * (alpha below one, colour the fog's own) and rain is added light (alpha near
 * one, colour the streak).
 *
 * Everything is placed in pixels of the whole span, scaled to a 1080-line
 * screen, so a streak is the same size on every monitor of a multi-monitor
 * desktop, continuous across them, and the same in the editor's smaller
 * preview as on the desktop.
 */
export const WEATHER_FRAG = /* glsl */ `#version 300 es
precision highp float;
${VIEW}

uniform vec2 uResolution;
uniform vec4 uCrop;
uniform vec2 uSpan;

uniform float uBearing;
uniform float uHorizon;
uniform float uFieldOfView;
uniform float uDegreesPerSpanY;

uniform float uFog;
uniform float uPrecip;
uniform int uKind;
uniform vec3 uFall;
uniform float uSway;
uniform float uSlant;

uniform vec3 uAmbient;
uniform float uSunAzimuth;
uniform vec3 uHazeToSun;
uniform vec3 uHazeAway;
uniform float uCityGlow;
uniform float uCitySeed;

out vec4 outColour;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float cityCluster(float az) {
  float x = fract(az) * 6.0;
  float i = floor(x);
  float f = x - i;
  float u = f * f * (3.0 - 2.0 * f);
  float a = hash12(vec2(mod(i, 6.0) + uCitySeed * 19.0, 3.0));
  float b = hash12(vec2(mod(i + 1.0, 6.0) + uCitySeed * 19.0, 3.0));
  return mix(a, b, u);
}

// One layer of rain. The pattern is columns, each with a streak per repeat of
// its height that is there or not by a hash; the whole thing is sheared by the
// wind and slides down with the phase. Streaks are brightest at the leading end,
// which is how a falling drop is seen.
float rainLayer(vec2 p, float layer, float phase, float density, float aa) {
  vec2 cell = layer < 0.5 ? vec2(14.0, ${CELL_HEIGHT.rain[0].toFixed(1)})
            : layer < 1.5 ? vec2(22.0, ${CELL_HEIGHT.rain[1].toFixed(1)})
            : vec2(34.0, ${CELL_HEIGHT.rain[2].toFixed(1)});
  float width = layer < 0.5 ? 0.7 : layer < 1.5 ? 1.0 : 1.5;
  float streak = layer < 0.5 ? 0.35 : layer < 1.5 ? 0.45 : 0.55;

  float x = p.x - p.y * uSlant;
  float column = floor(x / cell.x);
  float offset = hash12(vec2(column, layer * 13.0));

  float q = p.y / cell.y - phase + offset;
  float rep = floor(q);
  float v = q - rep;

  float present = step(hash12(vec2(column * 1.7 + layer, rep)), density);
  float centre = (0.15 + 0.7 * hash12(vec2(column, rep + 31.0))) * cell.x;
  float dx = abs(x - column * cell.x - centre);

  float across = 1.0 - smoothstep(0.0, width + aa, dx);
  float along = smoothstep(0.0, streak, v) * (1.0 - smoothstep(streak, streak + 0.04, v));

  return present * across * along;
}

// One layer of snow: a soft disc in each cell that has one, drifting down with
// the phase and swaying from side to side, each flake on its own cycle.
float snowLayer(vec2 p, float layer, float phase, float density, float aa) {
  float size = layer < 0.5 ? ${CELL_HEIGHT.snow[0].toFixed(1)}
             : layer < 1.5 ? ${CELL_HEIGHT.snow[1].toFixed(1)}
             : ${CELL_HEIGHT.snow[2].toFixed(1)};
  float radius = layer < 0.5 ? 0.12 : layer < 1.5 ? 0.17 : 0.23;
  float soft = max(layer < 0.5 ? 0.08 : layer < 1.5 ? 0.1 : 0.12, aa / size);

  vec2 uv = vec2(p.x - p.y * uSlant, p.y) / size;
  uv.y -= phase;

  vec2 id = floor(uv);
  vec2 f = uv - id;

  float h = hash12(id + layer * 17.0);
  float present = step(hash12(id * 1.31 + layer * 3.0), density);

  vec2 centre = vec2(
    0.5 + 0.1 * sin(6.2831853 * (uSway + h)) + 0.16 * (hash12(id + 5.0) - 0.5),
    0.5 + 0.3 * (hash12(id + 9.0) - 0.5)
  );

  return present * (1.0 - smoothstep(radius - soft, radius + soft, length(f - centre)));
}

void main() {
  vec2 inWindow = gl_FragCoord.xy / uResolution;
  vec2 inSpan = (uCrop.xy + vec2(inWindow.x, 1.0 - inWindow.y) * uCrop.zw) / uSpan;

  float azimuth = uBearing + (inSpan.x - 0.5) * uFieldOfView;
  float elevation = (uHorizon - inSpan.y) * uDegreesPerSpanY;

  // Pixels of the whole span, as if it were 1080 lines tall. The size of a
  // pixel is taken here, before anything diverges.
  vec2 p = inSpan * uSpan * (1080.0 / uSpan.y);
  float aa = max(fwidth(p.x), fwidth(p.y));

  // Rain and snow thicken the air, which is half of why a wet day is grey.
  float mist = clamp(uFog + 0.3 * uPrecip, 0.0, 1.0);

  // Fog is lit by the sky around it, and glows towards the sun.
  float fromSun = abs(wrap180(azimuth - uSunAzimuth)) / 180.0;
  float glow = smoothstep(0.35, 0.0, fromSun);
  vec3 air = mix(uHazeAway, uHazeToSun, glow * glow);
  vec3 fogColour = 0.6 * uAmbient + 0.4 * air;

  // A city's lights, scattered by whatever is in the air above it: fog and rain
  // at night glow with them, low down, which is most of what makes a wet night
  // street look the way it does. Smoothly attenuated across the horizon and
  // concentrated near downtown clusters rather than cutting sharply at zero.
  float cluster = 0.55 + 0.45 * smoothstep(0.3, 0.75, cityCluster(azimuth / 360.0));
  float cityHeight = exp(-max(elevation, 0.0) / 9.0) * exp(-max(-elevation, 0.0) / 14.0);
  float cityVeil = mix(0.36, 0.5, smoothstep(-1.5, 1.5, elevation));
  vec3 cityLight = vec3(2.0e-4, 1.45e-4, 0.78e-4) * uCityGlow * cluster * cityHeight;
  fogColour += cityLight * cityVeil;

  // Thickest at the ground and thinning with height, more slowly the denser it
  // is - and never quite nothing, so even high fog flattens the whole picture.
  float low = exp(-max(elevation, 0.0) / (6.0 + 30.0 * uFog));
  float veil = min(0.96, mist * mix(0.35, 1.0, low));

  vec3 colour = fogColour * veil;
  float transmit = 1.0 - veil;

  if (uPrecip > 0.0) {
    float light;
    if (uKind == 0) {
      // The far layers are the denser, as there is more rain at a distance.
      light = 0.35 * rainLayer(p, 0.0, uFall.x, 0.55 * uPrecip, aa)
            + 0.55 * rainLayer(p, 1.0, uFall.y, 0.4 * uPrecip, aa)
            + 0.8 * rainLayer(p, 2.0, uFall.z, 0.28 * uPrecip, aa);
      colour += (uAmbient * 1.8 + cityLight * 0.5) * light;
    } else {
      light = 0.5 * snowLayer(p, 0.0, uFall.x, 0.5 * uPrecip, aa)
            + 0.75 * snowLayer(p, 1.0, uFall.y, 0.32 * uPrecip, aa)
            + 1.0 * snowLayer(p, 2.0, uFall.z, 0.2 * uPrecip, aa);
      // Snow is white, whatever colour the light on it is.
      vec3 white = mix(uAmbient, vec3(dot(uAmbient, vec3(0.3333))), 0.6);
      colour += (white * 2.4 + cityLight * 1.2) * light;
    }
    transmit *= 1.0 - 0.1 * clamp(light, 0.0, 1.0);
  }

  outColour = vec4(colour, transmit);
}
`;

export const COMPOSITE_FRAG = /* glsl */ `#version 300 es
precision highp float;
${OUTPUT}

uniform sampler2D uScene;
uniform vec2 uResolution;
uniform float uExposure;
uniform float uWhite;

uniform vec3 uTint;
uniform float uSaturation;
uniform float uContrast;

out vec4 fragColor;

// Oklab, Bjorn Ottosson. The same matrices as sky/oklab.js, which is the only
// other place in the project that converts a colour - and a unit test holds
// the two to each other.
//
// The grade is done here rather than in linear light because saturation and
// contrast mean what their names say in a perceptual space and something else
// anywhere else: scaling chroma in linear RGB shifts hue, and bending
// lightness there crushes the shadows long before it looks like it should.
vec3 linearToOklab(vec3 c) {
  float l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
  float m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
  float s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;

  float l_ = sign(l) * pow(max(abs(l), 1e-24), 1.0 / 3.0);
  float m_ = sign(m) * pow(max(abs(m), 1e-24), 1.0 / 3.0);
  float s_ = sign(s) * pow(max(abs(s), 1e-24), 1.0 / 3.0);

  return vec3(
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
  );
}

vec3 oklabToLinear(vec3 lab) {
  float l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  float m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  float s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;

  float l = l_ * l_ * l_;
  float m = m_ * m_ * m_;
  float s = s_ * s_ * s_;

  return vec3(
     4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  );
}

// Extended Reinhard, applied to luminance so that hue survives.
//
// A per-channel curve desaturates everything bright, which on a sunrise means
// the one part of the picture worth looking at turns white. This compresses
// the brightness and leaves the colour alone.
vec3 toneMap(vec3 colour) {
  float luminance = dot(colour, vec3(0.2126, 0.7152, 0.0722));
  if (luminance <= 0.0) return vec3(0.0);
  float mapped = luminance * (1.0 + luminance / (uWhite * uWhite)) / (1.0 + luminance);
  return colour * (mapped / luminance);
}

void main() {
  vec3 radiance = texture(uScene, gl_FragCoord.xy / uResolution).rgb;

  // The tint multiplies light, before the tone curve, so it colours the
  // picture rather than washing over it. A neutral tint is exactly (1,1,1)
  // and this line does nothing at all.
  vec3 colour = toneMap(max(radiance, vec3(0.0)) * uExposure * uTint);

  if (uSaturation != 1.0 || uContrast != 1.0) {
    vec3 lab = linearToOklab(colour);

    // Contrast pivots about mid-grey in Oklab, where "mid" really is the
    // middle: 0.5 of L is the lightness halfway between black and white to
    // the eye, which is not true of 0.5 anywhere else.
    lab.x = 0.5 + (lab.x - 0.5) * uContrast;
    lab.yz *= uSaturation;

    colour = oklabToLinear(lab);
  }

  vec3 srgb = linearToSrgb(clamp(colour, 0.0, 1.0));
  fragColor = vec4(dither(srgb, gl_FragCoord.xy), 1.0);
}
`;
