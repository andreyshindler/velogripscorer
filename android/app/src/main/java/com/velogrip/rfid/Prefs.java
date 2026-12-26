package com.velogrip.rfid;

import android.content.Context;
import android.content.SharedPreferences;

/** Thin wrapper around SharedPreferences for the bridge configuration. */
public final class Prefs {

    public static final String PROTOCOL_ASCII = "ascii";
    public static final String PROTOCOL_UHF = "uhf";
    public static final String PROTOCOL_LLRP = "llrp";
    public static final String PROTOCOL_DEMO = "demo";

    private final SharedPreferences sp;

    public Prefs(Context ctx) {
        sp = ctx.getSharedPreferences("bridge", Context.MODE_PRIVATE);
    }

    // Defaults preconfigured for this deployment: fresh installs are ready to
    // log in without typing the server address.
    public static final String DEFAULT_SERVER_URL = BuildConfig.SERVER_URL; // production, or staging in VeloGrip Next
    public static final String DEFAULT_EMAIL = "admin@velogripscorer.local";

    public String serverUrl() { return sp.getString("serverUrl", DEFAULT_SERVER_URL); }
    public String readerToken() { return sp.getString("readerToken", ""); }
    public String readerHost() { return sp.getString("readerHost", ""); }
    public int readerPort() { return sp.getInt("readerPort", 5084); }
    // Deployment reader is RFID-LLRP, so that's the default protocol.
    public String protocol() { return sp.getString("protocol", PROTOCOL_LLRP); }
    public void setProtocol(String protocol) {
        sp.edit().putString("protocol", protocol).apply();
    }
    public String onConnectHex() { return sp.getString("onConnectHex", ""); }
    public String pollHex() { return sp.getString("pollHex", ""); }
    public int pollIntervalMs() { return sp.getInt("pollIntervalMs", 1000); }
    public String wifiSsid() { return sp.getString("wifiSsid", "Tenda_raceit"); }
    public String wifiPass() { return sp.getString("wifiPass", ""); }
    public void setWifi(String ssid, String pass) {
        sp.edit().putString("wifiSsid", ssid.trim()).putString("wifiPass", pass).apply();
    }
    public int dedupeWindowMs() { return sp.getInt("dedupeWindowMs", 2000); }
    public int suppressSecs() { return sp.getInt("suppressSecs", 10); }
    public int lapGapSecs() { return sp.getInt("lapGapSecs", 30); }
    // Start-line roll call: seconds after the gun before racers never read are
    // auto-marked DNS (0 = off). rollCallClosedAt is a runtime "closed now" stamp
    // set by the manual button and reset when a race starts.
    public int rollCallSecs() { return sp.getInt("rollCallSecs", 0); } // 0 = off by default
    public long rollCallClosedAt() { return sp.getLong("rollCallClosedAt", 0L); }
    public void setRollCallClosedAt(long ms) { sp.edit().putLong("rollCallClosedAt", ms).apply(); }
    // When the operator closed the course (0 = open). The race is over and the
    // reader stops recording: a rider who gave the laps they were going to give
    // and now stands by the antenna is read for as long as they stand there, and
    // every one of those reads used to be stored, uploaded and redrawn. Set from
    // Race control, reset when a race starts or restarts.
    public long courseClosedAt() { return sp.getLong("courseClosedAt", 0L); }
    public void setCourseClosedAt(long ms) { sp.edit().putLong("courseClosedAt", ms).apply(); }
    // Bumped whenever a screen adds, moves or removes a recorded crossing. The
    // reader service keeps its lap tally in memory and would otherwise go on
    // counting from a race that no longer exists in the database — see
    // BridgeService, which drops that tally and re-reads it when this changes.
    public long crossingsEditedAt() { return sp.getLong("crossingsEditedAt", 0L); }
    public void setCrossingsEdited() {
        sp.edit().putLong("crossingsEditedAt", System.currentTimeMillis()).apply();
    }
    // When the operator last un-started every wave (race restart). The start-list
    // sync must not pull a gun time older than this back down from the server, or
    // a restarted race silently resurrects the previous run's guns and the wave
    // clocks run without anyone pressing start.
    public long gunsClearedAt() { return sp.getLong("gunsClearedAt", 0L); }
    public void setGunsClearedAt(long ms) { sp.edit().putLong("gunsClearedAt", ms).apply(); }
    /** Names on the bib tiles: on until the operator hides them. */
    public boolean showNames() { return sp.getBoolean("showNames", true); }
    public void setShowNames(boolean on) { sp.edit().putBoolean("showNames", on).apply(); }
    /** The race console's tab: 0 = Grid, 1 = Finish list. */
    public int consoleTab() { return sp.getInt("consoleTab", 0); }
    public void setConsoleTab(int tab) { sp.edit().putInt("consoleTab", tab).apply(); }
    /** A race is being timed on this tablet: gunned and not finished. The
     *  build pipeline reads it over adb before installing a new version. */
    public boolean raceLive() { return sp.getBoolean("raceLive", false); }
    public void setRaceLive(boolean on) { if (raceLive() != on) sp.edit().putBoolean("raceLive", on).apply(); }
    public String contestTitle() { return sp.getString("contestTitle", ""); }

