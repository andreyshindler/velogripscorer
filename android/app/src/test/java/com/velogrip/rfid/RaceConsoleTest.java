package com.velogrip.rfid;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Rect;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

import com.velogrip.rfid.db.RaceStore;

import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.GraphicsMode;
import org.robolectric.shadows.ShadowLooper;

import java.io.File;
import java.io.FileOutputStream;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * The race console at the race tablet's size (800×1340, less the system bars),
 * with a 60-rider, 3-lap mass start: how many bibs it shows, and that nothing
 * on the way there is cut off. Screenshots go to app/build/screens.
 */
@RunWith(RobolectricTestRunner.class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = 33, qualifiers = "w600dp-h887dp-tvdpi")
public class RaceConsoleTest {
    private static final String[] FIRST = {"יואב", "נועם", "איתי", "דניאל", "עידו", "תומר", "רועי", "אלון", "גיא", "עומר"};
    private static final String[] LAST = {"כהן", "לוי", "מזרחי", "פרץ", "ביטון", "אברהם-פרידמן", "שפירא"};

    private Prefs prefs;
    private RaceStore store;

    @Before
    public void race() {
        prefs = new Prefs(RuntimeEnvironment.getApplication());
        store = new RaceStore(RuntimeEnvironment.getApplication());
        prefs.setContestTitle("תחרות לדוגמה");
        prefs.setSport("MTB – Cross-country (XCO)");
        prefs.setStartType(RaceSetupActivity.TYPE_MASS);
        prefs.setRecordLaps(true);
        prefs.setRaceLaps(3);
        for (int i = 0; i < 60; i++) {
            store.upsertRacer(new RaceStore.Racer("chip" + (10 + i), String.valueOf(10 + i),
                    FIRST[i % FIRST.length] + " " + LAST[i % LAST.length], "", "", "", "", i < 56 ? "M" : "F"));
        }
    }

    @Test
    public void beforeTheGun() throws Exception {
        RaceTimingActivity a = open();
        shoot(a, "before");
        assertEquals(View.VISIBLE, a.findViewById(R.id.cameraBanner).getVisibility());
        assertEquals(View.INVISIBLE, a.findViewById(R.id.finishButton).getVisibility());
        assertEquals(View.GONE, a.findViewById(R.id.restartButton).getVisibility());
        assertBibs(a, 28);
        assertTrue(text(a, R.id.raceSubtitle).startsWith("MTB – XCO · 3 "));
        assertTrue(text(a, R.id.raceSubtitle).endsWith("(56/4)"));
    }

    @Test
    public void racing() throws Exception {
        firstLap();
        RaceTimingActivity a = open();
        shoot(a, "racing");
        assertEquals(View.VISIBLE, a.findViewById(R.id.jcCard).getVisibility());
        assertEquals(View.VISIBLE, a.findViewById(R.id.finishButton).getVisibility());
        assertBibs(a, 28);
        // Restart is at hand, and asks before it clears anything.
        a.findViewById(R.id.restartButton).performClick();
        assertTrue(org.robolectric.shadows.ShadowAlertDialog.getLatestDialog().isShowing());
        assertEquals(1, store.waves().stream().filter(w -> w.startedAtMs != null).count());
    }

    /** Loud enough to carry: driven close to full scale, and at full volume
     *  from the first instant the gun is stamped at. */
    @Test
    public void hornIsLoud() {
        for (boolean oneLong : new boolean[]{true, false}) {
            short[] s = LoudBeep.hornPcm(oneLong, 100);
            double sum = 0;
            for (int i = 0; i < 44100 / 10; i++) sum += (double) s[i] * s[i];
            double rms = Math.sqrt(sum / 4410) / 32767;
            System.out.println("horn " + (s.length * 1000 / 44100) + " ms, first 100 ms at " + rms + " of full scale");
            assertTrue("only " + rms, rms > 0.7);
        }
    }

    @Test
    public void racingWithAWinner() throws Exception {
        long gun = firstLap();
        for (int lap = 2; lap <= 3; lap++) store.recordPassing("chip14", gun + lap * 25 * 60_000L);
        RaceTimingActivity a = open();
        shoot(a, "winner");
        assertBibs(a, 24); // the winner's strip takes a row
    }

