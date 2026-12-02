# Changelog

Every change a user would notice. The format is
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- The walking skeleton: an Electron application that puts a live, computed sky
  on the Windows desktop behind the icons, on every connected screen.
- **The wallpaper host.** A window per monitor, parented to Explorer's
  `WorkerW` so it draws behind the desktop icons, with a documented fallback
  mode that keeps the product visible if the technique ever fails.
- **One sky across every screen.** The scene is composed for the whole monitor
  span and each screen renders the slice it occupies, so the picture is
  continuous across a multi-monitor desktop.
- **The editor**: a settings panel with a hint on every control, a live
  preview, a place to set latitude and longitude, and a light/dark/system
  theme on a sun-moon toggle.
- **The 24-hour time scrubber**, which paints the day's actual shape into the
  track - night, the twilight bands and daylight, in the colours the sky will
  really be - with sunrise and sunset marked, plus a date picker, a fast
  forward that runs a day in about thirty seconds, and a live readout of local
  time, sun altitude and azimuth.
- **Pausing** when the session is locked, the machine suspends, an application
  is running full screen, or the computer is on battery.
- Settings are kept in the OS app-data folder and written atomically, and can
  be saved out as a file.

- **Looks you can see before you pick them.** The preset list is a gallery
  now, with a picture of each one. They are all the same morning, so you are
  comparing the looks rather than the hour.
- **Undo and redo.** Ctrl+Z takes back any change and Ctrl+Y puts it back,
  including a whole slider drag in one press rather than forty. Typing in a
  text box keeps its own undo, as it should.
- **Share a look as a code.** A short string you can paste into a message,
  carrying everything about how a sky looks and nothing about where you are -
  so somebody else's code changes your colours and leaves your sunrise alone.
- **A horizon with realistic terrain, reflections, and custom PNGs (US-032).**
  Built-in landscapes now include a 3D-perspectived city skyline with detailed
  stone/brick/glass facades behind a seawall and shimmering waterfront river;
  three 2.5D sunlit mountain ranges with snowcaps, valley mist, and an alpine
  lake reflection; and a multi-layer spruce and broadleaf treeline over meadow
  terrain with backlit rim glow. You can also choose **Custom PNG** in the
  **Horizon** panel to upload your own transparent-sky silhouette PNG or WebP,
  which dims into night, picks up haze and moonlight, glows at warm window
  accents after dark, and mirrors across rippled shoreline water below.
- **Richer sky, clouds, Moon, and stars (US-004, US-005, US-030).** Cloud
  layers follow a curved atmosphere toward the horizon, separate high wispy
  cirrus from lower cumulus clouds, catch low-sun silver-lined edge glow and
  cast directional self-shadows away from the sun and moon, and scatter
  moonlight on clear and cloudy nights. Dusk twilight opposite the sun shows
  Earth's rising blue-grey shadow crowned by the warm rose **Belt of Venus**.
  The Moon displays subtle lunar maria and dark-side earthshine, bright stars
  and real constellations (Orion, the Big Dipper, Cassiopeia, the Southern
  Cross, Sirius, Vega, Arcturus, and more) appear at their real J2000
  coordinates with true star colours, and stars fade and redden realistically
  near the horizon through airmass extinction.
- **Clouds.** Three layers of them, drifting at their own speeds and lit by
  the real sun - so they turn gold from underneath at sunrise, flatten out at
  midday, and go blue-grey as the light leaves. They thin towards the horizon
  the way real ones do, because they are drawn on planes above you rather than
  painted on the sky. Off by default: a clear sky is still exactly as cheap as
  it was.
- **It remembers that it was on.** Close the settings window, restart the
  computer, and the sky comes back by itself instead of waiting to be switched
  on again. A settings file from before this existed counts as off, so nothing
  takes over a desktop unasked.
- **An About panel** with the version and the documents the build ships: the
  licence you agreed to, the disclaimers, what it does with your location, and
  whose work is in it. They are read from the application itself, so they work
  with no network and cannot change under you.
- **A tray icon**, so the application is reachable with no window open. It
  says what the wallpaper is doing, turns it on and off, opens this panel, and
  quits - which until now there was no way to do once you had closed the
  settings window.
