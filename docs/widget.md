# Harvest Watch widget (iPhone)

A Home Screen and Lock Screen widget, run by the free **Scriptable** app.
The script is `netlify/widget/harvest-watch-widget.js`, also served with the app at
`<app address>/widget/harvest-watch-widget.js`.

## What it shows

| Size | Shows | Tap |
|---|---|---|
| Small | Sailing/Motoring/Anchored, wind now (true, gust), the anchor watch (distance from the anchor / alarm radius, amber at 80%, red past it), when the boat last reported | A menu: switch the state, or open Harvest Watch |
| Medium | The same, plus depth, the next 12 h of wind (bars coloured as the forecast table, gust ticks; the dashboard's model) and **Sailing / Motoring / Anchored buttons** | A button switches to that state; anywhere else opens the menu |
| Large | Medium plus 24 h of wind and the Daily Briefing's first lines | as Medium |
| Lock Screen (rectangular, inline, circular) | State, wind and the anchor watch in a line or two | The menu |

With the Vesper off it says so ("Vesper off"), and with no signal it shows the last
copy, marked "offline".

Switching the state writes the same request as the app's Instruments switch
(`boatstate/<vessel>` want/wantAt); the Pi applies it within half a minute.

## Install (once)

1. Install **Scriptable** from the App Store (free).
2. On the iPhone, open the script's address in Safari, select all of the text, and copy it.
3. Open Scriptable → **+** (top right) → paste → tap the title at the top and name it
   **Harvest Watch** → Done.
4. Run it once in Scriptable (tap it): it shows the menu. Pick a state to try it; the first time
   it asks for your Harvest Watch email and password (the same as the app). Only a renewable
   sign-in pass is kept, in the iPhone keychain, never the password.
5. Add the widget: long-press an empty spot on the Home Screen → **Edit** → **Add Widget** →
   Scriptable → choose Small, Medium or Large → Add Widget. While it's still wiggling, tap it →
   **Script: Harvest Watch** → set **When Interacting** to **Run Script** (not Open Script) →
   tap outside.
6. Lock Screen: long-press the Lock Screen → Customize → Lock Screen → tap the widget area →
   Scriptable → pick a shape → tap it → Script: Harvest Watch.

## Good to know

- **Refreshing:** iOS decides when widgets refresh, usually every 5 to 15 minutes. It's for a
  glance. The ntfy alarms remain the ones to count on.
- **After a switch** Scriptable opens briefly, sends it, and closes; a notification confirms.
  The widget shows the new state at its next refresh (as "Sailing…" until the boat confirms).
- **Updating the script:** copy it again from the same address and paste it over the old one.
  (The script is plain ASCII - emoji are written as codes like `\u{2693}` - so copying it from
  Safari can't garble them.)
- **Signing in again:** if the password changes, the next switch asks again.
- If "Open Harvest Watch" goes to the wrong place, change `APP_URL` at the top of the script.
