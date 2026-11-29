package com.velogrip.rfid;

import android.content.Context;
import android.media.AudioManager;
import android.media.ToneGenerator;

/**
 * Make the timing beeps loud enough to hear at a start/finish line.
 *
 * They used to play on the notification stream, whose level is whatever the
 * tablet's notification volume happens to be (often low, and silenced by Do
 * Not Disturb). They now play on the ALARM stream, and while the race console
 * runs the alarm volume is turned all the way up; the level the tablet had
 * before is put back when timing stops.
 */
final class LoudBeep {

    static final int STREAM = AudioManager.STREAM_ALARM;

    /** The rider-beep sounds the operator can pick from (Reader / Chip timing
     *  screen). Keys are stored in Prefs; the first is the default — a high,
     *  sharp tone that carries further outdoors than the soft "prop beep". */
    static final String[] KEYS = {"high", "double", "classic", "triple", "pip", "ack"};
    static final int[] LABELS = {R.string.beep_sound_high, R.string.beep_sound_double,
            R.string.beep_sound_classic, R.string.beep_sound_triple, R.string.beep_sound_pip,
            R.string.beep_sound_ack};
    private static final int[] TONES = {ToneGenerator.TONE_CDMA_HIGH_L, ToneGenerator.TONE_PROP_BEEP2,
            ToneGenerator.TONE_PROP_BEEP, ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD,
            ToneGenerator.TONE_CDMA_PIP, ToneGenerator.TONE_PROP_ACK};
    private static final int[] DURATIONS_MS = {220, 320, 160, 450, 220, 260};

    static int index(Prefs prefs) {
        String k = prefs.beepSound();
        for (int i = 0; i < KEYS.length; i++) if (KEYS[i].equals(k)) return i;
        return 0;
    }
    static int tone(Prefs prefs) { return TONES[index(prefs)]; }
    static int durationMs(Prefs prefs) { return DURATIONS_MS[index(prefs)]; }

    private static int savedVolume = -1;

    private LoudBeep() { }

    /** Alarm volume to max for the duration of timing (remembers the old level). */
    static synchronized void boost(Context ctx) {
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (savedVolume < 0) savedVolume = am.getStreamVolume(STREAM);
            am.setStreamVolume(STREAM, am.getStreamMaxVolume(STREAM), 0);
        } catch (RuntimeException ignored) { }
    }

    /** Put back the alarm volume the tablet had before boost(). */
    static synchronized void restore(Context ctx) {
        if (savedVolume < 0) return;
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) am.setStreamVolume(STREAM, savedVolume, 0);
        } catch (RuntimeException ignored) { }
        savedVolume = -1;
    }

    /** The rider beep for a crossing marked by hand (a tile tapped, a banked
     *  time given a bib, a checkpoint tap) — the same beep a chip read gets, so
     *  the operator hears every recorded rider the same way. */
    static void beep(Context ctx, Prefs prefs) {
        if (!prefs.beepOnRead()) return;
        try {
            final ToneGenerator tg = new ToneGenerator(STREAM, Math.max(1, prefs.beepVolume()));
            tg.startTone(tone(prefs), durationMs(prefs));
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(tg::release, durationMs(prefs) + 200);
        } catch (RuntimeException ignored) {
            // some devices refuse a tone generator while another is busy
        }
    }

    /** One loud beep at the given 0-100 loudness, at full alarm volume for the
     *  moment it plays (the settings preview, where timing isn't running). */
    static void preview(Context ctx, Prefs prefs, int volume) {
        final Context app = ctx.getApplicationContext();
        boolean boosted = savedVolume < 0;
        boost(app);
        try {
            final ToneGenerator tg = new ToneGenerator(STREAM, Math.max(1, volume));
            tg.startTone(tone(prefs), durationMs(prefs));
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                tg.release();
                if (boosted) restore(app);
            }, durationMs(prefs) + 200);
        } catch (RuntimeException e) {
            if (boosted) restore(app);
        }
    }
}