- **Start with Windows.** Sign in and the sky is already there, without the
  settings window opening at every login. The checkbox asks Windows rather than
  remembering, so if you turn it off in Task Manager's Startup tab the box
  follows.
- **It stops when you are away.** After ten minutes with no keyboard or mouse -
  about when Windows turns most screens off anyway - the wallpaper stops
  drawing, and starts again the moment you come back. Adjustable, and the left
  end of the slider is never.
- **It says why it stopped.** A wallpaper that has paused now tells you whether
  that was the lock screen, a full-screen game, the battery, or you being away,
  instead of just saying "paused".
- **A Windows installer**, built with one command. It lets you choose where it
  goes rather than installing itself silently, and it carries the licence, the
  disclaimers, the privacy notice and the third-party notices next to the
  application.
- **The legal documents the product ships with**, in `licenses/`: what you may
  do with it, what it does with your location (nothing leaves your computer),
  and three things worth knowing before you leave a picture on a screen all
  day - image retention, that the sun and moon are decoration rather than an
  instrument, and that drawing behind your desktop icons relies on undocumented
  Windows behaviour that can stop working.

### Added

- **A guide, and a welcome.** About has a Guide: what the application does, what
  each panel is for, how the real weather works, the keyboard, and what to try if
  something looks wrong. The first time the application runs, a short card above
  the panels says the three things to do, with a button to the guide; it is not a
  dialog, it takes nothing over, and it never comes back once you have pressed
  Got it.
- **The planets.** Venus, Mars, Jupiter, Saturn and Mercury are in the sky where
  they really are tonight and as bright as they really are: Venus a blaze before
  dawn or after dusk, Mars orange, Jupiter steady and white, drifting against the
  stars from night to night and rising and setting with them. A **Planets** slider
  in the Stars panel scales their brightness, and zero leaves them out.
- **Weather: fog, rain and snow.** A new Weather section in the panel, with fog,
  what is falling and how hard. Fog is thickest at the ground and flattens the
  whole picture as it thickens, and a city's lights bloom in it after dark. Rain
  falls in three layers, leaning with the same wind that carries the clouds;
  snow drifts and sways in three more. Both are lit by the sky around them, so
  they show best by day and are nearly invisible on a dark night, except near a
  city, whose lights they catch. Three new looks use them: **City in the rain**,
  **Snowfall** and **Morning mist**. Rain and snow make the sky redraw every
  frame while they fall, so they cost more than any other setting; fog costs
  nothing extra.

### Fixed

- **Wallpaper surfaces now receive every look setting, not only exposure.** The
  desktop shell's IPC config validator previously forwarded only `exposure` to
  the wallpaper windows; it now shares `normalisePreset` with the editor so
  skyline styles, custom horizon PNGs, clouds, weather, stars, and grading all
  stay in sync with the editor preview.
- **The night sky now moves in the live wallpaper.** Since the first version the
  wallpaper drew one night sky and then stood still until morning: the stars did
  not turn, the moon did not climb and the stars did not twinkle, because after
  dark nothing about the colours changes and the wallpaper only redraws when
  something does. The stars now turn, the moon and sun move, and the stars
  shimmer, each redrawn only when you could see it move. The shimmer is the
  largest part of the cost: set **Twinkle** to zero if you would rather have the
  cheapest sky.

### Changed

- **Choosing a skyline from the list now saves and can be undone.** It did
  neither until you touched another control.
- **A city that looks like a city.** It was rectangles on rectangles, and then
  better rectangles. It is now four rows deep, the farther ones paler with the
  air in front of them, with a downtown where the towers gather and a low belt
  of dense buildings hiding the feet of the rest. Buildings are every width
  from slender to broad, and each is a podium and a tower and a crown: setbacks
  that step in as it climbs, roofs that are flat with a plant room, slanted,
  gabled, domed or spired, the occasional mast, and some towers are round.
  Buildings are turned a little to you, a district at a time as streets are, so
  you see a broad wall and a narrow side, and the sun reaches one and not the
  other: which wall is bright follows the sun through the day, and glass flashes
  it when the sun is low. Facades are glass, stone, brick or dark glass, with
  floors and windows you can see by day. At night the windows are lit rooms
  (some buildings dark, others busy, a floor on or off together, warm lamps and
  whiter offices and the odd blue screen), the foot of the city glows from the
  street, some towers are floodlit at the top, and the tallest masts carry a red
  light. Through the night the city thins out - most lights are off by two - and
  some come back before dawn.
