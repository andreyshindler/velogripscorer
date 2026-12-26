package com.velogrip.rfid;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.NumberPicker;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import java.util.Locale;

/**
 * Reader (VeloGrip Next) — everything about the chip reader on one screen:
 * chip timing on/off and the protocol (formerly Hardware setup), then, as
 * before, the reader address, scan, live status and test, the chip-detection
 * windows, sounds and chip options. Options that were shown but never
 * implemented (partial chip ID, chip start time, check-in, detect popup) are
 * gone.
 *
 * Originally: Chip Timing — the reader configuration reached from Hardware Setup. Sets the
 * reader IP, scans for readers, and holds the chip-detection settings. The two
 * mm:ss timers drive the on-device results (start suppression and minimum lap
 * gap); "Test connection" opens a socket to the reader to confirm it answers.
 */
public class ChipTimingActivity extends BaseActivity {

    private Prefs prefs;
    private TextView systemValue;
    private EditText readerHost, chipsPerRacer, suppress, lapGap, antennaPower, rollCall;
    private android.widget.Switch rollCallOn;
    private Switch chipIdBib, startBeepLong;
    private TextView readerStatus;
    // Set as soon as BridgeService tells us the reader state, so a race in
    // progress is never probed behind its back — see onResume.
    private boolean heardFromService;
    // Re-checking keeps running while this screen is in front, so pulling or
    // replugging the reader's cable shows up on its own.
    private boolean onScreen, probing;
    private static final long RECHECK_MS = 2000;
    private final android.os.Handler ui = new android.os.Handler(android.os.Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_chip_timing);
        prefs = new Prefs(this);

        WizardNav.attach(this, WizardNav.CHIP_TIMING);
        findViewById(R.id.backButton).setOnClickListener(v -> finish());
        // Two tabs so neither scrolls: the reader and timing, and the sounds.
        findViewById(R.id.tabReader).setOnClickListener(v -> showTab(0));
        findViewById(R.id.tabSounds).setOnClickListener(v -> showTab(1));
        showTab(lastTab);
        // Next opens the console, which holds Start race until the gun: the
        // start list is one tap away from there, not a step on the way.
        findViewById(R.id.readerNext).setOnClickListener(v -> {
            save();
            startActivity(new Intent(this, RaceTimingActivity.class)); // starts from the console
        });

        // Chip timing on/off (was Hardware setup): off = riders are timed by
        // tapping bibs only, and the reader settings below don't apply.
        Switch chipOn = findViewById(R.id.swChipTiming);
        chipOn.setChecked(prefs.chipTiming());
        applyChipTiming(prefs.chipTiming());
        chipOn.setOnCheckedChangeListener((b, on) -> { prefs.setChipTiming(on); applyChipTiming(on); });

        // The reader's protocol (was Hardware setup's "chip timing system").
        findViewById(R.id.chipSystemBox).setOnClickListener(v -> pickProtocol());

        systemValue = findViewById(R.id.systemValue);
        readerHost = findViewById(R.id.readerHost);
        readerStatus = findViewById(R.id.readerStatus);
        readerStatus.setOnClickListener(v -> checkReader());   // tap to re-check
        // Re-check when the operator finishes typing a new IP, not on every
        // keystroke — each check opens a real connection to the reader.
        readerHost.setOnFocusChangeListener((v, hasFocus) -> {
            if (hasFocus) return;
            String typed = readerHost.getText().toString().trim();
            if (typed.equals(prefs.readerHost())) return;
            prefs.saveReaderHostPort(typed, prefs.readerPort());
            checkReader();
        });
        chipsPerRacer = findViewById(R.id.chipsPerRacer);
        suppress = findViewById(R.id.suppress);
        lapGap = findViewById(R.id.lapGap);
        antennaPower = findViewById(R.id.antennaPower);
        chipIdBib = findViewById(R.id.swChipIdBib);
        startBeepLong = findViewById(R.id.swStartBeepLong);