    public String accountEmail() { return sp.getString("accountEmail", DEFAULT_EMAIL); }
    public String accountPass() { return sp.getString("accountPass", ""); }

    /** How the race starts: "mass" (one gun for everyone) or "wave". */
    public String startType() { return sp.getString("startType", ""); }
    public void setStartType(String type) { sp.edit().putString("startType", type).apply(); }
    public void setContestTitle(String title) { sp.edit().putString("contestTitle", title.trim()).apply(); }

    // Lap setup: results split per distance, and whether extra crossings
    // count as laps (off = first valid crossing is the finish).
    public boolean multiDistance(boolean fallback) { return sp.getBoolean("multiDistance", fallback); }
    public void setMultiDistance(boolean on) { sp.edit().putBoolean("multiDistance", on).apply(); }
    public boolean recordLaps() { return sp.getBoolean("recordLaps", true); }
    public void setRecordLaps(boolean on) { sp.edit().putBoolean("recordLaps", on).apply(); }
    // MTB/XCO: when the first rider completes the target laps, the race is over
    // and everyone still out finishes only their current lap. Off by default.
    public boolean leaderEndsRace() { return sp.getBoolean("leaderEndsRace", false); }
    public void setLeaderEndsRace(boolean on) { sp.edit().putBoolean("leaderEndsRace", on).apply(); }
    // The leader rule is MTB-XCO only (not running / XCM).
    public boolean isMtbXco() { return sport().toLowerCase(java.util.Locale.ROOT).contains("xco"); }
    // Effective flag the results engine uses: on only for an XCO race.
    public boolean leaderEndsRaceActive() { return leaderEndsRace() && isMtbXco(); }

    // Race-wide lap count (0 = none) — the default checkpoint tap cap when a
    // rider's distance has no specific override.
    public int raceLaps() { return sp.getInt("raceLaps", 0); }
    public void setRaceLaps(int laps) { sp.edit().putInt("raceLaps", Math.max(0, laps)).apply(); }

    // Device→server clock offset (server − device), learned on each online sync.
    // A checkpoint bakes this into every read's time at record time, so splits are
    // correct even if the phone's clock jumps later (e.g. NTP on reconnect).
    public long serverClockOffsetMs() { return sp.getLong("serverClockOffsetMs", 0); }
    public void setServerClockOffset(long ms) { sp.edit().putLong("serverClockOffsetMs", ms).apply(); }
    public long toServerTime(long deviceMs) { return deviceMs + serverClockOffsetMs(); }

