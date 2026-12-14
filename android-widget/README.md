# Harvest Watch forecast widget (Android)

A home screen widget for Android phones that sums up the weather forecasts: the same
forecast the app's Weather pages show. It's a small app of its own, built by GitHub from this
folder (it's not part of the Harvest Watch app). It needs no other apps and no sign-in.

## What it shows

Three pages, switched by the tabs at the bottom (Now, Days, Sea). Make the widget about
full height: touch and hold it, then drag its edges.

**Now**
- Forecast warnings in red (wind, gusts, thunderstorms, pressure falling fast: the ones turned on in the app)
- The Bahamas Met advisory for the region, in amber ("Stay in port · near-gale warning")
- Conditions now at the boat: wind, air temperature, sky, pressure and its trend
- The next 24 h of wind: a bar per hour coloured as the forecast table, a tick for the gust,
  the direction and speed every 3 h, the night shaded, ⚡ for thunderstorms, a blue line under rainy hours
- Today and Tonight, then the next five days, from the Bahamas Met forecast

**Days**: a line per period (Today, Tonight, then each day) from the Bahamas Department of
Meteorology's forecast for the region of the forecast place (Northern, Northwest, Central or
Southeast Bahamas): weather icon, an arrow the way the wind blows, the wind range coloured as
the forecast table, the chance of rain, temperature, and a second line for gusts and shifts
("becoming SW–W late at night").

**★ Take a closer look**: a day gets a star when, between 6 am and 9 pm:
- the models' highest winds are 8 kn or more apart (or 40% of the middle one, if more), or
- two models' wind directions are 100° or more apart (where the wind isn't light), or
- the models together are 100° or more, or 8 kn or more, off the Bahamas Met forecast shown.

The bottom of the page says which models, and how: "Tue HRRR 30 kn vs ICON 14", "Sat ECMWF NW vs GFS ESE".

**Sea**
- The Bahamas Met marine forecast for the region: winds, and seas by area (sheltered, open, the channels, Atlantic)
- The NWS marine forecast for the boat's zone
- Seas and pressure at the forecast place (from the Daily Briefing)
- Tides: the nearest station (with how far it is) and Nassau, the next three highs and lows each
- Sun and moon

Away from the Bahamas, the days come from the Daily Briefing instead, and the Bahamas Met parts are left out.
Tap any part to open that page of Harvest Watch. ↻ refreshes now. It follows the phone's light or dark mode.

## Install (once)

1. On the Android phone, open
   **https://github.com/sailingharvestmoon/HarvestWatch/releases/download/android-widget/HarvestWatch-widget.apk**
   (or the **Releases → Harvest Watch Android widget** page on GitHub, which also has pictures of it).
2. Open the downloaded file. Android asks once to allow your browser to install apps:
   **Settings → Allow from this source**, then back and **Install**. (It isn't from the Play
   Store, so Play Protect may ask too: **Install anyway**.)
3. Open **Harvest Watch** from the app list. It shows a preview with the latest forecast and an
   **Add the widget to the home screen** button. Or touch and hold an empty spot on the home
   screen → **Widgets** → **Harvest Watch** → drag it onto the screen.
4. To see more, touch and hold the widget and drag its edges.

## Good to know

- **Refreshing:** about every 30 minutes (Android's shortest; the forecast is made hourly), and
  whenever you tap ↻. With no signal it keeps showing the last copy, marked "offline".
- **Updating:** each change to this folder builds a new copy at the same link. The widget checks
  GitHub when you tap ↻ (or open the app) and shows **Update available · tap to install** when there's a newer one:
  tap it, open the download, and Install. It goes over the old one; the widget stays where it is.
- **Where it reads from:** the weather documents the weather worker writes
  (`weather/harvest-moon`, `-briefing`, `-marine`, `-forecast`, `-wxstate`, `-bahamas`), straight
  from the boat's cloud database, which anyone can read, as the iPhone widget does. Nassau's tides
  come from NOAA (twice a day) and the update check from GitHub's release page. It writes nothing.
- **The signing key** (`app/harvestwatch-widget.jks`) is in the repo on purpose: Android installs
  an update only if it's signed with the same key, and GitHub builds it fresh each time. It signs
  nothing but this widget. Only install the widget from this repo's release.
- **Building:** `.github/workflows/android-widget.yml` builds it, publishes the release, then runs
  it on an Android emulator and adds the pictures (and any crash log) to the release.
  On a computer with Android Studio: open this folder, or run `./gradlew assembleRelease`.
