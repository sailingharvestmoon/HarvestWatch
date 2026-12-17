// Harvest Watch - Weather Worker (Cloudflare)
// ===========================================
// All of the weather that used to run on the Pi, running off the boat:
//
//   every 30 min  "Now" summary -> weather/<vessel>
//                 (NWS observation + text forecast, NOAA tides, sun, moon,
//                  pressure trend). Outside NWS land - the Bahamas, the
//                  Caribbean, well offshore - "Now" and the 3-day forecast
//                  come from Open-Meteo at the boat, and the place name from
//                  OpenStreetMap (see NWS_MAX_KM).
//   every hour    7-model point forecast -> weather/<vessel>-forecast
//                 + what each model said for this hour and a day ahead ->
//                   weather/<vessel>-fchist (for Validation in the app)
//                 + forecast warnings (see FORECAST WARNINGS)
//                 + the Daily Briefing, written from the forecast ->
//                   weather/<vessel>-briefing (pushed once a day if asked)
//                 Both are pushed by the Pi, from the boat's own address:
//                 this worker queues them in weather/<vessel>-outbox and
//                 sends one itself only as a backup (see PUSHES)
//   every 5 min   the boat's measured true wind, averaged by the hour ->
//                 weather/<vessel>-obs (Validation)
//   every 20 min  NOAA buoys and airport weather (METARs) near the boat ->
//                 weather/<vessel>-stations (Observations on the map)
//   every 3 h     the NWS marine forecast for the boat's zone ->
//                 weather/<vessel>-marine (Marine forecast)
//   on request    the forecast, within a minute of the app's Refresh button
//   by hand only  ?run=fronts (coded fronts -> weather/<vessel>-fronts) and
//                 ?run=wx (rain areas -> weather/<vessel>-fronts-wx). The app's
//                 Fronts view now shows NOAA WPC's own charts, loaded straight
//                 from WPC by the phone (WPC refuses Cloudflare), so these
//                 aren't scheduled.
//
// It is deliberately a SEPARATE worker from the anchor watcher, so nothing
// here can slow down or break a drag alarm.
//
// Position: the "Now" summary is always for the boat (vessels/<vessel>, the
// last fix the Pi published - still works while the Pi is off, it just
// stops moving). The model forecast is for the place chosen in the app
// (weather/<vessel>-places "active"), or the boat when none is chosen.
//
// Each cron run does at most ONE job, to stay inside the free plan's small
// CPU allowance. Bookkeeping lives in weather/<vessel>-wxstate.
//
// Variables (wrangler.toml [vars]): PROJECT_ID, VESSEL_ID, NWS_UA
// Secrets (Cloudflare dashboard, type "Secret"): FB_EMAIL, FB_PASSWORD - the boat
//   systems Firebase login, so writes pass the locked database rules (FIREBASE SIGN-IN)
//   NTFY_TOPIC, NTFY_TOKEN (and NTFY_SERVER if not ntfy.sh) - the same values
//   as the anchor watcher's, for the backup sends. Without them only the Pi
//   sends the briefing and the warnings (shown in the app's alert pages).
// Manual:  https://<worker-url>/?run=now | ?run=forecast | ?run=fronts | ?run=wx | ?status=1
//          ?run=briefing queues today's briefing as a test push (expires in an hour)
//          ?run=outbox  the backup sender's check, run now
// Data:    https://<worker-url>/data  - everything the app knows, as plain JSON
//          (?only=position,instruments,... to pick sections, ?pretty=1 to indent)

const FALLBACK = { lat: 44.10, lon: -69.10 };            // midcoast Maine
// NWS answers for some places outside the US - the northern Bahamas are inside
// its forecast grid - but then names the nearest US town (in Florida, from the
// Abacos) and reports that town's airport weather. So NWS is used only when its
// nearest town is within this distance of the boat. Anywhere else "Now" and the
// forecast come from Open-Meteo at the boat, and the name from OpenStreetMap.
const NWS_MAX_KM = 60;
const NOW_EVERY_MIN = 30, FC_EVERY_MIN = 60, FC_MIN_GAP_MIN = 2, FRONTS_EVERY_MIN = 30, WX_EVERY_MIN = 60;

const FC_MODELS = [
  ['ecmwf', ['ecmwf_ifs', 'ecmwf_ifs025']],                 // 9 km HRES first (what PredictWind shows); 25 km open data as fallback
  ['gfs',   ['gfs_global', 'gfs_seamless']],                 // pure runs, not the "seamless" blends
  ['ukmo',  ['ukmo_global_deterministic_10km', 'ukmo_seamless']],
  ['icon',  ['icon_global', 'icon_seamless']],
  // NAM was here: Open-Meteo has had no new NAM run since 3 Nov 2026.
  ['hrrr',  ['ncep_hrrr_conus', 'gfs_hrrr']],
  ['aifs',  ['ecmwf_aifs025_single', 'ecmwf_aifs025']],
];
// cell_selection=sea: Open-Meteo's default ("land") picks a nearby LAND grid cell
// at the boat's elevation - wrong for a boat at anchor, and a likely reason these
// numbers differed from PredictWind's. "sea" picks the water cell.
const FC_VARS = ['weather_code', 'is_day', 'wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m',
                 'precipitation', 'cape', 'cloud_cover', 'temperature_2m', 'pressure_msl'];
const FC_ROUND = { precipitation: 1, pressure_msl: 1, wind_speed_10m: 1, wind_gusts_10m: 1 };
const FC_DAYS = 7;

export default {
  async scheduled(event, env, ctx) {
    const e = cfg(env);
    // Most minutes this worker writes nothing, so give the sign-in check-in
    // (authcheck/cloud-weather, every 10 min) a chance of its own.
    if (new Date().getUTCMinutes() % 10 === 0) ctx.waitUntil(fbHeaders(e, 'cloud-weather').catch(() => {}));
    ctx.waitUntil(tick(e).catch(e => console.log('tick failed:', String(e && e.stack || e))));
  },
  async fetch(request, env) {
    const e = cfg(env), u = new URL(request.url);
    if (u.pathname === '/wpc') return wpcRelay(request, u);
    try {
      if (u.searchParams.get('auth') === '1') return json(await fbDiag(e, 'cloud-weather'));
      if (u.pathname === '/data') return dataFeed(e, u);
      if (u.searchParams.get('run') === 'now') return json(await jobNow(e, await getState(e)));
      if (u.searchParams.get('run') === 'forecast') return json(await jobForecast(e, await getState(e)));
      if (u.searchParams.get('run') === 'obs') return json(await jobObs(e, await getState(e)));
      if (u.searchParams.get('run') === 'stations') return json(await jobStations(e, await getState(e)));
      if (u.searchParams.get('run') === 'marine') return json(await jobMarine(e, await getState(e)));
      if (u.searchParams.get('run') === 'bahamas') return json(await jobBahamas(e, await getState(e)));
      if (u.searchParams.get('run') === 'briefing') return json(await briefPush(e, await getState(e), true));
      if (u.searchParams.get('run') === 'outbox') return json(await outboxTick(e));
      if (u.searchParams.get('run') === 'fronts') return json(await jobFronts(e, await getState(e)));
      if (u.searchParams.get('run') === 'wx') return json(await jobWx(e, await getState(e)));
      const st = await getState(e);
      return json({ ok: true, lastNow: ago(st.lastNow), lastForecast: ago(st.lastFc), station: st.station,
                    hint: 'Add ?run=now or ?run=forecast to run a job by hand.' });
    } catch (err) { return json({ ok: false, error: String(err && err.stack || err) }, 500); }
  }
};

// Relay for NOAA WPC chart files (fronts & pressure). WPC doesn't answer
// GitHub's build machines, so the map build fetches through here.
// Only WPC /kml/ files are passed through.
async function wpcRelay(request, u) {
  let t;
  try { t = new URL(u.searchParams.get('u') || ''); } catch { return new Response('bad url', { status: 400 }); }
  if (t.protocol !== 'https:' || !/(^|\.)wpc\.ncep\.noaa\.gov$/.test(t.hostname) || !t.pathname.startsWith('/kml/'))
    return new Response('not allowed', { status: 403 });
  const r = await fetch(t.toString(), { method: request.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; harvest-watch)' } });
  const h = new Headers();
  for (const k of ['content-type', 'last-modified']) { const v = r.headers.get(k); if (v) h.set(k, v); }
  return new Response(request.method === 'HEAD' ? null : r.body, { status: r.status, headers: h });
}

function cfg(env) {
  const t = v => typeof v === 'string' ? v.trim() : v;
  return { PROJECT_ID: t(env.PROJECT_ID) || 'harvest-moon-watch', VESSEL_ID: t(env.VESSEL_ID) || 'harvest-moon',
           NWS_UA: t(env.NWS_UA) || 'harvest-watch (sailingharvestmoon@gmail.com)',
           FB_API_KEY: t(env.FB_API_KEY), FB_EMAIL: t(env.FB_EMAIL), FB_PASSWORD: t(env.FB_PASSWORD),
           NTFY_TOPIC: t(env.NTFY_TOPIC), NTFY_TOKEN: t(env.NTFY_TOKEN), NTFY_SERVER: t(env.NTFY_SERVER) };
}
const json = (o, s = 200) => new Response(JSON.stringify(o, null, 2), { status: s, headers: { 'content-type': 'application/json' } });
const ago = ms => ms ? Math.round((Date.now() - ms) / 60000) + ' min ago' : 'never';

// ─── Firestore (REST, same open rules as everything else) ─────────
const FS = e => `https://firestore.googleapis.com/v1/projects/${e.PROJECT_ID}/databases/(default)/documents`;
async function fsGet(e, path, mask) {
  const q = mask ? '?' + mask.map(m => 'mask.fieldPaths=' + m).join('&') : '';
  const r = await fetch(`${FS(e)}/${path}${q}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GET ${path} -> ${r.status}`);
  return (await r.json()).fields || {};
}
// --- FIREBASE SIGN-IN --------------------------------------------
// The database rules let anyone read, but only signed-in boat systems (and the
// signed-in app) write. This worker signs in with the "boat systems" login:
//   Cloudflare dashboard -> this worker -> Settings -> Variables and Secrets,
//   type "Secret":  FB_EMAIL, FB_PASSWORD
// FB_API_KEY is the project's public Web API key (default below; a variable of
// the same name overrides it). Without the secrets, writes go out unsigned -
// exactly as before the rules were locked. Sign-in failures never throw.
// The token is reused between runs while Cloudflare keeps the worker warm;
// otherwise it signs in again, well inside Firebase's limits.
const FB_API_KEY_DEFAULT = 'AIzaSyCC_GubRIr1TV6pGHs0FgV7BoYfzQGuANE';
const FB = { id: null, exp: 0, refresh: null, uid: null, nextTry: 0, lastCheck: 0, failing: false,
             lastError: '', lastCheckResult: '', warnedMissing: false };
async function fbHeaders(env, name, force) {
  const key = env.FB_API_KEY || FB_API_KEY_DEFAULT, email = env.FB_EMAIL, pw = env.FB_PASSWORD;
  const now = Date.now();
  if (!key || key.startsWith('__') || !email || !pw) {
    if (!FB.warnedMissing && new Date(now).getUTCMinutes() % 10 === 0) {
      FB.warnedMissing = true;
      console.log(`firebase sign-in: ${!email ? 'FB_EMAIL' : !pw ? 'FB_PASSWORD' : 'API key'} not set - writes go out unsigned`);
    }
    return {};
  }
  if (!(FB.id && now < FB.exp - 300000) && now >= FB.nextTry) {
    try {
      let d = null;
      if (FB.refresh) {
        const r = await fetch(`https://securetoken.googleapis.com/v1/token?key=${key}`, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(FB.refresh) });
        if (r.ok) { const j = await r.json(); d = { id: j.id_token, refresh: j.refresh_token, exp: +j.expires_in, uid: j.user_id }; }
        else FB.refresh = null;
      }
      if (!d) {
        const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${key}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: pw, returnSecureToken: true }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
        d = { id: j.idToken, refresh: j.refreshToken, exp: +j.expiresIn, uid: j.localId };
      }
      Object.assign(FB, { id: d.id, refresh: d.refresh || FB.refresh, exp: now + (d.exp || 3600) * 1000,
                          uid: d.uid || FB.uid, nextTry: 0 });
      if (FB.failing) console.log('firebase sign-in: working again');
      FB.failing = false;
    } catch (err) {
      if (!FB.failing) console.log(`firebase sign-in FAILED: ${err.message} - will keep retrying`);
      FB.failing = true; FB.nextTry = now + 120000; FB.lastError = err.message;
    }
  }
  if (!(FB.id && now < FB.exp)) return {};
  // Every 10 minutes: authcheck/<name>, which only a signed-in writer can do -
  // a live check that this worker will pass the locked rules.
  if (force || (now - FB.lastCheck > 9 * 60000 && new Date(now).getUTCMinutes() % 10 === 0)) {
    FB.lastCheck = now;
    try {
      const r = await fetch(`https://firestore.googleapis.com/v1/projects/${env.PROJECT_ID}/databases/(default)/documents/authcheck/${name}` +
        '?updateMask.fieldPaths=at&updateMask.fieldPaths=uid', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + FB.id },
        body: JSON.stringify({ fields: { at: { integerValue: String(now) }, uid: { stringValue: FB.uid || '' } } }) });
      FB.lastCheckResult = r.ok ? 'written' : `refused (${r.status}) ${(await r.text()).slice(0, 160)}`;
      if (!r.ok) console.log(`authcheck/${name} write ${FB.lastCheckResult}`);
    } catch (err) { FB.lastCheckResult = 'no answer: ' + err.message; }
  }
  return { Authorization: 'Bearer ' + FB.id };
}
// <worker-url>/?auth=1 - says whether this worker can sign in, and why not.
// Never shows the email or password; at most one real sign-in per 30 s.
async function fbDiag(env, name) {
  const out = { worker: name, FB_EMAIL: env.FB_EMAIL ? 'set' : 'MISSING', FB_PASSWORD: env.FB_PASSWORD ? 'set' : 'MISSING',
                apiKey: env.FB_API_KEY ? 'from a variable' : 'built in' };
  if (!env.FB_EMAIL || !env.FB_PASSWORD) {
    out.result = 'Add FB_EMAIL and FB_PASSWORD under Settings -> Variables and Secrets (type Secret), then Deploy.';
    return out;
  }
  if (Date.now() - (FB.lastDiag || 0) > 30000) {
    FB.lastDiag = Date.now();
    Object.assign(FB, { id: null, exp: 0, refresh: null, nextTry: 0, failing: false, lastError: '', lastCheckResult: '' });
  }
  const h = await fbHeaders(env, name, true);
  out.signIn = h.Authorization ? `ok (login uid ends ${(FB.uid || '').slice(-6)})` : `FAILED: ${FB.lastError || 'unknown'}`;
  out.checkIn = FB.lastCheckResult || 'not attempted';
  out.result = h.Authorization && FB.lastCheckResult === 'written' ? 'ALL GOOD - this worker signs in and passes the rules.'
             : 'Not working yet - send this to Claude.';
  return out;
}

