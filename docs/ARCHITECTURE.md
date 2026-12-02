# Architecture

What Day and Night is made of, why it is shaped that way, and the rules that
do not bend. Read this before changing anything under `app/` or `desktop/`.

## In one paragraph

Day and Night is an Electron application wrapped around a static web app with
no build step. One Electron main process owns the machine: it enumerates
monitors, parents a borderless window to the Windows `WorkerW` so that window
draws behind the desktop icons, watches the power and session state, and holds
the settings file. The scene itself is a WebGL2 renderer (`app/engine/`) that
knows nothing about Electron, the DOM or the desktop: it is handed a preset, a
timestamp, a location and a crop rectangle, and it draws one frame. Everything
in that frame - where the sun is, how red the horizon is, which stars are up,
how far the clouds have drifted - is computed from those four inputs and
nothing else. There is no accumulated state anywhere in the renderer, which is
why a wallpaper window can be destroyed at noon and recreated at dusk and be
exactly right, why three monitors stay in lockstep without talking to each
other, and why the editor's time scrubber and the live wallpaper run the same
code path. That property is the product.

## Stack and rationale

| Layer       | Choice                                                      | Why, and what was rejected                                                                                                                                                                                                                                         |
| ----------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Shell       | **Electron 33+**                                            | Same shell as Pixel Galaxy Studio, so the editor UI ports across and the owner maintains one pattern. A system WebView2 was rejected: no reliable control over the swap chain, and the WorkerW reparenting story is worse. ADR 0001.                               |
| Renderer    | **WebGL2** (GLSL ES 3.0)                                    | Universally present in Electron's Chromium, mature drivers, and a 24/7 process is the wrong place to be first to a new graphics API. WebGPU was rejected for now and is a drop-in upgrade later; the engine's host interface is drawn so that it can be. ADR 0003. |
| Language    | **JavaScript, ES modules, no build step**                   | Matches Pixel Galaxy Studio. Type safety comes from `// @ts-check` with `checkJs` and `strict` on from day one (which PGS is retrofitting; this project does not get that debt). A bundler buys nothing here and costs a build.                                    |
| Win32 calls | **koffi** FFI, behind one module                            | Four or five calls are needed (`FindWindowW`, `SendMessageTimeoutW`, `EnumWindows`, `SetParent`, `SHQueryUserNotificationState`). A hand-written N-API addon is the alternative and stays documented. ADR 0002.                                                    |
| Tests       | **node:test** units, **Playwright** browser and image tests | What PGS uses. The solar arithmetic is pure and gets the tightest unit tests in the project.                                                                                                                                                                       |
| Settings    | **JSON file in the OS app-data folder**, written atomically | Same shape and migration table as PGS: `{ app, version, savedAt, cfg, ui }`.                                                                                                                                                                                       |

## Context

```mermaid
C4Context
  Person(user, "Desktop user")
  System_Boundary(dn, "Day and Night") {
    System(editor, "Editor window", "Authors the preset; live preview")
    System(host, "Wallpaper host", "One window per monitor, behind the icons")
  }
  System_Ext(win, "Windows", "Clock, time zone, monitors, WorkerW, power and session state")
  System_Ext(geo, "Location lookup", "Optional, explicit, one request")

  Rel(user, editor, "Sets the look and the location")
  Rel(editor, host, "Preset changes over IPC")
  Rel(host, win, "Reparents to WorkerW; reads monitors and power state")
  Rel(editor, win, "Reads clock and time zone")
  Rel(editor, geo, "Only when the user asks")
```

## Containers

```mermaid
flowchart TB
  subgraph main["Electron main process (desktop/)"]
    MON["monitors.js<br/>enumerate, span arithmetic"]
    HOST["host-win32.js<br/>WorkerW, reparenting"]
    PAUSE["pause.js<br/>fullscreen, lock, sleep, battery, occlusion"]
    STORE["store.js<br/>settings.json, atomic writes"]
  end

  subgraph editorwin["Editor window (app/)"]
    UI["ui/<br/>panel, schema, presets, history"]
    PREV["preview canvas"]
  end

  subgraph wallwin["Wallpaper window, one per monitor (app/)"]
    WALL["wallpaper.html<br/>no UI, one canvas"]
  end

  ENGINE["engine/<br/>WebGL2 renderer + sky/<br/>pure, no DOM, no Electron"]

  UI --> ENGINE
  PREV --> ENGINE
  WALL --> ENGINE
  UI -. "preset over IPC" .-> main
  main -. "preset, geometry, pause" .-> WALL
  MON --> HOST
  PAUSE --> WALL
```

The editor and every wallpaper window import the **same** `engine/`. Nothing in
`engine/` can tell which it is running in.

## Layout

```
app/                      the web app; everything a window loads
  index.html              the editor: panel, stage, guide, preview
  wallpaper.html          one monitor's surface: a canvas and nothing else
  styles.css              the editor's stylesheet, sectioned
  tokens.css              design tokens only; light and dark (see DESIGN.md)
  engine/                 the renderer. No DOM, no Electron, no timers, no state between frames
    index.js              assembles the Engine; the public surface
    astro/
      julian.js           civil time to Julian day; UT against TT; the degree-based trig
      coords.js           obliquity, nutation, the three frames and the transforms between them
      solar.js            the Sun: ecliptic position, altitude, azimuth, equation of time
      lunar.js            the Moon: position, distance, phase, illuminated fraction, limb angle
      sidereal.js         Greenwich and local sidereal time; the star field's rotation
    sky/
      atmosphere.js       the physical sky: Rayleigh, Mie and ozone, integrated
      lut.js              the baked table, shared; auto-exposure; CPU sampling
      oklab.js            sRGB <-> linear <-> Oklab; the only colour space conversions
    bodies.js             sun and moon discs, bloom, lunar phase mask
    stars.js              the star field: the catalogue and its vertex buffer
    dither.js             blue-noise output dither
    gl/
      context.js          context creation, loss and restore
      program.js          shader compilation and uniform plumbing
      texture.js          the sky table as a 3D texture
    frame.js              one frame: the whole pipeline for (preset, t, place, crop)
    types.js              JSDoc typedefs for everything that crosses a seam
  ui/                     the editor, as ES modules
    index.js              boot, the page API, the wiring
    state.js              cfg, ui, the setters; no module holds a stale copy
    schema.js             the panel as data: sections of rows, every row with a hint
    panel.js              draws the panel from the schema
    presets.js            the bundled looks
    place.js              location: time-zone guess, city picker, manual entry, lookup
    clock.js              the editor's time: real, scrubbed, or fast-forwarded
    monitors.js           the monitor layout panel and its drag
    output.js             span arithmetic, per-monitor crop rectangles
    settings.js           settings documents, versions, migrations, save and load
    history.js            undo and redo
    preview.js            the preview loop, scale and scope
    theme.js              light and dark; the sun/moon toggle
    guide.js  faq.js      the guide and its questions
    desktop.js            the shell when there is one; the browser's way when there is not
    util.js               $, el, clamp, formatting, the modal, the info dot
  brand/                  a brandkit bundle: mark, wordmarks, icons, typeface. Generated
desktop/                  the Electron shell
  main.js                 app lifecycle, the custom scheme, window creation
  monitors.js             enumeration and change events
  host-win32.js           WorkerW discovery and reparenting; the only FFI caller
  pause.js                the pause policy and its signals
  store.js                settings.json, atomic and debounced
  preload.js              the one bridge: contextIsolation on, no node in the renderer
  about.html/.css/.js     the About window
tools/                    run occasionally, never at run time
tests/
  unit/                   node:test; the astro arithmetic above all
  browser/                Playwright; the editor and its states
  image/                  Playwright screenshots; the sky at fixed instants
docs/                     this folder
licenses/                 every legal document; copied into every released build
```