    @Test
    @Config(qualifiers = "iw-ldrtl-w600dp-h887dp-tvdpi")
    public void racingInHebrew() throws Exception {
        firstLap();
        RaceTimingActivity a = open();
        shoot(a, "hebrew");
        assertBibs(a, 28);
    }

    /** Each rider's race time so far, on their tile and among the leaders. */
    @Test
    @Config(qualifiers = "iw-ldrtl-w600dp-h887dp-tvdpi")
    public void raceTimeSoFar() throws Exception {
        prefs.setLeaderEndsRace(false);
        long gun = System.currentTimeMillis() - 78 * 60_000;
        store.startWave("", gun, true);
        for (int i = 0; i < 40; i++) {
            int lap = 23 * 60 + 41 + i * 9;
            laps("chip" + (10 + i), gun, lap, i < 30 ? 2 * lap + 26 : 0, i < 3 ? 3 * lap + 75 : 0);
        }
        RaceTimingActivity a = open();
        shoot(a, "total-grid");
        assertBibs(a, 24);
        List<String> grid = texts(a.findViewById(R.id.bibPagerInner));
        assertTrue(grid.toString(), grid.contains("הקפה 3/3 · 48:42")); // 13: 2 laps
        assertTrue(grid.toString(), grid.contains("הקפה 2/3 · 28:11")); // 40: one
        assertTrue(grid.toString(), grid.contains("הקפה 1/3"));         // 50: none yet
        a.findViewById(R.id.tabProgress).performClick();
        for (int i = 0; i < 10; i++) ShadowLooper.idleMainLooper(100, TimeUnit.MILLISECONDS);
        shoot(a, "total-leaders");
        ViewGroup box = a.findViewById(R.id.progressBox);
        List<String> t = texts(box);
        int at = t.indexOf("10"); // the leader: total, last lap, no gap
        assertEquals("[1:12:18.0, 24:30.0, —]", t.subList(at + 2, at + 5).toString());
        at = t.indexOf("40"); // one lap: the lap is the total
        assertEquals("[28:11.0, 28:11.0]", t.subList(at + 2, at + 4).toString());
        ViewGroup table = (ViewGroup) box.getChildAt(1);
        for (int i = 0; i < 35; i++) { // times, gaps and headings on one line each
            ViewGroup row = (ViewGroup) table.getChildAt(i);
            for (int j = 0; j < row.getChildCount(); j++) {
                if (row.getChildAt(j) instanceof TextView) {
                    TextView v = (TextView) row.getChildAt(j);
                    assertEquals(v.getText().toString(), 1, v.getLineCount());
                }
            }
        }
    }

    private static List<String> texts(View v) {
        List<String> out = new java.util.ArrayList<>();
        if (v instanceof TextView) out.add(((TextView) v).getText().toString());
        if (v instanceof ViewGroup) for (int i = 0; i < ((ViewGroup) v).getChildCount(); i++) out.addAll(texts(((ViewGroup) v).getChildAt(i)));
        return out;
    }

    private long firstLap() {
        long gun = System.currentTimeMillis() - 85 * 60_000;
        store.startWave("", gun, true);
        for (int i = 0; i < 40; i++) store.recordPassing("chip" + (10 + i), gun + (24 * 60 + i * 9) * 1000L);
        return gun;
    }

    @Test
    public void waveRaceWithAGunToGo() throws Exception {
        prefs.setStartType(RaceSetupActivity.TYPE_WAVE);
        for (int i = 0; i < 60; i++) {
            store.upsertRacer(new RaceStore.Racer("chip" + (10 + i), String.valueOf(10 + i),
                    FIRST[i % FIRST.length] + " " + LAST[i % LAST.length], "", i < 30 ? "גברים" : "נשים", "", "", "M"));
        }
        store.upsertWave("נשים", null, true);
        store.startWave("גברים", System.currentTimeMillis() - 5 * 60_000, true);
        RaceTimingActivity a = open();
        shoot(a, "waves");
        // The numbers and the next wave's gun share the space beside the clock.
        assertEquals(View.VISIBLE, a.findViewById(R.id.kpiRow).getVisibility());
        assertEquals(View.VISIBLE, a.findViewById(R.id.startWaveButton).getVisibility());
        assertWhole(a, R.id.startWaveLabel);
        assertBibs(a, 20);
    }

