package com.velogrip.rfid;

import com.velogrip.rfid.db.RaceStore;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * On-device race results — the same rules the server applies, so the phone can
 * run the whole race with zero connectivity:
 *   - reads inside the start-suppression window are ignored
 *   - crossings closer together than the minimum lap gap collapse into one
 *   - elapsed = last crossing − gun time; more laps beats fewer, then fastest
 */
public final class RaceEngine {

    public static final class Result {
        public int rank;                 // 0 = unranked
        public final String bib, name, category, wave, distance, gender;
        public final String status;     // finished | on_course | not_started
        public final int laps;
        public final long elapsedMs;    // 0 unless finished
        public long[] lapElapsed = new long[0];   // elapsed of each counted crossing
        /** The passings row behind each counted crossing, index for index with
         *  lapElapsed. A screen showing a crossing can therefore correct that
         *  one crossing instead of guessing which read produced it — editing by
         *  time alone meant deleting a racer's whole race and re-entering one
         *  finish, which in a lap race threw away every lap they had ridden. */
        public long[] lapPassingId = new long[0];
        /** Read at least once since their wave's gun — the start-mat pass, or
         *  any lap. This is what the start-line roll call checks before it
         *  marks a racer DNS, exposed so the console can show the tally live
         *  while the roll call is still open, when a racer who rolled over the
         *  mat and one who never turned up are otherwise both just "on course
         *  with 0 laps". False for a declared status or a wave not yet gunned. */
        public boolean seenSinceGun;
        /** Laps for this racer's distance (0 = no target). */
        public int lapTarget;
        /** Leader rule (XCO): the leader of this racer's distance has finished. */
        public boolean leaderDone;
        /** Laps short of the full distance under the leader rule: a finisher
         *  the leader's finish caught on their last lap, or — still on course
         *  once the leader is in — what they will be short when they next cross
         *  (that crossing finishes them). 0 = the full distance. */
        public int lapsDown;

        Result(String bib, String name, String category, String wave, String distance, String gender,
               String status, int laps, long elapsedMs) {
            this.bib = bib; this.name = name; this.category = category; this.wave = wave;
            this.distance = distance; this.gender = gender;
            this.status = status; this.laps = laps; this.elapsedMs = elapsedMs;
        }
    }

    /** A crossing time plus whether it came from a deliberate operator tap.
     *  `id` is the passings row it came from, carried through so a counted
     *  crossing can be traced back to the one read that produced it. */
    private static final class Read {
        final long id;
        final long at;
        final boolean manual;
        Read(long id, long at, boolean manual) { this.id = id; this.at = at; this.manual = manual; }
    }

    private RaceEngine() { }

