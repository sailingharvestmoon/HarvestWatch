// Harvest Watch widget for iPhone, run by the free Scriptable app.  HARVEST_WATCH_WIDGET v2
// =========================================================================================
// Install: Scriptable (App Store) -> + -> paste all of this -> name it "Harvest Watch".
// Then long-press the Home Screen (or Lock Screen) -> + -> Scriptable -> pick a size ->
// tap the widget while it wiggles -> Script: Harvest Watch.  (Full steps: widget/README.md in the repo.)
//
//   Small       wind now, the anchor watch, the boat's state. Tap: switch the state.
//   Medium      + depth, the next 12 h of wind, and Sailing / Motoring / Anchored
//               buttons - tap one to switch.
//   Large       + the next 24 h and the morning briefing's first lines.
//   Lock Screen wind and the anchor watch, in a line or two. Tap: switch the state.
//
// HOURS & NOTES - on the Large and taller widgets they sit under the state buttons: a
// start/stop timer and quick-add buttons for the generator and the outboard, and a button
// for a quick note (a project, something to buy, work done). For a widget with only those,
// type   jobs   in its Parameter box (any size); type   boat   for the boat without them.
// They're kept on the phone first, so they work with no signal in the dinghy, and sent
// when there is. At 6:33 am and 6:33 pm Claude files them into the
// maintenance tracker: hours onto the meters, notes into To buy, Projects, the log...
//
// Reading needs nothing: the boat's data is public to read. Switching the state, hours and
// notes need your Harvest Watch sign-in, asked for once and kept in the iPhone's keychain
// (only the sign-in's renewable pass is kept, never the password).
//
// iOS decides when widgets refresh - usually every 5 to 15 minutes. It's for a glance:
// the ntfy alarms are the ones to count on.

const APP_URL = 'https://harvestwatch.sailingharvestmoon.workers.dev/';   // Harvest Watch's address
const TRACKER_URL = '';        // your maintenance tracker's claude.ai link, for "Open the tracker" (kept out of the public repo)
const PROJECT = 'harvest-moon-watch', VESSEL = 'harvest-moon', BOAT = 'Harvest Moon';
const FB_API_KEY = 'AIzaSyCC_GubRIr1TV6pGHs0FgV7BoYfzQGuANE';               // public by design, as in the app
const FSB = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const STATES = ['sailing', 'motoring', 'anchored'];
const LABEL = { sailing: 'Sailing', motoring: 'Motoring', anchored: 'Anchored' };
const ICON = { sailing: '\u{26F5}', motoring: '\u{2699}\u{FE0E}', anchored: '\u{2693}' };
const KC_REFRESH = 'harvestwatch.refresh', KC_EMAIL = 'harvestwatch.email';
// The engines without an hour meter. quick: the widget's buttons, in minutes. While a timer
// runs, a notification stays on the Lock Screen, and a reminder comes after remind minutes,
// then every `every` minutes, until it's stopped (or "remind me in 1 h").
const ENGINES = {
  generator: { label: 'Generator', short: 'Gen', quick: [[15, '+\u{BC} h'], [30, '+\u{BD} h'], [60, '+1 h']], remind: 120, every: 60 },
  outboard: { label: 'Outboard', short: 'Outboard', quick: [[10, '+10m'], [15, '+15m'], [30, '+30m']], remind: 30, every: 15 },
};
const FILE_AT = [[6, 33], [18, 33]];   // Claude files the hours and notes into the tracker at 6:33 am and 6:33 pm

//  colours (light, dark) 
const C = {
  bg: Color.dynamic(new Color('#f4f1ea'), new Color('#0f1923')),
  card: Color.dynamic(new Color('#ffffff'), new Color('#1a2632')),
  ink: Color.dynamic(new Color('#14212d'), new Color('#e8eef3')),
  muted: Color.dynamic(new Color('#5f6f80'), new Color('#91a6b8')),
  accent: Color.dynamic(new Color('#1f6f9a'), new Color('#4fa3d6')),
  ok: Color.dynamic(new Color('#2c8a5c'), new Color('#3fbf7f')),
  warn: Color.dynamic(new Color('#c2841b'), new Color('#e2a63c')),
  bad: Color.dynamic(new Color('#c6372c'), new Color('#f0584c')),
  stateBg: { sailing: new Color('#1f6f9a'), motoring: new Color('#c47f2a'), anchored: new Color('#2c8a5c') },
};
// PredictWind-style wind colours by knots (as the app's table)
const BANDS = [[0, '#7fb8ea'], [5, '#5aa7e6'], [8, '#3fbf9a'], [11, '#7dd35a'], [14, '#d8e04a'], [17, '#f2b33a'], [21, '#ee7d32'], [25, '#e0482e'], [30, '#b8233d'], [35, '#8a1f5a']];
const bandColor = kn => new Color((BANDS.filter(b => kn >= b[0]).pop() || BANDS[0])[1]);

//  small helpers 
const val = f => f == null ? null : 'doubleValue' in f ? +f.doubleValue : 'integerValue' in f ? +f.integerValue
  : 'stringValue' in f ? f.stringValue : 'booleanValue' in f ? f.booleanValue : null;
