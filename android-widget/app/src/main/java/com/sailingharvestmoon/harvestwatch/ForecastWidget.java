package com.sailingharvestmoon.harvestwatch;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.text.style.RelativeSizeSpan;
import android.text.style.StyleSpan;
import android.util.SizeF;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;

/**
 * The Harvest Watch forecast widget: three pages, chosen by the tabs at the bottom.
 * Now: warnings, the Bahamas Met advisory, conditions now, 24 h of wind, today and tonight,
 * the next five days. Days: a line per day from the Bahamas Met forecast, ★ where the
 * models disagree. Sea: the Bahamas Met and NWS marine forecasts, seas, pressure, tides
 * (the nearest station and Nassau), sun and moon.
 */
public class ForecastWidget extends AppWidgetProvider {
    static final String ACTION_REFRESH = "com.sailingharvestmoon.harvestwatch.REFRESH";
    static final String ACTION_PAGE = "com.sailingharvestmoon.harvestwatch.PAGE";
    private static final int[] TABS = {R.id.tab0, R.id.tab1, R.id.tab2};
    private static final int[] PAGES = {R.id.page_now, R.id.page_days, R.id.page_sea};
    private static final int[] BANDS = {0, 5, 8, 11, 14, 17, 21, 25, 30, 35};
    private static final int[] BAND_BG = {R.drawable.band0, R.drawable.band1, R.drawable.band2, R.drawable.band3, R.drawable.band4,
            R.drawable.band5, R.drawable.band6, R.drawable.band7, R.drawable.band8, R.drawable.band9};
    private static volatile boolean updating;

