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
 * before is put back when timing stops. With a Bluetooth speaker connected they
 * go to it alone, as media: see Speaker.
 */
final class LoudBeep {

    static final int STREAM = AudioManager.STREAM_ALARM;

    /** The rider-beep sounds the operator can pick from (Reader / Chip timing
     *  screen). Keys are stored in Prefs; DEFAULT_KEY (Single alert) is used until
     *  the operator picks one. */
    static final String[] KEYS = {"high", "double", "classic", "triple", "single", "pip", "ack"};
    static final int[] LABELS = {R.string.beep_sound_high, R.string.beep_sound_double,
            R.string.beep_sound_classic, R.string.beep_sound_triple, R.string.beep_sound_single,
            R.string.beep_sound_pip,
            R.string.beep_sound_ack};
    private static final int[] TONES = {ToneGenerator.TONE_CDMA_HIGH_L, ToneGenerator.TONE_PROP_BEEP2,
            ToneGenerator.TONE_PROP_BEEP, ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD,
            ToneGenerator.TONE_CDMA_HIGH_L /* single: app-made, see pcm() */,
            ToneGenerator.TONE_CDMA_PIP, ToneGenerator.TONE_PROP_ACK};
    private static final int[] DURATIONS_MS = {220, 320, 160, 450, 140, 220, 260};

    /** The sound used until the operator picks one: Single alert. */
    static final String DEFAULT_KEY = "single";

    static int index(Prefs prefs) {
        String k = prefs.beepSound().isEmpty() ? DEFAULT_KEY : prefs.beepSound();
        for (int i = 0; i < KEYS.length; i++) if (KEYS[i].equals(k)) return i;
        return 0;
    }
    static int tone(Prefs prefs) { return TONES[index(prefs)]; }

    /** Triple alert and chirp are the phone's quietest stock tones (soft sine
     *  waves), so the app makes those two itself instead: full-scale square
     *  waves near 3 kHz, where the ear is most sensitive and a square wave
     *  sounds far louder than a sine at the same level. */
    static boolean synthesized(Prefs prefs) {
        String k = KEYS[index(prefs)];
        return "triple".equals(k) || "single".equals(k) || "ack".equals(k);
    }

    private static final int RATE = 44100;
    private static final java.util.Map<String, short[]> PCM = new java.util.HashMap<>();

    /** The samples for a synthesized sound at a 0-100 loudness (cached). */
    private static synchronized short[] pcm(String key, int volume) {
        String id = key + "@" + volume;
        short[] cached = PCM.get(id);
        if (cached != null) return cached;
        short amp = (short) Math.round(32767 * Math.max(1, Math.min(100, volume)) / 100.0);
        java.util.ArrayList<Short> out = new java.util.ArrayList<>();
        // The tablet's speaker sleeps after a few quiet seconds and loses the
        // first instant of the next sound: of a 140 ms beep, most of it.
        silence(out, WAKE_MS);
        if ("single".equals(key)) {          // one Triple-alert burst, a little longer
            square(out, 3100, 3100, 140, amp);
        } else if ("triple".equals(key)) {
            for (int b = 0; b < 3; b++) {          // three 90 ms bursts at 3.1 kHz
                square(out, 3100, 3100, 90, amp);
                silence(out, 55);
            }
        } else {                                    // chirp: two rising sweeps
            square(out, 1800, 4200, 110, amp);
            silence(out, 40);
            square(out, 2200, 4600, 90, amp);
        }
        short[] s = new short[out.size()];
        for (int i = 0; i < s.length; i++) s[i] = out.get(i);
        PCM.put(id, s);
        return s;
    }

    /** A square wave sweeping from f0 to f1 Hz over ms, with 3 ms soft edges
     *  so it doesn't click. */
    private static void square(java.util.List<Short> out, double f0, double f1, int ms, short amp) {
        int n = RATE * ms / 1000, edge = RATE * 3 / 1000;
        double phase = 0;
        for (int i = 0; i < n; i++) {
            double f = f0 + (f1 - f0) * i / (double) n;
            phase += f / RATE;
            double env = Math.min(1.0, Math.min(i, n - 1 - i) / (double) edge);
            out.add((short) Math.round(((phase % 1.0) < 0.5 ? amp : -amp) * env));
        }
    }

