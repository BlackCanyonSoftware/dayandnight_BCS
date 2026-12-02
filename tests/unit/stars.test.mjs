// @ts-check
import test from "node:test";
import assert from "node:assert/strict";

import { BRIGHT_STARS } from "../../app/engine/astro/catalog.js";
import { MAGNITUDE_ZERO_RADIANCE, STAR_COUNT, buildStarCatalogue } from "../../app/engine/stars.js";

test("the bright-star catalogue contains valid, distinct J2000 coordinates for key stars", () => {
  assert.ok(BRIGHT_STARS.length >= 90, "expected a broad naked-eye bright-star catalogue");

  const names = new Set();
  for (const star of BRIGHT_STARS) {
    assert.ok(star.name.length > 0);
    assert.ok(!names.has(star.name), `duplicate star ${star.name}`);
    names.add(star.name);
    assert.ok(star.ra >= 0 && star.ra < 360, `${star.name} RA out of range: ${star.ra}`);
    assert.ok(star.dec >= -90 && star.dec <= 90, `${star.name} Dec out of range: ${star.dec}`);
    assert.ok(star.vmag >= -1.6 && star.vmag <= 5.0, `${star.name} mag unexpected: ${star.vmag}`);
    assert.ok(star.bv >= -0.4 && star.bv <= 2.2, `${star.name} B-V unexpected: ${star.bv}`);
  }

  for (const required of [
    "Sirius",
    "Canopus",
    "Alpha Centauri",
    "Arcturus",
    "Vega",
    "Capella",
    "Rigel",
    "Betelgeuse",
    "Alnilam",
    "Mintaka",
    "Alnitak",
    "Polaris",
    "Dubhe",
    "Alkaid",
    "Antares",
    "Spica",
    "Deneb",
    "Altair",
    "Aldebaran",
    "Acrux"
  ]) {
    assert.ok(names.has(required), `missing well-known star ${required}`);
  }
});

test("Polaris sits near the north pole and Orion's Belt stars align cleanly", () => {
  const byName = new Map(BRIGHT_STARS.map((s) => [s.name, s]));

  const polaris = byName.get("Polaris");
  assert.ok(polaris);
  assert.ok(polaris.dec > 89, `Polaris should be within 1° of +90°, got ${polaris.dec}`);

  const mintaka = byName.get("Mintaka");
  const alnilam = byName.get("Alnilam");
  const alnitak = byName.get("Alnitak");
  assert.ok(mintaka && alnilam && alnitak);
  assert.ok(mintaka.ra < alnilam.ra && alnilam.ra < alnitak.ra);
  assert.ok(Math.abs(alnilam.dec - -1.2) < 0.5);

  const sirius = byName.get("Sirius");
  assert.ok(sirius);
  for (const other of BRIGHT_STARS) {
    if (other.name === "Sirius") continue;
    assert.ok(sirius.vmag < other.vmag, `Sirius should be brightest, beat by ${other.name}`);
  }
});

test("buildStarCatalogue preserves bright stars verbatim and remains deterministic", () => {
  const catA = buildStarCatalogue(0x5eed1e);
  const catB = buildStarCatalogue(0x5eed1e);

  assert.equal(catA.count, STAR_COUNT);
  assert.equal(catA.data.length, STAR_COUNT * 4);
  assert.deepEqual(catA.data, catB.data);

  const sirius = BRIGHT_STARS.find((s) => s.name === "Sirius");
  assert.ok(sirius);
  const expectedSiriusRad = MAGNITUDE_ZERO_RADIANCE * Math.pow(10, -0.4 * sirius.vmag);

  for (let i = 0; i < BRIGHT_STARS.length; i += 1) {
    const o = i * 4;
    assert.ok(Math.abs(catA.data[o] - BRIGHT_STARS[i].ra) < 1e-4);
    assert.ok(Math.abs(catA.data[o + 1] - BRIGHT_STARS[i].dec) < 1e-4);
    const expectedRad = MAGNITUDE_ZERO_RADIANCE * Math.pow(10, -0.4 * BRIGHT_STARS[i].vmag);
    assert.ok(Math.abs(catA.data[o + 2] - expectedRad) < 1e-7);
    assert.ok(catA.data[o + 3] >= 0 && catA.data[o + 3] < 1);
  }

  // Sirius must remain brighter than every procedural filler star as well.
  for (let i = BRIGHT_STARS.length; i < STAR_COUNT; i += 1) {
    assert.ok(
      catA.data[i * 4 + 2] < expectedSiriusRad * 0.15,
      "background filler stars must never outshine real first-magnitude stars"
    );
  }
});
