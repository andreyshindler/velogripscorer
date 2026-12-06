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
    /** An announcement (the winner) is being spoken: numbers wait for it. */
    private volatile boolean announcing;
    private final java.util.ArrayDeque<String> held = new java.util.ArrayDeque<>();
    private int seq;
    private volatile long lastSayAt;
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
                @Override public void onDone(String id) { finished(id); }
                @Override public void onError(String id) { finished(id); }
            });
            ready = true;
            afterWord = WinnerCall.hebrew(ctx.getApplicationContext()).getString(R.string.winner_then);
            for (String clip : new String[] {"winner_m", "winner_f", "bravo_m", "bravo_f"}) {
                try {
                    Context app = ctx.getApplicationContext();
                    int id = app.getResources().getIdentifier(clip, "raw", app.getPackageName());
                    if (id != 0 && tts.addEarcon("[" + clip + "]", app.getPackageName(), id) == TextToSpeech.SUCCESS)
                        clips.add(clip);
                } catch (RuntimeException ignored) { }
            }
            WinnerCall.Announcement a = pendingAnnouncement;
            pendingAnnouncement = null;
            if (a != null) { sayWinner(a); return; }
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

    private void finished(String id) {
        if (id.startsWith("b")) waiting.decrementAndGet();
        if (id.startsWith("w")) afterAnnouncement();
    }

    /**
     * Say something that must not be talked over — the winner: whatever was
     * queued is dropped and it is said at once. Numbers that cross while it is
     * being said only beep; they are held and read together right after it,
     * the newest three, as one quick line: "ואחריו: 80, 66".
     */
    synchronized void announce(WinnerCall.Announcement a) {
        if (a == null) return;
        if (!ready) { first = null; } // the announcement supersedes a number waiting for the engine
        try {
            announcing = true;
            announcedAt = System.currentTimeMillis();
            held.clear();
            waiting.set(0);
            if (!ready) { pendingAnnouncement = a; return; }
            sayWinner(a);
        } catch (RuntimeException e) {
            announcing = false;
        }
    }

    /**
     * A plain call — how many riders are still out: no fanfare, the normal
     * voice. It never cuts in: while numbers are being read or the winner is
     * being called it returns false and the caller tries again shortly.
     * Numbers crossing while it is said are held, as for the winner.
     */
    synchronized boolean announceInfo(String text) {
        if (text == null || text.trim().isEmpty()) return true;
        if (!ready) return false;
        long now = System.currentTimeMillis();
        if (announcing && now - announcedAt <= 15_000) return false;
        if (waiting.get() > 0 && now - lastSayAt < 10_000) return false;
        try {
            announcing = true;
            announcedAt = now;
            held.clear();
            waiting.set(0);
            applyChoice(false);
            tts.speak(text, TextToSpeech.QUEUE_ADD, null, "w" + (++seq));
        } catch (RuntimeException e) {
            announcing = false;
        }
        return true;
    }

    /** Gap after the rider's own beep before the fanfare starts. */
    private static final int FANFARE_AFTER_BEEP_MS = 350;

    /** The recorded clips the app has (registered with the engine as earcons,
     *  so they play in its queue, in order with the spoken parts). */
    private final java.util.Set<String> clips = java.util.concurrent.ConcurrentHashMap.newKeySet();

    /** A recorded clip if the app has it, else the same words in the tablet's voice. */
    private void part(String clip, String words, String id) {
        if (clips.contains(clip)) tts.playEarcon("[" + clip + "]", TextToSpeech.QUEUE_ADD, null, id);
        else tts.speak(words, TextToSpeech.QUEUE_ADD, null, id);
    }

    /**
     * The fanfare, the recorded "ויש לנו מנצח!", the number and name in the
     * tablet's voice — a little higher and quicker than the numbers — and the
     * recorded "כל הכבוד!". The engine takes pitch and rate when a line is
     * queued, so they are put back at once for the numbers that follow.
     */
    private void sayWinner(WinnerCall.Announcement a) {
        boolean female = a.female;
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
            try { LoudBeep.playFanfare(); } catch (RuntimeException ignored) { }
        }, FANFARE_AFTER_BEEP_MS);
        int n = ++seq;
        tts.playSilentUtterance(FANFARE_AFTER_BEEP_MS + LoudBeep.fanfareMs() + 150, TextToSpeech.QUEUE_FLUSH, "s" + n);
        applyChoice(female);
        tts.setPitch(Math.min(2.0f, prefs.voicePitch(female) * 1.18f));
        tts.setSpeechRate(1.15f);
        part(a.openClip, a.opener, "e" + n);
        tts.speak(a.body, TextToSpeech.QUEUE_ADD, null, "e" + n);
        part(a.closeClip, a.closer, "w" + n); // its end lets the held numbers go
        tts.setSpeechRate(1.1f);
        appliedPitch = -1f; // the next number sets its own pitch again
        // Numbers held during it must not be dropped as stale: the fanfare adds time.
        announcedAt = System.currentTimeMillis() + FANFARE_AFTER_BEEP_MS + LoudBeep.fanfareMs();
    }
    private volatile long announcedAt;
    private volatile WinnerCall.Announcement pendingAnnouncement;

    private synchronized void afterAnnouncement() {
        announcing = false;
        if (held.isEmpty()) return;
        StringBuilder sb = new StringBuilder();
        for (String b : held) { if (sb.length() > 0) sb.append(", "); sb.append(b); }
        held.clear();
        try {
            applyChoice(false);
            String line = afterWord + " " + sb;
            waiting.incrementAndGet();
            tts.speak(line, TextToSpeech.QUEUE_ADD, null, "b" + (++seq));
        } catch (RuntimeException ignored) { }
    }
    /** "ואחריו": set from the app's strings by the service. */
    private String afterWord = "ואחריו:";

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
        // An announcement the engine never reported done must not hold the
        // numbers for the rest of the race.
        if (announcing && System.currentTimeMillis() - announcedAt > 15_000) announcing = false;
        if (announcing) { // the winner is being called: wait, newest three
            held.addLast(bib.trim());
            while (held.size() > 3) held.removeFirst();
            return;
        }
        if (!ready) { first = bib; firstFemale = female; return; }
        try {
            int mode = TextToSpeech.QUEUE_ADD;
            if (waiting.get() >= MAX_WAITING) { mode = TextToSpeech.QUEUE_FLUSH; waiting.set(0); }
            applyChoice(female);
            int n = ++seq;
            lastSayAt = System.currentTimeMillis();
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

    /** A winner marked by hand, called out by the screens' shared voice. */
    static synchronized void announceShared(Context ctx, WinnerCall.Announcement a) {
        if (shared == null) shared = new BibVoice(ctx);
        shared.announce(a);
    }

    /** The console's call of riders on course (hand-timed races, no reader service). */
    static synchronized boolean announceInfoShared(Context ctx, String text) {
        if (shared == null) shared = new BibVoice(ctx);
        return shared.announceInfo(text);
    }

    void shutdown() {
        try { tts.stop(); tts.shutdown(); } catch (RuntimeException ignored) { }
    }
}
