package com.velogrip.rfid;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.Network;
import android.os.IBinder;
import android.os.PowerManager;

import com.velogrip.rfid.db.RaceStore;
import com.velogrip.rfid.net.Uploader;
import com.velogrip.rfid.protocol.AsciiLineParser;
import com.velogrip.rfid.protocol.LlrpEngine;
import com.velogrip.rfid.protocol.TagParser;
import com.velogrip.rfid.protocol.UhfFrameParser;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Foreground service that bridges the RFID reader to the scoring platform:
 *
 *   [RFID reader] --TCP over reader WiFi/Ethernet--> [this service] --HTTPS--> [server]
 *
 * When a WiFi SSID is configured (Android 10+), the operator's explicit
 * Connect in Settings ({@link ReaderWifi}) requests that network and binds
 * only the reader socket to it. A wired Ethernet adapter needs no such
 * configuration, so {@link ReaderEthernet} holds it automatically. Either way
 * the phone keeps cellular/WiFi for uploads while talking to the reader's
 * router on a network that may have no internet access of its own.
 */
public class BridgeService extends Service {

    public static final String ACTION_START = "com.velogrip.rfid.START";
    public static final String ACTION_STOP = "com.velogrip.rfid.STOP";
    public static final String ACTION_STATUS = "com.velogrip.rfid.STATUS";
    public static final String ACTION_TEST = "com.velogrip.rfid.TEST"; // arm a one-shot reader test

    public static final String EXTRA_RUNNING = "running";
    public static final String EXTRA_READER_CONNECTED = "readerConnected";
    public static final String EXTRA_READER_CLOCK = "readerClock";
    public static final String EXTRA_WIFI_STATE = "wifiState";
    public static final String EXTRA_PENDING = "pending";
    public static final String EXTRA_UPLOADED = "uploaded";
    public static final String EXTRA_ONLINE = "online";
    // Manual checkpoint: upload the marshal's tapped passes without opening the
    // RFID reader socket (no reader hardware at this checkpoint).
    public static final String EXTRA_MANUAL_ONLY = "manualOnly";
    public static final String EXTRA_CHECKPOINT = "checkpoint"; // stamp+upload reads in server time
    public static final String EXTRA_LAST_EPC = "lastEpc";
    /** False when this broadcast carries nothing the results depend on — a read
     *  that was not stored. Absent means true, so every other broadcast keeps
     *  redrawing as before. A racer who has given all their laps and stands by
     *  the gate is read for as long as they stand there, and each of those
     *  reads used to rebuild the whole finish list for no change at all. */
    public static final String EXTRA_STORE_CHANGED = "storeChanged";
    public static final String EXTRA_TEST_EPC = "testEpc"; // a tag seen during a reader test
    public static final String EXTRA_LOG = "log";

    // "_v2": a fresh channel id so setShowBadge(false) actually applies —
    // Android caches a channel's settings once it's been created.
    private static final String CHANNEL_ID = "bridge_v2";
    private static final int NOTIFICATION_ID = 1;
    private static final int UPLOAD_INTERVAL_MS = 3000;
    private static final int BATCH_SIZE = 200;

    private final AtomicBoolean running = new AtomicBoolean(false);
    /** True while timing owns the reader, readable without a broadcast: screens
     *  that probe the reader (Chip timing / Reader) must not connect then, or
     *  they take the reader's single client slot from the race and it answers
     *  the race with "Connection reset". */
    static volatile boolean active;
    /** Reads each timed rider's bib out loud (null when switched off). */
    private volatile BibVoice voice;
    private final AtomicBoolean readerConnected = new AtomicBoolean(false);
    // Whether the last server sync attempt succeeded — drives the on-screen
    // "offline / N buffered" indicator. Starts true (optimistic).
    private final AtomicBoolean online = new AtomicBoolean(true);
    private final AtomicBoolean testMode = new AtomicBoolean(false); // one-shot reader test
    private boolean manualOnly = false;
    private boolean checkpoint = false; // reads are stamped + uploaded in server time
    private final AtomicLong uploadedTotal = new AtomicLong(0);
    private final Map<String, Long> lastSeen = new HashMap<>();
    private volatile java.util.Set<String> registeredEpcs = java.util.Collections.emptySet();
    // Chips seen that match no racer. Reported so the organizer can bind one
    // from the bot by waving it at the mat, instead of typing 24 hex characters.
    // Bounded, because a neighbouring event's chips could otherwise fill it.
    private final java.util.Set<String> unknownSeen = new java.util.LinkedHashSet<>();
    private volatile java.util.Map<String, String> epcRacer = java.util.Collections.emptyMap();
    private volatile java.util.Map<String, String> epcWave = java.util.Collections.emptyMap();
    private volatile java.util.Map<String, String> epcDistance = java.util.Collections.emptyMap();
    /** Chips of women riders: their number is read in the women's voice. */
    private volatile java.util.Set<String> epcFemale = java.util.Collections.emptySet();
    private volatile java.util.Map<String, Integer> lapCaps = java.util.Collections.emptyMap();
    // epc -> how many CROSSINGS it has produced, and when the last one was.
    // Distinct from lastSeen, which is the hardware dedupe and ticks even when
    // the read is skipped.
    private final java.util.Map<String, Crossings> crossingsByEpc = new java.util.HashMap<>();

