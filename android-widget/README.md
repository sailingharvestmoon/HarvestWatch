# Harvest Watch forecast widget (Android)

A home screen widget for Android phones that sums up the weather forecasts: the same
forecast the app's Weather pages show. It's a small app of its own, built by GitHub from this
folder (it's not part of the Harvest Watch app). It needs no other apps and no sign-in.

## What it shows

From the top, as many parts as fit the size you give it:

| Part | From | Tap opens |
|---|---|---|
| The forecast place, the model and when the forecast was made (amber when it's over 3 h old, or "offline") | the hourly forecast | Weather |
| Forecast warnings in red: wind, gusts, thunderstorms, pressure falling fast | the forecast warnings (when they're turned on in the app) | Graphs |
| **Now** at the boat: wind, air temperature, sky, pressure and its trend (↑ ↓ →) | the 30-minute "Now" summary | Weather |
| The next **24 h of wind**: a bar per hour coloured as the forecast table, a tick for the gust, the direction and speed every 3 h, the night shaded, ϟ for thunderstorms, a blue line under rainy hours | the briefing's model (else ECMWF) | Graphs |
| **Today** and **Tonight** | the Daily Briefing | Briefing |
| **Tomorrow** | the Daily Briefing | Briefing |
| **Marine**: the NWS forecast for the boat's zone, the first two periods | the marine forecast | Marine |
| **Seas** and **Pressure** | the Daily Briefing | Graphs |
| **Next days** | the Daily Briefing | Briefing |
| **Tides**, **Sun** and the moon | the "Now" summary | Weather |
| **Other models**: whether they agree | the Daily Briefing | Graphs |

Sizes, roughly: 4×2 cells gives the place, Now and the wind; 4×3 adds today and tonight;
4×4 and taller add the rest. It follows the phone's light or dark mode. ↻ refreshes now.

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
- **Updating:** each change to this folder builds a new copy at the same link. Install it the
  same way; it goes over the old one and the widget stays where it is.
- **Where it reads from:** the weather documents the weather worker writes
  (`weather/harvest-moon`, `-briefing`, `-marine`, `-forecast`, `-wxstate`), straight from the
  boat's cloud database, which anyone can read, as the iPhone widget does. It writes nothing.
- **The signing key** (`app/harvestwatch-widget.jks`) is in the repo on purpose: Android installs
  an update only if it's signed with the same key, and GitHub builds it fresh each time. It signs
  nothing but this widget. Only install the widget from this repo's release.
- **Building:** `.github/workflows/android-widget.yml` builds it, publishes the release, then runs
  it on an Android emulator and adds the pictures (and any crash log) to the release.
  On a computer with Android Studio: open this folder, or run `./gradlew assembleRelease`.