async function fsWrite(e, path, obj, masked) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined || v === '') continue;
    fields[k] = typeof v === 'boolean' ? { booleanValue: v }
      : Number.isInteger(v) ? { integerValue: String(v) }
      : typeof v === 'number' ? { doubleValue: v } : { stringValue: String(v) };
  }
  // masked: touch only these fields. Unmasked: replace the whole document
  // (as weather.py did) so a field that failed this time is not left behind
  // looking current.
  const q = masked ? '?' + Object.keys(fields).map(k => 'updateMask.fieldPaths=' + k).join('&') : '';
  const r = await fetch(`${FS(e)}/${path}${q}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...(await fbHeaders(e, 'cloud-weather')) }, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error(`PATCH ${path} -> ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
const num = f => f ? (f.doubleValue !== undefined ? Number(f.doubleValue) : f.integerValue !== undefined ? Number(f.integerValue) : null) : null;
const str = f => f && f.stringValue !== undefined ? f.stringValue : '';
const parse = (s, d) => { try { return JSON.parse(s); } catch (e) { return d; } };

async function getState(e) {
  const f = await fsGet(e, `weather/${e.VESSEL_ID}-wxstate`) || {};
  return { lastNow: num(f.lastNow) || 0, lastFc: num(f.lastFc) || 0, lastFronts: num(f.lastFronts) || 0, lastWx: num(f.lastWx) || 0,
           station: parse(str(f.station), null), pressLog: parse(str(f.pressLog), []),
           place: parse(str(f.place), null), pressSrc: str(f.pressSrc),
           lastObs: num(f.lastObs) || 0, fcAlert: parse(str(f.fcAlert), {}),
           lastStations: num(f.lastStations) || 0, lastMarine: num(f.lastMarine) || 0, briefDay: str(f.briefDay),
           briefNote: str(f.briefNote),
           lastBah: num(f.lastBah) || 0,
           marineOk: !!(f.marineOk && f.marineOk.booleanValue) };
}
async function boatPosition(e) {
  try {
    const f = await fsGet(e, `vessels/${e.VESSEL_ID}`, ['lat', 'lon']);
    const lat = num(f && f.lat), lon = num(f && f.lon);
    if (lat !== null && lon !== null) return { lat, lon };
  } catch (err) {}
  return { ...FALLBACK };
}
async function forecastPosition(e) {
  try {
    const f = await fsGet(e, `weather/${e.VESSEL_ID}-places`, ['active']);
    const a = parse(str(f && f.active), null);
    if (a && a.lat !== undefined && a.lon !== undefined) return { lat: +a.lat, lon: +a.lon, place: a.name || '' };
  } catch (err) {}
  return { ...(await boatPosition(e)), place: '' };
}

// ─── the scheduler ────────────────────────────────────────────────
async function tick(e) {
  const st = await getState(e), now = Date.now();
  let req = 0;
  try { req = num((await fsGet(e, `weather/${e.VESSEL_ID}-forecast`, ['requestAt']) || {}).requestAt) || 0; } catch (err) {}
  const fcDue = now - st.lastFc > FC_EVERY_MIN * 60000 || (req > st.lastFc && now - st.lastFc > FC_MIN_GAP_MIN * 60000);
  if (fcDue) return jobForecast(e, st);
  if (now - st.lastNow > NOW_EVERY_MIN * 60000) return jobNow(e, st);
  if (now - st.lastObs > OBS_EVERY_MIN * 60000) return jobObs(e, st);
  if (now - st.lastStations > STATIONS_EVERY_MIN * 60000) return jobStations(e, st);
  if (now - st.lastMarine > (st.marineOk ? MARINE_EVERY_MIN : 20) * 60000) return jobMarine(e, st);
  if (now - st.lastBah > BAH_EVERY_MIN * 60000) return jobBahamas(e, st);
  // Nothing else due: queue the briefing if it's time (every 5 min), then
  // send anything the boat hasn't (see PUSHES).
  const brief = new Date(now).getUTCMinutes() % 5 === 0 ? await briefPush(e, st) : null;
  return { brief, ...(await outboxTick(e)) };
}

// ═══ JOB: surface fronts (WPC coded bulletins) ════════════════════
// WPC's "Coded Surface Frontal Positions": the analysis every 3 h (CODSUS,
// high-res ASUS02 at 0.1 deg) and the 12-48 h forecasts (CODSRP). The app
// draws them as sharp lines. Written to weather/<vessel>-fronts.
export function codCoord(tok) {
  if (!/^\d{4,7}$/.test(tok)) return null;
  const hi = tok.length >= 6;
  const la = hi ? +tok.slice(0, 3) / 10 : +tok.slice(0, 2), lo = hi ? +tok.slice(3) / 10 : +tok.slice(2);
  if (la > 90 || lo > 360) return null;
  return [Math.round(la * 10) / 10, -Math.round((lo > 180 ? lo - 360 : lo) * 10) / 10];
}
const COD_KEYS = new Set(['HIGHS', 'LOWS', 'COLD', 'WARM', 'STNRY', 'OCFNT', 'TROF', 'DRYLINE']);
export function parseCOD(text, issuedMs) {
  const iss = new Date(issuedMs), frames = [];
  let fr = null, feat = null;
  const close = () => { if (feat && fr) {
      if (feat.k === 'HIGHS' || feat.k === 'LOWS') {
        for (let i = 0; i + 1 < feat.nums.length; i += 2) { const c = codCoord(feat.nums[i + 1]); if (c) fr.hl.push([feat.k[0], +feat.nums[i], c[0], c[1]]); }
      } else {
        const pts = feat.nums.map(codCoord).filter(Boolean);
        if (pts.length > 1) fr.fr.push([feat.k, feat.q, pts.flat()]);
      } }
    feat = null; };
  // MMDDHH (analysis) / DDHHMM (forecast) -> ms, year/month from the issue time
  const when = (mo, d, h, mi) => {
    let t = Date.UTC(iss.getUTCFullYear(), mo, d, h, mi);
    if (t - issuedMs > 200 * 86400e3) t = Date.UTC(iss.getUTCFullYear() - 1, mo, d, h, mi);
    if (issuedMs - t > 200 * 86400e3) t = Date.UTC(iss.getUTCFullYear() + 1, mo, d, h, mi);
    return t;
  };
  for (const raw of String(text).split('\n')) {
    const line = raw.trim(); if (!line) continue;
    if (line.startsWith('$$')) { close(); break; }
    let m = line.match(/^(\d+)\s*HR PROG VALID (\d{2})(\d{2})(\d{2})Z/);
    if (m) {
      close();
      let mo = iss.getUTCMonth(); const d = +m[2];
      if (d < iss.getUTCDate() - 7) mo += 1;                        // crossed into next month
      fr = { t: when(mo, d, +m[3], +m[4]), kind: 'forecast', lead: +m[1], hl: [], fr: [] }; frames.push(fr); continue;
    }
    m = line.match(/^VALID (\d{2})(\d{2})(\d{2})Z/);
    if (m) { close(); fr = { t: when(+m[1] - 1, +m[2], +m[3], 0), kind: 'analysis', hl: [], fr: [] }; frames.push(fr); continue; }
    if (!fr) continue;
    const tok = line.split(/\s+/);
    if (COD_KEYS.has(tok[0])) {
      close(); feat = { k: tok[0], q: '', nums: [] };
      for (const x of tok.slice(1)) { if (/^\d+$/.test(x)) feat.nums.push(x); else if (!feat.nums.length) feat.q += (feat.q ? ' ' : '') + x; }
    } else if (feat && /^\d/.test(tok[0])) { for (const x of tok) if (/^\d+$/.test(x)) feat.nums.push(x); }
    else close();
  }
  close();
  return frames.filter(f => f.fr.length || f.hl.length);
}
// National Forecast Chart (mapservices.weather.noaa.gov): WPC's day 1-3 fronts
// and highs/lows as vectors. Layers per day: 1 + 12(d-1) highs/lows, 2 + 12(d-1) fronts.
const NFC = 'https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/natl_fcst_wx_chart/MapServer';
const NFC_KIND = [[/cold/i, 'COLD'], [/warm/i, 'WARM'], [/stationary/i, 'STNRY'], [/occlu/i, 'OCFNT'], [/dry/i, 'DRYLINE'], [/trough|squall|outflow/i, 'TROF']];
const MON3 = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
export function nfcTime(txt) {
  const m = String(txt).match(/Valid:\s*\w+\s+(Morning|Afternoon|Evening|Night)\s+(\w{3})\w*\s+(\d{1,2})\s+(\d{4})/i);
  if (!m || MON3[m[2].toUpperCase()] === undefined) return null;
  const h = { morning: 12, afternoon: 18, evening: 24, night: 30 }[m[1].toLowerCase()];
  return Date.UTC(+m[4], MON3[m[2].toUpperCase()], +m[3]) + h * 3600e3;
}
async function nfcFrames() {
  const q = async id => {
    const r = await fetch(`${NFC}/${id}/query?where=1%3D1&outFields=popupconte,feat&returnGeometry=true&outSR=4326&f=geojson`);
    if (!r.ok) throw new Error(`layer ${id} HTTP ${r.status}`);
    return (await r.json()).features || [];
  };
  const frames = [];
  for (const d of [2, 3]) {
    const [hl, fr] = await Promise.all([q(1 + 12 * (d - 1)), q(2 + 12 * (d - 1))]);
    const t = [...fr, ...hl].map(f => nfcTime((f.properties || {}).popupconte)).find(Boolean);
    if (!t) continue;
    const F = { t, kind: 'forecast', src: 'nfc', day: d, hl: [], fr: [] };
    for (const f of hl) {
      const c = (f.geometry || {}).coordinates, k = /high/i.test((f.properties || {}).feat) ? 'H' : /low/i.test((f.properties || {}).feat) ? 'L' : null;
      if (k && c) F.hl.push([k, '', Math.round(c[1] * 10) / 10, Math.round(c[0] * 10) / 10]);
    }
    for (const f of fr) {
      const g = f.geometry || {}, feat = (f.properties || {}).feat || '';
      const k = (NFC_KIND.find(([re]) => re.test(feat)) || [null, 'TROF'])[1];
      const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
      for (const ln of lines) if (ln.length > 1) F.fr.push([k, '', ln.flatMap(([lo, la]) => [Math.round(la * 100) / 100, Math.round(lo * 100) / 100])]);
    }
    if (F.fr.length || F.hl.length) frames.push(F);
  }
  return frames;
}
async function jobFronts(e, st) {
  const hdr = { 'User-Agent': e.NWS_UA, 'Accept': 'application/ld+json' };
  // NWS API product ids are 3+3: type COD, location SUS (analysis) / SRP (forecast)
  const list = async type => ((await getJson(`https://api.weather.gov/products/types/${type.slice(0, 3)}/locations/${type.slice(3)}`, hdr)) || {})['@graph'] || [];
  const text = async id => (await getJson(`https://api.weather.gov/products/${id}`, hdr)).productText || '';
  const out = [], notes = [];
  try {
    const all = (await list('CODSUS')).sort((a, b) => Date.parse(b.issuanceTime) - Date.parse(a.issuanceTime));
    notes.push(`CODSUS: ${all.length} listed`);
    let pick = all.filter(p => p.wmoCollectiveId === 'ASUS02');
    if (!pick.length) pick = all;
    pick = pick.filter(p => Date.now() - Date.parse(p.issuanceTime) < 30 * 3600e3).slice(0, 10);
    for (const p of pick) {
      try { const got = parseCOD(await text(p.id), Date.parse(p.issuanceTime)); if (!got.length) notes.push('CODSUS ' + p.id + ': nothing decoded'); out.push(...got); } catch (err) { notes.push('CODSUS ' + p.id + ': ' + err.message); }
    }
  } catch (err) { notes.push('CODSUS list: ' + err.message); }
  try {
    const srp = await list('CODSRP'); notes.push(`CODSRP: ${srp.length} listed`);
    const p = srp.sort((a, b) => Date.parse(b.issuanceTime) - Date.parse(a.issuanceTime))[0];
    if (p) out.push(...parseCOD(await text(p.id), Date.parse(p.issuanceTime)).map(f => ({ ...f, issued: Date.parse(p.issuanceTime) })));
  } catch (err) { notes.push('CODSRP: ' + err.message); }
  // Days 2-3 from the National Forecast Chart map service (vector fronts, no pressures).
  try { const nfc = await nfcFrames(); notes.push(`NFC: ${nfc.length} frames`); out.push(...nfc); } catch (err) { notes.push('NFC: ' + err.message); }
  // one frame per valid time: analyses win over forecasts, coded bulletins over the NFC
  const byT = new Map();
  const rank = f => f.kind === 'analysis' ? 2 : f.src === 'nfc' ? 0 : 1;
  for (const f of out) { const k = f.t, cur = byT.get(k); if (!cur || rank(f) > rank(cur)) byT.set(k, f); }
  // NFC frames only extend past the coded forecasts
  const lastCoded = Math.max(0, ...out.filter(f => f.src !== 'nfc').map(f => f.t));
  const frames = [...byT.values()].filter(f => f.src !== 'nfc' || f.t > lastCoded).sort((a, b) => a.t - b.t);
  const at = Date.now();
  if (frames.length) await fsWrite(e, `weather/${e.VESSEL_ID}-fronts`, { data: JSON.stringify({ at, frames }), updatedAt: at });
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastFronts: frames.length ? at : at - (FRONTS_EVERY_MIN - 10) * 60000 }, true);
  return { ok: frames.length > 0, frames: frames.map(f => `${new Date(f.t).toISOString().slice(5, 16)} ${f.kind}${f.lead ? ' +' + f.lead + 'h' : ''}: ${f.fr.length} fronts, ${f.hl.length} H/L`), notes };
}

// ═══ JOB: rain & weather areas (National Forecast Chart, days 1-3) ═══
// WPC's precipitation areas as polygons, drawn under the fronts in the app.
// Its own job so it gets its own budget of fetches (about 30 here; the free
// plan allows 50 per run). Same map service and query as nfcFrames above.
// Layer ids: 12 per day; these are the offsets within a day.
const WX_LAYERS = [[4, 'RA'], [3, 'TSRA'], [5, 'MIX'], [6, 'SN'], [10, 'FZRA'], [11, 'HSN'], [8, 'FF'], [7, 'SVR']];
async function nfcQuery(id) {
  const r = await fetch(`${NFC}/${id}/query?where=1%3D1&outFields=popupconte,feat&returnGeometry=true&outSR=4326&f=geojson`);
  if (!r.ok) throw new Error(`layer ${id} HTTP ${r.status}`);
  return (await r.json()).features || [];
}
// One ring [[lon, lat], ...] -> flat [lat, lon, ...], thinned to points at least
// `tol` degrees apart. Rings that thin to under 3 points are dropped.
export function wxRing(pts, tol) {
  const out = []; let pa = null, po = null;
  for (const p of pts || []) {
    const a = Math.round(p[1] * 100) / 100, o = Math.round(p[0] * 100) / 100;
    if (pa !== null && Math.abs(a - pa) < tol && Math.abs(o - po) < tol) continue;
    out.push(a, o); pa = a; po = o;
  }
  return out.length >= 6 ? out : null;
}
export function wxAreas(raw, tol) {
  const areas = [];
  for (const [k, g] of raw) {
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    for (const p of polys) { const rings = (p || []).map(r => wxRing(r, tol)).filter(Boolean); if (rings.length) areas.push([k, rings]); }
  }
  return areas;
}
async function jobWx(e, st) {
  const raw = [], notes = []; let good = 0;
  for (const d of [1, 2, 3]) {
    const base = 12 * (d - 1), geo = []; let t = null;
    for (const [off, k] of WX_LAYERS) {
      try {
        const feats = await nfcQuery(base + off); good++;
        for (const f of feats) { t = t || nfcTime((f.properties || {}).popupconte); if (f.geometry) geo.push([k, f.geometry]); }
      } catch (err) { notes.push(`day ${d} layer ${base + off}: ${err.message}`); }
    }
    // the areas' own popups may not carry the valid time; the day's highs/lows do
    if (geo.length && !t) { try { t = (await nfcQuery(base + 1)).map(f => nfcTime((f.properties || {}).popupconte)).find(Boolean) || null; } catch (err) {} }
    if (geo.length && !t) notes.push(`day ${d}: ${geo.length} areas but no valid time, skipped`);
    if (geo.length && t) raw.push({ day: d, t, geo });
    else if (!geo.length) notes.push(`day ${d}: no areas`);
  }
  const at = Date.now();
  if (!good) {   // service down: keep the last good areas, try again in ~10 min
    await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastWx: at - (WX_EVERY_MIN - 10) * 60000 }, true);
    return { ok: false, notes };
  }
  // Firestore caps a field near 1 MB: thin the outlines further until it fits.
  let data = '', days = [];
  for (const tol of [0.04, 0.1, 0.25, 0.5]) {
    days = raw.map(x => ({ day: x.day, t: x.t, areas: wxAreas(x.geo, tol) })).filter(x => x.areas.length);
    data = JSON.stringify({ at, days });
    if (data.length < 800000) { if (tol > 0.04) notes.push(`outlines thinned to ${tol} deg to fit`); break; }
  }
  if (data.length >= 800000) {
    notes.push(`too large (${data.length} chars), not saved`);
    await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastWx: at }, true);
    return { ok: false, notes };
  }
  await fsWrite(e, `weather/${e.VESSEL_ID}-fronts-wx`, { data, updatedAt: at });
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastWx: at }, true);
  const count = a => Object.entries(a.reduce((m, [k]) => (m[k] = (m[k] || 0) + 1, m), {})).map(([k, n]) => `${n} ${k}`).join(', ');
  return { ok: true, days: days.map(x => `day ${x.day} valid ${new Date(x.t).toISOString().slice(5, 16)}: ${count(x.areas)}`),
           size: data.length, notes };
}

// ═══ JOB: 7-model point forecast ══════════════════════════════════
const round = (a, nd) => (a || []).map(v => v === null || v === undefined ? null : nd ? Math.round(v * 10 ** nd) / 10 ** nd : Math.round(v));
// Open-Meteo's free API refuses "Too many concurrent requests" per address,
// and a Cloudflare worker shares its address with others - which is why
// ECMWF (or any model) sometimes came back unavailable. So: at most two
// requests at a time (omPool), and a refusal or a server error is waited
// out and asked again; a plain "no" (bad model, no data) is not.
const pause = ms => new Promise(res => setTimeout(res, ms));
async function omJson(url, tries = 4) {
  let last;
  for (let k = 0; k < tries; k++) {
    let again = true;
    try {
      const r = await fetch(url); const j = await r.json().catch(() => null);
      if (r.ok && j && !j.error) return j;
      last = new Error((j && j.reason) || 'HTTP ' + r.status);
      again = r.status === 429 || r.status >= 500 || /concurrent|too many|limit|timeout/i.test(last.message);
    } catch (err) { last = err; }               // network trouble: worth another go
    if (!again || /daily api request limit/i.test(last.message)) break;
    if (k < tries - 1) await pause(2000 * (k + 1) + Math.random() * 1500);
  }
  throw last;
}
async function omPool(tasks, size = 2) {        // run async functions, `size` at a time, results in order
  const out = new Array(tasks.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, async () => {
    while (next < tasks.length) { const i = next++; try { out[i] = await tasks[i](); } catch (err) { out[i] = null; } }
  }));
  return out;
}
// Each feed's run times, from Open-Meteo's own metadata (the API name and the
// data name differ). Shown in the app as "ECMWF 12z run, out 18:37".
const OM_META = { ecmwf_ifs: 'ecmwf_ifs', ecmwf_ifs025: 'ecmwf_ifs025', gfs_global: 'ncep_gfs013', gfs_seamless: 'ncep_gfs013',
  ukmo_global_deterministic_10km: 'ukmo_global_deterministic_10km', ukmo_seamless: 'ukmo_global_deterministic_10km',
  icon_global: 'dwd_icon', icon_seamless: 'dwd_icon', ncep_nam_conus: 'ncep_nam_conus', ncep_hrrr_conus: 'ncep_hrrr_conus',
  gfs_hrrr: 'ncep_hrrr_conus', ecmwf_aifs025_single: 'ecmwf_aifs025_single', ecmwf_aifs025: 'ecmwf_aifs025_single' };
