package com.velogrip.rfid;

import com.velogrip.rfid.db.RaceStore;

/**
 * Which crossing is said as a finish: "55" on every lap, "55 סיים" on the last.
 *
 * The last is the full distance, or — once the leader has ended the race for
 * their distance (XCO) — the end of the lap the rider was on. Where there are no
 * laps every crossing is a finish, so the number alone says it.
 */
final class FinishCall {

    private FinishCall() { }

    /** From the reader's own tally. laps: crossings with this one; cap: how many
     *  the distance is worth; leaderDoneAt: when it was ended, 0 if it was not. */
    static boolean isFinish(int laps, int cap, long atMs, long leaderDoneAt) {
        if (cap <= 1) return false;
        return laps >= cap || (cap != Integer.MAX_VALUE && leaderDoneAt > 0 && atMs >= leaderDoneAt);
    }

    /** A crossing marked by hand: whether it is the one the results take as this
     *  rider's finish, not a lap filled in behind it. Never throws. */
    static boolean isFinish(Prefs prefs, RaceStore store, String bib, long atMs) {
        if (bib == null || bib.isEmpty()) return false;
        try {
            for (RaceEngine.Result r : RaceResults.compute(store, prefs, false)) {
                if (!bib.equals(r.bib)) continue;
                if (!"finished".equals(r.status) || r.lapTarget <= 1) return false;
                for (RaceStore.Wave w : store.waves())
                    if (w.startedAtMs != null && w.name.equals(r.wave)) return w.startedAtMs + r.elapsedMs == atMs;
                return false;
            }
        } catch (RuntimeException e) {
            // never let the announcement get in the way of timing
        }
        return false;
    }
}
