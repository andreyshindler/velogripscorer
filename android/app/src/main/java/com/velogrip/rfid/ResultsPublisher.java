package com.velogrip.rfid;

import android.content.Context;

import com.velogrip.rfid.db.RaceStore;
import com.velogrip.rfid.net.Uploader;

import java.util.List;

/**
 * Publish the race to the website: every gun time (forced, so the web clock
 * matches the app), every crossing not yet uploaded, the times corrected on the
 * device, declared DNS/DNF/DSQ, an optional race photo, and finally mark the
 * race finished so it lists under Finished races. Blocking — call it off the
 * UI thread. Shared by the Results screen and Post Results.
 */
final class ResultsPublisher {

    static final class Outcome {
        /** Null on success, else a message for the operator. */
        String error;
        /** Crossings sent by this publish (0 when live sync already had them). */
        int uploaded;
        /** Corrected times the website could not take: it shows them as read. */
        int unsentCorrections;
    }

    private ResultsPublisher() { }

    /** One distance the tablet and the website would score over different laps. */
    static final class LapDiff {
        final String distance; final int here, web; // web 0: the website has no count
        LapDiff(String distance, int here, int web) { this.distance = distance; this.here = here; this.web = web; }
    }

    /** Compares the lap counts results are scored on, per distance on the start
     *  list. `web` is the website's /ingest/startlist answer. */
    static List<LapDiff> lapDiffs(org.json.JSONObject web, Prefs prefs, RaceStore store) {
        java.util.TreeSet<String> distances = new java.util.TreeSet<>();
        for (RaceStore.Racer r : store.racers()) distances.add(r.distance == null ? "" : r.distance.trim());
        boolean webLaps = web.optInt("record_laps", 1) != 0;
        org.json.JSONObject targets = web.optJSONObject("lap_targets");
        java.util.Map<String, Integer> mine = store.lapTargets();
        List<LapDiff> out = new java.util.ArrayList<>();
        for (String d : distances) {
            int here = RaceEngine.lapTarget(prefs.recordLaps(), mine, prefs.raceLaps(), d);
            int there = !webLaps ? 1 : targets != null && targets.optInt(d, 0) > 0 ? targets.optInt(d, 0) : web.optInt("race_laps", 0);
            // No count on the website and one lap here is every plain race.
            if (here != there && !(there <= 0 && here <= 1)) out.add(new LapDiff(d, here, Math.max(0, there)));
        }
        return out;
    }

    /**
     * Before publishing: if the website would count a different number of laps,
     * say so and ask which is right — it would otherwise publish another winner
     * than the one on this screen. `go` runs on the UI thread; not at all when
     * the operator cancels. Offline it just goes on: publishing reports that.
     */
    static void checkLaps(final android.app.Activity a, final Prefs prefs, final RaceStore store,
                          final Runnable go, final Runnable cancelled) {
        new Thread(() -> {
            List<LapDiff> found = new java.util.ArrayList<>();
            try {
                Uploader uploader = new Uploader(prefs.serverUrl(), prefs.readerToken()).protocol(prefs.protocol());
                sendLaps(uploader, prefs, store);
                found = lapDiffs(new org.json.JSONObject(uploader.downloadStartList()), prefs, store);
            } catch (Exception ignored) { }
            final List<LapDiff> diffs = found;
            a.runOnUiThread(() -> {
                if (a.isFinishing() || a.isDestroyed()) return;
                if (diffs.isEmpty()) { go.run(); return; }
                StringBuilder lines = new StringBuilder();
                for (LapDiff d : diffs) {
                    lines.append(a.getString(R.string.laps_differ_line,
                            d.distance.isEmpty() ? a.getString(R.string.mass_race_label) : d.distance,
                            String.valueOf(d.here), d.web == 0 ? "—" : String.valueOf(d.web))).append('\n');
                }
                new android.app.AlertDialog.Builder(a)
                        .setTitle(R.string.laps_differ_title)
                        .setMessage(lines + "\n" + a.getString(R.string.laps_differ_body))
                        .setPositiveButton(R.string.laps_use_tablet, (dlg, w) -> {
                            for (LapDiff d : diffs) prefs.addLapsPending(d.distance, d.here);
                            go.run();
                        })
                        .setNeutralButton(R.string.laps_keep_web, (dlg, w) -> go.run())
                        .setNegativeButton(android.R.string.cancel, (dlg, w) -> cancelled.run())
                        .setOnCancelListener(dlg -> cancelled.run())
                        .show();
            });
        }).start();
    }

    private static void sendLaps(Uploader uploader, Prefs prefs, RaceStore store) throws java.io.IOException {
        java.util.Map<String, Integer> pending = prefs.lapsPending();
        if (!pending.isEmpty() && uploader.uploadLapTargets(store.lapTargets(), null, pending)) {
            prefs.clearLapsPending(pending);
        }
    }

    static Outcome publish(Context ctx, Prefs prefs, RaceStore store, String photoDataUrl) {
        Outcome out = new Outcome();
        try {
            Uploader uploader = new Uploader(prefs.serverUrl(), prefs.readerToken())
                    .protocol(prefs.protocol());
            sendLaps(uploader, prefs, store); // before the results are, so they are scored on them
            for (RaceStore.Wave wave : store.waves()) {
                if (wave.name.isEmpty() || wave.startedAtMs == null) continue;
                if (uploader.uploadWaveStart(wave.name, wave.startedAtMs)) store.markWaveSynced(wave.name);
            }
            List<RaceStore.Passing> batch;
            while (!(batch = store.pendingUpload(200)).isEmpty()) {
                if (!uploader.upload(batch)) break;
                store.markUploaded(batch.get(batch.size() - 1).id);
                out.uploaded += batch.size();
            }
            // Times corrected on the device, restated so the website takes them.
            // By now the race is over and the bridge's upload loop has stopped,
            // so a correction made on the results screen would otherwise never
            // leave the phone. In its own try: a server that cannot take
            // corrections must not stop the results being posted.
            for (String epc : store.correctedEpcs()) {
                try {
                    if (uploader.replaceReads(epc, store.passingsForEpc(epc))) {
                        store.markUploadedFor(epc);
                        store.clearCorrected(epc);
                    }
                } catch (Exception e) {
                    break;
                }
            }
            out.unsentCorrections = store.correctedEpcs().size();
            uploader.uploadStatuses(store.startListEntries()); // DNS/DNF/DSQ declared on the phone
            if (photoDataUrl != null) uploader.uploadPhoto(photoDataUrl);
            uploader.finishRace(prefs.recordLaps()); // list it under the web's Finished races
            prefs.setPublishedAt(System.currentTimeMillis());
        } catch (Exception e) {
            out.error = ctx.getString(R.string.post_failed, e.getMessage() == null ? "" : e.getMessage());
        }
        return out;
    }
}