const compass = d => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(((d % 360) + 360) % 360 / 22.5) % 16];
function feetBetween(la1, lo1, la2, lo2) {
  const R = 6371000, r = Math.PI / 180;
  const a = Math.sin((la2 - la1) * r / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 3.28084;
}
function ago(ms) {
  if (!ms) return '';
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return m < 1 ? 'now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
}
const clock = ms => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

async function getDoc(path) {
  try {
    const r = new Request(`${FSB}/${path}`); r.timeoutInterval = 15;
    const j = await r.loadJSON();
    return j && j.fields ? j.fields : null;
  } catch (e) { return null; }
}

//  the data, with the last good copy kept for when there's no signal 
async function load(withForecast) {
  const [tel, pos, al, bs, br] = await Promise.all([getDoc(`telemetry/${VESSEL}`), getDoc(`vessels/${VESSEL}`),
    getDoc(`alarms/${VESSEL}`), getDoc(`boatstate/${VESSEL}`), withForecast ? getDoc(`weather/${VESSEL}-briefing`) : null]);
  const D = { fetched: Date.now(), offline: !(tel || pos || al || bs) };
  if (tel) D.wind = { tws: val(tel.windSpeedTrueKn), twd: val(tel.windDirTrueDeg), gust: val(tel.gustKn), depth: val(tel.depthFt), sog: val(tel.sogKn), at: val(tel.updatedAt) };
  if (pos && al) {
    const lat = val(pos.bowLat) != null ? val(pos.bowLat) : val(pos.lat), lon = val(pos.bowLon) != null ? val(pos.bowLon) : val(pos.lon);
    D.anchor = { armed: !!val(al.armed), radius: val(al.radius) || 0, at: val(pos.timestamp) };
    if (D.anchor.armed && lat != null && val(al.anchorLat) != null) {
      const la0 = val(al.anchorLat), lo0 = val(al.anchorLon), r = Math.PI / 180;
      D.anchor.dist = feetBetween(la0, lo0, lat, lon);
      const y = Math.sin((lon - lo0) * r) * Math.cos(lat * r), x = Math.cos(la0 * r) * Math.sin(lat * r) - Math.sin(la0 * r) * Math.cos(lat * r) * Math.cos((lon - lo0) * r);
      D.anchor.brg = (Math.atan2(y, x) / r + 360) % 360;          // from the anchor to the bow
    }
  }
  if (bs) {
    D.state = { state: val(bs.state), since: val(bs.since), src: val(bs.src), want: val(bs.want), wantAt: val(bs.wantAt) };
    const s = D.state;
    D.state.pending = s.want && s.want !== s.state && (s.wantAt || 0) > (s.since || 0) + 1000 && Date.now() - s.wantAt < 10 * 60000;
  }
  if (withForecast) {
    let model = br ? val(br.model) : null, B = null;
    try { B = br && val(br.data) ? JSON.parse(val(br.data)) : null; } catch (e) {}
    if (B) {
      const sec = {}; (B.sections || []).forEach(x => { sec[x.h.split(' (')[0]] = x.t; });
      D.briefing = { title: String(B.title || '').split(' \u00B7 ')[0], lines: (B.sections || []).slice(0, 4).map(x => `${x.h}: ${x.t}`), sec };
      model = model || B.model;
    }
    try {
      const f = await getDoc(`weather/${VESSEL}-forecast`), F = f && val(f.data) ? JSON.parse(val(f.data)) : null;
      if (F) {
        const ids = Object.keys(F.models || {}).filter(k => F.models[k].ok && F.models[k].h);
        const id = ids.includes(model) ? model : ids.includes('ecmwf') ? 'ecmwf' : ids[0];
        if (id) {
          const h = F.models[id].h, nowL = new Date(Date.now() + (F.off || 0) * 1000).toISOString().slice(0, 13) + ':00';
          let i0 = F.time.findIndex(t => t >= nowL); if (i0 < 0) i0 = 0;
          const n = Math.min(24, F.time.length - i0);
          D.fc = { model: id.toUpperCase(), hours: Array.from({ length: n }, (_, k) => ({
            t: F.time[i0 + k], ws: h.wind_speed_10m[i0 + k], wg: h.wind_gusts_10m ? h.wind_gusts_10m[i0 + k] : null, wd: h.wind_direction_10m ? h.wind_direction_10m[i0 + k] : null })) };
        }
      }
    } catch (e) {}
  }
  const fm = FileManager.local(), path = fm.joinPath(fm.cacheDirectory(), 'harvest-watch-widget.json');
  if (D.offline) {
    try { const old = JSON.parse(fm.readString(path)); old.offline = true; return old; } catch (e) { return D; }
  }
  try {
    if (!withForecast && fm.fileExists(path)) { const old = JSON.parse(fm.readString(path)); if (old.fc) D.fc = old.fc; if (old.briefing) D.briefing = old.briefing; }
    fm.writeString(path, JSON.stringify(D));
  } catch (e) {}
  return D;
}

//  signing in and switching the state 
async function signIn() {
  const a = new Alert();
  a.title = 'Sign in to Harvest Watch';
  a.message = 'Once, to switch Sailing / Motoring / Anchored and send hours and notes from the widget. The same email and password as the app. Only a renewable pass is kept, in the iPhone keychain.';
  a.addTextField('Email', Keychain.contains(KC_EMAIL) ? Keychain.get(KC_EMAIL) : '');
  a.addSecureTextField('Password', '');
  a.addAction('Sign in'); a.addCancelAction('Cancel');
  if (await a.presentAlert() === -1) return null;
  const email = a.textFieldValue(0).trim(), password = a.textFieldValue(1);
  const r = new Request(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_API_KEY}`);
  r.method = 'POST'; r.headers = { 'Content-Type': 'application/json' };
  r.body = JSON.stringify({ email, password, returnSecureToken: true });
  let d = null; try { d = await r.loadJSON(); } catch (e) {}
  if (!d || !d.idToken) {
    const m = (d && d.error && d.error.message) || 'no answer';
    await say('Not signed in', /INVALID|EMAIL|PASSWORD/.test(m) ? 'Wrong email or password.' : 'Sign-in failed: ' + m);
    return null;
  }
  Keychain.set(KC_REFRESH, d.refreshToken); Keychain.set(KC_EMAIL, d.email || email);
  return d.idToken;
}
// quiet: from a widget refresh, which can't ask anything - no pass means no token.
async function idToken(quiet) {
  if (!Keychain.contains(KC_REFRESH)) return quiet ? null : signIn();
  const r = new Request(`https://securetoken.googleapis.com/v1/token?key=${FB_API_KEY}`);
  r.method = 'POST'; r.headers = { 'Content-Type': 'application/x-www-form-urlencoded' }; r.timeoutInterval = 15;
  r.body = 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(Keychain.get(KC_REFRESH));
  let d = null; try { d = await r.loadJSON(); } catch (e) {}
  if (d && d.id_token) { if (d.refresh_token) Keychain.set(KC_REFRESH, d.refresh_token); return d.id_token; }
  if (r.response && r.response.statusCode === 400) { Keychain.remove(KC_REFRESH); return quiet ? null : signIn(); }   // pass revoked
  return null;
}
async function setState(state) {
  if (!STATES.includes(state)) return false;
  const token = await idToken();
  if (!token) { await say('Not sent', "Couldn't sign in, so the boat wasn't told."); return false; }
  const r = new Request(`${FSB}/boatstate/${VESSEL}?updateMask.fieldPaths=want&updateMask.fieldPaths=wantAt`);
  r.method = 'PATCH'; r.headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
  r.body = JSON.stringify({ fields: { want: { stringValue: state }, wantAt: { integerValue: String(Date.now()) } } });
  try { await r.loadJSON(); } catch (e) {}
  const code = r.response ? r.response.statusCode : 0;
  if (code === 200) return true;
  if (code === 401 || code === 403) { Keychain.remove(KC_REFRESH); await say('Not sent', 'The sign-in was refused. Tap again to sign in.'); return false; }
  await say('Not sent', code ? `The cloud answered ${code}.` : 'No internet just now.');
  return false;
}
async function say(title, msg) { const a = new Alert(); a.title = title; a.message = msg; a.addAction('OK'); await a.presentAlert(); }
async function notify(title, body) { try { const n = new Notification(); n.title = title; n.body = body; await n.schedule(); } catch (e) {} }

//  hours & notes
// Everything is kept on the phone first (a small file: the timers, and an outbox of what
// still has to go), then sent to the cloud database: one document per entry in inbox/,
// and the running timers in timers/<vessel> so both phones see them. Claude reads inbox/
// each morning and files it into the maintenance tracker; entries are cleared after two weeks.
const pad2 = n => String(n).padStart(2, '0');
const dayStr = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const r2 = x => Math.round(x * 100) / 100;
function minText(min) {            // 18 -> "18 min", 75 -> "1 h 15 min", 120 -> "2 h"
  min = Math.round(min);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}
const amountText = (eng, min) => eng === 'outboard' ? minText(min) : `${r2(min / 60)} h`;   // the outboard in minutes, the generator in hours
function fsFields(o) {
  const f = {};
  for (const [k, v] of Object.entries(o)) {
    if (v == null) continue;
    f[k] = typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { booleanValue: v }
      : Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  return f;
}
function fromFields(f) { const o = {}; for (const k in f || {}) o[k] = val(f[k]); return o; }
function jobsPath() { const fm = FileManager.local(); return fm.joinPath(fm.documentsDirectory(), 'harvest-watch-jobs.json'); }
function readLocal() {
  try {
    const fm = FileManager.local(), p = jobsPath();
    if (fm.fileExists(p)) { const j = JSON.parse(fm.readString(p)); return { timers: j.timers || {}, outbox: j.outbox || [], sent: j.sent || [], last: j.last || null, rem: j.rem || {}, trk: j.trk || null }; }
  } catch (e) {}
  return { timers: {}, outbox: [], sent: [], last: null, rem: {}, trk: null };
}
function writeLocal(L) {
  L.sent = L.sent.filter(e => Date.now() - e.at < 3 * 86400000).slice(-40);
  try { FileManager.local().writeString(jobsPath(), JSON.stringify(L)); } catch (e) {}
}
function newEntry(fields) {
  const at = Date.now();
  return Object.assign({ id: `${VESSEL}-${at}-${Math.random().toString(36).slice(2, 7)}`, vessel: VESSEL, at, day: dayStr(at),
    tz: -new Date(at).getTimezoneOffset(), src: 'widget' }, fields);
}
async function send(r) {           // -> the HTTP status, or 0 for no answer (no signal)
  r.timeoutInterval = 15;
  try { await r.loadJSON(); } catch (e) {}
  return r.response && r.response.statusCode ? r.response.statusCode : 0;
}
// Sends the outbox. quiet: from a widget refresh (never asks to sign in).
// Stops at the first request that gets no answer; the rest wait for the next try.
async function flush(L, quiet) {
  if (!L.outbox.length) return true;
  const token = await idToken(quiet);
  if (!token) return false;
  const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, keep = [];
  let offline = false;
  for (const op of L.outbox) {
    if (offline) { keep.push(op); continue; }
    let r, ok = false;
    if (op.op === 'entry') {
      const f = Object.assign({}, op.e); delete f.id;
      r = new Request(`${FSB}/inbox?documentId=${op.e.id}`); r.method = 'POST'; r.headers = auth; r.body = JSON.stringify({ fields: fsFields(f) });
      const c = await send(r); ok = c === 200 || c === 409;                      // 409: it got there on an earlier try
      if (ok) L.sent.push(op.e); else if (!c) offline = true;
    } else if (op.op === 'timer') {
      r = new Request(`${FSB}/timers/${VESSEL}?updateMask.fieldPaths=${op.eng}&updateMask.fieldPaths=${op.eng}At`);
      r.method = 'PATCH'; r.headers = auth; r.body = JSON.stringify({ fields: fsFields({ [op.eng]: op.start || 0, [op.eng + 'At']: op.at }) });
      const c = await send(r); ok = c === 200; if (!c) offline = true;
    } else if (op.op === 'delete') {
      r = new Request(`${FSB}/inbox/${op.id}`); r.method = 'DELETE'; r.headers = auth;
      const c = await send(r); ok = c === 200 || c === 404; if (!c) offline = true;
    } else ok = true;                                                            // unknown: drop it
    if (!ok && r && r.response && (r.response.statusCode === 401 || r.response.statusCode === 403)) Keychain.remove(KC_REFRESH);
    if (!ok) keep.push(op);
  }
  L.outbox = keep; writeLocal(L);
  return !keep.length;
}
// The timers, each { start (ms, 0 = off), at (when it last changed) }: the phone's own
// and the cloud's, whichever changed last.
// A timer stopped (or restarted) on the other phone: this phone's reminders for it go.
async function loadTimers(L) {
  const T = {}, f = await getDoc(`timers/${VESSEL}`), R = f ? fromFields(f) : {};
  let gone = false;
  for (const eng in ENGINES) {
    const mine = L.timers[eng] || { start: 0, at: 0 }, theirs = { start: +R[eng] || 0, at: +R[eng + 'At'] || 0 };
    T[eng] = theirs.at > mine.at ? theirs : mine;
    if (L.rem[eng] && L.rem[eng] !== T[eng].start) { await clearReminders(eng); delete L.rem[eng]; gone = true; }
  }
  if (L.trk && L.trk.start !== T.outboard.start) { L.trk = null; gone = true; }
  if (gone) writeLocal(L);
  return T;
}

// While a timer runs: a notification that stays on the Lock Screen and in Notification
// Center until the timer stops ("Outboard on since 2:14 pm"), and reminders after remind
// minutes, then every `every` minutes. Each has "Stop and log" and "remind me in 1 h"
// (press and hold it). They're on the phone that started the timer, and cleared when the
// timer stops, on either phone (the other phone at its widget's next refresh).
// A notification posted while Scriptable is open on the screen may never show, so the "on
// since" one is set for a few seconds after the start, and each widget refresh puts it back
// if it's gone (not showing, or swiped away) while the timer still runs.
const REPEATS = 8, RUN_DELAY = 15000;
const remIds = eng => [`hw-run-${eng}`, `hw-still-${eng}`, `hw-timer-${eng}`, ...Array.from({ length: REPEATS }, (_, k) => `hw-timer-${eng}-${k}`)];
async function clearReminders(eng) {
  try { await Notification.removePending(remIds(eng)); } catch (e) {}
  try { await Notification.removeDelivered(remIds(eng)); } catch (e) {}
}
function stopActions(n, eng) {
  n.openURL = runUrl({ do: 'stop', eng }); n.threadIdentifier = `hw-${eng}`;
  n.addAction('Stop and log the time', runUrl({ do: 'stop', eng }));
  n.addAction('Still on: remind me in 1 h', runUrl({ do: 'snooze', eng }));
}
async function runningNote(eng, start, at) {
  const n = new Notification(); n.identifier = `hw-run-${eng}`;
  n.title = `\u{23F1}\u{FE0E} ${ENGINES[eng].label} on since ${clock(start)}`;
  n.body = 'Tap to stop the timer and log the time. This stays here until the timer is stopped.';
  stopActions(n, eng); n.sound = null;
  if (at) n.setTriggerDate(new Date(at));
  try { await n.schedule(); } catch (e) {}
}
async function remindersOn(eng, start, firstAt) {
  const E = ENGINES[eng];
  await clearReminders(eng);
  await runningNote(eng, start, Date.now() + RUN_DELAY);
  for (let k = 0, at = firstAt || start + E.remind * 60000; k < REPEATS; k++, at += E.every * 60000) {
    const r = new Notification(); r.identifier = `hw-timer-${eng}-${k}`;
    r.title = `${E.label} still on? ${minText((at - start) / 60000)}`;
    r.body = `The timer has been running since ${clock(start)}. Tap to stop it and log the time.`;
    stopActions(r, eng); r.setTriggerDate(new Date(at));
    try { await r.schedule(); } catch (e) {}
  }
}
// From a widget refresh: the "on since" notification for each timer this phone started,
// back if it isn't there.
async function keepRunningNotes(T) {
  const L = readLocal(), mine = running(T).filter(eng => L.rem[eng] === T[eng].start);
  if (!mine.length) return;
  let have;
  try { have = new Set([...await Notification.allDelivered(), ...await Notification.allPending()].map(n => n.identifier)); } catch (e) { return; }
  for (const eng of mine) if (!have.has(`hw-run-${eng}`)) await runningNote(eng, T[eng].start);
}
async function snooze(eng) {
  const L = readLocal(), T = await loadTimers(L), t = T[eng];
  if (!t.start) { await clearReminders(eng); return; }
  await remindersOn(eng, t.start, Date.now() + 60 * 60000);
  L.rem[eng] = t.start; writeLocal(L);
}

// Has the dinghy stopped? iOS doesn't let a widget follow the GPS, but each time it refreshes
// (every 5 to 15 minutes or so, as iOS decides) it can take one location fix. While the
// outboard timer runs, two fixes at least 3 minutes apart within ~40 m of each other mean the
// phone has stopped moving: a notification asks whether the outboard is off ("Back at Harvest
// Moon?" when it's by the boat). Only after the dinghy has gone somewhere, only on the phone
// that started the timer, and only if Scriptable may use the location.
async function fix() {
  try {
    Location.setAccuracyToTenMeters();
    const p = await Promise.race([Location.current(), new Promise(r => Timer.schedule(8000, false, () => r(null)))]);
    if (!p || p.latitude == null || (p.horizontalAccuracy || 0) > 100) return null;
    return { t: Date.now(), lat: p.latitude, lon: p.longitude, acc: p.horizontalAccuracy || 30 };
  } catch (e) { return null; }
}
const ftApart = (a, b) => feetBetween(a.lat, a.lon, b.lat, b.lon);
async function watchStill(T) {
  const L = readLocal(), t = T && T.outboard, k = L.trk;
  if (!t || !t.start || !k || k.start !== t.start) return;
  const p = await fix(); if (!p) return;
  const prev = [...k.fixes].reverse().find(f => p.t - f.t >= 3 * 60000 && p.t - f.t <= 45 * 60000);
  if (k.fixes.length && ftApart(k.fixes[0], p) > 330) k.moved = true;      // it has been somewhere
  k.fixes = [...k.fixes, p].slice(-6);
  if (prev) {
    const still = ftApart(prev, p) <= Math.max(130, (prev.acc + p.acc) * 3.28);
    if (!still) { k.still = 0; k.nudged = 0; }
    else {
      if (!k.still) k.still = prev.t;
      if (k.moved && !k.nudged) {
        const pos = await getDoc(`vessels/${VESSEL}`);
        const home = pos && val(pos.lat) != null && feetBetween(val(pos.lat), val(pos.lon), p.lat, p.lon) < 330;
        const n = new Notification(); n.identifier = 'hw-still-outboard';
        n.title = home ? `Back at ${BOAT}? The outboard timer is still on` : 'Stopped? The outboard timer is still on';
        n.body = `The phone hasn't moved since about ${clock(k.still)} (${minText((k.still - t.start) / 60000)} into the run). If the outboard is off, tap to stop the timer.`;
        stopActions(n, 'outboard');
        try { await n.schedule(); } catch (e) {}
        k.nudged = Date.now();
      }
    }
  }
  L.trk = k; writeLocal(L);
}
// Everything for the hours & notes widget and menu.
async function loadJobs(quiet) {
  const L = readLocal();
  if (L.outbox.length) await flush(L, quiet);
  const timers = await loadTimers(L);
  let remote = null;
  try {
    const r = new Request(`${FSB}/inbox?pageSize=300`); r.timeoutInterval = 15;
    const j = await r.loadJSON();
    if (j && !j.error) remote = (j.documents || []).map(d => Object.assign(fromFields(d.fields), { id: d.name.split('/').pop() })).filter(e => e.vessel === VESSEL);
  } catch (e) {}
  const pending = L.outbox.filter(o => o.op === 'entry').map(o => Object.assign({ pending: true }, o.e));
  const gone = new Set(L.outbox.filter(o => o.op === 'delete').map(o => o.id));
  const base = remote || L.sent, seen = new Set(base.map(e => e.id));
  const entries = [...base, ...L.sent.filter(e => !seen.has(e.id) && remote), ...pending].filter(e => !gone.has(e.id));
  return { L, timers, entries, online: !!remote, unsent: L.outbox.length };
}
function filingTimes() {          // each filing time today, as ms
  return FILE_AT.map(([h, m]) => { const t = new Date(); t.setHours(h, m, 0, 0); return t.getTime(); });
}
function lastFiling() {           // the most recent filing (today's or yesterday's)
  const now = Date.now();
  return Math.max(...filingTimes().map(t => t > now ? t - 86400000 : t));
}
function nextFiling() {           // the next filing (today's or tomorrow's)
  const now = Date.now();
  return Math.min(...filingTimes().map(t => t > now ? t : t + 86400000));
}
const clockText = (h, m) => `${h % 12 || 12}:${pad2(m)} ${h < 12 ? 'am' : 'pm'}`;
const fileAtText = () => { const t = new Date(nextFiling()); return clockText(t.getHours(), t.getMinutes()); };
const fileTimesText = () => FILE_AT.map(([h, m]) => clockText(h, m)).join(' and ');
const todayMin = (J, eng) => J.entries.filter(e => e.kind === 'hours' && e.engine === eng && e.day === dayStr(Date.now()))
  .reduce((s, e) => s + (+e.minutes || (+e.hours || 0) * 60), 0);
const waitingNotes = J => J.entries.filter(e => e.kind === 'note' && (e.pending || e.at > lastFiling())).sort((a, b) => b.at - a.at);
const running = T => Object.keys(ENGINES).filter(k => T && T[k] && T[k].start);

// Adds an entry and sends it if it can. Returns the outbox's state for the message.
async function addEntry(fields, undoLabel) {
  const L = readLocal(), e = newEntry(fields);
  L.outbox.push({ op: 'entry', e });
  L.last = { id: e.id, label: undoLabel, at: e.at };
  writeLocal(L);
  const sent = await flush(L, false);
  return { e, sent };
}
const sentNote = sent => sent ? '' : ' Not sent yet (no signal?): kept on the phone and sent at the next chance.';
async function startTimer(eng) {
  const E = ENGINES[eng], L = readLocal(), T = await loadTimers(L);
  if (T[eng].start) {
    const a = new Alert(); a.title = `${E.label} timer is already running`;
    a.message = `Since ${clock(T[eng].start)} (${minText((Date.now() - T[eng].start) / 60000)}).`;
    a.addAction('Stop it now'); a.addAction('Restart from now'); a.addCancelAction('Keep it running');
    const i = await a.presentAlert();
    if (i === 0) return stopTimer(eng);
    if (i !== 1) return;
  }
  const now = Date.now();
  L.timers[eng] = { start: now, at: now };
  L.outbox.push({ op: 'timer', eng, start: now, at: now });
  L.rem[eng] = now;
  if (eng === 'outboard') {                            // where it starts from, for "stopped moving?"
    const p = await fix();                             // (the first time, iOS asks to allow the location)
    L.trk = { start: now, fixes: p ? [p] : [], moved: false, still: 0, nudged: 0 };
  }
  writeLocal(L);
  await remindersOn(eng, now);                         // stays on the Lock Screen until it's stopped
  const sent = await flush(L, false);
  if (!sent) await notify(`${E.label} timer started`, sentNote(false).trim());     // the other phone sees it once it's sent
}
async function stopTimer(eng) {
  const E = ENGINES[eng], L = readLocal(), T = await loadTimers(L), t = T[eng];
  if (!t.start) { await say(`No ${E.label.toLowerCase()} timer running`, 'Start one from the widget, or add the time with the + buttons.'); return; }
  const ran = Math.max(1, Math.round((Date.now() - t.start) / 60000));
  const k = eng === 'outboard' && L.trk && L.trk.start === t.start && L.trk.still ? L.trk : null;
  const upTo = k ? Math.max(1, Math.round((k.still - t.start) / 60000)) : ran;   // when the phone stopped moving
  const a = new Alert(); a.title = `${E.label}: ${minText(upTo)}`;
  a.message = k && upTo < ran
    ? `Started ${clock(t.start)}, ${minText(ran)} ago, but the phone stopped moving by ${clock(k.still)}, so ${minText(upTo)} is filled in. Change it if the outboard ran longer.`
    : `Started ${clock(t.start)}. If it really went off earlier, change the minutes.`;
  a.addTextField('minutes', String(upTo));
  a.addAction('Save'); a.addDestructiveAction("Discard - don't log it"); a.addCancelAction('Keep it running');
  const i = await a.presentAlert();
  if (i === -1) {                                      // tapping the notification took it away: put it back
    if (L.rem[eng] === t.start) await remindersOn(eng, t.start, Math.max(Date.now() + 5 * 60000, t.start + E.remind * 60000));
    return;
  }
  const now = Date.now();
  L.timers[eng] = { start: 0, at: now };
  L.outbox.push({ op: 'timer', eng, start: 0, at: now });
  delete L.rem[eng]; if (eng === 'outboard') L.trk = null;
  writeLocal(L);
  await clearReminders(eng);
  if (i === 1) { await flush(L, false); await notify(`${E.label} timer discarded`, 'Nothing was logged.'); return; }
  const min = Math.max(0, Math.round(parseFloat(String(a.textFieldValue(0)).replace(',', '.')) || 0));
  if (!min) { await flush(L, false); await notify(`${E.label} timer stopped`, 'Nothing was logged (0 minutes).'); return; }
  const { sent } = await addEntry({ kind: 'hours', engine: eng, minutes: min, hours: r2(min / 60), how: 'timer', start: t.start, end: t.start + min * 60000 },
    `${E.label} ${amountText(eng, min)}`);
  await notify(`${E.label}: ${amountText(eng, min)} logged`, `Claude adds it to the tracker at ${fileAtText()}.${sentNote(sent)}`);
}
async function quickAdd(eng, min) {
  const E = ENGINES[eng];
  if (!(min > 0 && min <= 24 * 60)) return;
  const { sent } = await addEntry({ kind: 'hours', engine: eng, minutes: min, hours: r2(min / 60), how: 'quick' }, `${E.label} +${amountText(eng, min)}`);
  await notify(`${E.label} +${amountText(eng, min)}`, `Claude adds it to the tracker at ${fileAtText()}. Wrong button? Tap the widget > Undo.${sentNote(sent)}`);
}
async function typedHours(eng) {
  const E = ENGINES[eng], a = new Alert();
  a.title = `Add ${E.label.toLowerCase()} time`;
  a.message = eng === 'outboard' ? 'In minutes. For another day, write it below (yesterday, or a date like 12/8).' : 'In hours (1.25) or minutes (75 min). For another day, write it below (yesterday, or a date like 12/8).';
  a.addTextField(eng === 'outboard' ? 'minutes' : 'hours', '');
  a.addTextField('today', '');
  a.addAction('Add'); a.addCancelAction('Cancel');
  if (await a.presentAlert() === -1) return;
  const s = String(a.textFieldValue(0)).trim().toLowerCase().replace(',', '.'), x = parseFloat(s);
  const min = Math.round(eng === 'outboard' || /m/.test(s) ? x : x * 60);
  if (!(min > 0 && min <= 24 * 60)) { await say('Not added', `"${a.textFieldValue(0)}" isn't a time.`); return; }
  let day = dayStr(Date.now());
  const w = String(a.textFieldValue(1)).trim().toLowerCase();
  if (w === 'yesterday') day = dayStr(Date.now() - 86400000);
  else if (/^\d{1,2}\/\d{1,2}$/.test(w)) {
    const [m, d] = w.split('/').map(Number), t = new Date(); t.setMonth(m - 1, d);
    if (t.getTime() > Date.now() + 86400000) t.setFullYear(t.getFullYear() - 1);
    day = dayStr(t.getTime());
  } else if (w && w !== 'today') { await say('Not added', `"${a.textFieldValue(1)}": write today, yesterday, or a date like 12/8.`); return; }
  const { sent } = await addEntry({ kind: 'hours', engine: eng, minutes: min, hours: r2(min / 60), how: 'typed', day },
    `${E.label} +${amountText(eng, min)}`);
  const dayName = new Date(day + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  await notify(`${E.label} +${amountText(eng, min)}${day !== dayStr(Date.now()) ? ' on ' + dayName : ''}`, `Claude adds it to the tracker at ${fileAtText()}.${sentNote(sent)}`);
}
async function addNote(text) {
  if (!text) {
    const a = new Alert();
    a.title = 'Note for the maintenance tracker';
    a.message = `A project, something to buy, work you did, a question. Claude files it at ${fileAtText()}.`;
    a.addTextField('e.g. buy 2 fuel filters', '');
    a.addAction('Save'); a.addCancelAction('Cancel');
    if (await a.presentAlert() === -1) return false;
    text = String(a.textFieldValue(0)).trim();
  }
  if (!text) return false;
  const { sent } = await addEntry({ kind: 'note', text: text.slice(0, 1000) }, `the note "${text.slice(0, 30)}${text.length > 30 ? '\u{2026}' : ''}"`);
  await notify('Note saved', `${text}\nClaude files it at ${fileAtText()}.${sentNote(sent)}`);
  return true;
}
async function undoLast() {
  const L = readLocal(), x = L.last;
  if (!x || Date.now() - x.at > 30 * 60000) return;
  const before = L.outbox.length;
  L.outbox = L.outbox.filter(o => !(o.op === 'entry' && o.e.id === x.id));
  if (L.outbox.length === before) L.outbox.push({ op: 'delete', id: x.id });   // already sent: delete it there
  L.sent = L.sent.filter(e => e.id !== x.id); L.last = null;
  writeLocal(L);
  await flush(L, false);
  await notify('Undone', `Took back ${x.label}.`);
}
async function notesWaiting(J) {
  const N = waitingNotes(J);
  if (!N.length) { await say('No notes waiting', `Notes are filed at ${fileTimesText()}.`); return; }
  const a = new Alert(); a.title = `${N.length} note${N.length > 1 ? 's' : ''} waiting`;
  a.message = `Claude files them at ${fileAtText()}. Tap one to delete it.`;
  N.slice(0, 8).forEach(n => a.addAction(`${n.text.slice(0, 60)}${n.text.length > 60 ? '\u{2026}' : ''}  (${clock(n.at)})`));
  a.addCancelAction('Done');
  const i = await a.presentAlert();
  if (i === -1) return;
  const n = N[i], c = new Alert(); c.title = 'Delete this note?'; c.message = n.text;
  c.addDestructiveAction('Delete'); c.addCancelAction('Keep');
  if (await c.presentAlert() === -1) return;
  const L = readLocal();
  const before = L.outbox.length;
  L.outbox = L.outbox.filter(o => !(o.op === 'entry' && o.e.id === n.id));
  if (L.outbox.length === before) L.outbox.push({ op: 'delete', id: n.id });
  L.sent = L.sent.filter(e => e.id !== n.id); writeLocal(L);
  await flush(L, false);
  await notify('Note deleted', n.text);
}
// Entries older than two weeks have long been filed: clear them out (a few at a time).
async function tidy(J) {
  const old = J.entries.filter(e => !e.pending && Date.now() - e.at > 14 * 86400000).slice(0, 10);
  if (!old.length) return;
  old.forEach(e => J.L.outbox.push({ op: 'delete', id: e.id }));
  writeLocal(J.L); await flush(J.L, true);
}
function jobsSummary(J) {
  const lines = Object.keys(ENGINES).map(eng => {
    const t = J.timers[eng], m = todayMin(J, eng);
    return `${ENGINES[eng].label}: ${t.start ? `running ${minText((Date.now() - t.start) / 60000)}` : 'off'}${m ? ` \u{B7} today ${amountText(eng, m)}` : ''}`;
  });
  const N = waitingNotes(J).length;
  if (N) lines.push(`${N} note${N > 1 ? 's' : ''} for Claude at ${fileAtText()}`);
  if (J.unsent) lines.push(`${J.unsent} not sent yet (no signal)`);
  return lines.join('\n');
}
// The hours & notes menu: from the jobs widget, or "Hours & notes" in the main menu.
async function jobsMenu() {
  const J = await loadJobs(false), a = new Alert(), acts = [];
  a.title = 'Hours & notes'; a.message = jobsSummary(J);
  const add = (label, fn) => { a.addAction(label); acts.push(fn); };
  for (const eng in ENGINES) {
    const t = J.timers[eng], E = ENGINES[eng];
    if (t.start) add(`\u{25A0} Stop the ${E.label.toLowerCase()} (${minText((Date.now() - t.start) / 60000)})`, () => stopTimer(eng));
    else add(`\u{25B6}\u{FE0E} Start the ${E.label.toLowerCase()} timer`, () => startTimer(eng));
  }
  for (const eng in ENGINES) add(`+ Add ${ENGINES[eng].label.toLowerCase()} time\u{2026}`, () => typedHours(eng));
  add('\u{270E} Add a note', () => addNote());
  const N = waitingNotes(J).length;
  if (N) add(`Notes waiting (${N})\u{2026}`, () => notesWaiting(J));
  const x = J.L.last;
  if (x && Date.now() - x.at < 30 * 60000) add(`\u{21B6} Undo ${x.label}`, () => undoLast());
  if (TRACKER_URL) add('Open the maintenance tracker', () => Safari.open(TRACKER_URL));
  a.addCancelAction('Cancel');
  const i = await a.presentAlert();
  if (i >= 0) await acts[i]();
  if (J.online) await tidy(J);
}
async function doJob(q) {
  const eng = ENGINES[q.eng] ? q.eng : null;
  if (q.do === 'start' && eng) await startTimer(eng);
  else if (q.do === 'stop' && eng) await stopTimer(eng);
  else if (q.do === 'add' && eng) await quickAdd(eng, parseFloat(q.min));
  else if (q.do === 'hours' && eng) await typedHours(eng);
  else if (q.do === 'snooze' && eng) await snooze(eng);
  else if (q.do === 'note') await addNote();
  else await jobsMenu();
}

//  drawing 
const fontOf = (size, weight) => weight === 'bold' ? Font.boldSystemFont(size) : weight === 'semi' ? Font.semiboldSystemFont(size)
  : weight === 'round' ? Font.boldRoundedSystemFont(size) : weight === 'mono' ? Font.semiboldMonospacedSystemFont(size) : Font.systemFont(size);
// A clock counting up from start, kept ticking by iOS itself between refreshes.
function timerText(stack, start, size, color) {
  const d = stack.addDate(new Date(start)); d.applyTimerStyle();
  d.font = fontOf(size, 'mono'); d.textColor = color || C.ink; d.lineLimit = 1; d.minimumScaleFactor = .6;
  return d;
}
function txt(stack, s, size, color, weight) {
  const t = stack.addText(String(s));
  t.font = fontOf(size, weight);
  t.textColor = color || C.ink; t.lineLimit = 1; t.minimumScaleFactor = .6;
  return t;
}
function anchorLine(D) {
  const A = D.anchor;
  if (!A) return { s: 'Anchor watch: no data', c: C.muted };
  if (!A.armed) return { s: '\u{2693} Watch off', c: C.muted };
  if (A.dist == null) return { s: `\u{2693} Watch on \u{B7} ${Math.round(A.radius)} ft`, c: C.ok };
  const f = A.dist / Math.max(1, A.radius);
  return { s: `\u{2693} ${Math.round(A.dist)} / ${Math.round(A.radius)} ft`, c: f >= 1 ? C.bad : f >= .8 ? C.warn : C.ok, alarm: f >= 1 };
}
function windText(D) {
  const W = D.wind;
  const newest = Math.max(W && W.at || 0, D.anchor && D.anchor.at || 0);
  if (!W || W.tws == null) return { big: '--', small: newest && Date.now() - newest > 30 * 60000 ? 'Vesper off' : 'no wind data' };
  if (!W.at || Date.now() - W.at > 30 * 60000)              // the Vesper is off: say so, with the last reading
    return { big: '--', small: `Vesper off \u{B7} last ${Math.round(W.tws)} kn ${ago(W.at)}` };
  return { big: `${Math.round(W.tws)}`, unit: 'kn', dir: W.twd != null ? compass(W.twd) : '', small: W.gust != null ? `gust ${Math.round(W.gust)}` : '' };
}
function shownState(D) { const S = D.state; return S ? (S.pending ? S.want : S.state) : null; }
// Wind for the coming hours: bars coloured as the app's table, gusts as ticks,
// the speed written over every third bar, arrows (where it blows to) under
// them, "now" first and a line where each new day starts.
function chart(D, hours, w, h, detail) {
  const H = (D.fc && D.fc.hours || []).slice(0, hours);
  if (H.length < 2) return null;
  const dc = new DrawContext(); dc.size = new Size(w, h); dc.opaque = false; dc.respectScreenScale = true;
  const grey = new Color('#8a99a8'), top = detail ? 11 : 2, bot = detail ? 26 : 12;
  const max = Math.max(10, ...H.map(x => Math.max(x.ws || 0, x.wg || 0))) * 1.08, bw = w / H.length;
  const y = v => top + (1 - v / max) * (h - top - bot);
  H.forEach((x, k) => {
    if (x.t.slice(11, 13) === '00' && k) {                  // a new day
      dc.setFillColor(new Color('#8a99a8', .55)); dc.fillRect(new Rect(k * bw - .5, 0, 1, h - bot + 10));
      if (detail) { dc.setFont(Font.semiboldSystemFont(8)); dc.setTextColor(grey);
        dc.drawTextInRect(new Date(x.t.slice(0, 10) + 'T12:00').toLocaleDateString('en-US', { weekday: 'short' }), new Rect(k * bw + 2, 0, 30, 10)); }
    }
    if (x.ws == null) return;
    dc.setFillColor(bandColor(x.ws)); dc.fillRect(new Rect(k * bw + .5, y(x.ws), Math.max(1, bw - 1), h - bot - y(x.ws)));
    if (x.wg != null && x.wg > x.ws + .5) { dc.setFillColor(grey); dc.fillRect(new Rect(k * bw + .5, y(x.wg) - .75, Math.max(1, bw - 1), 1.5)); }
  });
  dc.setFont(Font.systemFont(8)); dc.setTextColor(grey);
  H.forEach((x, k) => {
    if (k % 3) return;
    const hr = +x.t.slice(11, 13), cx = k * bw + bw / 2;
    dc.drawTextInRect(k === 0 ? 'now' : `${hr % 12 || 12}${hr < 12 ? 'a' : 'p'}`, new Rect(k * bw, h - bot + 1, bw * 3, 10));
    if (!detail || x.ws == null) return;
    dc.setFont(Font.semiboldSystemFont(8)); dc.setTextColor(grey);
    dc.drawTextInRect(String(Math.round(x.ws)), new Rect(Math.max(0, Math.min(w - 16, cx - 8)), y(Math.max(x.ws, x.wg || 0)) - 10, 16, 10));
    dc.setFont(Font.systemFont(8));
    if (x.wd != null) {                                      // an arrow pointing where the wind goes
      const a = (x.wd + 180) * Math.PI / 180, ay = h - 7, L = 5;
      const p = new Path();
      p.move(new Point(cx + Math.sin(a) * L, ay - Math.cos(a) * L));
      p.addLine(new Point(cx + Math.sin(a + 2.5) * L, ay - Math.cos(a + 2.5) * L));
      p.addLine(new Point(cx + Math.sin(a - 2.5) * L, ay - Math.cos(a - 2.5) * L));
      p.closeSubpath(); dc.addPath(p); dc.setFillColor(grey); dc.fillPath();
    }
  });
  return dc.getImage();
}
// The swing circle: the anchor in the middle, the alarm radius, the bow's spot now.
function swing(D, size) {
  const A = D.anchor; if (!A || !A.armed || A.dist == null || !A.radius) return null;
  const dc = new DrawContext(); dc.size = new Size(size, size); dc.opaque = false; dc.respectScreenScale = true;
  const c = size / 2, R = c - 8, scale = R / Math.max(A.radius, A.dist * 1.05), f = A.dist / A.radius;
  const col = f >= 1 ? new Color('#f0584c') : f >= .8 ? new Color('#e2a63c') : new Color('#3fbf7f');
  dc.setStrokeColor(new Color('#8a99a8', .9)); dc.setLineWidth(1.5);
  dc.strokeEllipse(new Rect(c - A.radius * scale, c - A.radius * scale, 2 * A.radius * scale, 2 * A.radius * scale));
  dc.setStrokeColor(new Color('#8a99a8', .35)); dc.setLineWidth(1);
  dc.strokeEllipse(new Rect(c - .8 * A.radius * scale, c - .8 * A.radius * scale, 1.6 * A.radius * scale, 1.6 * A.radius * scale));
  dc.setFont(Font.semiboldSystemFont(8)); dc.setTextColor(new Color('#8a99a8')); dc.setTextAlignedCenter();
  dc.drawTextInRect('N', new Rect(c - 6, 0, 12, 9));
  dc.setFont(Font.systemFont(11)); dc.drawTextInRect('\u{2693}', new Rect(c - 8, c - 8, 16, 16));
  const b = A.brg * Math.PI / 180, bx = c + Math.sin(b) * A.dist * scale, by = c - Math.cos(b) * A.dist * scale;
  dc.setStrokeColor(col); dc.setLineWidth(1.2);
  const ln = new Path(); ln.move(new Point(c, c)); ln.addLine(new Point(bx, by)); dc.addPath(ln); dc.strokePath();
  dc.setFillColor(col); dc.fillEllipse(new Rect(bx - 5, by - 5, 10, 10));
  return dc.getImage();
}
// The address that runs this script: runUrl('sailing') switches the state, runUrl({ do: 'start', eng: 'outboard' }) a job.
function runUrl(q) {
  if (!q) return URLScheme.forRunningScript();
  if (typeof q === 'string') q = { state: q };
  return URLScheme.forRunningScript() + '?' + Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

function header(w, D, size) {
  const row = w.addStack(); row.centerAlignContent();
  txt(row, BOAT, size, C.muted, 'semi'); row.addSpacer();
  const st = shownState(D);
  if (st) { const t = txt(row, `${ICON[st]} ${LABEL[st]}${D.state.pending ? '\u{2026}' : ''}`, size, C.stateBg[st], 'bold'); }
}
function windBlock(stack, D, big) {
  const W = windText(D), row = stack.addStack(); row.bottomAlignContent();
  txt(row, W.big, big, D.wind && D.wind.tws != null ? bandColorText(D.wind.tws) : C.muted, 'round');
  if (W.unit) { row.addSpacer(3); txt(row, `${W.unit} ${W.dir}`, big * .42, C.ink, 'semi'); }
  if (W.small) txt(stack, W.small, big * .36, C.muted);
}
const bandColorText = kn => kn >= 25 ? C.bad : kn >= 18 ? C.warn : C.ink;
// "Outboard 0:12:34" for each engine timer running (the regular widgets show them too).
function runningLine(stack, D, size) {
  const on = running(D.timers);
  if (!on.length) return false;
  const row = stack.addStack(); row.centerAlignContent();
  on.forEach((eng, k) => {
    if (k) row.addSpacer(6);
    txt(row, `\u{23F1}\u{FE0E} ${on.length > 1 ? ENGINES[eng].short : ENGINES[eng].label}`, size, C.warn, 'semi');
    row.addSpacer(3); timerText(row, D.timers[eng].start, size, C.warn);
  });
  return true;
}
function footer(stack, D) {
  const t = Math.max(D.wind && D.wind.at || 0, D.anchor && D.anchor.at || 0);   // the newest word from the boat
  txt(stack, `${D.offline ? 'offline \u{B7} ' : ''}${t ? ago(t) : ''}`, 9, D.offline ? C.warn : C.muted);
}

function small(D) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.setPadding(12, 12, 10, 12);
  const hd = w.addStack(); hd.centerAlignContent();
  const st = shownState(D);
  txt(hd, st ? `${ICON[st]} ${LABEL[st]}${D.state.pending ? '\u2026' : ''}` : BOAT, 11, st ? C.stateBg[st] : C.muted, 'bold');
  hd.addSpacer(); footer(hd, D);
  w.addSpacer(4);
  windBlock(w, D, 34); w.addSpacer();
  const A = anchorLine(D); txt(w, A.alarm ? `${A.s} \u{26A0}` : A.s, 13, A.c, 'semi');
  if (!runningLine(w, D, 10) && D.wind && D.wind.depth != null) txt(w, `depth ${D.wind.depth.toFixed(1)} ft`, 10, C.muted);
  w.url = runUrl(null);                     // tap: a menu to switch the state
  return w;
}
function stateButton(stack, s, cur, w, h, size) {
  const b = stack.addStack(); b.size = new Size(w, h); b.cornerRadius = 9; b.centerAlignContent();
  b.backgroundColor = s === cur ? C.stateBg[s] : C.card; b.url = runUrl(s);       // runs this script with the state
  b.addSpacer(); txt(b, `${ICON[s]} ${LABEL[s]}`, size, s === cur ? Color.white() : C.ink, 'semi'); b.addSpacer();
}
function medium(D) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.setPadding(12, 14, 10, 12);
  const hd = w.addStack(); hd.centerAlignContent(); txt(hd, BOAT, 11, C.muted, 'semi'); hd.addSpacer();
  if (runningLine(hd, D, 11)) hd.addSpacer(); footer(hd, D);
  w.addSpacer(4);
  const body = w.addStack(); body.layoutHorizontally(); body.topAlignContent();
  const left = body.addStack(); left.layoutVertically();
  windBlock(left, D, 30); left.addSpacer(3);
  const A = anchorLine(D); txt(left, A.alarm ? `${A.s} \u26A0` : A.s, 12, A.c, 'semi');
  if (D.wind && D.wind.depth != null) txt(left, `Depth ${D.wind.depth.toFixed(1)} ft`, 11, C.muted);
  left.addSpacer(5);
  const img = chart(D, 12, 150, 34);
  if (img) { const im = left.addImage(img); im.imageSize = new Size(150, 34); }
  if (D.fc) txt(left, `${D.fc.model} \u00B7 next 12 h`, 8, C.muted);
  body.addSpacer();
  const right = body.addStack(); right.layoutVertically();
  const cur = shownState(D);
  STATES.forEach((s, k) => { if (k) right.addSpacer(6); stateButton(right, s, cur, 92, 32, 11); });
  w.addSpacer();
  w.url = runUrl(null);                     // elsewhere on it: the menu (switch, or open the app)
  return w;
}
// Large, and any taller size iOS offers: everything in rows, the buttons across. With J (the
// hours & notes), the generator and outboard rows and the note button go under the state
// buttons, and the chart and briefing get a little shorter to make room. compact: the square
// Large size, which has no room left for the briefing.
function big(D, J, compact) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.setPadding(compact ? 12 : 14, 16, compact ? 10 : 12, 16);
  const hd = w.addStack(); hd.centerAlignContent();
  txt(hd, BOAT, 12, C.muted, 'semi'); hd.addSpacer();
  if (J) { if (J.unsent) { txt(hd, `${J.unsent} not sent yet`, 10, C.warn, 'semi'); hd.addSpacer(); } }   // a running timer shows in its row
  else if (runningLine(hd, D, 12)) hd.addSpacer();
  footer(hd, D);
  w.addSpacer(compact ? 2 : 4);
  const top = w.addStack(); top.layoutHorizontally(); top.centerAlignContent();
  const l = top.addStack(); l.layoutVertically();
  windBlock(l, D, compact ? 36 : J ? 40 : 44);
  const A = anchorLine(D);
  l.addSpacer(compact ? 2 : 4); txt(l, A.alarm ? `${A.s} \u{26A0}` : A.s, compact ? 13 : 14, A.c, 'semi');
  const bits = [];
  if (D.wind && D.wind.depth != null) bits.push(`depth ${D.wind.depth.toFixed(1)} ft`);
  if (D.anchor && D.anchor.brg != null && D.anchor.dist > 15) bits.push(`lying ${compass(D.anchor.brg)} of it`);
  if (bits.length) txt(l, bits.join(' \u{B7} '), compact ? 11 : 12, C.muted);
  top.addSpacer();
  const sz = compact ? 76 : J ? 88 : 96, sw = swing(D, sz);
  if (sw) { const im = top.addImage(sw); im.imageSize = new Size(sz, sz); }
  w.addSpacer(compact ? 6 : 10);
  const row = w.addStack(); row.layoutHorizontally();
  const cur = shownState(D);
  STATES.forEach((s, k) => { if (k) row.addSpacer(8); stateButton(row, s, cur, 96, compact ? 32 : J ? 36 : 40, compact ? 12 : 13); });
  if (J) {
    w.addSpacer(compact ? 8 : 10);
    const S = { lw: 66, bw: 80, qw: 46, h: 30, f: 12 };
    engineRow(w, J, 'generator', S); w.addSpacer(5);
    engineRow(w, J, 'outboard', S); w.addSpacer(5);
    notesRow(w, J, 30, 12);
  }
  w.addSpacer(compact ? 8 : 12);
  const ch = compact ? 58 : J ? 72 : 104, img = chart(D, 24, 308, ch, true);
  if (img) { const im = w.addImage(img); im.imageSize = new Size(308, ch); }
  if (D.fc && !compact) txt(w, J ? `${D.fc.model} \u{B7} next 24 h` : `${D.fc.model} \u{B7} next 24 h \u{B7} knots, gusts as grey ticks, arrows where it blows to`, 9, C.muted);
  const S = D.briefing && D.briefing.sec;
  if (S && !compact) {
    w.addSpacer(J ? 8 : 10);
    txt(w, `Briefing \u{B7} ${D.briefing.title}`, 12, C.accent, 'semi');
    const line = (k, label) => { if (!S[k]) return; w.addSpacer(3); const t = txt(w, `${label || k}: ${S[k]}`, 11, C.ink); t.lineLimit = 2; };
    line('Today'); line('Tonight'); line('Tomorrow'); if (!J) line('Next days');
    const small = [];
    if (S.Tides) small.push('Tides ' + S.Tides.replace(/^[^:]*:\s*/, '').split(', ').slice(0, 3).join(', ').replace(/\.$/, ''));
    if (S.Sun) small.push(S.Sun.replace(/\.$/, ''));
    if (S.Pressure) small.push(S.Pressure.replace(/\.$/, ''));
    if (S.Seas) small.push('Seas ' + S.Seas.replace(/\.$/, ''));
    if (small.length) {
      w.addSpacer(J ? 4 : 6);
      if (J) { const t = txt(w, small.join(' \u{B7} '), 10, C.muted); t.lineLimit = 2; }          // the short facts run together
      else for (const x of small) { const t = txt(w, x, 10, C.muted); t.lineLimit = 2; }
    }
  }
  w.addSpacer();
  w.url = runUrl(null);
  return w;
}
function lockScreen(D, family) {
  const w = new ListWidget(), W = windText(D), A = anchorLine(D), st = shownState(D);
  const wind = W.unit ? `${W.big} kn ${W.dir}${D.wind.gust != null ? ` g${Math.round(D.wind.gust)}` : ''}` : W.small.startsWith('Vesper') ? 'Vesper off' : 'no wind';
  const on = running(D.timers);              // an engine timer running shows here, where it's always in sight
  if (family === 'accessoryInline') {
    txt(w, on.length ? `\u{23F1}\u{FE0E} ${ENGINES[on[0]].label} on since ${clock(D.timers[on[0]].start)}` : `${wind} \u{B7} ${A.s.replace('\u{2693} ', '\u{2693}')}`, 12);
  }
  else if (family === 'accessoryCircular') {
    w.addSpacer(); const t = txt(w, W.big, 20, null, 'round'); t.centerAlignText();
    const u = txt(w, W.dir || 'kn', 10); u.centerAlignText(); w.addSpacer();
  } else {
    txt(w, `${st ? ICON[st] + ' ' + LABEL[st] : BOAT} \u{B7} ${wind}`, 13, null, 'semi');
    txt(w, A.alarm ? `${A.s} \u{26A0}` : A.s, 12);
    if (on.length) {
      const row = w.addStack();
      on.forEach((eng, k) => { if (k) row.addSpacer(6); txt(row, `\u{23F1}\u{FE0E} ${on.length > 1 ? ENGINES[eng].short : ENGINES[eng].label} `, 11, null, 'semi'); timerText(row, D.timers[eng].start, 11); });
    } else txt(w, ago(Math.max(D.wind && D.wind.at || 0, D.anchor && D.anchor.at || 0)), 10);
  }
  w.url = runUrl(null);
  return w;
}

//  the hours & notes widget (Parameter: jobs) 
function button(stack, w, h, bg, url) {
  const b = stack.addStack(); b.size = new Size(w, h); b.cornerRadius = 8; b.centerAlignContent();
  b.backgroundColor = bg; b.url = url; b.addSpacer();
  return b;                                  // the caller adds the label, then b.addSpacer()
}
function engineButton(stack, eng, t, w, h, f) {
  if (t.start) {                             // running: a red Stop with the time so far
    const b = button(stack, w, h, C.bad, runUrl({ do: 'stop', eng }));
    txt(b, '\u{25A0} ', f, Color.white(), 'semi'); timerText(b, t.start, f, Color.white()); b.addSpacer();
  } else {
    const b = button(stack, w, h, C.accent, runUrl({ do: 'start', eng }));
    txt(b, '\u{25B6}\u{FE0E} Start', f, Color.white(), 'semi'); b.addSpacer();
  }
}
// Generator  [> Start] [+1/4 h] [+1/2 h] [+1 h]   - the name opens "add time" (any amount, or another day)
function engineRow(w, J, eng, S) {
  const E = ENGINES[eng], m = todayMin(J, eng), row = w.addStack(); row.centerAlignContent();
  const l = row.addStack(); l.layoutVertically(); l.size = new Size(S.lw, 0); l.url = runUrl({ do: 'hours', eng });
  txt(l, E.label, S.f, C.ink, 'semi');
  txt(l, m ? `today ${amountText(eng, m)}` : 'today \u{2013}', S.f - 3, m ? C.ink : C.muted);
  row.addSpacer(4);
  engineButton(row, eng, J.timers[eng], S.bw, S.h, S.f);
  E.quick.forEach(([min, label]) => {
    row.addSpacer(4);
    const b = button(row, S.qw, S.h, C.card, runUrl({ do: 'add', eng, min }));
    txt(b, label, S.f - 1, C.ink, 'semi'); b.addSpacer();
  });
}
function notesRow(w, J, h, f) {
  const N = waitingNotes(J), row = w.addStack(); row.centerAlignContent();
  const b = button(row, 84, h, C.ok, runUrl({ do: 'note' }));
  txt(b, '\u{270E} Note', f, Color.white(), 'semi'); b.addSpacer();
  row.addSpacer(8);
  const r = row.addStack(); r.layoutVertically();
  if (N.length) { txt(r, `${N.length} note${N.length > 1 ? 's' : ''} for Claude at ${fileAtText()}`, f - 2, C.ink, 'semi'); txt(r, `"${N[0].text}"`, f - 3, C.muted); }
  else { txt(r, 'A project, something to buy,', f - 3, C.muted); txt(r, 'work done - filed twice a day', f - 3, C.muted); }
}
function jobsHeader(w, J, f) {
  const hd = w.addStack(); hd.centerAlignContent();
  txt(hd, 'Hours & notes', f, C.muted, 'semi'); hd.addSpacer();
  if (J.unsent) txt(hd, `${J.unsent} not sent yet`, f - 2, C.warn, 'semi');
  else txt(hd, J.online ? `Claude files at ${fileAtText()}` : 'offline', f - 2, J.online ? C.muted : C.warn);
}
function jobsSmall(J) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.setPadding(12, 12, 10, 12);
  txt(w, "Today's hours", 11, C.muted, 'semi'); w.addSpacer(6);
  for (const eng in ENGINES) {
    const t = J.timers[eng], m = todayMin(J, eng), row = w.addStack(); row.centerAlignContent();
    txt(row, ENGINES[eng].label, 13, C.ink, 'semi'); row.addSpacer();
    if (t.start) timerText(row, t.start, 13, C.bad);
    else txt(row, m ? amountText(eng, m) : 'off', 12, m ? C.ink : C.muted);
    w.addSpacer(3);
  }
  w.addSpacer();
  const N = waitingNotes(J).length;
  txt(w, N ? `\u{270E} ${N} note${N > 1 ? 's' : ''} waiting` : '\u{270E} no notes waiting', 11, N ? C.ink : C.muted, 'semi');
  txt(w, J.unsent ? `${J.unsent} not sent yet` : 'Tap: timers, hours, a note', 9, J.unsent ? C.warn : C.muted);
  w.url = runUrl({ do: 'jobs' });
  return w;
}
function jobsMedium(J) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.setPadding(10, 12, 10, 12);
  jobsHeader(w, J, 11); w.addSpacer(6);
  const S = { lw: 62, bw: 78, qw: 44, h: 30, f: 12 };
  engineRow(w, J, 'generator', S); w.addSpacer(6);
  engineRow(w, J, 'outboard', S); w.addSpacer(6);
  notesRow(w, J, 30, 12);
  w.addSpacer();
  w.url = runUrl({ do: 'jobs' });
  return w;
}
function jobsBig(J) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.setPadding(14, 14, 12, 14);
  jobsHeader(w, J, 12); w.addSpacer(10);
  const S = { lw: 66, bw: 84, qw: 48, h: 38, f: 13 };
  engineRow(w, J, 'generator', S); w.addSpacer(8);
  engineRow(w, J, 'outboard', S); w.addSpacer(8);
  notesRow(w, J, 38, 13);
  w.addSpacer(12);
  // what's waiting for the morning, newest first
  const since = lastFiling(), E = J.entries.filter(e => e.pending || e.at > since).sort((a, b) => b.at - a.at);
  txt(w, E.length ? `For the tracker at ${fileAtText()}` : `Nothing new since ${fileAtText()}`, 12, C.accent, 'semi');
  E.slice(0, 7).forEach(e => {
    w.addSpacer(3);
    const row = w.addStack(); row.topAlignContent();
    const tc = row.addStack(); tc.size = new Size(54, 0); txt(tc, clock(e.end || e.at), 10, C.muted); row.addSpacer(4);
    const body = e.kind === 'note' ? `\u{270E} ${e.text}`
      : `${ENGINES[e.engine] ? ENGINES[e.engine].label : e.engine} ${amountText(e.engine, +e.minutes || +e.hours * 60)}${e.how === 'timer' ? ' (timer)' : ''}${e.day !== dayStr(e.at) ? ` for ${e.day}` : ''}`;
    const t = txt(row, body + (e.pending ? '  \u{2022} not sent' : ''), 11, e.pending ? C.warn : C.ink); t.lineLimit = 2;
  });
  w.addSpacer();
  w.url = runUrl({ do: 'jobs' });
  return w;
}
function jobsLock(J, family) {
  const w = new ListWidget(), on = running(J.timers), N = waitingNotes(J).length;
  if (family === 'accessoryInline') {
    txt(w, on.length ? `\u{23F1}\u{FE0E} ${ENGINES[on[0]].label} since ${clock(J.timers[on[0]].start)}` : `\u{270E} ${N} note${N === 1 ? '' : 's'} \u{B7} no timers`, 12);
  } else if (family === 'accessoryCircular') {
    w.addSpacer();
    if (on.length) { const t = txt(w, ENGINES[on[0]].short, 9); t.centerAlignText(); const d = timerText(w, J.timers[on[0]].start, 12); d.centerAlignText(); }
    else { const t = txt(w, '\u{270E}', 16); t.centerAlignText(); const u = txt(w, String(N), 11); u.centerAlignText(); }
    w.addSpacer();
  } else {
    for (const eng in ENGINES) {
      const t = J.timers[eng], m = todayMin(J, eng), row = w.addStack();
      txt(row, ENGINES[eng].label, 12, null, 'semi'); row.addSpacer(4);
      if (t.start) timerText(row, t.start, 12); else txt(row, m ? `today ${amountText(eng, m)}` : 'off', 12);
    }
    txt(w, `\u{270E} ${N} note${N === 1 ? '' : 's'} waiting`, 11);
  }
  w.url = runUrl({ do: 'jobs' });
  return w;
}