    private static void silence(java.util.List<Short> out, int ms) {
        for (int i = 0, n = RATE * ms / 1000; i < n; i++) out.add((short) 0);
    }

    private static final int WAKE_MS = 120;

    /**
     * The start horn: one long blast, or three short. Made here, not with a
     * ToneGenerator: its only tone that lasts is the telephone dial tone, two
     * soft notes near 400 Hz that a tablet's speaker barely plays (the log said
     * "played, full volume" and nobody heard it). This is an air horn's chord
     * driven into clipping, so most of it lies between 1 and 4 kHz. It starts at
     * once, with no lead-in: the gun is stamped at its first instant.
     */
    static synchronized short[] hornPcm(boolean oneLong, int volume) {
        String id = "horn" + oneLong + "@" + volume;
        short[] cached = PCM.get(id);
        if (cached != null) return cached;
        double amp = 32767 * Math.max(1, Math.min(100, volume)) / 100.0;
        java.util.ArrayList<Short> out = new java.util.ArrayList<>();
        if (oneLong) {
            horn(out, 1500, amp);
        } else {
            horn(out, 180, amp);
            silence(out, 170);
            horn(out, 180, amp);
            silence(out, 170);
            horn(out, 400, amp);
        }
        short[] s = new short[out.size()];
        for (int i = 0; i < s.length; i++) s[i] = out.get(i);
        PCM.put(id, s);
        return s;
    }

    private static void horn(java.util.List<Short> out, int ms, double amp) {
        int n = RATE * ms / 1000, attack = RATE * 4 / 1000, release = RATE * 30 / 1000;
        double[] chord = {932.33, 1174.66, 1396.91}; // A#5 D6 F6
        for (int i = 0; i < n; i++) {
            double t = i / (double) RATE, v = 0;
            for (double f : chord) v += Math.sin(2 * Math.PI * f * t) + 0.5 * Math.sin(4 * Math.PI * f * t);
            v = Math.max(-1, Math.min(1, v * 1.6));
            double env = Math.min(1.0, i / (double) attack) * Math.min(1.0, (n - 1 - i) / (double) release);
            out.add((short) Math.round(v * env * amp));
        }
    }

    /** The start horn on the alarm stream; returns its length in ms. */
    static int playHorn(boolean oneLong, int volume) { return play(hornPcm(oneLong, volume)); }

    /** Play a synthesized sound on the alarm stream; returns its length in ms. */
    static int playSynth(Prefs prefs, int volume) {
        return play(pcm(KEYS[index(prefs)], volume));
    }

    private static short[] fanfare;

    /** A rising "ta-ta-ta-taaa" (G C E G, then a held high C) for the winner:
     *  brassy tones (a sine with a few harmonics), not the beep's square wave. */
    private static synchronized short[] fanfarePcm() {
        if (fanfare != null) return fanfare;
        java.util.ArrayList<Short> out = new java.util.ArrayList<>();
        double[] notes = {392.0, 523.25, 659.25, 783.99};
        for (double f : notes) { brass(out, f, 130); silence(out, 25); }
        brass(out, 1046.5, 520);
        short[] s = new short[out.size()];
        for (int i = 0; i < s.length; i++) s[i] = out.get(i);
        return fanfare = s;
    }

    private static void brass(java.util.List<Short> out, double f, int ms) {
        int n = RATE * ms / 1000, attack = RATE * 8 / 1000;
        for (int i = 0; i < n; i++) {
            double t = i / (double) RATE, w = 2 * Math.PI * f * t;
            double v = Math.sin(w) + 0.5 * Math.sin(2 * w) + 0.3 * Math.sin(3 * w) + 0.15 * Math.sin(4 * w);
            double env = Math.min(1.0, i / (double) attack)                 // quick attack
                    * Math.min(1.0, (n - 1 - i) / (double) (RATE * 40 / 1000)); // soft release
            out.add((short) Math.round(v / 1.95 * 32000 * env));
        }
    }