        readerHost.setText(prefs.readerHost());
        chipsPerRacer.setText(String.valueOf(prefs.chipsPerRacer()));
        suppress.setText(mmss(prefs.suppressSecs()));
        lapGap.setText(mmss(prefs.lapGapSecs()));
        rollCall = findViewById(R.id.rollCall);
        rollCallOn = findViewById(R.id.rollCallOn);
        boolean rollCallEnabled = prefs.rollCallSecs() > 0;
        rollCallOn.setChecked(rollCallEnabled);
        rollCall.setText(mmss(rollCallEnabled ? prefs.rollCallSecs() : 120)); // default 2:00 when re-enabled
        rollCall.setEnabled(rollCallEnabled);
        rollCall.setAlpha(rollCallEnabled ? 1f : 0.4f); // grayed out while the toggle is off
        final View rollCallHint = findViewById(R.id.rollCallHint);
        rollCallHint.setVisibility(rollCallEnabled ? View.VISIBLE : View.GONE);
        rollCallOn.setOnCheckedChangeListener((b, checked) -> {
            rollCall.setEnabled(checked);
            rollCall.setAlpha(checked ? 1f : 0.4f);
            rollCallHint.setVisibility(checked ? View.VISIBLE : View.GONE);
        });
        // Start suppression and the minimum lap gap were read-only here, because
        // the device could not send them back: a download overwrote them and the
        // published results were scored with the server's copy, so editing them
        // only looked like it worked. The device is an author of both now — it
        // uploads them and a pending edit survives a sync — so they are editable,
        // and the operator can set them at the mat without a laptop.
        makeScrollable(suppress, R.string.no_detect_after_start);
        makeScrollable(lapGap, R.string.no_redetect_after_lap);
        // Set these timers with a scroll-wheel picker instead of typing.
        makeScrollable(rollCall, R.string.rollcall_window_hint);
        // Chips per racer is 1 or 2 (single chip, or two chips merged by bib).
        makeNumberScrollable(chipsPerRacer, 1, 2, R.string.chips_per_racer);
        antennaPower.setText(String.valueOf(prefs.antennaPower()));
        chipIdBib.setChecked(prefs.chipIdEqualsBib());
        startBeepLong.setChecked(prefs.startBeepLong());
        final Switch btOnly = findViewById(R.id.swBluetoothOnly);
        btOnly.setChecked(prefs.bluetoothOnly());
        btOnly.setOnCheckedChangeListener((b, on) -> { prefs.setBluetoothOnly(on); showSpeaker(); });
        final Switch startHorn = findViewById(R.id.swStartHorn), beepOnRead = findViewById(R.id.swBeepOnRead);
        final View longRow = findViewById(R.id.rowStartBeepLong); // the horn's shape: nothing without it
        startHorn.setChecked(prefs.startHorn());
        longRow.setAlpha(prefs.startHorn() ? 1f : 0.4f);
        startHorn.setOnCheckedChangeListener((b, on) -> {
            prefs.setStartHorn(on);
            longRow.setAlpha(on ? 1f : 0.4f);
        });
        beepOnRead.setChecked(prefs.beepOnRead());
        beepOnRead.setOnCheckedChangeListener((b, on) -> prefs.setBeepOnRead(on));