    @Test
    public void hiddenNamesStayHidden() {
        RaceTimingActivity a = open();
        assertEquals(a.getString(R.string.hide_name), text(a, R.id.aNamesLabel));
        a.findViewById(R.id.aSplits).performClick();
        assertEquals(a.getString(R.string.show_names), text(open(), R.id.aNamesLabel));
    }

    /** Race 30, 25.12: 42 (2 laps) and 44 (1) quit before the winner was in and
     *  were published as finishers, unasked; 61 was only read at the start. */
    @Test
    public void finishAsksAboutThoseWhoNeverCameBack() throws Exception {
        long gun = System.currentTimeMillis() - 85 * 60_000;
        prefs.setLeaderEndsRace(true);
        prefs.saveTimingSettings(130, 30, "תחרות לדוגמה"); // the start mat is no lap
        store.startWave("", gun, true);
        for (int i = 0; i < 60; i++) { // all in: the winner is 10, the last ones a lap down
            String chip = "chip" + (10 + i);
            if (java.util.Arrays.asList(42, 44, 61, 62).contains(10 + i)) continue;
            int lap = 12 * 60 + i * 9;
            laps(chip, gun, 10, lap, i < 25 ? 2 * lap : 2200 + i * 5, i < 25 ? 3 * lap : 0);
        }
        laps("chip42", gun, 13, 16 * 60 + 29, 34 * 60 + 30);
        laps("chip44", gun, 16, 17 * 60 + 30);
        laps("chip61", gun, 18);
        RaceTimingActivity a = open();
        a.findViewById(R.id.finishButton).performClick();
        ShadowLooper.idleMainLooper(300, TimeUnit.MILLISECONDS);
        android.app.AlertDialog d = (android.app.AlertDialog) org.robolectric.shadows.ShadowAlertDialog.getLatestDialog();
        shoot(d.getWindow().getDecorView(), a.getResources().getConfiguration().getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? "finish-he" : "finish");
        List<String> asked = new java.util.ArrayList<>();
        for (FinishCheck.Open o : FinishCheck.open(RaceResults.compute(store, prefs, true))) asked.add(o.r.bib + " " + o.suggested);
        java.util.Collections.sort(asked);
        assertEquals(java.util.Arrays.asList("42 DNF", "44 DNF", "61 DNF", "62 DNS"), asked);
        // 42 did finish after all; the rest as suggested.
        tap(d.getWindow().getDecorView(), a.getString(R.string.finish_open_finished), 42);
        d.getButton(android.app.AlertDialog.BUTTON_POSITIVE).performClick();
        ShadowLooper.idleMainLooper(300, TimeUnit.MILLISECONDS);
        java.util.Map<String, String> status = new java.util.HashMap<>();
        for (RaceStore.Racer r : store.startListEntries()) if (!r.status.isEmpty()) status.put(r.bib, r.status);
        assertEquals(java.util.Map.of("44", "DNF", "61", "DNF", "62", "DNS"), status);
        assertTrue(prefs.raceFinalized());
        // A DNF keeps the laps they did, and moves nobody else.
        java.util.Map<String, RaceEngine.Result> by = new java.util.HashMap<>();
        for (RaceEngine.Result r : RaceResults.compute(store, prefs, true)) by.put(r.bib, r);
        assertEquals("DNF 1/3", by.get("44").status + " " + by.get("44").laps + "/" + by.get("44").lapTarget);
        assertEquals((17 * 60 + 30) * 1000L, by.get("44").lapElapsed[0]);
        assertEquals("DNF 0", by.get("61").status + " " + by.get("61").laps);
        assertEquals(0, by.get("44").rank);
        assertEquals("finished 2", by.get("42").status + " " + by.get("42").laps);
        // A DNF who had done every lap still does not end the race for the rest.
        store.setRacerStatus("10", "DNF");
        for (RaceEngine.Result r : RaceResults.compute(store, prefs, true)) {
            if (r.bib.equals("10")) assertEquals("DNF 3", r.status + " " + r.laps);
            if (r.bib.equals("11")) assertEquals("finished 3 #1", r.status + " " + r.laps + " #" + r.rank);
        }
        store.setRacerStatus("10", "");
        // On a run a DNF is only a DNF.
        prefs.setSport("Running");
        for (RaceEngine.Result r : RaceResults.compute(store, prefs, true)) {
            if (r.bib.equals("44")) assertEquals("DNF 0", r.status + " " + r.laps);
        }
        prefs.setSport("MTB – Cross-country (XCO)");
        if (a.getResources().getConfiguration().getLayoutDirection() != View.LAYOUT_DIRECTION_RTL) return;
        ViewResultsActivity v = Robolectric.buildActivity(ViewResultsActivity.class).setup().get();
        ShadowLooper.idleMainLooper(300, TimeUnit.MILLISECONDS);
        android.widget.ScrollView sv = null;
        for (View p = v.findViewById(R.id.resultsList); p != null && sv == null; p = p.getParent() instanceof View ? (View) p.getParent() : null) {
            if (p instanceof android.widget.ScrollView) sv = (android.widget.ScrollView) p;
        }
        if (sv != null) sv.scrollTo(0, sv.getChildAt(0).getHeight());
        shoot(v, "results-dnf");
    }

