package com.velogrip.rfid;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;

/**
 * Where the race sounds come out.
 *
 * They play on the alarm stream, so that a muted tablet is still heard. But
 * Android plays an alarm on the tablet AND on a Bluetooth speaker, a moment
 * apart: every number came out twice. Media goes to the Bluetooth speaker
 * alone, so while one is connected (and the switch is on) the sounds are media.
 * Asked again for every sound: a speaker that drops out mid-race puts the next
 * one back on the tablet, as an alarm.
 */
final class Speaker {

    private static volatile Context app;
    /** The media volume before it was raised; -1 = not raised. */
    private static int savedMedia = -1;

    private Speaker() { }

    /** For the sounds made without a Context at hand (LoudBeep.play). */
    static void use(Context ctx) { if (app == null && ctx != null) app = ctx.getApplicationContext(); }

    /** The Bluetooth speaker connected now, or null. */
    static AudioDeviceInfo bluetooth(Context ctx) {
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return null;
            for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                int t = d.getType();
                if (t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || t == AudioDeviceInfo.TYPE_BLE_SPEAKER
                        || t == AudioDeviceInfo.TYPE_BLE_HEADSET) return d;
            }
        } catch (RuntimeException ignored) { }
        return null;
    }

    /** Whether the sounds go to a Bluetooth speaker alone. */
    static boolean alone(Context ctx) {
        return ctx != null && new Prefs(ctx).bluetoothOnly() && bluetooth(ctx) != null;
    }

    static int usage() { return alone(app) ? AudioAttributes.USAGE_MEDIA : AudioAttributes.USAGE_ALARM; }
    static int stream() { return alone(app) ? AudioManager.STREAM_MUSIC : AudioManager.STREAM_ALARM; }

    /** The speaker at full volume, once each time it is connected: turned down
     *  by hand after that (the volume keys, the speaker's own), it stays down. */
    static synchronized void raise(Context ctx) {
        use(ctx);
        if (!alone(ctx)) { savedMedia = -1; return; }
        if (savedMedia >= 0) return;
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            savedMedia = am.getStreamVolume(AudioManager.STREAM_MUSIC);
            am.setStreamVolume(AudioManager.STREAM_MUSIC, am.getStreamMaxVolume(AudioManager.STREAM_MUSIC), 0);
        } catch (RuntimeException ignored) { }
    }

    /** Its volume back as it was. With the speaker gone there is nothing to put
     *  back: Android keeps a media volume for each device. */
    static synchronized void restore(Context ctx) {
        int was = savedMedia;
        savedMedia = -1;
        if (was < 0 || bluetooth(ctx) == null) return;
        try {
            ((AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE)).setStreamVolume(AudioManager.STREAM_MUSIC, was, 0);
        } catch (RuntimeException ignored) { }
    }
}