    // Hardware setup: whether an RFID reader is used for this race. Off means
    // manual-only timing (no reader connection shown in the race console).
    public boolean chipTiming() { return sp.getBoolean("chipTiming", true); }
    public void setChipTiming(boolean on) { sp.edit().putBoolean("chipTiming", on).apply(); }

    // Chip Timing detail screen.
    public boolean chipIdEqualsBib() { return sp.getBoolean("chipIdEqualsBib", false); }
    public int chipsPerRacer() { return sp.getInt("chipsPerRacer", 2); }
    public int antennaPower() { return sp.getInt("antennaPower", 100); }
    public void saveChipsPerRacer(int n) { sp.edit().putInt("chipsPerRacer", Math.max(1, n)).apply(); }
    public void saveReaderHostPort(String host, int port) {
        sp.edit().putString("readerHost", host.trim()).putInt("readerPort", port).apply();
    }
    public void saveChipTiming(boolean idEqualsBib, int chipsPerRacer, int suppressSecs,
                              int lapGapSecs, int antennaPower, int rollCallSecs) {
        sp.edit()
                .putBoolean("chipIdEqualsBib", idEqualsBib)
                .putInt("chipsPerRacer", Math.max(1, chipsPerRacer))
                .putInt("suppressSecs", Math.max(0, suppressSecs))
                .putInt("lapGapSecs", Math.max(0, lapGapSecs))
                .putInt("antennaPower", Math.min(100, Math.max(1, antennaPower)))
                .putInt("rollCallSecs", Math.max(0, rollCallSecs))
                .apply();
    }

    // Set when the race is finished with "laps down": partial-lap racers are
    // then finalised as finishers at their last crossing.
    public boolean raceFinalized() { return sp.getBoolean("raceFinalized", false); }
    public void setRaceFinalized(boolean on) { sp.edit().putBoolean("raceFinalized", on).apply(); }

    /** Short beep on each detected chip (defaults on). */
    // Off by default: pushed reporting is what every race has run on. Buffered
    // survives a link outage but depends on the reader honouring it, so it is
    // opt-in and meant to be proven on the hardware before a real race.
    public boolean readerBuffered() { return sp.getBoolean("readerBuffered", false); }
    public void setReaderBuffered(boolean on) { sp.edit().putBoolean("readerBuffered", on).apply(); }