    @Test
    @Config(qualifiers = "iw-ldrtl-w600dp-h887dp-tvdpi")
    public void finishAsksInHebrew() throws Exception { finishAsksAboutThoseWhoNeverCameBack(); }

    private void laps(String chip, long gun, int... secs) {
        for (int s : secs) if (s > 0) store.addPassing(new TagRead(chip, null, gun + s * 1000L, null));
    }

    /** Taps the choice reading `label` on the row of this bib. */
    private static void tap(View v, String label, int bib) {
        ViewGroup row = null;
        java.util.ArrayDeque<View> q = new java.util.ArrayDeque<>();
        q.add(v);
        while (!q.isEmpty()) {
            View x = q.poll();
            if (x instanceof TextView && ((TextView) x).getText().toString().replaceAll("[\u200e\u200f]", "").startsWith(bib + "  ")) row = (ViewGroup) x.getParent().getParent();
            if (x instanceof ViewGroup) for (int i = 0; i < ((ViewGroup) x).getChildCount(); i++) q.add(((ViewGroup) x).getChildAt(i));
        }
        for (int i = 0; i < row.getChildCount(); i++) {
            View c = row.getChildAt(i);
            if (c instanceof TextView && label.contentEquals(((TextView) c).getText())) { c.performClick(); return; }
        }
        throw new AssertionError("no " + label + " for " + bib);
    }

    /** Every sound on one page, and its switches take effect at once. */
    @Test
    @Config(qualifiers = "w600dp-h887dp-night-tvdpi")
    public void sounds() throws Exception {
        ChipTimingActivity a = Robolectric.buildActivity(ChipTimingActivity.class).setup().get();
        a.findViewById(R.id.tabSounds).performClick();
        ShadowLooper.idleMainLooper(300, TimeUnit.MILLISECONDS);
        shoot(a, "sounds");
        assertTrue(prefs.startHorn() && prefs.beepOnRead());
        a.findViewById(R.id.swBeepOnRead).performClick();
        assertTrue("the horn stays with the chip beep off", prefs.startHorn() && !prefs.beepOnRead());
        a.findViewById(R.id.swStartHorn).performClick();
        assertTrue(!prefs.startHorn());
    }