    /** A chip's recorded crossings so far: how many, and when the last one was. */
    private static final class Crossings {
        int count;
        long last;
    }
    /**
     * When the leader finished the full distance, under the XCO leader rule
     * (0 = not yet, or the rule is off).
     *
     * From that instant the race is over: every other rider finishes the lap
     * they are on and nothing after it counts — which is exactly what
     * RaceEngine does when it scores them. The recording side did not know it,
     * so a rider the leader rule had already finished on 2 of 4 laps was never
     * "done" by the cap test below, and every read from their chip went on
     * being stored, uploaded and redrawn.
     */
    /** Leader rule (XCO), per distance: when that distance's leader finished.
     *  Each distance is closed by its own leader (RaceEngine keys it the same). */
    private final java.util.Map<String, Long> leaderDoneAt = new java.util.concurrent.ConcurrentHashMap<>();

    private static String distKey(String distance) { return distance == null ? "" : distance.trim(); }
    private long leaderDoneFor(String epc) {
        Long at = leaderDoneAt.get(distKey(epcDistance.get(epc)));
        return at == null ? 0 : at;
    }
    /** The edit stamp the lap tally was last valid for; see handleReads. */
    private long lastCrossingEdit = -1; // so the first batch after a restart looks too
    private final java.util.Set<String> beepedRacers = new java.util.HashSet<>(); // reader thread only
    private long registeredAt = 0;
    private android.media.ToneGenerator tone;
    private int toneVolume = -1; // volume the cached ToneGenerator was built with
    private int toneStream = -1; // ...and the stream: a Bluetooth speaker came or went

