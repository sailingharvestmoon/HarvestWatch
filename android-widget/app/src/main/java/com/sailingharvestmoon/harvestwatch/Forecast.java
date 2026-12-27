package com.sailingharvestmoon.harvestwatch;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * What the widget shows, worked out from the weather documents (no Android in here, so it
 * can be tested on a computer): the Bahamas Department of Meteorology's forecast for the
 * region of the forecast place, where the models disagree, the marine forecasts and tides.
 * Where there's no Bahamas forecast (away from the Bahamas), the days come from the Daily
 * Briefing instead.
 */
final class Forecast {

    // ═══ wind words ═══════════════════════════════════════════════════

    static final String[] CMP16 = {"N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"};

    static String cmp(double deg) {
        return CMP16[(int) Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];
    }

    /** "NNE" -> 22.5; NaN if it isn't a compass point. */
    static double deg(String c) {
        int i = Arrays.asList(CMP16).indexOf(c);
        return i < 0 ? Double.NaN : i * 22.5;
    }

    static double angle(double a, double b) {
        double x = Math.abs(a - b) % 360;
        return x > 180 ? 360 - x : x;
    }

    private static final String DIRW = "(?:north|south|east|west)[a-z-]*(?:\\s+to\\s+(?:north|south|east|west)[a-z-]*)?";

    /** "North-northwest to north" -> "NNW–N" */
    static String abbr(String p) {
        StringBuilder sb = new StringBuilder();
        for (String x : p.toLowerCase(Locale.US).split("\\s+to\\s+")) {
            if (sb.length() > 0) sb.append('\u2013');
            sb.append(x.replace("-", "").replaceAll("(north|south|east|west)(?:erly|ern|ward|ly)\\b", "$1").replace("north", "N").replace("south", "S").replace("east", "E").replace("west", "W"));
        }
        return sb.toString();
    }

    /** Directions to letters and "15 to 20 knots" to "15–20 kn", for the second line of a day. */
    static String shorten(String t) {
        Matcher m = Pattern.compile(DIRW, Pattern.CASE_INSENSITIVE).matcher(t);
        StringBuffer sb = new StringBuffer();
        while (m.find()) m.appendReplacement(sb, Matcher.quoteReplacement(abbr(m.group())));
        m.appendTail(sb);
        return sb.toString().replaceAll("(\\d+) to (\\d+) knots", "$1\u2013$2 kn").replaceAll("around (\\d+) knots", "~$1 kn").replaceAll("(\\d+) knots", "$1 kn")
                .replaceAll("\\bat (\\d)", "$1");
    }

    static final class Wind {
        String dir = "", first = "";    // "SE–S", "SE"
        int lo, hi;
        boolean under;                  // "less than 10 knots"
        boolean orLess;                 // "10 knots or less"
        boolean fromModels;             // Bahamas Met gave none: the models' middle
        String gust = "", rest = "";

        String range() {
            if (under) return "<" + hi;
            if (orLess) return "\u2264" + hi;
            return lo == hi || lo == 0 ? String.valueOf(hi) : lo + "\u2013" + hi;
        }
    }

    private static final Pattern BAH_WIND = Pattern.compile("^(light and variable|variable|" + DIRW
            + ")(?:\\s+at)?\\s*(?:(\\d+)\\s*to\\s*(\\d+)|around\\s*(\\d+)|(\\d+)|(?:less than|below|under)\\s*(\\d+))?\\s*(?:knots)?(\\s*or less)?", Pattern.CASE_INSENSITIVE);

    /** "Southeast to south at 20 to 25 knots with gusts to near gale force, becoming southwest late at night." */
    static Wind bahWinds(String t) {
        if (t == null) return null;
        t = t.trim();
        Matcher m = BAH_WIND.matcher(t);
        if (!m.find()) return null;
        Wind w = new Wind();
        String a = m.group(2) != null ? m.group(2) : m.group(4) != null ? m.group(4) : m.group(5);
        String b = m.group(3) != null ? m.group(3) : m.group(4) != null ? m.group(4) : m.group(5);
        boolean variable = m.group(1).toLowerCase(Locale.US).matches("(light and )?variable");
        if (m.group(6) != null) {          // "less than 10 knots"
            b = m.group(6);
            w.under = true;
        }
        if (m.group(7) != null && b != null && a != null && a.equals(b)) w.orLess = true;   // "10 knots or less"
        if (b == null && !variable) return null;   // a direction with no speed isn't a forecast
        w.lo = a == null ? 0 : Integer.parseInt(a);
        w.hi = b == null ? 0 : Integer.parseInt(b);
        // gusts of this wind, not of what it becomes later ("..., becoming NW 15 knots with higher gusts")
        String first = t.split("(?i),?\\s*\\b(?:becoming|veering|backing)\\b", 2)[0];
        String lower = first.toLowerCase(Locale.US);
        Matcher g = Pattern.compile("gusts? (?:to|of) (\\d+)", Pattern.CASE_INSENSITIVE).matcher(first);
        w.gust = lower.contains("near gale") ? "near-gale gusts" : lower.contains("gale force") ? "gale gusts"
                : lower.contains("higher gusts") ? "higher gusts" : g.find() ? "gusts " + g.group(1) : "";
        String rest = t.substring(m.end()).replaceFirst("(?i)\\s*with (?:higher )?gusts[^,.]*", "").replaceAll("^[,\\s]+|[.\\s]+$", "");
        w.rest = shorten(rest).replaceFirst("(?i)\\.?\\s*Higher gusts near thunderstorms", "");
        w.dir = variable ? "Var" : abbr(m.group(1));
        w.first = w.dir.split("\u2013")[0];
        return w;
    }