    /** The winner's fanfare on the alarm stream; returns its length in ms. */
    static int playFanfare() { return play(fanfarePcm()); }
    static int fanfareMs() { return fanfarePcm().length * 1000 / RATE; }

    private static int play(short[] s) {
        final android.media.AudioTrack track = new android.media.AudioTrack.Builder()
                .setAudioAttributes(new android.media.AudioAttributes.Builder()
                        .setUsage(Speaker.usage())
                        .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build())
                .setAudioFormat(new android.media.AudioFormat.Builder()
                        .setEncoding(android.media.AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(RATE)
                        .setChannelMask(android.media.AudioFormat.CHANNEL_OUT_MONO)
                        .build())
                .setTransferMode(android.media.AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(s.length * 2)
                .build();
        track.write(s, 0, s.length);
        track.play();
        int ms = s.length * 1000 / RATE;
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
            try { track.stop(); } catch (RuntimeException ignored) { }
            track.release();
        }, ms + 200);
        return ms;
    }
    static int durationMs(Prefs prefs) { return DURATIONS_MS[index(prefs)]; }

    private static int savedVolume = -1;

    private LoudBeep() { }

    /** Set by boostFor: the volume is up only for a moment, not for timing. */
    private static boolean momentary;
    private static long momentaryUntil;

    /**
     * Alarm volume to max for `ms`, then back — for a sound that must be heard
     * when timing is not running (no reader: a test on the app alone, or a race
     * marked by hand), where boost() has not put it up. The horn, the winner and
     * the numbers all play on the alarm stream; at the tablet's own alarm
     * volume, often low, they were silent. While timing holds the volume up this
     * does nothing; if timing starts meanwhile, it keeps the volume.
     */
    static synchronized void boostFor(Context ctx, long ms) {
        Speaker.raise(ctx);
        if (savedVolume >= 0 && !momentary) return; // timing already holds it at max
        final Context app = ctx.getApplicationContext();
        try {
            AudioManager am = (AudioManager) app.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (savedVolume < 0) { savedVolume = am.getStreamVolume(STREAM); momentary = true; }
            am.setStreamVolume(STREAM, am.getStreamMaxVolume(STREAM), 0);
            momentaryUntil = Math.max(momentaryUntil, System.currentTimeMillis() + ms);
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                synchronized (LoudBeep.class) {
                    if (momentary && System.currentTimeMillis() >= momentaryUntil) restore(app);
                }
            }, ms + 100);
        } catch (RuntimeException ignored) { }
    }

    /** Alarm volume to max for the duration of timing (remembers the old level). */
    static synchronized void boost(Context ctx) {
        momentary = false; // timing takes over a momentary boost and keeps the volume up
        Speaker.raise(ctx);
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (savedVolume < 0) savedVolume = am.getStreamVolume(STREAM);
            am.setStreamVolume(STREAM, am.getStreamMaxVolume(STREAM), 0);
        } catch (RuntimeException ignored) { }
    }

    /** Put back the alarm volume the tablet had before boost(). */
    static synchronized void restore(Context ctx) {
        momentary = false;
        Speaker.restore(ctx);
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
        boostFor(ctx, durationMs(prefs) + 1500);
        try {
            if (synthesized(prefs)) { playSynth(prefs, prefs.beepVolume()); return; }
            final ToneGenerator tg = new ToneGenerator(Speaker.stream(), Math.max(1, prefs.beepVolume()));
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
            if (synthesized(prefs)) {
                int ms = playSynth(prefs, volume);
                new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
                    if (boosted) restore(app);
                }, ms + 300);
                return;
            }
            final ToneGenerator tg = new ToneGenerator(Speaker.stream(), Math.max(1, volume));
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