- **Optionally, the real weather.** **Use the real weather** in the Clouds panel
  follows the weather where you are, from MET Norway's forecast, instead of the
  simulated one: the clouds move with the real wind, and cloud cover, rain, snow
  and fog follow the forecast hour by hour. The controls it sets are dimmed and
  show what it says while it is on, and your own come back when it is off. (It was
  called Use the real wind, and did only the first part.) It is off until you tick it, and it is the one thing in
  the application that uses the internet: it sends your location rounded to a
  tenth of a degree (about 11 km) and your IP address, about once an hour, and
  nothing else. If it cannot be reached the simulated weather carries on. A
  fixed **Wind from** direction still wins. The privacy notice, licence and
  hints say exactly this, and the data credit (MET Norway, CC BY 4.0) is shown
  in the panel while it is in use.
- **Wind that behaves like weather.** The clouds used to drift the same way, at
  the same speed, for ever - towards the west, which with a view facing south
  sent every one of them sideways across the screen in a straight line. By
  default the wind now wanders from day to day in direction and in speed around
  the prevailing wind for where you are, westerly in the mid-latitudes and
  easterly in the tropics, and the higher clouds are blown a little differently
  from the lower ones, as they are. It is a simulation, not a forecast. **Wind
  from** in the Clouds panel fixes a compass direction instead, so you can have
  the clouds coming towards you, going away, or crossing.
- **Stars are smaller, and the brightest no longer swell into discs.** The
  brightest star used to be three times the size of the faintest - eight
  pixels, which on a single screen was wider than the moon. It is now about
  half that. The editor's preview and the gallery's pictures also draw stars
  at the size they are on the wallpaper; before, any picture smaller than the
  wallpaper drew them far too large.
- **Clouds now behave like clouds.** They used to reshape themselves so fast
  that nothing recognisable at one moment was there five minutes later - a sky
  that boils rather than drifts - and the low clouds raced past the high ones
  about twenty times faster. A cloud now stays recognisably the same cloud for
  around ten minutes, the big sheets lasting longer than the small wisps, and
  the layers move at believable speeds relative to each other, higher air
  moving faster as it really does. The wallpaper also redraws a little less
  often, which makes it a little cheaper to leave running.
- **The editor is built to Material Design 3.** The brand it carries is built
  to one published design system, and this is it: rounded buttons that are a
  proper size to hit, taller text fields that show where you are by thickening
  their outline, a gentler way of showing what you are hovering, and a chosen
  look marked by filling its tile rather than ringing it. The settings panel
  is a little narrower and the text in it a little larger, because both are
  what the standard sets.
- **The editor is set in the brand's own type.** It used to borrow whatever
  Windows had. The headings are now in Jost, the face the logo beside them is
  drawn in, and everything you actually read is in Public Sans - a face made
  for paragraphs rather than for logos. Both ship with the application, so it
  looks the same on a machine that has never seen either.
- **The wallpaper now costs almost nothing to leave running.** It redraws only
  when the picture would actually differ, which for a sky is a few thousand
  times a day rather than nearly two million, and the result is 0.44 % of one
  CPU core across two screens - against a budget of 2 %, and against 8.5 %
  before the change. The frame rate did not have to be lowered to get there,
  and drifting cloud adds 0.05 points to it: a sky that never repeats still
  finds almost nothing worth redrawing.
- **The sun is now in the right place.** The Milestone 0 approximation has been
  replaced with the standard Meeus algorithms, which agree with the published
  worked examples to better than a thousandth of a degree - against the half a
  degree the product promises. In practice: solar noon is now correct to the
  minute rather than up to a quarter of an hour out, because the equation of
  time is accounted for, and sunrise is correctly a little earlier than the
  geometry alone would give, because light bends through the atmosphere.
- **The moon is computed too**, including its distance, the fraction of it that
  is lit, and the angle its crescent sits at - which depends on where you are
  standing, not only on where the moon is. Nothing draws it yet.

