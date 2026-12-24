package com.velogrip.rfid;

import android.content.Intent;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import com.velogrip.rfid.db.RaceStore;

import java.util.LinkedHashSet;

/**
 * Race setup (VeloGrip Next) — one screen for what the tablet decides about a
 * race: its name, how the field starts (mass or per-wave guns), the laps each
 * distance rides, lap recording, the MTB leader rule and timing precision.
 *
 * It replaces the classic wizard's Race setup, Lap setup, Distance setup and
 * lap-count picker, and makes Category setup, Racer setup and Results options
 * unnecessary: categories, genders and result splits come from the website.
 * The one thing Racer setup decided that still matters on the tablet — a
 * numeric or alphanumeric bib keyboard — is read off the start list itself.
 */
public class RaceSetupActivity extends BaseActivity {

    public static final String TYPE_MASS = "mass";
    public static final String TYPE_WAVE = "wave";

    /**
     * The start type in force. The operator's choice when there is one; with
     * none yet — every freshly loaded race, since loading resets the setup —
     * it follows the start list: two or more named waves is a wave start, one
     * or none a mass start. Loading a race with wave1 and wave2 used to open
     * as a mass start, to be switched by hand every time.
     */
    public static String startType(Prefs prefs, int namedWaves) {
        String chosen = prefs.startType();
        if (TYPE_WAVE.equals(chosen)) return namedWaves > 0 ? TYPE_WAVE : TYPE_MASS;
        if (TYPE_MASS.equals(chosen)) return TYPE_MASS;
        return namedWaves >= 2 ? TYPE_WAVE : TYPE_MASS;
    }

    private static final int MAX_LAPS = 50;

