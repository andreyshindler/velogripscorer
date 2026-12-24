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
    public void vpnIsNoticed() {
        assertFalse(ReaderNet.vpnOn(app));
        ConnectivityManager cm = (ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkCapabilities caps = ShadowNetworkCapabilities.newInstance();
        Shadows.shadowOf(caps).addTransportType(NetworkCapabilities.TRANSPORT_VPN);
        Shadows.shadowOf(cm).setNetworkCapabilities(cm.getActiveNetwork(), caps);
        assertTrue(ReaderNet.vpnOn(app));
    }
}
