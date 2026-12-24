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
}