async function omRun(api) {
  const name = OM_META[api]; if (!name) return null;
  const j = await omJson(`https://api.open-meteo.com/data/${name}/static/meta.json`, 2);
  const t = j && j.last_run_initialisation_time;
  return t ? { run: t * 1000, out: (j.last_run_availability_time || 0) * 1000, every: j.update_interval_seconds || 0, end: (j.data_end_time || 0) * 1000 } : null;
}
// Each model's feeds are tried in order until one has wind in it. An answer
// with no wind at all (Open-Meteo sometimes gives AIFS like that, all nulls)
// used to end the search as "no coverage here" without trying the next feed,
// which is why AIFS came and went; a failed request (an error, a timeout) is
// now also asked once more before moving on.
async function fcModel(apis, lat, lon) {
  let last = 'failed', empty = null;
  for (const name of apis) {
    for (let k = 0; k < 1; k++) {               // omJson does the asking again
      try {
        const j = await omJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}`
          + `&hourly=${FC_VARS.join(',')}&daily=sunrise,sunset&models=${name}&wind_speed_unit=kn&temperature_unit=fahrenheit&cell_selection=sea`
          + `&precipitation_unit=mm&timezone=auto&forecast_days=${FC_DAYS}`);
        const h = j.hourly || {};
        if ((h.wind_speed_10m || []).some(v => v !== null)) return { j, meta: { api: name, ok: true, err: '' } };
        if (!empty) empty = { j, meta: { api: name, ok: false, err: 'no coverage here' } };
        break;                                   // answered, but empty: try the next feed
      } catch (err) { last = String(err.message || err).slice(0, 120); }
    }
  }
  return empty || { j: null, meta: { ok: false, err: last } };
}
async function jobForecast(e, st) {
  const p = await forecastPosition(e);
  const got = await omPool([
    ...FC_MODELS.map(([, apis]) => () => fcModel(apis, p.lat, p.lon)),
    () => omJson(`https://marine-api.open-meteo.com/v1/marine?latitude=${p.lat.toFixed(4)}&longitude=${p.lon.toFixed(4)}`
      + `&hourly=wave_height,wave_direction,wave_period&length_unit=imperial&timezone=auto&forecast_days=${FC_DAYS}`),
    // UV index for the table's UV row: one request, Open-Meteo's own best model
    // (asked separately so a model without UV can't fail the wind request).
    () => omJson(`https://api.open-meteo.com/v1/forecast?latitude=${p.lat.toFixed(4)}&longitude=${p.lon.toFixed(4)}`
      + `&hourly=uv_index&timezone=auto&forecast_days=${FC_DAYS}`)
  ]);
  const res = got.slice(0, FC_MODELS.length).map(r => r || { j: null, meta: { ok: false, err: 'failed' } });
  const [marine, uvj] = got.slice(FC_MODELS.length);
  const base = res.find(r => r.j && r.j.hourly && r.j.hourly.time);
  if (!base) { await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastFc: Date.now() - (FC_EVERY_MIN - 10) * 60000 }, true); return { ok: false, note: 'no model answered' }; }
  const T = base.j.hourly.time, models = {}, now0 = Date.now();
  FC_MODELS.forEach(([id], i) => {
    const { j, meta } = res[i];
    if (j && j.hourly) {
      const h = j.hourly, idx = new Map((h.time || []).map((t, k) => [t, k]));
      meta.h = {};
      for (const v of FC_VARS) meta.h[v] = round(T.map(t => { const k = idx.get(t); return k === undefined || !h[v] ? null : h[v][k]; }), FC_ROUND[v] || 0);
      if (meta.ok) meta.got = now0;
    }
    models[id] = meta;
  });
  // A model that failed this time keeps its last good forecast (up to 12 h
  // old, same spot), marked stale with when it was fetched, rather than
  // going blank. The app says so.
  const failed = FC_MODELS.map(([id]) => id).filter(id => !models[id].ok);
  let kept = [];
  if (failed.length) {
    try {
      const prev = parse(str((await fsGet(e, `weather/${e.VESSEL_ID}-forecast`) || {}).data), null);
      const near = prev && prev.lat != null && Math.abs(prev.lat - p.lat) < 0.15 && Math.abs(prev.lon - p.lon) < 0.15;
      if (near && Array.isArray(prev.time)) {
        const pix = new Map(prev.time.map((t, k) => [t, k]));
        for (const id of failed) {
          const pm = prev.models && prev.models[id], when = pm && (pm.got || prev.at);
          if (!pm || !pm.ok || !pm.h || !when || now0 - when > 12 * HOUR) continue;
          const h = {};
          for (const v of FC_VARS) h[v] = T.map(t => { const k = pix.get(t); return k === undefined || !pm.h[v] ? null : pm.h[v][k]; });
          models[id] = { api: pm.api, ok: true, h, got: when, stale: models[id].err || 'failed', run: pm.run };
          kept.push(id);
        }
      }
    } catch (err) {}
  }
  // each model's run times (small requests, after the forecasts themselves)
  const runs = await omPool(FC_MODELS.map(([id]) => () => models[id].api && !models[id].stale ? omRun(models[id].api) : Promise.resolve(null)));
  FC_MODELS.forEach(([id], i) => { if (runs[i]) models[id].run = runs[i]; });
  let mar = null;
  if (marine && marine.hourly && marine.hourly.time) {
    const m = marine.hourly;
    mar = { time: m.time, wave_height: round(m.wave_height, 1), wave_direction: round(m.wave_direction, 0), wave_period: round(m.wave_period, 0) };
  }
  let uv = null;
  if (uvj && uvj.hourly && uvj.hourly.time) {
    const ix = new Map(uvj.hourly.time.map((t, k) => [t, k]));
    uv = round(T.map(t => { const k = ix.get(t); return k === undefined ? null : uvj.hourly.uv_index[k]; }), 0);
  }
  const at = Date.now();
  const data = { at, lat: +p.lat.toFixed(4), lon: +p.lon.toFixed(4), place: p.place, uv,
    off: base.j.utc_offset_seconds || 0, tz: base.j.timezone_abbreviation || '', tzName: base.j.timezone || '',
    time: T, daily: base.j.daily, models, marine: mar };
  // Whole-document write on purpose: it also clears the app's requestAt.
  await fsWrite(e, `weather/${e.VESSEL_ID}-forecast`, { data: JSON.stringify(data), updatedAt: at }, false);
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastFc: at }, true);
  // Neither of these may cost the forecast itself: errors are logged and noted only.
  let hist = null, warn = null;
  try { hist = await recordForecast(e, data); } catch (err) { hist = 'failed: ' + String(err.message || err).slice(0, 120); }
  try { warn = await forecastWarnings(e, st, data); } catch (err) { warn = 'failed: ' + String(err.message || err).slice(0, 120); }
  let brief = null;
  try { brief = await writeBriefing(e, data); } catch (err) { brief = 'failed: ' + String(err.message || err).slice(0, 120); }
  return { ok: true, models: Object.fromEntries(Object.entries(models).map(([k, v]) => [k, v.stale ? `kept from ${new Date(v.got).toISOString().slice(11, 16)}Z (${v.stale})` : v.ok ? `${v.api}${v.run ? ' run ' + new Date(v.run.run).toISOString().slice(5, 13) + 'z' : ''}` : v.err])),
           history: hist, warnings: warn, briefing: brief };
}

// ═══ VALIDATION: what each model said vs what the boat measured ═══
// Like PredictWind's Validation, but against Harvest Moon's own instruments.
// weather/<vessel>-fchist: every hour, each model's wind for this hour (h0,
// as the forecast stood then) and for this hour tomorrow (h24, a day ahead).
// weather/<vessel>-obs: the Pi's true wind (masthead), sampled every 5 min
// and summed by the hour. The app does the scoring. 14 days are kept.
const OBS_EVERY_MIN = 5, VALID_DAYS = 14, HOUR = 3600000;
const utcOf = (t, off) => Date.parse(t + ':00Z') - (off || 0) * 1000;   // the forecast's local hour -> UTC ms
function prune(o, keepFrom) { for (const k of Object.keys(o)) if (+k < keepFrom) delete o[k]; return o; }
async function recordForecast(e, data) {
  const now = Date.now(), h0 = Math.floor(now / HOUR) * HOUR;
  const idx = {}; data.time.forEach((t, i) => { idx[utcOf(t, data.off)] = i; });
  const snap = at => {
    const i = idx[at]; if (i === undefined) return null;
    const m = {};
    for (const [id, r] of Object.entries(data.models)) {
      if (!r.ok || !r.h || r.stale) continue;     // an old copy isn't this hour's forecast
      const ws = r.h.wind_speed_10m[i], wg = r.h.wind_gusts_10m[i], wd = r.h.wind_direction_10m[i];
      if (ws !== null && ws !== undefined) m[id] = [ws, wg === undefined ? null : wg, wd === undefined ? null : wd];
    }
    return Object.keys(m).length ? { la: data.lat, lo: data.lon, m } : null;
  };
  const f = await fsGet(e, `weather/${e.VESSEL_ID}-fchist`) || {};
  const H = parse(str(f.data), {}); H.h0 = H.h0 || {}; H.h24 = H.h24 || {};
  const a = snap(h0), b = snap(h0 + 24 * HOUR);
  if (a) H.h0[h0] = a;
  if (b) H.h24[h0 + 24 * HOUR] = b;
  const keep = now - VALID_DAYS * 86400000;
  prune(H.h0, keep); prune(H.h24, keep);
  await fsWrite(e, `weather/${e.VESSEL_ID}-fchist`, { data: JSON.stringify(H), updatedAt: now }, false);
  return { hour: new Date(h0).toISOString().slice(0, 13), models: a ? Object.keys(a.m).length : 0, hours: Object.keys(H.h0).length };
}
async function jobObs(e, st) {
  const now = Date.now();
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastObs: now }, true);
  const t = await fsGet(e, `telemetry/${e.VESSEL_ID}`) || {};
  const at = num(t.updatedAt), ws = num(t.windSpeedTrueKn), wd = num(t.windDirTrueDeg), gu = num(t.gustKn);
  const la = num(t.lat), lo = num(t.lon);
  if (!at || now - at > 4 * 60000 || ws === null) return { ok: true, note: 'no fresh wind from the boat' };
  const f = await fsGet(e, `weather/${e.VESSEL_ID}-obs`) || {};
  const O = parse(str(f.data), {}); O.h = O.h || {};
  if (O.lastTs === at) return { ok: true, note: 'no new reading since the last sample' };
  let pos = null;
  if (la === null || lo === null) { try { pos = await boatPosition(e); } catch (err) {} }
  const key = Math.floor(at / HOUR) * HOUR;
  // [samples, sum of speed, samples with direction, sum u, sum v (wind FROM), peak gust, lat, lon]
  const b = O.h[key] || [0, 0, 0, 0, 0, 0, null, null];
  b[0]++; b[1] += ws;
  if (wd !== null) { b[2]++; b[3] += Math.sin(wd * Math.PI / 180) * ws; b[4] += Math.cos(wd * Math.PI / 180) * ws; }
  if (gu !== null) b[5] = Math.max(b[5], gu);
  b[6] = la !== null ? la : pos ? pos.lat : b[6]; b[7] = lo !== null ? lo : pos ? pos.lon : b[7];
  b[1] = Math.round(b[1] * 10) / 10; b[3] = Math.round(b[3] * 10) / 10; b[4] = Math.round(b[4] * 10) / 10;
  O.h[key] = b; O.lastTs = at;
  prune(O.h, now - VALID_DAYS * 86400000);
  await fsWrite(e, `weather/${e.VESSEL_ID}-obs`, { data: JSON.stringify(O), updatedAt: now }, false);
  return { ok: true, hour: new Date(key).toISOString().slice(0, 13), samples: b[0] };
}

