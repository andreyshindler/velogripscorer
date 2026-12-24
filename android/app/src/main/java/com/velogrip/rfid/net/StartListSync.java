package com.velogrip.rfid.net;

import com.velogrip.rfid.Prefs;
import com.velogrip.rfid.db.RaceStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Locale;

/** Pulls the paired race's start list from the web into the local store. */
public final class StartListSync {

    public static final class Result {
        public final int racers, waves;
        Result(int racers, int waves) { this.racers = racers; this.waves = waves; }
    }

    private StartListSync() { }

    /** Blocking — call from a worker thread. Local gun times always win. */
    public static Result download(Prefs prefs, RaceStore store) throws Exception {
        String body = new Uploader(prefs.serverUrl(), prefs.readerToken()).downloadStartList();
        JSONObject json = new JSONObject(body);
        String title = json.getJSONObject("contest").optString("title", "");
        // A download used to overwrite the timing settings unconditionally, which
        // is why editing them on the device never stuck. Now the device can set
        // them too, so a pending local change wins until it has been uploaded —
        // otherwise a sync would silently undo what the operator just typed at
        // the mat. The title is not an operator setting and always updates.
        if (prefs.timingDirty()) {
            prefs.saveContestTitle(title);
        } else {
            prefs.saveTimingSettings(
                    json.optInt("suppress_secs", 10),
                    json.optInt("min_lap_gap_secs", 30),
                    title);
            // Lap mode + race-wide + per-distance lap counts, so a checkpoint can
            // cap manual taps at how many times a rider passes.
            if (json.has("record_laps")) prefs.setRecordLaps(json.optInt("record_laps", 1) != 0);
            if (json.has("leader_ends_race")) prefs.setLeaderEndsRace(json.optInt("leader_ends_race", 0) != 0);
        }
        if (json.has("sport") && !json.isNull("sport")) prefs.setSport(json.optString("sport", ""));
        // A lap count just set here and not sent yet wins, like the settings above.
        java.util.Map<String, Integer> lapsPending = prefs.lapsPending();
        prefs.setRaceLaps(json.isNull("race_laps") ? 0 : json.optInt("race_laps", 0));
        // Learn the device↔server clock offset while we're online, so checkpoint
        // reads can be stamped in server time at record time.
        if (json.has("server_now") && !json.isNull("server_now")) {
            prefs.setServerClockOffset(parseIso(json.getString("server_now")) - System.currentTimeMillis());
        }
        JSONObject lapTargets = json.optJSONObject("lap_targets");
        if (lapTargets != null) {
            java.util.Iterator<String> keys = lapTargets.keys();
            while (keys.hasNext()) {
                String d = keys.next();
                if (!lapsPending.containsKey(d)) store.setLaps(d, lapTargets.optInt(d, 1));
            }
        }
        JSONArray waves = json.getJSONArray("waves");
        for (int i = 0; i < waves.length(); i++) {
            JSONObject w = waves.getJSONObject(i);
            RaceStore.Wave local = store.wave(w.getString("name"));
            if (local == null || local.startedAtMs == null) {
                String at = w.isNull("started_at") ? null : w.getString("started_at");
                Long gun = at == null ? null : parseIso(at);
                // A gun from BEFORE the operator last un-started the race belongs
                // to the previous run: adopting it would restart the wave clocks
                // on a race nobody has gunned yet. Keep the wave un-started and
                // let the operator fire it. (A newer gun is a real one from
                // another device, so it still syncs down.)
                if (gun != null && gun <= prefs.gunsClearedAt()) gun = null;
                store.upsertWave(w.getString("name"), gun, gun != null);
            }
        }
        JSONArray racers = json.getJSONArray("racers");
        // Two-chip racers arrive as one row per chip; count people, not chips.
        java.util.HashSet<String> distinct = new java.util.HashSet<>();
        for (int i = 0; i < racers.length(); i++) {
            JSONObject r = racers.getJSONObject(i);
            String bib = r.optString("bib", "");
            distinct.add(bib.isEmpty() ? "e:" + r.getString("epc") : "b:" + bib);
            store.upsertRacer(new RaceStore.Racer(
                    r.getString("epc"), bib, r.optString("participant", ""),
                    r.optString("category", ""), r.isNull("wave") ? "" : r.optString("wave", ""),
                    r.isNull("distance") ? "" : r.optString("distance", ""), "",
                    r.isNull("gender") ? "" : r.optString("gender", ""),
                    r.isNull("team") ? "" : r.optString("team", "")));
        }
        return new Result(distinct.size(), waves.length());
    }

    public static long parseIso(String iso) {
        try {
            java.text.SimpleDateFormat fmt =
                    new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
            fmt.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            return fmt.parse(iso).getTime();
        } catch (Exception e) {
            return System.currentTimeMillis();
        }
    }
}
