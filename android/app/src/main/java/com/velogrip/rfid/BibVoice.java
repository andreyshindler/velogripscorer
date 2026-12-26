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
 * with three numbers already waiting (six, when there are finishers among
 * them), the queue is dropped and the newest number is read at once.
 */
final class BibVoice {

    private static final int MAX_WAITING = 3;
    /** Every finisher is to be heard, so a bunch of them may queue for longer. */
    private static final int MAX_FINISHERS = 6;

    // Not final: the init callback below refers to it, inside the constructor.
    private volatile TextToSpeech tts;
    private volatile boolean ready;
    private volatile boolean hebrew;
    private volatile String first; // asked for before the engine was up
    private volatile boolean firstFemale;
    private volatile boolean firstFinished;
    private final AtomicInteger waiting = new AtomicInteger();
    private boolean finishers; // there are finishers in the queue
    /** An announcement (the winner) is being spoken: numbers wait for it. */
    private volatile boolean announcing;
    private final java.util.ArrayDeque<Held> held = new java.util.ArrayDeque<>();
    private int seq;
    private volatile long lastSayAt;
    private final Prefs prefs;
    private final Context app;
    private final android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());
    /** What to do when a spoken part of the winner's call ends (id "x…"). */
    private final java.util.Map<String, Runnable> afterSpoken = new java.util.concurrent.ConcurrentHashMap<>();
    /** The winner's call now being made; an older one still in flight stops. */
    private volatile int winnerRun;
    private String appliedVoice = null; // what the engine is set to, so a change is picked up
    private float appliedPitch = -1f;
    private int appliedUsage = -1;

    BibVoice(Context ctx) {
        app = ctx.getApplicationContext();
        Speaker.use(app);
        prefs = new Prefs(ctx.getApplicationContext());
        tts = new TextToSpeech(ctx.getApplicationContext(), status -> {
            if (status != TextToSpeech.SUCCESS) return;
            int r = tts.setLanguage(new Locale("iw", "IL"));
            if (r < 0) r = tts.setLanguage(new Locale("he", "IL"));
            hebrew = r >= 0;
            if (!hebrew) tts.setLanguage(Locale.getDefault());
            route();
            tts.setSpeechRate(1.1f);
            applyChoice(false);
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) { }
                @Override public void onDone(String id) { finished(id); }
                @Override public void onError(String id) { finished(id); }
            });
            ready = true;
            afterWord = WinnerCall.hebrew(ctx.getApplicationContext()).getString(R.string.winner_then);
            WinnerCall.Announcement a = pendingAnnouncement;
            pendingAnnouncement = null;
            if (a != null) { sayWinner(a); return; }
            String f = first;
            first = null;
            if (f != null) say(f, firstFemale, firstFinished);
        });
    }

    /** On the alarm stream, or to a Bluetooth speaker alone when one is connected. */
    private void route() {
        int usage = Speaker.usage();
        if (usage == appliedUsage) return;
        appliedUsage = usage;
        tts.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(usage)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build());
    }

    /** The voice and pitch chosen on the Reader screen; re-applied whenever they
     *  change, so a choice made mid-race takes effect on the next number. */
    private void applyChoice(boolean female) {
        route();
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
        if (id.startsWith("x")) {
            Runnable next = afterSpoken.remove(id);
            if (next != null) main.post(next);
        }
    }

    /**
     * Say something that must not be talked over — the winner: whatever was
     * queued is dropped and it is said at once. Numbers that cross while it is
     * being said only beep; they are held and read together right after it,
     * the newest ones, as one quick line: "ואחריו: 80, 66".
     */
    synchronized void announce(WinnerCall.Announcement a) {
        if (a == null) return;
        if (!ready) { first = null; } // the announcement supersedes a number waiting for the engine
        try {
            announcing = true;
            announcedAt = System.currentTimeMillis();
            // held is kept: riders who came in during the previous winner's call
            waiting.set(0);
            LoudBeep.boostFor(app, 15_000); // heard without a reader too (see boostFor)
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
            LoudBeep.boostFor(app, 8_000);
            applyChoice(false);
            tts.speak(text, TextToSpeech.QUEUE_ADD, null, "w" + (++seq));
        } catch (RuntimeException e) {
            announcing = false;
        }
        return true;
    }

    /** Gap after the rider's own beep before the fanfare starts. */
    private static final int FANFARE_AFTER_BEEP_MS = 350;

    /**
     * The fanfare, the recorded "ויש לנו מנצח!", the number and name in the
     * tablet's voice — a little higher and quicker than the numbers — and the
     * recorded "כל הכבוד!", one after the other.
     *
     * The recordings are played by the app itself (MediaPlayer), not handed to
     * the speech engine as earcons: the engine runs in its own app, and on the
     * Samsung tablet it could not open ours — the clip was skipped or stalled
     * the engine's queue, and the whole call went silent. Each part starts when
     * the one before it ends; a recording that will not play is said by the
     * tablet's voice instead, and nothing waits on a part for more than a few
     * seconds.
     */
    private void sayWinner(WinnerCall.Announcement a) {
        final int run = ++seq;
        winnerRun = run;
        try { tts.stop(); } catch (RuntimeException ignored) { } // numbers queued before it are dropped
        main.postDelayed(() -> {
            try { LoudBeep.playFanfare(); } catch (RuntimeException ignored) { }
        }, FANFARE_AFTER_BEEP_MS);
        long lead = FANFARE_AFTER_BEEP_MS + LoudBeep.fanfareMs() + 150;
        // Numbers held during it must not be dropped as stale: the fanfare adds time.
        announcedAt = System.currentTimeMillis() + lead;
        main.postDelayed(() -> winnerStep(run, 0, a), lead);
    }

    private void winnerStep(int run, int step, WinnerCall.Announcement a) {
        if (run != winnerRun) return; // a newer call took over
        Runnable next = () -> winnerStep(run, step + 1, a);
        switch (step) {
            case 0: playClip(a.openClip, next, () -> speakPart(a.opener, a.female, next)); break;
            case 1: speakPart(a.body, a.female, next); break;
            case 2: playClip(a.closeClip, next, () -> speakPart(a.closer, a.female, next)); break;
            default:
                appliedPitch = -1f; // the next number sets its own pitch again
                afterAnnouncement(); // its end lets the held numbers go
        }
    }

    /** One spoken part of the call, in the winner's voice; `next` when it ends. */
    private void speakPart(String words, boolean female, Runnable next) {
        final String id = "x" + (++seq);
        final java.util.concurrent.atomic.AtomicBoolean done = new java.util.concurrent.atomic.AtomicBoolean();
        Runnable once = () -> { if (done.compareAndSet(false, true)) next.run(); };
        afterSpoken.put(id, once);
        try {
            applyChoice(female);
            tts.setPitch(Math.min(2.0f, prefs.voicePitch(female) * 1.18f));
            tts.setSpeechRate(1.15f);
            tts.speak(words, TextToSpeech.QUEUE_ADD, null, id);
            tts.setSpeechRate(1.1f);
        } catch (RuntimeException e) {
            afterSpoken.remove(id);
            main.post(once);
            return;
        }
        // The engine may never say it finished: never hold the call for long.
        main.postDelayed(() -> { afterSpoken.remove(id); once.run(); }, 8_000);
    }

    /** A recording from res/raw by name, played by the app; `next` when it ends,
     *  `fallback` (its words in the tablet's voice) if it is missing or fails. */
    private void playClip(String name, Runnable next, Runnable fallback) {
        final java.util.concurrent.atomic.AtomicBoolean done = new java.util.concurrent.atomic.AtomicBoolean();
        int id = 0;
        try { id = app.getResources().getIdentifier(name, "raw", app.getPackageName()); } catch (RuntimeException ignored) { }
        if (id == 0) { fallback.run(); return; }
        final android.media.MediaPlayer mp = new android.media.MediaPlayer();
        try (android.content.res.AssetFileDescriptor fd = app.getResources().openRawResourceFd(id)) {
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(Speaker.usage()) // where the beep and the voice go
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build());
            mp.setDataSource(fd.getFileDescriptor(), fd.getStartOffset(), fd.getLength());
            mp.setOnCompletionListener(p -> { p.release(); if (done.compareAndSet(false, true)) next.run(); });
            mp.setOnErrorListener((p, what, extra) -> {
                p.release();
                if (done.compareAndSet(false, true)) fallback.run();
                return true;
            });
            mp.prepare();
            mp.start();
            main.postDelayed(() -> {
                if (done.compareAndSet(false, true)) {
                    try { mp.release(); } catch (RuntimeException ignored) { }
                    next.run();
                }
            }, Math.max(1500, mp.getDuration()) + 3_000);
        } catch (java.io.IOException | RuntimeException e) {
            try { mp.release(); } catch (RuntimeException ignored) { }
            if (done.compareAndSet(false, true)) fallback.run();
        }
    }
    private volatile long announcedAt;
    private volatile WinnerCall.Announcement pendingAnnouncement;

    private synchronized void afterAnnouncement() {
        announcing = false;
        if (held.isEmpty()) return;
        StringBuilder sb = new StringBuilder();
        for (Held b : held) { if (sb.length() > 0) sb.append(", "); sb.append(line(b.bib, b.female, b.finished)); }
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
    void say(String bib, boolean female) { say(bib, female, false); }

    /** With `finished`, "55 סיים": the lap that was their last, said of every
     *  finisher, in a bunch too. */
    synchronized void say(String bib, boolean female, boolean finished) {
        if (bib == null || bib.trim().isEmpty()) return;
        // An announcement the engine never reported done must not hold the
        // numbers for the rest of the race.
        if (announcing && System.currentTimeMillis() - announcedAt > 15_000) { announcing = false; held.clear(); }
        if (announcing) { // the winner is being called: wait, the newest
            held.addLast(new Held(bib.trim(), female, finished));
            boolean any = false;
            for (Held b : held) any |= b.finished;
            while (held.size() > (any ? MAX_FINISHERS : MAX_WAITING)) held.removeFirst();
            return;
        }
        if (!ready) { first = bib; firstFemale = female; firstFinished = finished; return; }
        LoudBeep.boostFor(app, 4_000);
        try {
            int mode = TextToSpeech.QUEUE_ADD;
            if (waiting.get() <= 0) finishers = false;
            finishers |= finished;
            if (waiting.get() >= (finishers ? MAX_FINISHERS : MAX_WAITING)) { mode = TextToSpeech.QUEUE_FLUSH; waiting.set(0); finishers = finished; }
            applyChoice(female);
            int n = ++seq;
            lastSayAt = System.currentTimeMillis();
            tts.playSilentUtterance(200, mode, "s" + n);
            waiting.incrementAndGet();
            tts.speak(line(bib.trim(), female, finished), TextToSpeech.QUEUE_ADD, null, "b" + n);
        } catch (RuntimeException ignored) {
            // the speech engine went away (updated, killed): skip this number
        }
    }

    /** A number that crossed while an announcement was being said. */
    private static final class Held {
        final String bib;
        final boolean female, finished;
        Held(String bib, boolean female, boolean finished) { this.bib = bib; this.female = female; this.finished = finished; }
    }

    private String line(String bib, boolean female, boolean finished) {
        return finished ? finishLine(app, bib, female, hebrew) : bib;
    }

    /** "55 סיים" / "55 סיימה", or in English when the tablet has no Hebrew voice. */
    static String finishLine(Context ctx, String bib, boolean female, boolean hebrew) {
        Context c = hebrew ? WinnerCall.hebrew(ctx) : WinnerCall.in(ctx, Locale.ENGLISH);
        return c.getString(female ? R.string.finish_line_f : R.string.finish_line, bib);
    }

    // One voice for the screens (a rider marked by hand or tapped at a
    // checkpoint); the reader's service keeps its own. Lives with the app.
    private static BibVoice shared;

    /** A hand-marked rider's number out loud, as a chip read gets it. */
    static void speak(Context ctx, Prefs prefs, String bib, boolean female) { speak(ctx, prefs, bib, female, false); }

    static synchronized void speak(Context ctx, Prefs prefs, String bib, boolean female, boolean finished) {
        if (!prefs.speakBib() || bib == null || bib.trim().isEmpty()) return;
        if (shared == null) shared = new BibVoice(ctx);
        shared.say(bib, female, finished);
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
