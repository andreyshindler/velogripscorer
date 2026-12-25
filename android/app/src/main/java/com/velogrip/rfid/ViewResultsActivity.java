package com.velogrip.rfid;

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.velogrip.rfid.db.RaceStore;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;

/**
 * Results & publish (VeloGrip Next). One row of tabs — per distance its
 * Overall, Female, Male and each category, women's categories first — with
 * the ranked list for the picked tab right under it, and publishing at the
 * bottom: publish / publish again, share the link, open the page.
 *
 * It replaces the classic View results (a menu of segments), Segment results
 * (the list behind each) and the publish half of Post results; the race photo
 * and sport stay on Post results, one tap away ("Photo & sport").
 *
 * Places: finishers ranked within the tab by laps then time, ties sharing a
 * place; the overall podium is five deep (🥇🥈🥉🏅🏅) like the website, a
 * category's three. DNS / DNF / DSQ list below the finishers.
 */
public class ViewResultsActivity extends BaseActivity {

    private Prefs prefs;
    private RaceStore store;
    private final Handler ui = new Handler(Looper.getMainLooper());
    /** The picked tab; kept across re-renders (e.g. back from Racer info). */
    private String tabKey;
    private boolean publishing;

    /** One results tab: which distance, and within it a gender or a category. */
    private static final class Tab {
        final String key, label, distance, category, gender; // gender "", "F" or "M"
        Tab(String label, String distance, String category, String gender) {
            this.label = label; this.distance = distance; this.category = category; this.gender = gender;
            this.key = distance + "|" + category + "|" + gender;
        }
        boolean overall() { return category.isEmpty() && gender.isEmpty(); }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_view_results);
        prefs = new Prefs(this);
        store = new RaceStore(this);

        String contest = prefs.contestTitle();
        ((TextView) findViewById(R.id.subTitle)).setText(
                contest.isEmpty() ? getString(R.string.race_title) : contest);