        final android.widget.SeekBar beepVolume = findViewById(R.id.beepVolume);
        final TextView beepVolumeLabel = findViewById(R.id.beepVolumeLabel);
        beepVolume.setProgress(prefs.beepVolume());
        setupBeepSound();
        setupSpeakBib();
        final android.widget.Switch finishSw = findViewById(R.id.swAnnounceFinish);
        if (finishSw != null) {
            finishSw.setChecked(prefs.announceFinish());
            finishSw.setOnCheckedChangeListener((b, on) -> {
                prefs.setAnnounceFinish(on);
                if (on) saySample(true);
            });
        }
        final android.widget.Switch winnerSw = findViewById(R.id.swAnnounceWinner);
        if (winnerSw != null) {
            winnerSw.setChecked(prefs.announceWinner());
            winnerSw.setOnCheckedChangeListener((b, on) -> prefs.setAnnounceWinner(on));
        }
        final android.widget.Switch onCourseSw = findViewById(R.id.swAnnounceOnCourse);
        final TextView everyValue = findViewById(R.id.onCourseEveryValue);
        if (onCourseSw != null && everyValue != null) {
            onCourseSw.setChecked(prefs.announceOnCourse());
            onCourseSw.setOnCheckedChangeListener((b, on) -> prefs.setAnnounceOnCourse(on));
            everyValue.setText(OnCourseCall.everyLabel(this, prefs.onCourseEveryMin()));
            findViewById(R.id.rowOnCourseEvery).setOnClickListener(v -> {
                final int[] mins = {3, 5, 10};
                String[] labels = new String[mins.length];
                int checked = 1;
                for (int i = 0; i < mins.length; i++) {
                    labels[i] = OnCourseCall.everyLabel(this, mins[i]);
                    if (mins[i] == prefs.onCourseEveryMin()) checked = i;
                }
                new android.app.AlertDialog.Builder(this)
                        .setTitle(R.string.on_course_every_label)
                        .setSingleChoiceItems(labels, checked, (d, which) -> {
                            prefs.setOnCourseEveryMin(mins[which]);
                            everyValue.setText(labels[which]);
                            d.dismiss();
                        })
                        .show();
            });
        }
        setupVoice();
        beepVolumeLabel.setText(prefs.beepVolume() + "%");
        beepVolume.setOnSeekBarChangeListener(new android.widget.SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(android.widget.SeekBar sb, int p, boolean fromUser) {
                beepVolumeLabel.setText(p + "%");
            }
            @Override public void onStartTrackingTouch(android.widget.SeekBar sb) { }
            @Override public void onStopTrackingTouch(android.widget.SeekBar sb) {
                previewBeep(sb.getProgress()); // hear the chosen loudness
            }
        });

        View scan = findViewById(R.id.scanReader);
        scan.setOnClickListener(v -> {
            save(); // persist the typed IP/port before scanning
            startActivity(new Intent(this, ScanReaderActivity.class));
        });

        findViewById(R.id.rowProgramChips).setOnClickListener(v -> {
            save();
            startActivity(new Intent(this, ProgramChipsActivity.class));
        });

        findViewById(R.id.navTest).setOnClickListener(v -> testConnection());
    }

    /** While a race is running BridgeService owns the reader and publishes its
     *  state; reflect that instead of connecting, so this screen can never take
     *  the reader's single client slot out from under a live race. */
    private final BroadcastReceiver bridgeReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) {
            heardFromService = true;
            // Carry the clock state through: whether reads are being stamped
            // when the tag crossed or merely when we parsed them is invisible
            // otherwise, and it is the difference between a real finish time
            // and an approximate one.
            clockState = i.getStringExtra(BridgeService.EXTRA_READER_CLOCK);
            showReader(i.getBooleanExtra(BridgeService.EXTRA_READER_CONNECTED, false),
                    prefs.readerHost() + ":" + prefs.readerPort());
        }
    };

    @Override
    protected void onResume() {
        super.onResume();
        systemValue.setText(protocolLabel(prefs.protocol()));
        readerHost.setText(prefs.readerHost());

        ((android.media.AudioManager) getSystemService(AUDIO_SERVICE)).registerAudioDeviceCallback(speakers, ui);
        showSpeaker();

        heardFromService = false;
        onScreen = true;
        registerReceiver(bridgeReceiver, new IntentFilter(BridgeService.ACTION_STATUS));
        readerStatus.setText(R.string.connecting);
        readerStatus.setTextColor(getColor(R.color.text_muted));
        // Give the service a moment to answer. Only if it doesn't — the normal
        // setup case, where it isn't running at all — do we connect ourselves.
        ui.postDelayed(() -> { if (!heardFromService) checkReader(); }, 900);
    }

    /** A Bluetooth speaker came or went while this screen is open. */
    private final android.media.AudioDeviceCallback speakers = new android.media.AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(android.media.AudioDeviceInfo[] d) { showSpeaker(); }
        @Override public void onAudioDevicesRemoved(android.media.AudioDeviceInfo[] d) { showSpeaker(); }
    };

    /** Where the sounds come out right now. */
    private void showSpeaker() {
        TextView s = findViewById(R.id.speakerStatus);
        if (s == null) return;
        android.media.AudioDeviceInfo d = Speaker.bluetooth(this);
        String name = d == null || d.getProductName() == null ? "" : d.getProductName().toString().trim();
        if (d == null) s.setText(R.string.speaker_none);
        else s.setText(getString(prefs.bluetoothOnly() ? R.string.speaker_alone : R.string.speaker_both,
                name.isEmpty() ? "Bluetooth" : name));
        s.setTextColor(d != null && prefs.bluetoothOnly() ? 0xFF3FAE50 : getColor(R.color.text_muted));
    }

    @Override
    protected void onPause() {
        super.onPause();
        ((android.media.AudioManager) getSystemService(AUDIO_SERVICE)).unregisterAudioDeviceCallback(speakers);
        onScreen = false;               // stops the re-check loop rescheduling
        ui.removeCallbacksAndMessages(null);
        try { unregisterReceiver(bridgeReceiver); } catch (IllegalArgumentException ignored) { }
    }

    /** Ask the reader whether it is there, and say so on screen. Connects,
     *  reports, and releases at once: an LLRP reader takes one client, so
     *  holding it would lock out Program Chips and the race service.
     *
     *  Reschedules itself while the screen is in front, so unplugging or
     *  replugging the cable is picked up without leaving and coming back. The
     *  next check is booked when this one FINISHES rather than on a fixed tick,
     *  so two probes can never overlap: connected, a round trip is a few
     *  milliseconds; unreachable, it is the 5 s connect timeout, and the loop
     *  paces itself to that instead of piling up. */
    private void checkReader() {
        if (heardFromService || probing) return;   // a running race owns the answer
        if (BridgeService.active) {                // timing runs: never take its reader
            readerStatus.setText(R.string.reader_in_use_by_console);
            readerStatus.setTextColor(0xFF5CC96B);
            return;
        }
        probing = true;
        final ChipProgrammer probe = new ChipProgrammer(this, prefs,
                (message, connected) -> runOnUiThread(() -> showReader(connected, message)));
        new Thread(() -> {
            try { probe.connect(); } finally { probe.close(); }
            runOnUiThread(() -> {
                probing = false;
                if (onScreen && !heardFromService) ui.postDelayed(this::checkReader, RECHECK_MS);
            });
        }).start();
    }

    private String clockState;

    private void showReader(boolean connected, String message) {
        String text = connected ? getString(R.string.connected_reader, message)
                : wifiReasonOr(message);
        if (clockState != null && !clockState.isEmpty()) text = text + "\n" + clockState;
        readerStatus.setText(text);
        readerStatus.setTextColor(connected ? 0xFF5CC96B : 0xFFFF8A80);
    }

    /** Why the reader did not answer, in the operator's terms.
     *
     *  With the reader on WiFi, a failed probe reports the symptom — "failed to
     *  connect to /192.168.0.8 … from /192.168.1.122" — when ReaderWifi already
     *  knows the cause. Say the cause instead.
     *
     *  Only when a hold was actually requested: without one the operator may be
     *  on the reader's AP through Android's own WiFi settings, or on the cable,
     *  and there the socket error IS the useful message. A hold that is up and
     *  still cannot reach the reader also keeps the socket error — the network
     *  is fine and the reader itself is the problem, which is worth saying. */
    private String wifiReasonOr(String socketError) {
        if (!ReaderWifi.isActive()) return socketError;
        switch (ReaderWifi.state()) {
            case ReaderWifi.CONNECTING: return getString(R.string.wifi_connecting, ReaderWifi.ssid());
            case ReaderWifi.FAILED:     return getString(R.string.log_wifi_unavailable);
            case ReaderWifi.LOST:       return getString(R.string.log_wifi_lost);
            default:                    return socketError;
        }
    }

    /** The same check the indicator runs, with the reason spelled out in a toast.
     *
     *  This used to open a bare `new Socket()`, which rides Android's default
     *  network. With the reader on a router that has no internet uplink, the
     *  tablet keeps WiFi as default and the connection leaves on the wrong
     *  interface — so a reader that was plugged in and working reported a
     *  failure every time. ChipProgrammer binds to the interface on the
     *  reader's own subnet (ReaderNet.pickForHost) and speaks LLRP, so a pass
     *  here means a reader actually answered. */
    private void testConnection() {
        save();
        if (BridgeService.active) {
            Toast.makeText(this, R.string.reader_in_use_by_console, Toast.LENGTH_LONG).show();
            return;
        }
        if (Prefs.PROTOCOL_DEMO.equals(prefs.protocol())) {
            Toast.makeText(this, R.string.test_demo_ok, Toast.LENGTH_LONG).show();
            checkReader();
            return;
        }
        if (prefs.readerHost().isEmpty()) {
            Toast.makeText(this, R.string.reader_needs_config, Toast.LENGTH_LONG).show();
            return;
        }
        Toast.makeText(this, R.string.test_connecting, Toast.LENGTH_SHORT).show();
        final int port = prefs.readerPort();
        final ChipProgrammer probe = new ChipProgrammer(this, prefs, (message, connected) ->
                runOnUiThread(() -> {
                    showReader(connected, message);
                    Toast.makeText(this, connected
                            ? getString(R.string.test_reader_ok, prefs.readerHost(), port)
                            : getString(R.string.test_reader_failed, message),
                            Toast.LENGTH_LONG).show();
                }));
        new Thread(() -> {
            try { probe.connect(); } finally { probe.close(); }
        }).start();
    }

    private void save() {
        prefs.saveReaderHostPort(readerHost.getText().toString().trim(), prefs.readerPort());
        final int newSuppress = parseMmss(suppress.getText().toString());
        final int newLapGap = parseMmss(lapGap.getText().toString());
        // Only a real change marks the settings as ours to upload. Opening the
        // screen and saving something else must not make this device start
        // asserting timing settings it was merely told by the last sync.
        if (newSuppress != prefs.suppressSecs() || newLapGap != prefs.lapGapSecs()) {
            prefs.setTimingDirty(true);
        }
        prefs.saveChipTiming(
                chipIdBib.isChecked(),
                intOf(chipsPerRacer.getText().toString(), 2),
                newSuppress,
                newLapGap,
                intOf(antennaPower.getText().toString(), 100),
                rollCallOn.isChecked() ? parseMmss(rollCall.getText().toString()) : 0);
        prefs.setStartBeepLong(startBeepLong.isChecked());
        prefs.setBeepVolume(((android.widget.SeekBar) findViewById(R.id.beepVolume)).getProgress());
    }

    /** Bib numbers out loud: on/off, and turning it on reads a sample number
     *  so the operator hears the voice (and learns if there is no Hebrew one). */
    private void setupSpeakBib() {
        final android.widget.Switch sw = findViewById(R.id.swSpeakBib);
        if (sw == null) return;
        sw.setChecked(prefs.speakBib());
        sw.setOnCheckedChangeListener((b, on) -> {
            prefs.setSpeakBib(on);
            if (on) saySample(false);
        });
    }

    /** "102", or as a finish "102 סיים", as it will sound. */
    private void saySample(boolean finished) {
        final BibVoice sample = new BibVoice(this);
        sample.say("102", false, finished);
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
            if (sample.isReady() && !sample.hasHebrew()) {
                Toast.makeText(this, R.string.speak_bib_no_hebrew, Toast.LENGTH_LONG).show();
            }
        }, 1500);
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(sample::shutdown, 5000);
    }

    private static final float[] PITCHES = {1f, 0.8f, 0.65f};
    private static final int[] PITCH_LABELS = {R.string.pitch_normal, R.string.pitch_low, R.string.pitch_lower};

    private String voiceSummary(boolean female) {
        String name = prefs.voiceName(female);
        int pi = 0;
        for (int i = 0; i < PITCHES.length; i++) if (Math.abs(PITCHES[i] - prefs.voicePitch(female)) < 0.01f) pi = i;
        return (name.isEmpty() ? getString(R.string.voice_default) : voiceLabel(name)) + " · " + getString(PITCH_LABELS[pi]);
    }

    /** "he-il-x-heb-network" -> "heb-network": the part that tells voices apart. */
    private static String voiceLabel(String name) {
        String s = name.replaceFirst("(?i)^he-il-x-", "").replaceFirst("(?i)^iw-il-x-", "");
        return s.isEmpty() ? name : s;
    }

    /** The voices reading the numbers: one for men (and riders with no gender on
     *  the list), one for women. Each is one of the tablet's Hebrew voices,
     *  then how deep; every choice is heard as it is tapped. */
    private void setupVoice() {
        setupVoice(R.id.rowVoice, R.id.voiceValue, false);
        setupVoice(R.id.rowVoiceF, R.id.voiceValueF, true);
    }

    private void setupVoice(int rowId, int valueId, final boolean female) {
        final TextView value = findViewById(valueId);
        if (value == null) return;
        value.setText(voiceSummary(female));
        findViewById(rowId).setOnClickListener(v -> {
            final BibVoice sample = new BibVoice(this);
            final android.os.Handler ui = new android.os.Handler(android.os.Looper.getMainLooper());
            // The speech engine takes a moment to list its voices.
            ui.postDelayed(new Runnable() {
                int tries = 0;
                @Override public void run() {
                    if (!sample.isReady() && ++tries < 15) { ui.postDelayed(this, 200); return; }
                    final java.util.List<android.speech.tts.Voice> voices = sample.hebrewVoices();
                    final String[] names = new String[voices.size() + 1];
                    final String[] labels = new String[voices.size() + 1];
                    names[0] = ""; labels[0] = getString(R.string.voice_default);
                    int checked = 0;
                    for (int i = 0; i < voices.size(); i++) {
                        android.speech.tts.Voice vo = voices.get(i);
                        names[i + 1] = vo.getName();
                        labels[i + 1] = voiceLabel(vo.getName())
                                + (vo.isNetworkConnectionRequired() ? " " + getString(R.string.voice_needs_internet) : "");
                        if (vo.getName().equals(prefs.voiceName(female))) checked = i + 1;
                    }
                    new android.app.AlertDialog.Builder(ChipTimingActivity.this)
                            .setTitle(female ? R.string.voice_label_f : R.string.voice_label_m)
                            .setSingleChoiceItems(labels, checked, (d, which) -> {
                                prefs.setVoiceName(female, names[which]);
                                sample.say("102", female);
                            })
                            .setPositiveButton(R.string.voice_pitch_next, (d, w) -> pickPitch(sample, value, female))
                            .setNegativeButton(android.R.string.ok, (d, w) -> {
                                value.setText(voiceSummary(female));
                                ui.postDelayed(sample::shutdown, 3000);
                            })
                            .setOnCancelListener(d -> { value.setText(voiceSummary(female)); sample.shutdown(); })
                            .show();
                }
            }, 200);
        });
    }

    private void pickPitch(BibVoice sample, TextView value, boolean female) {
        String[] labels = new String[PITCHES.length];
        int checked = 0;
        for (int i = 0; i < PITCHES.length; i++) {
            labels[i] = getString(PITCH_LABELS[i]);
            if (Math.abs(PITCHES[i] - prefs.voicePitch(female)) < 0.01f) checked = i;
        }
        new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.voice_pitch)
                .setSingleChoiceItems(labels, checked, (d, which) -> {
                    prefs.setVoicePitch(female, PITCHES[which]);
                    sample.say("102", female);
                })
                .setPositiveButton(android.R.string.ok, (d, w) -> {
                    value.setText(voiceSummary(female));
                    new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(sample::shutdown, 3000);
                })
                .setOnCancelListener(d -> { value.setText(voiceSummary(female)); sample.shutdown(); })
                .show();
    }

    /** Pick the rider-beep sound; each choice plays as it is tapped. */
    private void setupBeepSound() {
        final TextView value = findViewById(R.id.beepSoundValue);
        value.setText(LoudBeep.LABELS[LoudBeep.index(prefs)]);
        findViewById(R.id.rowBeepSound).setOnClickListener(v -> {
            String[] labels = new String[LoudBeep.KEYS.length];
            for (int i = 0; i < labels.length; i++) labels[i] = getString(LoudBeep.LABELS[i]);
            new android.app.AlertDialog.Builder(this)
                    .setTitle(R.string.beep_sound)
                    .setSingleChoiceItems(labels, LoudBeep.index(prefs), (d, which) -> {
                        prefs.setBeepSound(LoudBeep.KEYS[which]);
                        value.setText(labels[which]);
                        LoudBeep.preview(this, prefs, prefs.beepVolume()); // hear it
                    })
                    .setPositiveButton(android.R.string.ok, null)
                    .show();
        });
    }

    /** Short beep at the given loudness so the operator can hear the setting. */
    private void previewBeep(int volume) {
        prefs.setBeepVolume(volume); // persist so a Back-out keeps the choice
        LoudBeep.preview(this, prefs, volume); // the same loud beep a rider gets
    }

    private void applyChipTiming(boolean on) {
        View config = findViewById(R.id.readerConfig);
        config.setAlpha(on ? 1f : 0.4f);
        findViewById(R.id.chipTimingOffNote).setVisibility(on ? View.GONE : View.VISIBLE);
    }

    private void pickProtocol() {
        if (!prefs.chipTiming()) return;
        final String[] keys = {Prefs.PROTOCOL_ASCII, Prefs.PROTOCOL_LLRP,
                Prefs.PROTOCOL_UHF, Prefs.PROTOCOL_DEMO};
        final String[] labels = {
                getString(R.string.proto_ascii), getString(R.string.proto_llrp),
                getString(R.string.proto_uhf), getString(R.string.proto_demo)};
        int current = 1; // RFID-LLRP default
        for (int i = 0; i < keys.length; i++) if (keys[i].equals(prefs.protocol())) current = i;
        new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.chip_timing_system)
                .setSingleChoiceItems(labels, current, (dialog, which) -> {
                    prefs.setProtocol(keys[which]);
                    if (Prefs.PROTOCOL_LLRP.equals(keys[which]) && prefs.readerPort() == 6000) {
                        prefs.saveReaderHostPort(prefs.readerHost(), 5084);
                    }
                    systemValue.setText(labels[which]);
                    dialog.dismiss();
                    checkReader();
                })
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    private String protocolLabel(String protocol) {
        if (Prefs.PROTOCOL_LLRP.equals(protocol)) return getString(R.string.proto_llrp);
        if (Prefs.PROTOCOL_UHF.equals(protocol)) return getString(R.string.proto_uhf);
        if (Prefs.PROTOCOL_DEMO.equals(protocol)) return getString(R.string.proto_demo);
        return getString(R.string.proto_ascii);
    }

    /** Turn a time field into a tap-to-open mm:ss scroll-wheel picker. */
    private void makeScrollable(EditText field, int titleRes) {
        field.setFocusable(false);
        field.setClickable(true);
        field.setOnClickListener(v -> showMmssPicker(field, titleRes));
    }

    /** Turn a whole-number field into a tap-to-open scroll-wheel [min..max]. */
    private void makeNumberScrollable(EditText field, int min, int max, int titleRes) {
        field.setFocusable(false);
        field.setClickable(true);
        field.setOnClickListener(v -> {
            float d = getResources().getDisplayMetrics().density;
            NumberPicker picker = new NumberPicker(this);
            picker.setMinValue(min);
            picker.setMaxValue(max);
            picker.setValue(Math.max(min, Math.min(max, intOf(field.getText().toString(), min))));
            LinearLayout box = new LinearLayout(this);
            box.setGravity(Gravity.CENTER);
            int pad = Math.round(16 * d);
            box.setPadding(pad, pad, pad, pad);
            box.addView(picker);
            new android.app.AlertDialog.Builder(this)
                    .setTitle(titleRes)
                    .setView(box)
                    .setPositiveButton(android.R.string.ok,
                            (dlg, w) -> field.setText(String.valueOf(picker.getValue())))
                    .setNegativeButton(android.R.string.cancel, null)
                    .show();
        });
    }

    private void showMmssPicker(EditText field, int titleRes) {
        int total = parseMmss(field.getText().toString());
        float d = getResources().getDisplayMetrics().density;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.HORIZONTAL);
        box.setGravity(Gravity.CENTER);
        int pad = Math.round(16 * d);
        box.setPadding(pad, pad, pad, pad);

        NumberPicker min = new NumberPicker(this);
        min.setMinValue(0);
        min.setMaxValue(59);
        min.setValue(total / 60);
        NumberPicker sec = new NumberPicker(this);
        sec.setMinValue(0);
        sec.setMaxValue(59);
        sec.setValue(total % 60);
        sec.setFormatter(i -> String.format(Locale.US, "%02d", i));

        TextView colon = new TextView(this);
        colon.setText(":");
        colon.setTextSize(26);
        colon.setPadding(pad / 2, 0, pad / 2, 0);

        box.addView(min);
        box.addView(colon);
        box.addView(sec);

        new android.app.AlertDialog.Builder(this)
                .setTitle(titleRes)
                .setView(box)
                .setPositiveButton(android.R.string.ok,
                        (dlg, w) -> field.setText(mmss(min.getValue() * 60 + sec.getValue())))
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    private static String mmss(int totalSeconds) {
        return String.format(Locale.US, "%02d:%02d", totalSeconds / 60, totalSeconds % 60);
    }

    private static int parseMmss(String text) {
        text = text.trim();
        try {
            if (text.contains(":")) {
                String[] parts = text.split(":");
                int m = Integer.parseInt(parts[0].trim());
                int s = parts.length > 1 ? Integer.parseInt(parts[1].trim()) : 0;
                return Math.max(0, m * 60 + s);
            }
            return Math.max(0, Integer.parseInt(text));
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private static int intOf(String value, int fallback) {
        try {
            return Integer.parseInt(value.trim());
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    /** The tab last open, so coming back to this screen keeps it. */
    private static int lastTab = 0;

    private void showTab(int tab) {
        lastTab = tab;
        findViewById(R.id.pageReader).setVisibility(tab == 0 ? View.VISIBLE : View.GONE);
        findViewById(R.id.pageSounds).setVisibility(tab == 1 ? View.VISIBLE : View.GONE);
        paintTab(findViewById(R.id.tabReader), tab == 0);
        paintTab(findViewById(R.id.tabSounds), tab == 1);
    }

    private void paintTab(TextView t, boolean on) {
        if (on) {
            android.graphics.drawable.GradientDrawable d = new android.graphics.drawable.GradientDrawable();
            d.setColor(0xFF2B3550);
            d.setCornerRadius(10 * getResources().getDisplayMetrics().density);
            t.setBackground(d);
        } else {
            t.setBackground(null);
        }
        t.setTextColor(on ? 0xFFFFFFFF : getColor(R.color.text_muted));
    }
}
