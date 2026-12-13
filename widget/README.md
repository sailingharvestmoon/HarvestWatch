# Harvest Watch widget (iPhone)

For Android, see `android-widget/README.md`: a forecast widget built by GitHub.

A Home Screen and Lock Screen widget, run by the free **Scriptable** app.
The script is `widget/harvest-watch-widget.js` in this repo (not part of the app).

## What it shows

| Size | Shows | Tap |
|---|---|---|
| Small | Sailing/Motoring/Anchored, wind now (true, gust), the anchor watch (distance from the anchor / alarm radius, amber at 80%, red past it), when the boat last reported | A menu: switch the state, or open Harvest Watch |
| Medium | The same, plus depth, the next 12 h of wind (bars coloured as the forecast table, gust ticks; the dashboard's model) and **Sailing / Motoring / Anchored buttons** | A button switches to that state; anywhere else opens the menu |
| Large (and the taller size) | Medium plus the swing circle, 24 h of wind, the **generator and outboard hours and the Note button** (see below) and, on the taller size, the Daily Briefing's first lines | as Medium |
| Lock Screen (rectangular, inline, circular) | State, wind and the anchor watch in a line or two; a running generator or outboard timer (rectangular and inline) | The menu |

While a generator or outboard timer is running, the regular widgets show it too
(e.g. "Outboard 14:23", counting up).

The widget's **Parameter** box picks what it shows: empty for the above; **boat** for the
boat without the hours and notes (the Large size then has the briefing again); **jobs** for
only the hours and notes, at any size (below).

## Hours & notes

They're on the Large and taller widgets under the state buttons. For a widget with only them,
add another Scriptable widget (Script: Harvest Watch) and type **jobs** in its **Parameter** box.

| Size | Shows | Tap |
|---|---|---|
| Medium | Generator and Outboard rows: **Start/Stop timer** (red with the time running), quick adds (generator +1/4, +1/2, +1 h; outboard +10, +15, +30 min) and today's total; a **Note** button and the notes waiting | Each button does its thing; the engine's name adds any amount, or for another day |
| Large | The same, plus everything waiting for the morning (hours and notes, with times) | as Medium |
| Small | Today's hours, a running timer, notes waiting | A menu with all of it |
| Lock Screen | A running timer, or today's hours and notes waiting | The menu |

- **Timers:** Start when it goes on, Stop when it goes off. Stop shows the minutes, which you
  can change (if you forgot, put the real time), or discard. Both phones see the same timers.
- **While a timer runs** a notification ("Outboard on since 2:14 pm") stays in Notification
  Center until it's stopped; tap it to stop and log. It comes about 15 seconds after Start
  (iOS may not show one posted while Scriptable is on the screen), and if it's gone while the
  timer runs (swiped away, or never shown), the widget's next refresh puts it back. A Lock
  Screen widget shows the running timer all the time. Reminders follow after 30 min, then every 15
  (outboard), or after 2 h, then hourly (generator). Press and hold one for **Stop and log the
  time** or **Still on: remind me in 1 h**. They're on the phone that started the timer, and go
  away when it stops, on either phone (the other phone at its widget's next refresh).
- **Stopped moving? (outboard)** iOS doesn't let the widget follow the GPS, but each time it
  refreshes (every 5 to 15 minutes or so, iOS decides) it takes one location fix. Once the dinghy
  has gone somewhere, two fixes a few minutes apart in the same spot bring a notification:
  "Stopped? The outboard timer is still on" ("Back at Harvest Moon?" by the boat). Stopping then
  fills in the minutes up to when the phone stopped moving. It needs Scriptable to be allowed the
  location (iOS asks when you first start the outboard timer). Expect it 5 to 30 minutes after
  you stop, not at once; the reminders above are the dependable part.
- **Notes:** anything for the maintenance tracker - something to buy, a project, work you did,
  a question. The keyboard's microphone works for dictating.
- **No signal (in the dinghy, ashore):** everything is kept on the phone and sent at the next
  chance (the widget says "not sent yet" meanwhile).
- **Undo:** tap the widget (not a button) -> Undo, within 30 minutes.
- **At 6:33 am and 6:33 pm** a scheduled Claude session files it all into the maintenance tracker:
  hours onto the Generator and Outboard meters (as the tracker's own quick adds do), notes into
  To buy, Projects, the log (and the reminder it completes), or, if it isn't sure, Questions.
  Each change shows in the tracker's History. Use the widget *or* the tracker's quick-add buttons
  for a run, not both, or it's counted twice.
- **Siri (optional):** Shortcuts app -> + -> Dictate Text -> Run Script (Scriptable, Harvest Watch,
  Parameter: Dictated Text). Name it "Boat note": "Hey Siri, boat note".
- The entries go through the boat's cloud database (`inbox/`, `timers/`), which, like the boat's
  position, anyone with the address could read. Keep anything private out of the notes.
  They're cleared after two weeks.

With the Vesper off it says so ("Vesper off"), and with no signal it shows the last
copy, marked "offline".

Switching the state writes the same request as the app's Instruments switch
(`boatstate/<vessel>` want/wantAt); the Pi applies it within half a minute.

## Install (once)

1. Install **Scriptable** from the App Store (free).
2. Copy the script's text onto the iPhone (e.g. from the file on GitHub: Raw, select all, copy).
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
- **Updating the script:** copy the new version and paste it over the old one in Scriptable.
  (The script is plain ASCII - emoji are written as codes like `\u{2693}` - so copying it from
  Safari can't garble them.)
- **Signing in again:** if the password changes, the next switch (or hours, or note) asks again.
- **Open the tracker** from the hours menu: put your maintenance tracker's link in `TRACKER_URL`
  at the top of the script.
- If "Open Harvest Watch" goes to the wrong place, change `APP_URL` at the top of the script.
