package com.velogrip.rfid;

import android.content.Context;

import com.velogrip.rfid.db.RaceStore;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;

/**
 * "נשארו על המסלול 12 מתחרים: 8 ב-30K, 4 ב-15K" — said out loud at a set
 * interval (Reader settings, 5 minutes by default) once the first rider has
 * finished the full distance, so the finish crew and the crowd know how long
 * is left. With three or fewer out it reads their numbers; when the last one
 * is in it says "כל המתחרים סיימו!" at once, and then nothing more.
 *
 * On course = the engine's "on_course": DNS from the roll call, DNF/DSQ and
 * waves not yet gunned are other statuses; a rider the leader rule will finish
 * short is still out and counts.
 *
 * The timestamps live in Prefs, keyed to the race's first gun, so a restart
 * mid-race neither repeats a call nor starts the clock again, and the reader
 * service and the console never both say it.
 */
final class OnCourseCall {

    static final class Call {
        final String text;
        final int count;    // riders still out when it was said
        final boolean last; // "everyone is in": said once, then the calls stop
        Call(String text, int count) { this.text = text; this.count = count; this.last = count == 0; }
    }

    private OnCourseCall() { }

    private static String dist(String d) { return d == null ? "" : d.trim(); }

    /** What to say now, or null. Never throws. */
    static Call tick(Context ctx, Prefs prefs, RaceStore store, long now) {
        if (!prefs.announceOnCourse()) return null;
        try {
            Long gun = null;
            for (RaceStore.Wave w : store.waves())
                if (w.startedAtMs != null && (gun == null || w.startedAtMs < gun)) gun = w.startedAtMs;
            long key = gun == null ? 0 : gun;
            if (prefs.onCourseGun() != key) prefs.resetOnCourse(key); // a new race (or none)
            if (gun == null || prefs.onCourseDone()) return null;

            List<RaceEngine.Result> results = RaceResults.compute(store, prefs, false);
            boolean someoneFinished = false;
            Map<String, Integer> byDistance = new TreeMap<>();
            List<String> bibs = new ArrayList<>();
            int left = 0;
            for (RaceEngine.Result r : results) {
                byDistance.putIfAbsent(dist(r.distance), 0);
                if ("finished".equals(r.status) && (r.lapTarget <= 0 || r.laps >= r.lapTarget)) someoneFinished = true;
                if ("on_course".equals(r.status)) {
                    left++;
                    byDistance.merge(dist(r.distance), 1, Integer::sum);
                    if (r.bib != null && !r.bib.trim().isEmpty()) bibs.add(r.bib.trim());
                }
            }
            if (prefs.onCourseSince() == 0) {
                if (!someoneFinished) return null;
                prefs.setOnCourseSince(now); // the clock starts with the first finisher
                prefs.setOnCourseLastAt(now);
                return null;
            }
            Context he = WinnerCall.hebrew(ctx);
            if (left == 0) return new Call(he.getString(R.string.oncourse_done), 0);
            // The last three are called as each of them comes in ("נשארו 2…",
            // "מתחרה אחרון…"), not on the interval; a count that doesn't
            // change is repeated at the interval as a reminder.
            boolean lastThreeChanged = left <= 3 && left != prefs.onCourseLastCount();
            if (!lastThreeChanged && now - prefs.onCourseLastAt() < prefs.onCourseEveryMin() * 60_000L) return null;

            if (left == 1 && bibs.size() == 1) return new Call(he.getString(R.string.oncourse_last, bibs.get(0)), 1);
            if (left <= 3 && bibs.size() == left) {
                bibs.sort((a, b) -> {
                    try { return Long.compare(Long.parseLong(a), Long.parseLong(b)); }
                    catch (NumberFormatException e) { return a.compareTo(b); }
                });
                return new Call(he.getString(R.string.oncourse_few, left, String.join(", ", bibs)), left);
            }
            String line = he.getString(R.string.oncourse_total, left);
            if (byDistance.size() > 1) {
                List<String> parts = new ArrayList<>();
                for (Map.Entry<String, Integer> e : byDistance.entrySet())
                    if (e.getValue() > 0 && !e.getKey().isEmpty())
                        parts.add(he.getString(R.string.oncourse_part, e.getValue(), e.getKey()));
                if (!parts.isEmpty()) line += ": " + String.join(", ", parts);
            }
            return new Call(line, left);
        } catch (RuntimeException e) {
            return null; // never let the call get in the way of timing
        }
    }

    /** The call was said: the next one is an interval from now. */
    static void spoke(Prefs prefs, Call call, long now) {
        prefs.setOnCourseLastAt(now);
        prefs.setOnCourseLastCount(call.count);
        if (call.last) prefs.setOnCourseDone(true);
    }

    /** "3 / 5 / 10 minutes" for the settings row. */
    static String everyLabel(Context ctx, int min) {
        return String.format(Locale.getDefault(), ctx.getString(R.string.on_course_every_value), min);
    }
}
