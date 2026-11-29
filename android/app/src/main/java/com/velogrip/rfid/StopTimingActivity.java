package com.velogrip.rfid;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.os.Bundle;

/**
 * Opened from the timing notification's "Stop timing" button: asks, then stops
 * the reader bridge so the reader is free for another app or tablet. A dialog
 * over whatever is on screen — no layout of its own.
 */
public class StopTimingActivity extends Activity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle(getString(R.string.stop_timing_title, getString(R.string.app_name)))
                .setMessage(R.string.stop_timing_message)
                .setPositiveButton(R.string.notif_stop_timing, (d, w) -> {
                    startService(new Intent(this, BridgeService.class).setAction(BridgeService.ACTION_STOP));
                    finish();
                })
                .setNegativeButton(android.R.string.cancel, (d, w) -> finish())
                .setOnCancelListener(d -> finish())
                .show();
    }
}