// ═══ FORECAST WARNINGS (ntfy) ══════════════════════════════════════
// After each forecast: strong wind, gusts, thunderstorms or a fast pressure
// fall in the next hours, at the forecast spot, by enough models to agree.
// Settings are the app's "Forecast warnings" alert (alarms/<vessel>):
// fcAlertEnabled, fcAlertWindKn, fcAlertGustKn, fcAlertPressHpa (0 = off),
// fcAlertHours, fcAlertModels. Each kind of event is pushed once; again only
// if it moves by more than half a day, or the peak grows by 5 kn (3 hPa).
// An event that drops out of the forecast is forgotten after 6 hours.
// "Pushed" means queued in the outbox (see PUSHES): the Pi sends it, retrying
// until the event starts (12 hours at most). A newer warning of the same kind
// replaces one that hasn't gone out yet.
const FCA_DEF = { fcAlertEnabled: false, fcAlertWindKn: 25, fcAlertGustKn: 33, fcAlertPressHpa: 4, fcAlertHours: 48, fcAlertModels: 2 };
const MODEL_NAMES = { ecmwf: 'ECMWF', gfs: 'GFS', ukmo: 'UKMO', icon: 'ICON', nam: 'NAM', hrrr: 'HRRR', aifs: 'AIFS' };
async function forecastWarnings(e, st, data) {
  const c = await fsGet(e, `alarms/${e.VESSEL_ID}`, Object.keys(FCA_DEF)) || {};
  const C = k => { const d = FCA_DEF[k]; if (typeof d === 'boolean') return c[k] ? !!c[k].booleanValue : d; const v = num(c[k]); return v === null ? d : v; };
  if (!C('fcAlertEnabled')) return 'off';
  const now = Date.now(), until = now + C('fcAlertHours') * HOUR, need = Math.max(1, Math.round(C('fcAlertModels')));
  const ok = Object.entries(data.models).filter(([, r]) => r.ok && r.h);
  const hrs = data.time.map((t, i) => [utcOf(t, data.off), i]).filter(([u]) => u >= now - HOUR && u <= until);
  const tz = data.tzName || 'UTC';
  const when = ms => new Date(ms).toLocaleString('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric' }).replace(',', '');
  const place = data.place || 'the boat';
  const found = {};
  const scan = (kind, test, val, unit) => {
    let start = null, peak = -Infinity, per = {}, most = 0;
    for (const [u, i] of hrs) {
      const hit = ok.filter(([, r]) => { try { return test(r.h, i); } catch (x) { return false; } });
      if (hit.length >= need) {
        if (start === null) start = u;
        most = Math.max(most, hit.length);
        for (const [id, r] of hit) { const v = val(r.h, i); if (v !== null && v > (per[id] || -Infinity)) per[id] = v; }
      }
    }
    if (start === null) return;
    const vals = Object.values(per); peak = vals.length ? Math.max(...vals) : 0;
    found[kind] = { start, peak: Math.round(peak), per, n: Math.max(most, Object.keys(per).length), unit };
  };
  const W = C('fcAlertWindKn'), G = C('fcAlertGustKn'), P = C('fcAlertPressHpa');
  scan('wind', (h, i) => h.wind_speed_10m[i] >= W, (h, i) => h.wind_speed_10m[i], 'kn');
  scan('gust', (h, i) => h.wind_gusts_10m[i] >= G, (h, i) => h.wind_gusts_10m[i], 'kn');
  scan('thunder', (h, i) => h.weather_code[i] >= 95, () => null, '');
  if (P > 0) scan('press', (h, i) => i >= 3 && h.pressure_msl[i] !== null && h.pressure_msl[i - 3] !== null && h.pressure_msl[i - 3] - h.pressure_msl[i] >= P,
                  (h, i) => h.pressure_msl[i - 3] - h.pressure_msl[i], 'hPa');
  const old = st.fcAlert || {}, next = {}, sent = [], errs = [], queue = [];
  for (const kind of ['wind', 'gust', 'thunder', 'press']) {
    const f = found[kind], o = old[kind];
    if (!f) { if (o && now - (o.seen || 0) < 6 * HOUR) next[kind] = o; continue; }
    const same = o && Math.abs(o.start - f.start) <= 12 * HOUR;
    const worse = same && f.peak >= (o.peak || 0) + (kind === 'press' ? 3 : 5);
    next[kind] = { start: f.start, peak: same ? Math.max(f.peak, o.peak || 0) : f.peak, seen: now, sentAt: same ? o.sentAt : 0 };
    if (same && !worse && o.sentAt) continue;            // told already (if queuing failed, tried again next hour)
    const who = Object.entries(f.per).sort((a, b) => b[1] - a[1]).map(([id, v]) => `${MODEL_NAMES[id] || id} ${Math.round(v)}`).join(', ');
    const msg = {
      wind: [`Wind ${W}+ kn forecast`, `Wind to ${f.peak} kn from ${when(f.start)} at ${place} (${who}; ${f.n} of ${ok.length} models).`],
      gust: [`Gusts ${G}+ kn forecast`, `Gusts to ${f.peak} kn from ${when(f.start)} at ${place} (${who}; ${f.n} of ${ok.length} models).`],
      thunder: ['Thunderstorms forecast', `Thunderstorms from ${when(f.start)} at ${place} (${f.n} of ${ok.length} models).`],
      press: ['Pressure falling fast', `Pressure falling ${f.peak} hPa in 3 h from ${when(f.start)} at ${place} (${who}).`]
    }[kind];
    if (worse) msg[0] += ' — worse';
    queue.push({ id: `fca-${kind}-${now}`, replaces: `fca-${kind}-`, kind: 'fca', title: `Harvest Moon — ${msg[0]}`,
      message: msg[1] + ' Tap Harvest Watch → Weather for the detail.', priority: 3, tags: kind === 'thunder' ? 'zap' : 'cloud_with_rain',
      until: Math.max(now + HOUR, Math.min(f.start, now + 12 * HOUR)), _kind: kind, _title: msg[0] });
  }
  if (queue.length) {
    try {
      await queuePush(e, queue);
      for (const q of queue) { next[q._kind].sentAt = now; sent.push(q._title); }
    } catch (err) { errs.push('could not queue: ' + String(err.message || err).slice(0, 150)); }
  }
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { fcAlert: JSON.stringify(next),
    fcAlertLast: sent.length ? `${new Date(now).toISOString()} ${sent.join('; ')}` : undefined,
    fcAlertErr: errs.length ? `${new Date(now).toISOString()} ${errs[0]}` : (sent.length ? 'none' : undefined) }, true);
  return { found: Object.keys(found), sent, errors: errs };
}
async function sendNtfy(e, title, message, priority, tags) {
  if (!e.NTFY_TOPIC) return 'NTFY_TOPIC is not set on the weather worker';
  const server = (e.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (e.NTFY_TOKEN) headers.Authorization = 'Bearer ' + e.NTFY_TOKEN;
  try {
    const r = await fetch(server, { method: 'POST', headers,
      body: JSON.stringify({ topic: e.NTFY_TOPIC, title, message, priority, tags: String(tags || '').split(',').map(t => t.trim()).filter(Boolean) }) });
    if (r.ok) return true;
    // ntfy explains a refusal: {"code":42908,"http":429,"error":"limit reached: daily message quota reached"}
    let why = ''; try { why = (await r.json()).error || ''; } catch (x) {}
    return `ntfy -> ${r.status}${why ? ': ' + String(why).slice(0, 120) : ''}`;
  } catch (err) { return 'ntfy: ' + String(err.message || err).slice(0, 100); }
}

// ═══ PUSHES: the outbox, sent from the boat ════════════════════════
// ntfy limits messages per internet address, and Cloudflare's addresses are
// shared with thousands of strangers, so pushes sent from here are often
// refused ("daily message quota reached"). So the briefing and the forecast
// warnings aren't sent from here: they're queued in weather/<vessel>-outbox,
// and the Pi (guard.py) sends them from the boat's own address, retrying until
// each one expires. This worker sends one itself only as a backup: at once if
// the boat's sender has gone quiet (guard stopped, Pi off, no internet aboard -
// health guardRelayAt older than BOAT_QUIET_MIN), or if the boat hasn't
// managed it within OUTBOX_GRACE_MIN. The outbox's fields:
//   msgs   (here)      JSON list of {id, kind, title, message, priority, tags, at, until}
//   cloud  (here)      JSON {id: {sentAt} | {tries, err, errAt}} - this worker's own sends
//   boat   (guard.py)  JSON {id: {sentAt} | {tries, err, errAt}}
// Each writer touches only its own fields. Finished messages are kept two days,
// so the app's alert pages can show what happened to the last one.
const OUTBOX_GRACE_MIN = 15, BOAT_QUIET_MIN = 5, OUTBOX_KEEP = 2 * 24 * HOUR;
const outboxPath = e => `weather/${e.VESSEL_ID}-outbox`;
async function readOutbox(e) {
  const f = await fsGet(e, outboxPath(e)) || {};
  const msgs = parse(str(f.msgs), []);
  return { msgs: Array.isArray(msgs) ? msgs.filter(m => m && m.id) : [], cloud: parse(str(f.cloud), {}) || {}, boat: parse(str(f.boat), {}) || {} };
}
const pushSent = (ob, id) => (ob.boat[id] && ob.boat[id].sentAt) || (ob.cloud[id] && ob.cloud[id].sentAt) || 0;
// Add messages to the outbox. m.replaces: first drop any message not yet sent
// whose id starts with it (an older warning this one supersedes).
async function queuePush(e, list) {
  const now = Date.now(), ob = await readOutbox(e);
  let msgs = ob.msgs.filter(x => now - (x.until || 0) < OUTBOX_KEEP);
  for (const m of list) {
    msgs = msgs.filter(x => x.id !== m.id && !(m.replaces && x.id.startsWith(m.replaces) && !pushSent(ob, x.id)));
    const q = { at: now };
    for (const k of ['id', 'kind', 'title', 'message', 'priority', 'tags', 'until']) q[k] = m[k];
    msgs.push(q);
  }
  await fsWrite(e, outboxPath(e), { msgs: JSON.stringify(msgs) }, true);
  return list.map(m => m.id);
}
// The backup sender: every idle minute. Retries back off from 5 to 15 minutes.
async function outboxTick(e) {
  const ob = await readOutbox(e), now = Date.now();
  const due = ob.msgs.filter(m => now < (m.until || 0) && !pushSent(ob, m.id));
  if (!due.length) return { outbox: 'nothing waiting' };
  let boatAt = 0;
  try { boatAt = num((await fsGet(e, `health/${e.VESSEL_ID}`, ['guardRelayAt']) || {}).guardRelayAt) || 0; } catch (err) {}
  const quiet = now - boatAt > BOAT_QUIET_MIN * 60000, cloud = { ...ob.cloud }, done = [];
  for (const m of due) {
    const c = cloud[m.id] || {}, tries = c.tries || 0;
    if (!quiet && now - (m.at || 0) < OUTBOX_GRACE_MIN * 60000) continue;           // the boat's to send
    if (c.errAt && now - c.errAt < Math.min(5 * tries, 15) * 60000 - 20000) continue;  // tried lately
    const r = await sendNtfy(e, m.title, m.message, m.priority, m.tags);
    cloud[m.id] = r === true ? { sentAt: Date.now(), tries: tries + 1 } : { tries: tries + 1, err: r, errAt: Date.now() };
    done.push(`${m.id}: ${r === true ? 'sent' : r}`);
  }
  if (!done.length) return { outbox: `${due.length} waiting for the boat` };
  for (const id of Object.keys(cloud)) if (!ob.msgs.some(m => m.id === id)) delete cloud[id];
  await fsWrite(e, outboxPath(e), { cloud: JSON.stringify(cloud) }, true);
  return { outbox: done, boatQuiet: quiet };
}

// ═══ JOB: "Now" summary for the boat and the cabin display ════════
const MPH_TO_KT = 0.868976;
async function getJson(url, headers, tries = 2) {
  let last;
  for (let k = 0; k <= tries; k++) {
    try {
      const r = await fetch(url, { headers: headers || {} });
      if (r.ok) return await r.json();
      last = new Error('HTTP ' + r.status);
    } catch (err) { last = err; }
    await new Promise(res => setTimeout(res, 1500 * (k + 1)));
  }
  throw last;
}
function fmtWind(dir, speed) {
  if (!speed) return dir || '';
  const nums = (String(speed).match(/\d+/g) || []).map(Number);
  const kt = nums.length ? Math.round(Math.max(...nums) * MPH_TO_KT) : 0;
  return `${dir || ''} ${kt}kt`.trim();
}
function shortSky(s) {
  s = String(s || '').split(' then ')[0].replace('Slight Chance ', '').replace('Chance ', '')
    .replace('Showers And Thunderstorms', 'T-storms').replace('Thunderstorms', 'T-storms');
  return s.trim().slice(0, 18);
}
function havKm(a, b, c, d) {
  const R = 6371, r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
// "4:42pm" style, in the boat's time zone, like the Pi's strftime("%-I:%M%p").
function hm(ms, tz, dropZero) {
  const s = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(ms))
    .replace(/\s/g, '').toLowerCase();
  return dropZero ? s.replace(':00', '') : s;
}

async function nws(e, lat, lon, shore) {
  const hdr = { 'User-Agent': e.NWS_UA, 'Accept': 'application/geo+json' };
  const out = {};
  let p;
  try { p = (await getJson(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`, hdr)).properties; }
  catch (err) { return out; }                                     // outside NWS land - caller falls back
  const rel = (p.relativeLocation || {}).properties || {};
  out.city = rel.city || ''; out.state = rel.state || ''; out.tzName = p.timeZone || '';
  const dist = rel.distance || {};                                 // how far that town is (metres)
  if (typeof dist.value === 'number') out.cityKm = /km$/.test(dist.unitCode || '') ? dist.value : dist.value / 1000;
  try {
    let fc, src = 'boat position';
    try { fc = await getJson(p.forecast, hdr, 1); }
    catch (err) {                                                  // on the water: no grid here, ask the shore
      if (!shore) throw err;
      const sp = (await getJson(`https://api.weather.gov/points/${shore.lat.toFixed(4)},${shore.lon.toFixed(4)}`, hdr)).properties;
      fc = await getJson(sp.forecast, hdr, 1); src = shore.name || 'nearby shore';
    }
    const periods = fc.properties.periods || [];
    out.forecastFrom = src;
    if (periods.length) {
      out.nowTemp = periods[0].temperature; out.nowSky = periods[0].shortForecast || '';
      out.nowWind = fmtWind(periods[0].windDirection, periods[0].windSpeed);
    }
    const days = [];
    for (const pd of periods) {
      if (pd.isDaytime && days.length < 3) {
        const lbl = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: out.tzName || 'UTC' }).format(new Date(pd.startTime));
        days.push(`${lbl}: ${pd.temperature ?? '--'}° ${fmtWind(pd.windDirection, pd.windSpeed)} ${shortSky(pd.shortForecast)}`);
      }
    }
    out.forecast = days.join(' | ');
    out.forecastAt = Date.now();
  } catch (err) { console.log('nws forecast failed:', String(err)); }
  try {
    const stns = await getJson(p.observationStations, hdr, 1);
    const sid = stns.features[0].properties.stationIdentifier;
    const ob = (await getJson(`https://api.weather.gov/stations/${sid}/observations/latest`, hdr, 1)).properties;
    const tC = ob.temperature && ob.temperature.value;
    if (tC !== null && tC !== undefined) out.nowTemp = Math.round(tC * 9 / 5 + 32);
    if (ob.textDescription) out.nowSky = ob.textDescription;
    let pr = ob.barometricPressure && ob.barometricPressure.value;
    if (pr === null || pr === undefined) pr = ob.seaLevelPressure && ob.seaLevelPressure.value;
    if (pr !== null && pr !== undefined) { out.pressureMb = Math.round(pr / 10) / 10; out.pressureFrom = 'nws:' + sid; }
  } catch (err) { console.log('nws obs failed:', String(err)); }
  return out;
}

