package com.sailingharvestmoon.harvestwatch;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.text.style.StyleSpan;
import android.util.SizeF;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;

/**
 * The Harvest Watch forecast widget. Shows, as the widget's size allows:
 * the forecast place and when the forecast was made; any forecast warning; "Now" at the
 * boat; the next 24 h of wind; then the Daily Briefing (today, tonight, tomorrow), the NWS
 * marine forecast for the boat's zone, seas and pressure, the next days, tides and sun,
 * and whether the models agree.
 */
public class ForecastWidget extends AppWidgetProvider {
    static final String ACTION_REFRESH = "com.sailingharvestmoon.harvestwatch.REFRESH";
    private static final int[] SECTIONS = {R.id.s1, R.id.s2, R.id.s3, R.id.s4, R.id.s5, R.id.s6, R.id.s7};
    private static volatile boolean updating;

    @Override
    public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        refresh(c, goAsync());
    }

    @Override
    public void onAppWidgetOptionsChanged(Context c, AppWidgetManager m, int id, Bundle opts) {
        draw(c, m, id);        // resized: lay it out again from the copy on the phone
    }

    @Override
    public void onReceive(Context c, Intent intent) {
        if (ACTION_REFRESH.equals(intent.getAction())) refresh(c, goAsync());
        else super.onReceive(c, intent);
    }

    /** Fetch in the background, then draw every widget. */
    static void refresh(Context context, PendingResult pending) {
        Context c = context.getApplicationContext();
        updating = true;
        drawAll(c);
        new Thread(() -> {
            try {
                Store.fetchAll(c);
            } finally {
                updating = false;
                try {
                    drawAll(c);
                } finally {
                    if (pending != null) pending.finish();
                }
            }
        }).start();
    }

    static void drawAll(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        for (int id : m.getAppWidgetIds(new ComponentName(c, ForecastWidget.class))) {
            try {
                draw(c, m, id);
            } catch (Exception ignored) {
            }
        }
    }

    // ═══ drawing ══════════════════════════════════════════════════════

    static void draw(Context c, AppWidgetManager m, int id) {
        int[] size = sizeDp(m, id);
        m.updateAppWidget(id, build(c, size[0], size[1]));
    }

    /** The widget's views for a widget of wDp x hDp (also used by the app's preview). */
    static RemoteViews build(Context c, int wDp, int hDp) {
        float dp = c.getResources().getDisplayMetrics().density;
        float fs = c.getResources().getConfiguration().fontScale;

        RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget);
        WindChart.Colors col = new WindChart.Colors();
        col.ink = c.getColor(R.color.w_ink);
        col.muted = c.getColor(R.color.w_muted);
        col.grid = c.getColor(R.color.w_grid);
        col.night = c.getColor(R.color.w_night);
        col.accent = c.getColor(R.color.w_accent);
        int warn = c.getColor(R.color.w_warn);

        JSONObject now = Store.fields(c, "now");
        JSONObject brief = Store.json(Store.fields(c, "brief"), "data");
        JSONObject marine = Store.json(Store.fields(c, "marine"), "data");
        JSONObject fc = Store.json(Store.fields(c, "fc"), "data");
        JSONObject alerts = Store.json(Store.fields(c, "state"), "fcAlert");

        v.setOnClickPendingIntent(R.id.refresh, refreshIntent(c));
        v.setOnClickPendingIntent(R.id.root, open(c, "weather", 1));
        v.setOnClickPendingIntent(R.id.header, open(c, "weather", 2));

        // ── header: the forecast place, the model and when it was made ──
        String place = brief != null ? brief.optString("place", null) : null;
        if (empty(place) && fc != null) place = fc.optString("place", null);
        if (empty(place) && now != null) place = Store.str(now, "city");
        v.setTextViewText(R.id.place, empty(place) ? "Harvest Watch" : place);

        String modelId = WindChart.pickModel(fc, brief != null ? brief.optString("model", null) : null);
        long fcAt = fc != null ? fc.optLong("at") : 0;
        StringBuilder upd = new StringBuilder();
        if (updating) upd.append("updating…");
        else {
            if (Store.offline(c)) upd.append("offline · ");
            if (modelId != null) upd.append(modelId.toUpperCase(Locale.US)).append(' ');
            if (fcAt > 0) upd.append(android.text.format.DateFormat.getTimeFormat(c).format(new Date(fcAt)).toLowerCase(Locale.US));
        }
        v.setTextViewText(R.id.updated, upd.toString().trim());
        boolean stale = fcAt > 0 && System.currentTimeMillis() - fcAt > 3 * 3600_000L;
        v.setTextColor(R.id.updated, stale || Store.offline(c) ? warn : col.muted);

        if (!Store.hasAny(c)) {
            v.setTextViewText(R.id.now, updating ? "Loading the forecast…" : "No forecast yet. Tap ↻ (needs a connection).");
            return v;
        }

        // ── the fixed parts: warning, now, chart ──
        float lh = 15.5f * fs;                       // one line of 12 sp text, in dp
        float cpl = Math.max(12, (wDp - 22) / (6.1f * fs));   // characters per line
        float avail = hDp - 16 - 24;

        String alert = warnings(alerts, fc);
        if (alert != null && avail > lh * 3) {
            v.setViewVisibility(R.id.alert, View.VISIBLE);
            v.setTextViewText(R.id.alert, alert);
            v.setOnClickPendingIntent(R.id.alert, open(c, "graphs", 3));
            avail -= Math.min(2, lines(alert, cpl)) * lh;
        }

        CharSequence nowLine = nowLine(now, col);
        if (nowLine != null) {
            v.setTextViewText(R.id.now, nowLine);
            v.setOnClickPendingIntent(R.id.now, open(c, "weather", 4));
            avail -= lh;
        } else v.setViewVisibility(R.id.now, View.GONE);

        if (avail >= 74) {
            Bitmap chart = WindChart.draw(fc, modelId, Math.round((wDp - 20) * dp), Math.round(76 * dp), dp, col);
            if (chart != null) {
                v.setViewVisibility(R.id.chart, View.VISIBLE);
                v.setImageViewBitmap(R.id.chart, chart);
                v.setOnClickPendingIntent(R.id.chart, open(c, "graphs", 5));
                avail -= 78;
            }
        }

        // ── the sections, in order, as many as fit ──
        Map<String, String> sec = briefSections(brief);
        List<Object[]> parts = new ArrayList<>();      // {text, view to open}
        addPart(parts, para(col, sec, "Today", "Tonight"), "brief");
        addPart(parts, para(col, sec, "Tomorrow"), "brief");
        addPart(parts, marineText(marine, col), "marine");
        addPart(parts, para(col, sec, "Seas", "Pressure"), "graphs");
        addPart(parts, para(col, sec, "Next days"), "brief");
        addPart(parts, tidesSun(now, col), "weather");
        addPart(parts, para(col, sec, "Other models"), "graphs");

        int shown = 0;
        for (Object[] part : parts) {
            if (shown >= SECTIONS.length) break;
            CharSequence text = (CharSequence) part[0];
            int need = lines(text.toString(), cpl);
            int vid = SECTIONS[shown];
            if (4 + need * lh <= avail) {
                show(c, v, vid, text, need + 1, (String) part[1], 10 + shown);
                avail -= 4 + need * lh;
                shown++;
            } else {
                int fit = (int) ((avail - 4) / lh);
                if (fit >= 2) {
                    show(c, v, vid, text, fit, (String) part[1], 10 + shown);
                    shown++;
                }
                break;
            }
        }
        return v;
    }

    private static void show(Context c, RemoteViews v, int vid, CharSequence text, int maxLines, String view, int req) {
        v.setViewVisibility(vid, View.VISIBLE);
        v.setTextViewText(vid, text);
        v.setInt(vid, "setMaxLines", maxLines);
        v.setOnClickPendingIntent(vid, open(c, view, req));
    }

    private static void addPart(List<Object[]> parts, CharSequence text, String view) {
        if (text != null && text.length() > 0) parts.add(new Object[]{text, view});
    }

    /** The widget's size in dp: {width, height}, as laid out in portrait. */
    private static int[] sizeDp(AppWidgetManager m, int id) {
        Bundle o = m.getAppWidgetOptions(id);
        int w = 0, h = 0;
        if (Build.VERSION.SDK_INT >= 31) {
            ArrayList<SizeF> sizes = o.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES);
            if (sizes != null && !sizes.isEmpty()) {
                float minW = Float.MAX_VALUE, maxH = 0;
                for (SizeF s : sizes) {
                    minW = Math.min(minW, s.getWidth());
                    maxH = Math.max(maxH, s.getHeight());
                }
                w = Math.round(minW);
                h = Math.round(maxH);
            }
        }
        if (w <= 0) w = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH);
        if (h <= 0) h = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT);
        if (w <= 0) w = 300;
        if (h <= 0) h = 200;
        return new int[]{w, h};
    }

    private static int lines(String s, float cpl) {
        int n = 0;
        for (String par : s.split("\n")) n += Math.max(1, (int) Math.ceil(par.length() / cpl));
        return n;
    }

    // ═══ the content ══════════════════════════════════════════════════

    /** "Now  E 25kt · 80° · Overcast · 1018 hPa falling" (at the boat, from the 30-min summary). */
    private static CharSequence nowLine(JSONObject now, WindChart.Colors col) {
        if (now == null) return null;
        List<String> bits = new ArrayList<>();
        String wind = Store.str(now, "nowWind"), temp = Store.str(now, "nowTemp"), sky = Store.str(now, "nowSky");
        double mb = Store.num(now, "pressureMb");
        String trend = Store.str(now, "pressureTrend");
        if (!empty(wind)) bits.add(wind.replaceAll("(\\d)kt", "$1 kn"));
        if (!empty(temp)) bits.add(temp + "°");
        if (!empty(sky)) bits.add(sky);
        if (!Double.isNaN(mb)) {
            String arrow = "rising".equals(trend) ? " ↑" : "falling".equals(trend) ? " ↓" : "steady".equals(trend) ? " →" : "";
            bits.add(Math.round(mb) + " hPa" + arrow);
        }
        if (bits.isEmpty()) return null;
        SpannableStringBuilder sb = new SpannableStringBuilder();
        head(sb, "Now ", col.muted);
        sb.append(String.join(" · ", bits));
        return sb;
    }

    /** The briefing's sections by heading, without the "(Monday)" part: Today -> "ESE 20–22 kn ...". */
    private static Map<String, String> briefSections(JSONObject brief) {
        Map<String, String> m = new LinkedHashMap<>();
        JSONArray s = brief == null ? null : brief.optJSONArray("sections");
        for (int i = 0; s != null && i < s.length(); i++) {
            JSONObject x = s.optJSONObject(i);
            if (x == null) continue;
            String h = x.optString("h");
            m.put(h.split(" \\(")[0], x.optString("t"));
            m.put("label:" + h.split(" \\(")[0], h);
        }
        return m;
    }

    /** One line per heading, the heading in bold. */
    private static CharSequence para(WindChart.Colors col, Map<String, String> sec, String... heads) {
        SpannableStringBuilder sb = new SpannableStringBuilder();
        for (String h : heads) {
            String t = sec.get(h);
            if (empty(t)) continue;
            if (sb.length() > 0) sb.append('\n');
            String label = sec.get("label:" + h);
            head(sb, (label != null ? label : h) + "  ", col.ink);
            int start = sb.length();
            sb.append(t);
            if ("Other models".equals(h)) sb.setSpan(new ForegroundColorSpan(col.muted), start, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        return sb;
    }

    /** The NWS marine forecast for the boat's zone: the first two periods. */
    private static CharSequence marineText(JSONObject marine, WindChart.Colors col) {
        JSONArray zones = marine == null ? null : marine.optJSONArray("zones");
        JSONObject z = zones != null && zones.length() > 0 ? zones.optJSONObject(0) : null;
        JSONArray per = z == null ? null : z.optJSONArray("periods");
        if (per == null || per.length() == 0) return null;
        SpannableStringBuilder sb = new SpannableStringBuilder();
        head(sb, "Marine · " + z.optString("name", z.optString("id")), col.accent);
        for (int i = 0; i < Math.min(2, per.length()); i++) {
            JSONObject p = per.optJSONObject(i);
            if (p == null) continue;
            sb.append('\n');
            head(sb, titleCase(p.optString("name")) + "  ", col.ink);
            sb.append(p.optString("text"));
        }
        return sb;
    }

    /** "Tides  low 7:26pm 0.3ft · HIGH 12:58am 2ft  ·  Sun 6:42am–5:17pm" */
    private static CharSequence tidesSun(JSONObject now, WindChart.Colors col) {
        if (now == null) return null;
        SpannableStringBuilder sb = new SpannableStringBuilder();
        String tides = Store.str(now, "tides");
        if (!empty(tides)) {
            String[] t = tides.split(" / ");
            head(sb, "Tides  ", col.ink);
            sb.append(t[0]);
            if (t.length > 1) sb.append(" · ").append(t[1]);
        }
        String rise = Store.str(now, "sunrise"), set = Store.str(now, "sunset");
        if (!empty(rise) && !empty(set)) {
            if (sb.length() > 0) sb.append('\n');
            head(sb, "Sun  ", col.ink);
            sb.append(rise).append(" – ").append(set);
            String moon = Store.str(now, "moon");
            if (!empty(moon)) sb.append("  ·  Moon ").append(moon.toLowerCase(Locale.US));
        }
        return sb;
    }

    /**
     * Forecast warnings the weather worker found this hour (weather/<vessel>-wxstate fcAlert:
     * {kind: {start, peak, seen}}). Only ones still in the latest forecast are shown.
     */
    private static String warnings(JSONObject alerts, JSONObject fc) {
        if (alerts == null) return null;
        long now = System.currentTimeMillis();
        String tz = fc != null ? fc.optString("tzName", null) : null;
        SimpleDateFormat f = new SimpleDateFormat("EEE h a", Locale.US);
        if (!empty(tz)) f.setTimeZone(TimeZone.getTimeZone(tz));
        List<String> out = new ArrayList<>();
        for (String kind : new String[]{"wind", "gust", "thunder", "press"}) {
            JSONObject a = alerts.optJSONObject(kind);
            if (a == null || now - a.optLong("seen") > 2 * 3600_000L) continue;
            long start = a.optLong("start");
            String when = start <= now ? "now" : "from " + f.format(new Date(start));
            int peak = a.optInt("peak");
            switch (kind) {
                case "wind": out.add("Wind to " + peak + " kn " + when); break;
                case "gust": out.add("Gusts to " + peak + " kn " + when); break;
                case "thunder": out.add("Thunderstorms " + when); break;
                default: out.add("Pressure falling " + peak + " hPa in 3 h " + when);
            }
        }
        return out.isEmpty() ? null : "⚠ " + String.join(" · ", out);
    }

    // ═══ helpers ══════════════════════════════════════════════════════

    private static void head(SpannableStringBuilder sb, String text, int color) {
        int s = sb.length();
        sb.append(text);
        sb.setSpan(new StyleSpan(android.graphics.Typeface.BOLD), s, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        sb.setSpan(new ForegroundColorSpan(color), s, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }

    private static String titleCase(String s) {
        if (empty(s)) return "";
        String l = s.toLowerCase(Locale.US);
        return Character.toUpperCase(l.charAt(0)) + l.substring(1);
    }

    private static boolean empty(String s) {
        return s == null || s.isEmpty() || "null".equals(s);
    }

    private static PendingIntent open(Context c, String view, int req) {
        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(Store.APP_URL + "#" + view));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(c, req, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static PendingIntent refreshIntent(Context c) {
        Intent i = new Intent(c, ForecastWidget.class).setAction(ACTION_REFRESH);
        return PendingIntent.getBroadcast(c, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