//  run 
async function menu(D) {
  const a = new Alert(), S = D.state, st = shownState(D);
  a.title = `${BOAT}: ${st ? LABEL[st] : 'state unknown'}`;
  a.message = S && S.since ? `${S.pending ? 'Waiting for the boat to pick it up. ' : ''}Since ${clock(S.since)}${S.src ? ', set ' + ({ app: 'in the app', auto: 'automatically', frame: 'on the cabin display' }[S.src] || S.src) : ''}.` : '';
  const acts = [], add = (label, fn) => { a.addAction(label); acts.push(fn); };
  running(D.timers).forEach(eng => add(`\u{25A0} Stop the ${ENGINES[eng].label.toLowerCase()} (${minText((Date.now() - D.timers[eng].start) / 60000)})`, () => doJob({ do: 'stop', eng })));
  STATES.filter(s => s !== st).forEach(s => add(`${ICON[s]} ${LABEL[s]}`, () => switchTo(s)));
  add('\u{270E} Add a note', () => doJob({ do: 'note' }));
  add('\u{23F1}\u{FE0E} Generator & outboard hours\u2026', () => doJob({}));
  add('Open Harvest Watch', () => Safari.open(APP_URL));
  a.addCancelAction('Cancel');
  const i = await a.presentAlert();
  if (i >= 0) await acts[i]();
}
async function switchTo(s) {
  if (await setState(s)) {
    await notify(`${BOAT}: ${LABEL[s]}`, 'Sent. The boat picks it up within half a minute; the widget shows it at its next refresh.');
  }
}