- **Stars.** Four thousand of them, turning about the celestial pole at the
  real sidereal rate for wherever you are - so they rise in the east, tilt by
  your latitude, and are circumpolar if you live far enough north. They
  twinkle more near the horizon than overhead, because that is where the air
  is thickest. They are added to the sky as light rather than painted over it,
  so they appear through twilight and vanish at dawn on their own.
- **The sun and the moon.** Both at their true positions and true angular
  size - about half a degree, which is far smaller than most people remember,
  so there is a control to draw them larger. The sun takes its colour from the
  air it shines through, which is why it yellows and then reddens as it
  descends, and the moon reddens the same way when it rises. Both set behind
  the horizon rather than fading out.
- **The moon's real phase**, drawn as geometry rather than as a picture: the
  terminator is the edge of a sphere's shadow in projection, so a crescent
  bows one way and a gibbous moon the other, and the whole figure leans the
  way it actually leans from where you are standing. The same crescent sits
  upright in the tropics and on its side in Norway.
- **A night sky that is not black.** Airglow - the faint light the upper
  atmosphere gives off, plus the glow of stars too faint to resolve - so the
  hours either side of midnight read as a dark blue sky rather than a dead
  rectangle. The control doubles as a light-pollution dial.

- **The grade**, over a sky that is already physically right. **Haze** for how
  much dust the air holds, which whitens the sky, widens the sun's glare and
  is most of what makes a sunset deep red rather than merely warm. A **colour
  cast in three stops** - day, twilight and night - so you can warm a sunrise
  without touching the middle of the day. And **saturation** and **contrast**,
  adjusted in a perceptual space so that raising saturation does not drag the
  hues around.
  The default grade is exactly neutral, so a fresh preset shows the sky the
  physics drew and nothing else.

- **Setting where you are.** Day and Night now guesses on first run from your
  computer's time zone - which names a place, so it gives a latitude as well
  as a longitude - and you can search a hundred-odd cities by name or country,
  or type coordinates straight in. Drag the sliders somewhere and it tells you
  the nearest city, so the numbers mean something.
  Nothing here touches the network. The time zone is already on your machine,
  and your address is not the application&rsquo;s business.

- **Seven looks to start from**, each a complete appearance over the same
  physical sky: Clear, Hazy, Desert night, Edge of town, Cinematic, Quiet and
  Wide horizon. Where you are and how often it redraws are not part of a look,
  so switching never moves your sky or changes what it costs. Change any
  control and it says Custom.

### Known limitations

These are real and are tracked in `docs/ROADMAP.md`; none of them is presented
as finished.

- **The constellations are not real.** The stars are generated rather than
  catalogued: the sky turns exactly as it should, but you will not find Orion
  in it. A real catalogue is a later change and needs no new rendering.
- **The sun's disc is off-screen at sunrise and sunset.** The view is as wide
  as it can be without the sky turning into a fisheye dome, and the sun rises
  and sets a little outside it. The glow is there throughout; the disc comes
  into frame later in the morning. Turning the view west with Facing shows a
  sunset in full.
- **Moonlight does not light the sky**, and the moon is drawn dimmer than life
  so its phase stays readable against a dark sky.
- **The clock shows your time, not the chosen place&rsquo;s.** Pick a city in
  another country and the sky is right for it, but the time beside it is still
  yours.
- **The city list is short** - about a hundred, accurate to a tenth of a
  degree. If yours is missing, the coordinate boxes take anything.
- **Deep twilight is darker than it should be.** The scattering model runs out
  of lit atmosphere about eight degrees below the horizon, so the blue glow
  that lingers towards the sunset through nautical twilight is missing. The
  airglow floor keeps it from being black.
- **Memory is about double what was estimated** - roughly 488 MB across the
  shell and two surfaces, against the 150-250 MB ADR 0001 guessed at. It is
  not the quantity the performance budget names, and the CPU side of that
  budget is met with room: 0.44% of one core on two screens against 2%, after
  frame-skipping removed 99.7% of the redrawing over a day. **GPU time and GPU
  memory are still unmeasured**, so those two lines of the budget are
  unverified rather than met.