    private Prefs prefs;
    private TextView mass, wave;
    private int waveCount;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_race_setup);
        prefs = new Prefs(this);

        WizardNav.attach(this, WizardNav.RACE_SETUP);
        findViewById(R.id.backButton).setOnClickListener(v -> finish());
        // Next: the Reader screen (chip timing on/off is chosen there now).
        findViewById(R.id.setupNext).setOnClickListener(v ->
                startActivity(new Intent(this, ChipTimingActivity.class)));

        // Name
        TextView name = findViewById(R.id.raceName);
        name.setText(prefs.contestTitle());
        findViewById(R.id.editName).setOnClickListener(v -> {
            EditText input = new EditText(this);
            input.setText(prefs.contestTitle());
            input.setSelection(input.getText().length());
            new android.app.AlertDialog.Builder(this)
                    .setTitle(R.string.race_name_label)
                    .setView(input)
                    .setPositiveButton(android.R.string.ok, (d, w) -> {
                        prefs.setContestTitle(input.getText().toString());
                        name.setText(prefs.contestTitle());
                    })
                    .setNegativeButton(android.R.string.cancel, null)
                    .show();
        });

        // Start type
        RaceStore store = new RaceStore(this);
        // Named waves only: a mass gun is kept as a wave with no name (""),
        // which is not a wave of the start list.
        waveCount = 0;
        for (RaceStore.Wave w : store.waves()) if (!w.name.isEmpty()) waveCount++;
        store.close();
        mass = findViewById(R.id.typeMass);
        wave = findViewById(R.id.typeWave);
        wave.setText(getString(R.string.rs_waves, waveCount));
        mass.setOnClickListener(v -> selectStart(TYPE_MASS));
        wave.setOnClickListener(v -> {
            if (waveCount == 0) {
                Toast.makeText(this, R.string.rs_no_waves, Toast.LENGTH_LONG).show();
                return;
            }
            selectStart(TYPE_WAVE);
        });
        selectStart(startType(prefs, waveCount));

        // Options. Marking timing dirty is what lets this device upload the
        // switch; without it a tablet that has not re-synced could push a
        // stale copy over the website.
        Switch laps = findViewById(R.id.swRecordLaps);
        laps.setChecked(prefs.recordLaps());
        laps.setOnCheckedChangeListener((b, on) -> { prefs.setRecordLaps(on); prefs.setTimingDirty(true); });

        // The leader-ends-race rule is MTB-XCO only.
        findViewById(R.id.rowLeaderEnds).setVisibility(prefs.isMtbXco() ? View.VISIBLE : View.GONE);
        Switch leader = findViewById(R.id.swLeaderEnds);
        leader.setChecked(prefs.leaderEndsRace());
        leader.setOnCheckedChangeListener((b, on) -> { prefs.setLeaderEndsRace(on); prefs.setTimingDirty(true); });

        TextView precision = findViewById(R.id.precisionValue);
        precision.setText(precisionLabel(prefs.timingDecimals()));
        findViewById(R.id.rowPrecision).setOnClickListener(v -> {
            String[] labels = {precisionLabel(0), precisionLabel(1), precisionLabel(2), precisionLabel(3)};
            new android.app.AlertDialog.Builder(this)
                    .setTitle(R.string.rs_times_to)
                    .setSingleChoiceItems(labels, prefs.timingDecimals(), (d, which) -> {
                        prefs.setTimingDecimals(which);
                        precision.setText(precisionLabel(which));
                        d.dismiss();
                    })
                    .show();
        });

        matchBibKeyboard();
    }

    @Override
    protected void onResume() {
        super.onResume();
        renderDistances(); // the start list may have changed on another screen
    }

    private void selectStart(String type) {
        prefs.setStartType(type);
        style(mass, TYPE_MASS.equals(type));
        style(wave, TYPE_WAVE.equals(type));
    }

    private void style(TextView button, boolean on) {
        button.setBackgroundResource(on ? R.drawable.bg_segment_on : R.drawable.bg_segment);
        button.setTextColor(on ? 0xFF111111 : getColor(R.color.text_muted));
    }

    /** One row per distance on the start list, each with its lap count and
     *  − / + to change it. A start list without distances gets one row for
     *  the whole field. */
    private void renderDistances() {
        LinearLayout box = findViewById(R.id.distancesBox);
        box.removeAllViews();
        RaceStore store = new RaceStore(this);
        LinkedHashSet<String> distances = new LinkedHashSet<>();
        for (RaceStore.Racer r : store.racers()) {
            if (!r.distance.isEmpty()) distances.add(r.distance);
        }
        if (distances.isEmpty()) distances.add("");
        // More than one distance means results per distance (the classic Lap
        // setup asked; the start list answers it).
        prefs.setMultiDistance(distances.size() > 1);
        for (String distance : distances) box.addView(distanceRow(distance, store.lapsFor(distance)));
        store.close();
    }

    private View distanceRow(final String distance, int laps) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackgroundResource(R.drawable.bg_home_row);
        row.setPadding(dp(14), dp(8), dp(8), dp(8));
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rlp.topMargin = dp(6);
        row.setLayoutParams(rlp);

        TextView name = new TextView(this);
        name.setText(distance.isEmpty() ? getString(R.string.mass_race_label) : distance);
        name.setTextColor(getColor(R.color.text_primary));
        name.setTextSize(18);
        name.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        row.addView(name);

        final TextView count = new TextView(this);
        count.setText(String.valueOf(laps));
        count.setTextColor(getColor(R.color.text_primary));
        count.setTextSize(20);
        count.setTypeface(null, android.graphics.Typeface.BOLD);
        count.setGravity(Gravity.CENTER);
        count.setMinWidth(dp(40));

        row.addView(stepButton("−", () -> changeLaps(distance, count, -1)));
        row.addView(count);
        row.addView(stepButton("+", () -> changeLaps(distance, count, +1)));
        return row;
    }

    private TextView stepButton(String label, Runnable onTap) {
        TextView b = new TextView(this);
        b.setText(label);
        b.setTextSize(22);
        b.setTypeface(null, android.graphics.Typeface.BOLD);
        b.setTextColor(getColor(R.color.text_primary));
        b.setGravity(Gravity.CENTER);
        b.setBackgroundResource(R.drawable.bg_segment);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(44), dp(44));
        b.setLayoutParams(lp);
        b.setOnClickListener(v -> onTap.run());
        return b;
    }

    private void changeLaps(String distance, TextView count, int delta) {
        RaceStore store = new RaceStore(this);
        int laps = Math.max(1, Math.min(MAX_LAPS, store.lapsFor(distance) + delta));
        store.setLaps(distance, laps);
        store.close();
        prefs.addLapsPending(distance, laps); // the website is to score it the same way
        count.setText(String.valueOf(laps));
    }

    /** Numeric bibs get the number pad for manual entry; a start list with any
     *  letter in a bib gets the full keyboard. Read from the start list rather
     *  than asked, which is what the classic Racer setup screen did. */
    private void matchBibKeyboard() {
        RaceStore store = new RaceStore(this);
        boolean alpha = false;
        for (RaceStore.Racer r : store.racers()) {
            if (r.bib != null && !r.bib.isEmpty() && !r.bib.matches("\\d+")) { alpha = true; break; }
        }
        store.close();
        if (alpha != prefs.bibAlphanumeric()) {
            prefs.setRacerSetup(prefs.requireName(), prefs.requireBib(), alpha,
                    prefs.requireCategory(), prefs.requireGender());
        }
    }

    private String precisionLabel(int d) {
        switch (d) {
            case 0: return getString(R.string.precision_1s);
            case 2: return getString(R.string.precision_001);
            case 3: return getString(R.string.precision_0001);
            default: return getString(R.string.precision_01);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
