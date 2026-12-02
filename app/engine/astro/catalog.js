// @ts-check
/**
 * Bright naked-eye J2000 star catalogue.
 *
 * Supplies real celestial coordinates (right ascension, declination), apparent
 * visual magnitudes, and B-V colour indices for major constellations and
 * navigation stars in both hemispheres so recognizable patterns (Orion, Ursa
 * Major, Cassiopeia, the Summer Triangle, Scorpius, Crux) sit where a real
 * sky watcher finds them.
 *
 * @module engine/astro/catalog
 */

/**
 * @typedef {object} CatalogStar
 * @property {string} name
 * @property {number} ra right ascension in degrees [0, 360)
 * @property {number} dec declination in degrees [-90, 90]
 * @property {number} vmag apparent visual magnitude
 * @property {number} bv B-V colour index
 */

/**
 * Right ascension hours/minutes/seconds to decimal degrees.
 *
 * @param {number} h
 * @param {number} m
 * @param {number} s
 * @returns {number}
 */
function hms(h, m, s) {
  return (h + m / 60 + s / 3600) * 15;
}

/**
 * Declination sign/degrees/minutes/seconds to decimal degrees.
 *
 * @param {1 | -1} sign
 * @param {number} d
 * @param {number} m
 * @param {number} s
 * @returns {number}
 */
function dms(sign, d, m, s) {
  return sign * (d + m / 60 + s / 3600);
}

/**
 * Compact bright star record constructor.
 *
 * @param {string} name
 * @param {number} ra
 * @param {number} dec
 * @param {number} vmag
 * @param {number} bv
 * @returns {CatalogStar}
 */
function star(name, ra, dec, vmag, bv) {
  return { name, ra, dec, vmag, bv };
}

