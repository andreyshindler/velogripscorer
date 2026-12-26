package com.velogrip.rfid;

import android.content.Context;

import com.velogrip.rfid.db.RaceStore;

import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Who to call out as a winner (running: the first man and the first woman;
 * cycling: the overall winner only — Prefs.winnersByGender) to finish the
 * full distance, in each distance — once each ("המנצח ב-10K: …", "המנצחת …").
 * Riders with no gender on the start list count with the men (the overall).
 * Shared by the reader service (chip reads) and the race console (riders
 * marked by hand), which run in one process, so a winner is never called twice.
 *
 * Decided from the scored results, not from the crossing alone: after a
 * restart mid-race the next finisher is checked against who really finished
 * first, so the runner-up is never crowned.
 */
final class WinnerCall {

    /**
     * The call in three parts: a fixed opener and closer, recorded once by a
     * real voice (res/raw/winner_m|f.mp3, bravo_m|f.mp3, looked up by name like
     * StartSound's clips), and the number and name between them, which only
     * the tablet's voice can say. A clip that isn't in the app is spoken by the
     * tablet's voice instead.
     */
    static final class Announcement {
        final boolean female;
        final String opener, body, closer;
        final String openClip, closeClip;
        Announcement(boolean female, String opener, String body, String closer) {
            this.female = female;
            this.opener = opener;
            this.body = body;
            this.closer = closer;
            this.openClip = female ? "winner_f" : "winner_m";
            this.closeClip = female ? "bravo_f" : "bravo_m";
        }
        /** The whole line, for the tablet's voice alone. */
        String text() { return opener + " " + body + " " + closer; }
    }

    /** distance|F and distance|M groups whose winner is known (called or not). */
    private static final Set<String> called = ConcurrentHashMap.newKeySet();

    private WinnerCall() { }

    /** A new race (no gun anywhere): forget the winners of the last one. */
    static void reset() { called.clear(); }

    /** The app's strings in Hebrew, whatever language the app is set to: the
     *  winner is always called in Hebrew, by the Hebrew voice. */
    static Context hebrew(Context ctx) { return in(ctx, new java.util.Locale("iw")); }

    static Context in(Context ctx, java.util.Locale language) {
        try {
            android.content.res.Configuration c =
                    new android.content.res.Configuration(ctx.getResources().getConfiguration());
            c.setLocale(language);
            return ctx.createConfigurationContext(c);
        } catch (RuntimeException e) {
            return ctx;
        }
    }

    private static String dist(String d) { return d == null ? "" : d.trim(); }
    /** byGender (running): men and women each have a winner; otherwise
     *  (cycling) one overall winner per distance, whoever it is. */
    private static String group(RaceEngine.Result r, boolean byGender) {
        return dist(r.distance) + "|" + (byGender && BibVoice.isFemale(r.gender) ? "F" : "M");
    }

    /** What to say if `bib` has just finished as the first of their distance
     *  and gender, else null. Never throws. */
    static Announcement check(Context ctx, Prefs prefs, RaceStore store, String bib) {
        if (bib == null || bib.isEmpty() || !prefs.announceWinner()) return null;
        try {
            List<RaceEngine.Result> results = RaceResults.compute(store, prefs, false);
            RaceEngine.Result me = null;
            Set<String> distances = new HashSet<>();
            for (RaceEngine.Result r : results) {
                distances.add(dist(r.distance));
                if (bib.equals(r.bib)) me = r;
            }
            if (me == null) return null;
            boolean byGender = prefs.winnersByGender();
            String key = group(me, byGender);
            if (called.contains(key)) return null;
            RaceEngine.Result winner = null;
            for (RaceEngine.Result r : results) {
                if (!"finished".equals(r.status) || !key.equals(group(r, byGender))) continue;
                if (r.lapTarget > 0 && r.laps < r.lapTarget) continue; // not the full distance
                if (winner == null || r.elapsedMs < winner.elapsedMs) winner = r;
            }
            if (winner == null) return null;
            called.add(key); // known now, whoever it is
            if (!bib.equals(winner.bib)) return null; // someone else got there first
            boolean female = BibVoice.isFemale(winner.gender);
            String name = winner.name == null ? "" : winner.name.trim();
            String d = dist(winner.distance);
            Context he = hebrew(ctx);
            String body = distances.size() > 1 && !d.isEmpty()
                    ? he.getString(R.string.winner_body_dist, d, winner.bib, name)
                    : he.getString(R.string.winner_body, winner.bib, name);
            return new Announcement(female,
                    he.getString(female ? R.string.winner_open_f : R.string.winner_open),
                    body, he.getString(R.string.winner_bravo));
        } catch (RuntimeException e) {
            return null; // never let the announcement get in the way of timing
        }
    }
}
