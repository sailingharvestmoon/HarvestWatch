package com.sailingharvestmoon.harvestwatch;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Typeface;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

/**
 * The next 24 hours of wind from one model, as the iPhone widget draws it: a bar per hour
 * coloured as the app's forecast table, a tick for the gust, the direction and speed every
 * 3 hours, the night shaded, a bolt for thunderstorms and a blue line under rainy hours.
 */
final class WindChart {
    // PredictWind-style wind colours by knots (as the app's table)
    private static final int[][] BANDS = {{0, 0xFF7FB8EA}, {5, 0xFF5AA7E6}, {8, 0xFF3FBF9A}, {11, 0xFF7DD35A},
            {14, 0xFFD8E04A}, {17, 0xFFF2B33A}, {21, 0xFFEE7D32}, {25, 0xFFE0482E}, {30, 0xFFB8233D}, {35, 0xFF8A1F5A}};

    static int bandColor(double kn) {
        int c = BANDS[0][1];
        for (int[] b : BANDS) if (kn >= b[0]) c = b[1];
        return c;
    }

    static final class Colors {
        int ink, muted, grid, night, accent;
    }

    /** The model the briefing used, if it ran; else ECMWF; else any that ran. */
    static String pickModel(JSONObject fc, String prefer) {
        JSONObject models = fc == null ? null : fc.optJSONObject("models");
        if (models == null) return null;
        if (ok(models, prefer)) return prefer;
        if (ok(models, "ecmwf")) return "ecmwf";
        JSONArray names = models.names();
        for (int i = 0; names != null && i < names.length(); i++)
            if (ok(models, names.optString(i))) return names.optString(i);
        return null;
    }

    private static boolean ok(JSONObject models, String id) {
        JSONObject m = id == null ? null : models.optJSONObject(id);
        return m != null && m.optBoolean("ok") && m.optJSONObject("h") != null;
    }

    /** Whether the model gives any gust in the chart's 24 hours (AIFS gives none). */
    static boolean hasGusts(JSONObject fc, String model) {
        try {
            JSONArray wg = fc.optJSONObject("models").optJSONObject(model).optJSONObject("h").optJSONArray("wind_gusts_10m");
            int i0 = firstHour(fc);
            for (int k = 0; wg != null && i0 >= 0 && k < 24 && i0 + k < wg.length(); k++) if (!wg.isNull(i0 + k)) return true;
        } catch (Exception ignored) {
        }
        return false;
    }

    /** Index of the first forecast hour at or after now (the table's times are local, without a zone). */
    static int firstHour(JSONObject fc) {
        JSONArray t = fc.optJSONArray("time");
        if (t == null) return -1;
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH':00'", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        String nowLocal = f.format(new Date(System.currentTimeMillis() + fc.optLong("off") * 1000L));
        for (int i = 0; i < t.length(); i++) if (t.optString(i).compareTo(nowLocal) >= 0) return i;
        return -1;
    }