// The regular widget, plus the engine timers (and a quiet try at sending what's waiting).
async function loadAll(withForecast) {
  const L = readLocal();
  if (L.outbox.length) await flush(L, true);
  const [D, T] = await Promise.all([load(withForecast), loadTimers(L)]);
  D.timers = T;
  return D;
}

const family = String(config.widgetFamily || 'medium');
// The widget's Parameter box: empty - the boat, and on the Large and taller sizes the hours &
// notes too; "jobs" - only the hours & notes; "boat" - only the boat.
const PARAM = String(args.widgetParameter || '').trim().toLowerCase();
const JOBS = /^(jobs?|hours|notes)$/.test(PARAM), BOAT_ONLY = /^(boat|wind)$/.test(PARAM);
const q = args.queryParameters || {};
if (config.runsInWidget) {
  // small, medium, the Lock Screen shapes - and anything else (large, or a newer taller size) gets the big layout
  const kind = family === 'small' ? 'small' : family === 'medium' ? 'medium' : family.startsWith('accessory') ? 'lock' : 'big';
  let w, timersNow = null;
  if (JOBS) {
    const J = await loadJobs(true); timersNow = J.timers;
    w = kind === 'small' ? jobsSmall(J) : kind === 'lock' ? jobsLock(J, family) : kind === 'medium' ? jobsMedium(J) : jobsBig(J);
  } else if (kind === 'big' && !BOAT_ONLY) {
    const [D, J] = await Promise.all([load(true), loadJobs(true)]);       // only loadJobs sends what's waiting
    D.timers = timersNow = J.timers;
    w = big(D, J, family === 'large');
  } else {
    const D = await loadAll(kind === 'medium' || kind === 'big'); timersNow = D.timers;
    w = kind === 'small' ? small(D) : kind === 'lock' ? lockScreen(D, family) : kind === 'medium' ? medium(D) : big(D);
  }
  w.refreshAfterDate = new Date(Date.now() + 5 * 60000);
  Script.setWidget(w);
  await keepRunningNotes(timersNow);                   // a timer this phone started: its notification still there?
  await watchStill(timersNow);                         // the outboard: has the dinghy stopped?
} else if (args.shortcutParameter) {
  // Run from a Shortcut, e.g. "Hey Siri, boat note": Dictate Text -> Run Script (Harvest Watch) with the text.
  const p = args.shortcutParameter, text = String(typeof p === 'string' ? p : (p && p.text) || '').trim();
  const ok = text ? await addNote(text) : false;
  Script.setShortcutOutput(ok ? 'Saved for the maintenance tracker.' : 'Nothing to save.');
} else if (q.state) await switchTo(q.state);
else if (q.do) await doJob(q);
else if ('preview' in q) {
  if (q.preview === 'jobs') await jobsMedium(await loadJobs(false)).presentMedium();
  else await medium(await loadAll(true)).presentMedium();
} else await menu(await loadAll(true));
Script.complete();