## The engine

`engine/index.js` exposes one class with a deliberately small surface:

```js
const engine = new DayNightEngine(gl);
engine.setPreset(preset); // the authored look
engine.render({ t, place, crop, pixelRatio }); // one frame
```

- **`t`** a millisecond UTC timestamp. Not "now" - the caller decides, which is
  what makes the editor's scrubber and the live wallpaper the same code.
- **`place`** `{ lat, lon }` in degrees.
- **`crop`** this surface's rectangle within the span, in span pixels. The
  editor's preview passes the whole span; a wallpaper window passes its monitor.
- **`pixelRatio`** that monitor's scaling, so one preset looks the same size on
  a 1080p screen and a 4K one next to it.

Nothing else. No `start`, no `stop`, no `tick`. The host decides when a frame is
wanted; the engine has no opinion about time passing.

### The frame pipeline

```mermaid
flowchart LR
  A["t, place"] --> B["solar + lunar<br/>altitude, azimuth, phase"]
  B --> D["3. bodies<br/>sun and moon discs, phase, glare"]
  B --> E["sky table<br/>sun x view x azimuth<br/>built once"]
  B --> X["auto-exposure<br/>from the table"]
  E --> F["1. sky pass<br/>lookup + phase + ground + airglow"]
  A --> S["2. star pass<br/>sidereal rotation, added as light"]
  F --> T["half-float buffer<br/>linear radiance"]
  S --> T
  D --> T
  T --> H["4. composite<br/>expose, tone map, sRGB, dither"]
  X --> H
```

**Four passes, summed before tone mapping.** The sky, the stars and the bodies write
linear radiance into a half-float buffer, and the whole sum is tone mapped
once on the way to the screen. This is not an optimisation, it is what makes
the stars behave: a star drawn over an already tone-mapped sky could never be
dimmer than the sky under it, so stars would still be visible at noon. Added
as light, in the same units as the sky, they are simply outshone - and they
emerge through twilight in order of brightness without a rule being written
for it.

Two timescales, deliberately separated. The **scattering table**
(`sky/atmosphere.js`) is the expensive part - a ray-marched integration
through the atmosphere - and it is built **once per process**, because sun
elevation is one of its axes rather than an input to it. The **frame** is then
a single texture fetch, two phase functions and a tone map.

That split is where the performance budget is won twice over: the physically
modelled part never runs again after start-up, and the per-frame part is
cheap enough that the thing limiting cost is how often a frame is presented at
all - which is what `signature.js` decides.

The table is three-dimensional, and the reason is in `sky/atmosphere.js`: the
phase functions factor out of the integral and are applied per pixel, but the
geometry inside it genuinely depends on the azimuth between the view and the
sun. That was measured rather than assumed. At civil twilight the sky opposite
the sun is five hundred times dimmer than the sky above it.

**Auto-exposure** is part of the pipeline rather than a setting. The sky spans
roughly six thousand to one between noon and civil twilight and several more
orders of magnitude below that, so no fixed exposure can show both ends. The
bake emits a reference brightness per sun elevation and the renderer exposes
towards a mid-grey, capped at the dark end so the night stays night instead of
becoming amplified noise. The user's own exposure control is an offset on top,
in stops.

### Colour

Light is summed in **linear** space, always. Colour is interpolated in
**Oklab**, never sRGB, because Oklab's lightness axis matches perception: a
ramp interpolated there steps evenly to the eye, where an sRGB component lerp
bends lightness through the gamma curve and reads as pinched. Across a wide,
shallow gradient that is the most visible difference between this looking
professional and looking cheap.

Oklab is _not_, however, a cure for interpolating between complementary hues -
orange to deep blue desaturates through the middle in Oklab much as it does in
sRGB, because the straight line between opposing chroma vectors passes near the
neutral axis. Avoiding that is the ramp's job, not the colour space's: the
authored stops trace the real hue path, so neighbouring stops are close in hue.
This was found by a unit test that originally asserted the opposite, and both
properties are now pinned in `tests/unit/oklab.test.mjs`.

The conversions live only in `sky/oklab.js`; no other module converts a colour.
Output is tone-mapped once, converted to sRGB once, and dithered with blue
noise so that a 30-degree gradient across 2560 pixels does not band.

## Processes and windows

- **Main process.** Owns everything that touches the machine. Creates windows,
  enumerates monitors, performs the reparenting, watches power and session
  state, reads and writes the settings file. The only process with Node access.
- **Editor window.** An ordinary Electron window. Hidden rather than destroyed
  when closed, so reopening is instant and the wallpaper never restarts.
- **Wallpaper windows.** One borderless, transparent-capable, focusable-false
  window per enabled monitor, each parented to `WorkerW`, each loading
  `wallpaper.html` with its own crop rectangle. One window per monitor rather
  than one window spanning them all, because per-monitor DPI on a single
  oversized window is a long-standing Chromium headache, and because a monitor
  that is unplugged should take its window with it and nothing else.

The windows do not synchronise. They cannot drift, because each one computes
the scene from the same wall clock through the same pure function. This is
worth stating plainly because the instinct is to add a sync channel, and adding
one would be the bug.

### The custom scheme

`app/` is served from the application's own scheme (`dayandnight://app/`),
registered as a standard secure origin, exactly as Pixel Galaxy Studio serves
`pgs://app/`. `file://` is not a secure context and would cost module workers
and a well-behaved WebGL context. No local HTTP server ships.

### The bridge