    /** The speaker row says where the sound comes out, as speakers come and go. */
    @Test
    @Config(qualifiers = "iw-ldrtl-w600dp-h887dp-night-tvdpi")
    public void speakerRow() throws Exception {
        org.robolectric.shadows.ShadowAudioManager am = org.robolectric.Shadows.shadowOf((android.media.AudioManager)
                RuntimeEnvironment.getApplication().getSystemService(android.content.Context.AUDIO_SERVICE));
        am.setOutputDevices(java.util.Collections.emptyList());
        ChipTimingActivity a = Robolectric.buildActivity(ChipTimingActivity.class).setup().get();
        a.findViewById(R.id.tabSounds).performClick();
        ShadowLooper.idleMainLooper(300, TimeUnit.MILLISECONDS);
        TextView s = a.findViewById(R.id.speakerStatus);
        assertEquals(a.getString(R.string.speaker_none), s.getText().toString());
        am.addOutputDevice(org.robolectric.shadows.AudioDeviceInfoBuilder.newBuilder()
                .setType(android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP).build(), true);
        ShadowLooper.idleMainLooper(300, TimeUnit.MILLISECONDS);
        assertTrue(s.getText().toString(), s.getText().toString().endsWith("הטאבלט שותק"));
        shoot(a, "speaker");
        a.findViewById(R.id.swBluetoothOnly).performClick();
        assertTrue(s.getText().toString(), s.getText().toString().endsWith("הצליל גם מהטאבלט"));
        assertTrue(!prefs.bluetoothOnly());
    }

    /** Not a race screen: only that it opens, and how it looks. */
    @Test
    @Config(qualifiers = "w600dp-h887dp-night-tvdpi")
    public void home() throws Exception {
        MainActivity a = Robolectric.buildActivity(MainActivity.class).setup().get();
        ShadowLooper.idleMainLooper(300, TimeUnit.MILLISECONDS);
        shoot(a, "home");
        assertTrue(a.findViewById(R.id.homeCardAction).isShown());
    }

    private RaceTimingActivity open() {
        ActivityController<RaceTimingActivity> c = Robolectric.buildActivity(RaceTimingActivity.class);
        c.setup();
        for (int i = 0; i < 20; i++) ShadowLooper.idleMainLooper(100, TimeUnit.MILLISECONDS);
        return c.get();
    }

    private static String text(RaceTimingActivity a, int id) {
        return ((TextView) a.findViewById(id)).getText().toString();
    }

    /** At least this many bibs on the first page, each one wholly on screen
     *  with none of its text cut off. */
    private static void assertBibs(RaceTimingActivity a, int atLeast) {
        View pager = a.findViewById(R.id.bibPager);
        ViewGroup page = (ViewGroup) ((ViewGroup) a.findViewById(R.id.bibPagerInner)).getChildAt(0);
        int n = page.getChildCount();
        System.out.println("bibs on the first page: " + n + ", grid " + pager.getWidth() + "x" + pager.getHeight() + "px");
        assertTrue("only " + n + " bibs", n >= atLeast);
        Rect all = new Rect();
        for (int i = 0; i < n; i++) {
            View tile = page.getChildAt(i);
            assertTrue(tile.getGlobalVisibleRect(all));
            assertEquals("tile " + i + " is cut off", tile.getHeight(), all.height());
            assertWhole(tile);
        }
        for (int id : new int[]{R.id.clockText, R.id.clockSub, R.id.jcStatus, R.id.jcUndo,
                R.id.restartButton, R.id.finishButton}) assertWhole(a, id);
    }

    private static void assertWhole(RaceTimingActivity a, int id) { assertWhole(a.findViewById(id)); }

    private static void assertWhole(View v) {
        if (!v.isShown()) return;
        if (v instanceof ViewGroup) {
            for (int i = 0; i < ((ViewGroup) v).getChildCount(); i++) assertWhole(((ViewGroup) v).getChildAt(i));
        } else if (v instanceof TextView && ((TextView) v).length() > 0) {
            Rect r = new Rect();
            assertTrue("\"" + ((TextView) v).getText() + "\" is off screen", v.getGlobalVisibleRect(r));
            assertEquals("\"" + ((TextView) v).getText() + "\" is cut off", v.getHeight(), r.height());
        }
    }

    private static void shoot(android.app.Activity a, String name) throws Exception {
        shoot(a.getWindow().getDecorView(), name);
    }

    private static void shoot(View root, String name) throws Exception {
        Bitmap b = Bitmap.createBitmap(root.getWidth(), root.getHeight(), Bitmap.Config.ARGB_8888);
        root.draw(new Canvas(b));
        File dir = new File("build/screens");
        dir.mkdirs();
        try (FileOutputStream out = new FileOutputStream(new File(dir, name + ".jpg"))) {
            b.compress(Bitmap.CompressFormat.JPEG, 82, out);
        }
    }
}
