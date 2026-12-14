package com.velogrip.rfid;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.widget.TextView;

import com.velogrip.rfid.db.RaceStore;
import com.velogrip.rfid.net.Uploader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;
import java.util.Locale;

/**
 * Home (VeloGrip Next). The race to time comes first, in one card:
 *   • a race already on this tablet — carry on with it (back to timing if its
 *     gun has fired, to setup if not, to results once finished);
 *   • otherwise the account's next race, fetched with the saved login, one tap
 *     from paired + downloaded + into setup;
 *   • otherwise a prompt to sign in.
 * Below it: pick another race, a start list from a file, checkpoint mode.
 * Replaces the classic home's "time a race / race data" menu, the archive and
 * "race without start list".
 */
public class MainActivity extends BaseActivity {

    private Prefs prefs;
    private TextView cardLabel, cardTitle, cardSub, cardAction;
    /** Bumped on every refresh, so a slow fetch from an earlier visit can't
     *  overwrite what the card shows now. */
    private int refreshSeq;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        prefs = new Prefs(this);

        cardLabel = findViewById(R.id.homeCardLabel);
        cardTitle = findViewById(R.id.homeCardTitle);
        cardSub = findViewById(R.id.homeCardSub);
        cardAction = findViewById(R.id.homeCardAction);

        findViewById(R.id.navSettings).setOnClickListener(v ->
                startActivity(new Intent(this, SettingsActivity.class)));
        findViewById(R.id.rowPickRace).setOnClickListener(v ->
                startActivity(new Intent(this, DownloadRacesActivity.class)));
        findViewById(R.id.rowFromFile).setOnClickListener(v ->
                startActivity(new Intent(this, SelectStartListActivity.class)));
        findViewById(R.id.rowJoinCheckpoint).setOnClickListener(v ->
                startActivity(new Intent(this, JoinCheckpointActivity.class)));