// Outside NWS coverage (Bahamas, Caribbean...): current conditions from Open-Meteo.
const WMO = { 0: 'Clear', 1: 'Mostly Clear', 2: 'Partly Cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Fog', 51: 'Light Drizzle', 53: 'Drizzle', 55: 'Drizzle',
  61: 'Light Rain', 63: 'Rain', 65: 'Heavy Rain', 71: 'Light Snow', 73: 'Snow', 75: 'Heavy Snow', 80: 'Rain Showers', 81: 'Rain Showers', 82: 'Heavy Showers', 95: 'Thunderstorms', 96: 'Thunderstorms', 99: 'Thunderstorms',
  56: 'Freezing Drizzle', 57: 'Freezing Drizzle', 66: 'Freezing Rain', 67: 'Freezing Rain', 77: 'Snow', 85: 'Snow Showers', 86: 'Snow Showers' };
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
async function omCurrent(lat, lon) {
  // Current conditions plus a 3-day forecast, one call. The forecast lines use
  // the same "Sun: 81° E 15kt Partly Cloudy" format as the NWS ones.
  const j = await omJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}`
    + `&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m,pressure_msl`
    + `&daily=weather_code,temperature_2m_max,wind_speed_10m_max,wind_direction_10m_dominant&forecast_days=4`
    + `&wind_speed_unit=kn&temperature_unit=fahrenheit&timezone=auto&cell_selection=sea`);
  const c = j.current || {};
  const pt = d => COMPASS[Math.round((((d || 0) % 360) + 360) % 360 / 22.5) % 16];
  const out = { nowTemp: c.temperature_2m !== undefined ? Math.round(c.temperature_2m) : null, nowSky: WMO[c.weather_code] || '',
           nowWind: c.wind_speed_10m !== undefined ? `${pt(c.wind_direction_10m)} ${Math.round(c.wind_speed_10m)}kt` : '',
           pressureMb: c.pressure_msl !== undefined ? Math.round(c.pressure_msl * 10) / 10 : null,
           pressureFrom: 'om', tzName: j.timezone || '', forecastFrom: 'Open-Meteo', forecastAt: Date.now() };
  // Daily lines: today, then the next two days - from tomorrow once it's
  // evening at the boat, as NWS does.
  let i;
  const dl = j.daily || {}, times = dl.time || [], at = k => (dl[k] || [])[i];
  const hour = parseInt(String(c.time || '').slice(11, 13), 10);
  const days = [];
  for (i = hour >= 18 ? 1 : 0; i < times.length && days.length < 3; i++) {
    const lbl = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(new Date(times[i] + 'T12:00:00Z'));
    const t = at('temperature_2m_max'), ws = at('wind_speed_10m_max'), wd = at('wind_direction_10m_dominant');
    const wind = ws === null || ws === undefined ? '' : `${wd === null || wd === undefined ? '' : pt(wd) + ' '}${Math.round(ws)}kt`;
    days.push(`${lbl}: ${t === null || t === undefined ? '--' : Math.round(t)}° ${wind} ${shortSky(WMO[at('weather_code')] || '')}`.replace(/\s+/g, ' ').trim());
  }
  if (days.length) out.forecast = days.join(' | ');
  return out;
}

// Place name outside NWS land, from OpenStreetMap's Nominatim. Their rules:
// name the app, at most one request a second, keep the answer - this asks
// again only when the boat has moved more than 5 nm. Map data (c)
// OpenStreetMap contributors. With no answer (open water, or Nominatim down)
// the position is shown instead, and it asks again next time.
function dm(v, pos, neg) {
  const a = Math.abs(v); let d = Math.floor(a), m = Math.round((a - d) * 60);
  if (m === 60) { d += 1; m = 0; }
  return `${d}°${String(m).padStart(2, '0')}'${v >= 0 ? pos : neg}`;
}
async function placeName(e, lat, lon, cached) {
  if (cached && !cached.coords && isFinite(cached.forLat) && havKm(lat, lon, cached.forLat, cached.forLon) <= 5 * 1.852) return cached;
  const coords = { city: `${dm(lat, 'N', 'S')} ${dm(lon, 'E', 'W')}`, state: '', forLat: lat, forLon: lon, coords: true };
  try {
    const j = await getJson(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&zoom=14&accept-language=en`,
      { 'User-Agent': e.NWS_UA }, 1);
    const a = (j && j.address) || {};
    const city = a.village || a.town || a.city || a.hamlet || a.island || a.suburb || a.municipality || a.county || '';
    const country = String(a.country || '').replace(/^The /, '');
    if (!city && !country) return coords;
    return { city: (city || country).slice(0, 24), state: city ? country.slice(0, 20) : '', forLat: lat, forLon: lon };
  } catch (err) { console.log('place name failed:', String(err)); return coords; }
}

// ─── tides (NOAA CO-OPS) ──────────────────────────────────────────
async function nearestStation(lat, lon) {
  // Nearby search first (small); the full station list only if that fails.
  let list = null;
  try {
    const j = await getJson(`https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/tidepredstations.json?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&radius=50`, null, 1);
    list = (j.stationList || j.stations || []).map(s => ({ id: s.stationId || s.id, name: s.stationName || s.name, lat: +(s.lat), lng: +(s.lon ?? s.lng) }));
  } catch (err) {}
  if (!list || !list.length) {
    const j = await getJson('https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions', null, 1);
    list = (j.stations || []).map(s => ({ id: s.id, name: s.name, lat: +s.lat, lng: +s.lng }));
  }
  let best = null, bd = 1e9;
  for (const s of list) { if (!isFinite(s.lat) || !isFinite(s.lng)) continue; const d = havKm(lat, lon, s.lat, s.lng); if (d < bd) { bd = d; best = s; } }
  return best ? { ...best, forLat: lat, forLon: lon } : null;
}
function tideHeightAt(rows, t) {
  let prev = null, next = null;
  for (const r of rows) { if (r.t <= t) prev = r; else { next = r; break; } }
  if (prev && next) {
    const f = (t - prev.t) / (next.t - prev.t), mid = (prev.v + next.v) / 2, amp = (prev.v - next.v) / 2;
    return mid + amp * Math.cos(Math.PI * f);
  }
  return prev ? prev.v : next ? next.v : null;
}
// prev: an async function giving the last saved document's tide fields. It's only
// called when NOAA fails, so an ordinary run reads nothing extra.
async function tides(lat, lon, station, tz, prev) {
  const out = {};
  if (!station) return out;
  out.tideStation = station.name; out.tideStationId = String(station.id);
  out.tideStationNm = Math.round(havKm(lat, lon, station.lat, station.lng) / 1.852 * 10) / 10;
  const y = new Date(Date.now() - 86400000), begin = y.toISOString().slice(0, 10).replace(/-/g, '');
  let rows = [];
  try {
    const j = await getJson(`https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=predictions&datum=MLLW&interval=hilo`
      + `&units=english&time_zone=gmt&format=json&begin_date=${begin}&range=216&station=${station.id}`, null, 1);
    rows = (j.predictions || []).map(p => ({ t: Date.parse(p.t.replace(' ', 'T') + ':00Z'), v: parseFloat(p.v), k: p.type }))
      .filter(r => isFinite(r.t) && isFinite(r.v)).sort((a, b) => a.t - b.t);
  } catch (err) { console.log('tide predictions failed:', String(err)); }
  const now = Date.now();
  // NOAA failed or sent nothing: this run rewrites the whole document, so rather than
  // drop the tides, carry on from the last saved week of highs and lows for this station.
  if (!rows.some(r => r.t >= now) && prev) {
    try {
      const p = await prev();
      if (p && str(p.tideStationId) === String(station.id)) {
        const kept = JSON.parse(str(p.tideEvents) || '[]').map(([t, v, k]) => ({ t, v, k }))
          .filter(r => isFinite(r.t) && isFinite(r.v));
        if (kept.some(r => r.t >= now)) { rows = kept; out.tidesKept = true; console.log('tides: kept the last saved week'); }
      }
    } catch (err) { console.log('tides: reading the last copy failed:', String(err)); }
  }
  out.tides = rows.filter(r => r.t >= now - 30 * 60000).slice(0, 4)
    .map(r => `${r.k === 'H' ? 'HIGH' : 'low'} ${hm(r.t, tz, true)} ${Math.round(r.v * 10) / 10}ft`).join(' / ');
  // A week of highs and lows (from the one before now) for the forecast table's tide curve:
  // [[time ms, height ft, "H"|"L"], ...]
  const from = rows.findIndex(r => r.t >= now);
  out.tideEvents = JSON.stringify(rows.slice(Math.max(0, from - 1)).filter(r => r.t <= now + 8 * 86400000)
    .map(r => [r.t, Math.round(r.v * 100) / 100, r.k === 'H' ? 'H' : 'L']));
  const cur = tideHeightAt(rows, now);
  if (cur !== null && rows.length >= 2) {
    const ahead = rows.filter(r => r.t >= now && r.t <= now + 12 * 3600000).concat([{ t: now, v: cur }]);
    const hi = ahead.reduce((a, b) => b.v > a.v ? b : a), lo = ahead.reduce((a, b) => b.v < a.v ? b : a);
    Object.assign(out, { tideNowFt: +cur.toFixed(2), tideMaxNext12Ft: +hi.v.toFixed(2), tideMinNext12Ft: +lo.v.toFixed(2),
      tideRiseToMaxFt: +Math.max(0, hi.v - cur).toFixed(2), tideFallToMinFt: +Math.max(0, cur - lo.v).toFixed(2) });
    if (hi.t > now) out.tideMaxAt = hm(hi.t, tz);
    if (lo.t > now) out.tideMinAt = hm(lo.t, tz);
  }
  return out;
}

// ─── sun and moon (computed, no API) - ported from weather.py ─────
function sunTimes(lat, lon, tz) {
  const now = new Date(), N = Math.floor((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - Date.UTC(now.getUTCFullYear(), 0, 0)) / 86400000);
  const rad = Math.PI / 180;
  const ut = rising => {
    const lngHour = lon / 15, t = N + ((rising ? 6 : 18) - lngHour) / 24, M = 0.9856 * t - 3.289;
    let L = (M + 1.916 * Math.sin(M * rad) + 0.020 * Math.sin(2 * M * rad) + 282.634) % 360; if (L < 0) L += 360;
    let RA = (Math.atan(0.91764 * Math.tan(L * rad)) / rad) % 360; if (RA < 0) RA += 360;
    RA += Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90; RA /= 15;
    const sinDec = 0.39782 * Math.sin(L * rad), cosDec = Math.cos(Math.asin(sinDec));
    const cosH = (Math.cos(90.833 * rad) - sinDec * Math.sin(lat * rad)) / (cosDec * Math.cos(lat * rad));
    if (cosH > 1 || cosH < -1) return null;
    const H = (rising ? 360 - Math.acos(cosH) / rad : Math.acos(cosH) / rad) / 15;
    let UT = (H + RA - 0.06571 * t - 6.622 - lngHour) % 24; if (UT < 0) UT += 24;
    return UT;
  };
  const day0 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const f = u => u === null ? '--' : hm(day0 + u * 3600000, tz);
  return [f(ut(true)), f(ut(false))];
}
function moonPhase() {
  const days = (Date.now() - Date.UTC(2000, 0, 6, 18, 14)) / 86400000, syn = 29.530588853, age = ((days % syn) + syn) % syn;
  const illum = Math.round(50 * (1 - Math.cos(2 * Math.PI * age / syn)));
  const names = [[1.85, 'New'], [5.5, 'Waxing crescent'], [9.2, 'First quarter'], [12.9, 'Waxing gibbous'], [16.6, 'Full'],
                 [20.3, 'Waning gibbous'], [23.9, 'Last quarter'], [27.6, 'Waning crescent'], [30, 'New']];
  for (const [lim, nm] of names) if (age < lim) return `${nm} (${illum}%)`;
  return `New (${illum}%)`;
}
function pressureTrend(log, mb) {
  const now = Date.now();
  log = (log || []).filter(h => now - h[0] <= 6 * 3600000);
  let ref = null;
  if (log.length) {
    const c = log.reduce((a, b) => Math.abs(b[0] - (now - 3 * 3600000)) < Math.abs(a[0] - (now - 3 * 3600000)) ? b : a);
    if (now - c[0] >= 1.5 * 3600000) ref = c[1];
  }
  log.push([now, mb]);
  const d = ref === null ? null : mb - ref;
  return { log, trend: d === null ? '' : d >= 1 ? 'rising' : d <= -1 ? 'falling' : 'steady' };
}

async function jobNow(e, st) {
  const { lat, lon } = await boatPosition(e);
  // Tide station: re-found only when the boat has moved more than 5 nm.
  let station = st.station;
  if (!station || havKm(lat, lon, station.forLat, station.forLon) > 5 * 1.852) {
    try { station = await nearestStation(lat, lon); } catch (err) { console.log('station lookup failed:', String(err)); }
  }
  const shore = station ? { lat: station.lat, lon: station.lng, name: station.name } : null;
  let d = await nws(e, lat, lon, shore);
  const nwsTz = d.tzName;
  let place = st.place;
  if (!(d.cityKm !== undefined && d.cityKm <= NWS_MAX_KM)) {
    // Outside NWS land (see NWS_MAX_KM): Open-Meteo at the boat, and the place
    // named from OpenStreetMap. If Open-Meteo fails, show nothing rather than
    // the faraway US town's weather.
    try { d = await omCurrent(lat, lon); } catch (err) { d = {}; console.log('open-meteo now failed:', String(err)); }
    place = await placeName(e, lat, lon, st.place);
    d.city = place.city; d.state = place.state;
  } else if (d.nowTemp === undefined) {
    try { d = Object.assign(await omCurrent(lat, lon), d.city ? { city: d.city, state: d.state } : {}); } catch (err) { console.log('open-meteo current failed:', String(err)); }
  }
  const tz = d.tzName || nwsTz || 'America/New_York';
  const prevTides = () => fsGet(e, `weather/${e.VESSEL_ID}`, ['tideStationId', 'tideEvents']);
  try { Object.assign(d, await tides(lat, lon, station, tz, prevTides)); } catch (err) { console.log('tides failed:', String(err)); }
  [d.sunrise, d.sunset] = sunTimes(lat, lon, tz);
  d.moon = moonPhase();
  // A different barometer (another NWS station, or Open-Meteo): start the
  // trend over rather than read the step between them as rising or falling.
  const pressSrc = d.pressureFrom || '';
  let log = pressSrc === st.pressSrc ? st.pressLog : [];
  if (d.pressureMb !== null && d.pressureMb !== undefined) { const r = pressureTrend(log, d.pressureMb); log = r.log; if (r.trend) d.pressureTrend = r.trend; }
  const at = Date.now();
  d.updatedAt = at; d.source = 'cloud';
  delete d.tzName; delete d.cityKm; delete d.pressureFrom;
  await fsWrite(e, `weather/${e.VESSEL_ID}`, d, false);
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastNow: at, station: station ? JSON.stringify(station) : '', pressLog: JSON.stringify(log),
    pressSrc, place: place ? JSON.stringify(place) : '' }, true);
  return { ok: true, wrote: Object.keys(d) };
}

// ═══ /data: everything the app knows, as one plain JSON document ══
// Read-only. Reads the same Firestore documents the app does, turns
// Firestore's typed values into plain numbers and strings, and gives
// them clear names with units. Every section has `at` (ISO time) and
// `ageMin` so a reader can tell stale data from live. A field this code
// doesn't know about yet is not dropped - it shows up in that section's
// `extra`. ?only=position,instruments picks sections; ?pretty=1 indents.
const DATA_SECTIONS = ['position', 'instruments', 'weather', 'forecast', 'anchorWatch', 'ais', 'track', 'health', 'settings'];
const FC_NAMES = { weather_code: 'weatherCode', is_day: 'isDay', wind_speed_10m: 'windKn', wind_gusts_10m: 'gustKn',
  wind_direction_10m: 'windDirDeg', precipitation: 'precipMm', cape: 'capeJkg', cloud_cover: 'cloudPct',
  temperature_2m: 'tempF', pressure_msl: 'pressureMb', wave_height: 'waveHeightFt', wave_direction: 'waveDirDeg', wave_period: 'wavePeriodS' };

const plain = f => {
  const o = {};
  for (const [k, v] of Object.entries(f || {}))
    o[k] = v.doubleValue !== undefined ? Number(v.doubleValue) : v.integerValue !== undefined ? Number(v.integerValue)
         : v.booleanValue !== undefined ? v.booleanValue : v.stringValue !== undefined ? v.stringValue : null;
  return o;
};
const iso = ms => ms > 0 ? new Date(ms).toISOString() : null;
const stamp = ms => ({ at: iso(ms), ageMin: ms > 0 ? Math.round((Date.now() - ms) / 60000) : null });
// Moves the named fields out of o under new names (null when missing, so the
// shape is always the same); whatever is left in o afterwards is `extra`.
const pick = (o, names) => {
  const r = {};
  for (const [k, n] of Object.entries(names)) { r[n] = o[k] ?? null; delete o[k]; }
  return r;
};
const extra = (o, ...drop) => { drop.forEach(k => delete o[k]); return Object.keys(o).length ? { extra: o } : {}; };
const renameKeys = (o, names) => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [names[k] || k, v]));

async function dataFeed(e, u) {
  const v = e.VESSEL_ID, errors = [];
  const paths = { vessel: `vessels/${v}`, telemetry: `telemetry/${v}`, alarms: `alarms/${v}`, state: `state/${v}`,
    health: `health/${v}`, ais: `ais/${v}`, tracks: `tracks/${v}`, modes: `modes/${v}`, weather: `weather/${v}`,
    forecast: `weather/${v}-forecast`, places: `weather/${v}-places`, wxstate: `weather/${v}-wxstate` };
  const D = {};
  // One missing or failing document must not blank the whole feed.
  await Promise.all(Object.entries(paths).map(async ([k, p]) => {
    try { D[k] = plain(await fsGet(e, p)); } catch (err) { D[k] = {}; errors.push(`${p}: ${String(err.message || err)}`); }
  }));

  // position - the Pi's GPS (or the phone's backup GPS)
  const P = D.vessel;
  const position = { ...stamp(P.timestamp),
    ...pick(P, { lat: 'lat', lon: 'lon', accuracy: 'accuracyM', bowLat: 'bowLat', bowLon: 'bowLon' }), ...extra(P, 'timestamp') };

  // instruments - the Vesper, via sensors.py
  const I = D.telemetry;
  const instruments = { ...stamp(I.updatedAt),
    wind: {
      apparent: pick(I, { windSpeedApparentKn: 'speedKn', windAngleApparentDeg: 'angleDeg' }),
      true: pick(I, { windSpeedTrueKn: 'speedKn', windDirTrueDeg: 'dirDeg' }),
      gust: { ...pick(I, { gustKn: 'speedKn', gustDirDeg: 'dirDeg' }), at: iso(I.gustAt) },
    },
    ...pick(I, { depthFt: 'depthFt', waterTempF: 'waterTempF', boatSpeedKn: 'boatSpeedKn', sogKn: 'sogKn', cogDeg: 'cogDeg' }),
    heading: pick(I, { headingMagDeg: 'magneticDeg', headingTrueDeg: 'trueDeg', variationDeg: 'variationDeg', variationFromGps: 'variationFromGps' }),
    ...extra(I, 'updatedAt', 'gustAt', 'lat', 'lon') };

  // weather - the "Now" summary this worker writes every 30 min
  const W = D.weather;
  const weather = { ...stamp(W.updatedAt), source: W.source ?? null,
    place: pick(W, { city: 'city', state: 'state' }),
    now: pick(W, { nowTemp: 'airTempF', nowSky: 'sky', nowWind: 'wind', pressureMb: 'pressureMb', pressureTrend: 'pressureTrend' }),
    pressureHistory: parse(D.wxstate.pressLog || '[]', []).map(([t, mb]) => ({ at: iso(t), mb })),
    outlook: { ...pick(W, { forecast: 'text', forecastFrom: 'from' }), at: iso(W.forecastAt) },
    sun: pick(W, { sunrise: 'rise', sunset: 'set' }),
    moon: pick(W, { moon: 'phase' }).phase,
    tide: {
      station: pick(W, { tideStation: 'name', tideStationId: 'id', tideStationNm: 'distanceNm' }),
      ...pick(W, { tideNowFt: 'nowFt', tideMaxNext12Ft: 'highNext12hFt', tideMaxAt: 'highAt', tideRiseToMaxFt: 'riseToHighFt',
                   tideMinNext12Ft: 'lowNext12hFt', tideMinAt: 'lowAt', tideFallToMinFt: 'fallToLowFt' }),
      // "low 5:40pm 0.1ft / HIGH 11:21pm 7.9ft" -> [{ type, time, ft }]
      next: String(pick(W, { tides: 't' }).t || '').split(' / ').map(s => s.trim().split(' ')).filter(a => a.length === 3)
        .map(([k, t, ft]) => ({ type: k.toLowerCase() === 'high' ? 'high' : 'low', time: t, ft: parseFloat(ft) })),
    },
    ...extra(W, 'updatedAt', 'source', 'forecastAt') };

  // forecast - the 7-model hourly table (times are local to tzName)
  const F = parse(D.forecast.data || '', null);
  const forecast = F ? { ...stamp(F.at), lat: F.lat, lon: F.lon, place: F.place || null, tzName: F.tzName, utcOffsetSec: F.off,
    units: { windKn: 'kn', gustKn: 'kn', windDirDeg: 'deg from, true', precipMm: 'mm/h', capeJkg: 'J/kg', cloudPct: '%',
             tempF: 'F', pressureMb: 'hPa', waveHeightFt: 'ft', waveDirDeg: 'deg from, true', wavePeriodS: 's' },
    time: F.time, daily: F.daily,
    models: Object.fromEntries(Object.entries(F.models || {}).map(([id, m]) =>
      [id, { source: m.api, ok: m.ok, error: m.err || null, hourly: renameKeys(m.h, FC_NAMES) }])),
    marine: renameKeys(F.marine, FC_NAMES) } : { ...stamp(0) };

  // anchor watch - where the anchor is, how far off we are, what's alerted
  const A = D.alarms, S = D.state;
  const anchor = { lat: A.anchorLat ?? null, lon: A.anchorLon ?? null };
  delete A.anchorLat; delete A.anchorLon;
  const from = position.bowLat !== null ? [position.bowLat, position.bowLon] : [position.lat, position.lon];
  const anchorWatch = { ...stamp(A.updatedAt), armed: pick(A, { armed: 'a' }).a ?? false, anchor,
    distanceFt: anchor.lat !== null && from[0] !== null ? Math.round(havKm(anchor.lat, anchor.lon, from[0], from[1]) * 3280.84) : null,
    ...pick(A, { radius: 'radiusFt', rodeOutFt: 'rodeOutFt' }),
    snoozedUntil: iso(pick(A, { snoozeUntil: 's' }).s),
    alerted: pick(S, { dragAlerted: 'drag', depthAlerted: 'depth', scopeAlerted: 'scope', staleAlerted: 'stale' }),
    lastDragAt: iso(pick(S, { lastDragTs: 't' }).t),
    ...extra(S) };

  // AIS targets near the boat (guard.py): "mmsi|name|range_m|brg|sog|cpa_m;..."
  const X = D.ais;
  const ais = { ...stamp(X.updatedAt), count: X.count ?? 0,
    targets: String(X.targets || '').split(';').filter(Boolean).map(r => {
      const [mmsi, name, rng, brg, sog, cpa] = r.split('|');
      const n = s => s === '' || s === undefined ? null : Number(s);
      return { mmsi, name: name || null, rangeM: n(rng), bearingDeg: n(brg), sogKn: n(sog), cpaM: n(cpa) };
    }) };

  // track - the swing track for the current anchor session: "lat,lon,sec;..."
  const T = D.tracks;
  const track = { ...stamp(T.updatedAt), session: T.session || null, count: T.count ?? 0,
    points: String(T.pts || '').split(';').filter(Boolean).map(c => c.split(','))
      .map(([la, lo, s]) => ({ lat: +la, lon: +lo, at: iso((parseInt(s) || 0) * 1000) })).filter(p => isFinite(p.lat) && isFinite(p.lon)) };

  // health - watcher heartbeats and push results; epoch-ms fields as ISO
  const health = Object.fromEntries(Object.entries(D.health).map(([k, x]) =>
    [k.replace(/Ts$/, 'At'), typeof x === 'number' && x > 1e12 ? iso(x) : x]));
  health.weatherLastNow = iso(D.wxstate.lastNow); health.weatherLastForecast = iso(D.wxstate.lastFc);

  // settings - alert thresholds and app/boat setup, as the app stores them
  delete A.updatedAt;
  const places = D.places;
  const settings = { alerts: A, cabinDisplay: { mode: D.modes.mode ?? null, at: iso(D.modes.updatedAt) },
    forecastPlace: parse(places.active || '', null), savedPlaces: parse(places.places || '[]', []) };

  const all = { position, instruments, weather, forecast, anchorWatch, ais, track, health, settings };
  const only = (u.searchParams.get('only') || '').split(',').map(s => s.trim()).filter(s => DATA_SECTIONS.includes(s));
  const body = { vessel: v, generatedAt: new Date().toISOString(),
    lastUpdate: Object.fromEntries(['position', 'instruments', 'weather', 'forecast', 'ais', 'track']
      .map(k => [k, { at: all[k].at, ageMin: all[k].ageMin }])),
    ...(only.length ? Object.fromEntries(only.map(k => [k, all[k]])) : all),
    ...(errors.length ? { errors } : {}) };
  // Compact by default (~60 KB, the forecast is most of it); ?pretty=1 to indent.
  return new Response(JSON.stringify(body, null, u.searchParams.get('pretty') ? 2 : 0), { headers: {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'public, max-age=30' } });
}

// ═══ OBSERVATIONS: buoys and airports near the boat ═══════════════
// NOAA NDBC's latest report from every buoy and C-MAN station (one text
// file) and aviationweather.gov's METARs, within a box around the boat.
// Compact rows for the Maps view:
//   [kind 'b'|'m', id, lat, lon, time ms, wind from deg, wind kn, gust kn,
//    wave ft, wave period s, pressure hPa, air °F, water °F, name]
const STATIONS_EVERY_MIN = 20, MARINE_EVERY_MIN = 180, MS_TO_KN = 1.943844;

// ═══ JOB: Bahamas Department of Meteorology (met.gov.bs) ═════════
// The official Bahamas public and marine forecasts, from the JSON the
// department's own website reads (api/public-met/v1). They're issued about
// twice a day; checked hourly. weather/<vessel>-bahamas.
// The site's pages read hazards.bahamasweather.org.bs; met.gov.bs answers the
// same requests but was found two days behind, so both are asked and the
// newer marine forecast wins.
// The marine feed's region ids don't match its text, so each region is
// named from its "(INCLUDING ...)" list instead.
const BDM_HOSTS = ['https://hazards.bahamasweather.org.bs', 'https://met.gov.bs'], BAH_EVERY_MIN = 60;
const BAH_REGIONS = [['Northern Bahamas', /GRAND BAHAMA|ABACO|BIMINI/i], ['Northwest Bahamas', /NEW PROVIDENCE|ANDROS|BERRY|ELEUTHERA/i],
                     ['Central Bahamas', /EXUMA|CAT ISLAND|LONG ISLAND|SAN SALVADOR/i], ['Southeast Bahamas', /INAGUA|ACKLINS|CROOKED|MAYAGUANA|RAGGED/i]];
const bahClean = t => String(t || '').replace(/\s*BAHMET\s+\S+\s*$/i, '').replace(/\s+/g, ' ').trim();
function bahRegion(g) {
  const raw = String((g && g.rawText) || ''), m = /^\s*\(INCLUDING ([^)]*)\)\s*:?\s*/i.exec(raw);
  const incl = m ? m[1].replace(/\s*&?\s*ADJACENT WATERS/i, '').trim() : '';
  const name = (BAH_REGIONS.find(([, re]) => re.test(incl)) || [g && g.regionName || 'The Bahamas'])[0];
  const body = bahClean(m ? raw.slice(m[0].length) : raw), parts = [];
  const re = /\b(ADVISORY|WARNINGS?|WINDS|LOCAL SEAS|SEAS|GULF STREAM|SWELLS?|WEATHER|VISIBILITY|SKY CONDITIONS|PRECIPITATION)\s*:/g;
  const hits = [...body.matchAll(re)];
  hits.forEach((h, i) => { const t = body.slice(h.index + h[0].length, i + 1 < hits.length ? hits[i + 1].index : body.length).trim(); if (t) parts.push([h[1][0] + h[1].slice(1).toLowerCase(), t]); });
  if (!parts.length && body) parts.push(['Forecast', body]);
  const titled = incl.toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase()).replace(/\bThe\b/g, 'the');
  return { name, incl: titled, parts };
}
// The feed's own parser misses a region heading it doesn't recognise (the 13 Dec
// 2026 bulletin spelled it "NORHWEST BAHAMAS"), and leaves that region's text at
// the end of the region before it: Eleuthera's forecast showed as the Northern
// Bahamas'. So each marine region is split again wherever another "(INCLUDING ...)"
// list starts, and named from its list as usual. If the feed also lists a region
// on its own, the copy with more parts is kept.
function bahSplitRegions(list) {
  const out = [];
  for (const g of list || []) {
    const raw = String((g && g.rawText) || '');
    const cuts = [0, ...[...raw.matchAll(/\(INCLUDING /gi)].map(m => m.index).filter(i => i > 0), raw.length];
    for (let k = 0; k + 1 < cuts.length; k++) {
      const piece = raw.slice(cuts[k], cuts[k + 1]).replace(/\s*[A-Z][A-Z .]*BAHAMAS\s*$/, '');
      out.push(bahRegion({ ...g, rawText: piece, regionName: k ? '' : g && g.regionName }));
    }
  }
  const best = new Map();
  for (const r of out) if (!best.has(r.name) || r.parts.length > best.get(r.name).parts.length) best.set(r.name, r);
  return out.filter(r => best.get(r.name) === r);
}
// "ISSUED BY ... AT 6:00 P.M. EST FRIDAY, NOVEMBER 27 TH , 2026" -> ms
function bahIssued(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ');
  const m = /\bAT (\d{1,2}):(\d{2}) ?([AP])\.? ?M\.? ?(E[SD]T)\b[^,]*, ([A-Z]+) (\d{1,2}) ?(?:ST|ND|RD|TH)? ?,? ?(\d{4})/i.exec(t);
  if (!m) return null;
  const mon = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'].indexOf(m[5].slice(0, 3).toUpperCase());
  if (mon < 0) return null;
  const h = (+m[1] % 12) + (m[3].toUpperCase() === 'P' ? 12 : 0), off = m[4].toUpperCase() === 'EDT' ? 4 : 5;
  return Date.UTC(+m[7], mon, +m[6], h + off, +m[2]);
}
async function jobBahamas(e, st) {
  const now = Date.now();
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastBah: now }, true);
  const api = (h, ep) => getJson(`${h}/api/public-met/v1/${ep}`, { Accept: 'application/json' }, 1).catch(() => null);
  const got = await Promise.all(BDM_HOSTS.map(h => api(h, 'forecasts')));
  const stamp = x => { const m = x && (x.marineForecast || x.marine_forecast); return m ? bahIssued(m.rawText || m.raw_text) || Date.parse(m.updatedAt || m.updated_at || '') || 1 : 0; };
  const best = got.map((x, i) => [stamp(x), i]).sort((a, b) => b[0] - a[0])[0];
  const F = best[0] ? got[best[1]] : null;
  const A = await api(BDM_HOSTS[0], 'weather-alerts') || await api(BDM_HOSTS[1], 'weather-alerts');
  const M = F && (F.marineForecast || F.marine_forecast), P = F && (F.publicForecast || F.public_forecast);
  if (!M && !P) return { ok: false, note: 'no forecasts in the answer' };
  const txt = v => (Array.isArray(v) ? v : []).map(x => bahClean(typeof x === 'string' ? x : x && x.text)).filter(Boolean);
  const out = { at: now, src: BDM_HOSTS[best[1]].replace('https://', '') };
  if (M) {
    const raw = M.rawText || M.raw_text || '';
    const nx = /NEXT SCHEDULED FORECASTS? WILL BE ISSUED AT (\d{1,2}:\d{2} ?[AP]\.? ?M\.?(?: ?E[SD]T)?)/i.exec(raw.replace(/\s+/g, ' '));
    out.marine = {
      issued: bahIssued(raw) || Date.parse(M.issuedAt || M.issued_at || '') || null, file: M.sourceFileName || M.source_file_name || '',
      next: nx ? nx[1].trim() : '', situation: bahClean(M.generalSituation || M.general_situation).replace(/^GENERAL SITUATION:\s*/i, ''),
      outlook: bahClean(M.outlook), tropical: bahClean(M.tropicalOutlook || M.tropical_outlook), warnings: txt(M.warnings),
      regions: bahSplitRegions(M.regionForecasts || M.region_forecasts),
      days: (M.extendedForecasts || M.extended_forecasts || []).map(d => ({ date: d.date, summary: bahClean(d.summary), advisory: bahClean(d.advisory),
        winds: String(d.winds || '').replace(/\n(?![A-Z][a-z]+[ ,&])/g, ' ').trim(), seas: String(d.seas || '').replace(/\n(?![A-Z][a-z]+[ ,&:])/g, ' ').trim(), weather: bahClean(d.weather) }))
    };
  }
  if (P) {
    out.pub = {
      issued: Date.parse(P.issuedAt || '') || null, file: P.sourceFileName || P.source_file_name || '',
      situation: bahClean(P.generalSituation || P.general_situation), outlook: bahClean(P.outlook), warnings: txt(P.warnings),
      notes: txt(P.specialNotes || P.special_notes),
      regions: (P.regionForecasts || P.region_forecasts || []).map(g => { const r = bahRegion(g);
        return { name: r.name, incl: r.incl, sky: bahClean(g.skyConditions), rain: bahClean(g.precipitation), winds: bahClean(g.winds), max: g.maxTempF ?? null, min: g.minTempF ?? null }; }),
      days: (P.extendedForecasts || P.extended_forecasts || []).map(d => ({ date: d.date, label: d.dayLabel || d.date, temps: d.temps || null,
        regions: Object.fromEntries(Object.entries(d.regionConditions || {}).map(([k, v]) => [({ northern_bahamas: 'Northern Bahamas', northwest: 'Northwest Bahamas', central: 'Central Bahamas', southeast: 'Southeast Bahamas' })[k] || k,
          { sky: bahClean(v.skyConditions), rain: bahClean(v.precipitation), winds: bahClean(v.winds) }])) }))
    };
  }
  out.alerts = (A && Array.isArray(A.alerts) ? A.alerts : []).slice(0, 10).map(a => typeof a === 'string' ? { text: bahClean(a) } : {
    title: bahClean(a.title || a.headline || a.event || a.type || a.name), text: bahClean(a.description || a.text || a.body || a.message || a.summary),
    issued: a.issuedAt || a.issued_at || a.createdAt || a.created_at || null, until: a.expiresAt || a.expires_at || a.validUntil || a.valid_until || null,
    level: a.severity || a.level || a.category || '' });
  await fsWrite(e, `weather/${e.VESSEL_ID}-bahamas`, { data: JSON.stringify(out), updatedAt: now });
  return { ok: true, from: out.src, marine: out.marine ? `${out.marine.regions.length} regions, issued ${out.marine.issued ? new Date(out.marine.issued).toISOString() : '?'}` : 'none',
           public: out.pub ? `${out.pub.regions.length} regions` : 'none', alerts: out.alerts.length };
}
async function jobStations(e, st) {
  const now = Date.now();
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastStations: now }, true);
  const { lat, lon } = await boatPosition(e);
  const rows = [], notes = [];
  const r1 = x => x === null || x === undefined || Number.isNaN(x) ? null : Math.round(x * 10) / 10;
  try {
    const r = await fetch('https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt', { headers: { 'User-Agent': e.NWS_UA } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const lines = (await r.text()).split('\n'), head = lines[0].replace(/^#/, '').trim().split(/\s+/), ix = n => head.indexOf(n);
    let n = 0;
    for (const ln of lines) {
      if (!ln.trim() || ln.startsWith('#')) continue;
      const c = ln.trim().split(/\s+/), v = k => { const x = c[ix(k)]; return x === undefined || x === 'MM' ? null : +x; };
      const la = v('LAT'), lo = v('LON'); if (la === null || lo === null || Math.abs(la - lat) > 9 || Math.abs(lo - lon) > 11) continue;
      const t = Date.UTC(v('YYYY'), v('MM') - 1, v('DD'), v('hh'), v('mm'));
      if (!(now - t < 3 * HOUR)) continue;
      const cf = x => x === null ? null : Math.round(x * 9 / 5 + 32);
      rows.push(['b', c[ix('STN')], la, lo, t, v('WDIR'), r1(v('WSPD') === null ? null : v('WSPD') * MS_TO_KN), r1(v('GST') === null ? null : v('GST') * MS_TO_KN),
                 r1(v('WVHT') === null ? null : v('WVHT') * 3.28084), v('DPD'), v('PRES'), cf(v('ATMP')), cf(v('WTMP')), '']);
      n++;
    }
    notes.push(`${n} buoys`);
  } catch (err) { notes.push('buoys failed: ' + String(err.message || err).slice(0, 80)); }
  try {
    const bb = [lat - 6, lon - 7, lat + 6, lon + 7].map(x => x.toFixed(1)).join(',');
    const j = await getJson(`https://aviationweather.gov/api/data/metar?bbox=${bb}&format=json&hours=2`, { 'User-Agent': e.NWS_UA }, 1);
    const seen = new Set(); let n = 0;
    for (const m of (Array.isArray(j) ? j : []).sort((a, b) => (b.obsTime || 0) - (a.obsTime || 0))) {
      if (!m.icaoId || seen.has(m.icaoId) || m.lat === undefined) continue;
      seen.add(m.icaoId);
      const t = (m.obsTime || 0) * 1000; if (!(now - t < 3 * HOUR)) continue;
      rows.push(['m', m.icaoId, m.lat, m.lon, t, typeof m.wdir === 'number' ? m.wdir : null, typeof m.wspd === 'number' ? m.wspd : null,
                 typeof m.wgst === 'number' ? m.wgst : null, null, null, typeof m.altim === 'number' ? Math.round(m.altim) : null,
                 typeof m.temp === 'number' ? Math.round(m.temp * 9 / 5 + 32) : null, null, String(m.name || '').replace(/\s*,\s*[A-Z]{2}$/, '')]);
      n++;
    }
    notes.push(`${n} airports`);
  } catch (err) { notes.push('airports failed: ' + String(err.message || err).slice(0, 80)); }
  if (rows.length) await fsWrite(e, `weather/${e.VESSEL_ID}-stations`, { data: JSON.stringify({ at: now, lat, lon, s: rows }), updatedAt: now, notes: notes.join(' · ') }, false);
  return { ok: rows.length > 0, notes };
}

// ═══ MARINE FORECAST (NWS) ═════════════════════════════════════════
// The official text forecast for the marine zone the boat is in: a coastal
// zone in US waters, an offshore zone further out (NHC's cover the Bahamas
// and the SW North Atlantic). From the NWS API's zone forecast; if that has
// nothing, from the zone's section of the latest offshore forecast (OFF).
// Anything issued more than MARINE_MAX_H ago is refused: NWS's per-zone file
// for AMZ117 (the Bahamas) stopped updating in April 2022, and was shown as if
// it were today's until Dec 2026.
const MARINE_MAX_H = 36;
const NWS_TZ = { UTC: 0, GMT: 0, AST: -4, ADT: -3, EST: -5, EDT: -4, CST: -6, CDT: -5, MST: -7, MDT: -6, PST: -8, PDT: -7,
                 AKST: -9, AKDT: -8, HST: -10, SST: -11, CHST: 10 };
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
// "1114 AM EDT Tue Apr 5 2022" (a text product's issue line) or an ISO time -> ms; null if neither.
export function nwsTime(s) {
  s = String(s || '').trim();
  const m = /^(\d{1,2})(\d{2}) ([AP])M ([A-Za-z]{3,4}) \w{3} (\w{3}) (\d{1,2}) (\d{4})$/.exec(s);
  if (m) {
    const off = NWS_TZ[m[4].toUpperCase()], mon = MONTHS[m[5]];
    if (off === undefined || mon === undefined) return null;
    const h = (+m[1] % 12) + (m[3] === 'P' ? 12 : 0);
    return Date.UTC(+m[7], mon, +m[6], h - off, +m[2]);
  }
  const t = /^\d{4}-\d\d-\d\dT/.test(s) ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? null : t;
}
const marineOld = t => t !== null && Date.now() - t > MARINE_MAX_H * HOUR;
async function jobMarine(e, st) {
  const now = Date.now();
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { lastMarine: now }, true);
  const { lat, lon } = await boatPosition(e);
  const hdr = { 'User-Agent': e.NWS_UA, 'Accept': 'application/geo+json' };
  const zones = [], notes = [], tabled = new Set();
  MC = new Map();
  async function offTable(byName) {
    for (const [id, name, box] of OFF_ZONES) {
      if (zones.some(z => z.type === 'offshore')) return;
      if (lat < box[0] || lat > box[2] || lon < box[1] || lon > box[3] || tabled.has(id + byName)) continue;
      tabled.add(id + byName);
      try {
        const o = await offshoreSection(e, id, notes, byName ? name : null, lat, lon);
        if (o.periods.length) zones.push({ id: o.id || id, name: o.name || name, type: 'offshore', periods: o.periods, updated: o.updated || '', issuedMs: nwsTime(o.updated) });
      } catch (err) { notes.push(`${id} OFF text: ${String(err.message || err).slice(0, 60)}`); }
    }
  }
  for (const type of ['coastal', 'offshore']) {
    let feats = [];
    try { feats = (await getJson(`https://api.weather.gov/zones?type=${type}&point=${lat.toFixed(4)},${lon.toFixed(4)}`, hdr, 1)).features || []; }
    catch (err) { notes.push(`${type} zone lookup failed: ${String(err.message || err).slice(0, 60)}`); continue; }
    feats = feats.slice(0, 4);
    if (feats.length > 1) notes.push(`${type} zones here: ${feats.map(f => (f.properties || {}).id).join(' ')}`);
    // each zone here by its id first (a zone the API knows by its new number), then by name
    for (const pass of [0, 1]) {
      if (pass && type === 'offshore' && !zones.some(z => z.type === type)) await offTable(false);   // NHC's zones here, by id
      for (const f of feats) {
        if (zones.some(z => z.type === type)) break;
        const p = f.properties || {}, id = p.id; if (!id) continue;
        const z = { id, name: p.name || id, type, periods: [], updated: '' };
        if (!pass) try {
          const fc = (await getJson(`https://api.weather.gov/zones/${type}/${id}/forecast`, hdr, 1)).properties || {};
          z.updated = fc.updated || '';
          z.periods = (fc.periods || []).map(x => ({ name: x.name, text: x.detailedForecast })).filter(x => x.text);
          if (z.periods.length && marineOld(nwsTime(z.updated))) { notes.push(`${id} forecast: out of date (${z.updated})`); z.periods = []; }
        } catch (err) { notes.push(`${id} forecast: ${String(err.message || err).slice(0, 60)}`); }
        if (!z.periods.length) {
          try {
            const o = await offshoreSection(e, id, notes, pass ? z.name : null, lat, lon);
            z.periods = o.periods; z.updated = o.updated || '';
            if (o.id && o.id !== id) { notes.push(`${id} is now ${o.id}`); z.id = o.id; }
            if (o.name && (!p.name || o.id !== id)) z.name = o.name;
          } catch (err) { notes.push(`${id} text: ${String(err.message || err).slice(0, 60)}`); }
        }
        z.issuedMs = nwsTime(z.updated);
        if (z.periods.length) zones.push(z);
      }
    }
  }
  // No offshore zone from the API: NHC's zones by position (from the OFF text itself), by id, then by name.
  if (!zones.some(z => z.type === 'offshore')) { await offTable(false); if (!zones.some(z => z.type === 'offshore')) await offTable(true); }
  // With nothing current found, the last good one stays; the app shows how old it is.
  if (zones.length) await fsWrite(e, `weather/${e.VESSEL_ID}-marine`, { data: JSON.stringify({ at: now, lat, lon, zones }), updatedAt: now }, false);
  // Why, kept for checking; with nothing found, try again in 20 min rather than 3 h.
  notes.splice(0, notes.length, ...new Set(notes));     // the same finding from two passes once
  await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { marineNote: `${new Date(now).toISOString()} ${zones.length ? zones.map(z => z.id).join(',') : 'none'} ${notes.join(' | ')}`.slice(0, 900),
    lastMarine: now, marineOk: zones.length > 0 }, true);
  return { ok: zones.length > 0, zones: zones.map(z => `${z.id} ${z.name} (${z.periods.length} periods)`), notes };
}
// NHC's offshore zones near the Bahamas and the US East Coast, as a fallback
// when the NWS API's zone lookup finds nothing: [id, name, [S, W, N, E]].
const OFF_ZONES = [
  ['AMZ075', 'Northern Bahamas from 24N to 27N', [24, -80.5, 27.4, -72.5]],          // OFFNT5, Dec 2026
  ['AMZ080', 'Central Bahamas including Cay Sal Bank', [20.5, -81, 24, -72.5]],
  ['AMZ117', 'Bahamas including Cay Sal Bank', [20.5, -80.5, 27.4, -72.5]],          // before NHC renumbered
  ['AMZ113', 'Atlantic from 27N to 29N W of 77W', [27, -80.5, 29, -77]],
  ['AMZ111', 'Atlantic from 29N to 31N W of 77W', [29, -81.5, 31, -77]],
  ['AMZ115', 'Atlantic from 27N to 31N between 70W and 77W', [27, -77, 31, -70]],
  ['AMZ119', 'Atlantic from 22N to 27N E of Bahamas to 70W', [22, -76, 27, -70]]
];
// Does a UGC line ("AMZ073-075-301000-", "AMZ070>075-...") name this zone?
function ugcHas(line, id) {
  const want = id.slice(0, 3), n = +id.slice(3); let pre = '';
  for (const tok of line.trim().split('-')) {
    const m = /^([A-Z]{2}[ZC])?(\d{3})(?:>(\d{3}))?$/.exec(tok); if (!m) continue;
    if (m[1]) pre = m[1];
    if (pre === want && n >= +m[2] && n <= +(m[3] || m[2])) return true;
  }
  return false;
}
// The zone's part of a marine text product: its name and ".TODAY...text" periods.
// By its id; failing that by its name (byName), in case NWS has renumbered it.
const normName = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export function parseZoneText(txt, id, byName) {
  const lines = String(txt || '').replace(/\r/g, '').split('\n');
  const isUgc = l => /^[A-Z]{2}[ZC]\d{3}[->]/.test(l.trim());
  const section = i => {
    let j = i + 1; while (j < lines.length && /^[A-Z]{2}[ZC]?\d{3}[->]|^\d{3}[->]/.test(lines[j].trim())) j++;   // a UGC line can run on
    const end = lines.findIndex((l, k) => k > i && l.trim() === '$$');
    const sec = lines.slice(j, end < 0 ? lines.length : end);
    return { sec, name: (sec.find(l => l.trim()) || '').trim().replace(/[-.\s]+$/, '') };
  };
  let i = lines.findIndex(l => isUgc(l) && ugcHas(l, id)), zid = id;
  if (i < 0 && byName) {
    i = lines.findIndex((l, k) => isUgc(l) && normName(section(k).name) === normName(byName));
    if (i >= 0) zid = lines[i].trim().slice(0, 6);
  }
  if (i < 0) return { periods: [] };
  const { sec, name } = section(i);
  const body = sec.join('\n'), periods = [];
  for (const m of body.split(/\n(?=\.[A-Z])/)) {
    const k = /^\.([^.\n][^\n]*?)\.\.\.([\s\S]*)$/.exec(m.trim()); if (k) periods.push({ name: k[1].trim(), text: k[2].replace(/\s+/g, ' ').trim() });
  }
  return { id: zid, name, periods };
}
// One marine run fetches each NWS text once, however many zones it looks for.
let MC = new Map();
const mcJson = (url, hdr) => { if (!MC.has(url)) MC.set(url, getJson(url, hdr, 0).catch(err => { MC.delete(url); throw err; })); return MC.get(url); };
const mcText = (url, hdr) => {
  if (!MC.has(url)) MC.set(url, fetch(url, { headers: hdr }).then(async r => ({ ok: r.ok, status: r.status, text: r.ok ? await r.text() : '' })));
  return MC.get(url);
};
// name: also take the zone named most like it, when the id isn't there (null: the id only).
async function offshoreSection(e, id, notes, name, lat, lon) {
  notes = notes || [];
  // 1. the zone's own forecast file on NWS's text server, if it's current
  for (const kind of ['offshore', 'coastal']) {
    try {
      const r = await mcText(`https://tgftp.nws.noaa.gov/data/forecasts/marine/${kind}/${id.slice(0, 2).toLowerCase()}/${id.toLowerCase()}.txt`, { 'User-Agent': e.NWS_UA });
      if (!r.ok) { notes.push(`tgftp ${kind} ${r.status}`); continue; }
      const t = r.text, o = parseZoneText(t, id);
      if (o.periods.length) {
        const iss = /\n(\d{3,4} [AP]M [A-Z]{3,4} \w{3} \w{3} \d{1,2} \d{4})/.exec(t), at = iss ? nwsTime(iss[1]) : null;
        if (at === null || marineOld(at)) { notes.push(`tgftp ${kind}: out of date (${iss ? iss[1] : 'no issue time'})`); continue; }
        return { ...o, updated: iss[1] };
      }
      notes.push(`tgftp ${kind}: no periods`);
    } catch (err) { notes.push(`tgftp ${kind}: ${String(err.message || err).slice(0, 50)}`); }
  }
  // 2. The Atlantic offshore forecasts, asked for by name: NHC's Caribbean and tropical
  // Atlantic (OFFNT3) and Gulf (OFFNT4), OPC's (OFFNT1, OFFNT2) and OFFNT5; then NWS's
  // text server's copy of OFFNT3. (The Bahamas zone left OFFNT3 when NHC renumbered.)
  const hdr = { 'User-Agent': e.NWS_UA, 'Accept': 'application/ld+json' };
  const tryText = (txt, issued, label) => {
    if (!txt) return null;
    const at = nwsTime(issued);
    if (at === null || marineOld(at)) { notes.push(`${label}: out of date (${issued || 'no issue time'})`); return null; }
    let o = parseZoneText(txt, id, name);
    if (!o.periods.length && name) {                    // renamed as well as renumbered: the zone named most like it
      const zl = zoneList(txt), z = likeZone(zl, name, lat, lon);
      if (z) {
        o = parseZoneText(txt, z[0]);
        const w = normName(name).split(' ')[0], alt = zl.filter(x => x[0] !== z[0] && normName(x[1]).split(' ').includes(w) && !normName(x[1]).includes(`of ${w}`));
        notes.push(`${id} taken as ${z[0]} ${z[1]} by its name (${label})${alt.length ? `; others: ${alt.map(x => `${x[0]} ${x[1]}`).join('; ')}` : ''}`.slice(0, 600));
      }
    }
    if (o.periods.length) return { ...o, updated: issued };
    if (MC.has('listed ' + label)) { notes.push(`${label}: no ${id}`); return null; }
    MC.set('listed ' + label, 1);
    const zl = zoneList(txt);                           // which zones it has (once a run), Caribbean ones short
    notes.push(`${label} ${issued}: no ${id}; zones ${zl.map(z => /^caribbean|^gulf|^sw gulf|^se gulf|^nw gulf/i.test(z[1]) ? z[0] : `${z[0]} ${z[1].slice(0, 60)}`).join('; ')}`.slice(0, 2500));
    return null;
  };
  const tried = new Set();
  for (const loc of ['NT3', 'NT2', 'NT1', 'NT4', 'NT5']) {
    try {
      const g = ((await mcJson(`https://api.weather.gov/products/types/OFF/locations/${loc}`, hdr)) || {})['@graph'] || [];
      if (!g[0]) { notes.push(`OFF${loc}: none`); continue; }
      tried.add(g[0].id);
      const prod = await mcJson(`https://api.weather.gov/products/${g[0].id}`, hdr);
      const o = tryText(prod.productText, prod.issuanceTime, `OFF${loc}`);
      if (o) return o;
    } catch (err) { notes.push(`OFF${loc}: ${String(err.message || err).slice(0, 50)}`); }
  }
  try {
    const r = await mcText('https://tgftp.nws.noaa.gov/data/raw/fz/fznt23.knhc.off.nt3.txt', { 'User-Agent': e.NWS_UA });
    if (r.ok) {
      const t = r.text, iss = /\n(\d{3,4} [AP]M [A-Z]{3,4} \w{3} \w{3} \d{1,2} \d{4})/.exec(t);
      const o = tryText(t, iss ? iss[1] : '', 'tgftp OFFNT3');
      if (o) return o;
    } else notes.push(`tgftp OFFNT3 ${r.status}`);
  } catch (err) { notes.push(`tgftp OFFNT3: ${String(err.message || err).slice(0, 50)}`); }
  // 3. the latest offshore forecasts (OFF) from any office, for one that names the zone
  try {
    const g = ((await mcJson('https://api.weather.gov/products/types/OFF', hdr)) || {})['@graph'] || [];
    const seen = new Set(), codes = [];
    for (const it of g) {
      const key = (it.issuingOffice || '') + (it.productCode || '') + (it.wmoCollectiveId || it.id);
      if (seen.has(key) || seen.size >= 14) continue; seen.add(key);
      if (tried.has(it.id)) continue;
      let prod;
      try { prod = await mcJson(`https://api.weather.gov/products/${it.id}`, hdr); }
      catch (err) { codes.push(`${it.issuingOffice || '?'}:${String(err.message || err).slice(0, 12)}`); continue; }
      const o = parseZoneText(prod.productText, id, name);
      codes.push(((prod.productText || '').match(/\nOFF[A-Z0-9]{3}\b/) || [''])[0].trim() || it.issuingOffice || '?');
      if (o.periods.length && !marineOld(nwsTime(prod.issuanceTime))) return { ...o, updated: prod.issuanceTime || '' };
    }
    notes.push(`OFF: ${id}${name ? ` (${name})` : ''} not in the latest ${seen.size} (${codes.join(' ')})`);
  } catch (err) { notes.push(`OFF list: ${String(err.message || err).slice(0, 50)}`); }
  return { periods: [] };
}
// The zone named most like `name` (a renamed zone): it must share the name's first word
// ("Bahamas"), and not only as a landmark ("E of Bahamas"). Where its name gives
// latitudes or longitudes ("Northern Bahamas from 24N to 27N") the boat must be inside
// them, and that counts most; then the most other words. Null if none, or a tie.
const ZSTOP = new Set(['including', 'of', 'the', 'and', 'to', 'from', 'between', 'n', 's', 'e', 'w']);
export function likeZone(list, name, lat, lon) {
  const words = normName(name).split(' ').filter(w => !ZSTOP.has(w)), first = words[0];
  const sc = list.map(z => { const n = normName(z[1]), zw = new Set(n.split(' '));
    if (!zw.has(first) || new RegExp(`\\bof ${first}\\b`).test(n)) return [z, 0];
    const b = lat == null ? null : nameBox(z[1]);
    if (b && !(lat >= b[0] && lat <= b[2] && lon >= b[1] && lon <= b[3])) return [z, 0];
    return [z, words.filter(w => zw.has(w)).length + (b ? 10 : 0)]; }).filter(x => x[1] > 0);
  if (!sc.length) return null;
  const top = Math.max(...sc.map(x => x[1])), best = sc.filter(x => x[1] === top);
  return best.length === 1 ? best[0][0] : null;
}
// The latitudes and longitudes a zone's name gives ("from 24N to 27N", "N of 15N",
// "between 70W and 77W", "W of 77W"): [S, W, N, E], or null if it gives none.
export function nameBox(nm) {
  const t = String(nm || '').toUpperCase(), D = '(\\d+(?:\\.\\d+)?)';
  let s = -90, n = 90, w = -180, e = 180, any = false, m;
  if ((m = new RegExp(`FROM ${D}N (?:TO|AND) ${D}N`).exec(t))) { s = Math.min(+m[1], +m[2]); n = Math.max(+m[1], +m[2]); any = true; }
  else {
    if ((m = new RegExp(`\\bN OF ${D}N`).exec(t))) { s = +m[1]; any = true; }
    if ((m = new RegExp(`\\bS OF ${D}N`).exec(t))) { n = +m[1]; any = true; }
  }
  if ((m = new RegExp(`BETWEEN ${D}W AND ${D}W`).exec(t))) { w = -Math.max(+m[1], +m[2]); e = -Math.min(+m[1], +m[2]); any = true; }
  else {
    if ((m = new RegExp(`\\bW OF ${D}W`).exec(t))) { e = -m[1]; any = true; }
    if ((m = new RegExp(`\\bE OF ${D}W`).exec(t))) { w = -m[1]; any = true; }
  }
  return any ? [s, w, n, e] : null;
}
// Every zone in a text product: [[id, name]], in order.
export function zoneList(txt) {
  const lines = String(txt || '').replace(/\r/g, '').split('\n'), out = [];
  lines.forEach((l, i) => {
    const m = /^([A-Z]{2}[ZC]\d{3})[->]/.exec(l.trim()); if (!m) return;
    let j = i + 1; while (j < lines.length && /^[A-Z]{2}[ZC]?\d{3}[->]|^\d{3}[->]/.test(lines[j].trim())) j++;
    const nm = (lines.slice(j).find(x => x.trim()) || '').trim().replace(/[-.\s]+$/, '');
    if (!out.some(z => z[0] === m[1])) out.push([m[1], nm]);
  });
  return out;
}

