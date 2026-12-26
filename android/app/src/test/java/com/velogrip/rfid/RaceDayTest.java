package com.velogrip.rfid;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowNetworkCapabilities;

/** Small things that misled the operator on a race day. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 33)
public class RaceDayTest {
    private final Context app = RuntimeEnvironment.getApplication();

    @Test
    public void publishedBelongsToTheRace() {
        Prefs p = new Prefs(app);
        // As an older build left it: a date with no race to it.
        app.getSharedPreferences("bridge", Context.MODE_PRIVATE).edit().putLong("publishedAt", 1000L).commit();
        p.savePairing("t1", "Race 1", "a@b.c", 1);
        assertEquals(0, p.publishedAt());
        p.setPublishedAt(5000L);
        assertEquals(5000L, p.publishedAt());
        p.savePairing("t2", "Race 2", "a@b.c", 2);
        assertEquals("another race is not published", 0, p.publishedAt());
        p.savePairing("t1", "Race 1", "a@b.c", 1);
        assertEquals("back to the first, still published", 5000L, p.publishedAt());
    }

    @Test
    public void lapsSetHereWaitForTheWebsite() {
        Prefs p = new Prefs(app);
        p.savePairing("t", "Race", "a@b.c", 7);
        p.addLapsPending("MTB", 3);
        java.util.Map<String, Integer> sent = p.lapsPending();
        assertEquals(Integer.valueOf(3), sent.get("MTB"));
        p.addLapsPending("MTB", 4); // changed again while the 3 was on its way
        p.clearLapsPending(sent);
        assertEquals(Integer.valueOf(4), p.lapsPending().get("MTB"));
        p.savePairing("t", "Other", "a@b.c", 8);
        assertTrue("another race has none", p.lapsPending().isEmpty());
    }

    @Test
    public void lapCountsAreCompared() throws Exception {
        Prefs p = new Prefs(app);
        com.velogrip.rfid.db.RaceStore store = new com.velogrip.rfid.db.RaceStore(app);
        p.setRecordLaps(true);
        store.upsertRacer(new com.velogrip.rfid.db.RaceStore.Racer("c1", "1", "A", "", "", "MTB"));
        store.setLaps("MTB", 3);
        // Race 46: copied with 2 laps, timed over 3.
        java.util.List<ResultsPublisher.LapDiff> d = diffs("{record_laps:1,race_laps:null,lap_targets:{MTB:2}}", p, store);
        assertEquals(1, d.size());
        assertEquals("MTB 3 2", d.get(0).distance + " " + d.get(0).here + " " + d.get(0).web);
        assertTrue(diffs("{record_laps:1,race_laps:null,lap_targets:{MTB:3}}", p, store).isEmpty());
        assertTrue("race-wide count", diffs("{record_laps:1,race_laps:3,lap_targets:{}}", p, store).isEmpty());
        assertEquals("no count there", 0, diffs("{record_laps:1,race_laps:null,lap_targets:{}}", p, store).get(0).web);
        assertEquals("laps off there", 1, diffs("{record_laps:0,race_laps:3,lap_targets:{}}", p, store).get(0).web);
        store.setLaps("MTB", 1);
        assertTrue("a plain race", diffs("{record_laps:1,race_laps:null,lap_targets:{}}", p, store).isEmpty());
    }

    private static java.util.List<ResultsPublisher.LapDiff> diffs(String web, Prefs p, com.velogrip.rfid.db.RaceStore s) throws Exception {
        return ResultsPublisher.lapDiffs(new org.json.JSONObject(web), p, s);
    }

    @Test
    public void vpnIsNoticed() {
        assertFalse(ReaderNet.vpnOn(app));
        ConnectivityManager cm = (ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkCapabilities caps = ShadowNetworkCapabilities.newInstance();
        Shadows.shadowOf(caps).addTransportType(NetworkCapabilities.TRANSPORT_VPN);
        Shadows.shadowOf(cm).setNetworkCapabilities(cm.getActiveNetwork(), caps);
        assertTrue(ReaderNet.vpnOn(app));
    }

    /**
     * Race 30: the winner's chip fell off and he was marked by hand. Rider 89
     * came in 13 s later, was done, and stood by the reader; his chip was
     * recorded again at 49:57.9 because only a chip could end the race.
     */
    @Test
    public void aWinnerMarkedByHandEndsTheRace() {
        long gun = race();
        BridgeService b = org.robolectric.Robolectric.buildService(BridgeService.class).create().get();
        read(b, "c31", gun, 695);
        for (String c : new String[]{"c80", "c89", "c60", "c45"}) read(b, c, gun, 1000);
        read(b, "c80", gun, 1450);
        read(b, "c45", gun, 2100);
        mark("c31", gun, 1441);
        mark("c31", gun, 2156);      // the winner, by hand
        read(b, "c89", gun, 2169);   // done, a lap short
        read(b, "c89", gun, 2210);   // beside the reader, before the next rider is in
        read(b, "c80", gun, 2214);   // second, by chip
        read(b, "c89", gun, 2998);
        read(b, "c45", gun, 3842);   // was on their last lap: still counts
        assertEquals("89 is done after two", 2, store.passingsForEpc("c89").size());
        assertEquals(3, store.passingsForEpc("c80").size());
        assertEquals(3, store.passingsForEpc("c45").size());

        // The app closed and opened again: still over.
        BridgeService again = org.robolectric.Robolectric.buildService(BridgeService.class).create().get();
        read(again, "c89", gun, 3900);
        assertEquals(2, store.passingsForEpc("c89").size());
    }

    @Test
    public void aLeaderTakenOutEndsNothing() {
        long gun = race();
        BridgeService b = org.robolectric.Robolectric.buildService(BridgeService.class).create().get();
        for (String c : new String[]{"c31", "c89"}) read(b, c, gun, 1000);
        mark("c31", gun, 1500);
        mark("c31", gun, 2000);
        read(b, "c89", gun, 2100);
        store.setRacerStatus("31", "DNF"); // marked by mistake
        prefs.setCrossingsEdited();
        read(b, "c89", gun, 3000);
        assertEquals("89 rides on", 3, store.passingsForEpc("c89").size());
    }

    /** "55" on every lap, "55 סיים" on the last one, whichever way it became the last. */
    @Test
    public void theLastLapIsSaidAsAFinish() {
        long gun = race();
        prefs.setSpeakBib(true);
        BridgeService b = org.robolectric.Robolectric.buildService(BridgeService.class).create().get();
        assertEquals("31", said(b, "c31", gun, 700));
        assertEquals("80", said(b, "c80", gun, 710));
        assertEquals("89", said(b, "c89", gun, 1000));
        assertEquals("31", said(b, "c31", gun, 1400));
        assertEquals("80", said(b, "c80", gun, 1500));
        assertEquals("all three laps", "31 finished", said(b, "c31", gun, 2100));
        assertEquals("80 finished", said(b, "c80", gun, 2200));
        assertEquals("one short, the leader being in", "89 finished", said(b, "c89", gun, 2400));
        assertEquals("standing by the gate: silence", null, said(b, "c89", gun, 2500));
        prefs.setAnnounceFinish(false);
        assertEquals("switched off", "45", said(b, "c45", gun, 2600));
    }

    @Test
    public void withoutLapsEveryCrossingIsAFinish() {
        long gun = race();
        prefs.setSpeakBib(true);
        prefs.setRaceLaps(1);
        BridgeService b = org.robolectric.Robolectric.buildService(BridgeService.class).create().get();
        assertEquals("31 finished", said(b, "c31", gun, 700));
        assertEquals("80 finished", said(b, "c80", gun, 701));
        assertEquals("89 finished", said(b, "c89", gun, 702));
        assertEquals("once", null, said(b, "c31", gun, 900));
        prefs.setRecordLaps(false); // a run
        prefs.setRaceLaps(0);
        assertEquals("60 finished", said(b, "c60", gun, 1000));
        mark("c45", gun, 1100);
        assertTrue("by hand", FinishCall.isFinish(prefs, store, "45", gun + 1_100_000L));
    }

    @Test
    public void lapsWithNoCountHaveNoLast() {
        assertFalse(FinishCall.isFinish(9, Integer.MAX_VALUE, 5000, 0));
        assertFalse(FinishCall.isFinish(9, Integer.MAX_VALUE, 5000, 4000));
    }

    @Test
    public void aFinishMarkedByHandIsSaidAsOne() {
        long gun = race();
        mark("c31", gun, 700);
        assertFalse("a lap", FinishCall.isFinish(prefs, store, "31", gun + 700_000L));
        mark("c31", gun, 2100);
        assertFalse(FinishCall.isFinish(prefs, store, "31", gun + 2_100_000L));
        mark("c31", gun, 1400); // the one missed, filled in: now 2100 is the finish, not this
        assertFalse(FinishCall.isFinish(prefs, store, "31", gun + 1_400_000L));
        assertTrue(FinishCall.isFinish(prefs, store, "31", gun + 2_100_000L));
        mark("c80", gun, 2200);
        assertTrue("the leader is in", FinishCall.isFinish(prefs, store, "80", gun + 2_200_000L));
        assertFalse(FinishCall.isFinish(prefs, store, "404", gun));
    }

    @Test
    public void theFinishInWords() {
        assertEquals("55 סיים", BibVoice.finishLine(app, "55", false, true));
        assertEquals("55 סיימה", BibVoice.finishLine(app, "55", true, true));
        assertEquals("55 finished", BibVoice.finishLine(app, "55", false, false));
    }

    /** An alarm plays on the tablet and on the Bluetooth speaker, a moment apart. */
    @Test
    public void aBluetoothSpeakerPlaysAlone() {
        android.media.AudioManager am = (android.media.AudioManager) app.getSystemService(Context.AUDIO_SERVICE);
        org.robolectric.shadows.ShadowAudioManager shadow = Shadows.shadowOf(am);
        int music = android.media.AudioManager.STREAM_MUSIC, max = am.getStreamMaxVolume(music);
        android.media.AudioDeviceInfo jbl = org.robolectric.shadows.AudioDeviceInfoBuilder.newBuilder()
                .setType(android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP).build();
        shadow.setOutputDevices(java.util.Collections.emptyList());
        am.setStreamVolume(music, 4, 0);
        LoudBeep.boost(app);
        assertEquals("the tablet, muted or not", android.media.AudioAttributes.USAGE_ALARM, Speaker.usage());
        assertEquals("the tablet's media is not touched", 4, am.getStreamVolume(music));

        shadow.setOutputDevices(java.util.Collections.singletonList(jbl)); // mid-race
        LoudBeep.boostFor(app, 1000);
        assertEquals(android.media.AudioAttributes.USAGE_MEDIA, Speaker.usage());
        assertEquals(music, Speaker.stream());
        assertEquals("loud", max, am.getStreamVolume(music));
        am.setStreamVolume(music, 9, 0);
        LoudBeep.boostFor(app, 1000);
        assertEquals("turned down by hand, it stays down", 9, am.getStreamVolume(music));

        new Prefs(app).setBluetoothOnly(false);
        assertEquals("switched off: both, as before", android.media.AudioAttributes.USAGE_ALARM, Speaker.usage());
        new Prefs(app).setBluetoothOnly(true);
        LoudBeep.restore(app);
        assertEquals("back as it was", 4, am.getStreamVolume(music));

        shadow.setOutputDevices(java.util.Collections.emptyList()); // its battery ran out
        assertEquals("the tablet again", android.media.AudioManager.STREAM_ALARM, Speaker.stream());
    }

    private String said(BridgeService b, String chip, long gun, int secs) {
        b.lastSaid = null;
        read(b, chip, gun, secs);
        return b.lastSaid;
    }

    private Prefs prefs;
    private com.velogrip.rfid.db.RaceStore store;

    private long race() {
        prefs = new Prefs(app);
        store = new com.velogrip.rfid.db.RaceStore(app);
        prefs.setSport("MTB – Cross-country (XCO)");
        prefs.setRecordLaps(true);
        prefs.setRaceLaps(3);
        prefs.setLeaderEndsRace(true);
        prefs.saveTimingSettings(130, 30, "Race");
        prefs.setSpeakBib(false);
        prefs.setAnnounceWinner(false);
        prefs.setBeepOnRead(false);
        for (String bib : new String[]{"31", "80", "89", "60", "45"}) {
            store.upsertRacer(new com.velogrip.rfid.db.RaceStore.Racer("c" + bib, bib, "R" + bib, "", "", ""));
        }
        long gun = System.currentTimeMillis() - 90 * 60_000;
        store.startWave("", gun, true);
        return gun;
    }

    private void read(BridgeService b, String chip, long gun, int secs) {
        b.handleReads(java.util.Collections.singletonList(new TagRead(chip, null, gun + secs * 1000L, null)));
    }

    /** As the console does it. */
    private void mark(String chip, long gun, int secs) {
        store.recordPassing(chip, gun + secs * 1000L);
        prefs.setCrossingsEdited();
        try { Thread.sleep(2); } catch (InterruptedException e) { throw new AssertionError(e); } // the stamp is a time
    }
}