    public boolean beepOnRead() { return sp.getBoolean("beepOnRead", true); }
    public void setBeepOnRead(boolean on) { sp.edit().putBoolean("beepOnRead", on).apply(); }
    /** With a Bluetooth speaker connected, the sounds from it alone (Speaker). */
    public boolean bluetoothOnly() { return sp.getBoolean("bluetoothOnly", true); }
    public void setBluetoothOnly(boolean on) { sp.edit().putBoolean("bluetoothOnly", on).apply(); }
    /** Read the bib number out loud after the beep when the reader times a rider. */
    public boolean speakBib() { return sp.getBoolean("speakBib", true); }
    public void setSpeakBib(boolean on) { sp.edit().putBoolean("speakBib", on).apply(); }
    /** After the number of a rider's last lap, "finished" too (FinishCall). */
    public boolean announceFinish() { return sp.getBoolean("announceFinish", true); }
    public void setAnnounceFinish(boolean on) { sp.edit().putBoolean("announceFinish", on).apply(); }
    /** Call out each distance's winner by name when they finish. */
    public boolean announceWinner() { return sp.getBoolean("announceWinner", true); }
    public void setAnnounceWinner(boolean on) { sp.edit().putBoolean("announceWinner", on).apply(); }
    /** Say how many riders are still on course, every few minutes after the first finisher. */
    public boolean announceOnCourse() { return sp.getBoolean("announceOnCourse", true); }
    public void setAnnounceOnCourse(boolean on) { sp.edit().putBoolean("announceOnCourse", on).apply(); }
    public int onCourseEveryMin() { return sp.getInt("onCourseEveryMin", 5); }
    public void setOnCourseEveryMin(int m) { sp.edit().putInt("onCourseEveryMin", m).apply(); }
    // OnCourseCall's state, for the race whose first gun is onCourseGun.
    public long onCourseGun() { return sp.getLong("onCourseGun", 0); }
    public long onCourseSince() { return sp.getLong("onCourseSince", 0); }
    public void setOnCourseSince(long t) { sp.edit().putLong("onCourseSince", t).apply(); }
    public long onCourseLastAt() { return sp.getLong("onCourseLastAt", 0); }
    public void setOnCourseLastAt(long t) { sp.edit().putLong("onCourseLastAt", t).apply(); }
    public boolean onCourseDone() { return sp.getBoolean("onCourseDone", false); }
    public void setOnCourseDone(boolean on) { sp.edit().putBoolean("onCourseDone", on).apply(); }
    /** The race (by its first gun) whose "everyone is in — close it?" was asked. */
    public long closeOfferedGun() { return sp.getLong("closeOfferedGun", 0); }
    public void setCloseOfferedGun(long g) { sp.edit().putLong("closeOfferedGun", g).apply(); }
    public int onCourseLastCount() { return sp.getInt("onCourseLastCount", -1); }
    public void setOnCourseLastCount(int n) { sp.edit().putInt("onCourseLastCount", n).apply(); }
    public void resetOnCourse(long gun) {
        sp.edit().putLong("onCourseGun", gun).putLong("onCourseSince", 0).putLong("onCourseLastAt", 0)
                .putBoolean("onCourseDone", false).putInt("onCourseLastCount", -1).apply();
    }
    /** The text-to-speech voice for bib numbers ("" = the engine's default Hebrew voice). */
    public String voiceName() { return sp.getString("voiceName", ""); }
    public void setVoiceName(String name) { sp.edit().putString("voiceName", name == null ? "" : name).apply(); }
    /** Voice pitch: 1 normal, lower sounds deeper. */
    public float voicePitch() { return sp.getFloat("voicePitch", 1f); }
    public void setVoicePitch(float p) { sp.edit().putFloat("voicePitch", p).apply(); }
    // The voice for women riders (by the start list's gender); the two above
    // read the men and anyone whose gender is not on the list.
    public String voiceNameF() { return sp.getString("voiceNameF", ""); }
    public void setVoiceNameF(String name) { sp.edit().putString("voiceNameF", name == null ? "" : name).apply(); }
    public float voicePitchF() { return sp.getFloat("voicePitchF", 1f); }
    public void setVoicePitchF(float p) { sp.edit().putFloat("voicePitchF", p).apply(); }
    public String voiceName(boolean female) { return female ? voiceNameF() : voiceName(); }
    public float voicePitch(boolean female) { return female ? voicePitchF() : voicePitch(); }
    public void setVoiceName(boolean female, String n) { if (female) setVoiceNameF(n); else setVoiceName(n); }
    public void setVoicePitch(boolean female, float p) { if (female) setVoicePitchF(p); else setVoicePitch(p); }

    /** Start signal: true = one long beep (default), false = three short beeps. */
    public boolean startBeepLong() { return sp.getBoolean("startBeepLong", true); }
    public void setStartBeepLong(boolean on) { sp.edit().putBoolean("startBeepLong", on).apply(); }

    /** Beep loudness 0-100, applied to the ToneGenerator (default 100). */
    public int beepVolume() { return sp.getInt("beepVolume", 100); }
    /** Which rider-beep sound (a LoudBeep.KEYS entry; "" = the default). */
    public String beepSound() { return sp.getString("beepSound", ""); }
    public void setBeepSound(String key) { sp.edit().putString("beepSound", key).apply(); }
    public void setBeepVolume(int v) { sp.edit().putInt("beepVolume", Math.max(0, Math.min(100, v))).apply(); }

    /** Appearance: "system" (follow the phone), "light", or "dark". Defaults to dark. */
    public String themeMode() { return sp.getString("themeMode", "dark"); }
    public void setThemeMode(String mode) { sp.edit().putString("themeMode", mode).apply(); }