// ═══ DAILY BRIEFING ════════════════════════════════════════════════
// A short written forecast for the forecast spot, from the model the app's
// Validation page ranks first: the one closest to the boat's own wind over the
// last 3 days (bestModel), ECMWF until there's enough to rank. The other
// models still feed the agreement line. PredictWind's "Daily Briefing" made ours:
// today and tonight, tomorrow, the next days, seas, pressure, how well the
// models agree, tides, and which model has been best here lately.
// Written with every forecast to weather/<vessel>-briefing; pushed to ntfy
// once a day at briefHour (local at the spot) when briefPushEnabled.
const median = a => { const v = a.filter(x => x !== null && x !== undefined && !Number.isNaN(x)).sort((p, q) => p - q); if (!v.length) return null; const m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
const cmp = d => d === null ? '' : COMPASS[Math.round(((d % 360) + 360) % 360 / 22.5) % 16];
function beaufort(kn) { return kn < 4 ? 'light airs' : kn < 7 ? 'light' : kn < 11 ? 'gentle' : kn < 17 ? 'moderate' : kn < 22 ? 'fresh' : kn < 28 ? 'strong' : kn < 34 ? 'near gale' : kn < 41 ? 'gale' : 'severe gale'; }
function sky(codes, rain, hours, single) {
  const c = codes.filter(x => x !== null);
  // Thunder. One model: "likely" with 2+ stormy hours, "a chance" with one.
  // All models: "likely" when half agree in some hour, "a chance" when a few do.
  const storm = (hours || []).filter(h => h.code !== null && h.code >= 95).length;
  const agree = single ? storm >= 2 : (hours || []).some(h => { const k = h.codes.filter(x => x !== null); return k.length && k.filter(x => x >= 95).length >= Math.max(2, k.length / 2); });
  const some = single ? storm >= 1 : c.length && c.filter(x => x >= 95).length / c.length >= .08;
  if (agree) return 'thunderstorms likely';
  if (some) return rain >= .2 ? 'showers, a chance of thunderstorms' : 'a chance of thunderstorms';
  if (rain >= 1 && c.some(x => x >= 80 && x <= 82)) return 'showers';
  if (rain >= 1 && c.some(x => x >= 51)) return 'rain';
  if (rain >= .2) return 'a few showers';
  const n = { clear: 0, part: 0, cloud: 0, fog: 0 };
  c.forEach(x => { if (x <= 1) n.clear++; else if (x === 2) n.part++; else if (x === 45 || x === 48) n.fog++; else n.cloud++; });
  const top = Object.entries(n).sort((a, b) => b[1] - a[1])[0][0];
  return { clear: 'mostly sunny', part: 'partly cloudy', cloud: 'mostly cloudy', fog: 'fog patches' }[top] + ', dry';
}
// The hours as one model sees them (only), or as the median of all of them;
// per and spread always compare every model, for the agreement line.
function consensus(data, only) {
  const all = Object.entries(data.models).filter(([, r]) => r.ok && r.h);
  const ok = only ? all.filter(([id]) => id === only) : all;
  return data.time.map((t, i) => {
    const g = k => ok.map(([, r]) => r.h[k] ? r.h[k][i] : null);
    const wsAll = all.map(([, r]) => r.h.wind_speed_10m[i]);
    let x = 0, y = 0;
    ok.forEach(([, r]) => { const d = r.h.wind_direction_10m[i], v = r.h.wind_speed_10m[i]; if (d !== null && v !== null) { x += Math.sin(d * Math.PI / 180) * Math.max(v, .1); y += Math.cos(d * Math.PI / 180) * Math.max(v, .1); } });
    const ws = g('wind_speed_10m');
    return { t, u: utcOf(t, data.off), ws: median(ws), wg: median(g('wind_gusts_10m')), wd: x || y ? (Math.atan2(x, y) * 180 / Math.PI + 360) % 360 : null,
             pr: median(g('precipitation')), code: median(g('weather_code')), codes: g('weather_code'), temp: median(g('temperature_2m')), p: median(g('pressure_msl')),
             spread: wsAll.filter(v => v !== null).length > 1 ? Math.max(...wsAll.filter(v => v !== null)) - Math.min(...wsAll.filter(v => v !== null)) : 0,
             per: Object.fromEntries(all.map(([id, r]) => [id, r.h.wind_speed_10m[i]])) };
  });
}
let BRIEF_SINGLE = false;                 // set while writing a one-model briefing
function period(hs) {
  if (!hs.length) return null;
  const ws = hs.map(h => h.ws).filter(v => v !== null), wg = hs.map(h => h.wg).filter(v => v !== null);
  let x = 0, y = 0; hs.forEach(h => { if (h.wd !== null && h.ws !== null) { x += Math.sin(h.wd * Math.PI / 180) * h.ws; y += Math.cos(h.wd * Math.PI / 180) * h.ws; } });
  const rain = hs.reduce((a, h) => a + (h.pr || 0), 0), tp = hs.map(h => h.temp).filter(v => v !== null);
  return { lo: ws.length ? Math.round(Math.min(...ws)) : null, hi: ws.length ? Math.round(Math.max(...ws)) : null, gust: wg.length ? Math.round(Math.max(...wg)) : null,
           dir: x || y ? cmp((Math.atan2(x, y) * 180 / Math.PI + 360) % 360) : '', rain, sky: sky(hs.flatMap(h => h.codes), rain, hs, BRIEF_SINGLE),
           tlo: tp.length ? Math.round(Math.min(...tp)) : null, thi: tp.length ? Math.round(Math.max(...tp)) : null };
}
function windTxt(p) {
  if (!p || p.hi === null) return '';
  const r = p.lo === p.hi ? `${p.hi}` : `${p.lo}–${p.hi}`;
  return `${p.dir} ${r} kn (${beaufort(p.hi)})${p.gust !== null && p.gust >= p.hi + 4 ? `, gusts ${p.gust}` : ''}`;
}
const tRange = p => p.thi === null ? '' : p.tlo === p.thi ? `${p.thi}°F.` : `${p.tlo}–${p.thi}°F.`;
async function writeBriefing(e, data) {
  // Which model: the one Validation ranks first, the closest to the boat's own
  // wind over the last 3 days (bestModel). One read feeds both the Model line
  // and "Best here lately", so they can't disagree; it's tried twice. Without
  // a ranking (too little measured wind, or the read failing) ECMWF, and the
  // Model line says why.
  const names = MODEL_NAMES;
  const okIds = Object.entries(data.models).filter(([, r]) => r.ok && r.h).map(([id]) => id);
  let best = null, why = '';
  for (let k = 0; k < 2 && !best; k++) {
    try { best = await bestModel(e); if (!best) why = 'not yet enough measured wind to rank the models'; }
    catch (err) { why = 'the Validation scores could not be read this time'; }
  }
  let only, label;
  if (best && okIds.includes(best.id)) { only = best.id; label = `${names[only] || only}, the most accurate here lately`; }
  else {
    only = okIds.includes('ecmwf') ? 'ecmwf' : okIds[0];
    if (best) why = `${names[best.id] || best.id}, the most accurate here lately, has no forecast this hour`;
    label = `${names[only] || only} (${why})`;
  }
  {
    const M = data.models[only] || {};
    if (M.run && M.run.run) label += `, ${String(new Date(M.run.run).getUTCHours()).padStart(2, '0')}z run`;
    if (M.stale) label += ' (older copy: the last update failed)';
  }
  BRIEF_SINGLE = !!only;
  const H = consensus(data, only), now = Date.now(), tz = data.tzName || 'UTC';
  const localDay = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: tz });
  const localHr = ms => +new Date(ms).toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' });
  const dayName = ms => new Date(ms).toLocaleDateString('en-US', { timeZone: tz, weekday: 'long' });
  const today = localDay(now), fut = H.filter(h => h.u >= now - HOUR);
  const byDay = {}; fut.forEach(h => { (byDay[localDay(h.u)] = byDay[localDay(h.u)] || []).push(h); });
  const days = Object.keys(byDay).sort();
  const S = [];
  // today (what's left of it) and tonight
  const td = byDay[today] || [];
  const dayHrs = td.filter(h => localHr(h.u) >= 6 && localHr(h.u) < 18), nightHrs = fut.filter(h => { const hr = localHr(h.u); return (localDay(h.u) === today && hr >= 18) || (localDay(h.u) === days[1] && hr < 6); });
  const pd = period(dayHrs), pn = period(nightHrs);
  if (pd) S.push({ h: 'Today', t: `${windTxt(pd)}. ${pd.sky[0].toUpperCase() + pd.sky.slice(1)}${pd.rain >= .2 ? ` (${pd.rain.toFixed(1)} mm)` : ''}. ${tRange(pd)}` });
  if (pn) S.push({ h: 'Tonight', t: `${windTxt(pn)}. ${pn.sky.replace('mostly sunny', 'clear')[0].toUpperCase() + pn.sky.replace('mostly sunny', 'clear').slice(1)}.` });
  if (days[1]) { const p = period(byDay[days[1]].filter(h => localHr(h.u) >= 6 && localHr(h.u) < 21)); if (p) S.push({ h: `Tomorrow (${dayName(byDay[days[1]][0].u)})`, t: `${windTxt(p)}. ${p.sky[0].toUpperCase() + p.sky.slice(1)}${p.rain >= .2 ? ` (${p.rain.toFixed(1)} mm)` : ''}. ${tRange(p)}` }); }
  const out = days.slice(2, 6).map(d => { const p = period(byDay[d].filter(h => localHr(h.u) >= 6 && localHr(h.u) < 21)); return p ? `${dayName(byDay[d][0].u).slice(0, 3)}: ${windTxt(p)}${/thunder|rain|showers/.test(p.sky) ? `, ${p.sky.replace(', dry', '')}` : ''}` : ''; }).filter(Boolean);
  if (out.length) S.push({ h: 'Next days', t: out.join('. ') + '.' });
  // seas
  const w = data.marine;
  if (w && w.time) {
    const ix = new Map(w.time.map((t, k) => [t, k])), pick = hs => hs.map(h => ix.get(h.t)).filter(k => k !== undefined && w.wave_height[k] !== null);
    const k1 = pick(fut.slice(0, 24)), k2 = pick(fut.slice(24, 96));
    if (k1.length) {
      const hs = k1.map(k => w.wave_height[k]), dir = cmp(median(k1.map(k => w.wave_direction[k]))), per = Math.round(median(k1.map(k => w.wave_period[k])) || 0);
      let t = `${Math.min(...hs).toFixed(0) === Math.max(...hs).toFixed(0) ? Math.max(...hs).toFixed(0) : `${Math.min(...hs).toFixed(0)}–${Math.max(...hs).toFixed(0)}`} ft from the ${dir}${per ? `, ${per} s` : ''}`;
      if (k2.length) { const mx = Math.max(...k2.map(k => w.wave_height[k])); if (mx >= Math.max(...hs) + 2) { const at = k2.find(k => w.wave_height[k] === mx); t += `; building to ${mx.toFixed(0)} ft ${dayName(utcOf(w.time[at], data.off))}`; } }
      S.push({ h: 'Seas', t: t + '.' });
    }
  }
  // pressure
  const p0 = fut[0] && fut[0].p, p48 = fut.slice(0, 49).map(h => h.p).filter(v => v !== null);
  if (p0 !== null && p0 !== undefined && p48.length > 6) {
    const lo = Math.min(...p48), hi = Math.max(...p48), atLo = fut.find(h => h.p === lo);
    S.push({ h: 'Pressure', t: `${Math.round(p0)} hPa now${lo <= p0 - 3 ? `, falling to ${Math.round(lo)} by ${dayName(atLo.u)} ${new Date(atLo.u).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric' })}` : hi >= p0 + 3 ? `, rising to ${Math.round(hi)}` : ', steady'}.` });
  }
  // model agreement
  const n = Object.values(data.models).filter(r => r.ok).length;
  if (n > 1) {
    const mid = h => median(Object.values(h.per)) || 0;
    const by = fut.slice(0, 120), split = by.find(h => mid(h) >= 8 && h.spread >= Math.max(8, mid(h) * .6));
    if (!split) S.push({ h: 'Other models', t: `All ${n} models agree well for the next 5 days (within a few knots).` });
    else {
      const who = Object.entries(split.per).filter(([, v]) => v !== null).sort((a, b) => b[1] - a[1]).map(([id, v]) => `${names[id] || id} ${Math.round(v)}`).join(', ');
      S.push({ h: 'Other models', t: `${split.u - now < 24 * HOUR ? 'They differ already' : `They agree until ${dayName(split.u)}, then differ`}: ${who} kn on ${dayName(split.u)} ${new Date(split.u).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric' })}. Check the Graphs.` });
    }
  }
  // tides, sun, best model here
  try {
    const wx = await fsGet(e, `weather/${e.VESSEL_ID}`, ['tides', 'tideStation', 'sunrise', 'sunset']) || {};
    const tides = str(wx.tides).split(' / ').filter(Boolean).map(x => { const q = x.split(' '); return `${/^HIGH/i.test(x) ? 'high' : 'low'} ${q[1]} (${(q[2] || '').replace('ft', ' ft')})`; });
    if (tides.length) S.push({ h: 'Tides', t: `${str(wx.tideStation) ? str(wx.tideStation).replace(/\b\w+/g, x => x[0] + x.slice(1).toLowerCase()) + ': ' : ''}${tides.join(', ')}.` });
    if (str(wx.sunrise)) S.push({ h: 'Sun', t: `Rises ${str(wx.sunrise)}, sets ${str(wx.sunset)}.` });
  } catch (err) {}
  // In the Bahamas: the Department of Meteorology's own marine forecast for this region
  try {
    const la = data.lat, lo = data.lon;
    if (la > 20.5 && la < 27.6 && lo > -80.6 && lo < -72.4) {
      const B = parse(str((await fsGet(e, `weather/${e.VESSEL_ID}-bahamas`) || {}).data), null), Mr = B && B.marine;
      const name = la >= 25.9 || (la >= 25.3 && lo < -78.8) ? 'Northern Bahamas' : (lo < -77 && la >= 23.5) || la >= 24.75 ? 'Northwest Bahamas' : la >= 22.9 ? 'Central Bahamas' : 'Southeast Bahamas';
      const r = Mr && Mr.regions.find(x => x.name === name);
      if (r) {
        const get = k => (r.parts.find(x => x[0].toLowerCase() === k) || [])[1];
        const adv = get('advisory'), noAdv = !adv || /^(none|nil|no advisories)\.?$/i.test(adv.trim());   // "ADVISORY: None"
        const bits = [noAdv ? '' : adv, get('winds') && 'Winds ' + get('winds')[0].toLowerCase() + get('winds').slice(1), get('local seas') && 'Seas ' + get('local seas')].filter(Boolean);
        const when = Mr.issued ? new Date(Mr.issued).toLocaleString('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';
        S.push({ h: `Bahamas Met (${name})`, t: bits.join(' ') + (when ? ` Issued ${when}${now - Mr.issued > 18 * HOUR ? ', the latest they have posted' : ''}.` : '') });
      }
    }
  } catch (err) {}
  if (best) S.push({ h: 'Best here lately', t: best.text });
  BRIEF_SINGLE = false;
  const place = data.place || 'the boat';
  const title = `${new Date(now).toLocaleDateString('en-US', { timeZone: tz, weekday: 'long', month: 'short', day: 'numeric' })} · ${place}`;
  S.unshift({ h: 'Model', t: label[0].toUpperCase() + label.slice(1) + '.' });
  const text = S.map(x => `${x.h}: ${x.t}`).join('\n');
  await fsWrite(e, `weather/${e.VESSEL_ID}-briefing`, { data: JSON.stringify({ at: now, title, place, tz, model: only || 'avg', label, sections: S }), text, updatedAt: now }, false);
  return { sections: S.length };
}
// The model closest to the boat's own wind over the last 3 days, scored as the
// app's Validation page does by default (3 days, as forecast at the time, only
// hours when the boat was within 5 nm of where the forecast was for; 6+ hours
// to count): { id, text }, or null with too little to go on. Throws if it
// can't read the scores.
export function rankModels(O, F, now) {
  const from = now - 72 * HOUR, k10 = Math.pow(10 / (56 * .3048), .11), sc = {};
  for (const [k, b] of Object.entries(O)) {
    const f = F[k];
    if (+k < from || b[0] < 3 || !f) continue;
    if (b[6] != null && b[7] != null && f.la != null && f.lo != null && havKm(b[6], b[7], f.la, f.lo) >= 5 * 1.852) continue;
    const ws = b[1] / b[0] * k10;
    for (const [id, v] of Object.entries(f.m || {})) { if (v[0] === null) continue; (sc[id] = sc[id] || [0, 0])[0] += Math.abs(v[0] - ws); sc[id][1]++; }
  }
  return Object.entries(sc).filter(([, v]) => v[1] >= 6).map(([id, v]) => [id, v[0] / v[1]]).sort((a, b) => a[1] - b[1]);
}
async function bestModel(e) {
  const [o, f] = await Promise.all([fsGet(e, `weather/${e.VESSEL_ID}-obs`), fsGet(e, `weather/${e.VESSEL_ID}-fchist`)]);
  const r = rankModels(parse(str(o && o.data), {}).h || {}, parse(str(f && f.data), {}).h0 || {}, Date.now());
  if (!r.length) return null;
  const n = id => MODEL_NAMES[id] || id;
  return { id: r[0][0], text: `${n(r[0][0])}, within ${r[0][1].toFixed(1)} kn of the boat's wind on average over the last 3 days${r[1] ? ` (next ${n(r[1][0])}, ${r[1][1].toFixed(1)} kn)` : ''}.` };
}
// The Daily Briefing push: queued in the outbox (see PUSHES) once a day, at
// the hour set in the app (local time at the forecast spot). If the briefing
// isn't fresh (the forecast failing), it waits for one, up to BRIEF_HOURS past
// the hour; once queued, the boat has BRIEF_HOURS to get it out.
const BRIEF_HOURS = 4;
async function briefPush(e, st, force) {
  const c = await fsGet(e, `alarms/${e.VESSEL_ID}`, ['briefPushEnabled', 'briefHour']) || {};
  const on = !!(c.briefPushEnabled && c.briefPushEnabled.booleanValue), hour = num(c.briefHour) === null ? 7 : num(c.briefHour);
  if (!on && !force) return { idle: true };
  const b = await fsGet(e, `weather/${e.VESSEL_ID}-briefing`) || {}, B = parse(str(b.data), null);
  let tz = B && B.tz;
  if (!tz) { const f = await fsGet(e, `weather/${e.VESSEL_ID}-forecast`, ['data']) || {}; tz = (parse(str(f.data), {}) || {}).tzName || 'UTC'; }
  const now = Date.now();
  const hr = +new Date(now).toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' });
  const late = (hr - hour + 24) % 24;                    // hours past the set hour
  // The day the briefing is for: the date at the set hour (a 22:00 briefing
  // still belongs to yesterday at 01:00).
  const day = new Date(now - late * HOUR).toLocaleDateString('en-CA', { timeZone: tz });
  if (!force && (late >= BRIEF_HOURS || st.briefDay === day)) return { idle: true };
  if (!B || !B.sections || (!force && now - (B.at || 0) > 6 * HOUR)) {    // a test sends whatever there is
    const why = B && B.sections ? 'the briefing is out of date (the forecast has not updated)' : 'no briefing written yet';
    if (!force && !st.briefNote.startsWith(day)) await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { briefNote: `${day} waiting: ${why}` }, true);
    return { ok: false, note: why };
  }
  const id = force ? `brief-test-${now}` : `brief-${day}`;
  await queuePush(e, [{ id, kind: 'brief', title: `Harvest Moon — ${B.title}`, message: B.sections.map(x => `${x.h}: ${x.t}`).join('\n\n'),
    priority: 2, tags: 'sunrise', until: now + (force ? 1 : BRIEF_HOURS) * HOUR }]);
  if (!force) await fsWrite(e, `weather/${e.VESSEL_ID}-wxstate`, { briefDay: day, briefNote: `${day} queued` }, true);
  return { ok: true, queued: id, title: B.title };
}