    /**
     * The whole race, scored. Call it through RaceResults.compute, which fills
     * these in from the store and the preferences — screens used to call this
     * directly through a row of shorter overloads, and the ones that defaulted
     * the roll-call arguments to zero quietly switched the roll call off, so
     * six screens disagreed with the timing screen about who was still out
     * there. Those overloads are gone for that reason; do not add them back.
     *
     * lapTargets maps distance -> laps to finish (default 1 per distance);
     * null means the legacy unlimited mode where any crossing finishes and
     * every further crossing counts as another lap.
     *
     * finalizeLapsDown: when the race is closed with racers still out, those
     * with at least one crossing are finished at their last crossing with the
     * laps they completed (ranked below full-distance finishers).
     *
     * Start-line roll call. nowMs is the current time; a racer whose wave has
     * been gunned, who has no crossings and was never read since the gun, is
     * marked DNS once the roll call has closed for that wave — either the window
     * (rollCallWindowMs, 0 = off) has elapsed or the operator closed it manually
     * (rollCallClosedAt, 0 = open). It is recomputed every call, so a later read
     * clears it automatically. All three zero = the roll call is off.
     *
     * leaderEndsRace (MTB/XCO): once the first racer completes the target laps,
     * the race is over — everyone still out finishes only their current lap and
     * later crossings are ignored. Needs a lap target; inert otherwise.
     *
     * dnfKeepsLaps: a rider declared DNF in a lap race keeps the laps they did
     * complete — they quit on the one after. They still end no race and hold no
     * place. False on a run (race-results.js keepsDnfLaps).
     */
    public static List<Result> compute(List<RaceStore.Racer> racers, List<RaceStore.Wave> waves,
                                       List<RaceStore.Passing> passings,
                                       int suppressSecs, int minLapGapSecs, boolean recordLaps,
                                       Map<String, Integer> lapTargets, int raceLaps,
                                       boolean finalizeLapsDown,
                                       long nowMs, long rollCallWindowMs, long rollCallClosedAt,
                                       boolean leaderEndsRace, boolean dnfKeepsLaps) {
        Map<String, Long> gunByWave = new HashMap<>();
        for (RaceStore.Wave w : waves) {
            if (w.startedAtMs != null) gunByWave.put(w.name, w.startedAtMs);
        }
        Map<String, List<Read>> readsByEpc = new HashMap<>();
        for (RaceStore.Passing p : passings) {
            List<Read> list = readsByEpc.get(p.epc);
            if (list == null) readsByEpc.put(p.epc, list = new ArrayList<>());
            list.add(new Read(p.id, p.readAtMs, p.manual));
        }

        long suppressMs = suppressSecs * 1000L;
        long lapGapMs = minLapGapSecs * 1000L;

        // Racers can carry two chips: rows sharing a non-empty bib are merged
        // so a read from either chip counts for the racer.
        Map<String, List<RaceStore.Racer>> groups = new java.util.LinkedHashMap<>();
        for (RaceStore.Racer racer : racers) {
            String key = racer.bib.isEmpty() ? "epc:" + racer.epc : "bib:" + racer.bib;
            List<RaceStore.Racer> group = groups.get(key);
            if (group == null) groups.put(key, group = new ArrayList<>());
            group.add(racer);
        }

        // Leader cutoff per distance = the earliest wall-clock time any racer of
        // that distance completes its target laps. Each distance is closed by
        // its own leader: one race-wide cutoff let a 2-lap Sport winner end a
        // 3-lap Elite race a lap early. Absent = nobody in that distance has
        // finished yet, so the rule stays inert for it. server/race-results.js
        // keys it the same way.
        Map<String, Long> cutoffs = new HashMap<>();
        if (leaderEndsRace) {
            for (List<RaceStore.Racer> group : groups.values()) {
                RaceStore.Racer racer = group.get(0);
                if (!declaredStatus(group).isEmpty()) continue;
                Long gun = gunByWave.get(racer.wave);
                if (gun == null) continue;
                int target = resolveTarget(recordLaps, lapTargets, raceLaps, racer.distance);
                if (target == Integer.MAX_VALUE) continue;
                List<Read> cr = buildCrossings(collectRaw(group, readsByEpc), gun, suppressMs, lapGapMs,
                        target, lateStartOf(group));
                if (cr.size() >= target) {
                    String dk = distKey(racer.distance);
                    long at = cr.get(target - 1).at;
                    Long prevCut = cutoffs.get(dk);
                    if (prevCut == null || at < prevCut) cutoffs.put(dk, at);
                }
            }
        }

        List<Result> results = new ArrayList<>();
        for (List<RaceStore.Racer> group : groups.values()) {
            RaceStore.Racer racer = group.get(0);
            // organizer-declared status (DNS/DNF/DSQ) overrides everything
            String declared = declaredStatus(group);
            if (!declared.isEmpty() && !(dnfKeepsLaps && "DNF".equals(declared) && recordLaps
                    && gunByWave.get(racer.wave) != null
                    && resolveTarget(recordLaps, lapTargets, raceLaps, racer.distance) > 1)) {
                results.add(new Result(racer.bib, racer.name, racer.category, racer.wave,
                        racer.distance, racer.gender,declared, 0, 0));
                continue;
            }
            // racers without a wave start with the mass gun (wave named "")
            Long gun = gunByWave.get(racer.wave);
            if (gun == null) {
                results.add(new Result(racer.bib, racer.name, racer.category, racer.wave,
                        racer.distance, racer.gender,"not_started", 0, 0));
                continue;
            }
            List<Read> raw = collectRaw(group, readsByEpc);
            // One definition of "seen" for both the roll call below and the
            // console's live count, so the two can never disagree.
            boolean seenSinceGun = false;
            for (Read rd : raw) { if (rd.at >= gun) { seenSinceGun = true; break; } }
            int target = resolveTarget(recordLaps, lapTargets, raceLaps, racer.distance);
            List<Read> crossings = buildCrossings(raw, gun, suppressMs, lapGapMs, target, lateStartOf(group));
            Long cutoffOf = cutoffs.get(distKey(racer.distance));
            long cutoff = cutoffOf == null ? Long.MAX_VALUE : cutoffOf;

            // Leader rule: finish on the first crossing that reaches the target
            // OR falls at/after the cutoff (the current lap); drop the rest.
            boolean cutByLeader = false;
            if (leaderEndsRace && cutoff != Long.MAX_VALUE && !crossings.isEmpty()) {
                int idx = -1;
                for (int i = 0; i < crossings.size(); i++) {
                    if ((target != Integer.MAX_VALUE && i + 1 >= target) || crossings.get(i).at >= cutoff) { idx = i; break; }
                }
                if (idx >= 0) {
                    crossings = new ArrayList<>(crossings.subList(0, idx + 1));
                    cutByLeader = crossings.get(crossings.size() - 1).at >= cutoff;
                }
            }

            boolean unlimited = target == Integer.MAX_VALUE;
            // elapsed of each counted crossing, for per-lap split rows, and the
            // read behind each one so a screen can correct that single crossing
            long[] splits = new long[crossings.size()];
            long[] ids = new long[crossings.size()];
            for (int i = 0; i < crossings.size(); i++) {
                splits[i] = crossings.get(i).at - gun;
                ids[i] = crossings.get(i).id;
            }
            Result res;
            if (!declared.isEmpty()) { // a DNF, with the laps they did
                res = new Result(racer.bib, racer.name, racer.category, racer.wave,
                        racer.distance, racer.gender, declared, crossings.size(), 0);
            } else if (crossings.isEmpty()) {
                // Start-line roll call: gunned but no crossings. If the roll call
                // has closed and this racer was never read since the gun, they
                // didn't start -> DNS; otherwise they're still out on course.
                boolean rollCallClosed = (rollCallClosedAt > 0 && rollCallClosedAt > gun)
                        || (rollCallWindowMs > 0 && nowMs >= gun + rollCallWindowMs);
                String s = (rollCallClosed && !seenSinceGun) ? "DNS" : "on_course";
                res = new Result(racer.bib, racer.name, racer.category, racer.wave,
                        racer.distance, racer.gender, s, 0, 0);
            } else if (!unlimited && crossings.size() < target && !finalizeLapsDown && !cutByLeader) {
                // laps completed so far, still on course to the lap target
                res = new Result(racer.bib, racer.name, racer.category, racer.wave,
                        racer.distance, racer.gender,"on_course", crossings.size(), 0);
            } else {
                long last = crossings.get(crossings.size() - 1).at;
                res = new Result(racer.bib, racer.name, racer.category, racer.wave,
                        racer.distance, racer.gender,"finished", crossings.size(), last - gun);
            }
            res.lapElapsed = splits;
            res.lapPassingId = ids;
            res.seenSinceGun = seenSinceGun;
            res.lapTarget = unlimited ? 0 : target;
            res.leaderDone = leaderEndsRace && cutoffOf != null && !unlimited;
            if (res.leaderDone) {
                if ("finished".equals(res.status) && cutByLeader && res.laps < target) {
                    res.lapsDown = target - res.laps;
                } else if ("on_course".equals(res.status)) {
                    res.lapsDown = Math.max(0, target - (res.laps + 1)); // the next crossing ends it
                }
            }
            results.add(res);
        }

        Collections.sort(results, new Comparator<Result>() {
            @Override
            public int compare(Result a, Result b) {
                boolean fa = "finished".equals(a.status), fb = "finished".equals(b.status);
                if (fa != fb) return fa ? -1 : 1;
                if (!fa) return b.laps - a.laps; // on-course: most laps done first
                if (a.laps != b.laps) return b.laps - a.laps;
                return Long.compare(a.elapsedMs, b.elapsedMs);
            }
        });
        // A dead heat shares a place and the next one skips it: 1, 1, 3. Two
        // riders with the same laps and the same elapsed millisecond are not
        // 2nd and 3rd — which one came first was decided by the order the rows
        // arrived in, and nothing about the race. Mirrors the shared place in
        // server/race-results.js and in league-scoring.js, so the tablet, the
        // website and the standings give one answer.
        int finishers = 0, place = 0;
        Result prev = null;
        for (Result r : results) {
            if (!"finished".equals(r.status)) continue;
            finishers++;
            boolean tied = prev != null && prev.laps == r.laps && prev.elapsedMs == r.elapsedMs;
            place = tied ? place : finishers;
            r.rank = place;
            prev = r;
        }
        return results;
    }

