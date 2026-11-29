package com.velogrip.rfid;

import android.app.Activity;
import android.app.AlertDialog;
import android.widget.Toast;

import com.velogrip.rfid.db.RaceStore;
import com.velogrip.rfid.net.StartListSync;

import org.json.JSONObject;

/**
 * Pair this device to a race from the account's race list and pull its start
 * list — the step behind both the home screen's "Set up & time this race" and
 * a row tapped in Download races. Switching to a different race wipes the
 * previous race's local data first (after asking), so its start list and
 * passings never bleed into the new one.
 */
final class RaceDownload {

    private RaceDownload() { }

    /** Ask before replacing another race, then pair + download; onReady runs
     *  on the UI thread once the start list is in. */
    static void pick(Activity a, Prefs prefs, JSONObject race, String email, Runnable onReady) {
        String title = race.optString("title");
        boolean other = !prefs.contestTitle().isEmpty() && !prefs.contestTitle().equals(title);
        if (other) {
            new AlertDialog.Builder(a)
                    .setMessage(a.getString(R.string.switch_race_confirm, title))
                    .setPositiveButton(android.R.string.ok, (d, w) -> download(a, prefs, race, email, true, onReady))
                    .setNegativeButton(android.R.string.cancel, null)
                    .show();
        } else {
            download(a, prefs, race, email, false, onReady);
        }
    }

    static void download(Activity a, Prefs prefs, JSONObject race, String email,
                         boolean clearFirst, Runnable onReady) {
        prefs.savePairing(race.optString("app_token"), race.optString("title"), email, race.optInt("id"));
        // Default the Post Results "Sport" to the league this race belongs to
        // (its configured sport as a fallback), so league races don't default to
        // Running. The operator can still change it on the Post Results screen.
        String league = race.optString("league_names").trim();
        String sport = race.optString("sport").trim();
        prefs.setSport(!league.isEmpty() ? league : sport);
        new Thread(() -> {
            String message;
            boolean ok = false;
            try {
                RaceStore store = new RaceStore(a);
                if (clearFirst) {
                    store.clearRace();
                    prefs.resetRaceSetup(); // new race starts from the defaults
                }
                StartListSync.Result r = StartListSync.download(prefs, store);
                store.close();
                message = a.getString(R.string.sync_done, r.racers, r.waves);
                ok = true;
            } catch (Exception e) {
                message = a.getString(R.string.sync_failed, e.getMessage());
            }
            final String toastText = message;
            final boolean ready = ok;
            a.runOnUiThread(() -> {
                Toast.makeText(a, toastText, Toast.LENGTH_LONG).show();
                if (ready && onReady != null) onReady.run();
            });
        }).start();
    }
}
