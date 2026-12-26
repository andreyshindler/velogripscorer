package com.velogrip.rfid;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.GestureDetector;
import android.view.MotionEvent;
import android.widget.EditText;
import android.widget.GridLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.velogrip.rfid.db.RaceStore;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Race Timing — the live console. A running race clock, a paginated grid of
 * bib tiles (tap to finish a racer now), a "No Bib" tile / clock button that
 * records an unassigned time you can assign later, and the live finish order
 * below. Reads from the RFID reader (via the bridge) land here too.
 */
public class RaceTimingActivity extends BaseActivity {

    private static final String NO_BIB = "NOBIB";
    private static final int PAGE_SIZE = 20;

    private RaceStore store;
    private Prefs prefs;
    private TextView clockText, clockSub, hint;
    private TextView syncStatus;
    private boolean online = true; // last sync state reported by BridgeService
    private boolean readerConnected = false;
    private String lastReaderError;
    private boolean bridgeRunning = false;
    private String lastSyncError;  // why the last upload failed, shown on the strip
    private SnapScrollView pager;
    private LinearLayout pagerInner;
    private LinearLayout resultsBox;
    private int page;
    private int totalPages = 1;
    private String lastPagerSig = "";
    private boolean fastTap = false; // hide results, grid fills the screen
    private boolean showNames;          // show racer name/category on the tiles
    // ---- wave race state (all inert for a mass start) ----
    private TextView startWaveLabel;
    private View startWaveButton, waveFilterScroll;
    private LinearLayout waveFilterRow;
    // wave name -> the clock TextView inside its chip, repainted every tick
    private final java.util.Map<String, TextView> waveChipClocks = new java.util.LinkedHashMap<>();
    private boolean multiWave;                 // wave-start race with named waves
    private String waveFilter;                 // null = show every wave
    private long lastGunAtMs;                  // guards the START bar against a double tap
    private static final long GUN_LOCKOUT_MS = 3000;
    // wave name -> gun time (null until that wave starts); "" is the mass marker
    private final java.util.Map<String, Long> gunByWave = new java.util.HashMap<>();
    private long lastSplitMs = -1;
    private String lastTapText;      // "13th 2:19:16.9 +…: name" for the hint strip
    private String scrollToBib;      // after a tap-finish, scroll the results to this racer
    // "bib:lap" of the chip crossing the list was last brought to. Scrolling is
    // driven off this rather than off each read, so a chip read that changes
    // nothing — a finisher still standing by the gate — moves nothing.
    private String shownCrossing;
    // Bibs the start-line roll call currently calls no-shows, as of the last
    // render. A bib that leaves this set has been read again — they turned up
    // late, or someone walked their tag past the mat — and that is a call only
    // the operator can make, so it waits in dnsReturns until they make it.
    private final java.util.Set<String> rollCallDns = new java.util.HashSet<>();
    private final java.util.LinkedHashSet<String> dnsReturns = new java.util.LinkedHashSet<>();
    private final java.util.Set<String> dnsReturnsSettled = new java.util.HashSet<>();
    private TextView dnsReturnBanner;
    /** The winner of each distance, and (leader rule) how many will finish short. */
    private TextView raceEndBanner;
    /** Finish camera: "is it recording?" before the first gun. */
    private View cameraBanner;
    /** Leader rule: racers still out who will finish short, and by how many laps. */
    private final java.util.Map<String, Integer> shortByBib = new java.util.HashMap<>();
    /** Race time at each on-course rider's last lap, for their tile: "50:21". */
    private final java.util.Map<String, String> totalByBib = new java.util.HashMap<>();

    // ---- start gate: who has been read since the gun, while the roll call decides ----
    private TextView startGateStrip;

    // ---- Race Control look: a dark console whatever the app theme ----
    private static final int C_CARD = 0xFF161D2C, C_BORDER = 0xFF232C40, C_TILE = 0xFF1A2234,
            C_MUTED = 0xFF8B95AA, C_BTN = 0xFF1C2436, C_PILL = 0xFF1A2132;
    // Just crossed: the last counted crossing (its passings row), when this
    // console first showed it, and the bib whose tile flashes for 3 s.
    private long jcPassingId, jcSeenAt;
    private String jcEpc, jcBibNow, jcTimeText, flashBib;
    private static final int GATE_HIDDEN = 0, GATE_OPEN = 1, GATE_CLOSED = 2;
    private int gateState = GATE_HIDDEN;
    private int gateSeen, gateTotal;
    /** When the roll call closes for the soonest open wave in view (0 = no
     *  deadline: the roll call is off, or already closed). */
    private long gateDeadline;
    /** Racers in view not read since their gun, while the roll call is open.
     *  Their tiles go grey; empty once it closes. */
    private final java.util.Set<String> gateNotSeen = new java.util.HashSet<>();
    private final List<RaceEngine.Result> gateMissing = new ArrayList<>();
    // Pre-entry: a racer tapped first waits here for the next timer press.
    private RaceStore.Racer pendingRacer;
    // Swap: a finish whose bib was wrong, waiting for the correct racer's tile.
    private String swapBib;
    private long swapTimeMs;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable ticker = new Runnable() {
        @Override public void run() { tickClock(); handler.postDelayed(this, 100); }
    };
    private final Runnable renderTask = this::render;
    /** Riders-on-course calls for a race timed by hand, with no reader service
     *  running (the service makes them otherwise, screen off too). */
    private final Runnable onCourseTick = new Runnable() {
        @Override public void run() {
            if (!bridgeRunning) {
                long now = System.currentTimeMillis();
                OnCourseCall.Call c = OnCourseCall.tick(RaceTimingActivity.this, prefs, store, now);
                if (c != null && BibVoice.announceInfoShared(RaceTimingActivity.this, c.text))
                    OnCourseCall.spoke(prefs, c, now);
            }
            handler.postDelayed(this, 3000);
        }
    };
    // Fires once when the roll-call window next closes, so no-shows flip to DNS
    // even if no further reads arrive.
    private final Runnable rollCallTick = this::scheduleRender;

    private android.widget.Toast tapToast;

    /** A single, self-replacing toast so a burst of taps doesn't queue a backlog. */
    private void tapToast(String msg) {
        if (tapToast != null) tapToast.cancel();
        tapToast = Toast.makeText(this, msg, Toast.LENGTH_SHORT);
        tapToast.show();
    }

    /** Coalesce rapid taps: the passing is written to the store immediately, but
     *  the heavy recompute + redraw is debounced so a burst of fast taps runs a
     *  single render once it settles, instead of blocking the UI thread between
     *  each tap. */
    private void scheduleRender() {
        handler.removeCallbacks(renderTask);
        handler.postDelayed(renderTask, 55);
    }