`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. `preload.js`
exposes one frozen object with a named function per operation - no generic
"invoke anything" channel, no `ipcRenderer` in the renderer. Every message from a
renderer is validated in the main process against a schema before it is acted
on, because a renderer is the less trusted side even when we wrote it.

## The host

Making a window draw behind the desktop icons on Windows:

1. `FindWindowW("Progman", null)` - the Explorer desktop window.
2. `SendMessageTimeoutW(progman, 0x052C, ...)` - asks Explorer to spawn a
   `WorkerW` behind the icon layer.
3. `EnumWindows` for the `WorkerW` that has **no** `SHELLDLL_DefView` child.
   That one is behind the icons; the other is in front of them.
4. `SetParent(ourWindow, thatWorkerW)`.

All four live in `desktop/host-win32.js` and nowhere else. If step 3 finds
nothing - a future Windows build, a replacement shell, Explorer not running -
the module reports failure and the host falls back to a bottom-most
desktop-level window, which covers the wallpaper but keeps the product working
and visible. The fallback is a documented degraded mode, not a silent one: the
editor says which mode is active.

## Monitors and the span

The arithmetic lives in `app/engine/span.js` and has no Electron in it, which
is a deliberate split rather than a tidy one. Two things made it necessary.

**It has to be testable.** The four arrangements that break naive span code -
mixed DPI, a rotated screen, a vertical stack, an L-shape with a gap - are
hardware nobody is going to plug in, and before the split they could only be
reasoned about. Given a list of rectangles they are eight fixtures and 15
assertions. The one conversion that genuinely needs the OS, device-independent
pixels to physical ones, is injected: it cannot be computed, because
multiplying bounds by `scaleFactor` is wrong as soon as two screens have
different scales.

**It has to be the same arithmetic on both sides.** `desktop/monitors.js`
decides where each wallpaper window goes; the editor draws a preview of the
same span. Those were separate implementations, and a drift between them would
have shown up as the preview framing the sky differently from the wallpaper it
was previewing - which reads as the renderer being wrong. The shell reaches the
ES module through `require()`, which Node allows and which is verified inside
the packaged asar by `tools/verify-package.js`.

A gap between screens stays a gap. Closing it would move one screen's slice and
put the sun off its true azimuth there, so the sky simply continues across the
empty space and nobody sees that part of it; the editor says so rather than
leaving it to be discovered.

The **span** is the bounding rectangle of every enabled monitor in
virtual-desktop coordinates. The scene is composed for the span, and each
monitor's window renders the sub-rectangle it occupies. The sun's azimuth maps
across the full span, so on a three-monitor row the sun genuinely travels from
the left screen to the right over the day.

Monitors at different scale factors each get their own `pixelRatio`, so
features keep their apparent size rather than their pixel size. Gaps in the
arrangement - an L-shaped layout - are part of the span and simply are not
rendered; the scene behaves as though the missing region existed, because
otherwise the sun would jump as it crossed the gap.

The layout arithmetic is ported from Pixel Galaxy Studio's `ui/output.js`,
which has already met mixed DPI, rotation, vertical stacks and negative
coordinates.

## The pause policy

Every signal that says nobody is looking, reduced to one boolean and a reason.
The signals are a full-screen or exclusive application, a locked session, the
machine suspending, mains versus battery, and - since Milestone 2 - nobody
having touched the keyboard or mouse for a while.

**Idleness stands in for the display's power state**, and that is a deliberate
substitution rather than a shortcut. US-013 asks for the wallpaper to stop when
the display has powered down. Windows will say so, through `WM_POWERBROADCAST`
with `GUID_CONSOLE_DISPLAY_STATE`, but only to a window procedure - which means
registering for the notification and then subclassing a window to receive it.
That is the operating system's message pump calling into our process, inside
the module ADR 0002 deliberately keeps to a handful of straight-line calls, and
it would be the most dangerous code in the application.

Idle time answers the question the criterion is actually asking. The point is
that nobody is looking, and a dark display is one of two ways that happens; the
commoner one is somebody who walked away while the screen is still lit. One
number covers both. The default threshold is ten minutes because that is
Windows' own default for switching the display off on mains power, so in the
ordinary case the screen is already dark when the wallpaper stops. It is not
shorter on purpose: the sky moves fastest at sunrise, about a quarter of a
degree a minute, and a pause that resumed after five minutes could show a
visible jump.

**The reasons are ordered, not combined.** A locked laptop on battery with a
game running and nobody in the room is four signals at once, and the user is
told the one that explains the most. Suspending outranks everything because the
machine is leaving; being away is last, because it is inferred from a lack of
typing rather than observed.

The policy is testable because its two sources - Electron's `powerMonitor` and
the shell state from `host-win32.js` - are injected. Every branch is a fact
about somebody's machine that no test can produce, so with them as arguments
the whole policy is a table instead. The desktop tests go further and deliver a
real `lock-screen` event to the real watcher, then count the surface's own
render-loop ticks: zero while paused is what distinguishes a loop torn down
from one that runs and returns early, which is the whole of invariant 7.

**Occlusion is not part of it, and will not be.** Stopping when windows cover
the desktop entirely would need five new Win32 calls and a new DLL, polled over
every top-level window every two seconds - about 250 foreign calls a second,
all day. At the 8.56 % the wallpaper cost when that was scoped, it was worth
it. At 0.15 % the polling costs about what the pausing would save, and a
false positive stops the wallpaper while somebody is looking at it. ADR 0007
has the arithmetic and the condition under which it reopens.

A 24/7 process earns its place by not running. `desktop/pause.js` holds every
signal; the wallpaper windows render only when it says to.

| Signal                                  | Source                         | Action                 |
| --------------------------------------- | ------------------------------ | ---------------------- |
| Full-screen or exclusive application    | `SHQueryUserNotificationState` | Stop                   |
| Session locked or switched              | Electron `powerMonitor`        | Stop                   |
| Display powered down, system suspending | `powerMonitor`                 | Stop                   |
| On battery (configurable, default stop) | `powerMonitor`                 | Stop or reduce         |
| Desktop fully occluded by windows       | Window visibility              | Stop                   |
| Editor preview not visible              | Window state                   | Stop that preview only |

"Stop" means no frames and the render loop torn down, not a loop that runs and
returns early. Resume is a fresh `render()` at the current timestamp, which is
correct by construction - there is no state to restore.

## Cross-cutting

- **Configuration.** No environment variables at run time; the settings file is
  the configuration, validated against the schema on read, and a file that fails
  validation is renamed aside rather than deleted, with defaults loaded and the
  user told.
- **Errors.** A shader that fails to compile, a lost GL context, a missing
  `WorkerW`: each is reported to the editor as a named condition with a
  sentence the user can act on. Nothing is swallowed. A lost context is
  recreated and the frame re-rendered; nothing else needs to know, because
  there is no state to lose.
- **Logging.** Structured lines to stdout in development. In a packaged build,
  a ring buffer the user can save as a report from the About window - the same
  pattern as Pixel Galaxy Studio. Never a log file growing silently for a month.
- **Security model.** No server, no accounts, no personal data beyond a
  latitude and longitude the user typed. The threats that apply are local: an
  untrusted preset file (validated against a schema, and it carries data only,
  never code), an untrusted custom horizon PNG/WebP data URL (`skylineImage`,
  validated as PNG/WebP base64 within 750,000 characters and decoded in the
  renderer via canvas/GL texture with no filesystem paths sent over IPC), and
  the renderer-to-main boundary (named channels, shared `normalisePreset`
  payload validation in `desktop/main.js`). The security baseline in
  `AGENTS.md` still applies in full; most of it is simply not reachable here,
  and that is itself worth keeping true.

## Invariants

These are the rules a change must not break. They are checked in review and,
where a test can, in the suite.

1. **The scene is a pure function of `(preset, t, place, crop, pixelRatio)`.**
   No accumulated state, no `Date.now()` inside the engine, no timers, no
   random number that is not seeded from those inputs. Two calls with the same
   arguments produce identical pixels.
2. **The engine never touches the DOM, Electron, or the network**, and never
   decides when to draw.
3. **Every window computes the scene independently.** No synchronisation
   channel between wallpaper windows, ever.
4. **Colour is mixed in linear light and interpolated in Oklab**, and the
   conversions live only in `sky/oklab.js`.
5. **No setting can make the sun wrong.** Astronomical position is not
   user-facing; only the look is. A preset describes appearance, never geometry.
6. **A new setting is a default with a comment, a schema row with a hint, and a
   migration entry if it renames or changes the meaning of an existing key.**
7. **Pausing is tearing down the loop**, not skipping work inside it.
8. **`desktop/host-win32.js` is the only module that calls Win32.**

## Clouds

The first thing in this product that moves, which makes it the first thing that
argues with the way the product is cheap.

**The geometry.** Sampling noise by azimuth and elevation is the obvious
approach and looks wrong at once: the features stay the same size all the way
up, so the sky reads as a wall with a texture on it. Instead each layer is
intersected against a curved spherical atmospheric shell above Earth
(`earthR = 6371e3`), so layers shrink realistically toward the horizon, wrap
around it cleanly, and fade smoothly into distant air over `dir.y` clarity
rather than clipping horizontally at a flat tangent plane. Three layers at
7000, 2600 and 1200 metres differentiate by altitude morphology — wispy
wind-sheared cirrus at 7000 m versus fuller cumulus tufts below — and slide
past each other at rates their heights decide.

**The motion, and a correction made on 2026-11-12.** The field does two
things over time: it is carried by the wind, and it evolves, which is the noise's
third axis advancing. Both were wrong, and neither had been measured.

_Evolution was about five times too fast._ The comment on the constant said the
field became a different sky in twenty minutes. Measured with the wind off, so
that nothing moves and the only thing that can change the picture is the
evolution - the one quantity that needs no alignment to measure - the pattern
had lost half of what it shared with itself in **2.8 minutes** and was gone in
eight. Every octave samples the axis at twice the rate of the one below, so the
finest of four changes eight times faster than the coarsest, and the domain warp
feeds the change back into the sampling position. At the corrected 3600 s the
half-life is about 14 minutes for fine detail and 29 for the large features,
which is the way round clouds are: a cumulus lives about a quarter of an hour
and the sheet it sits in much longer.

_The wind ran the wrong way up._ The layers' multipliers were 0.55 at the top
and 1.9 at the bottom, so the low layer crossed the sky about twenty times
faster than the high one. A real atmosphere has wind that strengthens with
height, and the apparent speed of a cloud is its ground speed over its height,
so real layers move within a factor of a few of one another. They are now 1.5,
1.0 and 0.75, roughly 2.5, 4 and 7 degrees a minute overhead at the default
wind, and the depth still reads because nearer is still faster. **This half is
a judgement from meteorology, not a measurement.** The obvious measurement -
how much of the pattern survives under the wind - turned out not to be one: a
rigid-shift alignment cannot follow a flat plane seen through a wide projection,
so it scores a perfectly frozen, drifting field as having lost its pattern, and
the wind-on numbers from that attempt are not quoted.

A browser test now pins the evolution: wind off, the share of a pattern lost
after four minutes must stay under 45 % and after sixteen above it. At the old
rate it was 63 % lost at four; at the new, 21 %.

**The wind, added 2026-11-12.** Until then the drift was a constant speed in a
fixed direction - toward the west, forever - which, with a default view facing
south, sent every cloud across the screen sideways on a straight track: nearer
and faster in the middle, receding at the edges, in the same sense as the sun and
unlike the stars. It is now `sky/wind.js`: a velocity, and its integral.

The integral is the part that matters. A cloud is wherever the wind has carried
it, which for a wind that changes is the _integral_ of the velocity, and it has
to be a pure function of the clock (invariant 1) or two screens, or one screen
after a sleep, would disagree about where a cloud is. So the velocity is a
constant plus a few sinusoids, which integrate in closed form: the position at
any instant is evaluated directly, with no history. The velocity is a prevailing
wind from the latitude (easterly, westerly, easterly), three turning vectors with
periods of about three, five and seven days that share no factor, a daily cycle,
and two small gusts. Phases come from the place snapped to half a degree, with
integer arithmetic so that it is the same in every engine. A test differentiates
the position numerically and compares it with the velocity; another checks that
the mid-latitudes are westerly and the tropics easterly on average and that over
thirty days it blows from at least five of the eight directions and varies in
speed by more than three to one.

The drift is now a vector, wrapped per axis in lattice cells, and the signature
quantises the fastest layer along both. A diagonal wind changes both axes and so
redraws up to about 1.4 times as often as one along an axis. The simulation is a
simulation, but the engine can be handed a real wind: an optional series of
samples in the frame request, whose position is the exact piecewise-quadratic
integral of the linear interpolation between them. Outside the data the
simulation's increments continue from the series' ends, so the position is
continuous and a stale table falls back to the weather. The engine only receives
the table; fetching it is the host's job: `desktop/wind-feed.js` in the main
process asks MET Norway, on the user's consent only (ADR 0008), and hands the
same table to every surface and the editor over IPC. A forecast starts at the
current hour, so each new one is positioned with `continueSeries` to agree with
the last at the moment it arrives; without that the clouds would jump hourly.

**The lighting is not a rule about sunrises.** The clouds are lit by the sun's
own transmittance - the same value the sun and moon discs are drawn with -
which is already reddened by the long path through the atmosphere at a low sun,
and after dusk receive cool moonlight scattering scaled by lunar phase (`uMoonLit`).
A cloud lit edge-on at dawn therefore comes out the colour dawn is, with no
special case anywhere. Forward scattering through a Henyey-Greenstein phase
term gives the bright edge towards the sun; one directional density sample
toward the sun/moon stands in for self-shadowing (`1-tap` optical thickness)
with ambient sky bounce filling the shaded underside.

**Compositing without a second target.** A pass cannot sample the texture it
draws into, so the obvious version - read the sky, mix, write - needs another
full-size float target and a copy of the frame. `glBlendFunc(ONE, SRC_ALPHA)`
computes `source + destination * sourceAlpha`, so emitting the cloud's own
light as colour and its transmittance as alpha _is_ the compositing equation.
The clouds draw after the stars and the bodies, so a cloud in front of the moon
hides the moon.

### What clouds cost, and why they are still cheap

Everything until now has been nearly still, which is what lets the host skip
identical frames and is the whole reason a clear sky costs 0.15 % of a core
rather than 1.97 %. A layer that is never twice the same would have ended that.

It does not, because the field only translates and evolves. So "would this
frame differ from the last" is two scalars rather than a noise field, and the
frame signature answers it without evaluating an octave. The quantum is one
pixel of the fastest layer, which makes the redraw rate a stated number rather
than an emergent one: at the default wind, about **three redraws a second**
(it was four before the layers and the evolution were corrected) against one
every sixteen seconds for a clear sky, and against the twenty a second it would
have cost to animate honestly.

At the measured 0.09 % of a core per frame per second that is roughly 0.3 %,
against a budget of 2. **Measured end to end on 2026-11-04, at the old rate:**
the clouds cost 0.05 points of a core (Measurement, Milestones 3 and 4). Both
corrections lower the redraw rate and neither raises the cost of a frame, so
that figure can only have improved, but it has not been re-taken. The GPU side,
which this pass loads far more heavily than anything before it, has never been
measured at all.

`cloudCover` of zero skips the pass entirely, so a clear sky costs exactly what
it cost before clouds existed. A browser test checks that at the pixel level
rather than as an intention.

### Two bugs worth keeping

Both produced a picture, which is what made them worth recording.

**Precision.** The drift was first allowed to grow without limit from the Unix
epoch, on the reasoning that a number increasing slowly takes millennia to lose
precision. True in double precision, and irrelevant: the value reaches the
shader through a `float` uniform, where the epoch's magnitude resolves in steps
of four against a lattice measured in units of one. The sky came out visibly
tiled. The drift is now wrapped, and the noise is built to be periodic - exact
lacunarity of two, whole-number octave offsets, lattice index taken modulo a
period that doubles per octave - so the wrap is seamless rather than a jolt
every few days.

**Units.** The wrap was then applied in kilometres, while the shader divides
the sampled position by the layer's scale _and_ the preset's `cloudScale`. A
wrap at `PERIOD * scale` kilometres arrives at the noise as `PERIOD /
cloudScale` cells - 160 against a period of 256 - so the field wrapped a third
of the way through itself. Measured at the time: one step of 8.2 levels where
its neighbours moved 0.45. The conversion now happens before the wrap, so the
shader is handed an offset already counted in lattice cells.

## Planets and bright stars

`engine/astro/catalog.js` embeds a curated J2000 reference catalogue of 111
bright naked-eye stars (Orion, Ursa Major, Ursa Minor with Polaris, Cassiopeia,
Taurus/Pleiades, the Summer Triangle, Scorpius, Sagittarius, Leo, Virgo,
Boötes, and southern navigation stars such as Canopus, Alpha Centauri, Acrux,
and Achernar) with true RA/Dec, V-magnitude, and B-V colour index baked into
the leading entries of `buildStarCatalogue()` before procedural background filler
stars (`>= 2.9 mag`). Verified at the pixel for Orion and Sirius on winter
nights alongside red/blue B-V temperature ordering (`Betelgeuse` vs `Rigel`).

`engine/astro/planets.js` and the star pass. Mercury, Venus, Mars, Jupiter and
Saturn from the JPL approximate Keplerian elements (Table 1, 1800 to 2050, good
to a few arcminutes), as geocentric right ascension and declination of date, so
they go into the same sidereal-time arithmetic the stars use and rise, set and
turn with them. Distance and phase angle fall out of the same triangle and, with
the almanac's magnitude formulae, give each planet its real brightness: Venus
brilliant as a morning or evening star, Mars swelling and fading over two years.

They are drawn by the **star program** with one more attribute, a colour: a
nonzero tint is what says "this is a planet, not a star", and a planet twinkles
less (a disc averages out the air's shimmer, which is true), is a little larger
for the brightest, and is scaled by its own `planets` setting rather than the
stars' brightness, because a planet's brightness is a fact and a star's is a
look. Worked out on the CPU each frame into a small dynamic buffer, which is
five points.

**Checked against** one worked example in a textbook (Venus on 20 December 1992,
to a tenth of a degree and a thousandth of an AU), the oppositions and greatest
elongations everybody agrees on, and the distances in the news (Jupiter at 3.95
AU on 26 September 2022), over fifty years of elongations and the whole 1900 to
2100 range. In the editor they are checked at the pixel: the brightest thing the
planets add is Venus, where the same astronomy and projection put it.

**Not modelled:** light-time, aberration and nutation (arcseconds), the Earth's
offset from the barycentre (thousandths of a degree), Saturn's rings in its
brightness, and Uranus and Neptune. A planet's motion costs no extra redraws: it
is slower than the sidereal rotation the frame signature already follows.

## Weather

US-031, in `engine/sky/weather.js` and `WEATHER_FRAG`: fog, and rain or snow
falling through it. It is the seventh pass, after the skyline and before the tone
map, so it is in front of everything and is exposed with the rest of the frame.
It emits the premultiplied pair the clouds and the skyline do (light in the
colour, what is left of what is behind in the alpha), so fog is a veil and rain is
added light.

**Lit by the scene, not glowing.** Rain and snow are lit by the same ambient
sky the clouds and the silhouette are, so they are plain on a bright overcast
afternoon and nearly invisible on a dark night, which is what rain is. Near a
city they catch its lights, and the fog above it glows: `uCityGlow` is the same
lit fraction the windows use, with the same hour of the night.

**Fog** is thickest at the ground and thins with height, more slowly the denser
it is, and never quite nothing, so thick fog flattens the whole frame. Rain and
snow thicken it a little, which is half of why a wet day is grey.

**Falling things** are three layers each, far to near, placed in pixels of the
whole span scaled to a 1080-line screen: continuous across monitors and the same
in the editor's smaller preview. Rain is a column per cell with a streak per
repeat, sheared by the wind; snow is a soft disc per cell that sways as it falls.
The cell heights are in `weather.js` and the shader is built from them, so a
layer's speed in pixels a second is its rate times its cell and a test can say so.

**It is still a pure function of the instant.** Each layer's position is a phase,
the instant modulo that layer's period, taken in double precision on the CPU and
handed over as a fraction. Two screens, or one after a pause, draw the same rain
at the same moment.

**What it costs, which is the one real cost here.** A raindrop crosses the screen
in a second, so rain and snow change every frame and defeat the frame-skipping
that makes the rest of the product nearly free. The signature carries the phases
quantised to about a pixel, so a falling sky redraws every frame it falls and a
dry one or a foggy one not at all (a test asserts both: one distinct frame in a
second dry or foggy, twenty in a second of rain). It is paid only while it falls,
and the looks that use it say so in their hints. **Not measured** on a real GPU
or against NFR-1; the arithmetic is a few hashes a pixel per layer, which is
comparable to the clouds' pass, at twenty frames a second instead of three.

**Rain leans with the wind that carries the clouds**, the component across the
view, capped; snow leans less.

### Following the real forecast

`engine/sky/conditions.js`. The host hands the engine a series of the weather at
each hour of the forecast (`FrameRequest.conditions`), the way it hands over the
wind, and while there is one for the instant being drawn four settings -
`cloudCover`, `fog`, `precipitation`, `precipitationKind` - are taken from it
instead of from the preset. Linear between hours, so a pure function of the
clock; believed for an hour past its ends and then the user's own sky again, so a
stale forecast does not hold the sky and an unreachable provider changes nothing.

It is done by swapping the effective preset in for the length of one frame
(`DayNightEngine.render`) and in `signature()`, and putting the user's back, so
nothing is remembered between frames. When there is nothing to follow,
`effectivePreset` returns the very same object, so a day without it is on the old
path exactly. A browser test asserts that a forecast gives byte-for-byte the frame
the same four numbers set by hand give.

The weather comes out of the same response as the wind (`parseConditions` in
`desktop/wind-source.js`): cloud from `cloud_area_fraction`, rain from the hour's
`precipitation_amount` through a saturating curve, snow from the symbol or from
rain at freezing, fog from a fog symbol (the forecast has no fog amount, only the
symbol). Verified against a real response. The curve is written twice, in the
engine and in the CommonJS source, because one cannot import the other; a test
holds them equal.

## The horizon

US-032 asks for "a bundled skyline or mountain library, or the user's own PNG".
The library is **computed rather than bundled**, which is a departure from the
story and worth the paragraph.

Everything else in this product is arithmetic - the sky is scattering, the
stars are a catalogue, the clouds are noise on a plane. A folder of silhouette
PNGs would be the only painted thing in it, and would bring the three problems
that come with painted things: somebody has to license them, they have to ship,
and they have to be drawn at a resolution that is then stretched across a span
that might be three monitors wide. A computed ridgeline has none of those, and
it can be re-rolled - which turns "here are six skylines" into "here are all of
them", with a seed to walk through them. The user's own PNG is a different
feature and still worth having; it is not this one.

Four styles: nothing, two mountain ranges, a city, a treeline. Each is a
different kind of edge rather than a different picture, and anything else worth
having is one of these with different numbers.

**It is not black.** A real silhouette at dusk is very dark and not actually
black: it is lit by the whole sky above it, which is why a ridge against a red
sunset is a deep red-brown rather than a hole in the picture. So it is shaded
by the same ambient term the clouds use, at a very low albedo.

**Aerial perspective is what makes it deep.** The far mountain range is mixed
towards the colour of the sky just above the horizon - and that colour is
sampled twice, towards the sun and away from it, and interpolated across the
frame. One haze colour made the far range the same olive band all the way
along; two make a ridge below a sunset glow while the same ridge behind you
stays grey.

Two things the first version got wrong, both visible:

- **The far range was invisible.** Drawn shorter than the near one, as a
  distant range intuitively should be, it never showed: ridged noise clusters
  near its mean, so two ranges drawn the same way differ far less than their
  extremes suggest. It now has a high baseline and little variation while the
  near range has a low baseline and a lot - which is also how the eye reads
  distance, as a pale band with a dark ridge cutting into it.
- **The city was a comb.** Twenty-six slots around the whole horizon made each
  building fourteen degrees wide, so a default field of view held eleven of
  them. Seventy-two slots holds thirty, which is what a skyline looks like from
  across a river. (Since replaced; see below.)

The windows are the one part that changes through the day: a hash per window
decides both whether it is lit and how late it stays on, compared against a
threshold that rises through dusk, so they come on a few at a time and a
scattering are still on in the small hours. That threshold is in the frame
signature, because every probe is up in the sky where nothing happens when a
city switches its lights on - without it the lights would appear only when
something else forced a redraw.

The shape never moves, so unlike the clouds there is no CPU half to keep in
step with the shader, and the skyline costs no redraws at all.

### The city, as it is now

The city went through four versions, and the owner's verdict on each was the
same one: rectangles on rectangles. What was wrong was never one thing, and
what fixed it was several things at once, all in `SKYLINE_FRAG`:

- **Equal slots were the barcode.** Buildings stood in equal slots, so the eye
  saw a regular comb however the heights varied. The slots are now bounded by
  jittered edges (`edgeAt`): a building is between 0.3 and 1.7 slots wide, and
  the edges cannot cross. Finding which building a pixel is in costs two
  comparisons on the neighbours. The measured spread of widths in a render is a
  coefficient of variation of 1.4 and a tenth-to-ninetieth percentile ratio of
  ten; a regular grid is nothing.
- **A building is a podium, a tower and a crown**, not a box: up to three tiers
  stepping in as it climbs and not centred, a roof that is flat with a plant
  room, slanted, gabled, domed or spired, and a mast now and then. Each is a
  box or a sloped edge with exact pixel coverage (`boxCover`), so every edge is
  anti-aliased and a one-pixel spire is a faint line.
- **Walls take the sun.** A building is turned a little to the view, so it shows
  a broad face and a narrow side. The streets in a district run one way, so the
  turn is shared by a district (`pnoise` of azimuth); a seventh of buildings are
  turned at random. Each face's normal is a compass bearing, and it is lit by
  the sun if the sun is on its side of the building, in the sun's own colour
  (`transmittanceFor`, as the clouds use). So which wall is bright follows the
  sun round the sky through the day, and the default view - which faces the
  sun - sees mostly shade and the lit edges, where facing away shows warm
  walls. A test holds that: the city is measurably less dark against its sky
  facing away from the sun than towards it. Round towers shade smoothly across,
  because their normal turns with the surface.
- **Facades are made of something.** Glass, stone, brick or dark glass, each with
  an albedo and a window set in the wall. Glass shows the sky; stone has dark
  windows. The grid is drawn when a cell is wider than a pixel and fades to its
  average when it is not, so the same city is as bright at any size. Glass
  flashes the sun when a face is turned to throw it back at the viewer, which
  is only possible with the sun low.
- **Depth is four rows**, far to near: a far haze of towers, a middle row, a low
  belt of dense buildings that hides the feet of those behind it, and the near
  row, which is the only one allowed below the horizon. Below the horizon the
  facades sink into the dark the rows stand on, which stops the bottom of the
  picture reading as a fence.
- **Night.** Lit rooms as before, now on the faces, plus a warm glow at the foot
  from the street, floodlit crowns on some towers, and a red light on the
  tallest masts. The light is steady: a blink would be a function of time and
  would put the skyline in the frame signature at one redraw a second.
- **It is periodic.** The building index is taken modulo the number of slots, so
  the city is the same all the way round. The earlier versions had a seam where
  the hash restarted; a test compares one full turn apart.
- **3D perspective roofs and waterfront reflection.** `evalCity` offsets rooftops
  with 3D eaves/side-return perspective (`depthOff`) and draws a seawall and
  periodic shimmering river below `elevation = 0` that mirrors sunlit sky,
  skyline glow and city windows at low grazing angles.
- **Weather fog coupling.** `WEATHER_FRAG` evaluates city glow continuously
  across `elevation = 0` so low fog blooms naturally over lit waterfront districts
  without a hard horizon seam.

### Mountains, treeline, and custom PNG horizons

- **2.5D polar mountains (`evalMountains`).** Three mountain depth ranges derive
  ridge slopes in periodic azimuth/polar coordinates (`spur`/`couloir` creases)
  so ridge faces light by solar azimuth and moonlight, transition cleanly to snow
  above a timberline, collect valley mist between ridges, and sit above a calm
  reflective alpine lake.
- **Multi-layer organic treeline (`evalTrees`).** Overlapping spruce and
  broadleaf crowns silhouette against sky/twilight/moonlight with warm golden
  backlit rim glow above rolling mossy meadow foreground terrain (`lo = -1000.0`
  prevents horizon sub-pixel sky cracks).
- **Custom transparent PNG/WebP silhouettes (`skyline: "custom"`).** The user
  uploads an image in the editor (`app/ui/horizon-image.js`), validated and stored
  as a base64 PNG/WebP data URL (`<= 750_000` chars) on `preset.skylineImage`
  (excluded from compact share codes). Both preview and wallpaper hosts upload
  the RGBA bitmap via `engine.setHorizonPixels` into `uCustomHorizon`; the
  shader preserves sky pixels via alpha, lights silhouettes in linear light from
  sun/sky/moonlight and distance haze, illuminates warm RGB accent pixels
  after dusk via `uLights`, and mirrors the silhouette plus warm highlights in
  a rippled waterfront shoreline reflection below `-0.14°`. All `Preset` fields
  are validated in `desktop/main.js` through shared `normalisePreset` before
  pushing config to wallpaper surfaces.
- **Antisolar twilight & cloud fringe glow.** Below `0°` solar altitude during
  twilight, `SKY_FRAG` modulates the antisolar arch into Earth's cool cobalt
  shadow topped by a soft rose-pink Belt of Venus backscatter band. `CLOUD_FRAG`
  adds a low-sun fringe silver-lining boost along translucent broken cloud
  edges.

Cost: the shader is about five times the work per pixel of the old one, over
the bottom quarter of the frame only (the rest returns on the first test), once
per redraw. That is not measured on a GPU and is not expected to matter; it is
listed in the roadmap under things to measure.

## Share codes

A look as a short string (US-033), in the same shape as Pixel Galaxy Studio's:
a prefix, then base64url of deflate-raw of a small JSON document.

**A code carries the preset and nothing else.** Not where you are, not how
often the wallpaper redraws, not the theme. That is architecture invariant 5
arriving at its conclusion - a preset describes appearance and never geometry -
and it is the single most important property of the feature. A code that moved
somebody's location would be the worst bug this product could have: they paste
a string from a stranger and their sunrise is two time zones out, with the
application still insisting it shows the real sky. There is a test for it that
checks the decoded object's keys as well as its values.

**It is a difference, not a snapshot.** Only settings that differ from the
defaults go in, which keeps a code short and - more usefully - means a setting
added to the engine later is absent from an old code and takes its new default
rather than arriving undefined. A code made before clouds existed opens as a
clear sky.

**It goes through the settings validator.** A code arrives from outside, so a
value out of range in one reaches a shader exactly as fast as a value out of
range in a file. Rather than clamp twice, a decoded code is made into the
smallest honest settings document and read back through `readDocument`, so
there is one validator and one place to fix.

Two things the first version got wrong. Whitespace and punctuation were
stripped _after_ the prefix was looked for, so a code pasted as `"DAN1-abc."`
kept its prefix in the body - where `DAN1` is itself valid base64url and
decoded to nonsense. And the prefix was assumed rather than tried: base64url
can produce those four letters followed by a dash, so both readings are
attempted now, which costs one inflate of a few dozen bytes.

## Performance

The budget is NFR-1 in the PRD. Where it is spent, by design:

- The scattering table, the only physically-expensive work, is built once per
  process rather than per frame, because sun elevation is one of its axes.
  About 780 ms at start-up for a 288 KB table.
- A frame is one 3D texture fetch, two phase functions and a tone map.
- Default 20 fps, user-settable from 10 to 30. The goal is never stuttering
  while the user works, not a high frame rate. Clouds, when they arrive, are
  the only layer that would argue for more.
- The star catalogue is a static vertex buffer uploaded once. Glow and pulse
  are per-vertex functions of `t` and a per-star hash, so animating them costs
  nothing on the CPU.

Measured numbers go in this section as they are taken, with the machine and the
method. An unmeasured claim does not belong here.

### Measurement, Milestone 0 (2026-10-18)

**The budget is not met.** This is the open question Milestone 0 existed to
answer, and the answer is uncomfortable.

Machine: AMD Ryzen 5 3600 (6 cores, 12 threads), Windows 10, two screens,
WorkerW host attached, editor window hidden. Taken by `tools/measure-cost.js`,
which reads processor-seconds for every process of the application from the OS
and divides by wall time. CPU is quoted as a percentage of **one core**,
because that is the honest unit for a background task - the same figures are
twelve times smaller against the whole machine, which would flatter them.

| Scenario                               | CPU (% of one core) | Memory     | Processes |
| -------------------------------------- | ------------------- | ---------- | --------- |
| Wallpaper off, nothing drawing         | 4.54                | 360 MB     | 4         |
| Wallpaper on, 30 fps                   | 11.36               | 568 MB     | 6         |
| **Wallpaper on, 20 fps (the default)** | **8.56**            | **580 MB** | 6         |
| Wallpaper on, 10 fps                   | 5.50                | 589 MB     | 6         |
| Wallpaper on, 5 fps                    | 2.46                | 592 MB     | 6         |
| Wallpaper on, 1 fps                    | 4.97                | 596 MB     | 6         |

Against NFR-1's "under 2 per cent of one core, under 80 MB per screen": the
default costs **4.3 times the CPU budget** and roughly **3.5 times the memory
budget**, and ADR 0001's own estimate of 150-250 MB resident was optimistic by
more than a factor of two.

> Superseded by the Milestone 1 measurement below, which met the CPU budget.
> This section is kept because it is the reason the frame-skipping exists, and
> because two of its rows were contaminated and one of its assumptions was
> wrong - both of which the later section explains.

**What is solid and what is not.** The 10, 20 and 30 fps rows are consistent
and give a clean slope of about **0.29 % of one core per frame per second**
across two screens, or roughly 0.15 % per fps per screen. The 1 fps row (4.97)
sits above the 5 fps row (2.46), and the idle row (4.54) sits above 5 fps as
well; both are impossible, so those two samples are contaminated - most likely
by start-up work inside the settling window and by other activity on the
machine. **The floor has therefore not been measured reliably** and the
decomposition into "floor plus per-frame" is not yet trustworthy. The headline

- well over budget at the intended default - does not depend on those two rows.

**What this does and does not implicate.** It is not the sky: the Milestone 0
fragment shader is a vertical gradient with a dither, a handful of instructions
per pixel. The cost is Chromium presenting a frame per surface per tick, plus
whatever the floor turns out to be, and neither gets cheaper by drawing a
simpler sky. Drawing _less often_ does scale it, which is why 5 fps nearly
reaches the budget - but Milestone 3's clouds are the layer that needs frames,
so a low frame rate buys time rather than solving the problem.

This reopens ADR 0001 exactly as that decision said it would, and it does so at
the moment the decision intended: before any art has been built on the
assumption. The options are recorded in `docs/ROADMAP.md` under tech debt;
nothing further should be built on the Electron host until the owner has
chosen between lowering the frame rate, redrawing only when the scene has
meaningfully changed, moving the surfaces to a native host, or revising the
budget.

GPU time was **not measured**: there is no dependency-free way to read it on
Windows, and a figure derived from a frame counter would not be a measurement.

### Drawing only when the picture changes

The owner's answer to the above was to stop redrawing frames that are
identical, which is the first option in the roadmap's list.

`engine/signature.js` builds a value from everything the fragment shader
reads - the two gradient colours after exposure, quantised to the 8 bits a
display can actually show, plus the gradient's shape and the geometry. The
host keeps the last signature and presents a frame only when it changes. The
engine itself remembers nothing, so invariants 1 and 2 both hold: the
signature is a pure function, and the _host_ still decides when to draw.

Comparing colours rather than elapsed time or a rounded sun altitude avoids
choosing a threshold, which would have to be wrong somewhere - the sky changes
far faster at sunrise than at noon. This is exactly as sensitive as the display
is, and it follows the sky's own pace: nearly static through the night, every
frame through sunrise. Because consecutive drawn frames differ by at most one
quantisation step, "redraws rarely" and "looks continuous" are the same
statement rather than a trade-off.

Over 21 June at Denver, sampled at 20 fps:

|                          |           |
| ------------------------ | --------- |
| Ticks in a day at 20 fps | 1,728,000 |
| Frames actually drawn    | 5,432     |
| Reduction                | 99.7 %    |
| Average draws per second | 0.06      |

> **Correction, 2026-11-17: that table described a bug.** The signature was built
> from sky colours alone, and after dark no colour changes, so for the whole night
> it was the same value and the host drew one frame and then stood still: the
> stars did not turn, the moon did not climb, the twinkle did not shimmer, for
> eight or nine hours a night. A test even asserted that "the night sky is nearly
> static", describing the bug as a feature. It is fixed (`motionParts` in
> `engine/signature.js`): the stars by the sidereal angle while it is dark enough
> to see them, the moon and the sun by where they are, and the twinkle by four
> steps a second, each quantised to about a pixel so it costs a redraw when a
> person could see it move and not before.
>
> The honest figures, counted at 20 fps over 21 June at Denver: **134,828 frames
> drawn, 1.56 a second on average, with the default twinkle**, of which the twinkle
> is nearly nine tenths; **15,655, 0.18 a second, with the twinkle off**. At the
> measured 0.09 % of a core per frame a second, that is roughly 0.14 % more than
> the 0.44 % below, so about 0.6 %, which is inside the 2 % budget. **Estimated,
> not measured**: it needs `tools/measure-cost.js`, which opens windows. Every
> figure below that mentions a resting night sky was measured before this fix.

### Measurement, Milestones 3 and 4 (2026-11-04)

**The budget is still met, with the clouds and the horizon in.** The
configuration a user leaves running costs **0.44 % of one core** against a
budget of 2 %. This is the current figure; the Milestone 1 section below is
kept because it is what separated the two savings that got here.

Same machine, two screens, WorkerW host, default preset, 20 fps.

| Scenario                           | CPU (% of one core) | Spread | Working set | Processes |
| ---------------------------------- | ------------------- | ------ | ----------- | --------- |
| 20 fps, editor hidden, clear       | 2.41                | 1.05   | 766 MB      | 6         |
| 20 fps, editor hidden, full cloud  | 2.46                | 1.05   | 680 MB      | 6         |
| **Shipped: 20 fps, editor closed** | **0.44**            | 0.44   | 500 MB      | 5         |

The shipped row's windows were 0.46, 0.28, 0.44, 0.21 and 0.64 - every one
inside the budget, not just the median.

**The clouds cost 0.05 % of a core**, which is the answer to the question this
measurement existed for. The clouds are the first thing in the product that
moves, and moving is what frame-skipping trades on; the worry was that a sky
which never repeats would never skip. It still skips. A full overcast against a
clear sky is 2.46 against 2.41, inside the spread of either.

**ADR 0007 stands.** Occlusion detection would cost about what it could save at
this price, which was the decision's own condition for staying shut.

**The first attempt at this run was thrown away**, and the reason is worth
keeping: `measure-cost.js` summed `Get-Process`'s per-process CPU - a total
since each process started - and differenced the sums. A renderer exiting
mid-window took its whole lifetime out of the total, and one window read
**-29.88 % of a core**. It reported 8.02 % for the shipped scenario and that
ADR 0007 reopens, both of which were artefacts. The sampler differences per
pid now, over the processes alive at both ends of a window, and a window that
gained or lost one is reported as churn and makes the whole run unusable.
A negative reading was the visible half of that bug; the dangerous half was a
process _starting_ mid-window and inflating a figure with nothing to show for
it.

GPU time and GPU memory are still not measured. NFR-1's 4 % GPU line and its
80 MB per screen remain unverified rather than met.

### Measurement, Milestone 1 (2026-10-19)

**The budget is met, with an order of magnitude to spare.** The configuration a
user leaves running costs **0.15 % of one core** against a budget of 2 %. (This
was the figure until 2026-11-04; the clouds and the horizon have since taken it
to 0.44 %, which is above.)

Same machine as before: AMD Ryzen 5 3600 (6 cores, 12 threads), Windows 10, two
screens, WorkerW host attached, default preset, 20 fps. Taken by
`node tools/measure-cost.js --shipped`: five windows of 60 seconds per scenario
after 12 seconds of settling, the median reported and the spread reported beside
it so a figure cannot hide its own noise.

| Scenario                           | CPU (% of one core) | Spread | Working set | Processes |
| ---------------------------------- | ------------------- | ------ | ----------- | --------- |
| Milestone 0, 20 fps, editor hidden | 8.56                | -      | 580 MB      | 6         |
| 20 fps, editor hidden              | 1.97                | 1.36   | 761 MB      | 6         |
| **Shipped: 20 fps, editor closed** | **0.15**            | 0.13   | 488 MB      | 5         |

The shipped row's five windows were 0.18, 0.18, 0.15, 0.05 and 0.08, so the
whole band is inside the budget rather than only its middle.

**Two things changed since Milestone 0, and the middle row separates them.**

- **Skipping identical frames took 8.56 % to 1.97 %**, a factor of 4.3, with the
  editor hidden in both cases so that nothing else moved. That saving of 6.6
  points is the per-frame component disappearing: Milestone 0 measured the slope
  at about 0.29 % per fps across two screens, which puts the per-frame cost at
  the default near 5.8 points, and the two agree inside the noise of the older
  run. The frame-rate sweep corroborates it from the other direction - 30, 20,
  10, 5 and 1 fps now all land between 1.6 and 3.4 where Milestone 0 had 11.4
  falling to 2.5. The slope has collapsed, which is exactly what skipping
  predicts and what no other explanation does.
- **Closing the editor took 1.97 % to 0.15 %**, which is 1.82 points, or 92 % of
  everything that was left. The editor is not drawing while it is hidden - the
  preview loop tears down on `visibilitychange` - so this is Chromium holding a
  second renderer and its WebGL context alive, not a loop still running. It is
  also 273 MB of the working set.

**The Milestone 0 sweep was measuring the wrong thing**, which is worth stating
plainly because it is the kind of error that survives in a document for years.
Every row of that table was taken with the editor _hidden_, and a hidden editor
is a window nobody leaves open for a day. The sweep therefore charged the
product 1.8 points for something that is not part of it, on top of whatever the
sky cost. `--shipped` exists to measure the thing itself.

Three other method changes, all of them things the earlier run got wrong:

1. **Windows of 60 seconds, not 6.** At 2 % of one core a six-second window
   holds about a tenth of a processor-second of signal, which is the same size
   as the machine's own background activity. The first re-measurement attempt
   returned five scenarios that were statistically indistinguishable and a
   self-check that correctly refused to report any of them.
2. **"Below idle is impossible" is no longer true.** It was the right check when
   drawing cost something; once identical frames are skipped, a scenario that
   draws genuinely costs what the floor costs, so the tolerance now comes from
   the two scenarios' own spreads rather than from a fixed 0.2.
3. **That check is off in `--shipped` mode entirely**, because the first row
   there is not a floor - it is the hidden-editor scenario, which is _supposed_
   to cost more than the second.

**What this settles.** ADR 0001 stands. The host decision reopened when the
budget failed at Milestone 0, exactly as that ADR said it would, and it closes
here: Electron holds a 24/7 wallpaper inside the budget by a factor of 13, and
it does so without lowering the frame rate, which keeps Milestone 3's clouds
affordable. The native host in ADR 0001's option 2 remains possible and is no
longer needed.

**What is still not measured or not met.**

- **GPU time: not measured**, unchanged. There is no dependency-free way to read
  it on Windows and a figure derived from a frame counter would not be a
  measurement.
- **Memory is not the budgeted quantity.** NFR-1 asks for under 80 MB of _GPU_
  memory per screen; this tool reads working set, so that line of the budget is
  unverified rather than met. The 488 MB of working set across the shell and two
  surfaces is still roughly double ADR 0001's 150-250 MB estimate, which was
  optimistic and should be read as such.
- **Three screens, not two.** Milestone 2 re-measures with three active, which
  is where the per-surface component shows up properly.

### Drawing only when the picture changes