/** @type {readonly CatalogStar[]} */
export const BRIGHT_STARS = Object.freeze([
  // Top-25 brightest & primary navigation stars
  star("Sirius", hms(6, 45, 8.9), dms(-1, 16, 42, 58), -1.46, 0.0),
  star("Canopus", hms(6, 23, 57.1), dms(-1, 52, 41, 44), -0.74, 0.15),
  star("Arcturus", hms(14, 15, 39.7), dms(1, 19, 10, 57), -0.05, 1.23),
  star("Alpha Centauri", hms(14, 39, 36.5), dms(-1, 60, 50, 2), -0.01, 0.71),
  star("Vega", hms(18, 36, 56.3), dms(1, 38, 47, 1), 0.03, 0.0),
  star("Capella", hms(5, 16, 41.4), dms(1, 45, 59, 53), 0.08, 0.8),
  star("Rigel", hms(5, 14, 32.3), dms(-1, 8, 12, 6), 0.13, -0.03),
  star("Procyon", hms(7, 39, 18.1), dms(1, 5, 13, 30), 0.34, 0.42),
  star("Achernar", hms(1, 37, 42.8), dms(-1, 57, 14, 12), 0.46, -0.16),
  star("Betelgeuse", hms(5, 55, 10.3), dms(1, 7, 24, 25), 0.5, 1.85),
  star("Hadar", hms(14, 3, 49.4), dms(-1, 60, 22, 23), 0.61, -0.23),
  star("Altair", hms(19, 50, 47.0), dms(1, 8, 52, 6), 0.76, 0.22),
  star("Acrux", hms(12, 26, 35.9), dms(-1, 63, 5, 57), 0.77, -0.24),
  star("Aldebaran", hms(4, 35, 55.2), dms(1, 16, 30, 33), 0.86, 1.54),
  star("Antares", hms(16, 29, 24.5), dms(-1, 26, 25, 55), 0.96, 1.83),
  star("Spica", hms(13, 25, 11.6), dms(-1, 11, 9, 41), 0.97, -0.23),
  star("Pollux", hms(7, 45, 18.9), dms(1, 28, 1, 34), 1.14, 1.0),
  star("Fomalhaut", hms(22, 57, 39.0), dms(-1, 29, 37, 20), 1.16, 0.09),
  star("Deneb", hms(20, 41, 25.9), dms(1, 45, 16, 49), 1.25, 0.09),
  star("Mimosa", hms(12, 47, 43.3), dms(-1, 59, 41, 20), 1.25, -0.23),
  star("Regulus", hms(10, 8, 22.3), dms(1, 11, 58, 2), 1.35, -0.11),
  star("Adhara", hms(6, 58, 37.5), dms(-1, 28, 58, 20), 1.5, -0.21),
  star("Castor", hms(7, 34, 36.0), dms(1, 31, 53, 18), 1.58, 0.03),
  star("Gacrux", hms(12, 31, 9.9), dms(-1, 57, 6, 48), 1.63, 1.59),
  star("Shaula", hms(17, 33, 36.5), dms(-1, 37, 6, 14), 1.63, -0.22),

  // Orion
  star("Bellatrix", hms(5, 25, 7.9), dms(1, 6, 20, 59), 1.64, -0.22),
  star("Alnilam", hms(5, 36, 12.8), dms(-1, 1, 12, 7), 1.69, -0.19),
  star("Alnitak", hms(5, 40, 45.5), dms(-1, 1, 56, 34), 1.77, -0.21),
  star("Saiph", hms(5, 47, 45.4), dms(-1, 9, 40, 11), 2.09, -0.17),
  star("Mintaka", hms(5, 32, 0.4), dms(-1, 0, 17, 57), 2.23, -0.22),
  star("Meissa", hms(5, 35, 8.3), dms(1, 9, 56, 3), 3.39, -0.18),

  // Ursa Major & Minor (Big & Little Dippers)
  star("Alioth", hms(12, 54, 1.7), dms(1, 55, 57, 35), 1.77, -0.02),
  star("Dubhe", hms(11, 3, 43.7), dms(1, 61, 45, 3), 1.79, 1.07),
  star("Alkaid", hms(13, 47, 32.4), dms(1, 49, 18, 48), 1.86, -0.19),
  star("Polaris", hms(2, 31, 49.1), dms(1, 89, 15, 51), 1.98, 0.6),
  star("Kochab", hms(14, 50, 42.3), dms(1, 74, 9, 20), 2.08, 1.47),
  star("Mizar", hms(13, 23, 55.5), dms(1, 54, 55, 31), 2.27, 0.02),
  star("Merak", hms(11, 1, 50.5), dms(1, 56, 22, 57), 2.37, -0.02),
  star("Phecda", hms(11, 53, 49.8), dms(1, 53, 41, 41), 2.44, 0.0),
  star("Pherkad", hms(15, 20, 43.7), dms(1, 71, 50, 2), 3.0, 0.05),
  star("Megrez", hms(12, 15, 25.6), dms(1, 57, 1, 57), 3.31, 0.08),

  // Cassiopeia
  star("Schedar", hms(0, 40, 30.4), dms(1, 56, 32, 14), 2.24, 1.17),
  star("Caph", hms(0, 9, 10.7), dms(1, 59, 8, 59), 2.27, 0.34),
  star("Gamma Cassiopeiae", hms(0, 56, 42.5), dms(1, 60, 43, 0), 2.47, -0.15),
  star("Ruchbah", hms(1, 25, 49.0), dms(1, 60, 14, 7), 2.68, 0.13),
  star("Segin", hms(1, 54, 23.7), dms(1, 63, 40, 12), 3.37, -0.15),

  // Taurus, Auriga, Perseus & Gemini
  star("Elnath", hms(5, 26, 17.5), dms(1, 28, 36, 27), 1.65, -0.13),
  star("Mirfak", hms(3, 24, 19.4), dms(1, 49, 51, 40), 1.8, 0.48),
  star("Menkalinan", hms(5, 59, 31.7), dms(1, 44, 56, 51), 1.9, 0.03),
  star("Alhena", hms(6, 37, 42.7), dms(1, 16, 23, 57), 1.93, 0.0),
  star("Algol", hms(3, 8, 10.1), dms(1, 40, 57, 20), 2.12, -0.05),
  star("Alcyone", hms(3, 47, 29.1), dms(1, 24, 6, 18), 2.87, -0.09),
  star("Atlas", hms(3, 49, 9.7), dms(1, 24, 3, 12), 3.63, -0.09),
  star("Maia", hms(3, 45, 49.6), dms(1, 24, 22, 4), 3.87, -0.07),

  // Cygnus, Lyra, Aquila & Draco
  star("Sadr", hms(20, 22, 13.7), dms(1, 40, 15, 24), 2.23, 0.68),
  star("Eltanin", hms(17, 56, 36.4), dms(1, 51, 29, 20), 2.24, 1.52),
  star("Gienah Cygni", hms(20, 46, 12.7), dms(1, 33, 58, 13), 2.48, 1.03),
  star("Tarazed", hms(19, 46, 15.6), dms(1, 10, 36, 48), 2.72, 1.52),
  star("Fawaris", hms(19, 44, 58.5), dms(1, 45, 7, 51), 2.87, -0.03),
  star("Albireo", hms(19, 30, 43.3), dms(1, 27, 57, 35), 3.05, 1.13),
  star("Sulafat", hms(18, 58, 56.6), dms(1, 32, 41, 22), 3.25, -0.05),
  star("Sheliak", hms(18, 50, 4.8), dms(1, 33, 21, 46), 3.52, 0.0),
  star("Alshain", hms(19, 55, 18.8), dms(1, 6, 24, 24), 3.71, 0.86),

  // Scorpius, Sagittarius & Ophiuchus
  star("Kaus Australis", hms(18, 24, 10.3), dms(-1, 34, 23, 5), 1.85, -0.03),
  star("Sargas", hms(17, 37, 19.1), dms(-1, 42, 59, 52), 1.87, 0.4),
  star("Nunki", hms(18, 55, 15.9), dms(-1, 26, 17, 48), 2.05, -0.22),
  star("Rasalhague", hms(17, 34, 56.1), dms(1, 12, 33, 36), 2.08, 0.15),
  star("Larawag", hms(16, 50, 9.8), dms(-1, 34, 17, 36), 2.29, 1.15),
  star("Dschubba", hms(16, 0, 20.0), dms(-1, 22, 37, 18), 2.3, -0.12),
  star("Girtab", hms(17, 42, 29.3), dms(-1, 39, 1, 48), 2.41, -0.22),
  star("Sabik", hms(17, 10, 22.7), dms(-1, 15, 43, 30), 2.43, 0.06),
  star("Ascella", hms(19, 2, 36.7), dms(-1, 29, 52, 48), 2.6, 0.08),
  star("Graffias", hms(16, 5, 26.2), dms(-1, 19, 48, 19), 2.62, -0.07),
  star("Kaus Media", hms(18, 20, 59.7), dms(-1, 29, 49, 41), 2.7, 1.38),
  star("Kaus Borealis", hms(18, 27, 58.2), dms(-1, 25, 25, 18), 2.82, 1.04),
  star("Alnasl", hms(18, 5, 48.5), dms(-1, 30, 25, 27), 2.98, 1.0),

  // Leo, Virgo, Bootes, Corona Borealis & Serpens
  star("Denebola", hms(11, 49, 3.6), dms(1, 14, 34, 19), 2.14, 0.09),
  star("Alphecca", hms(15, 34, 41.3), dms(1, 26, 42, 53), 2.22, -0.02),
  star("Algieba", hms(10, 19, 58.3), dms(1, 19, 50, 30), 2.28, 1.15),
  star("Izar", hms(14, 44, 59.2), dms(1, 27, 4, 27), 2.35, 0.97),
  star("Zosma", hms(11, 14, 6.5), dms(1, 20, 31, 25), 2.56, 0.12),
  star("Unukalhai", hms(15, 44, 16.1), dms(1, 6, 25, 32), 2.63, 1.17),
  star("Muphrid", hms(13, 54, 41.1), dms(1, 18, 23, 52), 2.68, 0.58),
  star("Porrima", hms(12, 41, 40.0), dms(-1, 1, 26, 58), 2.74, 0.36),
  star("Vindemiatrix", hms(13, 2, 10.6), dms(1, 10, 57, 33), 2.83, 0.94),

  // Pegasus, Andromeda, Aries, Cetus & Hydra
  star("Hamal", hms(2, 7, 10.4), dms(1, 23, 27, 45), 2.0, 1.15),
  star("Diphda", hms(0, 43, 35.4), dms(-1, 17, 59, 12), 2.02, 1.02),
  star("Mirach", hms(1, 9, 43.9), dms(1, 35, 37, 14), 2.05, 1.58),
  star("Alpheratz", hms(0, 8, 23.3), dms(1, 29, 5, 26), 2.06, -0.11),
  star("Almach", hms(2, 3, 54.0), dms(1, 42, 19, 47), 2.1, 1.2),
  star("Enif", hms(21, 44, 11.2), dms(1, 9, 52, 30), 2.39, 1.52),
  star("Scheat", hms(23, 3, 46.5), dms(1, 28, 4, 58), 2.42, 1.67),
  star("Markab", hms(23, 4, 45.7), dms(1, 15, 12, 19), 2.49, -0.04),
  star("Menkar", hms(3, 2, 16.8), dms(1, 4, 5, 23), 2.54, 1.64),
  star("Sheratan", hms(1, 54, 38.4), dms(1, 20, 48, 29), 2.64, 0.13),
  star("Algenib", hms(0, 13, 14.2), dms(1, 15, 11, 1), 2.84, -0.23),
  star("Alphard", hms(9, 27, 35.2), dms(-1, 8, 39, 31), 1.98, 1.44),

  // Remaining Canis Major & Southern Sky
  star("Wezen", hms(7, 8, 23.5), dms(-1, 26, 23, 36), 1.84, 0.68),
  star("Mirzam", hms(6, 22, 42.0), dms(-1, 17, 57, 21), 1.98, -0.24),
  star("Aludra", hms(7, 24, 5.7), dms(-1, 29, 18, 11), 2.45, -0.08),
  star("Arneb", hms(5, 32, 43.8), dms(-1, 17, 49, 20), 2.58, 0.21),
  star("Miaplacidus", hms(9, 13, 12.0), dms(-1, 69, 43, 2), 1.68, 0.0),
  star("Alnair", hms(22, 8, 14.0), dms(-1, 46, 57, 40), 1.74, -0.13),
  star("Avior", hms(8, 22, 30.8), dms(-1, 59, 30, 34), 1.86, 1.28),
  star("Atria", hms(16, 48, 39.9), dms(-1, 69, 1, 40), 1.92, 1.44),
  star("Peacock", hms(20, 25, 38.9), dms(-1, 56, 44, 6), 1.94, -0.2),
  star("Menkent", hms(14, 6, 41.0), dms(-1, 36, 22, 12), 2.06, 1.01),
  star("Tiaki", hms(22, 42, 40.0), dms(-1, 46, 53, 4), 2.1, 1.6),
  star("Suhail", hms(9, 7, 59.8), dms(-1, 43, 25, 57), 2.21, 1.66),
  star("Ankaa", hms(0, 26, 17.0), dms(-1, 42, 18, 22), 2.39, 1.09),
  star("Imai", hms(12, 15, 8.7), dms(-1, 58, 44, 56), 2.79, -0.19)
]);