    private static String distKey(String distance) { return distance == null ? "" : distance.trim(); }

    /** Organizer-declared status (DNS/DNF/DSQ) on any chip of a merged racer. */
    private static String declaredStatus(List<RaceStore.Racer> group) {
        for (RaceStore.Racer m : group) {
            if (m.status != null && !m.status.isEmpty()) return m.status;
        }
        return "";
    }

    /** All reads for a merged racer (a rider may carry two chips). */
    /** The late start on any chip of a merged racer; the later one wins. */
    private static long lateStartOf(List<RaceStore.Racer> group) {
        long late = 0;
        for (RaceStore.Racer m : group) {
            if (m.lateStartMs != null && m.lateStartMs > late) late = m.lateStartMs;
        }
        return late;
    }

    private static List<Read> collectRaw(List<RaceStore.Racer> group, Map<String, List<Read>> readsByEpc) {
        List<Read> raw = new ArrayList<>();
        for (RaceStore.Racer m : group) {
            List<Read> reads = readsByEpc.get(m.epc);
            if (reads != null) raw.addAll(reads);
        }
        return raw;
    }

    /**
     * The lap target this engine will score a distance against. Public so the
     * console's tiles and per-lap rows resolve it the same way the scoring does
     * — they used to carry their own copy of the rule, which is how they ended
     * up showing "Tap to finish" for a race the engine was scoring over laps.
     */
    public static int lapTarget(boolean recordLaps, Map<String, Integer> lapTargets,
                                int raceLaps, String distance) {
        return resolveTarget(recordLaps, lapTargets, raceLaps, distance);
    }