    // Race start options.
    public long clockAdjustMs() { return sp.getLong("clockAdjustMs", 0); }
    public void setClockAdjustMs(long ms) { sp.edit().putLong("clockAdjustMs", ms).apply(); }
    /** Finish-line camera: the "is it recording?" strip before the first gun
     *  and the flash at every gun. On by default — the strip is one tap. */
    /** The horn at every gun (and the spoken "race started"/wave clip after it).
     *  Its own switch, apart from the rider beep: cycling turns the beep off
     *  (a rider passes every lap), and the start must still be heard — the
     *  finish video is lined up on it. */
    public boolean startHorn() { return sp.getBoolean("startHorn", true); }
    public void setStartHorn(boolean on) { sp.edit().putBoolean("startHorn", on).apply(); }
    public boolean cameraCheck() { return sp.getBoolean("cameraCheck", true); }
    public void setCameraCheck(boolean on) { sp.edit().putBoolean("cameraCheck", on).apply(); }
    /** The race the camera strip was answered for ("contestId|title"), so it
     *  does not come back for the same race after a restart of the screen. */
    public String cameraAnswered() { return sp.getString("cameraAnswered", ""); }
    public void setCameraAnswered(String key) { sp.edit().putString("cameraAnswered", key).apply(); }
    public boolean liveResults() { return sp.getBoolean("liveResults", false); }
    /** The "Live results" state the server last accepted ("on"/"off", "" =
     *  never told): the switch is sent again on every pass until it lands. */
    public String liveSent() { return sp.getString("liveSent", ""); }
    public void setLiveSent(String v) { sp.edit().putString("liveSent", v).apply(); }
    public void setLiveResults(boolean on) { sp.edit().putBoolean("liveResults", on).apply(); }

