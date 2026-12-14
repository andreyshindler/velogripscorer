package com.velogrip.rfid;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RectF;
import android.view.View;

/** A small ring in a tile's corner: the share of the laps done, in the lap's colour. */
final class LapRing extends View {
    private final Paint track = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint arc = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF box = new RectF();
    private final float frac;

    LapRing(Context ctx, float frac, int color, int strokePx) {
        super(ctx);
        this.frac = Math.max(0f, Math.min(1f, frac));
        track.setStyle(Paint.Style.STROKE);
        track.setStrokeWidth(strokePx);
        track.setColor(0xFF2B3550);
        arc.setStyle(Paint.Style.STROKE);
        arc.setStrokeWidth(strokePx);
        arc.setStrokeCap(Paint.Cap.ROUND);
        arc.setColor(color);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        float s = track.getStrokeWidth() / 2f;
        box.set(s, s, getWidth() - s, getHeight() - s);
        canvas.drawOval(box, track);
        if (frac > 0f) canvas.drawArc(box, -90f, 360f * frac, false, arc);
    }
}