    static Bitmap draw(JSONObject fc, String model, int w, int h, float dp, Colors col) {
        if (fc == null || model == null || w < 50 || h < 30) return null;
        JSONObject hr = fc.optJSONObject("models").optJSONObject(model).optJSONObject("h");
        JSONArray time = fc.optJSONArray("time");
        JSONArray ws = hr.optJSONArray("wind_speed_10m"), wg = hr.optJSONArray("wind_gusts_10m"),
                wd = hr.optJSONArray("wind_direction_10m"), code = hr.optJSONArray("weather_code"),
                rain = hr.optJSONArray("precipitation"), day = hr.optJSONArray("is_day");
        int i0 = firstHour(fc);
        if (ws == null || i0 < 0) return null;
        int n = Math.min(24, time.length() - i0);
        if (n < 2) return null;

        Bitmap bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Canvas cv = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        Paint txt = new Paint(Paint.ANTI_ALIAS_FLAG);
        txt.setTextAlign(Paint.Align.CENTER);
        txt.setTextSize(9.5f * dp);

        float top = 24 * dp;              // arrows and speeds above the bars
        final float speedY = top - 2 * dp;
        boolean storms = false;
        for (int k = 0; k < n && code != null; k++) if (val(code, i0 + k) >= 95) storms = true;
        float boltY = top + 9 * dp;       // a row of its own for the storm marks, under the speeds
        if (storms) top += 12 * dp;
        float bottom = h - 12 * dp;       // hour labels below
        float barArea = bottom - top;
        float slot = (float) w / n;

        double max = 20;
        for (int k = 0; k < n; k++) {      // a model without gusts (AIFS) has nulls: leave them out, or the scale is NaN
            double s = val(ws, i0 + k), g = val(wg, i0 + k);
            if (!Double.isNaN(s)) max = Math.max(max, s);
            if (!Double.isNaN(g)) max = Math.max(max, g);
        }
        max = Math.ceil(max / 5) * 5;

        // night
        p.setColor(col.night);
        for (int k = 0; k < n; k++)
            if (day != null && !day.isNull(i0 + k) && day.optInt(i0 + k, 1) == 0)
                cv.drawRect(k * slot, 0, (k + 1) * slot, bottom, p);

        // grid every 10 kn, labelled at the left
        p.setColor(col.grid);
        p.setStrokeWidth(Math.max(1, dp * 0.75f));
        Paint gl = new Paint(txt);
        gl.setTextAlign(Paint.Align.LEFT);
        gl.setTextSize(8 * dp);
        gl.setColor(col.muted);
        for (int kn = 10; kn < max; kn += 10) {
            float y = (float) (bottom - kn / max * barArea);
            cv.drawLine(0, y, w, y, p);
        }

        float gap = Math.max(1, slot * 0.14f);
        Paint tick = new Paint(Paint.ANTI_ALIAS_FLAG);
        tick.setColor(col.ink);
        tick.setStrokeWidth(Math.max(1.5f, 1.6f * dp));
        Paint rainP = new Paint(Paint.ANTI_ALIAS_FLAG);
        rainP.setColor(0xFF3A8EE6);
        rainP.setStrokeWidth(2.5f * dp);
        for (int k = 0; k < n; k++) {
            double s = val(ws, i0 + k), g = val(wg, i0 + k);
            float x0 = k * slot + gap / 2, x1 = (k + 1) * slot - gap / 2;
            if (!Double.isNaN(s)) {
                p.setColor(bandColor(s));
                cv.drawRect(x0, (float) (bottom - s / max * barArea), x1, bottom, p);
            }
            if (val(rain, i0 + k) >= 0.3) cv.drawLine(x0, bottom - 1.25f * dp, x1, bottom - 1.25f * dp, rainP);
            if (val(code, i0 + k) >= 95) {
                Paint bolt = new Paint(txt);
                bolt.setColor(0xFFE2A63C);
                bolt.setTypeface(Typeface.DEFAULT_BOLD);
                cv.drawText("\u03df", (x0 + x1) / 2, boltY, bolt);   // the storm mark
            }
        }
        // the gusts: one continuous line through the hours, broken only where a model has no value
        tick.setStyle(Paint.Style.STROKE);
        tick.setStrokeJoin(Paint.Join.ROUND);
        tick.setStrokeCap(Paint.Cap.ROUND);
        Path gust = new Path();
        boolean pen = false;
        for (int k = 0; k < n; k++) {
            double g = val(wg, i0 + k), s = val(ws, i0 + k);
            if (Double.isNaN(g)) { pen = false; continue; }
            float x = (k + 0.5f) * slot, y = (float) (bottom - Math.max(g, Double.isNaN(s) ? g : s) / max * barArea);
            if (pen) gust.lineTo(x, y); else gust.moveTo(x, y);
            pen = true;
        }
        cv.drawPath(gust, tick);
        // the grid's labels on top of the bars
        for (int kn = 10; kn < max; kn += 10) {
            float y = (float) (bottom - kn / max * barArea);
            cv.drawText(String.valueOf(kn), 1, y - 1.5f * dp, gl);
        }

        // every 3 hours: the direction, the speed, the hour
        txt.setColor(col.ink);
        Paint lab = new Paint(txt);
        lab.setColor(col.muted);
        lab.setTextSize(8.5f * dp);
        int step = slot * 3 >= 22 * dp ? 3 : 6;
        for (int k = 0; k < n; k++) {
            String t = time.optString(i0 + k);
            int hour = parseHour(t);
            if (hour < 0 || hour % step != 0) continue;
            float cx = (k + 0.5f) * slot;
            double d = val(wd, i0 + k), s = val(ws, i0 + k);
            if (!Double.isNaN(d)) arrow(cv, cx, 6.5f * dp, 5.5f * dp, (float) d, col.ink);
            if (!Double.isNaN(s)) {
                txt.setTypeface(Typeface.DEFAULT_BOLD);
                cv.drawText(String.valueOf(Math.round(s)), cx, speedY, txt);
            }
            String label = hour == 0 ? dayName(t) : hour == 12 ? "12p" : hour > 12 ? (hour - 12) + "p" : hour + "a";
            cv.drawText(label, cx, h - 2 * dp, lab);
        }
        return bmp;
    }

    /** An arrow pointing the way the wind blows (it comes FROM fromDeg). */
    private static void arrow(Canvas cv, float cx, float cy, float r, float fromDeg, int color) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(color);
        p.setStyle(Paint.Style.FILL);
        Path a = new Path();
        a.moveTo(0, -r);                 // tip
        a.lineTo(r * 0.7f, r * 0.2f);
        a.lineTo(r * 0.22f, r * 0.05f);
        a.lineTo(r * 0.22f, r);
        a.lineTo(-r * 0.22f, r);
        a.lineTo(-r * 0.22f, r * 0.05f);
        a.lineTo(-r * 0.7f, r * 0.2f);
        a.close();
        cv.save();
        cv.translate(cx, cy);
        cv.rotate(fromDeg + 180);
        cv.drawPath(a, p);
        cv.restore();
    }

    private static double val(JSONArray a, int i) {
        if (a == null || i < 0 || i >= a.length() || a.isNull(i)) return Double.NaN;
        return a.optDouble(i, Double.NaN);
    }

    private static int parseHour(String t) {
        try {
            return Integer.parseInt(t.substring(11, 13));
        } catch (Exception e) {
            return -1;
        }
    }

    private static String dayName(String t) {
        try {
            SimpleDateFormat in = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
            in.setTimeZone(TimeZone.getTimeZone("UTC"));
            SimpleDateFormat out = new SimpleDateFormat("EEE", Locale.US);
            out.setTimeZone(TimeZone.getTimeZone("UTC"));
            return out.format(in.parse(t.substring(0, 10)));
        } catch (Exception e) {
            return "";
        }
    }
}