    // Live-results screen.
    public int contestId() { return sp.getInt("contestId", 0); }
    /** When this device last published the race's results (0 = never). */
    // Kept with the race it was for: it used to be one date for the whole
    // tablet, so a race never published opened as "Published" weeks ago.
    public long publishedAt() {
        return contestId() > 0 && sp.getInt("publishedContestId", 0) == contestId() ? sp.getLong("publishedAt", 0L) : 0L;
    }
    public void setPublishedAt(long ms) {
        sp.edit().putLong("publishedAt", ms).putInt("publishedContestId", contestId()).apply();
    }
    public void setContestId(int id) { sp.edit().putInt("contestId", id).apply(); }
    public boolean resultsPrivate() { return sp.getBoolean("resultsPrivate", false); }
    public void setResultsPrivate(boolean on) { sp.edit().putBoolean("resultsPrivate", on).apply(); }
    public String sport() { return sp.getString("sport", ""); }
    /** Running and walking call (and show) a winner per gender — the first man
     *  and the first woman; cycling only the overall winner of each distance.
     *  The same running test the server uses (isTimeOnlySport). */
    public boolean winnersByGender() {
        return java.util.regex.Pattern.compile("run|walk", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(sport()).find();
    }
    public void setSport(String s) { sp.edit().putString("sport", s.trim()).apply(); }
    public boolean emailParticipants() { return sp.getBoolean("emailParticipants", false); }
    public void setEmailParticipants(boolean on) { sp.edit().putBoolean("emailParticipants", on).apply(); }

    /** Public live-results link at the deployment's /race-results/<id> path. */
    public String publicResultsUrl() {
        String base = serverUrl().replaceAll("/+$", "");
        int id = contestId();
        return id > 0 ? base + "/race-results/" + id : base + "/race-results/";
    }

    // Results options.
    public static final String ORDER_TIME = "time";
    public static final String ORDER_BIB = "bib";
    public static final String ORDER_NAME = "name";
    public String resultsOrder() { return sp.getString("resultsOrder", ORDER_TIME); }
    public int timingDecimals() { return sp.getInt("timingDecimals", 1); } // 0=1s,1=0.1,2=0.01,3=0.001
    public void setTimingDecimals(int decimals) {
        sp.edit().putInt("timingDecimals", Math.max(0, Math.min(3, decimals))).apply();
    }
    public boolean categoryResults() { return sp.getBoolean("categoryResults", true); }
    public boolean overallByDistance() { return sp.getBoolean("overallByDistance", true); }
    public boolean overallByGender() { return sp.getBoolean("overallByGender", false); }
    public boolean overallAllDistances() { return sp.getBoolean("overallAllDistances", false); }
    public void saveResultsOptions(String order, int decimals, boolean category,
                                   boolean byDistance, boolean byGender, boolean allDistances) {
        sp.edit()
                .putString("resultsOrder", order)
                .putInt("timingDecimals", Math.max(0, Math.min(3, decimals)))
                .putBoolean("categoryResults", category)
                .putBoolean("overallByDistance", byDistance)
                .putBoolean("overallByGender", byGender)
                .putBoolean("overallAllDistances", allDistances)
                .apply();
    }

    // Racer setup: which fields each racer requires, and the bib format.
    public boolean requireName() { return sp.getBoolean("reqName", true); }
    public boolean requireBib() { return sp.getBoolean("reqBib", true); }
    public boolean bibAlphanumeric() { return sp.getBoolean("bibAlpha", false); }
    public boolean requireCategory() { return sp.getBoolean("reqCategory", true); }
    public boolean requireGender() { return sp.getBoolean("reqGender", false); }
    public void setRacerSetup(boolean name, boolean bib, boolean alpha, boolean category, boolean gender) {
        sp.edit().putBoolean("reqName", name).putBoolean("reqBib", bib)
                .putBoolean("bibAlpha", alpha).putBoolean("reqCategory", category)
                .putBoolean("reqGender", gender).apply();
    }

    /** A different race was loaded: race-specific choices return to defaults. */
    public void resetRaceSetup() {
        sp.edit().remove("startType").remove("multiDistance").remove("recordLaps")
                .remove("leaderEndsRace")
                .remove("reqName").remove("reqBib").remove("bibAlpha")
                .remove("reqCategory").remove("reqGender").remove("liveResults").remove("liveSent")
                .remove("resultsOrder").remove("timingDecimals").remove("categoryResults")
                .remove("overallByDistance").remove("overallByGender").remove("overallAllDistances")
                .remove("lapsPending")
                .apply();
    }

    /** Remembered after the first successful login so race downloads are one tap. */
    public void saveAccount(String email, String password) {
        sp.edit().putString("accountEmail", email.trim())
                .putString("accountPass", password).apply();
    }

    // The signed-in account's role ('marshal' | 'admin' | ''), stored at login so
    // the home screen can hide organizer-only options for marshals.
    public String accountRole() { return sp.getString("accountRole", ""); }
    public void setAccountRole(String role) {
        sp.edit().putString("accountRole", role == null ? "" : role.trim()).apply();
    }

    /** Sign out: forget the saved account and unpair this device from its race
     *  (so it stops auto-connecting and a different account can sign in). Keeps
     *  device/hardware settings like the server URL and reader connection. */
    public void logout() {
        sp.edit()
                .remove("accountPass")
                .remove("accountRole")
                .remove("readerToken")
                .remove("contestId")
                .remove("contestTitle")
                .apply();
    }

    /** Point the app at a server URL (used when a checkpoint QR deep link carries
     *  the base URL, so a fresh phone self-configures without typing it). */
    public void setServerUrl(String url) {
        sp.edit().putString("serverUrl", url.replaceAll("/+$", "")).apply();
    }

    /** Called when the user picks a race after logging in: wires the pairing. */
    public void savePairing(String readerToken, String contestTitle, String email, int contestId) {
        sp.edit()
                .putString("readerToken", readerToken.trim())
                .putString("contestTitle", contestTitle)
                .putString("accountEmail", email.trim())
                .putInt("contestId", contestId)
                .apply();
    }

    public void saveTimingSettings(int suppressSecs, int lapGapSecs, String contestTitle) {
        sp.edit()
                .putInt("suppressSecs", suppressSecs)
                .putInt("lapGapSecs", lapGapSecs)
                .putString("contestTitle", contestTitle)
                .apply();
    }

    /** The race title alone, for a sync that must not touch the timing numbers
     *  because the operator has changed them here and the server has not been
     *  told yet. */
    public void saveContestTitle(String contestTitle) {
        sp.edit().putString("contestTitle", contestTitle).apply();
    }

    /**
     * The operator changed a timing setting on THIS device and the server does
     * not know yet. Two things follow while it is set: a start-list download
     * must not overwrite those settings with the server's older copy, and the
     * upload loop keeps offering them until one upload succeeds.
     *
     * It is also what stops the tablet asserting settings it was merely told:
     * the device sends them ONLY when this is set, so a tablet that has not
     * re-synced can no longer push a stale copy over a change made on the
     * website.
     */
    /**
     * Lap counts the operator changed here that the website has not been told,
     * by distance ("" = a start list without distances). For the race they were
     * set in only. Sent as set_laps, which wins over the website's own; the
     * counts merely downloaded never are.
     */
    public java.util.Map<String, Integer> lapsPending() {
        java.util.Map<String, Integer> out = new java.util.HashMap<>();
        if (contestId() <= 0 || sp.getInt("lapsPendingContest", 0) != contestId()) return out;
        try {
            org.json.JSONObject j = new org.json.JSONObject(sp.getString("lapsPending", "{}"));
            for (java.util.Iterator<String> k = j.keys(); k.hasNext(); ) { String d = k.next(); out.put(d, j.getInt(d)); }
        } catch (org.json.JSONException ignored) { }
        return out;
    }
    public synchronized void addLapsPending(String distance, int laps) {
        java.util.Map<String, Integer> m = lapsPending();
        m.put(distance, laps);
        saveLapsPending(m);
    }
    /** The website has these now; one changed again meanwhile stays pending. */
    public synchronized void clearLapsPending(java.util.Map<String, Integer> sent) {
        java.util.Map<String, Integer> m = lapsPending();
        m.entrySet().removeAll(sent.entrySet());
        saveLapsPending(m);
    }
    private void saveLapsPending(java.util.Map<String, Integer> m) {
        sp.edit().putInt("lapsPendingContest", contestId())
                .putString("lapsPending", new org.json.JSONObject(m).toString()).apply();
    }

    public boolean timingDirty() { return sp.getBoolean("timingDirty", false); }
    public void setTimingDirty(boolean dirty) { sp.edit().putBoolean("timingDirty", dirty).apply(); }

    public boolean isConfigured() {
        boolean serverOk = !serverUrl().isEmpty() && !readerToken().isEmpty();
        boolean readerOk = PROTOCOL_DEMO.equals(protocol()) || !readerHost().isEmpty();
        return serverOk && readerOk;
    }

    public void save(String serverUrl, String readerToken, String readerHost, int readerPort,
                     String protocol, String onConnectHex, String pollHex, int pollIntervalMs,
                     String wifiSsid, String wifiPass, int dedupeWindowMs) {
        sp.edit()
                .putString("serverUrl", serverUrl.replaceAll("/+$", ""))
                .putString("readerToken", readerToken.trim())
                .putString("readerHost", readerHost.trim())
                .putInt("readerPort", readerPort)
                .putString("protocol", protocol)
                .putString("onConnectHex", onConnectHex.trim())
                .putString("pollHex", pollHex.trim())
                .putInt("pollIntervalMs", pollIntervalMs)
                .putString("wifiSsid", wifiSsid.trim())
                .putString("wifiPass", wifiPass)
                .putInt("dedupeWindowMs", dedupeWindowMs)
                .apply();
    }
}