    /** "ESE 20–22 kn (strong), gusts 31. A few showers (0.7 mm). 78–79°F." (the Daily Briefing) */
    static Wind briefWinds(String t) {
        if (t == null) return null;
        Matcher m = Pattern.compile("\\b([NESW]{1,3}) (\\d+)(?:[\u2013-](\\d+))? kn").matcher(t);
        if (!m.find()) return null;
        Wind w = new Wind();
        w.dir = w.first = m.group(1);
        w.lo = Integer.parseInt(m.group(2));
        w.hi = m.group(3) != null ? Integer.parseInt(m.group(3)) : w.lo;
        Matcher g = Pattern.compile("gusts (\\d+)").matcher(t);
        if (g.find()) w.gust = "gusts " + g.group(1);
        return w;
    }

    static final class Rain {
        String txt;
        int hi;
        boolean thunder;
    }

    static Rain rainOf(String t) {
        if (t == null) return null;
        Matcher m = Pattern.compile("(\\d+)(?:\\s*(?:to|\u2013|-)\\s*(\\d+))?\\s*%").matcher(t);
        if (!m.find()) return null;
        Rain r = new Rain();
        r.txt = m.group(2) != null ? m.group(1) + "\u2013" + m.group(2) + "%" : m.group(1) + "%";
        r.hi = Integer.parseInt(m.group(2) != null ? m.group(2) : m.group(1));
        r.thunder = t.toLowerCase(Locale.US).contains("thunder");
        return r;
    }

    static String bahEmoji(String sky, Rain rain, boolean night) {
        if (rain != null && rain.thunder && rain.hi >= 30) return "\u26C8\uFE0F";          // ⛈️
        if (rain != null && rain.hi >= 50) return "\uD83C\uDF27\uFE0F";                   // 🌧️
        if (rain != null && rain.hi >= 30) return night ? "\uD83C\uDF27\uFE0F" : "\uD83C\uDF26\uFE0F";   // 🌦️
        String s = sky == null ? "" : sky.toLowerCase(Locale.US);
        if (s.matches("(?s).*(overcast|^cloudy|mostly cloudy).*")) return "\u2601\uFE0F";   // ☁️
        if (s.matches("(?s).*(partly|variably|mix).*")) return night ? "\u2601\uFE0F" : "\u26C5";   // ⛅
        return night ? "\uD83C\uDF19" : "\u2600\uFE0F";                                    // 🌙 ☀️
    }

    /** Weather words (the briefing, "Now") to an emoji. */
    static String wxEmoji(String t, boolean night, int kn) {
        String s = t == null ? "" : t.toLowerCase(Locale.US);
        if (s.contains("thunder") || s.contains("t-storm")) return "\u26C8\uFE0F";
        if (s.matches("(?s).*(heavy rain|\\brain\\b).*")) return "\uD83C\uDF27\uFE0F";
        if (s.contains("shower") || s.contains("drizzle")) return night ? "\uD83C\uDF27\uFE0F" : "\uD83C\uDF26\uFE0F";
        if (s.contains("fog") || s.contains("mist")) return "\uD83C\uDF2B\uFE0F";
        if (s.contains("overcast") || s.contains("mostly cloudy")) return "\u2601\uFE0F";
        if (s.contains("partly") || s.contains("cloud")) return night ? "\u2601\uFE0F" : "\u26C5";
        if (kn >= 20) return "\uD83D\uDCA8";
        return night ? "\uD83C\uDF19" : "\u2600\uFE0F";
    }

    // ═══ the forecast, worked out ═════════════════════════════════════

    static final class Day {
        String name, date, emoji, temp = "", note = "";
        Wind w;
        Rain rain;
        boolean night;
    }

    final JSONObject now, brief, marine, fc, alerts, bah, nassau;
    final Map<String, String> sec = new LinkedHashMap<>();   // briefing sections by heading
    String region;                       // "Northwest Bahamas", when there's a Bahamas forecast
    long bahIssued;
    final List<Day> days = new ArrayList<>();
    final Map<String, List<String>> split = new LinkedHashMap<>();   // date -> why the models disagree
    String today;                        // the forecast place's date, "2026-12-13"

