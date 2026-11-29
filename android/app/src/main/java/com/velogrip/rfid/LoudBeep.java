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
    /** A high, sharp tone — carries further outdoors than the soft "prop beep". */
    static final int TONE = ToneGenerator.TONE_CDMA_HIGH_L;
    static final int READ_MS = 220;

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
            tg.startTone(TONE, READ_MS);
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(tg::release, READ_MS + 200);
        } catch (RuntimeException ignored) {
            // some devices refuse a tone generator while another is busy
        }
    }

    /** One loud beep at the given 0-100 loudness, at full alarm volume for the
     *  moment it plays (the settings preview, where timing isn't running). */
    static void preview(Context ctx, int volume) {
        final Context app = ctx.getApplicationContext();
        boolean boosted = savedVolume < 0;
        boost(app);
        try {
            final ToneGenerator tg = new ToneGenerator(STREAM, Math.max(1, volume));
            tg.startTone(TONE, READ_MS);
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                tg.release();
                if (boosted) restore(app);
            }, READ_MS + 200);
        } catch (RuntimeException e) {
            if (boosted) restore(app);
        }
    }
}