    /** Reader reads arrive as passings written by BridgeService; refresh on each. */
    private final android.content.BroadcastReceiver bridgeReceiver = new android.content.BroadcastReceiver() {
        @Override public void onReceive(android.content.Context c, Intent i) {
            online = i.getBooleanExtra(BridgeService.EXTRA_ONLINE, online);
            bridgeRunning = i.getBooleanExtra(BridgeService.EXTRA_RUNNING, bridgeRunning);
            boolean readerUp = i.getBooleanExtra(BridgeService.EXTRA_READER_CONNECTED, readerConnected);
            readerConnected = readerUp;
            // Keep WHY the last upload failed. "Offline" is the wrong words for a
            // server that is reachable and refusing, and the operator cannot act
            // on a reason they never see.
            //
            // Both loops broadcast into the same log field, so a reader fault
            // used to surface as "N passes not uploaded — Reader error: …".
            // When the reader is the thing that is down, its error belongs to
            // the reader strip; leave the upload strip to say only what it knows.
            String log = i.getStringExtra(BridgeService.EXTRA_LOG);
            boolean fromReader = prefs.chipTiming() && !readerUp;
            if (online) lastSyncError = null;
            else if (!fromReader && log != null && !log.isEmpty()) lastSyncError = log;
            // Keep the reader's reason for its own strip. "Connecting…" does not
            // distinguish a pulled cable from a reader that is refusing, and the
            // operator cannot act on a reason they are never shown.
            if (readerUp) lastReaderError = null;
            else if (fromReader && log != null && !log.isEmpty()) lastReaderError = log;
            // A read that stored nothing changes no result, so the strips are
            // refreshed and the finish list is left exactly as it is — see
            // renderResults, which cannot rebuild without losing the operator's
            // place in the list.
            if (i.getBooleanExtra(BridgeService.EXTRA_STORE_CHANGED, true)) scheduleRender();
            else updateSyncStatus();
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_race_timing);
        store = new RaceStore(this);
        prefs = new Prefs(this);
        showNames = prefs.showNames();

        clockText = findViewById(R.id.clockText);
        clockSub = findViewById(R.id.clockSub);
        pager = findViewById(R.id.bibPager);
        pagerInner = findViewById(R.id.bibPagerInner);
        pager.setOnPage(p -> { page = p; updateHint(); });
        // A strip above the grid came or went: fit the rows to the new height.
        pager.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (b - t != ob - ot) pager.post(this::scheduleRender);
        });
        resultsBox = findViewById(R.id.resultsBox);
        dnsReturnBanner = findViewById(R.id.dnsReturnBanner);
        raceEndBanner = findViewById(R.id.raceEndBanner);
        startGateStrip = findViewById(R.id.startGateStrip);
        startGateStrip.setOnClickListener(v -> showGateMissing());
        android.graphics.drawable.Drawable gateIcon = getDrawable(R.drawable.ic_ctrl_flag);
        if (gateIcon != null) {
            gateIcon = gateIcon.mutate();
            gateIcon.setTint(0xFFFFFFFF);
            gateIcon.setBounds(0, 0, dp(24), dp(24));
            startGateStrip.setCompoundDrawablesRelative(gateIcon, null, null, null);
            startGateStrip.setCompoundDrawablePadding(dp(10));
        }
        dnsReturnBanner.setOnClickListener(v -> {
            java.util.Iterator<String> it = dnsReturns.iterator();
            if (it.hasNext()) askAboutDnsReturn(it.next());
        });
        cameraBanner = findViewById(R.id.cameraBanner);
        View.OnClickListener cameraAnswered = v -> {
            prefs.setCameraAnswered(cameraKey());
            cameraBanner.setVisibility(View.GONE);
        };
        findViewById(R.id.cameraYes).setOnClickListener(cameraAnswered);
        findViewById(R.id.cameraNone).setOnClickListener(cameraAnswered);
        hint = findViewById(R.id.timingHint);
        syncStatus = findViewById(R.id.syncStatus);
        startWaveLabel = findViewById(R.id.startWaveLabel);
        startWaveButton = findViewById(R.id.startWaveButton);
        startWaveButton.setBackground(roundedTile(0xFF4F9E27));
        // Before the first gun this is the race's start button (mass) or the
        // first wave's gun; the classic Race start screen is folded in here.
        startWaveButton.setOnClickListener(v -> { if (multiWave) startNextWave(); else startMassRace(); });
        // Live results: the header badge, before the gun and through the race.
        findViewById(R.id.liveBadge).setOnClickListener(v -> confirmLiveToggle());
        waveFilterScroll = findViewById(R.id.waveFilterScroll);
        waveFilterRow = findViewById(R.id.waveFilterRow);
        styleConsole();
        findViewById(R.id.menuButton).setOnClickListener(v -> raceControl());
        findViewById(R.id.tabGrid).setOnClickListener(v -> { prefs.setConsoleTab(0); applyViewMode(); });
        findViewById(R.id.tabList).setOnClickListener(v -> { prefs.setConsoleTab(1); applyViewMode(); });
        findViewById(R.id.tabProgress).setOnClickListener(v -> { prefs.setConsoleTab(2); applyViewMode(); });
        findViewById(R.id.jcUndo).setOnClickListener(v -> undoJustCrossed());

        findViewById(R.id.homeButton).setOnClickListener(v -> {
            Intent i = new Intent(this, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(i);
        });
        findViewById(R.id.backButton).setOnClickListener(v -> goBack());
        findViewById(R.id.finishButton).setOnClickListener(v -> finishRace());
        TextView restartButton = findViewById(R.id.restartButton);
        restartButton.setOnClickListener(v -> restartRace());
        // A phone has no room for the words beside Finish.
        if (getResources().getConfiguration().screenWidthDp < 500) restartButton.setText("↺");
        findViewById(R.id.clockButton).setOnClickListener(v -> {
            // Nothing to time before a mass start: the clock sets its adjustment.
            if (!anyGun && !multiWave) pickClockAdjust(); else onTimer();
        });
        findViewById(R.id.prevPage).setOnClickListener(v -> pager.goToPage(pager.currentPage() - 1, true));
        findViewById(R.id.nextPage).setOnClickListener(v -> pager.goToPage(pager.currentPage() + 1, true));

        findViewById(R.id.aSplits).setOnClickListener(v -> {
            showNames = !showNames;
            prefs.setShowNames(showNames);
            applyNamesMode();
        });
        findViewById(R.id.aControl).setOnClickListener(v -> raceControl());
        findViewById(R.id.aMoreT).setOnClickListener(v -> togglePage(true));
        findViewById(R.id.bMoreT).setOnClickListener(v -> togglePage(false));
        // Swipe the bottom bar sideways to flip between its two pages.
        ((SwipeBar) findViewById(R.id.tbarA)).setOnSwipe(() -> togglePage(true));
        ((SwipeBar) findViewById(R.id.tbarB)).setOnSwipe(() -> togglePage(false));
        findViewById(R.id.aNormal).setOnClickListener(v -> {
            prefs.setConsoleTab(prefs.consoleTab() == 0 ? 1 : 0);
            applyViewMode();
        });
        findViewById(R.id.aStartList).setOnClickListener(v -> startActivity(
                new Intent(this, StartListActivity.class)
                        .putExtra(StartListActivity.EXTRA_NO_FORWARD, true)));
        findViewById(R.id.bPause).setOnClickListener(v ->
                startActivity(new Intent(this, RaceProgressActivity.class)));
        findViewById(R.id.aLeaders).setOnClickListener(v -> showLeaders());
        findViewById(R.id.bHide).setOnClickListener(v ->
                startActivity(new Intent(this, SettingsActivity.class)));

        ((TextView) findViewById(R.id.aNamesLabel)).setText(showNames ? R.string.hide_name : R.string.show_names);
        applyViewMode(); // Grid or Finish list, as last chosen
        startReader(); // connect to the RFID reader and capture crossings for this race
    }

    /** Start the foreground bridge that reads the RFID reader into the store.
     *  The reader is reached over the tablet's current network (default); the
     *  reader-WiFi specifier is only used when the organizer explicitly taps
     *  Connect in Settings, so no system WiFi-picker dialog appears here. */
    private void startReader() {
        Intent i = new Intent(this, BridgeService.class).setAction(BridgeService.ACTION_START);
        startForegroundService(i); // minSdk 26: always a foreground service
    }

    /** Stop capturing when the race is finished or reset. */
    /** Back (the ❮ button and the system back gesture) returns to the Reader
     *  screen — the setup step before the console — whether the console was
     *  reached from there or from the home screen. Before the gun it just goes;
     *  once the race runs it asks first, and says the reader keeps recording:
     *  leaving the console never stops timing (only Finish race does). */
    private void goBack() {
        Runnable back = () -> {
            Intent i = new Intent(this, ChipTimingActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(i);
            finish();
        };
        if (!anyGun) { back.run(); return; }
        new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.back_confirm_title)
                .setMessage(R.string.back_confirm_body)
                .setPositiveButton(R.string.back_confirm_ok, (d, w) -> back.run())
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    @Override
    public void onBackPressed() {
        goBack();
    }

    private void stopReader() {
        Intent i = new Intent(this, BridgeService.class).setAction(BridgeService.ACTION_STOP);
        startService(i);
    }

    private void togglePage(boolean showB) {
        findViewById(R.id.tbarA).setVisibility(showB ? View.GONE : View.VISIBLE);
        findViewById(R.id.tbarB).setVisibility(showB ? View.VISIBLE : View.GONE);
    }

    /** Tabs: Grid shows only the tiles, filling the height (as many rows as
     *  fit); Finish list shows only the list. Progress opens its own screen. */
    private void applyViewMode() {
        int tab = prefs.consoleTab();
        boolean grid = tab == 0, list = tab == 1, progress = tab == 2;
        fastTap = !list; // the grid fills the height whenever it is shown
        pager.setVisibility(grid ? View.VISIBLE : View.GONE);
        findViewById(R.id.pageNav).setVisibility(grid ? View.VISIBLE : View.INVISIBLE);
        findViewById(R.id.resultsHeader).setVisibility(list ? View.VISIBLE : View.GONE);
        findViewById(R.id.resultsScroll).setVisibility(list ? View.VISIBLE : View.GONE);
        findViewById(R.id.progressScroll).setVisibility(progress ? View.VISIBLE : View.GONE);
        paintTab(R.id.tabGrid, grid);
        paintTab(R.id.tabList, list);
        paintTab(R.id.tabProgress, progress);
        lastPagerSig = "";            // page size changed -> force a rebuild
        pager.post(this::render);     // after layout, the pager height is known
    }

    private void paintTab(int id, boolean on) {
        TextView t = findViewById(id);
        t.setBackground(on ? card(0xFF2B3550, 0, 10) : null);
        t.setTextColor(on ? 0xFFFFFFFF : 0xFF9AA4B8);
    }

    /** A rounded card: fill, optional 1dp border (0 = none), corner radius in dp. */
    private android.graphics.drawable.GradientDrawable card(int fill, int stroke, int radiusDp) {
        android.graphics.drawable.GradientDrawable d = new android.graphics.drawable.GradientDrawable();
        d.setColor(fill);
        if (stroke != 0) d.setStroke(dp(1), stroke);
        d.setCornerRadius(dp(radiusDp));
        return d;
    }

    /** The fixed parts of the dark console, painted once. */
    private void styleConsole() {
        for (int id : new int[]{R.id.backButton, R.id.homeButton, R.id.menuButton}) {
            findViewById(id).setBackground(card(C_BTN, 0, 13));
        }
        findViewById(R.id.jcCard).setBackground(card(0xFF151C2B, 0xFF2A3550, 20));
        findViewById(R.id.tabBar).setBackground(card(C_CARD, 0xFF1F2840, 14));
        findViewById(R.id.finishButton).setBackground(card(0xFF43B54F, 0, 20));
        findViewById(R.id.restartButton).setBackground(card(C_BTN, 0xFF6B5330, 20));
        findViewById(R.id.prevPage).setBackground(card(C_BTN, 0, 10));
        findViewById(R.id.nextPage).setBackground(card(C_BTN, 0, 10));
        findViewById(R.id.finishCounter).setBackground(card(0xFF1F3A2A, 0, 10));
        dnsReturnBanner.setBackground(card(0xFFF5821F, 0, 14));
        raceEndBanner.setBackground(card(0xFF2B2610, 0xFFC9A227, 16));
        cameraBanner.setBackground(card(0xFF2A2214, 0xFFE39A2B, 14));
        findViewById(R.id.cameraYes).setBackground(card(0xFFE39A2B, 0, 10));
        startWaveButton.setBackground(card(0xFF43B54F, 0, 18));
    }

    /** Four columns either way: Show names fits the name into the same tile
     *  (it used to switch to two wide columns, halving the bibs on screen). */
    private int cols() { return 4; }

    private void applyNamesMode() {
        ((TextView) findViewById(R.id.aNamesLabel)).setText(showNames ? R.string.hide_name : R.string.show_names);
        lastPagerSig = "";        // column count / tile content changed -> rebuild
        pager.post(this::render);
    }

    /** The lowest a grid row may be (tile + its margins): bib, name and status
     *  still fit, and it is still an easy target. */
    private static final int MIN_ROW_DP = 64, MAX_ROW_DP = 76;

    /** How many rows the grid's height holds. */
    private int gridRows() {
        int h = pager.getHeight() - pager.getPaddingTop() - pager.getPaddingBottom();
        return h <= 0 ? 6 : Math.max(1, h / dp(MIN_ROW_DP)); // 6 until the pager is measured
    }

    /** One grid row's height: the rows that fit share the height between them,
     *  so there is no empty strip under the last one. */
    private int rowHpx() {
        int h = pager.getHeight() - pager.getPaddingTop() - pager.getPaddingBottom();
        if (!fastTap || h <= 0) return dp(MAX_ROW_DP);
        return Math.min(dp(MAX_ROW_DP), Math.max(dp(MIN_ROW_DP), h / gridRows()));
    }

    // Tile colour per lap: lap 1 green, then blue, orange, purple, teal (cycling).
    private static final int[] LAP_COLORS =
            {0xFF8DC63F, 0xFF5BB8E8, 0xFFF2A93B, 0xFFB57BD6, 0xFF54C9C0};

    private int lapColor(int lap) {
        return LAP_COLORS[(Math.max(1, lap) - 1) % LAP_COLORS.length];
    }

    /** Boxes per page: fixed rows in Normal view; as many rows as fit in Fast-tap. */
    private int pageSize() {
        int c = cols();
        if (!fastTap) return 5 * c;            // ~5 rows
        return gridRows() * c;
    }

    // ---- race clock ----

    private Long gunTime() {
        Long earliest = null;
        for (RaceStore.Wave w : store.waves()) {
            if (w.startedAtMs != null && (earliest == null || w.startedAtMs < earliest)) earliest = w.startedAtMs;
        }
        return earliest;
    }

    /** The gun the BIG clock counts from. With a wave selected it is that
     *  wave's own gun, so the headline number always matches the racers on
     *  screen; otherwise it is the first wave to start. */
    private Long displayGunTime() {
        if (multiWave && waveFilter != null) return gunByWave.get(waveFilter);
        return gunTime();
    }

    /** The gun a racer in this wave is timed from. Used when an entered elapsed
     *  has to be turned back into a wall-clock time. Takes the wave name so it
     *  serves both RaceStore.Racer and RaceEngine.Result. */
    private Long gunForWave(String wave) {
        if (!multiWave) return gunTime();
        Long g = gunByWave.get(wave == null ? "" : wave);
        return g != null ? g : gunTime();
    }

    private void tickClock() {
        Long gun = displayGunTime();
        long elapsed = gun == null ? 0 : System.currentTimeMillis() - gun;
        clockText.setText(RaceEngine.formatElapsed(Math.max(0, elapsed), 1));
        updateJcAgo();
        // Only the countdown moves between renders; the counts change on a read,
        // which re-renders anyway. Text only — no rebuild of anything.
        if (gateState == GATE_OPEN && gateDeadline > 0) paintGateStrip();
        if (multiWave) {
            long now = System.currentTimeMillis();
            for (java.util.Map.Entry<String, TextView> e : waveChipClocks.entrySet()) {
                Long g = gunByWave.get(e.getKey());
                e.getValue().setText(g == null ? getString(R.string.not_started_wave)
                        : RaceEngine.formatElapsed(Math.max(0, now - g), 1));
            }
            // Dim the bar while it's locked out, so the operator can see it is
            // deliberately not armed rather than unresponsive.
            startWaveButton.setAlpha(
                    System.currentTimeMillis() - lastGunAtMs < GUN_LOCKOUT_MS ? 0.45f : 1f);
        }
    }

    // ---- wave races: own clock per wave, sequential gun, per-wave grid ----

    /** The next wave still waiting for its gun, in start-list order. */
    private RaceStore.Wave nextUnstartedWave() {
        for (RaceStore.Wave w : store.waves()) {
            if (!w.name.isEmpty() && w.startedAtMs == null) return w;
        }
        return null;
    }

    /** The big green bar: fires the next wave's gun. Tap once for wave 1, then
     *  again ten minutes later for wave 2 — no menu, no confirmation, because
     *  at the gun every second counts. Restarting a gun (the destructive one)
     *  stays behind a confirmation in Race control -> Start a wave. */
    private void startNextWave() {
        // The bar relabels to the NEXT wave the instant a gun fires, so a bounced
        // finger would otherwise gun wave 2 the moment wave 1 starts. Ignore a
        // second press for a few seconds; a real stagger is minutes apart.
        if (System.currentTimeMillis() - lastGunAtMs < GUN_LOCKOUT_MS) return;
        RaceStore.Wave next = nextUnstartedWave();
        if (next == null) return;
        if (!anyGun) freshRace(); // the first gun of the race, as Start race did
        lastGunAtMs = System.currentTimeMillis();
        fireGun(next.name, false);
    }

    /** True once any gun of this race has fired (refreshed in updateWaveUi). */
    private boolean anyGun;

    /** A race starting from scratch: no laps-down finalisation, the start-line
     *  roll call re-opens and the course is open — what the classic Race start
     *  screen reset when its button was pressed. */
    private void freshRace() {
        WinnerCall.reset(); // a new gun: this race's winners are still to come
        prefs.setRaceFinalized(false);
        prefs.setRollCallClosedAt(0);
        prefs.setCourseClosedAt(0);
    }

    /** Mass start: one gun for the whole field, shifted by the clock
     *  adjustment. This button IS the start, so it sounds the horn. */
    private void startMassRace() {
        if (anyGun) return;
        if (System.currentTimeMillis() - lastGunAtMs < GUN_LOCKOUT_MS) return;
        lastGunAtMs = System.currentTimeMillis();
        freshRace();
        long gun = System.currentTimeMillis() + prefs.clockAdjustMs();
        StartSound.fire(this, prefs, StartSound.RACE_STARTED);
        store.startWave("", gun, true);
        for (RaceStore.Wave w : store.waves()) {
            if (!w.name.isEmpty()) store.startWave(w.name, gun, true);
        }
        Toast.makeText(this, R.string.race_started_mass, Toast.LENGTH_LONG).show();
        showStartFlash("", gun);
        scheduleRender();
    }

    // ---- finish camera ----

    /** Which race the camera strip was answered for: the server race when there
     *  is one, plus its title, so a different race asks again. */
    private String cameraKey() {
        return prefs.contestId() + "|" + String.valueOf(prefs.contestTitle()).trim();
    }

    /** The strip shows before the first gun, until it is answered for this race. */
    private void updateCameraBanner() {
        if (cameraBanner == null) return;
        boolean show = prefs.cameraCheck() && !anyGun && !cameraKey().equals(prefs.cameraAnswered());
        cameraBanner.setVisibility(show ? View.VISIBLE : View.GONE);
    }

    /**
     * The "clapper": a second and a half of bright full screen at the gun —
     * GO!, the wave, the gun's time to a tenth, the race and the date — fired
     * with the horn. With the tablet in the camera's view (or the horn in its
     * sound) the start is marked in the finish video, which is what the
     * website's video page lines the race clock up against. A tap clears it
     * early; it never holds a tap meant for the console after that.
     */
    private void showStartFlash(String waveName, long gunMs) {
        if (!prefs.cameraCheck()) return;
        final android.view.ViewGroup root = (android.view.ViewGroup) getWindow().getDecorView();
        final android.widget.FrameLayout overlay = new android.widget.FrameLayout(this);
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(0xFFF4FFF0);
        bg.setStroke(dp(16), 0xFF84D444);
        overlay.setBackground(bg);
        overlay.setClickable(true);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER);
        float widthDp = getResources().getDisplayMetrics().widthPixels / getResources().getDisplayMetrics().density;
        float clockSp = Math.min(88f, widthDp / 6.8f);

        TextView go = new TextView(this);
        go.setText("GO!");
        go.setTextDirection(View.TEXT_DIRECTION_LTR);
        go.setTextColor(0xFF2E7D32);
        go.setTextSize(clockSp * 0.8f);
        go.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        go.setGravity(Gravity.CENTER);
        col.addView(go);

        if (waveName != null && !waveName.isEmpty()) {
            TextView w = new TextView(this);
            w.setText(waveName);
            w.setTextColor(0xFF0B1A07);
            w.setTextSize(clockSp * 0.38f);
            w.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            w.setGravity(Gravity.CENTER);
            col.addView(w);
        }

        TextView clock = new TextView(this);
        String hms = new java.text.SimpleDateFormat("HH:mm:ss", Locale.US).format(new java.util.Date(gunMs));
        clock.setText(hms + "." + ((gunMs % 1000) / 100));
        clock.setTextDirection(View.TEXT_DIRECTION_LTR);
        clock.setTextColor(0xFF0B1A07);
        clock.setTextSize(clockSp);
        clock.setTypeface(android.graphics.Typeface.create(android.graphics.Typeface.MONOSPACE, android.graphics.Typeface.BOLD));
        clock.setGravity(Gravity.CENTER);
        col.addView(clock);

        TextView meta = new TextView(this);
        String title = String.valueOf(prefs.contestTitle() == null ? "" : prefs.contestTitle()).trim();
        String day = new java.text.SimpleDateFormat("dd/MM/yyyy", Locale.US).format(new java.util.Date(gunMs));
        meta.setText(title.isEmpty() ? day : title + " · " + day);
        meta.setTextColor(0xFF3B4A36);
        meta.setTextSize(Math.max(14f, clockSp * 0.22f));
        meta.setGravity(Gravity.CENTER);
        col.addView(meta);

        overlay.addView(col, new android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT));
        root.addView(overlay, new android.view.ViewGroup.LayoutParams(
                android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                android.view.ViewGroup.LayoutParams.MATCH_PARENT));
        final Runnable remove = () -> { if (overlay.getParent() != null) root.removeView(overlay); };
        overlay.setOnClickListener(v -> remove.run());
        overlay.postDelayed(remove, 1500);
    }

    private android.animation.ValueAnimator liveBadgeBlink;

    /** A blink (full → faint → full, on repeat) over the given views. */
    private static android.animation.ValueAnimator blink(View... views) {
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(1f, 0.25f);
        a.setDuration(600);
        a.setRepeatCount(android.animation.ValueAnimator.INFINITE);
        a.setRepeatMode(android.animation.ValueAnimator.REVERSE);
        a.addUpdateListener(v -> { for (View x : views) x.setAlpha((float) v.getAnimatedValue()); });
        a.start();
        return a;
    }

    private void stopLiveBadge() {
        if (liveBadgeBlink != null) { liveBadgeBlink.cancel(); liveBadgeBlink = null; }
        View badge = findViewById(R.id.liveBadge);
        if (badge != null) badge.setAlpha(1f);
    }

    /** "● LIVE" in red while results go to the website, grey "LIVE OFF" when held. */
    private void updateLiveBadge() {
        TextView badge = findViewById(R.id.liveBadge);
        if (badge == null) return;
        boolean live = prefs.liveResults();
        badge.setText(live ? R.string.live_badge_on : R.string.live_badge_off);
        badge.setTextColor(live ? 0xFFFFFFFF : 0xFFCBD5E0);
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(live ? 0xFFD62D2D : 0xFF4A5568);
        bg.setCornerRadius(dp(12));
        badge.setBackground(bg);
        // Blinks the whole race while results are live; still when held.
        if (!live) stopLiveBadge();
        else if (liveBadgeBlink == null || !liveBadgeBlink.isRunning()) liveBadgeBlink = blink(badge);
    }

    /** From the header badge: asks first, since mid-race this decides whether
     *  the website follows the race. */
    private void confirmLiveToggle() {
        final boolean live = prefs.liveResults();
        new android.app.AlertDialog.Builder(this)
                .setMessage(live ? R.string.live_turn_off_q : R.string.live_turn_on_q)
                .setPositiveButton(live ? R.string.live_turn_off : R.string.live_turn_on, (d, w) -> {
                    prefs.setLiveResults(!live);
                    updateLiveBadge();
                    scheduleRender();
                })
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    private void pickClockAdjust() {
        final String[] labels = {"0:00:00", "-0:00:05", "-0:00:10", "-0:00:30", "-0:01:00"};
        final long[] values = {0, -5000, -10000, -30000, -60000};
        new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.race_clock_adjust)
                .setItems(labels, (d, which) -> {
                    prefs.setClockAdjustMs(values[which]);
                    scheduleRender();
                })
                .show();
    }

    private static String formatAdjust(long ms) {
        long secs = Math.abs(ms) / 1000;
        String body = String.format(java.util.Locale.US, "%d:%02d:%02d",
                secs / 3600, (secs % 3600) / 60, secs % 60);
        return ms < 0 ? "-" + body : body;
    }

    /** A stable colour per wave, so the tile stripes and filter chips agree. */
    private int waveColor(String name) {
        final int[] palette = { 0xFF3F6FD1, 0xFFE39A2B, 0xFF159C93, 0xFFC0555A, 0xFF8E5BD0 };
        int i = 0;
        for (RaceStore.Wave w : store.waves()) {
            if (w.name.isEmpty()) continue;
            if (w.name.equals(name)) return palette[i % palette.length];
            i++;
        }
        return palette[0];
    }

    /** True when this racer's wave has had its gun — a racer can't finish
     *  before they have started. */
    private boolean waveStartedFor(RaceStore.Racer r) {
        if (!multiWave) return anyGun; // mass: nobody has started before the gun
        return gunByWave.get(r.wave == null ? "" : r.wave) != null;
    }

    /** Refresh the wave strip: per-wave clocks, the gun button and the filter.
     *  Everything stays hidden unless this is a wave race with named waves. */
    private void updateWaveUi() {
        gunByWave.clear();
        int named = 0;
        for (RaceStore.Wave w : store.waves()) {
            gunByWave.put(w.name, w.startedAtMs);
            if (!w.name.isEmpty()) named++;
        }
        multiWave = RaceSetupActivity.TYPE_WAVE.equals(RaceSetupActivity.startType(prefs, named));
        anyGun = false;
        for (Long g : gunByWave.values()) if (g != null) anyGun = true;
        prefs.setRaceLive(anyGun && !prefs.raceFinalized());
        updateLiveBadge();
        updateCameraBanner();
        if (!multiWave) {
            waveFilter = null;
            waveChipClocks.clear();
            // Mass race: the big Start race bar until the gun, then gone.
            startWaveButton.setVisibility(anyGun ? View.GONE : View.VISIBLE);
            if (!anyGun) startWaveLabel.setText(R.string.start_race_now);
            waveFilterScroll.setVisibility(View.GONE);
            return;
        }

        RaceStore.Wave next = nextUnstartedWave();
        if (next == null) {
            startWaveButton.setVisibility(View.GONE); // all guns fired: give the grid its space back
        } else {
            startWaveButton.setVisibility(View.VISIBLE);
            startWaveLabel.setText(getString(R.string.start_wave_now, next.name));
        }

        waveFilterScroll.setVisibility(View.VISIBLE);
        waveFilterRow.removeAllViews();
        waveChipClocks.clear();
        // One pass over the roster for every chip, rather than a query each.
        java.util.Map<String, String> distByWave = distancesByWave();
        waveFilterRow.addView(filterChip(getString(R.string.wave_filter_all), null, null));
        for (RaceStore.Wave w : store.waves()) {
            if (!w.name.isEmpty()) waveFilterRow.addView(filterChip(w.name, w.name, distByWave.get(w.name)));
        }
        tickClock(); // paint the new chips' clocks now, not on the next tick
    }

    /** What each wave runs, for its chip — "wave1" alone does not say whether
     *  it is the 10k or the 5k, and at the gun that is the thing the operator
     *  is checking. A wave with more than two distances is summarised rather
     *  than allowed to push the clock off the chip. */
    private java.util.Map<String, String> distancesByWave() {
        java.util.Map<String, java.util.LinkedHashSet<String>> seen = new java.util.HashMap<>();
        for (RaceStore.Racer r : store.racers()) {
            String d = r.distance == null ? "" : r.distance.trim();
            if (d.isEmpty()) continue;
            String w = r.wave == null ? "" : r.wave;
            java.util.LinkedHashSet<String> set = seen.get(w);
            if (set == null) { set = new java.util.LinkedHashSet<>(); seen.put(w, set); }
            set.add(d);
        }
        java.util.Map<String, String> out = new java.util.HashMap<>();
        for (java.util.Map.Entry<String, java.util.LinkedHashSet<String>> e : seen.entrySet()) {
            java.util.List<String> ds = new java.util.ArrayList<>(e.getValue());
            if (ds.size() <= 2) out.put(e.getKey(), android.text.TextUtils.join(" · ", ds));
            else out.put(e.getKey(), ds.get(0) + " · " + ds.get(1) + " …");
        }
        return out;
    }

    /** A wave chip: its name and distance, its OWN running clock, and tapping it
     *  points both the grid and the big clock at that wave. The "All waves" chip
     *  carries neither — with several waves running there is no single race time
     *  and no single distance. */
    private View filterChip(String label, final String value, String distance) {
        LinearLayout chip = new LinearLayout(this);
        chip.setOrientation(LinearLayout.HORIZONTAL);
        chip.setGravity(Gravity.CENTER_VERTICAL);
        chip.setPadding(dp(14), dp(6), dp(14), dp(6));
        boolean on = value == null ? waveFilter == null : value.equals(waveFilter);
        chip.setBackground(card(on ? (value == null ? 0xFF3F6FD1 : waveColor(value)) : C_BTN,
                on ? 0 : 0xFF2E3852, 16));
        final int fg = on ? 0xFFFFFFFF : 0xFFC3CBE0;

        // Name then distance, on one line with the clock: "wave1 10k 1:20.8"
        // reads as a single fact about that wave. The distance is a touch
        // smaller and dimmer so the wave name still leads.
        TextView name = new TextView(this);
        name.setText(label);
        name.setTextSize(13.5f);
        name.setTypeface(null, android.graphics.Typeface.BOLD);
        name.setTextColor(fg);
        chip.addView(name);
        if (distance != null && !distance.isEmpty()) {
            TextView dist = new TextView(this);
            dist.setText(distance);
            dist.setTextSize(12f);
            dist.setTypeface(null, android.graphics.Typeface.BOLD);
            dist.setTextColor(fg);
            dist.setAlpha(0.8f);
            dist.setPadding(dp(5), 0, 0, 0);
            chip.addView(dist);
        }

        if (value != null) {
            TextView clock = new TextView(this);
            clock.setTextSize(18);
            clock.setTypeface(android.graphics.Typeface.MONOSPACE, android.graphics.Typeface.BOLD);
            clock.setTextColor(fg);
            clock.setPadding(dp(9), 0, 0, 0);
            chip.addView(clock);
            waveChipClocks.put(value, clock);
        }

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMarginEnd(dp(7));
        chip.setLayoutParams(lp);
        chip.setOnClickListener(v -> { waveFilter = value; page = 0; scheduleRender(); });
        return chip;
    }

    // ---- tap flow: pre-enter a bib, or bank a time for the next bib ----

    private RaceStore.Pending oldestTimePending() {
        for (RaceStore.Pending p : store.pendingEntries()) if (p.hasTime() && !p.hasRacer()) return p;
        return null;
    }

    private RaceStore.Pending oldestRacerPending() {
        for (RaceStore.Pending p : store.pendingEntries()) if (p.hasRacer() && !p.hasTime()) return p;
        return null;
    }

    /** Timer press: fill the oldest waiting bib, else bank the time. */
    private void onTimer() {
        if (!anyGun) { Toast.makeText(this, R.string.start_race_first, Toast.LENGTH_SHORT).show(); return; }
        long now = System.currentTimeMillis();
        RaceStore.Pending waiting = oldestRacerPending();
        if (waiting != null) {
            recordPassing(waiting.epc, now);
            store.deletePending(waiting.id);
            scrollToBib = waiting.bib; // show the new finish, same as time-then-racer
        } else {
            store.addPendingTime(now);
        }
        scheduleRender();
    }

    /** No Bib tile: always banks an unassigned time ("Select a bib"). */
    private void recordNoBib() {
        if (!anyGun) { Toast.makeText(this, R.string.start_race_first, Toast.LENGTH_SHORT).show(); return; }
        store.addPendingTime(System.currentTimeMillis());
        scheduleRender();
    }

    /** Racer tile: claim the oldest banked time, else pre-enter this bib. A
     *  second tap on an already pre-entered bib cancels it. */
    private void onRacerTap(RaceStore.Racer r) {
        // Swap mode: this tile is the correct racer — move the finish to them.
        if (swapBib != null) {
            clearRacerPassings(swapBib);
            recordPassing(r.epc, swapTimeMs);
            tapToast("⇄ #" + r.bib + "  " + r.name);
            swapBib = null;
            scrollToBib = r.bib;
            scheduleRender();
            return;
        }
        for (RaceStore.Pending p : store.pendingEntries()) {
            if (!p.hasTime() && p.epc.equals(r.epc)) { store.deletePending(p.id); scheduleRender(); return; }
        }
        RaceStore.Pending time = oldestTimePending();
        if (time != null) {
            recordPassing(r.epc, time.readAtMs);
            store.deletePending(time.id);
            tapToast("⏱ #" + r.bib + "  " + r.name);
            scrollToBib = r.bib;
        } else {
            store.addPendingRacer(r.epc, r.bib, r.name);
        }
        scheduleRender();
    }

    // ---- rendering ----

    // Status pills: the reader, the cloud (uploads), a closed course and the
    // voice, one small pill each — what the full-width strip used to say, in
    // the same order of importance, without taking the screen.
    private void updateSyncStatus() {
        LinearLayout box = findViewById(R.id.statusPills);
        if (box == null) return;
        box.removeAllViews();
        long pending = store.pendingCount();
        if (prefs.courseClosedAt() > 0) {
            box.addView(statusPill(getString(R.string.pill_course_closed), 0xFF2E2350, 0xFFE2D6FF, 0xFFB39DFF, null));
        }
        if (prefs.chipTiming()) {
            if (bridgeRunning && !readerConnected) {
                if (prefs.readerHost().isEmpty()) {
                    box.addView(statusPill(getString(R.string.no_reader), 0xFF3A1D22, 0xFFFFC2C7, 0xFFFF4D5A, null));
                } else {
                    final String why = lastReaderError;
                    box.addView(why != null
                            ? statusPill(getString(R.string.pill_reader_off), 0xFF3A1D22, 0xFFFFC2C7, 0xFFFF4D5A,
                                    () -> info(getString(R.string.pill_reader_title), why))
                            : statusPill(getString(R.string.pill_reader_connecting), 0xFF3A2F18, 0xFFFFD79A, 0xFFF2C94C, null));
                }
            } else if (readerConnected) {
                box.addView(statusPill(getString(R.string.pill_reader_ok, prefs.readerHost()), C_PILL, 0xFFC3CBE0, 0xFF5CC96B, null));
            } else {
                box.addView(statusPill(getString(R.string.pill_reader_stopped), C_PILL, 0xFFC3CBE0, C_MUTED, null));
            }
        }
        // Times corrected on the tablet that the server has not taken count too:
        // the website would otherwise publish times already put right.
        long corrections = store.correctedEpcs().size();
        if (pending == 0 && online && corrections == 0) {
            box.addView(prefs.liveResults()
                    ? statusPill(getString(R.string.pill_cloud_ok), C_PILL, 0xFFC3CBE0, 0xFF5CC96B, null)
                    : statusPill(getString(R.string.pill_live_off), C_PILL, 0xFFC3CBE0, C_MUTED, null));
        } else if (!prefs.liveResults()) {
            box.addView(statusPill(getString(R.string.pill_held, pending > 0 ? pending : corrections),
                    0xFF262C3A, 0xFFC7CFDD, C_MUTED, null));
        } else if (pending == 0 && corrections > 0) {
            box.addView(statusPill(getString(R.string.pill_corrections, corrections), 0xFF3A2F18, 0xFFFFD79A, 0xFFF2C94C, null));
        } else if (!online) {
            final String why = lastSyncError;
            box.addView(why != null
                    ? statusPill(getString(R.string.pill_rejected, pending), 0xFF3A1D22, 0xFFFFC2C7, 0xFFFF4D5A,
                            () -> info(getString(R.string.pill_cloud_title), why))
                    : statusPill(getString(R.string.pill_offline, pending), 0xFF3A1D22, 0xFFFFC2C7, 0xFFFF4D5A, null));
        } else {
            box.addView(statusPill(getString(R.string.pill_uploading, pending), 0xFF3A2F18, 0xFFFFD79A, 0xFFF2C94C, null));
        }
        box.addView(statusPill(getString(prefs.speakBib() ? R.string.pill_voice_on : R.string.pill_voice_off),
                C_PILL, 0xFFC3CBE0, 0, null));
    }

    private View statusPill(String text, int bg, int fg, int dot, Runnable onTap) {
        LinearLayout p = new LinearLayout(this);
        p.setOrientation(LinearLayout.HORIZONTAL);
        p.setGravity(Gravity.CENTER_VERTICAL);
        p.setPadding(dp(10), dp(5), dp(11), dp(5));
        p.setBackground(card(bg, 0xFF232C40, 20));
        if (dot != 0) {
            View d = new View(this);
            android.graphics.drawable.GradientDrawable o = new android.graphics.drawable.GradientDrawable();
            o.setShape(android.graphics.drawable.GradientDrawable.OVAL);
            o.setColor(dot);
            d.setBackground(o);
            LinearLayout.LayoutParams dl = new LinearLayout.LayoutParams(dp(8), dp(8));
            dl.setMarginEnd(dp(6));
            p.addView(d, dl);
        }
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(12.5f);
        t.setTextColor(fg);
        t.setSingleLine(true);
        p.addView(t);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMarginEnd(dp(7));
        p.setLayoutParams(lp);
        if (onTap != null) p.setOnClickListener(v -> onTap.run());
        return p;
    }

    private void info(String title, String body) {
        new android.app.AlertDialog.Builder(this)
                .setTitle(title)
                .setMessage(body)
                .setPositiveButton(android.R.string.ok, null)
                .show();
    }

    private void render() {
        updateSyncStatus();
        updateWaveUi();
        List<RaceEngine.Result> results = RaceResults.compute(store, prefs, prefs.raceFinalized());
        maybeOfferClose(results);

        java.util.Set<String> finishedBibs = new java.util.HashSet<>();
        // Racers auto-marked DNS by the start-line roll call (computed, not stored).
        java.util.Set<String> rollCallDnsBibs = new java.util.HashSet<>();
        // Laps completed so far per bib, for the "On lap X/Y" tiles.
        java.util.Map<String, Integer> lapsByBib = new java.util.HashMap<>();
        java.util.Map<String, Integer> shortNow = new java.util.HashMap<>();
        totalByBib.clear();
        int finishedCount = 0, outCount = 0; // out = DNS/DNF/DSQ, never going to finish
        for (RaceEngine.Result r : results) {
            if ("finished".equals(r.status)) { finishedBibs.add(bibKey(r.bib, "")); finishedCount++; }
            else if ("DNS".equals(r.status) || "DNF".equals(r.status) || "DSQ".equals(r.status)) {
                outCount++;
                if ("DNS".equals(r.status) && !r.bib.isEmpty()) rollCallDnsBibs.add(bibKey(r.bib, ""));
            }
            if ("on_course".equals(r.status) && r.lapsDown > 0 && !r.bib.isEmpty()) shortNow.put(r.bib, r.lapsDown);
            if ("on_course".equals(r.status) && r.laps > 0 && !r.bib.isEmpty()) {
                lapsByBib.put(r.bib, r.laps);
                // Whole seconds, cut and not rounded, as the clock beside it reads.
                if (r.lapElapsed.length > 0) {
                    totalByBib.put(r.bib, RaceEngine.formatElapsed(Math.max(0, lastCrossing(r)) / 1000 * 1000, 0));
                }
            }
        }
        // A racer who was a no-show a moment ago and is not one now has been
        // read. Collected here rather than off the read itself, so it is the
        // same roll call the screen is showing that decides it.
        java.util.Set<String> dnsNow = new java.util.HashSet<>();
        for (RaceEngine.Result r : results) {
            if ("DNS".equals(r.status) && r.bib != null && !r.bib.isEmpty()) dnsNow.add(r.bib);
        }
        for (String bib : rollCallDns) {
            if (!dnsNow.contains(bib) && !dnsReturnsSettled.contains(bib)) dnsReturns.add(bib);
        }
        rollCallDns.clear();
        rollCallDns.addAll(dnsNow);
        dnsReturns.removeAll(dnsNow); // marked DNS again: nothing left to ask
        updateDnsReturnBanner(results);
        shortByBib.clear();
        shortByBib.putAll(shortNow);
        updateRaceEndBanner(results);
        updateJustCrossed(results); // before the grid: it names the tile to flash

        // Finish counter: finished so far / racers still expected to finish
        // (start list minus DNS — incl. roll-call no-shows — minus DNF/DSQ).
        // It follows the wave chips like the list under it: with a wave picked,
        // "✓ 3/24" is that wave's count, not the whole field's. The scan above
        // stays whole-field because the grid needs every racer's status.
        int shownFinished = finishedCount, shownOut = outCount, shownTotal = results.size();
        if (multiWave && waveFilter != null) {
            shownFinished = 0; shownOut = 0; shownTotal = 0;
            for (RaceEngine.Result r : results) {
                if (!waveFilter.equals(r.wave)) continue;
                shownTotal++;
                if ("finished".equals(r.status)) shownFinished++;
                else if ("DNS".equals(r.status) || "DNF".equals(r.status) || "DSQ".equals(r.status)) shownOut++;
            }
        }
        ((TextView) findViewById(R.id.finishCounter)).setText(
                "✓ " + shownFinished + "/" + Math.max(0, shownTotal - shownOut));
        // Name the wave over the list too. The big clock's subtitle already names
        // it, but that is a screen's height away from the finishers.
        ((TextView) findViewById(R.id.nameColHeader)).setText(
                multiWave && waveFilter != null
                        ? getString(R.string.name_col) + " · " + waveFilter
                        : getString(R.string.name_col));

        updateStartGateStrip(results);

        List<RaceStore.Pending> pendingEntries = store.pendingEntries();
        java.util.Set<String> pendingBibs = new java.util.HashSet<>();
        for (RaceStore.Pending p : pendingEntries) if (p.hasRacer() && !p.hasTime()) pendingBibs.add(p.bib);

        // grid tiles: No Bib + every racer in a FIXED slot; finished/DNF/DSQ
        // racers keep their spot but render blank, so bib positions never move
        // under the operator's finger while riders come in. DNS is the
        // exception: those riders never raced, and they leave the grid
        // altogether (below) so the roll call doesn't riddle it with holes.
        java.util.Set<String> doneBibs = new java.util.HashSet<>(finishedBibs);
        doneBibs.addAll(rollCallDnsBibs); // no-shows drop off the active grid
        List<RaceStore.Racer> allRacers = store.startListEntries();
        for (RaceStore.Racer r : allRacers) {
            if (!r.status.isEmpty()) doneBibs.add(bibKey(r.bib, r.epc));
        }
        java.util.Collections.sort(allRacers, (a, b) -> Long.compare(bibNum(a.bib), bibNum(b.bib)));
        // Wave filter: show only the wave being worked. Applied after the
        // done/status scan above so the counters still cover the whole field.
        if (multiWave && waveFilter != null) {
            List<RaceStore.Racer> only = new ArrayList<>();
            for (RaceStore.Racer r : allRacers) if (waveFilter.equals(r.wave)) only.add(r);
            allRacers = only;
        }

        // DNS — the roll call's no-shows and anyone declared DNS — drop out of
        // the tile list, so the rest close up in bib order. One who is read
        // after all and brought back comes back into his place.
        List<Object> tiles = new ArrayList<>();
        tiles.add(NO_BIB);
        for (RaceStore.Racer r : allRacers) {
            boolean dns = "DNS".equals(r.status)
                    || (r.bib != null && !r.bib.isEmpty() && rollCallDnsBibs.contains(bibKey(r.bib, "")));
            if (!dns) tiles.add(r);
        }
        totalPages = Math.max(1, (int) Math.ceil(tiles.size() / (double) pageSize()));
        if (page >= totalPages) page = totalPages - 1;
        if (page < 0) page = 0;
        renderPager(tiles, doneBibs, pendingBibs, lapsByBib);

        renderResults(results, pendingEntries);
        if (prefs.consoleTab() == 2) renderLeaders(results);

        boolean waitingBib = oldestRacerPending() != null;
        int banked = 0;
        for (RaceStore.Pending p : pendingEntries) if (p.hasTime() && !p.hasRacer()) banked++;
        String sub = waitingBib ? getString(R.string.tap_timer_for_bib)
                : banked > 0 ? getString(R.string.times_waiting, banked)
                : getString(R.string.tap_to_record);
        // Name the wave the big clock is counting, so the headline number can
        // never be mistaken for another wave's.
        clockSub.setText(!anyGun
                ? (multiWave ? getString(R.string.clock_waiting_gun)
                        : getString(R.string.clock_chip, formatAdjust(prefs.clockAdjustMs())))
                : multiWave && waveFilter != null ? waveFilter + " · " + sub : sub);
        updateClockCard();
        updateHeaderAndKpis(results);

        updateHint();

        // Schedule a single re-render when the roll-call window next closes.
        handler.removeCallbacks(rollCallTick);
        long rcWin = prefs.rollCallSecs() * 1000L;
        if (rcWin > 0 && prefs.rollCallClosedAt() == 0) {
            long now = System.currentTimeMillis();
            long soonest = Long.MAX_VALUE;
            for (RaceStore.Wave w : store.waves()) {
                if (w.startedAtMs == null) continue;
                long boundary = w.startedAtMs + rcWin;
                if (boundary > now && boundary < soonest) soonest = boundary;
            }
            if (soonest != Long.MAX_VALUE) handler.postDelayed(rollCallTick, soonest - now + 200);
        }
    }

    // ---- Race Control: clock card, header line, KPI row, Just crossed ----

    /** The brand colour while racing (bg_clock_racing: green, or in VeloGrip
     *  Next a dark card with glowing orange digits), slate before the gun. */
    private void updateClockCard() {
        View cardV = findViewById(R.id.clockButton);
        boolean racing = displayGunTime() != null;
        cardV.setBackgroundResource(racing ? R.drawable.bg_clock_racing : R.drawable.bg_clock_waiting);
        clockText.setTextColor(racing ? getColor(R.color.clock_ink) : 0xFFE8ECF4);
        clockSub.setTextColor(racing ? getColor(R.color.clock_ink_sub) : 0xFFAEB7CA);
        int glow = racing ? getColor(R.color.clock_glow) : 0; // Next only
        clockText.setShadowLayer(glow == 0 ? 0 : dp(9), 0, 0, glow);
    }

    /** The race name and "MTB – XCO · 3 laps · mass start 08:30:12 · 60 riders"
     *  in the header, and once racing the four numbers beside the clock: on
     *  course · finished · DNS · the leader's time (in the wave picked, when
     *  one is). */
    private void updateHeaderAndKpis(List<RaceEngine.Result> results) {
        String name = prefs.contestTitle();
        ((TextView) findViewById(R.id.raceTitle)).setText(
                name == null || name.trim().isEmpty() ? getString(R.string.race_timing_title) : name.trim());
        boolean recordLaps = prefs.recordLaps();
        java.util.Map<String, Integer> lapTargets = store.lapTargets();
        int raceLaps = prefs.raceLaps();
        java.util.Set<String> dists = new java.util.LinkedHashSet<>();
        int maxLaps = 1;
        for (RaceEngine.Result r : results) {
            String d = r.distance == null ? "" : r.distance.trim();
            if (!d.isEmpty()) dists.add(d);
            maxLaps = Math.max(maxLaps, RaceEngine.lapTarget(recordLaps, lapTargets, raceLaps, r.distance));
        }
        int waves = 0;
        for (RaceStore.Wave w : store.waves()) if (!w.name.isEmpty()) waves++;
        List<String> subParts = new ArrayList<>();
        // "MTB – Cross-country (XCO)" -> "MTB – XCO": the line has more to say.
        String sport = prefs.sport().trim()
                .replaceAll("^(.*[–—])\\s*[^–—]*\\(([A-Z0-9]{2,5})\\)$", "$1 $2");
        if (!sport.isEmpty()) subParts.add(sport);
        if (dists.size() > 1) subParts.add(count(dists.size(), R.string.kpi_distances));
        if (maxLaps > 1) subParts.add(getString(R.string.sub_laps, maxLaps));
        String start = multiWave ? getString(R.string.sub_waves, waves) : getString(R.string.sub_mass);
        Long gun = displayGunTime();
        if (gun != null) start += " " + new java.text.SimpleDateFormat("HH:mm:ss", Locale.US).format(new java.util.Date(gun));
        subParts.add(start);
        String riders = count(results.size(), R.string.kpi_riders);
        if (!anyGun) { // men/women, when the start list has genders
            int women = 0, men = 0;
            for (RaceEngine.Result r : results) {
                String g = r.gender == null ? "" : r.gender.trim();
                if (g.isEmpty()) continue;
                if (BibVoice.isFemale(g)) women++; else men++;
            }
            if (women + men > 0) riders += " (" + men + "/" + women + ")";
        }
        subParts.add(riders);
        ((TextView) findViewById(R.id.raceSubtitle)).setText(android.text.TextUtils.join(" · ", subParts));

        LinearLayout row = findViewById(R.id.kpiRow);
        row.removeAllViews();
        row.setVisibility(anyGun ? View.VISIBLE : View.GONE);
        // Nothing to finish before the gun; hidden, not gone, so the grid's
        // height does not change under the operator.
        findViewById(R.id.finishButton).setVisibility(anyGun ? View.VISIBLE : View.INVISIBLE);
        findViewById(R.id.restartButton).setVisibility(anyGun ? View.VISIBLE : View.GONE);
        LinearLayout.LayoutParams startLp = (LinearLayout.LayoutParams) startWaveButton.getLayoutParams();
        int gap = anyGun ? dp(6) : 0; // a wave still to go: under the numbers
        if (startLp.topMargin != gap) { startLp.topMargin = gap; startWaveButton.setLayoutParams(startLp); }
        if (!anyGun) return;
        int onCourse = 0, finished = 0, dns = 0;
        long leader = -1;
        for (RaceEngine.Result r : results) {
            if (multiWave && waveFilter != null && !waveFilter.equals(r.wave)) continue;
            if ("on_course".equals(r.status)) onCourse++;
            else if ("DNS".equals(r.status)) dns++;
            else if ("finished".equals(r.status)) {
                finished++;
                boolean full = r.lapTarget == 0 || r.laps >= r.lapTarget;
                if (full && (leader < 0 || r.elapsedMs < leader)) leader = r.elapsedMs;
            }
        }
        row.addView(kpi(String.valueOf(onCourse), getString(R.string.kpi_on_course)));
        row.addView(kpi(String.valueOf(finished), getString(R.string.kpi_finished)));
        row.addView(kpi(String.valueOf(dns), getString(R.string.kpi_dns)));
        row.addView(kpi(leader < 0 ? "—" : RaceEngine.formatElapsed(leader, 1), getString(R.string.kpi_leader)));
    }

    /** "60 riders": a number and its (lower-case) label. */
    private String count(int n, int label) {
        return n + " " + getString(label).toLowerCase(Locale.ROOT);
    }

    /** One number of the row beside the clock, its label under it. */
    private View kpi(String value, String label) {
        boolean wide = value.length() > 5; // the leader's time
        LinearLayout k = new LinearLayout(this);
        k.setOrientation(LinearLayout.VERTICAL);
        k.setGravity(Gravity.CENTER);
        k.setPadding(dp(3), dp(5), dp(3), dp(5));
        k.setBackground(card(C_CARD, 0xFF1F2840, 12));
        TextView v = compact(line(value, wide ? 16 : 20, true, 0xFFE8ECF4));
        v.setSingleLine(true);
        TextView l = compact(line(label, 11, false, C_MUTED));
        l.setSingleLine(true);
        l.setEllipsize(android.text.TextUtils.TruncateAt.END);
        l.setPadding(0, dp(3), 0, 0);
        k.addView(v);
        k.addView(l);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0,
                LinearLayout.LayoutParams.MATCH_PARENT, wide ? 1.45f : 1f);
        lp.setMarginStart(dp(4));
        k.setLayoutParams(lp);
        return k;
    }

    /**
     * Just crossed: the last COUNTED crossing — a chip read the engine kept, or
     * a hand mark — big, with whose it is, which lap, the time, and the two
     * before it. A read the engine drops (a rider standing at the mat) does not
     * replace it. Its tile flashes for 3 s.
     */
    private void updateJustCrossed(List<RaceEngine.Result> results) {
        View cardV = findViewById(R.id.jcCard);
        flashBib = null;
        if (gunTime() == null) { cardV.setVisibility(View.GONE); jcPassingId = 0; return; }
        java.util.Map<Long, RaceEngine.Result> byPid = new java.util.HashMap<>();
        java.util.Map<Long, Integer> idxOf = new java.util.HashMap<>();
        for (RaceEngine.Result r : results) {
            for (int i = 0; i < r.lapPassingId.length; i++) {
                byPid.put(r.lapPassingId[i], r);
                idxOf.put(r.lapPassingId[i], i);
            }
        }
        // The last crossing, then the two riders before it — other riders,
        // each once (not the same rider's earlier lap).
        List<RaceStore.Passing> counted = new ArrayList<>();
        java.util.Set<String> bibsShown = new java.util.HashSet<>();
        for (RaceStore.Passing p : store.latestPassings(60)) {
            RaceEngine.Result pr = byPid.get(p.id);
            if (pr == null) continue;
            if (!bibsShown.add(pr.bib == null ? "" : pr.bib)) continue;
            counted.add(p);
            if (counted.size() == 3) break;
        }
        if (counted.isEmpty()) { cardV.setVisibility(View.GONE); jcPassingId = 0; return; }
        RaceStore.Passing p = counted.get(0);
        RaceEngine.Result r = byPid.get(p.id);
        int i = idxOf.get(p.id);
        long now = System.currentTimeMillis();
        if (p.id != jcPassingId) {
            // First shown now. A crossing from long ago (the console reopened)
            // keeps its own time, so it neither flashes nor reads "0 s ago".
            jcSeenAt = Math.abs(now - p.readAtMs) < 60_000 ? now : p.readAtMs;
            jcPassingId = p.id;
        }
        jcEpc = p.epc;
        jcBibNow = r.bib;
        ((TextView) findViewById(R.id.jcBib)).setText(r.bib == null ? "" : r.bib);
        ((TextView) findViewById(R.id.jcName)).setText(r.name == null ? "" : r.name);
        boolean last = i == r.lapPassingId.length - 1;
        boolean finishedNow = "finished".equals(r.status) && last;
        int target = r.lapTarget;
        String st;
        if (finishedNow) {
            st = target > 1 ? getString(R.string.jc_finished_laps, r.laps, target) : getString(R.string.jc_finished);
            if (r.lapsDown > 0) st += " · " + getString(R.string.laps_short, r.lapsDown);
        } else if (target > 1) {
            st = getString(R.string.jc_lap, i + 1, target);
            if (last && r.lapsDown > 0 && "on_course".equals(r.status)) {
                st += " · " + getString(R.string.will_finish_on, r.laps + 1, target) + "  −" + r.lapsDown;
            }
        } else if (target == 0) {
            st = getString(R.string.jc_lap_n, i + 1);
        } else {
            st = getString(R.string.jc_finished);
        }
        ((TextView) findViewById(R.id.jcStatus)).setText(st);
        long el = i < r.lapElapsed.length ? r.lapElapsed[i] : r.elapsedMs;
        jcTimeText = RaceEngine.formatElapsed(Math.max(0, el), prefs.timingDecimals());
        ((TextView) findViewById(R.id.jcTime)).setText(jcTimeText);
        findViewById(R.id.jcAccent).setBackground(card(finishedNow ? 0xFF43B54F : lapColor(i + 1), 0, 3));
        LinearLayout prev = findViewById(R.id.jcPrev);
        prev.removeAllViews();
        for (int k = 1; k < counted.size(); k++) {
            RaceEngine.Result pr = byPid.get(counted.get(k).id);
            TextView c = new TextView(this);
            c.setText(pr.bib);
            c.setTextSize(12);
            c.setTypeface(null, android.graphics.Typeface.BOLD);
            c.setTextColor(0xFFC3CBE0);
            c.setPadding(dp(7), dp(1), dp(7), dp(1));
            c.setBackground(card(0xFF232C40, 0, 8));
            LinearLayout.LayoutParams cl = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            cl.setMarginStart(dp(5));
            prev.addView(c, cl);
        }
        cardV.setVisibility(View.VISIBLE);
        long shown = now - jcSeenAt;
        if (shown >= 0 && shown < 3000) {
            flashBib = r.bib;
            handler.postDelayed(renderTask, 3000 - shown + 80); // and back to normal after
        }
        updateJcAgo();
    }

    /** "JUST CROSSED · 12 s ago", kept current by the clock tick. */
    private void updateJcAgo() {
        TextView l = findViewById(R.id.jcLabel);
        if (l == null || jcPassingId == 0) return;
        long s = Math.max(0, (System.currentTimeMillis() - jcSeenAt) / 1000);
        String ago = s < 60 ? getString(R.string.jc_ago_s, (int) s)
                : s < 3600 ? getString(R.string.jc_ago_m, (int) (s / 60)) : "";
        String text = ago.isEmpty() ? getString(R.string.jc_label) : getString(R.string.jc_label) + " · " + ago;
        if (!text.contentEquals(l.getText())) l.setText(text);
    }

    /** Undo on the Just crossed card: remove that one crossing, as Delete in
     *  the crossing editor does. */
    private void undoJustCrossed() {
        if (jcPassingId == 0) return;
        final long id = jcPassingId;
        final String epc = jcEpc;
        new android.app.AlertDialog.Builder(this)
                .setMessage(getString(R.string.jc_undo_q, jcBibNow == null ? "" : jcBibNow,
                        jcTimeText == null ? "" : jcTimeText))
                .setPositiveButton(R.string.jc_undo_ok, (d, w) -> {
                    deletePassing(id);
                    if (epc != null) store.markCorrected(epc);
                    shownCrossing = null;
                    jcPassingId = 0;
                    render();
                })
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    /**
     * Leaders tab: who leads each distance right now — by laps, then by the
     * time of the latest crossing (the results' order), so it shows the race
     * as it stands on the course, not only who has finished. Per row: place
     * (gold, silver, bronze), bib, name, lap dots, the race time so far (final
     * and green once finished), the last lap's time and the gap to the leader (or how many laps behind). ✓ finished, −1 will finish short.
     */
    private void renderLeaders(List<RaceEngine.Result> results) {
        LinearLayout box = findViewById(R.id.progressBox);
        box.removeAllViews();
        java.util.Map<String, List<RaceEngine.Result>> byDist = new java.util.TreeMap<>(
                (x, y) -> { int c = Long.compare(bibNum(x.isEmpty() ? "x" : x), bibNum(y.isEmpty() ? "x" : y));
                            return c != 0 ? c : x.compareTo(y); });
        java.util.Map<String, int[]> counts = new java.util.HashMap<>(); // finished, total (minus out)
        for (RaceEngine.Result r : results) {
            if (multiWave && waveFilter != null && !waveFilter.equals(r.wave)) continue;
            String d = r.distance == null ? "" : r.distance.trim();
            int[] c = counts.get(d);
            if (c == null) { c = new int[2]; counts.put(d, c); }
            boolean out = "DNS".equals(r.status) || "DNF".equals(r.status) || "DSQ".equals(r.status);
            if (!out) c[1]++;
            if ("finished".equals(r.status)) c[0]++;
            if (r.laps <= 0) continue;
            if (!"finished".equals(r.status) && !"on_course".equals(r.status)) continue;
            List<RaceEngine.Result> l = byDist.get(d);
            if (l == null) { l = new ArrayList<>(); byDist.put(d, l); }
            l.add(r);
        }
        if (byDist.isEmpty()) {
            TextView none = line(getString(R.string.leaders_none), 15, false, C_MUTED);
            none.setPadding(dp(12), dp(24), dp(12), dp(24));
            box.addView(none);
            return;
        }
        int dec = prefs.timingDecimals();
        for (java.util.Map.Entry<String, List<RaceEngine.Result>> e : byDist.entrySet()) {
            List<RaceEngine.Result> racing = e.getValue();
            java.util.Collections.sort(racing, (a, b) -> a.laps != b.laps
                    ? Integer.compare(b.laps, a.laps)
                    : Long.compare(lastCrossing(a), lastCrossing(b)));
            RaceEngine.Result lead = racing.get(0);
            int target = lead.lapTarget;

            LinearLayout head = new LinearLayout(this);
            head.setGravity(Gravity.CENTER_VERTICAL);
            head.setPadding(dp(4), dp(6), dp(4), dp(6));
            TextView dn = new TextView(this);
            String dl = e.getKey().isEmpty() ? getString(R.string.no_distance) : e.getKey();
            dn.setText((target > 1 ? dl + " · " + getString(R.string.sub_laps, target) : dl).toUpperCase(java.util.Locale.ROOT));
            dn.setTextSize(12);
            dn.setLetterSpacing(0.06f);
            dn.setTypeface(null, android.graphics.Typeface.BOLD);
            dn.setGravity(Gravity.LEFT);
            dn.setTextColor(0xFF7D889E);
            head.addView(dn, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
            int[] c = counts.get(e.getKey());
            TextView fin = new TextView(this);
            fin.setText("✓ " + c[0] + "/" + c[1]);
            fin.setTextSize(13);
            fin.setTypeface(null, android.graphics.Typeface.BOLD);
            fin.setTextColor(0xFF8BE36B);
            head.addView(fin);
            box.addView(head);

            LinearLayout tbl = new LinearLayout(this);
            tbl.setOrientation(LinearLayout.VERTICAL);
            tbl.setBackground(card(0xFF1F2840, 0, 14));
            tbl.setClipToOutline(true);
            LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            tlp.bottomMargin = dp(12);
            tbl.setLayoutParams(tlp);
            tbl.addView(leaderRow(null, 0, null, dec, target));
            int pos = 0;
            for (RaceEngine.Result r : racing) tbl.addView(leaderRow(r, ++pos, lead, dec, target));
            box.addView(tbl);
        }
    }

    /** One Leaders row (r == null: the header). */
    private View leaderRow(RaceEngine.Result r, int pos, RaceEngine.Result lead, int dec, int target) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(10), dp(9), dp(10), dp(9));
        row.setBackgroundColor(r == null ? 0xFF182033 : 0xFF141B29);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rlp.bottomMargin = dp(1);
        row.setLayoutParams(rlp);
        int totalW = 72 + 8 * Math.max(1, dec); // room for 1:12:28.4, and for each digit more
        boolean oneLap = target == 1;           // there the lap is the race: one time, not two
        if (r == null) {
            String[] h = {"#", getString(R.string.bib_col), getString(R.string.name_col),
                    getString(R.string.leaders_laps_col), getString(R.string.leaders_total_col),
                    getString(R.string.leaders_last_lap_col), getString(R.string.leaders_gap_col)};
            int[] w = {50, 52, 0, 70, totalW, 78, 74};
            for (int i = 0; i < h.length; i++) {
                if (i == 5 && oneLap) continue;
                TextView t = new TextView(this);
                t.setText(h[i].toUpperCase(java.util.Locale.ROOT));
                t.setTextSize(11);
                t.setTypeface(null, android.graphics.Typeface.BOLD);
                t.setTextColor(i == 4 ? 0xFFFFB27A : 0xFF7D889E);
                // RIGHT, not END: in Hebrew END turns to the left, away from the numbers.
                t.setGravity(i == 2 ? Gravity.END : i >= 4 ? Gravity.RIGHT : Gravity.CENTER);
                row.addView(t, w[i] == 0
                        ? new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                        : new LinearLayout.LayoutParams(dp(w[i]), LinearLayout.LayoutParams.WRAP_CONTENT));
            }
            return row;
        }
        boolean finished = "finished".equals(r.status);
        // The podium: cycling puts the first five on it, running the first
        // three. Those places carry a trophy and a lit row, so they read at a
        // glance; a thicker line under the last one closes the podium.
        int podium = prefs.winnersByGender() ? 3 : 5;
        boolean onPodium = pos <= podium;
        if (onPodium) row.setBackgroundColor(0xFF19233A);
        if (pos == podium) rlp.bottomMargin = dp(3);
        TextView p = new TextView(this);
        p.setText(onPodium ? "🏆" + pos : String.valueOf(pos));
        p.setGravity(Gravity.CENTER);
        p.setTextSize(onPodium ? 14 : 15);
        p.setTypeface(null, android.graphics.Typeface.BOLD);
        p.setPadding(0, dp(2), 0, dp(2));
        int[][] medal = {{0xFF3B3212, 0xFFFFE07A}, {0xFF2C3340, 0xFFDFE6F0}, {0xFF3A2716, 0xFFFFB77A},
                {0xFF1C2B4A, 0xFF8DB8FF}, {0xFF143238, 0xFF7FE0D6}};
        if (onPodium) { p.setBackground(card(medal[pos - 1][0], 0, 9)); p.setTextColor(medal[pos - 1][1]); }
        else p.setTextColor(0xFFC3CBE0);
        LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(dp(46), LinearLayout.LayoutParams.WRAP_CONTENT);
        plp.setMarginEnd(dp(4));
        row.addView(p, plp);
        // bib
        TextView b = darkChip(r.bib == null ? "" : r.bib, dp(48), 0xFF2B3550, 0xFFFFFFFF);
        b.setTextSize(14);
        row.addView(b);
        // name (+ −1)
        TextView n = new TextView(this);
        String nm = r.name == null ? "" : r.name;
        n.setText(r.lapsDown > 0 ? nm + "  −" + r.lapsDown : nm);
        n.setTextSize(15);
        n.setTextColor(0xFFE8ECF4);
        n.setSingleLine(true);
        n.setEllipsize(android.text.TextUtils.TruncateAt.END);
        n.setGravity(Gravity.END);
        n.setPadding(dp(6), 0, dp(6), 0);
        row.addView(n, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        // lap dots (or a count for long / unlimited races)
        int t = r.lapTarget > 0 ? r.lapTarget : target;
        if (t > 0 && t <= 6) {
            LinearLayout dots = new LinearLayout(this);
            dots.setGravity(Gravity.CENTER);
            for (int i = 0; i < t; i++) {
                View d = new View(this);
                android.graphics.drawable.GradientDrawable o = new android.graphics.drawable.GradientDrawable();
                o.setShape(android.graphics.drawable.GradientDrawable.OVAL);
                o.setColor(i < r.laps ? (finished ? 0xFF43B54F : 0xFF4CC9F0) : 0xFF2B3550);
                d.setBackground(o);
                LinearLayout.LayoutParams dl = new LinearLayout.LayoutParams(dp(9), dp(9));
                dl.setMargins(dp(2), 0, dp(2), 0);
                dots.addView(d, dl);
            }
            row.addView(dots, new LinearLayout.LayoutParams(dp(70), LinearLayout.LayoutParams.WRAP_CONTENT));
        } else {
            TextView lc = new TextView(this);
            lc.setText(t > 0 ? r.laps + "/" + t : String.valueOf(r.laps));
            lc.setGravity(Gravity.CENTER);
            lc.setTextColor(0xFFC3CBE0);
            row.addView(lc, new LinearLayout.LayoutParams(dp(70), LinearLayout.LayoutParams.WRAP_CONTENT));
        }
        // the race time so far, or the final one
        long total = lastCrossing(r);
        TextView tt = new TextView(this);
        tt.setText(total == Long.MAX_VALUE ? "—" : RaceEngine.formatElapsed(Math.max(0, total), dec));
        tt.setTextSize(15);
        tt.setSingleLine(true);
        tt.setTypeface(null, android.graphics.Typeface.BOLD);
        tt.setTextColor(finished ? 0xFF5CC96B : 0xFFFFFFFF);
        tt.setGravity(Gravity.RIGHT);
        row.addView(tt, new LinearLayout.LayoutParams(dp(totalW), LinearLayout.LayoutParams.WRAP_CONTENT));
        // last lap
        int k = r.lapElapsed.length;
        long last = k == 0 ? 0 : k == 1 ? r.lapElapsed[0] : r.lapElapsed[k - 1] - r.lapElapsed[k - 2];
        TextView lt = new TextView(this);
        lt.setText(k == 0 ? "—" : RaceEngine.formatElapsed(Math.max(0, last), dec));
        lt.setTextSize(14);
        lt.setTextColor(0xFFC3CBE0);
        lt.setGravity(Gravity.RIGHT);
        if (!oneLap) row.addView(lt, new LinearLayout.LayoutParams(dp(78), LinearLayout.LayoutParams.WRAP_CONTENT));
        // gap: +time on the same lap, or laps behind; the leader has none
        TextView g = new TextView(this);
        g.setTextSize(13);
        g.setGravity(Gravity.RIGHT);
        if (r == lead) {
            g.setText("—");
            g.setTextColor(C_MUTED);
        } else if (r.laps < lead.laps) {
            int behind = lead.laps - r.laps;
            g.setText(getResources().getQuantityString(R.plurals.leaders_laps_behind, behind, behind));
            g.setTextColor(C_MUTED);
        } else {
            g.setText("+" + RaceEngine.formatElapsed(Math.max(0, lastCrossing(r) - lastCrossing(lead)), dec));
            g.setTextColor(finished ? 0xFF5CC96B : C_MUTED);
        }
        row.addView(g, new LinearLayout.LayoutParams(dp(74), LinearLayout.LayoutParams.WRAP_CONTENT));
        return row;
    }

    // ---- start gate counter ----

    /**
     * The start-line roll call, made visible while it is still deciding.
     *
     * At the gun every rider rolls over the mat; a rider never read since the
     * gun is marked DNS once the roll call closes. Until then a rider who rolled
     * over the mat and one who never turned up look the same on this screen —
     * both on course with no laps — so the operator found out who was missing
     * only when the no-shows dropped off the grid. This counts them live:
     * read since the gun, out of everyone gunned, in the wave being viewed.
     *
     * Uses RaceEngine.Result.seenSinceGun, the same test the roll call applies,
     * so the count and the DNS that follows it cannot disagree.
     */
    private void updateStartGateStrip(List<RaceEngine.Result> results) {
        gateNotSeen.clear();
        gateMissing.clear();
        gateSeen = 0;
        gateTotal = 0;
        gateDeadline = 0;
        gateState = GATE_HIDDEN;

        if (prefs.courseClosedAt() > 0 || prefs.raceFinalized()) { paintGateStrip(); return; }

        // An organizer-declared status is not a roll-call question.
        java.util.Set<String> declared = new java.util.HashSet<>();
        for (RaceStore.Racer r : store.startListEntries()) {
            if (r.status != null && !r.status.isEmpty()) declared.add(r.bib);
        }
        long now = System.currentTimeMillis();
        long win = prefs.rollCallSecs() * 1000L;
        long closedAt = prefs.rollCallClosedAt();
        boolean anyOpen = false, anyLapDone = false;
        long soonest = Long.MAX_VALUE;
        for (RaceEngine.Result r : results) {
            String wave = r.wave == null ? "" : r.wave;
            if (multiWave && waveFilter != null && !waveFilter.equals(wave)) continue;
            Long gun = gunByWave.get(wave);
            if (gun == null || declared.contains(r.bib)) continue;
            gateTotal++;
            if (r.seenSinceGun) gateSeen++;
            else gateMissing.add(r);
            if (r.laps > 0 || "finished".equals(r.status)) anyLapDone = true;
            // Closed for this rider's wave exactly as RaceEngine decides it.
            boolean closed = (closedAt > 0 && closedAt > gun) || (win > 0 && now >= gun + win);
            if (!closed) {
                anyOpen = true;
                if (win > 0) soonest = Math.min(soonest, gun + win);
            }
        }
        if (gateTotal == 0) { paintGateStrip(); return; }

        if (anyOpen) {
            // While it is open the counter stays, even once laps start: with a
            // short loop the first lap can beat a two-minute roll call, and
            // that is exactly when the operator is still chasing the missing.
            // With the roll call off there is no deadline, so it goes then.
            boolean off = win <= 0;
            if (off && anyLapDone) { paintGateStrip(); return; }
            gateState = GATE_OPEN;
            gateDeadline = soonest == Long.MAX_VALUE ? 0 : soonest;
            for (RaceEngine.Result r : gateMissing) if (r.bib != null && !r.bib.isEmpty()) gateNotSeen.add(r.bib);
        } else if (!anyLapDone) {
            gateState = GATE_CLOSED;   // summary until the first lap is done
        }
        java.util.Collections.sort(gateMissing, (a, b) -> Long.compare(bibNum(a.bib), bibNum(b.bib)));
        paintGateStrip();
    }

    /** Text and colour for the strip from the cached counts; also called every
     *  clock tick while a countdown is running. */
    private void paintGateStrip() {
        if (startGateStrip == null) return;
        if (gateState == GATE_HIDDEN) { startGateStrip.setVisibility(View.GONE); return; }
        int missing = gateTotal - gateSeen;
        String top, bottom = null;
        int bg;
        if (gateState == GATE_CLOSED) {
            top = getString(R.string.gate_summary, gateSeen, missing);
            bg = 0xFF4A5568;                       // grey: decided, nothing to do
        } else {
            String left = gateDeadline > 0 ? countdown(gateDeadline) : null;
            if (missing > 0) {
                top = getString(R.string.gate_seen, gateSeen, gateTotal);
                bottom = left != null ? getString(R.string.gate_missing_countdown, missing, left)
                                      : getString(R.string.gate_missing_off, missing);
                bg = 0xFF946006;                   // amber, dark enough for white text
            } else {
                top = getString(R.string.gate_all_seen, gateTotal);
                bottom = left != null ? getString(R.string.gate_all_countdown, left)
                                      : getString(R.string.gate_all_off);
                bg = 0xFF2F7A17;                   // green, dark enough for white text
            }
        }
        CharSequence text = top;
        if (bottom != null) {
            String all = top + "\n" + bottom;
            android.text.SpannableString sp = new android.text.SpannableString(all);
            sp.setSpan(new android.text.style.RelativeSizeSpan(0.87f), top.length() + 1, all.length(),
                    android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            text = sp;
        }
        startGateStrip.setText(text);
        startGateStrip.setBackground(roundedTile(bg));
        startGateStrip.setVisibility(View.VISIBLE);
    }

    /** Time left until a deadline as m:ss, rounded UP — the roll call has not
     *  closed while it still says 0:01, so it never shows 0:00 early. */
    private static String countdown(long deadline) {
        long secs = Math.max(0, (deadline - System.currentTimeMillis() + 999) / 1000);
        return (secs / 60) + ":" + String.format(Locale.US, "%02d", secs % 60);
    }

    /** Tap the strip: who has not been read since the gun, and a way to close
     *  the roll call now instead of waiting out the window. */
    private void showGateMissing() {
        if (gateState != GATE_OPEN || gateMissing.isEmpty()) return;
        StringBuilder list = new StringBuilder();
        for (RaceEngine.Result r : gateMissing) {
            if (list.length() > 0) list.append('\n');
            list.append('#').append(r.bib).append("   ").append(r.name == null ? "" : r.name);
            if (multiWave && r.wave != null && !r.wave.isEmpty()) list.append("  · ").append(r.wave);
        }
        String body = gateDeadline > 0
                ? getString(R.string.gate_missing_body, countdown(gateDeadline))
                : getString(R.string.gate_missing_body_off);
        new android.app.AlertDialog.Builder(this)
                .setTitle(getString(R.string.gate_missing_title, gateMissing.size()))
                .setMessage(body + "\n\n" + list)
                .setPositiveButton(R.string.gate_close_rollcall_now, (d, w) -> closeRollCall())
                .setNegativeButton(R.string.close, null)
                .show();
    }

    private void updateHint() {
        // Bib-grid page position, shown under the ‹ › arrows.
        String pagePos = (page + 1) + "/" + totalPages;
        ((TextView) findViewById(R.id.prevPageSub)).setText(pagePos);
        ((TextView) findViewById(R.id.nextPageSub)).setText(pagePos);
        ((TextView) findViewById(R.id.pageLabel)).setText(pagePos);
        if (swapBib != null) {
            hint.setText(R.string.tap_correct_racer);
            return;
        }
        // Who crossed is on the Just crossed card once there is one.
        boolean jc = findViewById(R.id.jcCard).getVisibility() == View.VISIBLE;
        hint.setText(jc || lastTapText == null ? "" : lastTapText);
    }

    private String ordinal(int n) {
        int mod100 = n % 100;
        if (mod100 >= 11 && mod100 <= 13) return n + "th";
        switch (n % 10) {
            case 1: return n + "st";
            case 2: return n + "nd";
            case 3: return n + "rd";
            default: return n + "th";
        }
    }

    /** Drop the font's extra top/bottom padding, so three lines fit a tile. */
    private static TextView compact(TextView t) {
        t.setIncludeFontPadding(false);
        t.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return t;
    }

    private TextView line(String text, int sizeSp, boolean bold, int color) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(sizeSp);
        t.setGravity(Gravity.CENTER);
        t.setTextColor(color);
        if (bold) t.setTypeface(null, android.graphics.Typeface.BOLD);
        return t;
    }

    /** Tap the seq number: confirm cancelling this recorded entry. */
    private void cancelEntry(int seq, RaceEngine.Result r) {
        String body = getString(R.string.cancel_entry_body, r.bib, r.name,
                RaceEngine.formatElapsed(r.elapsedMs, prefs.timingDecimals()), Math.max(1, r.laps));
        new android.app.AlertDialog.Builder(this)
                .setTitle(getString(R.string.cancel_entry_title, seq))
                .setMessage(body)
                .setPositiveButton(R.string.yes, (d, w) -> { clearRacerPassings(r.bib); render(); })
                .setNegativeButton(R.string.no, null)
                .show();
    }

    /** Tap the bib: swap the finish to the correct racer, or drop it to No Bib. */
    private void bibActions(int seq, RaceEngine.Result r) {
        String info = getString(R.string.tap_info, seq,
                RaceEngine.formatElapsed(r.elapsedMs, prefs.timingDecimals()));
        new android.app.AlertDialog.Builder(this)
                .setTitle(r.bib + " - " + r.name)
                .setMessage(info)
                .setPositiveButton(R.string.swap_bib, (d, w) -> {   // wrong racer -> tap the right one
                    swapBib = r.bib;
                    swapTimeMs = lastPassingMs(r.bib);
                    Toast.makeText(this, R.string.tap_correct_racer, Toast.LENGTH_SHORT).show();
                    render();
                })
                .setNeutralButton(R.string.no_bib, (d, w) -> {      // unknown bib -> unassigned time
                    long when = lastPassingMs(r.bib);
                    clearRacerPassings(r.bib);
                    if (when > 0) store.addPendingTime(when);
                    render();
                })
                .setNegativeButton(R.string.close, null)
                .show();
    }

    /** The bib wearing this chip, or null if the chip is not on the start list. */
    private String bibForEpc(String epc) {
        if (epc == null) return null;
        for (RaceStore.Racer r : store.racers()) {
            if (epc.equalsIgnoreCase(r.epc)) return r.bib == null || r.bib.isEmpty() ? null : r.bib;
        }
        return null;
    }

    /** Display name for a chip: their name, else their bib, else nothing. */
    private String nameForEpc(String epc) {
        if (epc == null) return null;
        for (RaceStore.Racer r : store.racers()) {
            if (!epc.equalsIgnoreCase(r.epc)) continue;
            if (r.name != null && !r.name.isEmpty()) return r.name;
            return r.bib == null || r.bib.isEmpty() ? null : r.bib;
        }
        return null;
    }

    /** Latest recorded crossing time (ms) for a bib, across both chips. */
    private long lastPassingMs(String bib) {
        long last = 0;
        for (String epc : epcsForBib(bib)) {
            for (RaceStore.Passing p : store.passingsForEpc(epc)) last = Math.max(last, p.readAtMs);
        }
        return last;
    }

    /** Build one full-width GridLayout page per PAGE_SIZE tiles and lay them in
     *  a row inside the snapping pager. Deferred until the pager is measured. */
    private void renderPager(List<Object> tiles, java.util.Set<String> doneBibs,
                             java.util.Set<String> pendingBibs, java.util.Map<String, Integer> lapsByBib) {
        // Finish list tab: no grid to build (and no width to wait for).
        if (pager.getVisibility() != View.VISIBLE) { lastPagerSig = ""; return; }
        int w = pager.getWidth();
        if (w == 0) { // not laid out yet — retry once measured
            pager.post(() -> renderPager(tiles, doneBibs, pendingBibs, lapsByBib));
            return;
        }
        // Only rebuild when the grid actually changed — otherwise a read would
        // reflow the pages and yank the pager while the operator is swiping.
        StringBuilder sb = new StringBuilder().append(w).append('|').append(pageSize()).append('|')
                .append(rowHpx()).append('|');
        for (Object t : tiles) sb.append(t instanceof String ? "NB" : ((RaceStore.Racer) t).bib).append(',');
        sb.append('|').append(new java.util.TreeSet<>(doneBibs));
        sb.append('|').append(new java.util.TreeSet<>(pendingBibs));
        sb.append('|').append(new java.util.TreeMap<>(lapsByBib)); // lap progress -> rebuild on each new lap
        sb.append('|').append(new java.util.TreeMap<>(totalByBib)); // ...and when a time is corrected
        // A rider read at the start mat turns from "not seen" to green at once.
        sb.append('|').append(new java.util.TreeSet<>(gateNotSeen));
        // Which waves have been gunned, and the active wave filter. Without this
        // the tiles keep their pre-gun look (grey, "not started") and their stale
        // tap handler after a wave starts, because the bib list alone is unchanged.
        sb.append('|').append(flashBib); // the tile just read flashes
        sb.append('|').append(waveFilter).append('|');
        for (java.util.Map.Entry<String, Long> e : new java.util.TreeMap<>(gunByWave).entrySet()) {
            sb.append(e.getKey()).append(e.getValue() == null ? '0' : '1').append(',');
        }
        String sig = sb.toString();
        if (sig.equals(lastPagerSig) && pagerInner.getChildCount() > 0) return;
        lastPagerSig = sig;

        pagerInner.removeAllViews();
        int size = pageSize();
        int pages = Math.max(1, (int) Math.ceil(tiles.size() / (double) size));
        for (int pg = 0; pg < pages; pg++) {
            GridLayout g = new GridLayout(this);
            g.setColumnCount(cols());
            g.setLayoutParams(new LinearLayout.LayoutParams(w, LinearLayout.LayoutParams.WRAP_CONTENT));
            fillGrid(g, tiles.subList(pg * size, Math.min(tiles.size(), (pg + 1) * size)),
                    doneBibs, pendingBibs, lapsByBib);
            pagerInner.addView(g);
        }
        if (page >= pages) page = pages - 1;
        if (page < 0) page = 0;
        pager.goToPage(page, false); // keep position steady across re-renders
    }

    private void fillGrid(GridLayout grid, List<Object> tiles, java.util.Set<String> doneBibs,
                          java.util.Set<String> pendingBibs, java.util.Map<String, Integer> lapsByBib) {
        int margin = dp(4);
        boolean recordLaps = prefs.recordLaps();
        java.util.Map<String, Integer> lapTargets = store.lapTargets();
        int raceLaps = prefs.raceLaps();
        // Every tile — No Bib, racer, and the blank slot left by a finished
        // racer — is pinned to the same height, so rows stay even (no gaps when
        // a box disappears) and the No Bib box matches the others. This is also
        // the height fast-tap bases its row count on, so the grid fills exactly.
        int tileH = rowHpx() - 2 * margin;
        int blankH = tileH;
        for (Object t : tiles) {
            // Finished / DNS-DNF-DSQ racer: keep the slot but render it blank so
            // the remaining bibs never shift position.
            if (t instanceof RaceStore.Racer && doneBibs.contains(bibKey(((RaceStore.Racer) t).bib,
                    ((RaceStore.Racer) t).epc))) {
                View blank = new View(this);
                GridLayout.LayoutParams blp = new GridLayout.LayoutParams();
                blp.width = 0;
                blp.height = blankH;
                blp.columnSpec = GridLayout.spec(GridLayout.UNDEFINED, 1f);
                blp.setMargins(margin, margin, margin, margin);
                blank.setLayoutParams(blp);
                grid.addView(blank);
                continue;
            }
            LinearLayout tile = new LinearLayout(this);
            tile.setOrientation(LinearLayout.VERTICAL);
            tile.setGravity(Gravity.CENTER);
            // Show names needs the width for the name, and the height for a
            // third line, inside the same tile.
            tile.setPadding(dp(showNames ? 3 : 8), dp(2), dp(showNames ? 3 : 8), dp(2));

            int badgeLaps = 0;      // the red "−1" corner tag of a rider the leader rule will finish short
            float ringFrac = -1f;   // lap ring: laps done / target (multi-lap riders on course)
            int ringColor = 0;
            boolean dim = false;    // not started / not seen: faded
            int stripeColor = 0;    // wave race: a thin bar in the wave's colour
            if (t instanceof String) { // No Bib / Unknown Racer
                tile.setBackground(card(0xFF2B3550, 0xFF35406A, 16));
                tile.addView(line(getString(R.string.no_bib), 17, true, 0xFFFFFFFF));
                tile.setOnClickListener(v -> recordNoBib());
            } else {
                final RaceStore.Racer r = (RaceStore.Racer) t;
                boolean waiting = pendingBibs.contains(r.bib);
                int target = RaceEngine.lapTarget(recordLaps, lapTargets, raceLaps, r.distance);
                Integer done = lapsByBib.get(r.bib);
                int currentLap = Math.min(target, (done == null ? 0 : done) + 1);
                boolean multiLap = target > 1;
                // A racer whose wave hasn't been gunned yet can't finish: fade
                // the tile and say so, rather than banking a time that sits
                // before their start.
                final boolean started = waveStartedFor(r);
                // Gunned but not read since: the roll call will call them DNS.
                final boolean notSeen = started && !waiting && gateNotSeen.contains(r.bib);
                // Leader rule: their distance's leader is in, so their next
                // crossing finishes them — this many laps short.
                Integer shortBy = shortByBib.get(r.bib);
                boolean willBeShort = started && !waiting && !notSeen && shortBy != null && shortBy > 0;
                if (willBeShort) badgeLaps = shortBy;
                dim = !started || notSeen;
                boolean flash = r.bib != null && r.bib.equals(flashBib);
                android.graphics.drawable.GradientDrawable bgd =
                        card(waiting ? 0xFF3D3410 : C_TILE, 0, 16);
                bgd.setStroke(dp(flash ? 3 : 1), flash ? 0xFF4CC9F0 : waiting ? 0xFFC9A227 : C_BORDER);
                tile.setBackground(bgd);
                if (multiLap && started && !waiting && !notSeen) {
                    ringFrac = (done == null ? 0 : done) / (float) target;
                    ringColor = lapColor(currentLap);
                }
                int bibColor = waiting ? 0xFFFFE07A : 0xFFFFFFFF;
                int stColor = 0xFF9AA4B8;
                String status = !started ? getString(R.string.not_started_wave)
                        : notSeen ? getString(R.string.not_seen_yet)
                        : waiting ? getString(R.string.time_pending)
                        : willBeShort ? getString(R.string.will_finish_on, currentLap, target)
                        : multiLap ? getString(R.string.on_lap, currentLap, target)
                        : getString(R.string.tap_to_finish);
                // Their race time so far, once they have a lap: "Lap 3/3 · 50:21".
                String total = started && !waiting && !notSeen && multiLap ? totalByBib.get(r.bib) : null;
                int totalAt = status.length() + 3;
                if (total != null) status += " · " + total;
                boolean tagWave = multiWave && r.wave != null && !r.wave.isEmpty();
                if (tagWave) {
                    stripeColor = waveColor(r.wave);
                    // With a time to show the wave goes last: when the line is too
                    // long it is the wave that is cut, and the stripe still tells it.
                    status = total != null ? status + " · " + r.wave : r.wave + " · " + status;
                }
                CharSequence statusText = status;
                if (total != null) {
                    android.text.SpannableString sp = new android.text.SpannableString(status);
                    sp.setSpan(new android.text.style.StyleSpan(android.graphics.Typeface.BOLD), totalAt,
                            totalAt + total.length(), android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    sp.setSpan(new android.text.style.ForegroundColorSpan(0xFFFFFFFF), totalAt,
                            totalAt + total.length(), android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    statusText = sp;
                }
                if (showNames && r.name != null && !r.name.trim().isEmpty()) {
                    // Bib, name, status — the same tile as without names. A
                    // name too long for it is cut with "…" on one line.
                    tile.addView(compact(line(r.bib, 19, true, bibColor)));
                    TextView name = compact(line(r.name, 13, true, 0xFFD5DCEC));
                    name.setSingleLine(true);
                    name.setEllipsize(android.text.TextUtils.TruncateAt.END);
                    tile.addView(name);
                    TextView st = compact(line(status, 11, false, stColor));
                    st.setText(statusText);
                    st.setSingleLine(true);
                    st.setEllipsize(android.text.TextUtils.TruncateAt.END);
                    tile.addView(st);
                } else {
                    tile.addView(line(r.bib, 24, true, bibColor));
                    TextView st = line(status, 12, false, stColor);
                    st.setText(statusText);
                    st.setSingleLine(true);
                    st.setEllipsize(android.text.TextUtils.TruncateAt.END);
                    tile.addView(st);
                }
                tile.setOnClickListener(v -> {
                    if (!started) {
                        Toast.makeText(this, getString(R.string.wave_not_started_yet, r.wave),
                                Toast.LENGTH_SHORT).show();
                        return;
                    }
                    onRacerTap(r);
                });
            }

            GridLayout.LayoutParams lp = new GridLayout.LayoutParams();
            lp.width = 0;
            lp.height = tileH;
            lp.columnSpec = GridLayout.spec(GridLayout.UNDEFINED, 1f);
            lp.setMargins(margin, margin, margin, margin);
            // Every tile sits in a holder, so the lap ring and the −1 tag can
            // overlay its corners.
            android.widget.FrameLayout holder = new android.widget.FrameLayout(this);
            holder.setLayoutParams(lp);
            holder.addView(tile, new android.widget.FrameLayout.LayoutParams(
                    android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT));
            if (dim) holder.setAlpha(0.5f);
            if (stripeColor != 0) {
                // On the tile's top edge, so it takes no height from the text.
                View stripe = new View(this);
                stripe.setBackground(roundedTile(stripeColor));
                android.widget.FrameLayout.LayoutParams sl = new android.widget.FrameLayout.LayoutParams(
                        dp(30), dp(3), Gravity.TOP | Gravity.CENTER_HORIZONTAL);
                sl.topMargin = dp(2);
                holder.addView(stripe, sl);
            }
            if (ringFrac >= 0) {
                LapRing ring = new LapRing(this, ringFrac, ringColor, dp(3));
                android.widget.FrameLayout.LayoutParams rl = new android.widget.FrameLayout.LayoutParams(
                        dp(20), dp(20), Gravity.TOP | Gravity.END);
                rl.setMargins(0, dp(6), dp(6), 0);
                holder.addView(ring, rl);
            }
            if (badgeLaps > 0) {
                // The tile keeps its look; a red "−1" tag in the corner says this
                // crossing ends their race short.
                TextView tag = new TextView(this);
                tag.setText("−" + badgeLaps);
                tag.setTextColor(0xFFFFFFFF);
                tag.setTextSize(12);
                tag.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
                tag.setPadding(dp(6), dp(1), dp(6), dp(1));
                tag.setBackground(card(0xFFE5383B, 0, 8));
                tag.setClickable(false);
                android.widget.FrameLayout.LayoutParams tlp = new android.widget.FrameLayout.LayoutParams(
                        android.view.ViewGroup.LayoutParams.WRAP_CONTENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
                        Gravity.TOP | Gravity.START);
                tlp.setMargins(dp(5), dp(5), 0, 0);
                holder.addView(tag, tlp);
            }
            grid.addView(holder);
        }
    }

    private void renderResults(List<RaceEngine.Result> results, List<RaceStore.Pending> pendingEntries) {
        // Every row is destroyed and rebuilt below, and a ScrollView whose
        // content is replaced lands back at the top — which, in a list ordered
        // by elapsed time, is the first finisher. That is what threw the list
        // to the top whenever anything redrew it. Remember where the operator
        // was, and put them back unless we mean to move them.
        final ScrollView keepSv = findViewById(R.id.resultsScroll);
        final int keepY = keepSv == null ? 0 : keepSv.getScrollY();
        resultsBox.removeAllViews();
        int decimals = prefs.timingDecimals();
        final Long gun = gunTime();

        boolean recordLaps = prefs.recordLaps();
        java.util.Map<String, Integer> lapTargets = store.lapTargets();
        int raceLaps = prefs.raceLaps();

        // The wave chips already scope the bib grid and the big clock; the finish
        // list follows them, so a place always means "in this wave". It has to:
        // every elapsed time is measured from its own wave's gun, so a combined
        // list ranks racers against numbers that are not comparable, and place 1
        // can belong to a wave that started ten minutes later.
        final boolean scoped = multiWave && waveFilter != null;
        if (scoped) {
            List<RaceEngine.Result> only = new ArrayList<>();
            for (RaceEngine.Result r : results) if (waveFilter.equals(r.wave)) only.add(r);
            results = only;
        }

        // One row per lap crossing for multi-lap racers, one row per finish for
        // single-lap racers, plus banked No-Bib times — all ranked by time.
        List<ResRow> rows = new ArrayList<>();
        for (RaceEngine.Result r : results) {
            int target = RaceEngine.lapTarget(recordLaps, lapTargets, raceLaps, r.distance);
            if (target > 1) {
                for (int i = 0; i < r.lapElapsed.length; i++) {
                    rows.add(new ResRow(r.lapElapsed[i], r, i + 1, passingIdOf(r, i)));
                }
            } else if ("finished".equals(r.status)) {
                // The finish IS the last counted crossing, so the row edits that
                // read rather than rewriting the racer's whole race.
                rows.add(new ResRow(r.elapsedMs, r, 0, passingIdOf(r, r.lapElapsed.length - 1)));
            }
        }
        // A banked No-Bib time has no racer yet, so it belongs to no wave and
        // cannot hold a place within one. Under "All waves" it ranks normally;
        // with a wave selected it moves to the tail below, unnumbered — hiding
        // it outright would let an unassigned time be forgotten.
        if (!scoped) {
            for (RaceStore.Pending p : pendingEntries) {
                if (p.hasTime() && !p.hasRacer()) rows.add(new ResRow(gun == null ? 0 : p.readAtMs - gun, p));
            }
        }
        java.util.Collections.sort(rows, (a, b) -> Long.compare(a.elapsed, b.elapsed));

        // On a mixed list a finish time says nothing on its own: 0:15.3 is a 10k
        // time or a 5k time depending on whose row it is. Name the distance on
        // every row of an "All waves" list, and on a scoped one only when that
        // wave itself runs more than one — there the column header already names
        // the wave, so repeating a single distance per row is noise.
        java.util.Set<String> rowDists = new java.util.LinkedHashSet<>();
        for (ResRow rd : rows) {
            if (rd.result == null || rd.result.distance == null) continue;
            String d = rd.result.distance.trim();
            if (!d.isEmpty()) rowDists.add(d);
        }
        final boolean showDist = (multiWave && !scoped) || rowDists.size() > 1;

        // Who just crossed, by wall clock — the finish list is ordered by
        // elapsed time, so a new finisher lands mid-list and the sorted order
        // cannot answer "who just came through". Names them in the strip below,
        // and brings their row into view (see shownCrossing).
        final RaceStore.Passing newest = store.latestPassing();
        final String newestBib = newest == null ? null : bibForEpc(newest.epc);

        int place = 1;
        long prevElapsed = -1;
        // The gap is to the first crossing of the same wave, distance and lap.
        // It used to be to the list's first row, whatever that was: with a 10K
        // racer's first lap at the top, the 5K winner came out "+0:15.2"
        // behind a rider who had not finished anything, and with waves the
        // times it subtracted were not even measured from the same gun.
        final java.util.Map<String, Long> leadByGroup = new java.util.HashMap<>();
        lastTapText = null;
        // bib -> that racer's line, so the strip can show whoever was read LAST
        // rather than whoever happens to sort last (the slowest finisher).
        final java.util.Map<String, String> lineByBib = new java.util.HashMap<>();
        View scrollTarget = null;
        View newestRow = null;     // the row of the racer whose chip was read last
        String newestKey = null;   // "bib:lap" of that row
        for (ResRow row : rows) {
            final int seq = place++;
            long elapsed = row.elapsed;
            String time = RaceEngine.formatElapsed(Math.max(0, elapsed), decimals);
            if (prevElapsed >= 0) lastSplitMs = elapsed - prevElapsed;
            prevElapsed = elapsed;
            final String group = row.pending != null ? "\tno-bib"
                    : row.result.wave + "\t" + row.result.distance + "\t" + row.lap;
            Long groupLead = leadByGroup.get(group);
            final boolean leadsGroup = groupLead == null;
            if (leadsGroup) { groupLead = elapsed; leadByGroup.put(group, elapsed); }
            String gap = RaceEngine.formatElapsed(Math.max(0, elapsed - groupLead), 1);

            if (row.pending != null) {
                final RaceStore.Pending p = row.pending;
                // No-Bib finisher: place number deletes it, the row/arrow assigns
                // it a bib later.
                resultsBox.addView(resultRow(String.valueOf(seq), "-", getString(R.string.select_a_bib),
                        time, true, () -> assignTimePending(p), () -> assignTimePending(p),
                        () -> cancelNoBib(seq, p), () -> assignTimePending(p), null));
                lastTapText = getString(R.string.last_tap, ordinal(seq), time, gap, getString(R.string.no_bib));
            } else {
                final RaceEngine.Result r = row.result;
                CharSequence label = row.lap > 0 ? r.name + " (" + row.lap + ")" : r.name;
                if (r.lapsDown > 0 && "finished".equals(r.status) && (row.lap == 0 || row.lap == r.laps)) {
                    label = label + " · " + getString(R.string.laps_short, r.lapsDown); // the leader closed their race
                }
                if ("DNF".equals(r.status) && row.lap == r.laps) label = label + " · DNF"; // quit on the lap after
                if (showDist) label = withDistance(label.toString(), r.distance);
                View rv;
                final long pid = row.passingId;
                if (row.lap > 0) {
                    // A lap crossing. Its time is editable like any other: these
                    // rows used to be view-only, so in a lap race — the format
                    // that needs it most — there was no way to correct a time at
                    // all. The place number and the bib stay out of it: cancelling
                    // an entry or moving it to another racer is about the whole
                    // racer, not about one of their laps. The gap is to the
                    // first rider of the same wave and distance through this
                    // lap — on the last lap, that is the winner.
                    rv = resultRow(String.valueOf(seq), r.bib, label, time, false,
                            pid > 0 ? () -> editCrossing(pid) : null, () -> openRacerInfo(r.bib),
                            null, null, leadsGroup ? null : "+" + gap);
                } else {
                    rv = resultRow(String.valueOf(seq), r.bib, label, time, false,
                            pid > 0 ? () -> editCrossing(pid) : () -> racerStatus(r.bib),
                            () -> openRacerInfo(r.bib),
                            () -> cancelEntry(seq, r), () -> bibActions(seq, r),
                            leadsGroup ? null : "+" + gap);
                }
                resultsBox.addView(rv);
                if (scrollToBib != null && scrollToBib.equals(r.bib)) scrollTarget = rv;
                // Rows are sorted by elapsed time, so the last one matching this
                // racer is their latest lap — the crossing just made.
                if (r.bib != null && r.bib.equals(newestBib)) {
                    newestRow = rv;
                    newestKey = r.bib + ":" + row.lap;
                }
                lastTapText = getString(R.string.last_tap, ordinal(seq), time, gap,
                        r.name == null || r.name.isEmpty() ? r.bib : r.name);
                if (r.bib != null && !r.bib.isEmpty()) lineByBib.put(r.bib, lastTapText);
            }
        }
        // Prefer the racer whose chip was read most recently. At the finish line
        // the question is "who just crossed", and the sorted list cannot answer
        // it — especially with waves, where elapsed times are not comparable.
        if (newest != null) {
            String line = newestBib == null ? null : lineByBib.get(newestBib);
            if (line != null) {
                lastTapText = line;
            } else {
                // Read, but not (yet) a counted finish — a suppressed start-line
                // read, or a wave still waiting for its gun. Name them anyway.
                String who = nameForEpc(newest.epc);
                if (who != null) lastTapText = getString(R.string.last_read, who);
            }
        }
        // Banked No-Bib times, when a wave is selected: still on screen and still
        // tappable to assign a bib, but with "—" for a place so they cannot be
        // mistaken for a finisher of this wave.
        if (scoped) {
            for (final RaceStore.Pending p : pendingEntries) {
                if (!p.hasTime() || p.hasRacer()) continue;
                String time = RaceEngine.formatElapsed(
                        Math.max(0, gun == null ? 0 : p.readAtMs - gun), decimals);
                resultsBox.addView(resultRow("—", "-", getString(R.string.select_a_bib), time, true,
                        () -> assignTimePending(p), () -> assignTimePending(p)));
            }
        }

        // bib pre-entered, still waiting for a time. With a wave selected these
        // follow it too: `results` is already scoped, so a bib missing from it
        // belongs to another wave.
        java.util.Set<String> bibsInScope = new java.util.HashSet<>();
        if (scoped) for (RaceEngine.Result r : results) if (r.bib != null) bibsInScope.add(r.bib);
        for (final RaceStore.Pending p : pendingEntries) {
            if (scoped && !bibsInScope.contains(p.bib)) continue;
            if (p.hasRacer() && !p.hasTime()) {
                resultsBox.addView(resultRow("—", p.bib, p.name, getString(R.string.tap_time), true,
                        () -> { recordPassing(p.epc, System.currentTimeMillis());
                                store.deletePending(p.id); scrollToBib = p.bib; render(); },
                        () -> openRacerInfo(p.bib)));
            }
        }

        // An empty list under a selected wave reads as a fault; say it plainly.
        if (resultsBox.getChildCount() == 0) {
            TextView none = line(getString(R.string.no_finishers_yet), 14, false,
                    getColor(R.color.text_muted));
            none.setPadding(dp(12), dp(14), dp(12), dp(14));
            none.setBackgroundColor(0xFF141B29);
            resultsBox.addView(none);
        }

        // A chip crossing brings its racer's row into view, so the operator sees
        // who just came through without hunting down a list sorted by time.
        // Only a crossing the list has not been moved to yet counts: a finisher
        // standing by the gate is read over and over and produces the same
        // "bib:lap" every time, and re-scrolling to it is what yanked the list
        // around under the operator's hands. An explicit tap-finish wins.
        if (scrollTarget == null && newestKey != null && !newestKey.equals(shownCrossing)) {
            scrollTarget = newestRow;
        }
        if (newestKey != null) shownCrossing = newestKey;

        // Bring the chosen row into view instead of making the operator scroll
        // the finish list down to find it.
        if (scrollTarget != null && !fastTap) {
            final View target = scrollTarget;
            final ScrollView sv = findViewById(R.id.resultsScroll);
            sv.post(() -> sv.smoothScrollTo(0, Math.max(0, target.getTop())));
        } else if (keepSv != null && keepY > 0) {
            // Not moving anywhere on purpose: stay where the operator left off.
            // Posted so it runs after the new rows are laid out, and clamped by
            // the ScrollView itself if the list is now shorter.
            keepSv.post(() -> keepSv.scrollTo(0, keepY));
        }
        scrollToBib = null;
    }

    /** Show the oldest unanswered return, or nothing. */
    /**
     * Gold strip: each distance's winner ("🏆 11 · Yariv · 1:12:28"), and, once
     * the leader rule has closed a distance, how many racers still out will
     * finish short. Gone until someone has finished the full distance.
     */
    private void updateRaceEndBanner(List<RaceEngine.Result> results) {
        if (raceEndBanner == null) return;
        // The first man (or rider with no gender) and the first woman of each
        // distance, in finishing order of distance.
        java.util.LinkedHashMap<String, RaceEngine.Result> winners = new java.util.LinkedHashMap<>();
        java.util.Map<String, Integer> shortCount = new java.util.HashMap<>();
        java.util.Set<String> distances = new java.util.LinkedHashSet<>();
        boolean byGender = prefs.winnersByGender(); // cycling: the overall winner only
        for (RaceEngine.Result r : results) {
            String d = r.distance == null ? "" : r.distance.trim();
            distances.add(d);
            if ("finished".equals(r.status) && (r.lapTarget == 0 || r.laps >= r.lapTarget)) {
                String k = d + "|" + (byGender && BibVoice.isFemale(r.gender) ? "F" : "M");
                RaceEngine.Result w = winners.get(k);
                if (w == null || r.elapsedMs < w.elapsedMs) winners.put(k, r);
            }
            if ("on_course".equals(r.status) && r.lapsDown > 0) shortCount.merge(d, 1, Integer::sum);
        }
        if (winners.isEmpty()) { raceEndBanner.setVisibility(View.GONE); return; }
        boolean many = distances.size() > 1;
        StringBuilder sb = new StringBuilder();
        int decimals = prefs.timingDecimals();
        for (String d : distances) {
            for (String g : new String[]{"M", "F"}) {
                RaceEngine.Result w = winners.get(d + "|" + g);
                if (w == null) continue;
                if (sb.length() > 0) sb.append('\n');
                sb.append("🏆 ");
                if (many && !d.isEmpty()) sb.append(d).append(" · ");
                if ("F".equals(g)) sb.append(getString(R.string.winner_women_label)).append(" · ");
                sb.append(w.bib);
                if (w.name != null && !w.name.trim().isEmpty()) sb.append(" ").append(w.name.trim());
                sb.append(" · ").append(RaceEngine.formatElapsed(w.elapsedMs, decimals));
            }
            Integer n = shortCount.get(d);
            if (n != null && n > 0) {
                if (sb.length() > 0) sb.append('\n');
                sb.append(getString(R.string.leader_closed_short, n));
            }
        }
        raceEndBanner.setText(sb.toString());
        raceEndBanner.setVisibility(View.VISIBLE);
    }

    private void updateDnsReturnBanner(List<RaceEngine.Result> results) {
        if (dnsReturnBanner == null) return;
        java.util.Iterator<String> it = dnsReturns.iterator();
        if (!it.hasNext()) { dnsReturnBanner.setVisibility(View.GONE); return; }
        String bib = it.next();
        String name = "";
        for (RaceEngine.Result r : results) {
            if (bib.equals(r.bib)) { name = r.name == null ? "" : r.name; break; }
        }
        dnsReturnBanner.setText(getString(R.string.dns_return_banner, bib, name));
        dnsReturnBanner.setVisibility(View.VISIBLE);
    }

    /** The racer's first read at or after the gun — the one that brought them
     *  back, and the moment they set off if that is what it was. */
    private Long firstReadSinceGun(String bib) {
        Long gun = gunTime();
        if (gun == null) return null;
        Long first = null;
        for (String epc : epcsForBib(bib)) {
            for (RaceStore.Passing p : store.passingsForEpc(epc)) {
                if (p.readAtMs < gun) continue;
                if (first == null || p.readAtMs < first) first = p.readAtMs;
            }
        }
        return first;
    }

    /**
     * What to do about a racer the roll call had written off who has been read
     * again. Three real outcomes, and the operator is told what already
     * happened so the choice is informed rather than guessed.
     */
    private void askAboutDnsReturn(final String bib) {
        final Long gun = gunTime();
        final Long at = firstReadSinceGun(bib);
        String name = "";
        RaceStore.Racer r = store.racerByBib(bib);
        if (r != null && r.name != null) name = r.name;
        String when = (at != null && gun != null)
                ? RaceEngine.formatElapsed(at - gun, 1) : "—";
        // Whether that read has already become a lap decides the wording: it is
        // the difference between "decide" and "undo".
        boolean counted = false;
        if (at != null && gun != null) {
            counted = at >= gun + prefs.suppressSecs() * 1000L;
        }
        new android.app.AlertDialog.Builder(this)
                .setTitle(getString(R.string.dns_return_title, bib, name))
                .setMessage(getString(counted ? R.string.dns_return_lap : R.string.dns_return_seen, when))
                .setItems(new String[]{
                        getString(R.string.dns_late_start),
                        getString(R.string.dns_keep_lap),
                        getString(R.string.dns_declare_dns)},
                        (d, which) -> {
                            if (which == 0 && at != null) {
                                store.setLateStart(bib, at);
                                tapToast(getString(R.string.dns_late_done, bib, when));
                            } else if (which == 2) {
                                store.setRacerStatus(bib, "DNS");
                            }
                            dnsReturns.remove(bib);
                            dnsReturnsSettled.add(bib);
                            scheduleRender();
                        })
                .setNegativeButton(R.string.cancel_popup, null)
                .show();
    }

    /** A single finish-list row: a lap crossing / finish for a racer, or a
     *  banked No-Bib time. lap 0 = single-lap finish (no "(n)" label). */
    private static final class ResRow {
        final long elapsed;
        final RaceEngine.Result result;   // null for a No-Bib row
        final RaceStore.Pending pending;  // null for a racer row
        final int lap;
        /** The passings row this crossing came from (0 = none: a No-Bib time or
         *  a racer with no crossing yet), so the row can correct that one read. */
        final long passingId;
        ResRow(long elapsed, RaceEngine.Result result, int lap, long passingId) {
            this.elapsed = elapsed; this.result = result; this.pending = null; this.lap = lap;
            this.passingId = passingId;
        }
        ResRow(long elapsed, RaceStore.Pending pending) {
            this.elapsed = elapsed; this.result = null; this.pending = pending; this.lap = 0;
            this.passingId = 0;
        }
    }

    /** Tap a No-Bib finisher's place number: confirm removing the banked time. */
    private void cancelNoBib(int seq, RaceStore.Pending p) {
        new android.app.AlertDialog.Builder(this)
                .setTitle(getString(R.string.cancel_entry_title, seq))
                .setMessage(R.string.cancel_no_bib_body)
                .setPositiveButton(R.string.yes, (d, w) -> { store.deletePending(p.id); render(); })
                .setNegativeButton(R.string.no, null)
                .show();
    }

    private void openRacerInfo(String bib) {
        if (bib == null || bib.isEmpty()) return;
        Intent i = new Intent(this, RacerInfoActivity.class);
        i.putExtra(RacerInfoActivity.EXTRA_BIB, bib);
        startActivity(i);
    }

    private View resultRow(String place, String bib, CharSequence name, String time, boolean unassigned,
                           Runnable onTimeTap, Runnable onArrowTap) {
        return resultRow(place, bib, name, time, unassigned, onTimeTap, onArrowTap, null, null, null);
    }

    /** A racer's name with their distance trailing it, smaller and dimmer so the
     *  name still leads. Returns the name untouched when there is no distance. */
    private CharSequence withDistance(String name, String distance) {
        String d = distance == null ? "" : distance.trim();
        if (d.isEmpty()) return name;
        // Isolate the distance: a Latin "10k" appended to a Hebrew name is
        // reordered by the bidi algorithm and comes out split ("10…k") unless it
        // is wrapped as its own run.
        String all = name + "   " + android.text.BidiFormatter.getInstance().unicodeWrap(d);
        android.text.SpannableString sp = new android.text.SpannableString(all);
        int at = name.length();
        sp.setSpan(new android.text.style.RelativeSizeSpan(0.72f), at, all.length(),
                android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        sp.setSpan(new android.text.style.ForegroundColorSpan(getColor(R.color.text_muted)), at, all.length(),
                android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return sp;
    }

    private View resultRow(String place, String bib, CharSequence name, String time, boolean unassigned,
                           Runnable onTimeTap, Runnable onArrowTap, Runnable onSeqTap, Runnable onBibTap,
                           CharSequence gap) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(8), dp(10), dp(8), dp(10));
        row.setBackgroundColor(0xFF141B29);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rlp.bottomMargin = dp(1); // the list's background shows through as a divider
        row.setLayoutParams(rlp);

        TextView pl = darkChip(place, dp(54), unassigned ? 0xFF3D3410 : 0xFF232C40,
                unassigned ? 0xFFFFE07A : 0xFFC3CBE0); // fits 4 digits
        if (onSeqTap != null) pl.setOnClickListener(v -> onSeqTap.run());   // tap seq -> cancel entry
        TextView bibv = darkChip(bib, dp(50), 0xFF2B3550, 0xFFFFFFFF);
        if (onBibTap != null) bibv.setOnClickListener(v -> onBibTap.run()); // tap bib -> swap / no bib
        TextView nm = new TextView(this);
        nm.setText(name);
        nm.setTextSize(16);
        nm.setTextColor(0xFFE8ECF4);
        nm.setPadding(dp(8), 0, dp(8), 0);
        nm.setGravity(Gravity.LEFT | Gravity.CENTER_VERTICAL); // force left, even Hebrew names
        nm.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        TextView tv = darkChip(time, LinearLayout.LayoutParams.WRAP_CONTENT, 0xFF232C40, 0xFFFFFFFF);
        if (onTimeTap != null) tv.setOnClickListener(v -> onTimeTap.run()); // tap the time to edit it

        row.addView(pl);
        row.addView(bibv);
        row.addView(nm);
        if (gap != null) {
            TextView gv = new TextView(this);
            gv.setText(gap);
            gv.setTextSize(13);
            gv.setTextColor(C_MUTED);
            gv.setPadding(0, 0, dp(8), 0);
            row.addView(gv);
        }
        row.addView(tv);
        if (onArrowTap != null) {
            TextView chevron = new TextView(this);
            chevron.setText("❯");
            chevron.setTextColor(0xFFC3CBE0);
            chevron.setTextSize(15);
            chevron.setBackground(card(C_BTN, 0, 8));
            chevron.setPadding(dp(9), dp(3), dp(9), dp(3));
            LinearLayout.LayoutParams cl = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            cl.setMarginStart(dp(4));
            row.addView(chevron, cl);
            chevron.setOnClickListener(v -> onArrowTap.run()); // arrow -> racer info
        } else if (onTimeTap != null) {
            row.setOnClickListener(v -> onTimeTap.run()); // pending rows: whole row acts
        }
        return row;
    }

    /** A chip on the dark finish list: bold text on a rounded fill. */
    private TextView darkChip(String text, int width, int bg, int fg) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(16);
        t.setTextColor(fg);
        t.setTypeface(null, android.graphics.Typeface.BOLD);
        t.setGravity(Gravity.CENTER);
        t.setPadding(dp(6), dp(4), dp(6), dp(4));
        t.setBackground(card(bg, 0, 8));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(width, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(2), 0, dp(2), 0);
        t.setLayoutParams(lp);
        return t;
    }

    private android.widget.NumberPicker wheel(int min, int max, int value,
                                              android.widget.NumberPicker.Formatter fmt) {
        android.widget.NumberPicker p = new android.widget.NumberPicker(this);
        p.setMinValue(min);
        p.setMaxValue(max);
        p.setValue(Math.max(min, Math.min(max, value)));
        if (fmt != null) p.setFormatter(fmt);
        return p;
    }

    private TextView sep(String s) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(22);
        t.setPadding(dp(3), 0, dp(3), 0);
        return t;
    }

    /** Rounded tile background (smooth edges, matching the clock button). */
    private android.graphics.drawable.GradientDrawable roundedTile(int color) {
        android.graphics.drawable.GradientDrawable d = new android.graphics.drawable.GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(10));
        return d;
    }

    private TextView chip(String text, int width, int bg) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(17);
        t.setTextColor(0xFF1A1A1A); // the chip backgrounds are bright yellow in both themes
        t.setGravity(Gravity.CENTER);
        t.setPadding(dp(6), dp(4), dp(6), dp(4));
        android.graphics.drawable.GradientDrawable bgd = new android.graphics.drawable.GradientDrawable();
        bgd.setColor(bg);
        bgd.setCornerRadius(dp(4));
        t.setBackground(bgd);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(width, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(2), 0, dp(2), 0);
        t.setLayoutParams(lp);
        return t;
    }

    /** A banked "Select a bib" time: pick the racer it belongs to. */
    private void assignTimePending(RaceStore.Pending p) {
        List<RaceStore.Racer> racers = store.startListEntries();
        java.util.Collections.sort(racers, (a, b) -> Long.compare(bibNum(a.bib), bibNum(b.bib)));
        final String[] labels = new String[racers.size()];
        for (int i = 0; i < racers.size(); i++) labels[i] = "#" + racers.get(i).bib + "  " + racers.get(i).name;
        new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.assign_to_racer)
                .setItems(labels, (d, which) -> {
                    recordPassing(racers.get(which).epc, p.readAtMs);
                    store.deletePending(p.id);
                    render();
                })
                .setNegativeButton(android.R.string.cancel, null)
                .show();
    }

    // ---- edit a finished racer's time ----

    private java.util.List<String> epcsForBib(String bib) {
        java.util.List<String> epcs = new ArrayList<>();
        for (RaceStore.Racer r : store.racers()) if (r.bib.equals(bib)) epcs.add(r.epc);
        return epcs;
    }

    // Every change to a recorded crossing goes through these three rather than
    // straight to the store, so the reader service is always told that its
    // in-memory lap tally no longer matches the database. It counts laps to
    // know when a chip has given them all and can stop being read; left stale,
    // a deleted crossing kept the count one too high and retired a chip that
    // still had a lap to give — its next pass was dropped outright and the
    // rider simply stopped being timed.

    private void recordPassing(String epc, long atMs) {
        store.recordPassing(epc, atMs);
        prefs.setCrossingsEdited();
        LoudBeep.beep(this, prefs); // a hand-marked rider beeps like a chip read
        RaceStore.Racer r = racerOfEpc(epc); // ...and has their number read out
        if (r == null) return;
        // The first man / woman of the distance, marked by hand, is called out
        // as the winner instead of just the number.
        WinnerCall.Announcement win = WinnerCall.check(this, prefs, store, r.bib);
        if (win != null) BibVoice.announceShared(this, win);
        else BibVoice.speak(this, prefs, r.bib, BibVoice.isFemale(r.gender),
                prefs.announceFinish() && FinishCall.isFinish(prefs, store, r.bib, atMs));
    }

    private RaceStore.Racer racerOfEpc(String epc) {
        if (epc == null) return null;
        for (RaceStore.Racer r : store.racers()) if (epc.equals(r.epc)) return r;
        return null;
    }

    private void deletePassing(long id) {
        store.deletePassing(id);
        prefs.setCrossingsEdited();
    }

    private void updatePassing(long id, long atMs) {
        store.updatePassing(id, atMs);
        prefs.setCrossingsEdited();
    }

    /** The read behind one of a racer's counted crossings, or 0 if there is none
     *  (a racer with no crossing yet, or an index off the end). */
    private static long passingIdOf(RaceEngine.Result r, int lapIndex) {
        if (lapIndex < 0 || lapIndex >= r.lapPassingId.length) return 0;
        return r.lapPassingId[lapIndex];
    }

    /** One crossing as the finish list shows it: the read behind it, whose it is
     *  and which lap, so the editor can name the rows either side of it. */
    private static final class Crossing {
        final long passingId, elapsed;
        final RaceEngine.Result racer;
        final int lap;
        Crossing(long passingId, long elapsed, RaceEngine.Result racer, int lap) {
            this.passingId = passingId; this.elapsed = elapsed; this.racer = racer; this.lap = lap;
        }
    }

    /**
     * Every counted crossing of one wave, in finish-list order.
     *
     * One wave, because elapsed times are only comparable within a wave: with a
     * stagger, "the row above" across waves is measured from a different gun and
     * swapping two such times would not swap their places.
     */
    private List<Crossing> crossingsInWave(String wave) {
        List<Crossing> out = new ArrayList<>();
        boolean recordLaps = prefs.recordLaps();
        java.util.Map<String, Integer> lapTargets = store.lapTargets();
        int raceLaps = prefs.raceLaps();
        for (RaceEngine.Result r : RaceResults.compute(store, prefs, prefs.raceFinalized())) {
            if (!java.util.Objects.equals(wave == null ? "" : wave, r.wave == null ? "" : r.wave)) continue;
            int target = RaceEngine.lapTarget(recordLaps, lapTargets, raceLaps, r.distance);
            for (int i = 0; i < r.lapElapsed.length; i++) {
                long pid = passingIdOf(r, i);
                if (pid > 0) out.add(new Crossing(pid, r.lapElapsed[i], r, target > 1 ? i + 1 : 0));
            }
        }
        java.util.Collections.sort(out, (a, b) -> Long.compare(a.elapsed, b.elapsed));
        return out;
    }

    /**
     * Correct one crossing.
     *
     * Two riders coming through together are read in whatever order the antenna
     * saw them, which is not always the order they crossed. The fix has to be
     * per-crossing: the old editor took an elapsed time and then DELETED every
     * read the racer had and wrote one back, which in a lap race threw away
     * every lap they had ridden. This moves the one read behind this row and
     * leaves the rest alone, and because the engine re-scores from the reads,
     * the place, the gap and the row's position all follow by themselves.
     */
    private void editCrossing(final long passingId) {
        final RaceStore.Passing p = store.passingById(passingId);
        if (p == null) { render(); return; }   // deleted under us
        final String bib = bibForEpc(p.epc);
        List<Crossing> all = crossingsInWave(waveForBib(bib));
        int at = -1;
        for (int i = 0; i < all.size(); i++) if (all.get(i).passingId == passingId) { at = i; break; }
        if (at < 0) { render(); return; }      // no longer a counted crossing
        final Crossing self = all.get(at);
        final Long gun = gunForWave(self.racer.wave);
        if (gun == null) { tapToast(getString(R.string.not_started_wave)); return; }

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(16);
        box.setPadding(pad, dp(8), pad, dp(8));

        final TextView now = line("", 20, true, getColor(R.color.text_primary));
        now.setGravity(Gravity.CENTER);
        now.setPadding(0, dp(4), 0, dp(10));
        box.addView(now);

        final android.app.AlertDialog dlg = new android.app.AlertDialog.Builder(this)
                .setTitle(self.lap > 0
                        ? getString(R.string.edit_crossing_lap_title, bib == null ? "" : bib,
                                self.racer.name, self.lap)
                        : getString(R.string.edit_time_for, bib == null ? "" : bib, self.racer.name))
                .setView(box)
                .setNegativeButton(R.string.close, null)
                .create();

        // Reads the stored time back rather than tracking it, so the label is
        // whatever the database now holds however it was changed.
        final Runnable refresh = () -> {
            RaceStore.Passing cur = store.passingById(passingId);
            now.setText(cur == null ? "—"
                    : RaceEngine.formatElapsed(Math.max(0, cur.readAtMs - gun), prefs.timingDecimals()));
        };
        refresh.run();

        // The one-tap answer to a photo finish read in the wrong order: move a
        // crossing a tenth or two and the two riders change places. Applied at
        // once, with the sheet left open so it can be tapped again.
        LinearLayout nudges = new LinearLayout(this);
        nudges.setOrientation(LinearLayout.HORIZONTAL);
        nudges.setGravity(Gravity.CENTER);
        for (final long delta : new long[]{-1000, -500, -100, 100, 500, 1000}) {
            android.widget.Button b = new android.widget.Button(this);
            b.setText(String.format(Locale.US, "%+.1f", delta / 1000.0));
            b.setTextSize(13);
            b.setPadding(0, 0, 0, 0);
            LinearLayout.LayoutParams lp =
                    new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
            lp.setMarginEnd(dp(2));
            b.setLayoutParams(lp);
            b.setOnClickListener(v -> {
                RaceStore.Passing cur = store.passingById(passingId);
                if (cur == null) { dlg.dismiss(); render(); return; }
                if (!moveCrossing(passingId, cur.readAtMs + delta, gun)) return;
                refresh.run();
                render();
            });
            nudges.addView(b);
        }
        box.addView(nudges);

        // Swapping two crossings invents no time at all: both are real, only
        // whose they are changes. Offered against the rows either side of this
        // one, and only on the same lap — two riders a lap apart can share a
        // clock without having shared a moment, and swapping those would put
        // one racer's laps out of order.
        for (int n = at - 1; n <= at + 1; n += 2) {
            if (n < 0 || n >= all.size()) continue;
            final Crossing other = all.get(n);
            if (other.lap != self.lap) continue;
            if (other.racer.bib != null && other.racer.bib.equals(bib)) continue; // same racer
            android.widget.Button b = new android.widget.Button(this);
            b.setText(getString(R.string.edit_crossing_swap,
                    RaceEngine.formatElapsed(Math.max(0, other.elapsed), prefs.timingDecimals()),
                    other.racer.bib, other.racer.name));
            b.setAllCaps(false);
            b.setOnClickListener(v -> {
                dlg.dismiss();
                swapCrossings(passingId, other.passingId);
            });
            box.addView(b);
        }

        android.widget.Button exact = new android.widget.Button(this);
        exact.setText(R.string.edit_crossing_exact);
        exact.setAllCaps(false);
        exact.setOnClickListener(v -> { dlg.dismiss(); exactTime(passingId, gun, bib, self.racer.name); });
        box.addView(exact);

        android.widget.Button del = new android.widget.Button(this);
        del.setText(R.string.edit_crossing_delete);
        del.setAllCaps(false);
        del.setOnClickListener(v -> {
            dlg.dismiss();
            new android.app.AlertDialog.Builder(this)
                    .setMessage(R.string.edit_crossing_delete_confirm)
                    .setPositiveButton(R.string.yes, (d, w) -> {
                        deletePassing(passingId);
                        store.markCorrected(p.epc);
                        shownCrossing = null;   // a later read from them is new again
                        render();
                    })
                    .setNegativeButton(R.string.no, null)
                    .show();
        });
        box.addView(del);

        if (bib != null && !bib.isEmpty()) {
            android.widget.Button status = new android.widget.Button(this);
            status.setText(R.string.dns_dnf_dsq);
            status.setAllCaps(false);
            status.setOnClickListener(v -> { dlg.dismiss(); racerStatus(bib); });
            box.addView(status);
        }

        dlg.show();
    }

    /** The wave a bib runs in ("" when it has no wave, or no such racer). */
    private String waveForBib(String bib) {
        if (bib == null || bib.isEmpty()) return "";
        RaceStore.Racer r = store.racerByBib(bib);
        return r == null || r.wave == null ? "" : r.wave;
    }

    /** Move one crossing to a new wall-clock time, refusing one before the gun.
     *  Marked manual by the store, so a time nudged inside the lap gap or the
     *  start-suppression window is still counted. */
    private boolean moveCrossing(long passingId, long atMs, long gun) {
        if (atMs < gun) { tapToast(getString(R.string.edit_crossing_before_gun)); return false; }
        RaceStore.Passing p = store.passingById(passingId);
        if (p == null) return false;
        updatePassing(passingId, atMs);
        store.markCorrected(p.epc);
        // The list is ordered by time, so a corrected crossing moves: follow it
        // to its new place rather than leaving the operator to find it.
        scrollToBib = bibForEpc(p.epc);
        return true;
    }

    /** Exchange two crossings' times: the reader read them in the wrong order,
     *  so each keeps a real time and only whose it is changes. */
    private void swapCrossings(long a, long b) {
        RaceStore.Passing pa = store.passingById(a), pb = store.passingById(b);
        if (pa == null || pb == null) { render(); return; }
        updatePassing(a, pb.readAtMs);
        updatePassing(b, pa.readAtMs);
        store.markCorrected(pa.epc);
        store.markCorrected(pb.epc);
        scrollToBib = bibForEpc(pa.epc);   // follow the racer whose row was tapped
        tapToast(getString(R.string.edit_crossing_swapped));
        render();
    }

    /** Type an exact elapsed for one crossing on the h:mm:ss.t wheels. */
    private void exactTime(final long passingId, final long gun, String bib, String name) {
        RaceStore.Passing p = store.passingById(passingId);
        if (p == null) { render(); return; }
        long tenths = Math.round(Math.max(0, p.readAtMs - gun) / 100.0);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.HORIZONTAL);
        box.setGravity(Gravity.CENTER);
        int pad = dp(12);
        box.setPadding(pad, pad, pad, pad);

        final android.widget.NumberPicker hh = wheel(0, 23, (int) (tenths / 36000), null);
        final android.widget.NumberPicker mm = wheel(0, 59, (int) ((tenths / 600) % 60), i -> String.format(Locale.US, "%02d", i));
        final android.widget.NumberPicker ss = wheel(0, 59, (int) ((tenths / 10) % 60), i -> String.format(Locale.US, "%02d", i));
        final android.widget.NumberPicker tt = wheel(0, 9, (int) (tenths % 10), null);
        box.addView(hh); box.addView(sep(":")); box.addView(mm);
        box.addView(sep(":")); box.addView(ss); box.addView(sep("."));
        box.addView(tt);

        new android.app.AlertDialog.Builder(this)
                .setTitle(getString(R.string.edit_time_for, bib == null ? "" : bib, name))
                .setView(box)
                .setPositiveButton(R.string.enter, (dlg, w) -> {
                    long ms = ((hh.getValue() * 3600L + mm.getValue() * 60L + ss.getValue()) * 1000L)
                            + tt.getValue() * 100L;
                    // An entered elapsed is measured from THIS racer's own wave
                    // gun; using the first wave's would misplace every racer in
                    // a later wave by the stagger between them.
                    if (moveCrossing(passingId, gun + ms, gun)) render();
                })
                .setNegativeButton(R.string.cancel_popup, null)
                .show();
    }

    /** DNS / DNF / DSQ (or back to automatic) for a whole racer. */
    private void racerStatus(final String bib) {
        if (bib == null || bib.isEmpty()) return;
        new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.racer_status)
                .setItems(new String[]{"DNS", "DNF", "DSQ", getString(R.string.status_ok)}, (d, which) -> {
                    String[] st = {"DNS", "DNF", "DSQ", ""};
                    // A declared status overrides the crossings anyway, but the
                    // times are cleared so the racer cannot come back as a
                    // finisher if the status is later lifted by mistake.
                    if (which < 3) clearRacerPassings(bib);
                    store.setRacerStatus(bib, st[which]);
                    prefs.setCrossingsEdited(); // a leader taken out no longer ends the race
                    render();
                })
                .setNegativeButton(R.string.cancel_popup, null)
                .show();
    }

    private void clearRacerPassings(String bib) {
        for (String epc : epcsForBib(bib)) {
            for (RaceStore.Passing p : store.passingsForEpc(epc)) deletePassing(p.id);
            // The website keeps whatever was already uploaded unless it is told
            // otherwise, so an entry cancelled here used to stay published.
            store.markCorrected(epc);
        }
        // Their crossing is gone, so if they come through again it is new and
        // the list should move to it.
        shownCrossing = null;
    }

    /** Parse h:mm:ss.t / mm:ss.t / ss.t into milliseconds. */
    private static long parseElapsed(String text) {
        text = text.trim();
        if (text.isEmpty()) return 0;
        double secs;
        String[] parts = text.split(":");
        try {
            if (parts.length == 3) secs = Integer.parseInt(parts[0]) * 3600 + Integer.parseInt(parts[1]) * 60 + Double.parseDouble(parts[2]);
            else if (parts.length == 2) secs = Integer.parseInt(parts[0]) * 60 + Double.parseDouble(parts[1]);
            else secs = Double.parseDouble(parts[0]);
        } catch (NumberFormatException e) {
            return 0;
        }
        return Math.round(secs * 1000);
    }

    private void raceControl() {
        LinearLayout content = controlSheetHeader(getString(R.string.race_control),
                getString(R.string.race_control_subtitle));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(content);
        final android.app.AlertDialog dlg = new android.app.AlertDialog.Builder(this)
                .setView(scroll)
                .setNegativeButton(R.string.close, null)
                .create();

        // Wave races arm the gun per wave: offer it here, where the operator
        // already is at the gun. Hidden for a mass start (one gun, fired on the
        // Race start screen) and when the race has no named waves.
        if (hasNamedWaves()) {
            content.addView(controlRow(R.drawable.ic_ctrl_gun, 0xFF4F9E27, 0xFF1C3320,
                    R.string.rc_startwave_title, R.string.rc_startwave_sub,
                    () -> { dlg.dismiss(); startWaveSheet(); }));
            content.addView(controlDivider());
        }
        content.addView(controlRow(R.drawable.ic_ctrl_restart, 0xFFE39A2B, 0xFF3A2F18,
                R.string.rc_restart_title, R.string.rc_restart_sub,
                () -> { dlg.dismiss(); restartRace(); }));
        content.addView(controlDivider());
        content.addView(controlRow(R.drawable.ic_ctrl_flag, 0xFF4F9E27, 0xFF1C3320,
                R.string.rc_finish_title, R.string.rc_finish_sub,
                () -> { dlg.dismiss(); finishRace(); }));
        content.addView(controlDivider());
        content.addView(controlRow(R.drawable.ic_ctrl_list, 0xFF3F6FD1, 0xFF182A44,
                R.string.rc_live_title, R.string.rc_live_sub,
                () -> { dlg.dismiss(); startActivity(new Intent(this, LiveResultsActivity.class)); }));
        content.addView(controlDivider());
        content.addView(controlRow(R.drawable.ic_ctrl_bars, 0xFF159C93, 0xFF123230,
                R.string.rc_progress_title, R.string.rc_progress_sub,
                () -> { dlg.dismiss(); showRaceProgress(); }));
        content.addView(controlDivider());
        content.addView(controlRow(R.drawable.ic_ctrl_flag, 0xFFC0555A, 0xFF3A1F22,
                R.string.rc_rollcall_title, R.string.rc_rollcall_sub,
                () -> { dlg.dismiss(); closeRollCall(); }));
        content.addView(controlDivider());
        // Closing the course is not the same as finishing the race: finishing
        // leaves the console for the results, while this stops the reader and
        // stays here, so the operator can still correct times and sort out the
        // last riders with nothing being added underneath them.
        final long closedAt = prefs.courseClosedAt();
        content.addView(controlRow(R.drawable.ic_ctrl_gun, 0xFF8E5BD0, 0xFF2A1F3A,
                closedAt > 0 ? R.string.rc_course_open_title : R.string.rc_course_close_title,
                closedAt > 0 ? getString(R.string.rc_course_open_sub, timeOfDay(closedAt))
                             : getString(R.string.rc_course_close_sub),
                () -> { dlg.dismiss(); toggleCourse(); }));

        dlg.show();
    }

    /** True when the race has at least one real (named) wave — the "" entry is
     *  the mass-start marker, not a wave the operator can gun separately. */
    private boolean hasNamedWaves() {
        for (RaceStore.Wave w : store.waves()) if (!w.name.isEmpty()) return true;
        return false;
    }

    /** Start (or restart) each wave's gun without leaving the timing console.
     *  Mirrors the race console's per-wave rows: tap wave 1 at its gun, then
     *  wave 2 at its own gun a few minutes later — each wave keeps its own
     *  start, so every racer is timed from the gun they actually started on. */
    private void startWaveSheet() {
        LinearLayout content = controlSheetHeader(getString(R.string.rc_startwave_title),
                getString(R.string.rc_startwave_sheet_sub));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(content);
        final android.app.AlertDialog dlg = new android.app.AlertDialog.Builder(this)
                .setView(scroll)
                .setNegativeButton(R.string.close, null)
                .create();

        boolean first = true;
        for (final RaceStore.Wave wave : store.waves()) {
            if (wave.name.isEmpty()) continue; // mass-start marker
            if (!first) content.addView(controlDivider());
            first = false;

            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(22), dp(13), dp(22), dp(13));

            LinearLayout text = new LinearLayout(this);
            text.setOrientation(LinearLayout.VERTICAL);
            text.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
            TextView name = new TextView(this);
            name.setText(wave.name);
            name.setTextSize(16.5f);
            name.setTextColor(getColor(R.color.text_primary));
            name.setTypeface(null, android.graphics.Typeface.BOLD);
            TextView sub = new TextView(this);
            sub.setTextSize(12.5f);
            sub.setTextColor(getColor(R.color.text_muted));
            sub.setPadding(0, dp(2), 0, 0);
            sub.setText(wave.startedAtMs == null
                    ? getString(R.string.not_started_wave)
                    : getString(R.string.wave_started_at, timeOfDay(wave.startedAtMs)));
            text.addView(name);
            text.addView(sub);

            android.widget.Button start = new android.widget.Button(this);
            start.setText(wave.startedAtMs == null
                    ? getString(R.string.start_gun) : getString(R.string.restart_gun));
            start.setOnClickListener(v -> {
                if (wave.startedAtMs != null) {
                    new android.app.AlertDialog.Builder(this)
                            .setMessage(R.string.restart_gun_confirm)
                            .setPositiveButton(android.R.string.ok, (d, w) -> {
                                fireGun(wave.name, true);
                                dlg.dismiss();
                            })
                            .setNegativeButton(android.R.string.cancel, null)
                            .show();
                } else {
                    fireGun(wave.name, false);
                    dlg.dismiss();
                }
            });

            row.addView(text);
            row.addView(start);
            content.addView(row);
        }
        dlg.show();
    }

    /** Record a wave's gun on the phone. The bridge service syncs it up to the
     *  server on its next pass; the race clock picks it up on the next tick.
     *
     *  This is the moment the wave actually leaves, so it is also where the horn
     *  sounds and the announcement plays — including on a restart, which re-arms
     *  the gun to now and therefore sends the wave off now. */
    private void fireGun(String waveName, boolean force) {
        long at = System.currentTimeMillis();
        StartSound.fire(this, prefs, waveClip(waveName));
        store.startWave(waveName, at, force);
        showStartFlash(waveName, at);
        Toast.makeText(this, getString(R.string.wave_gun_recorded, waveName), Toast.LENGTH_LONG).show();
        scheduleRender();
    }

    /** Which spoken clip belongs to this wave: its position in the start list,
     *  not its name, so "wave1", "מקצה א" and any other naming all announce
     *  correctly. A third wave asks for wave_3 whether or not that clip is
     *  installed — drop one in and it speaks, leave it out and the horn fires
     *  alone. Null only for a wave that is not in the start list at all. */
    private String waveClip(String waveName) {
        if (waveName == null || waveName.isEmpty()) return StartSound.RACE_STARTED;
        int i = 1;
        for (RaceStore.Wave w : store.waves()) {
            if (w.name.isEmpty()) continue; // mass-start marker
            if (w.name.equals(waveName)) return StartSound.waveClip(i);
            i++;
        }
        return null;
    }

    private String timeOfDay(long ms) {
        return new java.text.SimpleDateFormat("HH:mm:ss", Locale.US).format(new java.util.Date(ms));
    }

    private View controlRow(int iconRes, int iconColor, int badgeBg,
                            int titleRes, int subRes, Runnable onTap) {
        return controlRow(iconRes, iconColor, badgeBg, titleRes, getString(subRes), onTap);
    }

    /** One styled Race-control row: a rounded, tinted icon badge, a title and a
     *  one-line hint, and a chevron. */
    private View controlRow(int iconRes, int iconColor, int badgeBg,
                            int titleRes, CharSequence sub, Runnable onTap) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(22), dp(13), dp(22), dp(13));
        android.util.TypedValue tv = new android.util.TypedValue();
        getTheme().resolveAttribute(android.R.attr.selectableItemBackground, tv, true);
        row.setBackgroundResource(tv.resourceId);
        row.setClickable(true);

        ImageView badge = new ImageView(this);
        badge.setImageResource(iconRes);
        badge.setColorFilter(iconColor);
        badge.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        int pad = dp(11);
        badge.setPadding(pad, pad, pad, pad);
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(badgeBg);
        bg.setCornerRadius(dp(14));
        badge.setBackground(bg);
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(dp(46), dp(46));
        blp.setMarginEnd(dp(15));
        badge.setLayoutParams(blp);

        LinearLayout text = new LinearLayout(this);
        text.setOrientation(LinearLayout.VERTICAL);
        text.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        TextView t = new TextView(this);
        t.setText(titleRes);
        t.setTextSize(16.5f);
        t.setTextColor(getColor(R.color.text_primary));
        t.setTypeface(null, android.graphics.Typeface.BOLD);
        TextView s = new TextView(this);
        s.setText(sub);
        s.setTextSize(12.5f);
        s.setTextColor(getColor(R.color.text_muted));
        s.setPadding(0, dp(2), 0, 0);
        text.addView(t);
        text.addView(s);

        TextView chev = new TextView(this);
        chev.setText("❯");
        chev.setTextSize(15);
        chev.setTextColor(0x99555555);

        row.addView(badge);
        row.addView(text);
        row.addView(chev);
        row.setOnClickListener(v -> onTap.run());
        return row;
    }

    private View controlDivider() {
        View v = new View(this);
        v.setBackgroundColor(getColor(R.color.divider));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 1);
        lp.setMargins(dp(22 + 46 + 15), 0, 0, 0); // indent past the icon
        v.setLayoutParams(lp);
        return v;
    }

    /** Finish race: riders who completed at least one lap are finalised at their
     *  last crossing with the laps they did (ranked below full-distance
     *  finishers). Only riders who never crossed the line are still "out" — for
     *  those we ask whether to mark them DNS or DNF. Either way (or when nobody
     *  is left out) go to the results. */
    private void finishRace() { finishRace(false); }

    private android.app.AlertDialog closeOffer;

    /**
     * The last rider is in: offer to close the race (the same as Finish race in
     * the race controls). Asked once per race — "not now" keeps the console as
     * it is, and Finish race is still there. Only once someone has finished and
     * nobody is left on course or in a wave not yet gunned.
     */
    private void maybeOfferClose(List<RaceEngine.Result> results) {
        if (prefs.raceFinalized() || (closeOffer != null && closeOffer.isShowing())) return;
        long gun = 0;
        for (RaceStore.Wave w : store.waves())
            if (w.startedAtMs != null && (gun == 0 || w.startedAtMs < gun)) gun = w.startedAtMs;
        if (gun == 0 || prefs.closeOfferedGun() == gun) return;
        boolean someoneFinished = false;
        for (RaceEngine.Result r : results) {
            if ("on_course".equals(r.status) || "not_started".equals(r.status)) return;
            if ("finished".equals(r.status)) someoneFinished = true;
        }
        if (!someoneFinished) return;
        prefs.setCloseOfferedGun(gun);
        closeOffer = new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.all_in_title)
                .setMessage(R.string.all_in_close_q)
                .setPositiveButton(R.string.all_in_close_yes, (d, w) -> finishRace(true))
                .setNegativeButton(R.string.all_in_close_no, null)
                .show();
    }

    /** @param confirmed the operator already said yes (the all-in offer): with
     *  nobody left out there is nothing more to ask. */
    private void finishRace(boolean confirmed) {
        // Preview with laps-down finalisation, so whoever crossed after the winner
        // counts as finished whatever their laps. Everyone else without a finish
        // is asked about by name (FinishCheck).
        //
        // The roll call has to be applied HERE too. Without it this preview
        // disagreed with the screen the operator is looking at: the list had
        // already marked the no-shows DNS, while this call passed 0 for the
        // roll-call window and got them back as "on_course" — so "riders are
        // still out there" was asked about an empty course.
        List<RaceEngine.Result> results = RaceResults.compute(store, prefs, true);
        final List<FinishCheck.Open> open = FinishCheck.open(results);
        // Who the roll call called a no-show. Up to now that verdict was
        // recomputed on every render and never written down, so it reached the
        // results screen but never the start list — and the upload sends only
        // stored statuses, which is why the website never showed these riders
        // as DNS. Finishing the race is when it stops being a guess.
        final List<String> noShows = new ArrayList<>();
        for (RaceEngine.Result r : results) {
            if ("DNS".equals(r.status) && r.bib != null && !r.bib.isEmpty()) noShows.add(r.bib);
        }
        if (open.isEmpty() && confirmed) {
            storeNoShows(noShows);
            finalizeAndGoToResults();
            return;
        }
        if (open.isEmpty()) {
            new android.app.AlertDialog.Builder(this)
                    .setTitle(R.string.rc_finish)
                    .setMessage(R.string.finish_race_confirm)
                    .setPositiveButton(R.string.finish_race_ok,
                            (d, w) -> { storeNoShows(noShows); finalizeAndGoToResults(); })
                    .setNegativeButton(R.string.cancel_popup, null)
                    .show();
            return;
        }
        FinishCheck.ask(this, open, statuses -> {
            for (java.util.Map.Entry<String, String> e : statuses.entrySet()) store.setRacerStatus(e.getKey(), e.getValue());
            storeNoShows(noShows);
            finalizeAndGoToResults();
        });
    }

    /** Write the roll call's DNS into the start list, so it survives the race
     *  and is uploaded with every other declared status. Only ever applied to a
     *  racer the engine already reports as DNS, and a racer who was declared
     *  DNS by hand is simply written the same value again. */
    private void storeNoShows(List<String> bibs) {
        for (String bib : bibs) store.setRacerStatus(bib, "DNS");
    }

    /** Commit the finish: persist laps-down finalisation so the results screen
     *  and the upload treat partial-lap riders as finished, then show results. */
    private void finalizeAndGoToResults() {
        prefs.setRaceFinalized(true);
        pushRaceEnded(); // the race leaves the website's live page
        goToResults();
    }

    private void goToResults() {
        stopReader(); // race over: stop capturing
        startActivity(new Intent(this, ViewResultsActivity.class));
    }

    /** Close the start-line roll call now: racers not yet read since the gun are
     *  marked DNS immediately (a later read still clears them). */
    private void closeRollCall() {
        prefs.setRollCallClosedAt(System.currentTimeMillis());
        scheduleRender();
        tapToast(getString(R.string.rollcall_closed));
    }

    /**
     * Close the course, or reopen it.
     *
     * Closed, the reader records nothing: a rider who gave the laps they were
     * going to give and then stands by the antenna is read for as long as they
     * stand there, and under the leader rule the first of those reads is scored
     * as another lap — a 2-lap ride published as 3, timed at the moment they
     * were standing at the mat. There was no way to stop that short of finishing
     * the race, which leaves the console altogether.
     *
     * Reopening asks nothing: it only puts timing back.
     */
    private void toggleCourse() {
        if (prefs.courseClosedAt() > 0) {
            prefs.setCourseClosedAt(0);
            scheduleRender();
            tapToast(getString(R.string.course_reopened));
            return;
        }
        // Anyone not finished can no longer be timed, so say how many that is
        // before doing it — pressed by mistake mid-race, this costs real times.
        int out = 0;
        for (RaceEngine.Result r : RaceResults.compute(store, prefs, false)) {
            if ("on_course".equals(r.status) || "not_started".equals(r.status)) out++;
        }
        final int stillOut = out;
        new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.rc_course_close_title)
                .setMessage(stillOut == 0
                        ? getString(R.string.close_course_confirm_empty)
                        : getString(R.string.close_course_confirm_out, stillOut))
                .setPositiveButton(R.string.close_course_ok, (d, w) -> {
                    prefs.setCourseClosedAt(System.currentTimeMillis());
                    scheduleRender();
                    tapToast(getString(R.string.course_closed));
                })
                .setNegativeButton(R.string.cancel_popup, null)
                .show();
    }

    /** Restart (false start): keep or discard recorded times, un-gun the race
     *  and return to Race Start so the organizer can start it again. */
    private void restartRace() {
        LinearLayout content = controlSheetHeader(getString(R.string.rc_restart_title),
                getString(R.string.restart_results_prompt));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(content);
        final android.app.AlertDialog dlg = new android.app.AlertDialog.Builder(this)
                .setView(scroll)
                .setNegativeButton(R.string.cancel_popup, null)
                .create();

        // clearReads mirrors Discard: the uploaded reads go too, not just the
        // local ones. Either way the server has to be told the race was
        // un-started, or the web keeps showing it live off the old gun times.
        final java.util.function.Consumer<Boolean> restart = (clearReads) -> {
            pushRaceReset(clearReads);
            store.clearPending();
            store.clearGunTimes();                 // un-start every wave
            // Remember WHEN we un-started, so the next start-list sync doesn't
            // pull the old gun times back down and re-run the wave clocks.
            prefs.setGunsClearedAt(System.currentTimeMillis());
            prefs.setRaceFinalized(false);
            prefs.setPublishedAt(0);               // the new run's results are not on the website
            prefs.setRollCallClosedAt(0);          // fresh race: roll call re-opens
            prefs.setCourseClosedAt(0);            // fresh race: the course is open
            prefs.setCameraAnswered("");           // ask "is the camera recording?" again
            WinnerCall.reset();                    // and call the winner again
            shownCrossing = null;                  // the next crossing is new again
            // keep the reader (and its WiFi) connected through the restart;
            // clearing the gun re-arms the per-racer beeps. The console itself
            // shows Start race again once no gun is set.
            scheduleRender();
        };

        content.addView(controlRow(R.drawable.ic_ctrl_save, 0xFF4F9E27, 0xFF1C3320,
                R.string.restart_save, R.string.restart_save_sub,
                () -> { dlg.dismiss(); restart.accept(false); }));         // keep times
        content.addView(controlDivider());
        content.addView(controlRow(R.drawable.ic_ctrl_trash, 0xFFC0392B, 0xFFF7DDD9,
                R.string.restart_discard, R.string.restart_discard_sub,
                () -> { dlg.dismiss(); store.clearPassings(); restart.accept(true); })); // discard times

        dlg.show();
    }

    /** Tell the server the race was restarted. Off the UI thread, and a failure
     *  is reported rather than swallowed: if this does not land, the web keeps
     *  showing the race live off gun times the phone has already forgotten. */
    /** Best effort, off the UI thread: posting results says it again, so a
     *  failure here only leaves the race on the live page until then. */
    private void pushRaceEnded() {
        final Prefs p = prefs;
        if (p.readerToken().isEmpty()) return; // not linked to a web race
        new Thread(() -> {
            try {
                new com.velogrip.rfid.net.Uploader(p.serverUrl(), p.readerToken()).endRace();
            } catch (Exception ignored) { }
        }).start();
    }

    private void pushRaceReset(boolean clearReads) {
        final Prefs p = prefs;
        new Thread(() -> {
            String error = null;
            try {
                new com.velogrip.rfid.net.Uploader(p.serverUrl(), p.readerToken()).resetRace(clearReads);
            } catch (Exception e) {
                error = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            }
            final String failed = error;
            if (failed != null) {
                runOnUiThread(() -> Toast.makeText(this,
                        getString(R.string.reset_not_synced, failed), Toast.LENGTH_LONG).show());
            }
        }).start();
    }

    /** Header block (bold title + one-line subtitle) shared by the styled
     *  Race-control sheets. */
    private LinearLayout controlSheetHeader(String title, String subtitle) {
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setBackgroundColor(getColor(R.color.surface)); // a cohesive dark (or light) sheet
        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.VERTICAL);
        head.setPadding(dp(22), dp(18), dp(22), dp(10));
        TextView t = new TextView(this);
        t.setText(title);
        t.setTextSize(21);
        t.setTextColor(getColor(R.color.text_primary));
        t.setTypeface(null, android.graphics.Typeface.BOLD);
        TextView s = new TextView(this);
        s.setText(subtitle);
        s.setTextSize(13);
        s.setTextColor(getColor(R.color.text_muted));
        s.setPadding(0, dp(2), 0, 0);
        head.addView(t);
        head.addView(s);
        content.addView(head);
        return content;
    }

    /** The five riders leading right now: most laps, then whoever completed
     *  that lap first (a finisher's time is their last lap). Follows the wave
     *  chip like the finish list does. Refresh re-reads it in place. */
    private void showLeaders() {
        List<RaceEngine.Result> results = RaceResults.compute(store, prefs, prefs.raceFinalized());
        List<RaceEngine.Result> racing = new java.util.ArrayList<>();
        for (RaceEngine.Result r : results) {
            if (multiWave && waveFilter != null && !waveFilter.equals(r.wave)) continue;
            if (r.laps <= 0) continue;
            if (!"finished".equals(r.status) && !"on_course".equals(r.status)) continue;
            racing.add(r);
        }
        java.util.Collections.sort(racing, (a, b) -> a.laps != b.laps
                ? Integer.compare(b.laps, a.laps)
                : Long.compare(lastCrossing(a), lastCrossing(b)));
        StringBuilder sb = new StringBuilder();
        RaceEngine.Result lead = racing.isEmpty() ? null : racing.get(0);
        int dec = prefs.timingDecimals();
        for (int i = 0; i < Math.min(5, racing.size()); i++) {
            RaceEngine.Result r = racing.get(i);
            if (sb.length() > 0) sb.append("\n\n");
            sb.append(i + 1).append(".  #").append(r.bib == null ? "" : r.bib)
                    .append("  ").append(r.name == null ? "" : r.name).append('\n')
                    .append("     ")
                    .append("finished".equals(r.status) ? getString(R.string.leaders_finished)
                            : getString(R.string.leaders_lap, r.laps))
                    .append(" · ").append(RaceEngine.formatElapsed(lastCrossing(r), dec));
            if (r != lead && r.laps == lead.laps && lastCrossing(r) > lastCrossing(lead)) {
                sb.append(" · +").append(RaceEngine.formatElapsed(lastCrossing(r) - lastCrossing(lead), dec));
            }
        }
        String title = getString(R.string.leaders_title)
                + (multiWave && waveFilter != null ? " · " + waveFilter : "");
        new android.app.AlertDialog.Builder(this)
                .setTitle(title)
                .setMessage(sb.length() == 0 ? getString(R.string.leaders_none) : sb.toString())
                .setNeutralButton(R.string.leaders_refresh, (d, w) -> showLeaders())
                .setPositiveButton(android.R.string.ok, null)
                .show();
    }

    /** Elapsed at a racer's latest counted crossing (their time, once finished). */
    private static long lastCrossing(RaceEngine.Result r) {
        if ("finished".equals(r.status) && r.elapsedMs > 0) return r.elapsedMs;
        return r.lapElapsed.length > 0 ? r.lapElapsed[r.lapElapsed.length - 1] : Long.MAX_VALUE;
    }

    private void showRaceProgress() {
        List<RaceEngine.Result> results = RaceResults.compute(store, prefs, prefs.raceFinalized());
        int finished = 0, onCourse = 0, notStarted = 0, dns = 0;
        long lastElapsed = 0;
        for (RaceEngine.Result r : results) {
            switch (r.status) {
                case "finished": finished++; lastElapsed = Math.max(lastElapsed, r.elapsedMs); break;
                case "on_course": onCourse++; break;
                case "not_started": notStarted++; break;
                default: dns++;
            }
        }
        int noBib = 0;
        for (RaceStore.Pending p : store.pendingEntries()) if (p.hasTime() && !p.hasRacer()) noBib++;
        String body = getString(R.string.race_progress_body,
                store.racerCount(), finished, onCourse, notStarted, dns, noBib,
                RaceEngine.formatElapsed(lastElapsed, prefs.timingDecimals()));
        new android.app.AlertDialog.Builder(this)
                .setTitle(R.string.rc_progress)
                .setMessage(body)
                .setPositiveButton(android.R.string.ok, null)
                .show();
    }

    private static String bibKey(String bib, String epc) {
        return bib == null || bib.isEmpty() ? "e:" + epc : "b:" + bib;
    }

    private static long bibNum(String bib) {
        try { return Long.parseLong(bib.replaceAll("[^0-9]", "")); }
        catch (NumberFormatException e) { return Long.MAX_VALUE; }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onResume() {
        super.onResume();
        render();
        handler.post(ticker);
        handler.postDelayed(onCourseTick, 3000);
        registerReceiver(bridgeReceiver, new android.content.IntentFilter(BridgeService.ACTION_STATUS));
        // Timing was stopped from the notification while this race is still on:
        // back on the console means reading again.
        if (!BridgeService.active && !prefs.raceFinalized()) startReader();
    }

    @Override
    protected void onPause() {
        super.onPause();
        handler.removeCallbacks(ticker);
        stopLiveBadge(); // no animating a hidden screen; the next render restarts it
        handler.removeCallbacks(onCourseTick);
        handler.removeCallbacks(renderTask); // onResume re-renders fresh anyway
        handler.removeCallbacks(rollCallTick);
        unregisterReceiver(bridgeReceiver);
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        store.close();
    }
}
