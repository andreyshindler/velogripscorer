package com.velogrip.rfid;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

/**
 * Who, at Finish race, has no finish to show for it — asked about one by one,
 * by name, before the results go out.
 *
 * It used to ask only about riders without a single lap, all together. A rider
 * who gave some laps and then quit was finished at their last crossing without
 * a word: closing the race with laps down is meant for those who cross after
 * the winner, and these never came back. Asked and not decided, because a
 * finish the reader missed looks exactly the same from here.
 */
final class FinishCheck {

    private FinishCheck() { }

    /** One rider to decide on. */
    static final class Open {
        final RaceEngine.Result r;
        /** What they are unless the operator says otherwise, and the other
         *  choice. "" is: finished, with the laps they have. */
        final String suggested, other;
        Open(RaceEngine.Result r, String suggested, String other) {
            this.r = r; this.suggested = suggested; this.other = other;
        }
    }

    /** @param results the race as it would be closed (RaceResults.compute with
     *                 finalizeLapsDown). */
    static List<Open> open(List<RaceEngine.Result> results) {
        List<Open> out = new ArrayList<>();
        for (RaceEngine.Result r : results) {
            if (r.bib == null || r.bib.isEmpty()) continue;
            if ("on_course".equals(r.status) || "not_started".equals(r.status)) {
                // No lap at all. Read at the start mat: they set off.
                out.add(r.seenSinceGun ? new Open(r, "DNF", "DNS") : new Open(r, "DNS", "DNF"));
            } else if ("finished".equals(r.status) && r.leaderDone && r.laps < r.lapTarget && r.lapsDown == 0) {
                // Short of the distance, and not on a crossing after the winner
                // (those are laps down, a finish): last seen before that.
                out.add(new Open(r, "DNF", ""));
            }
        }
        return out;
    }

    /** Asks; `done` gets a status per bib for those that are to have one. */
    static AlertDialog ask(Activity a, List<Open> open, Consumer<Map<String, String>> done) {
        final Map<String, String> chosen = new LinkedHashMap<>();
        LinearLayout list = new LinearLayout(a);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setPadding(dp(a, 20), dp(a, 4), dp(a, 20), dp(a, 4));
        TextView help = text(a, a.getString(R.string.finish_open_help), 14, R.color.text_muted, false);
        help.setPadding(0, 0, 0, dp(a, 6));
        list.addView(help);
        for (Open o : open) {
            chosen.put(o.r.bib, o.suggested);
            LinearLayout row = new LinearLayout(a);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(0, dp(a, 7), 0, dp(a, 7));
            LinearLayout who = new LinearLayout(a);
            who.setOrientation(LinearLayout.VERTICAL);
            who.addView(text(a, (rtl(a) ? "\u200f" : "\u200e") + o.r.bib + "  " + (o.r.name == null ? "" : o.r.name), 17, R.color.text_primary, true));
            who.addView(text(a, detail(a, o.r), 13, R.color.text_muted, false));
            row.addView(who, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
            final TextView first = choice(a, o.suggested), second = choice(a, o.other);
            final Runnable paint = () -> {
                style(a, first, o.suggested.equals(chosen.get(o.r.bib)));
                style(a, second, o.other.equals(chosen.get(o.r.bib)));
            };
            first.setOnClickListener(v -> { chosen.put(o.r.bib, o.suggested); paint.run(); });
            second.setOnClickListener(v -> { chosen.put(o.r.bib, o.other); paint.run(); });
            paint.run();
            row.addView(first);
            row.addView(second);
            list.addView(row);
        }
        ScrollView scroll = new ScrollView(a);
        scroll.addView(list);
        return new AlertDialog.Builder(a)
                .setTitle(a.getResources().getQuantityString(R.plurals.finish_open_title, open.size(), open.size()))
                .setView(scroll)
                .setPositiveButton(R.string.finish_race_ok, (d, w) -> {
                    chosen.values().removeIf(String::isEmpty);
                    done.accept(chosen);
                })
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    private static String detail(Activity a, RaceEngine.Result r) {
        if (r.laps > 0) {
            return a.getString(R.string.finish_open_laps, r.laps, r.lapTarget,
                    RaceEngine.formatElapsed(r.lapElapsed[r.lapElapsed.length - 1], 0));
        }
        return a.getString(r.seenSinceGun ? R.string.finish_open_start_only : R.string.finish_open_never);
    }

    /** The app's side, not the text's: a Hebrew name stays over its line, after
     *  its bib, in the English app too. */
    private static boolean rtl(Activity a) {
        return a.getResources().getConfiguration().getLayoutDirection() == View.LAYOUT_DIRECTION_RTL;
    }

    private static TextView text(Activity a, String s, int sp, int color, boolean bold) {
        TextView t = new TextView(a);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(a.getColor(color));
        t.setGravity(rtl(a) ? Gravity.RIGHT : Gravity.LEFT);
        if (bold) t.setTypeface(null, Typeface.BOLD);
        return t;
    }

    private static TextView choice(Activity a, String status) {
        TextView t = text(a, status.isEmpty() ? a.getString(R.string.finish_open_finished) : status, 14, R.color.text_muted, true);
        t.setGravity(Gravity.CENTER);
        t.setMinWidth(dp(a, 64));
        t.setMinHeight(dp(a, 42));
        t.setPadding(dp(a, 10), 0, dp(a, 10), 0);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMarginStart(dp(a, 6));
        t.setLayoutParams(lp);
        return t;
    }

    private static void style(Activity a, TextView t, boolean on) {
        t.setBackgroundResource(on ? R.drawable.bg_segment_on : R.drawable.bg_segment);
        t.setTextColor(on ? 0xFF111111 : a.getColor(R.color.text_muted));
        t.setSelected(on);
    }

    private static int dp(Activity a, int v) { return Math.round(v * a.getResources().getDisplayMetrics().density); }
}
