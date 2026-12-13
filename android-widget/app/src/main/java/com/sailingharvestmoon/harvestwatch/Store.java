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
    private static final String BASE = "https://firestore.googleapis.com/v1/projects/harvest-moon-watch"
            + "/databases/(default)/documents/weather/";

    // name, document, field mask (only what the widget uses)
    private static final String[][] DOCS = {
            {"now", "harvest-moon", ""},
            {"brief", "harvest-moon-briefing", "?mask.fieldPaths=data"},
            {"marine", "harvest-moon-marine", "?mask.fieldPaths=data"},
            {"fc", "harvest-moon-forecast", "?mask.fieldPaths=data"},
            {"state", "harvest-moon-wxstate", "?mask.fieldPaths=fcAlert"},
    };

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("forecast", Context.MODE_PRIVATE);
    }

    /** Fetches every document, in parallel. Returns how many arrived. */
    static int fetchAll(Context c) {
        ExecutorService pool = Executors.newFixedThreadPool(DOCS.length);
        List<Future<String>> jobs = new ArrayList<>();
        for (String[] d : DOCS) jobs.add(pool.submit(() -> get(BASE + d[1] + d[2])));
        SharedPreferences.Editor ed = prefs(c).edit();
        int ok = 0;
        for (int i = 0; i < DOCS.length; i++) {
            try {
                String body = jobs.get(i).get(25, TimeUnit.SECONDS);
                if (body != null && new JSONObject(body).has("fields")) {
                    ed.putString("doc_" + DOCS[i][0], body);
                    ok++;
                }
            } catch (Exception ignored) {
            }
        }
        pool.shutdownNow();
        long now = System.currentTimeMillis();
        ed.putLong("tried", now);
        if (ok > 0) ed.putLong("fetched", now);
        ed.putBoolean("offline", ok == 0);
        ed.apply();
        return ok;
    }

    private static String get(String url) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(url).openConnection();
        h.setConnectTimeout(10000);
        h.setReadTimeout(15000);
        h.setRequestProperty("Accept", "application/json");
        try {
            if (h.getResponseCode() != 200) return null;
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