        findViewById(R.id.homeButton).setOnClickListener(v -> goHome());
        findViewById(R.id.shareButton).setOnClickListener(v -> shareLink());
        findViewById(R.id.shareLinkButton).setOnClickListener(v -> shareLink());
        findViewById(R.id.openLink).setOnClickListener(v -> openLink());
        findViewById(R.id.publishButton).setOnClickListener(v -> publish());
        findViewById(R.id.morePublish).setOnClickListener(v ->
                startActivity(new Intent(this, PostResultsActivity.class)));
    }

    @Override
    protected void onResume() {
        super.onResume();
        render();
        showPublishState(null);
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (store != null) store.close();
    }

    private void goHome() {
        Intent i = new Intent(this, MainActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        startActivity(i);
    }

    // ---- tabs + list ----

    private void render() {
        List<RaceEngine.Result> results = RaceResults.compute(store, prefs, prefs.raceFinalized());
        List<Tab> tabs = tabs(results);
        Tab current = null;
        for (Tab t : tabs) if (t.key.equals(tabKey)) current = t;
        if (current == null && !tabs.isEmpty()) current = tabs.get(0);
        tabKey = current == null ? null : current.key;

        LinearLayout row = findViewById(R.id.tabsRow);
        row.removeAllViews();
        for (Tab t : tabs) row.addView(tabChip(t, t == current));

        LinearLayout list = findViewById(R.id.resultsList);
        list.removeAllViews();
        if (current == null) {
            list.addView(note(getString(R.string.rp_none)));
            return;
        }
        renderTab(list, results, current);
    }

    private List<Tab> tabs(List<RaceEngine.Result> results) {
        LinkedHashSet<String> distances = new LinkedHashSet<>();
        for (RaceEngine.Result r : results) distances.add(r.distance);
        boolean several = distances.size() > 1;
        List<Tab> out = new ArrayList<>();
        for (String d : distances) {
            String prefix = several ? (d.isEmpty() ? getString(R.string.all_racers) : d) + " · " : "";
            boolean f = false, m = false;
            List<String> cats = new ArrayList<>();
            for (RaceEngine.Result r : results) {
                if (!r.distance.equals(d)) continue;
                if (isFemale(r.gender)) f = true; else if (isMale(r.gender)) m = true;
                if (!r.category.isEmpty() && !cats.contains(r.category)) cats.add(r.category);
            }
            out.add(new Tab(prefix + getString(R.string.overall), d, "", ""));
            if (f) out.add(new Tab(prefix + getString(R.string.gender_female), d, "", "F"));
            if (m) out.add(new Tab(prefix + getString(R.string.gender_male), d, "", "M"));
            // Women's categories first, then by the number in the label ("עד 43"
            // before "44-45"), the order the website uses.
            Collections.sort(cats, (a, b) -> {
                boolean wa = womenCategory(a), wb = womenCategory(b);
                if (wa != wb) return wa ? -1 : 1;
                int na = firstNumber(a), nb = firstNumber(b);
                return na != nb ? Integer.compare(na, nb) : a.compareTo(b);
            });
            for (String c : cats) out.add(new Tab(prefix + c, d, c, ""));
        }
        return out;
    }

    private void renderTab(LinearLayout list, List<RaceEngine.Result> results, Tab tab) {
        List<RaceEngine.Result> finishers = new ArrayList<>(), rest = new ArrayList<>();
        for (RaceEngine.Result r : results) {
            if (!r.distance.equals(tab.distance)) continue;
            if (!tab.category.isEmpty() && !r.category.equals(tab.category)) continue;
            if (tab.gender.equals("F") && !isFemale(r.gender)) continue;
            if (tab.gender.equals("M") && !isMale(r.gender)) continue;
            if ("finished".equals(r.status)) finishers.add(r); else rest.add(r);
        }
        Collections.sort(finishers, (a, b) -> a.laps != b.laps
                ? b.laps - a.laps : Long.compare(a.elapsedMs, b.elapsedMs));
        int dec = prefs.timingDecimals();
        int podium = tab.overall() ? 5 : 3;
        int place = 0;
        String prevTime = null;
        int prevLaps = -1;
        boolean alt = false;
        for (int i = 0; i < finishers.size(); i++) {
            RaceEngine.Result r = finishers.get(i);
            String time = RaceEngine.formatElapsed(r.elapsedMs, dec);
            if (!(time.equals(prevTime) && r.laps == prevLaps)) place = i + 1; // ties share a place
            prevTime = time;
            prevLaps = r.laps;
            list.addView(resultRow(place, place <= podium, r, time, alt));
            alt = !alt;
        }
        for (RaceEngine.Result r : rest) {
            String tag = r.status == null || r.status.isEmpty() || "on_course".equals(r.status)
                    || "not_started".equals(r.status) ? getString(R.string.status_dns) : r.status;
            if ("on_course".equals(r.status)) tag = "–";
            if ("DNF".equals(r.status) && r.lapTarget > 1) tag = r.laps + "/" + r.lapTarget + "  DNF";
            list.addView(resultRow(0, false, r, tag, alt));
            alt = !alt;
        }
        if (finishers.isEmpty() && rest.isEmpty()) list.addView(note(getString(R.string.rp_none)));
        else list.addView(note(getString(R.string.rp_finishers, finishers.size())));
    }

    private static final String[] MEDALS = {"", "🥇", "🥈", "🥉", "🏅", "🏅"};

    private View resultRow(int place, boolean medal, RaceEngine.Result r, String time, boolean alt) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setLayoutDirection(View.LAYOUT_DIRECTION_LTR); // columns stay put under Hebrew
        row.setBackgroundColor(getColor(alt ? R.color.surface_alt : R.color.surface));
        row.setPadding(dp(12), dp(12), dp(12), dp(12));

        String pl = place == 0 ? "–" : String.valueOf(place);
        if (medal && place < MEDALS.length) pl = place + " " + MEDALS[place];
        row.addView(cell(pl, dp(56), true));
        row.addView(cell(r.bib, dp(48), true));

        LinearLayout who = new LinearLayout(this);
        who.setOrientation(LinearLayout.VERTICAL);
        who.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        who.setPadding(dp(8), 0, dp(8), 0);
        TextView name = new TextView(this);
        name.setText(r.name);
        name.setTextSize(17);
        name.setTextColor(getColor(R.color.text_primary));
        name.setGravity(Gravity.LEFT);
        who.addView(name);
        if (!r.category.isEmpty()) {
            TextView cat = new TextView(this);
            cat.setText(r.category);
            cat.setTextSize(13);
            cat.setTextColor(getColor(R.color.text_muted));
            cat.setGravity(Gravity.LEFT);
            who.addView(cat);
        }
        row.addView(who);

        TextView t = new TextView(this);
        t.setText(time);
        t.setTextSize(17);
        t.setTextColor(getColor(R.color.text_primary));
        t.setTypeface(android.graphics.Typeface.MONOSPACE, android.graphics.Typeface.BOLD);
        row.addView(t);

        row.setOnClickListener(v -> {
            if (r.bib == null || r.bib.isEmpty()) return;
            startActivity(new Intent(this, RacerInfoActivity.class).putExtra(RacerInfoActivity.EXTRA_BIB, r.bib));
        });
        return row;
    }

    private TextView cell(String text, int width, boolean bold) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(17);
        t.setTextColor(getColor(R.color.text_primary));
        if (bold) t.setTypeface(null, android.graphics.Typeface.BOLD);
        t.setLayoutParams(new LinearLayout.LayoutParams(width, LinearLayout.LayoutParams.WRAP_CONTENT));
        return t;
    }

    private View tabChip(Tab t, boolean on) {
        TextView chip = new TextView(this);
        chip.setText(t.label);
        chip.setTextSize(15);
        chip.setTypeface(null, on ? android.graphics.Typeface.BOLD : android.graphics.Typeface.NORMAL);
        chip.setTextColor(on ? 0xFF111111 : getColor(R.color.text_primary));
        chip.setBackgroundResource(on ? R.drawable.bg_segment_on : R.drawable.bg_segment);
        chip.setPadding(dp(14), dp(8), dp(14), dp(8));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(4), 0, dp(4), 0);
        chip.setLayoutParams(lp);
        chip.setOnClickListener(v -> { tabKey = t.key; render(); });
        return chip;
    }

    private TextView note(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextSize(14);
        tv.setTextColor(getColor(R.color.text_muted));
        tv.setPadding(dp(16), dp(12), dp(16), dp(12));
        return tv;
    }

    // ---- publish ----

    /** The status line, URL and button label; `message` (an error, or the
     *  corrections warning) replaces the status line when given. */
    private void showPublishState(String message) {
        TextView status = findViewById(R.id.publishStatus);
        long at = prefs.publishedAt();
        if (message != null) {
            status.setText(message);
        } else if (at > 0) {
            status.setText(getString(R.string.rp_published_ago,
                    android.text.format.DateUtils.getRelativeTimeSpanString(at)));
        } else {
            status.setText(R.string.rp_not_published);
        }
        ((TextView) findViewById(R.id.publishUrl)).setText(prefs.publicResultsUrl());
        TextView button = findViewById(R.id.publishButton);
        button.setText(publishing ? getString(R.string.posting)
                : getString(at > 0 ? R.string.rp_publish_again : R.string.rp_publish));
        button.setEnabled(!publishing);
    }

    private void publish() {
        if (publishing) return;
        if (prefs.readerToken().isEmpty() || prefs.contestId() <= 0) {
            Toast.makeText(this, R.string.pair_race_first, Toast.LENGTH_LONG).show();
            return;
        }
        publishing = true;
        showPublishState(null);
        ResultsPublisher.checkLaps(this, prefs, store, this::send, () -> {
            publishing = false;
            showPublishState(null);
        });
    }

    private void send() {
        new Thread(() -> {
            ResultsPublisher.Outcome o = ResultsPublisher.publish(this, prefs, store, null);
            ui.post(() -> {
                publishing = false;
                String msg = o.error != null ? o.error
                        : o.unsentCorrections > 0 ? getString(R.string.post_corrections_stuck, o.unsentCorrections)
                        : null;
                showPublishState(msg);
            });
        }).start();
    }

    private void shareLink() {
        Intent share = new Intent(Intent.ACTION_SEND);
        share.setType("text/plain");
        share.putExtra(Intent.EXTRA_SUBJECT, prefs.contestTitle());
        share.putExtra(Intent.EXTRA_TEXT, prefs.publicResultsUrl());
        startActivity(Intent.createChooser(share, getString(R.string.share_link)));
    }

    private void openLink() {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(prefs.publicResultsUrl())));
        } catch (Exception e) {
            Toast.makeText(this, R.string.no_browser, Toast.LENGTH_LONG).show();
        }
    }

    // ---- helpers ----

    static boolean isFemale(String g) {
        if (g == null) return false;
        String s = g.trim().toLowerCase(java.util.Locale.ROOT);
        return s.equals("f") || s.equals("female") || s.equals("נקבה") || s.equals("אישה");
    }

    static boolean isMale(String g) {
        if (g == null) return false;
        String s = g.trim().toLowerCase(java.util.Locale.ROOT);
        return s.equals("m") || s.equals("male") || s.equals("זכר") || s.equals("גבר");
    }

    private static boolean womenCategory(String c) {
        String s = c.toLowerCase(java.util.Locale.ROOT);
        return s.contains("נשים") || s.contains("women") || s.contains("female") || s.contains("נקבה");
    }

    private static int firstNumber(String s) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("\\d+").matcher(s);
        return m.find() ? Integer.parseInt(m.group()) : Integer.MAX_VALUE;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
