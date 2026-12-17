package com.sailingharvestmoon.harvestwatch;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * Reads the weather documents the weather worker writes (the same ones the app reads,
 * public to read), and keeps the last good copy of each on the phone for when there's
 * no signal.
 */
final class Store {
    static final String APP_URL = "https://harvestwatch.sailingharvestmoon.workers.dev/";
    static final String APK_URL = "https://github.com/sailingharvestmoon/HarvestWatch/releases/download/android-widget/HarvestWatch-widget.apk";
    private static final String RELEASE_API = "https://api.github.com/repos/sailingharvestmoon/HarvestWatch/releases/tags/android-widget";
    private static final String NOAA = "https://api.tidesandcurrents.noaa.gov";
    private static final double NASSAU_LAT = 25.0785, NASSAU_LON = -77.3431;
    private static final String BASE = "https://firestore.googleapis.com/v1/projects/harvest-moon-watch"
            + "/databases/(default)/documents/weather/";

    // name, document, field mask (only what the widget uses)
    private static final String[][] DOCS = {
            {"now", "harvest-moon", ""},
            {"brief", "harvest-moon-briefing", "?mask.fieldPaths=data"},
            {"marine", "harvest-moon-marine", "?mask.fieldPaths=data"},
            {"fc", "harvest-moon-forecast", "?mask.fieldPaths=data"},
            {"state", "harvest-moon-wxstate", "?mask.fieldPaths=fcAlert"},
            {"bah", "harvest-moon-bahamas", "?mask.fieldPaths=data"},
    };

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("forecast", Context.MODE_PRIVATE);
    }

    static int fetchAll(Context c) {
        return fetchAll(c, false);
    }

    /** Fetches every document, in parallel. Returns how many arrived. byHand: the person asked (tapped refresh or opened the app). */
    static int fetchAll(Context c, boolean byHand) {
        ExecutorService pool = Executors.newFixedThreadPool(DOCS.length);
        List<Future<String>> jobs = new ArrayList<>();
        for (String[] d : DOCS) jobs.add(pool.submit(() -> get(BASE + d[1] + d[2])));
        SharedPreferences.Editor ed = prefs(c).edit();
        int ok = 0;
        String err = null;
        for (int i = 0; i < DOCS.length; i++) {
            try {
                String body = jobs.get(i).get(25, TimeUnit.SECONDS);
                if (body != null && new JSONObject(body).has("fields")) {
                    ed.putString("doc_" + DOCS[i][0], body);
                    if ("now".equals(DOCS[i][0])) keepTides(ed, body);
                    ok++;
                } else if (err == null) err = DOCS[i][1] + ": no data";
            } catch (Exception e) {
                if (err == null) err = describe(e);
            }
        }
        pool.shutdownNow();
        long now = System.currentTimeMillis();
        SharedPreferences p = prefs(c);
        // Nassau's tides (twice a day is plenty) and whether there's a newer build (only when asked)
        if (now - p.getLong("nassauAt", 0) > 12 * 3600_000L) {
            try {
                String t = nassauTides(p);
                if (t != null) ed.putString("raw_nassau", t).putLong("nassauAt", now);
            } catch (Exception ignored) {
            }
        }
        if (byHand) {   // a new build: only when the person asks (tapped refresh or opened the app)
            try {
                String r = get(RELEASE_API);
                java.util.regex.Matcher m = r == null ? null : java.util.regex.Pattern.compile("build (\\d+)").matcher(new JSONObject(r).optString("body"));
                if (m != null && m.find()) ed.putInt("latestBuild", Integer.parseInt(m.group(1))).putLong("releaseAt", now);
            } catch (Exception ignored) {
            }
        }
        ed.putLong("tried", now);
        ed.putString("err", ok == DOCS.length ? null : ok + " of " + DOCS.length + " arrived · " + err);
        if (ok > 0) ed.putLong("fetched", now);
        ed.putBoolean("offline", ok == 0);
        ed.apply();
        return ok;
    }

    /** NOAA's highs and lows for Nassau, from yesterday for three days. Finds the station once. */
    private static String nassauTides(SharedPreferences p) throws Exception {
        String id = p.getString("nassauStation", null);
        if (id == null) {
            String l = get(NOAA + "/mdapi/prod/webapi/tidepredstations.json?lat=" + NASSAU_LAT + "&lon=" + NASSAU_LON + "&radius=25");
            org.json.JSONArray list = l == null ? null : new JSONObject(l).optJSONArray("stationList");
            double best = 1e9;
            for (int i = 0; list != null && i < list.length(); i++) {
                JSONObject st = list.optJSONObject(i);
                double d = Math.hypot(st.optDouble("lat") - NASSAU_LAT, (st.optDouble("lon") - NASSAU_LON) * 0.9)
                        - (st.optString("stationName").toLowerCase(java.util.Locale.US).contains("nassau") ? 1 : 0);
                if (d < best) {
                    best = d;
                    id = st.optString("stationId");
                }
            }
            if (id == null || id.isEmpty()) return null;
            p.edit().putString("nassauStation", id).apply();
        }
        java.text.SimpleDateFormat f = new java.text.SimpleDateFormat("yyyyMMdd", java.util.Locale.US);
        f.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        String begin = f.format(new java.util.Date(System.currentTimeMillis() - 86400000L));
        String t = get(NOAA + "/api/prod/datagetter?product=predictions&datum=MLLW&interval=hilo&units=english&time_zone=gmt&format=json"
                + "&begin_date=" + begin + "&range=96&station=" + id);
        return t != null && new JSONObject(t).has("predictions") ? t : null;
    }

    private static String get(String url) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(url).openConnection();
        h.setConnectTimeout(10000);
        h.setReadTimeout(15000);
        h.setRequestProperty("Accept", "application/json");
        h.setRequestProperty("User-Agent", "HarvestWatchWidget");
        try {
            int code = h.getResponseCode();
            if (code != 200) throw new java.io.IOException("HTTP " + code + " from " + h.getURL().getHost());
            try (InputStream in = h.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                return out.toString(StandardCharsets.UTF_8.name());
            }
        } finally {
            h.disconnect();
        }
    }

    /** A cached document's fields, or null. */
    static JSONObject fields(Context c, String name) {
        String s = prefs(c).getString("doc_" + name, null);
        if (s == null) return null;
        try {
            return new JSONObject(s).optJSONObject("fields");
        } catch (Exception e) {
            return null;
        }
    }

    /** A cached document that isn't from Firestore (Nassau's tides), or null. */
    static JSONObject raw(Context c, String name) {
        String s = prefs(c).getString("raw_" + name, null);
        try {
            return s == null ? null : new JSONObject(s);
        } catch (Exception e) {
            return null;
        }
    }

    /** The newest build on GitHub, or 0 if not known. */
    static int latestBuild(Context c) {
        return prefs(c).getInt("latestBuild", 0);
    }

    static int page(Context c, int id) {
        return prefs(c).getInt("page_" + id, 0);
    }

    static void setPage(Context c, int id, int page) {
        prefs(c).edit().putInt("page_" + id, page).apply();
    }

    /**
     * The nearest station's week of highs and lows, kept from the last copy that had them: the
     * weather worker rewrites the boat's document whole, so one failed NOAA call leaves it without.
     */
    private static void keepTides(SharedPreferences.Editor ed, String body) {
        try {
            JSONObject now = new JSONObject(body).optJSONObject("fields");
            if (now == null) return;
            String ev = str(now, "tideEvents");
            if (ev == null || ev.length() < 5) return;
            ed.putString("tide_events", ev).putString("tide_station", str(now, "tideStation"))
                    .putFloat("tide_nm", (float) num(now, "tideStationNm")).putLong("tide_at", System.currentTimeMillis());
        } catch (Exception ignored) {
        }
    }

    /** {events json, station, nm}: from the boat's document, or the copy kept within the last 2 days. */
    static String[] nearTides(Context c, JSONObject now) {
        String ev = now == null ? null : str(now, "tideEvents");
        if (ev != null && ev.length() >= 5) {
            double nm = num(now, "tideStationNm");
            return new String[]{ev, str(now, "tideStation"), Double.isNaN(nm) ? "" : String.valueOf(nm)};
        }
        SharedPreferences p = prefs(c);
        if (System.currentTimeMillis() - p.getLong("tide_at", 0) > 2 * 86400_000L) return null;
        float nm = p.getFloat("tide_nm", Float.NaN);
        return new String[]{p.getString("tide_events", null), p.getString("tide_station", null), Float.isNaN(nm) ? "" : String.valueOf(nm)};
    }

    /** What went wrong, readable: the root cause's type and message. */
    private static String describe(Throwable e) {
        while (e.getCause() != null && e.getCause() != e) e = e.getCause();
        String m = e.getMessage();
        return e.getClass().getSimpleName() + (m == null ? "" : ": " + m);
    }

    /** One line on the last download, for the app's screen. */
    static String status(Context c) {
        SharedPreferences p = prefs(c);
        java.text.DateFormat t = android.text.format.DateFormat.getTimeFormat(c);
        long tried = p.getLong("tried", 0), got = p.getLong("fetched", 0);
        if (tried == 0) return "Not downloaded yet.";
        String err = p.getString("err", null);
        String s = "Last try " + t.format(new java.util.Date(tried)) + ": " + (err == null ? "all fine." : err);
        if (err != null && got > 0) s += "\nLast good download " + t.format(new java.util.Date(got)) + ".";
        return s;
    }

    static boolean offline(Context c) {
        return prefs(c).getBoolean("offline", false);
    }

    static boolean hasAny(Context c) {
        return prefs(c).getLong("fetched", 0) > 0;
    }

    // ---- Firestore's typed values ----

    static String str(JSONObject f, String k) {
        JSONObject v = f == null ? null : f.optJSONObject(k);
        if (v == null) return null;
        if (v.has("stringValue")) return v.optString("stringValue");
        if (v.has("integerValue")) return v.optString("integerValue");
        if (v.has("doubleValue")) {
            double d = v.optDouble("doubleValue");
            return d == Math.rint(d) ? String.valueOf((long) d) : String.valueOf(d);
        }
        if (v.has("booleanValue")) return String.valueOf(v.optBoolean("booleanValue"));
        return null;
    }

    static double num(JSONObject f, String k) {
        try {
            return Double.parseDouble(str(f, k));
        } catch (Exception e) {
            return Double.NaN;
        }
    }

    /** A string field holding JSON (the worker stores its tables that way). */
    static JSONObject json(JSONObject f, String k) {
        String s = str(f, k);
        if (s == null || s.isEmpty()) return null;
        try {
            return new JSONObject(s);
        } catch (Exception e) {
            return null;
        }
    }
}