    /**
     * Laps to finish: this distance's own target, else the race-wide count,
     * else 1. Unlimited only in the legacy null-map mode.
     *
     * The race-wide count is what "set the whole race to 3 laps" produces — the
     * web's race-wide field and Telegram's /laps 3. It is stored separately from
     * the per-distance targets, and this engine used to ignore it entirely and
     * fall straight to 1: every racer was finished on their FIRST crossing while
     * the server, which does honour it (race-results.js targetFor), published
     * the full lap count. One race, two official results, and nothing on screen
     * to suggest the two disagreed. BridgeService.crossingCap and
     * CheckpointActivity.maxTaps already resolved it in this order; the scoring
     * engine was the odd one out.
     */
    private static int resolveTarget(boolean recordLaps, Map<String, Integer> lapTargets,
                                     int raceLaps, String distance) {
        if (!recordLaps) return 1;
        if (lapTargets == null) return Integer.MAX_VALUE;
        Integer t = lapTargets.get(distance);
        if (t != null && t > 0) return t;
        if (raceLaps > 0) return raceLaps;
        return 1;
    }

    /** Valid crossings (suppression + lap-gap applied), capped at the target. */
    /**
     * @param lateStart when the racer set off, if they missed the gun (0 = they
     *                  did not). Their reads up to lateStart + the suppression
     *                  window are them leaving the start line, not laps. The
     *                  suppression applies after a late start for the same
     *                  reason it applies after the gun — they are still
     *                  clearing the mat, and the lap gap cannot help because
     *                  they have no crossing yet to be measured against.
     *                  Mirrors server/race-results.js.
     */
    private static List<Read> buildCrossings(List<Read> raw, long gun, long suppressMs, long lapGapMs,
                                             int target, long lateStart) {
        List<Read> crossings = new ArrayList<>();
        if (raw.isEmpty()) return crossings;
        Collections.sort(raw, new Comparator<Read>() {
            @Override public int compare(Read a, Read b) { return Long.compare(a.at, b.at); }
        });
        for (Read rd : raw) {
            // Nothing before the gun is a crossing: a racer cannot cross the
            // line before they start. This catches a mis-tap before the start
            // and taps left over from a previous run, which would otherwise
            // land as a negative split and inflate the next lap.
            if (rd.at < gun) continue;
            // Manual operator taps are deliberate: they skip the RFID start-
            // suppression window and the lap-gap de-dup, so each tap is a crossing.
            if (!rd.manual && rd.at < Math.max(gun, lateStart) + suppressMs) continue;
            if (crossings.size() >= target) break; // race done for this racer
            if (rd.manual || crossings.isEmpty()
                    || rd.at - crossings.get(crossings.size() - 1).at >= lapGapMs) {
                crossings.add(rd);
            }
        }
        return crossings;
    }

    /** 0.1-second precision, mm:ss.t or h:mm:ss.t — matches the web display. */
    public static String formatElapsed(long ms) {
        return formatElapsed(ms, 1);
    }

    /** Configurable timing precision: decimals 0 (1s), 1 (0.1s), 2, or 3. */
    public static String formatElapsed(long ms, int decimals) {
        decimals = Math.max(0, Math.min(3, decimals));
        long scale = (long) Math.pow(10, decimals);          // fractional units per second
        long units = Math.round(ms / (1000.0 / scale));      // total fractional units
        long h = units / (3600 * scale);
        long m = (units / (60 * scale)) % 60;
        long s = (units / scale) % 60;
        long frac = units % scale;
        String head = h > 0
                ? String.format(Locale.US, "%d:%02d", h, m)
                : String.valueOf(m);
        String body = head + String.format(Locale.US, ":%02d", s);
        return decimals == 0 ? body
                : body + "." + String.format(Locale.US, "%0" + decimals + "d", frac);
    }

    public static String formatClock(long ms) {
        long secs = Math.max(0, ms / 1000);
        return String.format(Locale.US, "%d:%02d:%02d", secs / 3600, (secs % 3600) / 60, secs % 60);
    }
}