    @Override
    public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        refresh(c, goAsync(), false);
    }

    @Override
    public void onAppWidgetOptionsChanged(Context c, AppWidgetManager m, int id, Bundle opts) {
        draw(c, m, id);        // resized: lay it out again from the copy on the phone
    }

    @Override
    public void onReceive(Context c, Intent intent) {
        if (ACTION_REFRESH.equals(intent.getAction())) refresh(c, goAsync(), true);
        else if (ACTION_PAGE.equals(intent.getAction())) {
            int id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0);
            Store.setPage(c, id, intent.getIntExtra("page", 0));
            draw(c, AppWidgetManager.getInstance(c), id);
        } else super.onReceive(c, intent);
    }

    /** Fetch in the background, then draw every widget. */
    static void refresh(Context context, PendingResult pending, boolean byHand) {
        Context c = context.getApplicationContext();
        updating = true;
        drawAll(c);
        new Thread(() -> {
            try {
                Store.fetchAll(c, byHand);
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

    static void draw(Context c, AppWidgetManager m, int id) {
        int[] size = sizeDp(m, id);
        m.updateAppWidget(id, build(c, id, size[0], Store.page(c, id)));
    }

    // ═══ building it ══════════════════════════════════════════════════

    private static final class Ctx {
        Context c;
        float dp;
        int ink, muted, accent, rain, star;
        Forecast f;
        JSONObject now;
        String tz;
    }

    /** The widget's views, wDp wide, showing one page (also used by the app's preview). */
    static RemoteViews build(Context c, int widgetId, int wDp, int page) {
        Ctx x = new Ctx();
        x.c = c;
        x.dp = c.getResources().getDisplayMetrics().density;
        x.ink = c.getColor(R.color.w_ink);
        x.muted = c.getColor(R.color.w_muted);
        x.accent = c.getColor(R.color.w_accent);
        x.rain = c.getColor(R.color.w_rain);
        x.star = c.getColor(R.color.w_star);
        RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget);

        JSONObject fc = Store.json(Store.fields(c, "fc"), "data");
        JSONObject brief = Store.json(Store.fields(c, "brief"), "data");
        x.now = Store.fields(c, "now");
        x.tz = fc != null ? fc.optString("tzName", "America/Nassau") : "America/Nassau";
        x.f = new Forecast(x.now, brief, Store.json(Store.fields(c, "marine"), "data"), fc,
                Store.json(Store.fields(c, "state"), "fcAlert"), Store.json(Store.fields(c, "bah"), "data"), Store.raw(c, "nassau"));

        v.setOnClickPendingIntent(R.id.refresh, refreshIntent(c));
        v.setOnClickPendingIntent(R.id.root, open(c, "weather", 1));
        v.setOnClickPendingIntent(R.id.header, open(c, "weather", 2));

        // header
        String place = brief != null ? brief.optString("place", null) : null;
        if (empty(place) && fc != null) place = fc.optString("place", null);
        if (empty(place) && x.now != null) place = Store.str(x.now, "city");
        v.setTextViewText(R.id.place, empty(place) ? "Harvest Watch" : place);
        long fcAt = fc != null ? fc.optLong("at") : 0;
        String upd = updating ? "updating…" : (Store.offline(c) ? "offline · " : "")
                + (fcAt > 0 ? "updated " + android.text.format.DateFormat.getTimeFormat(c).format(new Date(fcAt)).toLowerCase(Locale.US) : "");
        v.setTextViewText(R.id.updated, upd);
        boolean stale = fcAt > 0 && System.currentTimeMillis() - fcAt > 3 * 3600_000L;
        v.setTextColor(R.id.updated, stale || Store.offline(c) ? c.getColor(R.color.w_warn) : x.muted);

        // a newer build on GitHub
        if (Store.latestBuild(c) > versionCode(c)) {
            v.setViewVisibility(R.id.banner, View.VISIBLE);
            v.setTextViewText(R.id.banner, "⬆️  Update available · tap to install");
            v.setOnClickPendingIntent(R.id.banner, PendingIntent.getActivity(c, 7,
                    new Intent(Intent.ACTION_VIEW, Uri.parse(Store.APK_URL)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        }

        // tabs
        for (int i = 0; i < 3; i++) {
            v.setViewVisibility(PAGES[i], i == page ? View.VISIBLE : View.GONE);
            v.setInt(TABS[i], "setBackgroundResource", i == page ? R.drawable.tab_on : R.drawable.tab_off);
            v.setTextColor(TABS[i], i == page ? 0xFFFFFFFF : x.muted);
            Intent t = new Intent(c, ForecastWidget.class).setAction(ACTION_PAGE)
                    .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId).putExtra("page", i)
                    .setData(Uri.parse("harvestwatch://page/" + widgetId + "/" + i));
            v.setOnClickPendingIntent(TABS[i], PendingIntent.getBroadcast(c, 100 + widgetId * 3 + i, t,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        }

        if (!Store.hasAny(c)) {
            v.setViewVisibility(PAGES[page], View.GONE);
            v.setViewVisibility(R.id.status, View.VISIBLE);
            v.setTextViewText(R.id.status, updating ? "Loading the forecast…" : "No forecast yet. Tap ↻ (needs a connection).");
            return v;
        }
        try {
            if (page == 1) pageDays(x, v);
            else if (page == 2) pageSea(x, v);
            else pageNow(x, v, fc, brief, wDp);
        } catch (Exception e) {
            v.setViewVisibility(R.id.status, View.VISIBLE);
            v.setTextViewText(R.id.status, "Couldn't show this page: " + e);
        }
        return v;
    }

    // ── Now ──────────────────────────────────────────────────────────

    private static void pageNow(Ctx x, RemoteViews v, JSONObject fc, JSONObject brief, int wDp) {
        Context c = x.c;
        String alert = warnings(x.f.alerts, x.tz);
        if (alert != null) {
            v.setViewVisibility(R.id.alert, View.VISIBLE);
            v.setTextViewText(R.id.alert, alert);
            v.setOnClickPendingIntent(R.id.alert, open(c, "graphs", 3));
        }
        Forecast.Marine bm = x.f.bahMarine();
        String adv = bm == null ? null : Forecast.advShort(bm.adv);
        if (adv != null) {
            v.setViewVisibility(R.id.adv, View.VISIBLE);
            v.setTextViewText(R.id.adv, "🚩 " + adv);
            v.setOnClickPendingIntent(R.id.adv, open(c, "marine", 4));
        }

        // conditions now, at the boat
        v.removeAllViews(R.id.now_chips);
        JSONObject n = x.now;
        if (n != null) {
            String wind = Store.str(n, "nowWind"), temp = Store.str(n, "nowTemp"), sky = Store.str(n, "nowSky"), trend = Store.str(n, "pressureTrend");
            double mb = Store.num(n, "pressureMb");
            if (!empty(wind)) chip(x, v, R.id.now_chips, bold("💨 ", wind.replaceAll("(\\d)kt", "$1 kn")));
            if (!empty(temp)) chip(x, v, R.id.now_chips, "🌡️ " + temp + "°");
            if (!empty(sky)) chip(x, v, R.id.now_chips, Forecast.wxEmoji(sky, isNight(n), 0) + " " + sky);
            if (!Double.isNaN(mb)) chip(x, v, R.id.now_chips, ("rising".equals(trend) ? "📈 " : "falling".equals(trend) ? "📉 " : "➡️ ") + Math.round(mb));
            v.setOnClickPendingIntent(R.id.now_chips, open(c, "weather", 5));
        }

        // 24 h of wind (the briefing's model)
        WindChart.Colors col = new WindChart.Colors();
        col.ink = x.ink;
        col.muted = x.muted;
        col.grid = c.getColor(R.color.w_grid);
        col.night = c.getColor(R.color.w_night);
        col.accent = x.accent;
        String model = WindChart.pickModel(fc, brief != null ? brief.optString("model", null) : null);
        Bitmap chart = WindChart.draw(fc, model, Math.round((wDp - 22) * x.dp), Math.round(120 * x.dp), x.dp, col);
        if (chart != null) {
            v.setViewVisibility(R.id.chart, View.VISIBLE);
            v.setImageViewBitmap(R.id.chart, chart);
            v.setOnClickPendingIntent(R.id.chart, open(c, "graphs", 6));
            // say whose chart it is: the cards below are Bahamas Met's, the chart is one model's
            String briefModel = brief != null ? brief.optString("model", "") : "";
            v.setViewVisibility(R.id.chart_cap, View.VISIBLE);
            v.setTextViewText(R.id.chart_cap, "📈 Chart: " + model.toUpperCase(Locale.US) + " model"
                    + (model.equals(briefModel) ? ", ranked best by Validation" : "")
                    + (WindChart.hasGusts(fc, model) ? " · line = gusts" : " · gives no gusts"));
        }

        // today and tonight
        v.removeAllViews(R.id.pair);
        List<Forecast.Day> days = x.f.days;
        for (int i = 0; i < Math.min(2, days.size()); i++) {
            Forecast.Day d = days.get(i);
            RemoteViews card = new RemoteViews(c.getPackageName(), R.layout.w_card);
            card.setTextViewText(R.id.title, d.name);
            card.setTextViewText(R.id.emoji, d.emoji);
            if (d.w != null) {
                card.setImageViewBitmap(R.id.arrow, arrow(d.w.first, 18, x.ink, x.dp));
                SpannableStringBuilder big = new SpannableStringBuilder((d.w.fromModels ? "~" : "") + d.w.dir + " " + d.w.range());
                int s = big.length();
                big.append(" kn");
                big.setSpan(new RelativeSizeSpan(0.65f), s, big.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                big.setSpan(new ForegroundColorSpan(x.muted), s, big.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                card.setTextViewText(R.id.big, big);
            }
            List<String> s1 = new ArrayList<>();
            if (d.w != null && !d.w.gust.isEmpty()) s1.add(d.w.gust);
            if (!d.temp.isEmpty()) s1.add(d.temp);
            card.setTextViewText(R.id.s1, s1.isEmpty() ? " " : String.join(" · ", s1));
            card.setTextViewText(R.id.s2, d.rain != null ? "💧 " + d.rain.txt + (d.rain.thunder ? " · ⚡ storms" : "")
                    : d.note.isEmpty() ? (x.f.region != null ? "dry" : " ") : cap(d.note));
            card.setOnClickPendingIntent(R.id.card, open(c, "brief", 7 + i));
            v.addView(R.id.pair, card);
        }

        // the next five days
        v.removeAllViews(R.id.strip);
        int k = 0;
        for (int i = 2; i < days.size(); i++) {      // after the two cards above
            Forecast.Day d = days.get(i);
            if (d.night || k >= 5) continue;
            RemoteViews col5 = new RemoteViews(c.getPackageName(), R.layout.w_col);
            col5.setTextViewText(R.id.dn, x.f.split.containsKey(d.date) ? withStar(x, d.name) : d.name);
            col5.setTextViewText(R.id.emoji, d.emoji);
            if (d.w != null) {
                col5.setTextViewText(R.id.kn, (d.w.fromModels ? "~" : "") + d.w.first + " " + (d.w.under ? "<" : d.w.orLess ? "\u2264" : "") + d.w.hi);
                col5.setInt(R.id.kn, "setBackgroundResource", band(d.w.hi));
            } else col5.setViewVisibility(R.id.kn, View.GONE);
            col5.setOnClickPendingIntent(R.id.col, openDays(c, 20 + k));
            v.addView(R.id.strip, col5);
            k++;
        }
        v.setTextViewText(R.id.foot_now, (x.f.region != null ? "Cards and days: Bahamas Met forecast" : "Cards and days: the Daily Briefing")
                + (x.f.split.isEmpty() ? "" : " · ★ take a closer look (Days)"));
    }

    // ── Days ─────────────────────────────────────────────────────────

    private static void pageDays(Ctx x, RemoteViews v) {
        Context c = x.c;
        v.removeAllViews(R.id.page_days);
        String head;
        if (x.f.region != null) {
            SimpleDateFormat f = new SimpleDateFormat("EEE h:mm a", Locale.US);
            f.setTimeZone(TimeZone.getTimeZone("America/Nassau"));
            head = "📅 Bahamas Met · " + x.f.region + (x.f.bahIssued > 0 ? " · " + f.format(new Date(x.f.bahIssued)) : "");
        } else head = "📅 Daily Briefing";
        v.addView(R.id.page_days, sec(c, head));
        int i = 0;
        for (Forecast.Day d : x.f.days) {
            RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.w_day);
            r.setTextViewText(R.id.name, d.name);
            r.setTextViewText(R.id.emoji, d.emoji);
            if (d.w != null) {
                r.setImageViewBitmap(R.id.arrow, arrow(d.w.first, 15, x.ink, x.dp));
                r.setTextViewText(R.id.kn, (d.w.fromModels ? "~" : "") + d.w.dir + " " + d.w.range());
                r.setInt(R.id.kn, "setBackgroundResource", band(d.w.hi));
            } else r.setViewVisibility(R.id.kn, View.GONE);
            if (d.rain != null) r.setTextViewText(R.id.rain, "💧" + d.rain.txt);
            if (!d.night && x.f.split.containsKey(d.date)) r.setViewVisibility(R.id.star, View.VISIBLE);
            r.setTextViewText(R.id.temp, d.temp);
            List<String> note = new ArrayList<>();
            if (d.w != null && !d.w.gust.isEmpty() && x.f.region != null) note.add(d.w.gust);
            if (!d.note.isEmpty()) note.add(x.f.region != null ? d.note : cap(d.note));
            if (!note.isEmpty()) {
                r.setViewVisibility(R.id.note, View.VISIBLE);
                r.setTextViewText(R.id.note, String.join(" · ", note));
            }
            r.setOnClickPendingIntent(R.id.day, open(c, x.f.split.containsKey(d.date) ? "graphs" : "brief", 30 + i++));
            v.addView(R.id.page_days, r);
        }
        if (!x.f.split.isEmpty()) {
            SpannableStringBuilder sb = new SpannableStringBuilder();
            head(sb, "★ Take a closer look", x.muted);
            for (Map.Entry<String, List<String>> e : x.f.split.entrySet()) {
                sb.append('\n');
                head(sb, e.getKey().equals(x.f.today) ? "Today" : Forecast.weekday(e.getKey()), x.muted);
                sb.append(' ').append(String.join("; ", e.getValue()));
            }
            RemoteViews foot = new RemoteViews(c.getPackageName(), R.layout.w_foot);
            foot.setTextViewText(R.id.txt, sb);
            v.addView(R.id.page_days, foot);
        }
    }

    // ── Sea ──────────────────────────────────────────────────────────

    private static void pageSea(Ctx x, RemoteViews v) {
        Context c = x.c;
        int pg = R.id.page_sea;
        v.removeAllViews(pg);

        Forecast.Marine bm = x.f.bahMarine();
        if (bm != null) {
            v.addView(pg, sec(c, "🇧🇸 Bahamas Met marine · " + bm.name));
            String w = Forecast.marineWinds(bm.winds);
            if (w != null) {
                RemoteViews row = row(c);
                row.addView(R.id.row, name(c, "💨", 26));
                row.addView(R.id.row, text(c, w, 2));
                v.addView(pg, row);
            }
            List<String[]> seas = Forecast.seasChips(bm.seas);
            for (int i = 0; i < seas.size(); i += 2) {
                RemoteViews row = row(c);
                row.addView(R.id.row, name(c, i == 0 ? "🌊" : "", 26));
                for (int k = i; k < Math.min(i + 2, seas.size()); k++) row.addView(R.id.row, chipView(c, bold(seas.get(k)[0] + " ", seas.get(k)[1] + " ft")));
                v.addView(pg, row);
            }
        }

        String zone = x.f.nwsZone();
        if (zone != null) {
            v.addView(pg, sec(c, "🇺🇸 NWS · " + zone));
            for (Forecast.Period p : x.f.nwsPeriods(bm != null ? 2 : 4)) {
                RemoteViews row = row(c);
                row.addView(R.id.row, name(c, p.name, 62));
                if (p.dir != null) row.addView(R.id.row, kn(c, p.dir + " " + p.lo + "–" + p.hi, p.hi));
                if (p.waves != null) row.addView(R.id.row, chipView(c, "🌊 " + p.waves));
                if (!p.rest.isEmpty()) {
                    RemoteViews t = text(c, p.rest, 1);
                    t.setTextColor(R.id.txt, x.muted);
                    row.addView(R.id.row, t);
                }
                v.addView(pg, row);
            }
        }

        // seas here and pressure (the briefing)
        String seasHere = x.f.sec.get("Seas"), press = x.f.sec.get("Pressure");
        if (seasHere != null || press != null) {
            RemoteViews row = row(c);
            if (seasHere != null) row.addView(R.id.row, tile(c, "🌊 Seas here", seasHere.replace(" from the ", " ").replaceFirst(", ", " · ").replaceAll("\\.$", "")));
            if (press != null) row.addView(R.id.row, tile(c, (press.contains("falling") ? "📉" : press.contains("rising") ? "📈" : "➡️") + " Pressure",
                    press.replace(" hPa now, falling to ", " → ").replace(" hPa now, rising to ", " → ").replace(" hPa now, steady", " steady")
                            .replaceFirst(" by (\\w{3})\\w* ", " $1 ").replaceAll("\\.$", "")));
            v.addView(pg, row);
        }

        // tides
        String[] kept = Store.nearTides(c, x.now);      // the boat's document, or the last copy that had tides
        List<String[]> near = kept == null ? new ArrayList<>() : Forecast.tideEvents(kept[0], x.tz);
        if (near.isEmpty()) near = Forecast.nearTides(x.now == null ? null : Store.str(x.now, "tides"));
        List<String[]> nas = x.f.nassauTides(x.tz);
        if (!near.isEmpty() || !nas.isEmpty()) {
            v.addView(pg, new RemoteViews(c.getPackageName(), R.layout.w_divider));     // seas above, tides below
            v.addView(pg, sec(c, "🌗 Tides"));
            if (!near.isEmpty()) {
                String st = kept != null && !empty(kept[1]) ? kept[1] : Store.str(x.now, "tideStation");
                double nm = kept != null && !empty(kept[2]) ? Double.parseDouble(kept[2]) : Store.num(x.now, "tideStationNm");
                v.addView(pg, tideRow(x, empty(st) ? "Nearest" : st.replace(", west coast", " W").replace(", east coast", " E"),
                        "nearest" + (Double.isNaN(nm) ? "" : " · " + Math.round(nm) + " nm"), near));
            }
            if (!nas.isEmpty()) v.addView(pg, tideRow(x, "Nassau", "reference", nas));
        }

        // sun and moon
        if (x.now != null && !empty(Store.str(x.now, "sunrise"))) {
            RemoteViews row = row(c);
            row.addView(R.id.row, tile(c, "☀️ Sun", "↑ " + Store.str(x.now, "sunrise").replace("m", "") + "  ↓ " + Store.str(x.now, "sunset").replace("m", "")));
            String moon = Store.str(x.now, "moon");
            if (!empty(moon)) row.addView(R.id.row, tile(c, moonEmoji(moon) + " Moon", moon));
            v.addView(pg, row);
        }
        v.setOnClickPendingIntent(pg, open(c, "marine", 40));
    }

    private static RemoteViews tideRow(Ctx x, String who, String sub, List<String[]> list) {
        RemoteViews r = new RemoteViews(x.c.getPackageName(), R.layout.w_tide);
        SpannableStringBuilder w = new SpannableStringBuilder(who);
        w.setSpan(new StyleSpan(android.graphics.Typeface.BOLD), 0, w.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        w.append('\n');
        int s = w.length();
        w.append(sub);
        w.setSpan(new ForegroundColorSpan(x.muted), s, w.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        w.setSpan(new RelativeSizeSpan(0.88f), s, w.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        r.setTextViewText(R.id.who, w);
        int[] cells = {R.id.t0, R.id.t1, R.id.t2};
        for (int i = 0; i < 3; i++) {
            if (i >= list.size()) break;
            String[] t = list.get(i);
            SpannableStringBuilder sb = new SpannableStringBuilder((t[0].equals("H") ? "⬆️ " : "⬇️ ") + t[1] + "\n");
            int a = sb.length();
            sb.append(t[2].replaceAll("\\.0$", "")).append(" ft");
            sb.setSpan(new ForegroundColorSpan(x.muted), a, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            sb.setSpan(new RelativeSizeSpan(0.88f), a, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            r.setTextViewText(cells[i], sb);
        }
        return r;
    }

    // ═══ pieces ═══════════════════════════════════════════════════════

    private static RemoteViews row(Context c) {
        return new RemoteViews(c.getPackageName(), R.layout.w_row);
    }

    private static RemoteViews sec(Context c, String t) {
        RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.w_sec);
        r.setTextViewText(R.id.txt, t);
        return r;
    }

    private static RemoteViews name(Context c, String t, int widthDp) {
        RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.w_name);
        r.setTextViewText(R.id.txt, t);
        if (Build.VERSION.SDK_INT >= 31) r.setViewLayoutWidth(R.id.txt, widthDp, android.util.TypedValue.COMPLEX_UNIT_DIP);
        return r;
    }

    private static RemoteViews text(Context c, CharSequence t, int lines) {
        RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.w_text);
        r.setTextViewText(R.id.txt, t);
        r.setInt(R.id.txt, "setMaxLines", lines);
        return r;
    }

    private static RemoteViews chipView(Context c, CharSequence t) {
        RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.w_chip);
        r.setTextViewText(R.id.txt, t);
        return r;
    }

    private static void chip(Ctx x, RemoteViews v, int parent, CharSequence t) {
        v.addView(parent, chipView(x.c, t));
    }

    private static RemoteViews kn(Context c, String t, int hi) {
        RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.w_kn);
        r.setTextViewText(R.id.txt, t);
        r.setInt(R.id.txt, "setBackgroundResource", band(hi));
        return r;
    }

    private static RemoteViews tile(Context c, String label, String value) {
        RemoteViews r = new RemoteViews(c.getPackageName(), R.layout.w_tile);
        r.setTextViewText(R.id.label, label);
        r.setTextViewText(R.id.value, value);
        return r;
    }

    private static int band(double kn) {
        int b = 0;
        for (int i = 0; i < BANDS.length; i++) if (kn >= BANDS[i]) b = i;
        return BAND_BG[b];
    }

    /** An arrow pointing the way the wind blows (it comes FROM the compass point given): one weight, 16 points. */
    static Bitmap arrow(String from, int sizeDp, int color, float dp) {
        double d = Forecast.deg(from);
        int px = Math.max(8, Math.round(sizeDp * dp));
        Bitmap b = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888);
        if (Double.isNaN(d)) return b;
        Canvas cv = new Canvas(b);
        float u = px / 16f;               // the drawing is in a 16 x 16 box, centred
        cv.translate(px / 2f, px / 2f);
        cv.rotate((float) d + 180);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(color);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(1.9f * u);
        p.setStrokeCap(Paint.Cap.ROUND);
        cv.drawLine(0, 6.6f * u, 0, -5f * u, p);
        Path head = new Path();
        head.moveTo(0, -7.2f * u);
        head.lineTo(-4.3f * u, -1.6f * u);
        head.lineTo(4.3f * u, -1.6f * u);
        head.close();
        p.setStyle(Paint.Style.FILL);
        cv.drawPath(head, p);
        return b;
    }

    private static CharSequence withStar(Ctx x, String name) {
        SpannableStringBuilder sb = new SpannableStringBuilder(name + " ★");
        sb.setSpan(new ForegroundColorSpan(x.star), name.length() + 1, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return sb;
    }

    private static CharSequence bold(String a, String b) {
        SpannableStringBuilder sb = new SpannableStringBuilder(a);
        int s = sb.length();
        sb.append(b);
        sb.setSpan(new StyleSpan(android.graphics.Typeface.BOLD), s, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return sb;
    }

    private static void head(SpannableStringBuilder sb, String text, int color) {
        int s = sb.length();
        sb.append(text);
        sb.setSpan(new StyleSpan(android.graphics.Typeface.BOLD), s, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        sb.setSpan(new ForegroundColorSpan(color), s, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }

    /** Whether it's dark now at the boat (between the "Now" summary's sunset and sunrise, Bahamas time). */
    private static boolean isNight(JSONObject now) {
        int rise = mins(Store.str(now, "sunrise")), set = mins(Store.str(now, "sunset"));
        java.util.Calendar cal = java.util.Calendar.getInstance(TimeZone.getTimeZone("America/Nassau"));
        int m = cal.get(java.util.Calendar.HOUR_OF_DAY) * 60 + cal.get(java.util.Calendar.MINUTE);
        return rise >= 0 && set >= 0 && (m < rise || m > set);
    }

    /** "6:42am" -> 402 */
    private static int mins(String hm) {
        java.util.regex.Matcher t = java.util.regex.Pattern.compile("(\\d{1,2}):(\\d{2})\\s*([ap])").matcher(hm == null ? "" : hm.toLowerCase(Locale.US));
        if (!t.find()) return -1;
        return (Integer.parseInt(t.group(1)) % 12 + (t.group(3).equals("p") ? 12 : 0)) * 60 + Integer.parseInt(t.group(2));
    }

    private static String moonEmoji(String phase) {
        String p = phase.toLowerCase(Locale.US);
        if (p.startsWith("new")) return "🌑";
        if (p.startsWith("waxing crescent")) return "🌒";
        if (p.startsWith("first")) return "🌓";
        if (p.startsWith("waxing gibbous")) return "🌔";
        if (p.startsWith("full")) return "🌕";
        if (p.startsWith("waning gibbous")) return "🌖";
        if (p.startsWith("last") || p.startsWith("third")) return "🌗";
        return "🌘";
    }

    /** Forecast warnings still in the latest forecast (weather/<vessel>-wxstate fcAlert). */
    private static String warnings(JSONObject alerts, String tz) {
        if (alerts == null) return null;
        long now = System.currentTimeMillis();
        SimpleDateFormat f = new SimpleDateFormat("EEE h a", Locale.US);
        if (!empty(tz)) f.setTimeZone(TimeZone.getTimeZone(tz));
        List<String> out = new ArrayList<>();
        String icon = "⚠️";
        for (String kind : new String[]{"wind", "gust", "thunder", "press"}) {
            JSONObject a = alerts.optJSONObject(kind);
            if (a == null || now - a.optLong("seen") > 2 * 3600_000L) continue;
            long start = a.optLong("start");
            String when = start <= now ? "now" : "from " + f.format(new Date(start));
            int peak = a.optInt("peak");
            switch (kind) {
                case "wind": out.add("Wind to " + peak + " kn " + when); icon = "💨"; break;
                case "gust": out.add("Gusts to " + peak + " kn " + when); icon = "💨"; break;
                case "thunder": out.add("Thunderstorms " + when); icon = "⛈️"; break;
                default: out.add("Pressure falling " + peak + " hPa in 3 h " + when);
            }
        }
        return out.isEmpty() ? null : (out.size() == 1 ? icon : "⚠️") + " " + String.join(" · ", out);
    }

    private static String cap(String s) {
        return empty(s) ? "" : Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }

    private static boolean empty(String s) {
        return s == null || s.isEmpty() || "null".equals(s);
    }

    private static int versionCode(Context c) {
        try {
            return (int) c.getPackageManager().getPackageInfo(c.getPackageName(), 0).getLongVersionCode();
        } catch (Exception e) {
            return Integer.MAX_VALUE;
        }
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
        if (w <= 0) w = 340;
        if (h <= 0) h = 500;
        return new int[]{w, h};
    }

    private static PendingIntent open(Context c, String view, int req) {
        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(Store.APP_URL + "#" + view));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(c, req, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static PendingIntent openDays(Context c, int req) {
        return open(c, "brief", req);
    }

    static PendingIntent refreshIntent(Context c) {
        Intent i = new Intent(c, ForecastWidget.class).setAction(ACTION_REFRESH);
        return PendingIntent.getBroadcast(c, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
