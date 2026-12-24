package com.velogrip.rfid;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.velogrip.rfid.net.Uploader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Locale;

/**
 * "Download races": connects with the saved website account automatically and
 * lists the account's start lists; tap one to pair this phone and pull it.
 * The login form only appears on first use or when the saved login fails.
 */
public class DownloadRacesActivity extends BaseActivity {

    private Prefs prefs;
    private LinearLayout form;
    private TextView connectedAs;
    private EditText email, password;
    private Button login;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_download);
        prefs = new Prefs(this);

        ((TextView) findViewById(R.id.headerTitle)).setText(R.string.download_title);
        findViewById(R.id.backButton).setOnClickListener(v -> finish());
        findViewById(R.id.nextButton).setOnClickListener(v ->
                startActivity(new android.content.Intent(this, RaceSetupActivity.class)));

        form = findViewById(R.id.dlForm);
        connectedAs = findViewById(R.id.dlConnectedAs);
        email = findViewById(R.id.dlEmail);
        password = findViewById(R.id.dlPassword);
        PasswordReveal.attach(findViewById(R.id.dlPasswordShow), password);
        login = findViewById(R.id.dlLogin);

        email.setText(prefs.accountEmail());
        login.setOnClickListener(v ->
                connect(email.getText().toString().trim(), password.getText().toString(), true));

        // saved account -> connect without asking
        if (!prefs.serverUrl().isEmpty() && !prefs.accountEmail().isEmpty()
                && !prefs.accountPass().isEmpty()) {
            form.setVisibility(View.GONE);
            connect(prefs.accountEmail(), prefs.accountPass(), false);
        }
    }

    private void connect(String mail, String pass, boolean fromForm) {
        if (prefs.serverUrl().isEmpty() || mail.isEmpty() || pass.isEmpty()) {
            Toast.makeText(this, R.string.login_needs_fields, Toast.LENGTH_LONG).show();
            return;
        }
        login.setEnabled(false);
        connectedAs.setText(getString(R.string.connecting));
        connectedAs.setVisibility(View.VISIBLE);
        new Thread(() -> {
            try {
                JSONObject session = new JSONObject(Uploader.login(prefs.serverUrl(), mail, pass));
                String jwt = session.getString("token");
                prefs.setAccountRole(session.optJSONObject("user") != null
                        ? session.optJSONObject("user").optString("role") : "");
                JSONArray races = new JSONObject(Uploader.myRaces(prefs.serverUrl(), jwt))
                        .getJSONArray("races");
                runOnUiThread(() -> {
                    login.setEnabled(true);
                    prefs.saveAccount(mail, pass);
                    form.setVisibility(View.GONE);
                    connectedAs.setText(getString(R.string.connected_as, mail));
                    showRaces(races, mail);
                });
            } catch (Exception e) {
                final String msg = getString(R.string.test_failed) + " " + e.getMessage();
                runOnUiThread(() -> {
                    login.setEnabled(true);
                    // saved login failed -> fall back to the form
                    connectedAs.setVisibility(View.GONE);
                    form.setVisibility(View.VISIBLE);
                    if (fromForm || !prefs.accountPass().isEmpty()) {
                        Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
                    }
                });
            }
        }).start();
    }

    private void showRaces(JSONArray allRaces, String email) {
        LinearLayout box = findViewById(R.id.dlRaces);
        TextView header = findViewById(R.id.dlRacesHeader);
        box.removeAllViews();
        if (allRaces.length() == 0) {
            Toast.makeText(this, R.string.no_races_on_account, Toast.LENGTH_LONG).show();
            return;
        }
        // Only offer start lists still to be timed — hide races already finished
        // or archived so the picker isn't cluttered with completed events.
        JSONArray races = new JSONArray();
        for (int i = 0; i < allRaces.length(); i++) {
            JSONObject r = allRaces.optJSONObject(i);
            String status = r == null ? "" : r.optString("status");
            if (!"finished".equals(status) && !"archived".equals(status)) races.put(r);
        }
        if (races.length() == 0) {
            Toast.makeText(this, R.string.no_unraced_startlists, Toast.LENGTH_LONG).show();
            return;
        }
        header.setVisibility(View.VISIBLE);

        // Next race first: the soonest race from today on, out of the real
        // leagues, gets a card of its own with one button — it is nearly always
        // the one being loaded. The rest follow by date, short; test-league
        // races go last and dimmed. It used to be league sections in
        // newest-first order, so the next race sat at the bottom of its league
        // under races months away.
        java.util.List<JSONObject> real = new java.util.ArrayList<>(), trial = new java.util.ArrayList<>();
        for (int i = 0; i < races.length(); i++) {
            JSONObject r = races.optJSONObject(i);
            (r.optInt("test_league") == 1 ? trial : real).add(r);
        }
        java.util.Comparator<JSONObject> byDate = (a, b) ->
                a.optString("start_at").compareTo(b.optString("start_at"));
        java.util.Collections.sort(real, byDate);
        java.util.Collections.sort(trial, byDate);
        // Real races and test races counted apart: "12 races" counted the
        // test-league ones in with the races to be timed.
        header.setText(trial.isEmpty()
                ? getString(R.string.races_found, real.size())
                : getString(R.string.races_found_split, real.size(), trial.size()));
        String today = new java.text.SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new java.util.Date());
        JSONObject next = null;
        for (JSONObject r : real) {
            if (day(r).compareTo(today) >= 0) { next = r; break; }
        }
        if (next != null) {
            box.addView(heroCard(next, email));
            real.remove(next);
        }
        if (!real.isEmpty()) {
            box.addView(sectionHeader(getString(R.string.dl_coming_up), real.size()));
            for (JSONObject r : real) box.addView(raceRow(r, email, false));
        }
        if (!trial.isEmpty()) {
            box.addView(sectionHeader(getString(R.string.dl_test_races), trial.size()));
            for (JSONObject r : trial) box.addView(raceRow(r, email, true));
        }
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private static String day(JSONObject r) {
        String s = r.optString("start_at");
        return s.length() >= 10 ? s.substring(0, 10) : s;
    }

    private android.graphics.drawable.GradientDrawable box(int fill, int stroke, int radiusDp) {
        android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
        g.setColor(fill);
        if (stroke != 0) g.setStroke(dp(1), stroke);
        g.setCornerRadius(dp(radiusDp));
        return g;
    }

    /** "Meitar, Beersheba Subdistrict, South District" -> "Meitar". */
    private static String shortPlace(String location) {
        String l = location == null ? "" : location.trim();
        int comma = l.indexOf(',');
        return comma > 0 ? l.substring(0, comma).trim() : l;
    }

    private static final int SPORT_BIKE = 0xFF84D444, SPORT_RUN = 0xFF4FA3FF, SPORT_OTHER = 0xFFB48CFF;

    /**
     * The sport tag: its text and colour. Cycling is green, running blue,
     * anything else purple. "MTB — Cross-country (XCO)" -> "🚵 MTB · XCO",
     * "Running" -> "🏃 RUNNING". Null when the race has no sport.
     */
    private static Object[] sportTag(String sport) {
        String s = sport == null ? "" : sport.trim();
        if (s.isEmpty()) return null;
        String low = s.toLowerCase(Locale.ROOT);
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("\\(([^)]+)\\)").matcher(s);
        String code = m.find() ? m.group(1).trim() : "";
        String first = s.split("[\\s—–(,-]+")[0].toUpperCase(Locale.ROOT);
        if (low.matches(".*(run|walk|trail|ריצה|הליכה).*")) {
            return new Object[]{"🏃 " + first, SPORT_RUN};
        }
        if (low.matches(".*(mtb|xco|xcm|bike|cycl|road|gravel|אופני).*")) {
            return new Object[]{"🚵 " + first + (code.isEmpty() ? "" : " · " + code.toUpperCase(Locale.ROOT)), SPORT_BIKE};
        }
        return new Object[]{"🏅 " + first + (code.isEmpty() ? "" : " · " + code.toUpperCase(Locale.ROOT)), SPORT_OTHER};
    }

    /** A rounded tag in the sport's colour, or null for a race with no sport. */
    private TextView sportPill(JSONObject race) {
        Object[] tag = sportTag(race.optString("sport"));
        if (tag == null) return null;
        int color = (Integer) tag[1];
        TextView t = text((String) tag[0], 12, color, true);
        t.setSingleLine(true);
        t.setPadding(dp(9), dp(3), dp(9), dp(3));
        t.setBackground(box((color & 0x00FFFFFF) | 0x26000000, 0, 20));
        return t;
    }

    /** Place · riders, the parts that exist (the sport has its own tag). */
    private String details(JSONObject race) {
        StringBuilder b = new StringBuilder();
        String place = shortPlace(race.optString("location"));
        if (!place.isEmpty()) b.append(place).append(" · ");
        b.append(getString(R.string.racers_n, race.optInt("racer_count")));
        return b.toString();
    }

    private TextView text(CharSequence s, float sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(null, android.graphics.Typeface.BOLD);
        return t;
    }

    /** The next race: its own card, "in N days", and one button to load it. */
    private View heroCard(final JSONObject race, final String email) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(14), dp(16), dp(16));
        int brand = getColor(R.color.velogrip_green), rgb = brand & 0xFFFFFF;
        card.setBackground(box(0x22000000 | rgb, 0x66000000 | rgb, 18));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(0, dp(12), 0, dp(6));
        card.setLayoutParams(lp);

        long days = daysUntil(day(race));
        String when = days <= 0 ? getString(R.string.dl_next_today)
                : days == 1 ? getString(R.string.dl_next_tomorrow)
                : getString(R.string.dl_next_in_days, days);
        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(android.view.Gravity.CENTER_VERTICAL);
        TextView k = text(when, 12, brand, true);
        k.setLetterSpacing(0.08f);
        k.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        top.addView(k);
        TextView pill = sportPill(race);
        if (pill != null) top.addView(pill);
        card.addView(top);

        TextView title = text(race.optString("title"), 24, getColor(R.color.text_primary), true);
        title.setTextDirection(View.TEXT_DIRECTION_FIRST_STRONG);
        title.setPadding(0, dp(6), 0, dp(2));
        card.addView(title);

        TextView when2 = text(longDate(day(race)) + "  ·  " + details(race), 14,
                getColor(R.color.text_muted), false);
        card.addView(when2);
        String league = race.optString("league_names").trim();
        if (!league.isEmpty()) {
            TextView l = text(league, 13, getColor(R.color.text_muted), false);
            l.setTextDirection(View.TEXT_DIRECTION_FIRST_STRONG);
            l.setPadding(0, dp(2), 0, 0);
            card.addView(l);
        }

        TextView load = text(getString(R.string.dl_load_race), 18, 0xFF111111, true);
        load.setGravity(android.view.Gravity.CENTER);
        load.setBackgroundResource(R.drawable.bg_home_action);
        load.setPadding(0, dp(13), 0, dp(13));
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        blp.topMargin = dp(14);
        load.setLayoutParams(blp);
        load.setOnClickListener(v -> pickRace(race, email));
        card.addView(load);
        return card;
    }

    /** "COMING UP" with a count pill. */
    private View sectionHeader(String label, int count) {
        LinearLayout h = new LinearLayout(this);
        h.setOrientation(LinearLayout.HORIZONTAL);
        h.setGravity(android.view.Gravity.CENTER_VERTICAL);
        h.setPadding(dp(4), dp(18), dp(4), dp(8));
        TextView t = text(label, 12, getColor(R.color.text_muted), true);
        t.setLetterSpacing(0.06f);
        t.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        h.addView(t);
        TextView n = text(String.valueOf(count), 12, getColor(R.color.text_muted), true);
        n.setPadding(dp(9), dp(1), dp(9), dp(1));
        n.setBackground(box(getColor(R.color.surface_alt), 0, 10));
        h.addView(n);
        return h;
    }

    /** One race: a date tile, the title, place · riders · sport, a chevron. */
    private View raceRow(final JSONObject race, final String email, boolean dimmed) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(android.view.Gravity.CENTER_VERTICAL);
        row.setPadding(dp(10), dp(10), dp(12), dp(10));
        row.setBackground(box(getColor(R.color.surface), getColor(R.color.border), 14));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(8);
        row.setLayoutParams(lp);
        if (dimmed) row.setAlpha(0.55f);

        LinearLayout tile = new LinearLayout(this);
        tile.setOrientation(LinearLayout.VERTICAL);
        tile.setGravity(android.view.Gravity.CENTER);
        tile.setBackground(box(getColor(R.color.surface_alt), 0, 10));
        tile.setLayoutParams(new LinearLayout.LayoutParams(dp(54), dp(54)));
        String[] dm = dayMonth(day(race));
        tile.addView(text(dm[0], 20, getColor(R.color.text_primary), true));
        tile.addView(text(dm[1], 11, getColor(R.color.text_muted), false));
        row.addView(tile);

        LinearLayout mid = new LinearLayout(this);
        mid.setOrientation(LinearLayout.VERTICAL);
        mid.setPadding(dp(12), 0, dp(8), 0);
        mid.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        LinearLayout line = new LinearLayout(this);
        line.setOrientation(LinearLayout.HORIZONTAL);
        line.setGravity(android.view.Gravity.CENTER_VERTICAL);
        TextView pill = sportPill(race);
        if (pill != null) {
            LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            plp.rightMargin = dp(8);
            pill.setLayoutParams(plp);
            line.addView(pill);
        }
        TextView title = text(race.optString("title"), 17, getColor(R.color.text_primary), true);
        title.setTextDirection(View.TEXT_DIRECTION_FIRST_STRONG);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        title.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        line.addView(title);
        mid.addView(line);
        String sub = details(race);
        if (dimmed) sub = sub + " · 🧪";
        mid.addView(text(sub, 13, getColor(R.color.text_muted), false));
        row.addView(mid);

        row.addView(text("❯", 16, getColor(R.color.text_muted), false));
        row.setOnClickListener(v -> pickRace(race, email));
        return row;
    }

    private static java.util.Date parseDay(String ymd) throws java.text.ParseException {
        return new java.text.SimpleDateFormat("yyyy-MM-dd", Locale.US).parse(ymd);
    }

    /** Whole days from today to that date (negative when it has passed). */
    private static long daysUntil(String ymd) {
        try {
            java.util.Date d = parseDay(ymd);
            java.util.Date t = parseDay(new java.text.SimpleDateFormat("yyyy-MM-dd", Locale.US)
                    .format(new java.util.Date()));
            return Math.round((d.getTime() - t.getTime()) / 86400000.0);
        } catch (Exception e) {
            return 0;
        }
    }

    /** {"25", "DEC"} for the date tile. */
    private static String[] dayMonth(String ymd) {
        try {
            java.util.Date d = parseDay(ymd);
            return new String[]{
                    new java.text.SimpleDateFormat("d", Locale.US).format(d),
                    new java.text.SimpleDateFormat("MMM", Locale.US).format(d).toUpperCase(Locale.US)};
        } catch (Exception e) {
            return new String[]{"—", ""};
        }
    }

    /** "Fri 25 Dec 2026" on the next race's card. */
    private static String longDate(String ymd) {
        try {
            return new java.text.SimpleDateFormat("EEE d MMM yyyy", Locale.US).format(parseDay(ymd));
        } catch (Exception e) {
            return ymd;
        }
    }

    private void pickRace(JSONObject race, String email) {
        // stay on the stack: back from race setup returns here
        RaceDownload.pick(this, prefs, race, email,
                () -> startActivity(new android.content.Intent(this, RaceSetupActivity.class)));
    }

    @Override
    protected void onResume() {
        super.onResume();
        // a race is already picked -> offer to continue forward
        boolean hasChoice = !prefs.readerToken().isEmpty() && !prefs.contestTitle().isEmpty();
        findViewById(R.id.nextButton).setVisibility(
                hasChoice ? View.VISIBLE : View.GONE);
    }
}