    Forecast(JSONObject now, JSONObject brief, JSONObject marine, JSONObject fc, JSONObject alerts, JSONObject bah, JSONObject nassau) {
        this.now = now;
        this.brief = brief;
        this.marine = marine;
        this.fc = fc;
        this.alerts = alerts;
        this.bah = bah;
        this.nassau = nassau;
        JSONArray s = brief == null ? null : brief.optJSONArray("sections");
        for (int i = 0; s != null && i < s.length(); i++) {
            JSONObject x = s.optJSONObject(i);
            if (x == null) continue;
            sec.put(x.optString("h").split(" \\(")[0], x.optString("t"));
            sec.put("label:" + x.optString("h").split(" \\(")[0], x.optString("h"));
        }
        long off = fc != null ? fc.optLong("off") : 0;
        today = utcFormat("yyyy-MM-dd").format(new Date(System.currentTimeMillis() + off * 1000L));
        try {
            buildDays();
        } catch (Exception ignored) {
        }
        try {
            modelSplit();
        } catch (Exception ignored) {
        }
    }

    static String bahRegion(double la, double lo) {
        return la >= 25.9 || (la >= 25.3 && lo < -78.8) ? "Northern Bahamas" : (lo < -77 && la >= 23.5) || la >= 24.75 ? "Northwest Bahamas"
                : la >= 22.9 ? "Central Bahamas" : "Southeast Bahamas";
    }

    static boolean inBahamas(double la, double lo) {
        return la > 20.5 && la < 27.6 && lo > -80.6 && lo < -72.4;
    }

    /** The 6 PM issue: "...tonight through to Monday morning, veering ... beginning Monday afternoon." */
    private void eveningDays(JSONObject r, String night, String tomorrow) {
        String wTxt = r.optString("winds"), skyTxt = r.optString("sky"), rainTxt = r.optString("rain");
        String[] w = wTxt.split(",\\s*(?=(?i)becoming|veering|backing)", 2);
        String[] sky = skyTxt.split("(?i),\\s*(?:becoming|turning)\\s*|\\.\\s+(?=\\S)", 2);
        String[] rn = rainTxt.split("(?i),\\s*(?=(?:de|in)creasing)", 2);
        String when = "(?i)\\s*(?:tonight|overnight)?\\s*(?:through(?: to)?|until|into)?\\s*(?:early\\s+)?(?:"
                + "monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow)\\s+(?:morning|afternoon|evening)?|(?i)\\s*\\b(?:tonight|overnight)\\b";
        // two ways it's written: "X tonight. Y on Tuesday, becoming Z late Tuesday night."
        // or "X tonight through to Monday morning, veering Y beginning Monday afternoon."
        String[] sent = wTxt.split("\\.\\s+(?=[A-Z])", 2);
        boolean twoSentences = sent.length > 1 && bahWinds(sent[1]) != null;
        Wind nw, tw;
        if (twoSentences) {
            nw = bahWinds(sent[0]);
            tw = bahWinds(sent[1]);
        } else {
            nw = bahWinds(w[0]);
            tw = w.length > 1 ? bahWinds(w[1].replaceFirst("(?i)^(becoming|veering|backing)\\s+", "")) : nw;
        }
        if (tw == null) tw = nw;
        if (nw != null) nw.rest = noDays(nw.rest.replaceAll(when, ""));
        Rain rain = rainOf(rn[0]);
        Rain tRain = rn.length > 1 ? rainOf(rn[1]) : rainOf(rn[0]);
        if (rn.length == 1 && tRain != null && rainTxt.toLowerCase(Locale.US).matches(".*thunder\\w*[^.]*(tonight|overnight).*"))
            tRain.thunder = false;   // "with a possible thunderstorm occurring tonight"

        Day n = new Day();
        n.name = "Tonight";
        n.date = night;
        n.night = true;
        n.w = nw;
        n.rain = rain;
        n.emoji = bahEmoji(sky[0], rain, true);
        if (r.has("min") && !r.isNull("min")) n.temp = r.optInt("min") + "\u00B0";
        days.add(n);

        Day d = new Day();
        d.name = weekday(tomorrow);
        d.date = tomorrow;
        d.w = tw;
        d.rain = tRain;
        d.emoji = bahEmoji(sky.length > 1 ? sky[1] : sky[0], tRain, false);
        if (r.has("max") && !r.isNull("max")) d.temp = r.optInt("max") + "\u00B0";
        if (tw != null) {
            String rest = noDays(tw.rest.replaceAll("(?i)\\s*beginning\\b.*$", ""));
            Matcher until = Pattern.compile("(?i)^(?:by|from|beginning)\\s+(?:the\\s+|in the\\s+)?(morning|afternoon|evening|night)\\b\\s*").matcher(rest);
            if (!twoSentences && w.length > 1 && nw != null && tw != nw && until.find()) {   // "..., becoming X by Sunday evening"
                String more = rest.substring(until.end()).replaceAll("^[,\\s]+", "");
                d.note = nw.dir + " " + nw.range() + " until " + until.group(1).toLowerCase(Locale.US) + (more.isEmpty() ? "" : " · " + more);
            } else if (!twoSentences && w.length > 1 && nw != null && tw != nw)   // changes during the day: say what it is first
                d.note = nw.dir + " " + nw.range() + " in the morning" + (rest.isEmpty() ? "" : " · " + rest);
            else d.note = rest;
        }
        days.add(d);
    }