    private Prefs prefs;
    private RaceStore store;
    private Thread readerThread;
    private Thread uploadThread;
    private PowerManager.WakeLock wakeLock;
    private volatile Socket readerSocket;

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = new Prefs(this);
        store = new RaceStore(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            stopBridge();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_TEST.equals(action)) {
            testMode.set(true); // next tag read is reported as a test, not recorded
            return START_STICKY;
        }
        manualOnly = intent != null && intent.getBooleanExtra(EXTRA_MANUAL_ONLY, false);
        checkpoint = intent != null && intent.getBooleanExtra(EXTRA_CHECKPOINT, false);
        startBridge();
        return START_STICKY;
    }

    private void startBridge() {
        if (!running.compareAndSet(false, true)) return;
        active = true;
        startForeground(NOTIFICATION_ID, buildNotification(getString(R.string.notif_starting)));
        LoudBeep.boost(this); // rider beeps at full volume while timing runs
        if (prefs.speakBib()) voice = new BibVoice(this); // bib numbers read out loud

        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "velogrip:bridge");
        wakeLock.acquire();
        // Reader WiFi is (re)connected from the foreground console on each race
        // start (RaceTimingActivity.startReader) — more reliable than from a
        // background service — and the reader socket binds to it here. Ethernet
        // needs no such per-race setup: hold it automatically the whole time
        // the bridge runs, so a wired adapter (if any) just works.
        // A manual checkpoint has no RFID reader — skip the reader socket/loop and
        // just run the uploader for the marshal's tapped passes.
        if (!manualOnly) {
            ReaderEthernet.start(this);
            readerThread = new Thread(this::readerLoop, "reader");
            readerThread.start();
        }
        uploadThread = new Thread(this::uploadLoop, "uploader");
        uploadThread.start();
        broadcastStatus(getString(R.string.log_started));
    }

    private void stopBridge() {
        if (!running.compareAndSet(true, false)) return;
        active = false;
        closeSocket();
        if (readerThread != null) readerThread.interrupt();
        if (uploadThread != null) uploadThread.interrupt();
        ReaderEthernet.stop(this);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (tone != null) { tone.release(); tone = null; }
        LoudBeep.restore(this); // the tablet's own alarm volume back
        if (voice != null) { voice.shutdown(); voice = null; }
        readerConnected.set(false);
        broadcastStatus(getString(R.string.log_stopped));
        stopForeground(true);
    }

    // ---- Reader connection loop ----

    private void readerLoop() {
        if (Prefs.PROTOCOL_DEMO.equals(prefs.protocol())) {
            demoLoop();
            return;
        }
        int backoffMs = 1000;
        while (running.get()) {
            try {
                connectAndRead();   // binds to reader WiFi/Ethernet if held, else default network
                closeSocket();      // the session is over: let the reader know
                backoffMs = 1000;
            } catch (InterruptedException e) {
                closeSocket();
                return;
            } catch (Exception e) {
                // Close the failed session BEFORE trying again. It used to be
                // left open, and the next attempt opened a second socket while
                // the reader still counted the first as its connected client —
                // so a reader that takes one client refused every retry ("the
                // reader refused this tablet") until it was restarted.
                closeSocket();
                readerConnected.set(false);
                String why = shortMessage(e);
                // The reader answered and then hung up: it takes one client at a
                // time, and the usual cause is another app or tablet already
                // connected to it — with two VeloGrip apps installed side by
                // side, the other one with its timing still open.
                LlrpEngine last = currentLlrp;
                int st = last == null ? -1 : last.connectionStatus;
                if (st == 1) {
                    // The reader is set up to connect OUT to some computer
                    // (reader-initiated LLRP) and that link holds its slot.
                    why = getString(R.string.reader_refused_reader_initiated) + " [LLRP 1]";
                } else if (st == 2) {
                    // The reader said so itself: another client is connected.
                    why = getString(R.string.reader_refused_other_client) + " [LLRP 2]";
                } else if (readerBusy(e)) {
                    why = why + "\n" + getString(R.string.reader_busy_hint);
                } else if (st < 0 && ReaderNet.vpnOn(this)) {
                    // Never got as far as the reader, with a VPN in the way.
                    why = getString(R.string.reader_vpn_on) + " [" + why + "]";
                }
                broadcastStatus(getString(R.string.log_reader_error, why));
                try {
                    Thread.sleep(backoffMs);
                } catch (InterruptedException ie) {
                    return;
                }
                backoffMs = Math.min(backoffMs * 2, 15_000);
            }
        }
    }

    /**
     * The reader↔device clock mapping, kept across reconnects on purpose.
     *
     * A fresh one starts out untrusted and stamps reads with their arrival time
     * until the reader's clock has proved itself, which takes a few seconds of
     * traffic. Since a new LlrpEngine is built on every reconnect, a backlog
     * arriving the instant the link returns would land in exactly that window
     * and be stamped at the reconnect — the very thing the mapping exists to
     * prevent. Carrying it over means the offset learned before the outage is
     * still there when the backlog arrives. A reader that rebooted in the
     * meantime has its clock back near zero, which the mapping's own backstop
     * rejects, so it simply falls back to arrival times.
     */
    private final LlrpEngine.ReaderClock readerClock = new LlrpEngine.ReaderClock();

    /** How often a buffered reader is asked to hand over what it has. */
    private static final long BUFFERED_POLL_MS = 250;

    /** Silent this long and the operator is told the reader is down. */
    private static final long SILENT_WARN_MS = LlrpEngine.KEEPALIVE_MS * 3L;
    /** Silent this long and the connection is written off and rebuilt. */
    private static final long SILENT_DROP_MS = 60_000L;

    /** The LLRP session being read, so a failure can say whether the reader
     *  turned us away because another client already holds it. */
    private volatile LlrpEngine currentLlrp;

    private void connectAndRead() throws Exception {
        boolean isLlrp = Prefs.PROTOCOL_LLRP.equals(prefs.protocol());
        // Buffered: the reader accumulates reads and we poll for them, so a
        // read taken while the link was down still arrives once it is back.
        final boolean buffered = isLlrp && prefs.readerBuffered();
        LlrpEngine llrp = isLlrp ? new LlrpEngine(buffered, readerClock) : null;
        currentLlrp = llrp;
        TagParser parser = isLlrp ? llrp
                : Prefs.PROTOCOL_UHF.equals(prefs.protocol()) ? new UhfFrameParser()
                : new AsciiLineParser();

        // Prefer an explicit reader-WiFi hold (operator-configured in Settings),
        // then a held Ethernet adapter (automatic, no setup needed); only fall
        // back to the ambiguous "default network" when neither is held — e.g.
        // the tablet is already sitting on the reader's WiFi as its only network.
        Network network = ReaderNet.pickForHost(this, prefs.readerHost());
        Socket socket;
        try {
            socket = network != null ? network.getSocketFactory().createSocket() : new Socket();
        } catch (Exception bindFailed) {
            // The chosen network died between picking it and using it. Rather
            // than spend the whole race retrying a handle that will never bind
            // again, take the default route: on a tablet whose cable has just
            // come back that is usually the one that works.
            socket = new Socket();
        }
        readerSocket = socket;
        socket.connect(new InetSocketAddress(prefs.readerHost(), prefs.readerPort()), 8000);
        // Polling only gets its turn between reads, so the blocking read has to
        // be shorter than the poll interval or the poll schedule slips to it.
        socket.setSoTimeout(buffered ? 200 : 2000);
        socket.setKeepAlive(true); // TCP-level belt and braces; slow, but free
        readerConnected.set(true);
        broadcastStatus(getString(R.string.log_reader_connected,
                prefs.readerHost() + ":" + prefs.readerPort()));

        InputStream in = socket.getInputStream();
        OutputStream out = socket.getOutputStream();

        if (isLlrp) {
            // LLRP handshake: clear old ROSpecs, install ours, start inventory.
            out.write(llrp.onConnect());
            out.flush();
        } else {
            byte[] onConnect = hexToBytes(prefs.onConnectHex());
            if (onConnect.length > 0) {
                out.write(onConnect);
                out.flush();
            }
        }
        byte[] poll = isLlrp
                ? (buffered ? llrp.getReport() : new byte[0])
                : hexToBytes(prefs.pollHex());
        long pollEveryMs = buffered ? BUFFERED_POLL_MS : prefs.pollIntervalMs();
        long lastPoll = 0;
        long lastByteAt = System.currentTimeMillis();

        byte[] buf = new byte[4096];
        while (running.get() && !socket.isClosed()) {
            if (poll.length > 0 && System.currentTimeMillis() - lastPoll >= pollEveryMs) {
                out.write(poll);
                out.flush();
                lastPoll = System.currentTimeMillis();
            }
            int n;
            try {
                n = in.read(buf);
            } catch (java.net.SocketTimeoutException timeout) {
                // A yanked cable sends no FIN, so read() just keeps timing out
                // and the link looks alive forever. Once the reader has proved
                // it sends keepalives we can call silence what it is — and
                // only then, so a reader that ignores the config (or an idle
                // stretch with no chips crossing) is never judged at all.
                if (!isLlrp || !llrp.keepaliveSeen()) continue;
                long silentFor = System.currentTimeMillis() - lastByteAt;
                // Warning and giving up are deliberately NOT the same moment.
                // While the cable is out the reader keeps timing tags and piling
                // the reports into its socket; TCP retransmits, so plugging back
                // in delivers that backlog — with the reader's own timestamps,
                // so those racers get the time they actually crossed. Closing
                // the socket is what throws that away for good. So say the
                // reader is down early, where the operator can act on it, and
                // only reconnect once the link has had a fair chance to heal.
                if (silentFor > SILENT_DROP_MS) {
                    throw new java.io.IOException("reader stopped answering");
                }
                if (silentFor > SILENT_WARN_MS && readerConnected.compareAndSet(true, false)) {
                    broadcastStatus(null);
                }
                continue; // idle: loop to honor poll schedule and running flag
            }
            lastByteAt = System.currentTimeMillis();
            if (n > 0 && readerConnected.compareAndSet(false, true)) {
                // It healed on its own, without a reconnect — so whatever the
                // reader buffered is arriving now rather than being discarded.
                broadcastStatus(getString(R.string.log_reader_connected,
                        prefs.readerHost() + ":" + prefs.readerPort()));
            }
            if (n < 0) throw new java.io.EOFException("reader closed the connection");
            if (n > 0) {
                handleReads(parser.feed(buf, n));
                if (isLlrp) {
                    byte[] pending = llrp.takeOutbound(); // keepalive ACKs
                    if (pending.length > 0) {
                        out.write(pending);
                        out.flush();
                    }
                }
            }
        }
        // Fell out without throwing (stopped, or the socket was closed under
        // us): the status strip must not go on claiming a live reader.
        readerConnected.set(false);
    }

    private void demoLoop() {
        // Demo mode: emits fake tag reads so the whole pipeline (queue, upload,
        // live web view) can be tested before the reader hardware is on site.
        readerConnected.set(true);
        broadcastStatus(getString(R.string.log_demo));
        String[] epcs = {"E280116060000201DEMO0001", "E280116060000201DEMO0002",
                "E280116060000201DEMO0003"};
        Random random = new Random();
        TagParser parser = new AsciiLineParser();
        while (running.get()) {
            try {
                Thread.sleep(1500 + random.nextInt(2000));
            } catch (InterruptedException e) {
                return;
            }
            String line = epcs[random.nextInt(epcs.length)] + ",-" + (40 + random.nextInt(40)) + "\n";
            byte[] bytes = line.getBytes();
            handleReads(parser.feed(bytes, bytes.length));
        }
    }

    /**
     * When each distance's leader finished, from the scored results — so a
     * leader marked by hand ends the race like one the reader saw. It used to
     * be picked up from chip crossings alone: a winner who had lost their chip
     * ended nothing here, and until the next rider did the full distance a
     * rider who was done went on being recorded and beeped at.
     */
    private void armLeaderRule() {
        java.util.Map<String, Long> done = new java.util.HashMap<>();
        if (prefs.leaderEndsRaceActive()) {
            java.util.Map<String, Long> guns = new java.util.HashMap<>();
            for (RaceStore.Wave w : store.waves()) if (w.startedAtMs != null) guns.put(w.name, w.startedAtMs);
            for (RaceEngine.Result r : RaceResults.compute(store, prefs, false)) {
                Long gun = guns.get(r.wave);
                if (gun == null || !"finished".equals(r.status) || r.lapTarget <= 0 || r.laps < r.lapTarget) continue;
                done.merge(distKey(r.distance), gun + r.elapsedMs, Math::min);
            }
        }
        leaderDoneAt.clear();
        leaderDoneAt.putAll(done);
    }

    /** The last number handed to the voice, and whether as a finish; for the tests. */
    volatile String lastSaid;

    /** Package-private for the tests. */
    void handleReads(List<TagRead> reads) {
        // Reader test: report the first tag seen (any tag, on the start list or not)
        // and record nothing — the marshal is just verifying the reader reads.
        if (testMode.get() && !reads.isEmpty()) {
            testMode.set(false);
            TagRead t = reads.get(0);
            Intent status = statusIntent(null);
            status.putExtra(EXTRA_TEST_EPC, t.epc
                    + (t.rssi != null ? String.format(Locale.US, " (%.0f dBm)", t.rssi) : ""));
            sendBroadcast(status);
            beep();
            return;
        }
        // Reads now carry the time the READER saw the tag, so a batch is not
        // necessarily in order once a backlog flushes. Sort it: the duplicate
        // and lap-gap tests below both walk forward from the last crossing.
        if (reads.size() > 1) {
            reads = new java.util.ArrayList<>(reads);
            java.util.Collections.sort(reads, new java.util.Comparator<TagRead>() {
                @Override public int compare(TagRead a, TagRead b) {
                    return Long.compare(a.readAtMs, b.readAtMs);
                }
            });
        }
        int window = prefs.dedupeWindowMs();
        // Fresh gun check per batch (not the 5 s roster cache) so recording
        // starts the instant the race does; while there's no gun (setup / after
        // a restart) the per-racer beeps are re-armed.
        boolean started = raceHasGun();
        prefs.setRaceLive(started && !prefs.raceFinalized());
        // No gun anywhere means setup or a restart: forget what we have stored,
        // so a re-gunned race records its crossings from scratch.
        if (!started) { beepedRacers.clear(); crossingsByEpc.clear(); leaderDoneAt.clear(); WinnerCall.reset(); }
        // A screen changed the recorded crossings — a time corrected, two
        // swapped, an entry cancelled, a finish tapped in by hand. The tally
        // below is held in memory and knows none of that, so it would go on
        // counting a race the database no longer has: a deleted crossing left
        // the count one too high and could retire a chip that still had a lap
        // to give (its next pass was dropped outright and never read again),
        // and a moved crossing left the lap-gap window measured against a time
        // that is gone. Drop it and let each chip re-read its own tally from
        // the store on its next pass.
        long edited = prefs.crossingsEditedAt();
        if (edited != lastCrossingEdit) {
            lastCrossingEdit = edited;
            crossingsByEpc.clear();
            armLeaderRule();
        }
        // The operator closed the course from Race control: the race is over and
        // no chip is timing any more. Read fresh each batch so closing (or
        // reopening) takes effect on the next read, not on the next race.
        final boolean courseClosed = prefs.courseClosedAt() > 0;
        // Gun time per wave, read fresh for each batch: a cached copy would keep
        // rejecting a wave's racers for seconds after its gun, losing the very
        // first crossings. Cheap — one query per batch, not per read.
        final java.util.Map<String, Long> gunByWave = new java.util.HashMap<>();
        for (RaceStore.Wave w : store.waves()) gunByWave.put(w.name, w.startedAtMs);
        for (TagRead read : reads) {
            if (!registered(read.epc)) {
                // Not a racer, so it is not a time — but it may well be the chip an
                // operator is binding with /chip right now. Remembered for the
                // upload loop to report; see unknownSeen.
                synchronized (unknownSeen) {
                    if (unknownSeen.size() < 200) unknownSeen.add(read.epc);
                }
                continue;                                    // ignore tags not on the start list
            }
            // Course closed: this racer's race is over, whatever laps they gave.
            // Dropped here and not merely left unstored, so nothing in the system
            // sees the read — no store row, no upload, no status broadcast and so
            // no redraw of the finish list. Deliberately AFTER the start-list
            // test above, so a chip belonging to nobody is still reported for
            // binding (/chip by waving a tag at the mat keeps working).
            if (courseClosed) continue;
            Long prev = lastSeen.get(read.epc);
            // Against the read's own time, not the batch's. A burst that flushes
            // after an outage spans real seconds; measuring it against a single
            // "now" would collapse a racer's two genuine crossings into one.
            if (prev != null && Math.abs(read.readAtMs - prev) < window) continue;
            lastSeen.put(read.epc, read.readAtMs);
            // Before the gun there is nothing to time against: the engine drops
            // reads earlier than the start, and the start-line roll call only
            // counts reads since the gun. Storing them just fills the device and
            // the upload queue with setup noise — chips lying near the antenna
            // add a row every dedupe window. The read is still reported below,
            // so antenna placement can be checked before the start.
            // A checkpoint keeps recording: it may not have synced the gun time
            // yet, and its passes are real mid-race splits.
            // Per WAVE, not per race: with a stagger, wave 2 is still standing
            // around the start/finish while wave 1 races, and their chips read
            // constantly. Those reads can never be crossings — their wave has no
            // gun to measure from — so recording them only inflates the queue.
            String wave = epcWave.get(read.epc);
            Long waveGun = gunByWave.get(wave == null ? "" : wave);
            boolean racerStarted = waveGun != null;
            // Reads inside the start-suppression window are the racer crossing
            // the START mat at the gun. They must still be stored — the roll
            // call marks anyone never read since the gun as DNS — but they are
            // NOT a crossing: they are not this racer's time, and treating one
            // as a finish would block every later read and lose the real finish.
            final long crossingFrom = racerStarted ? waveGun + prefs.suppressSecs() * 1000L : Long.MAX_VALUE;
            // A crossing is a read that stands for a time: the finish, or a lap.
            boolean crossing = racerStarted && !checkpoint && read.readAtMs >= crossingFrom;
            // A racer who has finished and stands by the gate is read every
            // dedupe window, and every stored pass re-renders the screen — which
            // is what keeps throwing the finish list back to their row. A chip
            // only has as many crossings to give as the race has laps, so stop
            // recording once it has given them: a lap race takes its lap count,
            // and a race without laps takes exactly one, the finish. Reads after
            // that are dropped outright (see `retired` below).
            final long gapMs = prefs.lapGapSecs() * 1000L;
            boolean record = racerStarted;
            // This chip has given every crossing it has to give — either its
            // full lap count, or its last one before the leader rule closed the
            // race. A read from it is a tag lying near the mat, not timing —
            // see below, where it is dropped outright rather than left unstored.
            boolean retired = false;
            boolean calledWinner = false; // this crossing was announced as the winner
            boolean finished = false;     // this crossing was the rider's last
            Crossings cr = null;
            if (crossing) {
                cr = crossingsFor(read.epc, crossingFrom, gapMs);
                if (cr.count >= crossingCap(epcDistance.get(read.epc))) {
                    record = false;    // every lap already timed: this racer is done
                    crossing = false;
                    retired = true;
                } else if (leaderDoneFor(read.epc) > 0 && cr.count > 0 && cr.last >= leaderDoneFor(read.epc)) {
                    // The leader rule has ended the race and this chip has
                    // already given the crossing that closed the lap it was on.
                    // The engine scores nothing after that one, so recording it
                    // adds a row, an upload and a redraw for no result at all.
                    record = false;
                    crossing = false;
                    retired = true;
                } else if (cr.count > 0 && Math.abs(read.readAtMs - cr.last) < gapMs) {
                    // Absolute: a read either side of the last crossing by less
                    // than the lap gap is that same crossing read again. One
                    // EARLIER by more than the gap is a real crossing that
                    // arrived late, and must not be written off as a duplicate.
                    record = false;    // same crossing, read again within the lap gap
                    crossing = false;
                }
            }
            // A racer who has finished every lap and stands by the gate is read
            // for as long as they stand there. Those reads were stored by
            // nobody and beeped at nobody, but they still went out as status
            // broadcasts, and each one redrew the finish list — which is what
            // kept throwing the operator back to the top of it once the race
            // was over. Drop them here instead: nothing in the system sees one.
            //
            // Only a chip that is DONE is dropped — done at the full distance,
            // or done because the leader rule ended the race and it has already
            // given the crossing that closed its lap. An unknown chip still
            // lands as a No-Bib time, and a racer with laps left to give still
            // counts — so a rider missing from the start list cannot be timed
            // out by this, which is the one way it could cost somebody their
            // result.
            if (retired) continue;
            if (record || checkpoint) {
                // A checkpoint stamps reads in server time now, so splits survive a later
                // clock jump; the finish device keeps device time (reconciled server-side).
                if (checkpoint) {
                    store.addPassing(new TagRead(read.epc, read.rssi, prefs.toServerTime(read.readAtMs), read.antenna));
                } else {
                    store.addPassing(read);
                    // Only a crossing counts towards the lap tally; a start-mat
                    // read must not, or the racer's real finish gets blocked.
                    if (crossing && cr != null) {
                        cr.count++;
                        cr.last = Math.max(cr.last, read.readAtMs);
                        // The first chip to complete the full distance ends the
                        // race for the whole field (XCO). Noted at the crossing
                        // that did it, so the rule arms on the leader's own
                        // finish rather than on their next stray read.
                        int cap = crossingCap(epcDistance.get(read.epc));
                        // Their last: the full distance, or whichever lap they
                        // were on when the leader ended the race.
                        long over = leaderDoneFor(read.epc);
                        finished = FinishCall.isFinish(cr.count, cap, read.readAtMs, over);
                        if (cr.count >= cap) {
                            armLeaderRule();
                            // The full distance, just now: the first to do it in
                            // this distance is its winner, called out by name.
                            calledWinner = maybeCallWinner(read.epc);
                        }
                    }
                }
            }
            // The beep marks a TIME, so it sounds on the crossing — not on the
            // start-mat read seconds earlier, which is what the operator was
            // hearing while the read that actually counted went by in silence.
            // In a lap race every lap is a time, so every lap beeps; in a
            // single-crossing race only the finish does, so a finisher loitering
            // by the gate cannot keep the beeper going.
            String racerKey = epcRacer.get(read.epc);
            if (racerKey == null) racerKey = "e:" + read.epc; // no roster: key by chip
            if (crossing && (prefs.recordLaps() || beepedRacers.add(racerKey))) {
                beep();
                // ...and then the number, out loud (racers without a bib are only beeped).
                // The switch is read here, so turning it on or off mid-race takes effect.
                if (!calledWinner && racerKey.startsWith("b:") && prefs.speakBib()) {
                    if (voice == null) voice = new BibVoice(this);
                    voice.say(racerKey.substring(2), epcFemale.contains(read.epc), finished && prefs.announceFinish());
                    lastSaid = racerKey.substring(2) + (finished && prefs.announceFinish() ? " finished" : "");
                }
            }
            Intent status = statusIntent(null);
            status.putExtra(EXTRA_LAST_EPC, read.epc
                    + (read.rssi != null ? String.format(Locale.US, " (%.0f dBm)", read.rssi) : ""));
            status.putExtra(EXTRA_STORE_CHANGED, record || checkpoint);
            sendBroadcast(status);
        }
        if (lastSeen.size() > 5000) lastSeen.clear(); // bounded memory at big events
    }

    /** How many CROSSINGS this chip has produced, and when the last one was — a
     *  read at or after minAt, the end of the start-suppression window. Start-mat
     *  reads are deliberately not counted: they are stored for the roll call but
     *  are not crossings, and mistaking one for a lap would retire the chip early.
     *  Seeded from the store on first sight, applying the same lap gap, so a
     *  mid-race app restart re-derives the tally instead of starting from zero
     *  and handing every racer their laps a second time. */
    private Crossings crossingsFor(String epc, long minAt, long gapMs) {
        Crossings c = crossingsByEpc.get(epc);
        if (c != null) return c;
        c = new Crossings();
        for (RaceStore.Passing p : store.passingsForEpc(epc)) { // ordered by read_at
            // Manual rows — an operator's tap, or a time they corrected — are
            // deliberate crossings, exempt from the suppression window and the
            // lap gap. RaceEngine has always counted them that way; this tally
            // did not, so after a correction the two disagreed about how many
            // laps a chip had given and therefore about when it was done.
            if (!p.manual && p.readAtMs < minAt) continue;
            if (p.manual || c.count == 0 || p.readAtMs - c.last >= gapMs) {
                c.count++;
                c.last = Math.max(c.last, p.readAtMs);
            }
        }
        crossingsByEpc.put(epc, c);
        return c;
    }

    /** How many crossings this racer's distance is worth: its lap count, the
     *  race-wide lap count, or — when the race is not scored on laps at all —
     *  exactly one, the finish. An unknown lap count in a lap race is left
     *  uncapped rather than guessed at. Mirrors CheckpointActivity.maxTaps. */
    /** "נשארו על המסלול …" every few minutes once the first rider is in. */
    private void maybeCallOnCourse() {
        long now = System.currentTimeMillis();
        OnCourseCall.Call c = OnCourseCall.tick(this, prefs, store, now);
        if (c == null) return;
        if (voice == null) voice = new BibVoice(this);
        if (voice.announceInfo(c.text)) OnCourseCall.spoke(prefs, c, now);
    }

    /** The first man / first woman of their distance, called out by name
     *  (WinnerCall decides). Returns whether this crossing was announced. */
    private boolean maybeCallWinner(String epc) {
        String key = epcRacer.get(epc);
        if (key == null || !key.startsWith("b:")) return false;
        WinnerCall.Announcement a = WinnerCall.check(this, prefs, store, key.substring(2));
        if (a == null) return false;
        if (voice == null) voice = new BibVoice(this);
        voice.announce(a);
        return true;
    }

    private int crossingCap(String distance) {
        Integer laps = lapCaps.get(distance == null ? "" : distance);
        if (laps != null && laps > 0) return laps;
        if (prefs.raceLaps() > 0) return prefs.raceLaps();
        return prefs.recordLaps() ? Integer.MAX_VALUE : 1;
    }

    /** True once any wave has a gun time (the race is running). */
    private boolean raceHasGun() {
        for (RaceStore.Wave w : store.waves()) if (w.startedAtMs != null) return true;
        return false;
    }

    /** Loud confirmation beep for a detected chip (alarm stream, see LoudBeep);
     *  opt-out in Settings. */
    private void beep() {
        if (!prefs.beepOnRead()) return;
        if (LoudBeep.synthesized(prefs)) { LoudBeep.beep(this, prefs); return; } // app-made loud sounds
        try {
            int vol = prefs.beepVolume();
            android.media.ToneGenerator t = tone;
            Speaker.raise(this);
            int stream = Speaker.stream();
            if (t == null || toneVolume != vol || toneStream != stream) { // rebuild when either changed
                if (t != null) t.release();
                t = new android.media.ToneGenerator(stream, vol);
                tone = t;
                toneVolume = vol;
                toneStream = stream;
            }
            t.startTone(LoudBeep.tone(prefs), LoudBeep.durationMs(prefs));
        } catch (RuntimeException e) {
            tone = null; // some devices throw if the audio resource is busy; skip this beep
        }
    }

    /** True if this chip belongs to a racer on the start list. Refreshed every
     *  few seconds so late edits take effect. When the start list is empty
     *  (e.g. building one by scanning) every tag is accepted. */
    private boolean registered(String epc) {
        long now = System.currentTimeMillis();
        if (now - registeredAt > 5000) {
            java.util.HashSet<String> set = new java.util.HashSet<>();
            java.util.HashMap<String, String> map = new java.util.HashMap<>();
            java.util.HashMap<String, String> waves = new java.util.HashMap<>();
            java.util.HashMap<String, String> dists = new java.util.HashMap<>();
            java.util.HashSet<String> women = new java.util.HashSet<>();
            for (RaceStore.Racer r : store.racers()) {
                if (r.epc == null || r.epc.isEmpty()) continue;
                set.add(r.epc);
                // two chips share a racer: key by bib so both beep as one racer
                map.put(r.epc, (r.bib == null || r.bib.isEmpty()) ? "e:" + r.epc : "b:" + r.bib);
                waves.put(r.epc, r.wave == null ? "" : r.wave);
                dists.put(r.epc, r.distance == null ? "" : r.distance);
                if (BibVoice.isFemale(r.gender)) women.add(r.epc);
            }
            registeredEpcs = set;
            epcRacer = map;
            epcWave = waves;
            epcDistance = dists;
            epcFemale = women;
            // Laps per distance, refreshed with the roster so a lap count edited
            // mid-race takes effect without restarting the service.
            lapCaps = store.lapTargets();
            registeredAt = now;
        }
        java.util.Set<String> set = registeredEpcs;
        return set.isEmpty() || set.contains(epc);
    }

    // ---- Upload loop ----

    private void uploadLoop() {
        Uploader uploader = new Uploader(prefs.serverUrl(), prefs.readerToken())
                .protocol(prefs.protocol());
        boolean lapTargetsSynced = false;
        // This server predates the corrections endpoint: stop asking until the
        // app is restarted against an updated one.
        boolean replaceUnsupported = false;
        while (running.get()) {
            try {
                Thread.sleep(UPLOAD_INTERVAL_MS);
                if (!manualOnly && !checkpoint) maybeCallOnCourse();
                // The finish device publishes its lap counts once, so checkpoints
                // can cap taps. A manual checkpoint has none of its own to send.
                // Settings the operator changed on this device ride along, and
                // only then — see Prefs.timingDirty. Retried every pass until one
                // upload lands, because the edit is usually made at the mat where
                // this device is on the reader's network and the internet comes
                // and goes; the flag is cleared only once the server has it.
                boolean timingDirty = prefs.timingDirty();
                java.util.Map<String, Integer> lapsPending = checkpoint
                        ? java.util.Collections.<String, Integer>emptyMap() : prefs.lapsPending();
                if (!manualOnly && (!lapTargetsSynced || timingDirty || !lapsPending.isEmpty())) {
                    Uploader.TimingSettings timing = timingDirty
                            ? new Uploader.TimingSettings(prefs.suppressSecs(), prefs.lapGapSecs(),
                                    prefs.recordLaps(), prefs.leaderEndsRace())
                            : null;
                    if (uploader.uploadLapTargets(store.lapTargets(), timing, lapsPending)) {
                        lapTargetsSynced = true;
                        if (timingDirty) prefs.setTimingDirty(false);
                        if (!lapsPending.isEmpty()) prefs.clearLapsPending(lapsPending);
                    }
                }
                // Chips belonging to nobody go up whatever "Live results" says: a
                // sighting is not a result, it scores and publishes nothing, and
                // without it binding a chip by scanning could never work in the
                // one mode that holds everything back — which is the mode this
                // race is being timed in.
                java.util.List<String> unknown;
                synchronized (unknownSeen) {
                    unknown = new java.util.ArrayList<>(unknownSeen);
                    unknownSeen.clear();
                }
                if (!unknown.isEmpty() && !uploader.uploadSeen(unknown)) {
                    // Put them back for the next pass rather than lose the one the
                    // operator is waiting on.
                    synchronized (unknownSeen) { unknownSeen.addAll(unknown); }
                }
                // "Live results: off" means the race is not published while it
                // runs: hold the gun times and the passes on the phone until the
                // operator posts the results, which re-sends both anyway. Read
                // fresh each pass, so flipping it mid-race takes effect at once.
                // Tell the website when "Live results" is switched, so turning it
                // off mid-race takes the race off the live page — holding the
                // passes alone left it there, frozen, still billed as live.
                if (!checkpoint) {
                    String want = prefs.liveResults() ? "on" : "off";
                    if (!want.equals(prefs.liveSent())) {
                        try { if (uploader.setLive("on".equals(want))) prefs.setLiveSent(want); }
                        catch (java.io.IOException e) { /* next pass */ }
                    }
                }
                if (!prefs.liveResults()) continue;
                // gun times first: results on the web are wrong without them
                for (RaceStore.Wave wave : store.unsyncedStartedWaves()) {
                    if (wave.name.isEmpty()) continue; // local mass-start marker
                    if (uploader.uploadWaveStart(wave.name, wave.startedAtMs)) {
                        store.markWaveSynced(wave.name);
                        broadcastStatus(getString(R.string.log_wave_synced, wave.name));
                    }
                }
                // Times corrected on the device, restated so the server takes
                // them. Each is cleared only once the server has, so one made
                // at the mat with no signal is re-sent later rather than lost.
                //
                // In its own try, and never before the passes: a correction the
                // server will not take must not hold the race's own crossings
                // hostage. It did exactly that on a server too old to know the
                // endpoint — every pass behind a 404 that could never clear,
                // with the count climbing and the real reason buried in a
                // message about passes.
                if (!replaceUnsupported) {
                    for (String epc : store.correctedEpcs()) {
                        try {
                            if (uploader.replaceReads(epc, store.passingsForEpc(epc))) {
                                // Those rows now match the server, so they must
                                // not go up again as new reads and double a lap.
                                store.markUploadedFor(epc);
                                store.clearCorrected(epc);
                            }
                        } catch (Uploader.UnsupportedByServer tooOld) {
                            // This server has no corrections endpoint at all, so
                            // there is nothing to retry until it is updated. Say
                            // so once and leave the queue alone; the console
                            // shows that corrections are waiting.
                            replaceUnsupported = true;
                            broadcastStatus(getString(R.string.log_correction_unsupported));
                            break;
                        } catch (Exception retryLater) {
                            // Network, or the server refusing this one: keep it
                            // queued and get on with the passes.
                            break;
                        }
                    }
                }
                List<RaceStore.Passing> batch = store.pendingUpload(BATCH_SIZE);
                if (batch.isEmpty()) continue;
                if (uploader.upload(batch, checkpoint)) {
                    store.markUploaded(batch.get(batch.size() - 1).id);
                    uploadedTotal.addAndGet(batch.size());
                    online.set(true);
                    broadcastStatus(null);
                    updateNotification();
                }
            } catch (InterruptedException e) {
                return;
            } catch (Exception e) {
                // Upload failed (no internet / server unreachable): the passes
                // stay buffered and the screen shows "offline / N waiting".
                online.set(false);
                broadcastStatus(getString(R.string.log_upload_error, shortMessage(e)));
            }
        }
    }

    // ---- Status plumbing ----

    /** Which network the reader socket is actually bound to right now. */
    private static String networkState() {
        if (ReaderWifi.isConnected()) return "wifi";
        if (ReaderEthernet.isConnected()) return "ethernet";
        return "default";
    }

    private Intent statusIntent(String log) {
        Intent intent = new Intent(ACTION_STATUS);
        intent.setPackage(getPackageName());
        intent.putExtra(EXTRA_RUNNING, running.get());
        intent.putExtra(EXTRA_READER_CONNECTED, readerConnected.get());
        intent.putExtra(EXTRA_READER_CLOCK, readerClock.state());
        intent.putExtra(EXTRA_WIFI_STATE, networkState());
        intent.putExtra(EXTRA_PENDING, store.pendingCount());
        intent.putExtra(EXTRA_UPLOADED, uploadedTotal.get());
        intent.putExtra(EXTRA_ONLINE, online.get());
        if (log != null) intent.putExtra(EXTRA_LOG, log);
        return intent;
    }

    private void broadcastStatus(String log) {
        sendBroadcast(statusIntent(log));
    }

    private Notification buildNotification(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, getString(R.string.notif_channel), NotificationManager.IMPORTANCE_LOW);
            channel.setShowBadge(false); // silent, no app-icon badge dot
            nm.createNotificationChannel(channel);
        }
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE);
        // "Stop timing" frees the reader from the notification shade — with the
        // classic app and VeloGrip Next side by side, whichever is still timing
        // in the background holds the reader's only client slot. It asks first
        // (StopTimingActivity): a stray tap mid-race must not stop the reads.
        PendingIntent stop = PendingIntent.getActivity(this, 1,
                new Intent(this, StopTimingActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_HISTORY),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Action stopAction = new Notification.Action.Builder(
                android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                getString(R.string.notif_stop_timing), stop).build();
        return new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                // Name the app: two VeloGrip apps can be installed, and the
                // operator has to tell which one is holding the reader.
                .setContentTitle(getString(R.string.notif_title, getString(R.string.app_name)))
                .setContentText(text)
                .setContentIntent(pi)
                .addAction(stopAction)
                .setOngoing(true)
                .build();
    }

    private void updateNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        nm.notify(NOTIFICATION_ID, buildNotification(
                getString(R.string.notif_status, uploadedTotal.get(), store.pendingCount())));
    }

    private void closeSocket() {
        Socket socket = readerSocket;
        if (socket != null) {
            try {
                socket.close();
            } catch (Exception ignored) { }
        }
    }

    private static boolean readerBusy(Exception e) {
        String m = String.valueOf(e.getMessage()).toLowerCase(java.util.Locale.ROOT);
        return m.contains("connection reset") || m.contains("broken pipe")
                || m.contains("connection refused") || m.contains("econnreset");
    }

    private static String shortMessage(Exception e) {
        String msg = e.getMessage();
        return e.getClass().getSimpleName() + (msg != null ? ": " + msg : "");
    }

    static byte[] hexToBytes(String hex) {
        String clean = hex.replaceAll("[^0-9A-Fa-f]", "");
        if (clean.length() % 2 != 0) clean = clean.substring(0, clean.length() - 1);
        byte[] out = new byte[clean.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(clean.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    @Override
    public void onDestroy() {
        stopBridge();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