        showVersion();
        requestNeededPermissions();
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyRoleUi(); // reflect the account that just signed in (e.g. via Join)
        showAccount();
        refreshCard();
    }

    // ---- the race card ----

    private void refreshCard() {
        final int seq = ++refreshSeq;
        Local local = readLocal();
        if (local != null && !local.finished) {
            showLocal(local);
            return;
        }
        // Nothing to carry on with here: look for the account's next race.
        if (prefs.serverUrl().isEmpty() || prefs.accountEmail().isEmpty() || prefs.accountPass().isEmpty()) {
            if (local != null) showLocal(local); else showSignIn();
            return;
        }
        if (local != null) showLocal(local); // a finished race shows until the fetch answers
        else showCard(getString(R.string.home_next_race), getString(R.string.home_loading), "", null, null);
        final String server = prefs.serverUrl(), mail = prefs.accountEmail(), pass = prefs.accountPass();
        new Thread(() -> {
            JSONObject next = null;
            boolean failed = false;
            try {
                JSONObject session = new JSONObject(Uploader.login(server, mail, pass));
                JSONArray races = new JSONObject(Uploader.myRaces(server, session.getString("token")))
                        .getJSONArray("races");
                next = nextRace(races);
            } catch (Exception e) {
                failed = true;
            }
            final JSONObject race = next;
            final boolean err = failed;
            runOnUiThread(() -> {
                if (seq != refreshSeq || isFinishing()) return;
                if (race != null && (local == null || race.optInt("id") != prefs.contestId())) {
                    showNextRace(race, mail);
                } else if (local != null) {
                    showLocal(local);
                } else if (err) {
                    showSignIn();
                } else {
                    showCard(getString(R.string.home_next_race), getString(R.string.home_no_upcoming), "",
                            getString(R.string.home_pick_race),
                            () -> startActivity(new Intent(this, DownloadRacesActivity.class)));
                }
            });
        }).start();
    }

    /** What this tablet holds: the paired race's name, riders, waves and
     *  whether its gun has fired / its results were finalised. Null if none. */
    private static final class Local {
        String title; int riders; int waves; boolean started; boolean finished;
    }

    private Local readLocal() {
        if (prefs.contestTitle().isEmpty()) return null;
        RaceStore store = new RaceStore(this);
        try {
            int riders = store.racerCount();
            if (riders == 0) return null;
            Local l = new Local();
            l.title = prefs.contestTitle();
            l.riders = riders;
            List<RaceStore.Wave> waves = store.waves();
            // Named waves only: a mass gun is kept as a wave with no name.
            l.waves = 0;
            for (RaceStore.Wave w : waves) if (!w.name.isEmpty()) l.waves++;
            for (RaceStore.Wave w : waves) if (w.startedAtMs != null) l.started = true;
            l.finished = prefs.raceFinalized();
            return l;
        } finally {
            store.close();
        }
    }

    private void showLocal(Local l) {
        String sub = l.waves > 1
                ? getString(R.string.home_riders_waves, l.riders, l.waves)
                : getString(R.string.home_riders, l.riders);
        if (l.finished) {
            showCard(getString(R.string.home_finished_here), l.title, sub, getString(R.string.home_view_results),
                    () -> startActivity(new Intent(this, ViewResultsActivity.class)));
        } else if (l.started) {
            showCard(getString(R.string.home_in_progress), l.title, sub, getString(R.string.home_back_to_timing),
                    () -> startActivity(new Intent(this, RaceTimingActivity.class)));
        } else {
            showCard(getString(R.string.home_on_tablet), l.title, sub, getString(R.string.home_setup_race),
                    () -> startActivity(new Intent(this, RaceSetupActivity.class)));
        }
    }

    private void showNextRace(JSONObject race, String mail) {
        StringBuilder sub = new StringBuilder(when(race.optString("start_at")));
        if (!race.optString("location").isEmpty()) sub.append(" · ").append(race.optString("location"));
        sub.append(" · ").append(getString(R.string.home_riders, race.optInt("racer_count")));
        showCard(getString(R.string.home_next_race), race.optString("title"), sub.toString(),
                getString(R.string.home_setup_race), () -> {
                    cardAction.setEnabled(false);
                    cardAction.setText(R.string.home_downloading);
                    RaceDownload.pick(this, prefs, race, mail, () -> {
                        cardAction.setEnabled(true);
                        startActivity(new Intent(this, RaceSetupActivity.class));
                    });
                });
    }

    private void showSignIn() {
        showCard(getString(R.string.home_next_race), getString(R.string.home_sign_in_title), "",
                getString(R.string.home_sign_in),
                () -> startActivity(new Intent(this, DownloadRacesActivity.class)));
    }

    private void showCard(String label, String title, String sub, String action, Runnable onAction) {
        cardLabel.setText(label);
        cardTitle.setText(title);
        cardSub.setText(sub);
        cardSub.setVisibility(sub.isEmpty() ? View.GONE : View.VISIBLE);
        cardAction.setEnabled(true);
        if (action == null) {
            cardAction.setVisibility(View.GONE);
        } else {
            cardAction.setVisibility(View.VISIBLE);
            cardAction.setText(action);
            cardAction.setOnClickListener(v -> onAction.run());
        }
    }

    /** The race to time next: of those not finished or archived, the soonest
     *  that hasn't started yet (from today on), else the latest that has —
     *  a race scheduled for this morning and not yet timed is still "next". */
    static JSONObject nextRace(JSONArray races) {
        String today = new java.text.SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new java.util.Date());
        JSONObject upcoming = null, recent = null;
        for (int i = 0; i < races.length(); i++) {
            JSONObject r = races.optJSONObject(i);
            if (r == null) continue;
            String status = r.optString("status");
            if ("finished".equals(status) || "archived".equals(status)) continue;
            String at = r.optString("start_at");
            if (at.compareTo(today) >= 0) {
                if (upcoming == null || at.compareTo(upcoming.optString("start_at")) < 0) upcoming = r;
            } else if (recent == null || at.compareTo(recent.optString("start_at")) > 0) {
                recent = r;
            }
        }
        return upcoming != null ? upcoming : recent;
    }

    /** "Sat 5 Dec · 08:30" in the device's locale and time zone. */
    private static String when(String iso) {
        try {
            java.text.SimpleDateFormat in = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
            in.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            java.util.Date d = in.parse(iso.length() >= 19 ? iso.substring(0, 19) : iso);
            return new java.text.SimpleDateFormat("EEE d MMM · HH:mm", Locale.getDefault()).format(d);
        } catch (Exception e) {
            return iso.length() >= 10 ? iso.substring(0, 10) : iso;
        }
    }

    // ---- footer, role, permissions ----

    private void showAccount() {
        ((TextView) findViewById(R.id.homeAccount)).setText(prefs.accountPass().isEmpty()
                ? getString(R.string.home_not_signed_in)
                : getString(R.string.home_signed_in, prefs.accountEmail()));
    }

    // Version AND build number: versionCode is the repo's commit count, so it
    // tells two APKs apart when versionName does not.
    private void showVersion() {
        TextView version = findViewById(R.id.versionLabel);
        String name = "";
        long build = 0;
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            name = info.versionName;
            build = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? info.getLongVersionCode()
                    : info.versionCode; // deprecated from API 28, and minSdk is 26
        } catch (PackageManager.NameNotFoundException ignored) { }
        version.setText(build > 0
                ? getString(R.string.chip_timing_version_build, name, String.valueOf(build))
                : getString(R.string.chip_timing_version, name));
    }

    // Marshals only operate checkpoints: hide the race card and race rows.
    private void applyRoleUi() {
        boolean marshal = "marshal".equals(prefs.accountRole());
        findViewById(R.id.organizerSection).setVisibility(marshal ? View.GONE : View.VISIBLE);
    }

    private void requestNeededPermissions() {
        java.util.ArrayList<String> wanted = new java.util.ArrayList<>();
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            wanted.add(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                != PackageManager.PERMISSION_GRANTED) {
            wanted.add("android.permission.POST_NOTIFICATIONS");
        }
        if (!wanted.isEmpty()) {
            requestPermissions(wanted.toArray(new String[0]), 1);
        }
    }
}
