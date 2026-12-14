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

    static Outcome publish(Context ctx, Prefs prefs, RaceStore store, String photoDataUrl) {
        Outcome out = new Outcome();
        try {
            Uploader uploader = new Uploader(prefs.serverUrl(), prefs.readerToken())
                    .protocol(prefs.protocol());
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
