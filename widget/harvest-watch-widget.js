// Harvest Watch widget for iPhone, run by the free Scriptable app.  HARVEST_WATCH_WIDGET v1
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
// Reading needs nothing: the boat's data is public to read. Switching the state needs
// your Harvest Watch sign-in, asked for once and kept in the iPhone's keychain (only
// the sign-in's renewable pass is kept, never the password).
//
// iOS decides when widgets refresh - usually every 5 to 15 minutes. It's for a glance:
// the ntfy alarms are the ones to count on.

const APP_URL = 'https://harvestwatch.sailingharvestmoon.workers.dev/';   // Harvest Watch's address
const PROJECT = 'harvest-moon-watch', VESSEL = 'harvest-moon', BOAT = 'Harvest Moon';
const FB_API_KEY = 'AIzaSyCC_GubRIr1TV6pGHs0FgV7BoYfzQGuANE';               // public by design, as in the app
const FSB = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const STATES = ['sailing', 'motoring', 'anchored'];
const LABEL = { sailing: 'Sailing', motoring: 'Motoring', anchored: 'Anchored' };
const ICON = { sailing: '\u{26F5}', motoring: '\u{2699}\u{FE0E}', anchored: '\u{2693}' };
const KC_REFRESH = 'harvestwatch.refresh', KC_EMAIL = 'harvestwatch.email';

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
    if (D.anchor.armed && lat != null && val(al.anchorLat) != null) D.anchor.dist = feetBetween(val(al.anchorLat), val(al.anchorLon), lat, lon);
  }
  if (bs) {
    D.state = { state: val(bs.state), since: val(bs.since), src: val(bs.src), want: val(bs.want), wantAt: val(bs.wantAt) };
    const s = D.state;
    D.state.pending = s.want && s.want !== s.state && (s.wantAt || 0) > (s.since || 0) + 1000 && Date.now() - s.wantAt < 10 * 60000;
  }
  if (withForecast) {
    let model = br ? val(br.model) : null, B = null;
    try { B = br && val(br.data) ? JSON.parse(val(br.data)) : null; } catch (e) {}
    if (B) { D.briefing = { title: B.title, lines: (B.sections || []).slice(0, 4).map(x => `${x.h}: ${x.t}`) }; model = model || B.model; }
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
  a.message = 'Once, to switch Sailing / Motoring / Anchored from the widget. The same email and password as the app. Only a renewable pass is kept, in the iPhone keychain.';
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
async function idToken() {
  if (!Keychain.contains(KC_REFRESH)) return signIn();
  const r = new Request(`https://securetoken.googleapis.com/v1/token?key=${FB_API_KEY}`);
  r.method = 'POST'; r.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  r.body = 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(Keychain.get(KC_REFRESH));
  let d = null; try { d = await r.loadJSON(); } catch (e) {}
  if (d && d.id_token) { if (d.refresh_token) Keychain.set(KC_REFRESH, d.refresh_token); return d.id_token; }
  if (r.response && r.response.statusCode === 400) { Keychain.remove(KC_REFRESH); return signIn(); }   // pass revoked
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

//  drawing 
function txt(stack, s, size, color, weight) {
  const t = stack.addText(String(s));
  t.font = weight === 'bold' ? Font.boldSystemFont(size) : weight === 'semi' ? Font.semiboldSystemFont(size) : weight === 'round' ? Font.boldRoundedSystemFont(size) : Font.systemFont(size);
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
function chart(D, hours, w, h) {
  const H = (D.fc && D.fc.hours || []).slice(0, hours);
  if (H.length < 2) return null;
  const dc = new DrawContext(); dc.size = new Size(w, h); dc.opaque = false; dc.respectScreenScale = true;
  const top = 2, bot = 12, max = Math.max(10, ...H.map(x => Math.max(x.ws || 0, x.wg || 0))) * 1.1, bw = w / H.length;
  const y = v => top + (1 - v / max) * (h - top - bot);
  H.forEach((x, k) => {
    if (x.ws == null) return;
    dc.setFillColor(bandColor(x.ws)); dc.fillRect(new Rect(k * bw + .5, y(x.ws), Math.max(1, bw - 1), h - bot - y(x.ws)));
    if (x.wg != null) { dc.setFillColor(C.ink); dc.fillRect(new Rect(k * bw + .5, y(x.wg) - .75, Math.max(1, bw - 1), 1.5)); }
  });
  dc.setFont(Font.systemFont(8)); dc.setTextColor(C.muted);
  H.forEach((x, k) => { const hr = +x.t.slice(11, 13); if (k % 3 === 0) dc.drawTextInRect(`${hr % 12 || 12}${hr < 12 ? 'a' : 'p'}`, new Rect(k * bw, h - bot + 1, bw * 3, bot)); });
  return dc.getImage();
}
function runUrl(state) { return URLScheme.forRunningScript() + (state ? `?state=${state}` : ''); }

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
function footer(stack, D) {
  const t = Math.max(D.wind && D.wind.at || 0, D.anchor && D.anchor.at || 0);   // the newest word from the boat
  txt(stack, `${D.offline ? 'offline \u{B7} ' : ''}${t ? ago(t) : ''}`, 9, D.offline ? C.warn : C.muted);
}

function small(D) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.setPadding(12, 12, 10, 12);
  header(w, D, 10); w.addSpacer(4);
  windBlock(w, D, 34); w.addSpacer();
  const A = anchorLine(D); txt(w, A.alarm ? `${A.s} \u{26A0}` : A.s, 12, A.c, 'semi');
  footer(w, D);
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
  header(w, D, 11); w.addSpacer(4);
  const body = w.addStack(); body.layoutHorizontally(); body.topAlignContent();
  const left = body.addStack(); left.layoutVertically();
  windBlock(left, D, 30); left.addSpacer(3);
  const A = anchorLine(D); txt(left, A.alarm ? `${A.s} \u26A0` : A.s, 12, A.c, 'semi');
  if (D.wind && D.wind.depth != null) txt(left, `Depth ${D.wind.depth.toFixed(1)} ft`, 11, C.muted);
  left.addSpacer(5);
  const img = chart(D, 12, 150, 30);
  if (img) { const im = left.addImage(img); im.imageSize = new Size(150, 30); }
  if (D.fc) txt(left, `${D.fc.model} \u00B7 next 12 h`, 8, C.muted);
  body.addSpacer();
  const right = body.addStack(); right.layoutVertically();
  const cur = shownState(D);
  STATES.forEach((s, k) => { if (k) right.addSpacer(5); stateButton(right, s, cur, 92, 30, 11); });
  right.addSpacer(4);
  footer(right, D);
  w.addSpacer();
  w.url = runUrl(null);                     // elsewhere on it: the menu (switch, or open the app)
  return w;
}
// Large, and any taller size iOS offers: everything in rows, the buttons across.
function big(D) {
  const w = new ListWidget(); w.backgroundColor = C.bg; w.setPadding(14, 16, 12, 16);
  header(w, D, 12); w.addSpacer(6);
  const top = w.addStack(); top.layoutHorizontally(); top.topAlignContent();
  const l = top.addStack(); l.layoutVertically(); windBlock(l, D, 44);
  top.addSpacer();
  const r = top.addStack(); r.layoutVertically();
  const A = anchorLine(D); txt(r, A.alarm ? `${A.s} \u26A0` : A.s, 14, A.c, 'semi');
  if (D.wind && D.wind.depth != null) txt(r, `Depth ${D.wind.depth.toFixed(1)} ft`, 12, C.muted);
  footer(r, D);
  w.addSpacer(12);
  const row = w.addStack(); row.layoutHorizontally();
  const cur = shownState(D);
  STATES.forEach((s, k) => { if (k) row.addSpacer(8); stateButton(row, s, cur, 96, 40, 13); });
  w.addSpacer(14);
  const img = chart(D, 24, 308, 76);
  if (img) { const im = w.addImage(img); im.imageSize = new Size(308, 76); }
  if (D.fc) txt(w, `${D.fc.model} \u00B7 next 24 h, gusts as ticks`, 9, C.muted);
  if (D.briefing) {
    w.addSpacer(12);
    txt(w, D.briefing.title || 'Daily briefing', 12, C.accent, 'semi');
    for (const ln of D.briefing.lines.slice(1, 4)) { w.addSpacer(2); const t = txt(w, ln, 11, C.ink); t.lineLimit = 2; }
  }
  w.addSpacer();
  w.url = runUrl(null);
  return w;
}
function lockScreen(D, family) {
  const w = new ListWidget(), W = windText(D), A = anchorLine(D), st = shownState(D);
  const wind = W.unit ? `${W.big} kn ${W.dir}${D.wind.gust != null ? ` g${Math.round(D.wind.gust)}` : ''}` : W.small.startsWith('Vesper') ? 'Vesper off' : 'no wind';
  if (family === 'accessoryInline') { txt(w, `${wind} \u{B7} ${A.s.replace('\u{2693} ', '\u{2693}')}`, 12); }
  else if (family === 'accessoryCircular') {
    w.addSpacer(); const t = txt(w, W.big, 20, null, 'round'); t.centerAlignText();
    const u = txt(w, W.dir || 'kn', 10); u.centerAlignText(); w.addSpacer();
  } else {
    txt(w, `${st ? ICON[st] + ' ' + LABEL[st] : BOAT} \u{B7} ${wind}`, 13, null, 'semi');
    txt(w, A.alarm ? `${A.s} \u{26A0}` : A.s, 12);
    txt(w, ago(Math.max(D.wind && D.wind.at || 0, D.anchor && D.anchor.at || 0)), 10);
  }
  w.url = runUrl(null);
  return w;
}

//  run 
async function menu(D) {
  const a = new Alert(), S = D.state, st = shownState(D);
  a.title = `${BOAT}: ${st ? LABEL[st] : 'state unknown'}`;
  a.message = S && S.since ? `${S.pending ? 'Waiting for the boat to pick it up. ' : ''}Since ${clock(S.since)}${S.src ? ', set ' + ({ app: 'in the app', auto: 'automatically', frame: 'on the cabin display' }[S.src] || S.src) : ''}.` : '';
  const opts = STATES.filter(s => s !== st);
  opts.forEach(s => a.addAction(`${ICON[s]} ${LABEL[s]}`));
  a.addAction('Open Harvest Watch');
  a.addCancelAction('Cancel');
  const i = await a.presentAlert();
  if (i === -1) return;
  if (i === opts.length) { Safari.open(APP_URL); return; }
  await switchTo(opts[i]);
}
async function switchTo(s) {
  if (await setState(s)) {
    await notify(`${BOAT}: ${LABEL[s]}`, 'Sent. The boat picks it up within half a minute; the widget shows it at its next refresh.');
    try { App.close(); } catch (e) {}
  }
}

const family = String(config.widgetFamily || 'medium');
if (config.runsInWidget) {
  // small, medium, the Lock Screen shapes - and anything else (large, or a newer taller size) gets the big layout
  const kind = family === 'small' ? 'small' : family === 'medium' ? 'medium' : family.startsWith('accessory') ? 'lock' : 'big';
  const D = await load(kind === 'medium' || kind === 'big');
  const w = kind === 'small' ? small(D) : kind === 'lock' ? lockScreen(D, family) : kind === 'medium' ? medium(D) : big(D);
  w.refreshAfterDate = new Date(Date.now() + 5 * 60000);
  Script.setWidget(w);
} else {
  const want = args.queryParameters && args.queryParameters.state;
  if (want) await switchTo(want);
  else {
    const D = await load(true);
    if (args.queryParameters && 'preview' in args.queryParameters) await medium(D).presentMedium();
    else await menu(D);
  }
}
Script.complete();
