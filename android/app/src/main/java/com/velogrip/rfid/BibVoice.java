package com.velogrip.rfid;

import android.content.Context;
import android.media.AudioAttributes;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Reads a rider's bib number out loud when the reader times them, right after
 * the beep: "מאה ושתיים". Hebrew when the tablet has a Hebrew voice (Google's
 * speech engine does), otherwise the tablet's own language. On the alarm
 * stream, like the beep, so it is as loud as the beep (LoudBeep.boost).
 *
 * A bunch finish must not leave the voice reading numbers a minute behind:
 * with three numbers already waiting, the queue is dropped and the newest
 * number is read at once.
 */
final class BibVoice {

    private static final int MAX_WAITING = 3;

    // Not final: the init callback below refers to it, inside the constructor.
    private volatile TextToSpeech tts;
    private volatile boolean ready;
    private volatile boolean hebrew;
    private volatile String first; // asked for before the engine was up
    private volatile boolean firstFemale;
    private final AtomicInteger waiting = new AtomicInteger();
    private int seq;
    private final Prefs prefs;
    private String appliedVoice = null; // what the engine is set to, so a change is picked up
    private float appliedPitch = -1f;

    BibVoice(Context ctx) {
        prefs = new Prefs(ctx.getApplicationContext());
        tts = new TextToSpeech(ctx.getApplicationContext(), status -> {
            if (status != TextToSpeech.SUCCESS) return;
            int r = tts.setLanguage(new Locale("iw", "IL"));
            if (r < 0) r = tts.setLanguage(new Locale("he", "IL"));
            hebrew = r >= 0;
            if (!hebrew) tts.setLanguage(Locale.getDefault());
            tts.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build());
            tts.setSpeechRate(1.1f);
            applyChoice(false);
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) { }
                @Override public void onDone(String id) { if (id.startsWith("b")) waiting.decrementAndGet(); }
                @Override public void onError(String id) { if (id.startsWith("b")) waiting.decrementAndGet(); }
            });
            ready = true;
            String f = first;
            first = null;
            if (f != null) say(f, firstFemale);
        });
    }

    /** The voice and pitch chosen on the Reader screen; re-applied whenever they
     *  change, so a choice made mid-race takes effect on the next number. */
    private void applyChoice(boolean female) {
        String name = prefs.voiceName(female);
        float pitch = prefs.voicePitch(female);
        if (!name.equals(appliedVoice)) {
            appliedVoice = name;
            android.speech.tts.Voice chosen = null;
            if (!name.isEmpty()) {
                try {
                    for (android.speech.tts.Voice v : tts.getVoices()) if (name.equals(v.getName())) chosen = v;
                } catch (RuntimeException ignored) { }
            }
            if (chosen != null) tts.setVoice(chosen);
            else if (hebrew) tts.setLanguage(new Locale("iw", "IL")); // the engine's default Hebrew voice
        }
        if (pitch != appliedPitch) { appliedPitch = pitch; tts.setPitch(pitch); }
    }

    /** The Hebrew voices the tablet has (empty until the engine is up). */
    java.util.List<android.speech.tts.Voice> hebrewVoices() {
        java.util.List<android.speech.tts.Voice> out = new java.util.ArrayList<>();
        if (!ready) return out;
        try {
            for (android.speech.tts.Voice v : tts.getVoices()) {
                String lang = v.getLocale().getLanguage();
                if ("iw".equals(lang) || "he".equals(lang)) out.add(v);
            }
        } catch (RuntimeException ignored) { }
        out.sort((a, b) -> a.getName().compareTo(b.getName()));
        return out;
    }

    /** Whether the tablet has a Hebrew voice (known once the engine is up). */
    boolean hasHebrew() { return hebrew; }
    boolean isReady() { return ready; }

    /** Women and men are each read in their own voice (the start list's gender). */
    static boolean isFemale(String g) {
        if (g == null) return false;
        String s = g.trim().toLowerCase(Locale.ROOT);
        return s.equals("f") || s.equals("female") || s.equals("w") || s.equals("woman") || s.equals("women")
                || s.equals("נקבה") || s.equals("אישה") || s.equals("נשים") || s.equals("נ");
    }

    /** Read `bib` out loud (a man's, or unknown, voice). */
    void say(String bib) { say(bib, false); }

    /** Read `bib` out loud, after a short gap so it does not talk over the beep,
     *  in the women's voice when `female`. */
    synchronized void say(String bib, boolean female) {
        if (bib == null || bib.trim().isEmpty()) return;
        if (!ready) { first = bib; firstFemale = female; return; }
        try {
            int mode = TextToSpeech.QUEUE_ADD;
            if (waiting.get() >= MAX_WAITING) { mode = TextToSpeech.QUEUE_FLUSH; waiting.set(0); }
            applyChoice(female);
            int n = ++seq;
            tts.playSilentUtterance(200, mode, "s" + n);
            waiting.incrementAndGet();
            tts.speak(bib.trim(), TextToSpeech.QUEUE_ADD, null, "b" + n);
        } catch (RuntimeException ignored) {
            // the speech engine went away (updated, killed): skip this number
        }
    }

    // One voice for the screens (a rider marked by hand or tapped at a
    // checkpoint); the reader's service keeps its own. Lives with the app.
    private static BibVoice shared;

    /** A hand-marked rider's number out loud, as a chip read gets it. */
    static synchronized void speak(Context ctx, Prefs prefs, String bib, boolean female) {
        if (!prefs.speakBib() || bib == null || bib.trim().isEmpty()) return;
        if (shared == null) shared = new BibVoice(ctx);
        shared.say(bib, female);
    }

    void shutdown() {
        try { tts.stop(); tts.shutdown(); } catch (RuntimeException ignored) { }
    }
}