    private static final String DAYS = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow)";

    /** "on Tuesday, becoming W late Tuesday night" -> "becoming W late at night" */
    static String noDays(String t) {
        if (t == null) return "";
        return t.replaceAll("(?i)\\b(?:on|during)\\s+" + DAYS + "\\b", "")
                .replaceAll("(?i)\\blate\\s+" + DAYS + "\\s+night\\b", "late at night")
                .replaceAll("(?i)\\b(by|until|from)\\s+" + DAYS + "\\s+", "$1 ")
                .replaceAll("(?i)\\b" + DAYS + "\\s+(morning|afternoon|evening|night)\\b", "in the $1")
                .replaceAll("(?i)\\b(morning|afternoon|evening)\\s+hours\\b", "$1")
                .replaceAll("(?i)\\s*\\b(?:tonight|overnight)\\b", "")
                .replaceAll("(?i)\\b" + DAYS + "\\b", "")
                .replaceAll("\\s+", " ").replaceAll("^[,\\s]+|[,.\\s]+$", "").trim();
    }

    private void buildDays() {
        JSONObject pub = bah == null ? null : bah.optJSONObject("pub");
        double la = fc != null ? fc.optDouble("lat", Double.NaN) : Double.NaN, lo = fc != null ? fc.optDouble("lon", Double.NaN) : Double.NaN;
        if (pub != null && inBahamas(la, lo)) {
            region = bahRegion(la, lo);
            bahIssued = pub.optLong("issued");
            JSONObject r = null;
            JSONArray regs = pub.optJSONArray("regions");
            for (int i = 0; regs != null && i < regs.length(); i++)
                if (region.equals(regs.optJSONObject(i).optString("name"))) r = regs.optJSONObject(i);
            // Bahamas Met issues at 6 AM (today and tonight) and 6 PM (tonight and tomorrow)
            java.util.Calendar issuedAt = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("America/Nassau"));
            issuedAt.setTimeInMillis(bahIssued);
            boolean evening = bahIssued > 0 && issuedAt.get(java.util.Calendar.HOUR_OF_DAY) >= 12;
            // after midnight the 6 PM issue still holds: its "tonight" is the night it was issued
            String night = evening ? String.format(Locale.US, "%04d-%02d-%02d", issuedAt.get(java.util.Calendar.YEAR),
                    issuedAt.get(java.util.Calendar.MONTH) + 1, issuedAt.get(java.util.Calendar.DAY_OF_MONTH)) : today;
            String tomorrow = shiftDate(night, 1);
            if (r != null && evening) eveningDays(r, night, tomorrow);
            else if (r != null) {
                String[] w = r.optString("winds").split(",\\s*(?=(?i)becoming|veering|backing)", 2);
                String[] sky = r.optString("sky").split("(?i),\\s*becoming\\s*", 2);
                Wind tw = bahWinds(w[0]);
                Wind nw = w.length > 1 && w[1].toLowerCase(Locale.US).contains("tonight")
                        ? bahWinds(w[1].replaceFirst("(?i)^(becoming|veering|backing)\\s+", "").replaceFirst("(?i)\\s*tonight\\.?", "")) : tw;
                Rain rain = rainOf(r.optString("rain"));
                boolean rainTonight = r.optString("rain").toLowerCase(Locale.US).contains("tonight");
                Day d = new Day();
                d.name = "Today";
                d.date = today;
                d.w = tw;
                d.rain = rainTonight ? null : rain;
                d.emoji = bahEmoji(sky[0], d.rain, false);
                if (r.has("max") && !r.isNull("max")) d.temp = r.optInt("max") + "\u00B0";
                if (tw != null && !tw.rest.isEmpty() && !tw.rest.toLowerCase(Locale.US).contains("tonight")) d.note = tw.rest;
                days.add(d);
                Day n = new Day();
                n.name = "Tonight";
                n.date = today;
                n.night = true;
                n.w = nw;
                n.rain = rain;
                n.emoji = bahEmoji(sky.length > 1 ? sky[1] : sky[0], rain, true);
                if (r.has("min") && !r.isNull("min")) n.temp = r.optInt("min") + "\u00B0";
                days.add(n);
            }
            String after = evening ? tomorrow : today;   // the days list starts after what the regions cover
            JSONArray ds = pub.optJSONArray("days");
            for (int i = 0; ds != null && i < ds.length(); i++) {
                JSONObject x = ds.optJSONObject(i), reg = x.optJSONObject("regions");
                JSONObject y = reg == null ? null : reg.optJSONObject(region);
                if (y == null || x.optString("date").compareTo(after) <= 0) continue;
                Day d = new Day();
                d.date = x.optString("date");
                d.name = weekday(d.date);
                d.w = bahWinds(y.optString("winds"));
                d.rain = rainOf(y.optString("rain"));
                d.emoji = bahEmoji(y.optString("sky"), d.rain, false);
                d.note = d.w != null ? d.w.rest : "";
                // left out only if there's nothing at all for this region; otherwise shown with what there is
                if (d.w != null || d.rain != null || !y.optString("sky").trim().isEmpty()) days.add(d);
            }
            if (!days.isEmpty()) return;
        }
        region = null;
        // away from the Bahamas: the Daily Briefing
        addBrief("Today", today, sec.get("Today"), false);
        addBrief("Tonight", today, sec.get("Tonight"), true);
        String tm = sec.get("label:Tomorrow");
        Matcher tmn = Pattern.compile("\\((\\w{3})").matcher(tm == null ? "" : tm);
        addBrief(tmn.find() ? tmn.group(1) : "Tomorrow", shiftDate(today, 1), sec.get("Tomorrow"), false);
        String next = sec.get("Next days");
        if (next != null) {
            Matcher m = Pattern.compile("(Mon|Tue|Wed|Thu|Fri|Sat|Sun): ").matcher(next);
            List<int[]> at = new ArrayList<>();
            List<String> names = new ArrayList<>();
            while (m.find()) {
                at.add(new int[]{m.start(), m.end()});
                names.add(m.group(1));
            }
            for (int i = 0; i < at.size(); i++)
                addBrief(names.get(i), shiftDate(today, 2 + i), next.substring(at.get(i)[1], i + 1 < at.size() ? at.get(i + 1)[0] : next.length()), false);
        }
    }

    private void addBrief(String name, String date, String t, boolean night) {
        if (t == null || t.isEmpty()) return;
        Day d = new Day();
        d.name = name;
        d.date = date;
        d.night = night;
        d.w = briefWinds(t);
        Matcher tp = Pattern.compile("(\\d+)(?:[\u2013-](\\d+))?\u00B0F").matcher(t);
        if (tp.find()) d.temp = tp.group(2) != null ? tp.group(1) + "\u2013" + tp.group(2) + "\u00B0" : tp.group(1) + "\u00B0";
        StringBuilder wx = new StringBuilder();
        for (String s : t.split("\\.\\s+|,\\s+")) {
            s = s.replaceAll("\\s*\\([\\d.]+ mm\\)", "").replaceAll("\\.$", "").trim();
            if (s.isEmpty() || s.matches("(?s).*(\\bkn\\b|gusts|\u00B0F).*")) continue;
            if (wx.length() > 0) wx.append(", ");
            wx.append(s);
        }
        d.note = wx.toString();
        d.emoji = wxEmoji(d.note, night, d.w != null ? d.w.hi : 0);
        days.add(d);
    }

    // ═══ where the models disagree ════════════════════════════════════

    /**
     * For each day (6 am to 9 pm at the forecast place): the models' highest winds 8 kn apart
     * (or 40% of the middle one), two models' directions 100° or more apart, or the models
     * together 100° or 8 kn+ from the Bahamas Met forecast shown.
     */
    private void modelSplit() {
        JSONObject models = fc == null ? null : fc.optJSONObject("models");
        JSONArray time = fc == null ? null : fc.optJSONArray("time");
        if (models == null || time == null) return;
        Map<String, List<Integer>> hrs = new LinkedHashMap<>();
        for (int i = 0; i < time.length(); i++) {
            String t = time.optString(i);
            int h = Integer.parseInt(t.substring(11, 13));
            if (h >= 6 && h < 21) hrs.computeIfAbsent(t.substring(0, 10), k -> new ArrayList<>()).add(i);
        }
        Map<String, Day> byDate = new LinkedHashMap<>();
        for (Day d : days) if (!d.night && !byDate.containsKey(d.date)) byDate.put(d.date, d);

        for (Map.Entry<String, List<Integer>> e : hrs.entrySet()) {
            List<Integer> ix = e.getValue();
            Map<String, double[]> per = new LinkedHashMap<>();   // id -> {max, dir, mean}
            JSONArray ids = models.names();
            for (int k = 0; ids != null && k < ids.length(); k++) {
                String id = ids.optString(k);
                JSONObject m = models.optJSONObject(id);
                JSONObject h = m == null || !m.optBoolean("ok") ? null : m.optJSONObject("h");
                if (h == null) continue;
                JSONArray ws = h.optJSONArray("wind_speed_10m"), wd = h.optJSONArray("wind_direction_10m");
                if (ws == null || wd == null) continue;
                double max = 0, sum = 0, x = 0, y = 0;
                int n = 0;
                for (int i : ix) {
                    if (ws.isNull(i) || wd.isNull(i)) continue;
                    double s = ws.optDouble(i), d = wd.optDouble(i);
                    max = Math.max(max, s);
                    sum += s;
                    x += s * Math.sin(Math.toRadians(d));
                    y += s * Math.cos(Math.toRadians(d));
                    n++;
                }
                if (n < ix.size() / 2.0 || n == 0) continue;
                per.put(id, new double[]{max, (Math.toDegrees(Math.atan2(x, y)) + 360) % 360, sum / n});
            }
            if (per.size() < 3) continue;
            List<String> why = new ArrayList<>();
            List<String> order = new ArrayList<>(per.keySet());
            order.sort((a, b) -> Double.compare(per.get(a)[0], per.get(b)[0]));
            String lo = order.get(0), hi = order.get(order.size() - 1);
            double med = per.get(order.get(order.size() / 2))[0];
            if (per.get(hi)[0] - per.get(lo)[0] >= Math.max(8, 0.4 * med))
                why.add(up(hi) + " " + Math.round(per.get(hi)[0]) + " kn vs " + up(lo) + " " + Math.round(per.get(lo)[0]));
            String[] pair = null;
            double widest = 0;
            for (String a : order)
                for (String b : order) {
                    if (a.compareTo(b) >= 0 || per.get(a)[2] < 6 || per.get(b)[2] < 6) continue;
                    double an = angle(per.get(a)[1], per.get(b)[1]);
                    if (an >= 100 && an > widest) {
                        widest = an;
                        pair = new String[]{a, b};
                    }
                }
            if (pair != null) why.add(up(pair[0]) + " " + cmp(per.get(pair[0])[1]) + " vs " + up(pair[1]) + " " + cmp(per.get(pair[1])[1]));
            Day bd = byDate.get(e.getKey());
            double vx = 0, vy = 0;
            for (double[] p : per.values()) {
                vx += p[2] * Math.sin(Math.toRadians(p[1]));
                vy += p[2] * Math.cos(Math.toRadians(p[1]));
            }
            double all = (Math.toDegrees(Math.atan2(vx, vy)) + 360) % 360;
            if (region != null && bd != null && bd.w == null) {
                // Bahamas Met gave no wind for the day ("No data available."): the models' middle instead, marked as such
                List<Double> means = new ArrayList<>();
                for (double[] p : per.values()) means.add(p[2]);
                java.util.Collections.sort(means);
                Wind w = new Wind();
                w.dir = w.first = cmp(all);
                w.lo = (int) Math.round(means.get(means.size() / 2));
                w.hi = (int) Math.round(med);
                if (w.lo >= w.hi) w.lo = 0;
                w.fromModels = true;
                bd.w = w;
                bd.note = "no wind from Bahamas Met · the models' middle" + (bd.note.isEmpty() ? "" : " · " + bd.note);
            } else if (region != null && bd != null && bd.w != null) {
                double b = deg(bd.w.first);
                if (!Double.isNaN(b) && angle(all, b) >= 100) why.add("models " + cmp(all) + ", Bahamas Met " + bd.w.first);
                if (bd.w.hi > 0 && Math.abs(med - bd.w.hi) >= Math.max(8, 0.4 * bd.w.hi))
                    why.add("models " + Math.round(med) + " kn, Bahamas Met " + bd.w.hi);
            }
            if (!why.isEmpty()) split.put(e.getKey(), why);
        }
    }

    private static String up(String id) {
        return id.toUpperCase(Locale.US);
    }

    // ═══ Bahamas Met marine ═══════════════════════════════════════════

    static final class Marine {
        String name, adv = "", winds = "", seas = "";
    }

    /**
     * The marine forecast for the region. A region the department's feed ran into the one
     * before it (13 Dec 2026, "NORHWEST BAHAMAS") is split out here too, in case the worker
     * hasn't been fixed yet.
     */
    Marine bahMarine() {
        JSONObject m = bah == null ? null : bah.optJSONObject("marine");
        JSONArray regs = m == null ? null : m.optJSONArray("regions");
        if (regs == null || region == null) return null;
        Pattern head = Pattern.compile("\\s*(NOR\\w*WEST BAHAMAS|NORTHERN BAHAMAS|CENTRAL BAHAMAS|SOUTHEAST BAHAMAS)\\s*\\(INCLUDING[^)]*\\)\\s*:?\\s*$", Pattern.CASE_INSENSITIVE);
        List<Marine> all = new ArrayList<>();
        for (int i = 0; i < regs.length(); i++) {
            JSONObject r = regs.optJSONObject(i);
            Marine cur = new Marine();
            cur.name = r.optString("name");
            all.add(cur);
            JSONArray parts = r.optJSONArray("parts");
            for (int k = 0; parts != null && k < parts.length(); k++) {
                JSONArray p = parts.optJSONArray(k);
                String key = p.optString(0).toLowerCase(Locale.US), v = p.optString(1);
                Matcher h = head.matcher(v);
                boolean cut = h.find();
                if (cut) v = v.substring(0, h.start());
                if (key.equals("advisory") && cur.adv.isEmpty()) cur.adv = v;
                if (key.equals("winds") && cur.winds.isEmpty()) cur.winds = v;
                if (key.equals("local seas") && cur.seas.isEmpty()) cur.seas = v;
                if (cut) {
                    String n = h.group(1).toUpperCase(Locale.US);
                    cur = new Marine();
                    cur.name = n.matches("NOR\\w*WEST BAHAMAS") ? "Northwest Bahamas"
                            : n.charAt(0) + n.substring(1, n.indexOf(' ')).toLowerCase(Locale.US) + " Bahamas";
                    all.add(cur);
                }
            }
        }
        Marine found = null;
        for (Marine x : all)
            if (x.name.equals(region) && (found == null || found.winds.isEmpty() && !x.winds.isEmpty())) found = x;
        return found;
    }

    /** "Do not venture from port…Near gale warning will be in effect..." -> "Stay in port · near-gale warning" */
    static String advShort(String t) {
        if (t == null || t.trim().isEmpty() || t.trim().matches("(?i)^(none|nil|no advisories)\\.?$")) return null;
        // the gist, however it's worded: "Stay in port · near-gale warning"
        List<String> gist = new ArrayList<>();
        if (t.matches("(?is).*\\b(remain in port|stay in port|venture from port|not venture)\\b.*")) gist.add("Stay in port");
        Matcher wm = Pattern.compile("(?i)\\b(hurricane|tropical storm|storm|gale|near[- ]gale) (warning|watch)").matcher(t);
        List<String> seen = new ArrayList<>();
        while (wm.find()) {
            String x = (wm.group(1).replaceFirst("(?i)near[- ]gale", "near-gale") + " " + wm.group(2)).toLowerCase(Locale.US);
            if (!seen.contains(x)) seen.add(x);
        }
        if (seen.isEmpty() && t.matches("(?is).*small craft advisory.*")) seen.add("small craft advisory");
        gist.addAll(seen.subList(0, Math.min(2, seen.size())));
        if (!seen.isEmpty()) return String.join(" \u00B7 ", gist);
        return t.replaceAll("\\.{2,}|\u2026", ". ").replaceFirst("(?i)Do not venture from port\\.?", "Stay in port \u00B7")
                .replaceFirst("(?i)near gale", "near-gale").replaceFirst("(?i)will be in effect", "")
                .replaceAll("\\s+", " ").replaceAll("[.\\s\u00B7]+$", "").replaceAll("\u00B7\\s*\\.", "\u00B7").trim();
    }

    /** "Sheltered areas – 1 to 3 feet; open waters (...) – 3 to 5 feet; ..." -> [["Sheltered","1–3"], ...] */
    static List<String[]> seasChips(String t) {
        List<String[]> out = new ArrayList<>();
        if (t == null) return out;
        Pattern p = Pattern.compile("^(.*?)\\s*[\u2013-]\\s*((?:up to )?\\d+(?: to \\d+)?) feet", Pattern.CASE_INSENSITIVE);
        for (String x : t.split(";\\s*")) {
            Matcher m = p.matcher(x.replaceAll("\\([^)]*\\)", "").replaceFirst("^and ", "").trim());
            if (!m.find()) continue;
            String name = m.group(1).replaceFirst("(?i)the ", "").replace("Atlantic exposed waters", "Atlantic")
                    .replace("Northeast Providence Channel", "NE Prov. Ch.").replace("Northwest Providence Channel", "NW Prov. Ch.")
                    .replaceFirst("(?i)open waters.*", "Open").replace("Sheltered areas", "Sheltered").replaceFirst("\\s*&.*$", "").trim();
            out.add(new String[]{name, m.group(2).replace(" to ", "\u2013").replace("up to ", "\u2264")});
        }
        return out;
    }

    static String marineWinds(String t) {
        if (t == null || t.isEmpty()) return null;
        String s = shorten(t.replaceFirst("(?i)winds will be higher in gusts.*$", "").replaceAll("[\u2026.\\s]+$", ""));
        boolean gusts = t.toLowerCase(Locale.US).contains("higher in gusts");
        return s.replace("East", "E").replace("West", "W").replace("North", "N").replace("South", "S") + (gusts ? " \u00B7 higher gusts" : "");
    }

    // ═══ NWS marine ═══════════════════════════════════════════════════

    static final class Period {
        String name, dir, waves, rest;
        int hi, lo;
    }

    List<Period> nwsPeriods(int n) {
        List<Period> out = new ArrayList<>();
        JSONArray zones = marine == null ? null : marine.optJSONArray("zones");
        JSONObject z = zones != null && zones.length() > 0 ? zones.optJSONObject(0) : null;
        JSONArray per = z == null ? null : z.optJSONArray("periods");
        Pattern w = Pattern.compile("([NESW]{1,3}(?: to [NESW]{1,3})?) winds (\\d+) to (\\d+) kt"), s = Pattern.compile("Seas (\\d+) to (\\d+) ft");
        for (int i = 0; per != null && i < Math.min(n, per.length()); i++) {
            JSONObject p = per.optJSONObject(i);
            String t = p.optString("text");
            Period o = new Period();
            String nm = p.optString("name").toLowerCase(Locale.US);
            o.name = nm.isEmpty() ? "" : Character.toUpperCase(nm.charAt(0)) + nm.substring(1);
            Matcher mw = w.matcher(t), ms = s.matcher(t);
            if (mw.find()) {
                o.dir = mw.group(1);
                o.lo = Integer.parseInt(mw.group(2));
                o.hi = Integer.parseInt(mw.group(3));
            }
            if (ms.find()) o.waves = ms.group(1) + "\u2013" + ms.group(2) + " ft";
            StringBuilder rest = new StringBuilder();
            for (String x : t.split("\\.\\s*")) {
                if (x.isEmpty() || x.contains("winds") || x.contains("Seas")) continue;
                if (rest.length() > 0) rest.append(". ");
                rest.append(x);
            }
            o.rest = rest.toString();
            out.add(o);
        }
        return out;
    }

    String nwsZone() {
        JSONArray zones = marine == null ? null : marine.optJSONArray("zones");
        JSONObject z = zones != null && zones.length() > 0 ? zones.optJSONObject(0) : null;
        return z == null ? null : z.optString("name", z.optString("id"));
    }

    // ═══ tides ════════════════════════════════════════════════════════

    /** The nearest station's next highs and lows: {"H"|"L", "7:26p", "0.3"} */
    static List<String[]> nearTides(String tides) {
        List<String[]> out = new ArrayList<>();
        if (tides == null) return out;
        for (String x : tides.split(" / ")) {
            String[] q = x.trim().split(" ");
            if (q.length < 3) continue;
            out.add(new String[]{q[0].equalsIgnoreCase("high") ? "H" : "L", q[1].replace("m", ""), q[2].replace("ft", "")});
        }
        return out;
    }

    /** The next highs and lows from the worker's tideEvents: [[ms, ft, "H"|"L"], ...] -> {"H", "7:26p", "0.3"} */
    static List<String[]> tideEvents(String json, String tz) {
        List<String[]> out = new ArrayList<>();
        if (json == null) return out;
        SimpleDateFormat f = new SimpleDateFormat("h:mma", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone(tz == null ? "America/Nassau" : tz));
        long now = System.currentTimeMillis();
        try {
            JSONArray a = new JSONArray(json);
            for (int i = 0; i < a.length(); i++) {
                JSONArray e = a.optJSONArray(i);
                if (e == null || e.length() < 3 || e.optLong(0) < now - 30 * 60000L) continue;
                out.add(new String[]{e.optString(2), f.format(new Date(e.optLong(0))).toLowerCase(Locale.US).replace("m", ""),
                        String.valueOf(Math.round(e.optDouble(1) * 10) / 10.0)});
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    /** Nassau's next highs and lows, from NOAA's predictions kept by Store: {"t":[ms...],"v":[ft...],"k":["H"|"L"...]} */
    List<String[]> nassauTides(String tz) {
        List<String[]> out = new ArrayList<>();
        if (nassau == null) return out;
        JSONArray p = nassau.optJSONArray("predictions");
        SimpleDateFormat in = utcFormat("yyyy-MM-dd HH:mm");
        SimpleDateFormat f = new SimpleDateFormat("h:mma", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone(tz == null ? "America/Nassau" : tz));
        long now = System.currentTimeMillis();
        for (int i = 0; p != null && i < p.length(); i++) {
            JSONObject x = p.optJSONObject(i);
            try {
                long t = in.parse(x.optString("t")).getTime();
                if (t < now - 30 * 60000L) continue;
                String hm = f.format(new Date(t)).toLowerCase(Locale.US).replace("m", "");
                out.add(new String[]{x.optString("type"), hm, String.valueOf(Math.round(x.optDouble("v") * 10) / 10.0)});
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    // ═══ helpers ══════════════════════════════════════════════════════

    static SimpleDateFormat utcFormat(String p) {
        SimpleDateFormat f = new SimpleDateFormat(p, Locale.US);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return f;
    }

    static String weekday(String date) {
        try {
            SimpleDateFormat out = utcFormat("EEE");
            return out.format(utcFormat("yyyy-MM-dd").parse(date));
        } catch (Exception e) {
            return date;
        }
    }

    static String shiftDate(String date, int days) {
        try {
            SimpleDateFormat f = utcFormat("yyyy-MM-dd");
            return f.format(new Date(f.parse(date).getTime() + days * 86400000L));
        } catch (Exception e) {
            return date;
        }
    }
}
