package com.velogrip.rfid.net;

import com.velogrip.rfid.db.RaceStore;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Web sync for the standalone timing app: batch-uploads passings and gun times
 * to the VeloGripScorer ingestion API and downloads the start list — all
 * authenticated by the reader device token, over the device's default network
 * (cellular or internet-bearing WiFi), independent of the reader-WiFi socket
 * which is bound to the RFID router's network. The race itself never depends
 * on any of these calls succeeding.
 */
public final class Uploader {

    private final String serverUrl;
    private final String readerToken;
    private final SimpleDateFormat iso;
    private String protocol = "";

    /** The timing settings the operator can set on the device itself. Passed to
     *  uploadLapTargets only when they changed them here. */
    public static final class TimingSettings {
        public final int suppressSecs, lapGapSecs;
        public final boolean recordLaps, leaderEndsRace;
        public TimingSettings(int suppressSecs, int lapGapSecs, boolean recordLaps, boolean leaderEndsRace) {
            this.suppressSecs = Math.max(0, suppressSecs);
            this.lapGapSecs = Math.max(0, lapGapSecs);
            this.recordLaps = recordLaps;
            this.leaderEndsRace = leaderEndsRace;
        }
    }

    /**
     * The reader protocol this device is bridging (Prefs.PROTOCOL_*), sent with
     * each upload. Only this side knows it: the website used to state
     * "RFID - LLRP" on every race from a hardcoded string, which is wrong for an
     * ASCII or UHF reader and badly wrong for a demo run, where no chip is read
     * at all. Leave it unset to claim nothing.
     */
    public Uploader protocol(String p) {
        this.protocol = p == null ? "" : p.trim();
        return this;
    }

    public Uploader(String serverUrl, String readerToken) {
        this.serverUrl = serverUrl;
        this.readerToken = readerToken;
        this.iso = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        this.iso.setTimeZone(TimeZone.getTimeZone("UTC"));
    }

    /** Uploads a batch of passings; returns true when the server acknowledged it. */
    public boolean upload(List<RaceStore.Passing> batch) throws IOException {
        return upload(batch, false);
    }

    /** preReconciled: the reads are already in server time (a checkpoint baked in
     *  the clock offset at record time), so the server applies no further offset. */
    public boolean upload(List<RaceStore.Passing> batch, boolean preReconciled) throws IOException {
        StringBuilder json = new StringBuilder("{\"reads\":[");
        for (int i = 0; i < batch.size(); i++) {
            RaceStore.Passing row = batch.get(i);
            if (i > 0) json.append(',');
            json.append("{\"epc\":\"").append(row.epc).append('"');
            if (row.rssi != null) json.append(",\"rssi\":").append(row.rssi);
            if (row.antenna != null) json.append(",\"antenna\":").append(row.antenna);
            // Operator taps count even inside the start-suppression window.
            if (row.manual) json.append(",\"manual\":true");
            json.append(",\"read_at\":\"").append(iso.format(new Date(row.readAtMs))).append("\"}");
        }
        json.append(']');
        // A checkpoint's passes are a marshal's taps, not a reader's: they go up
        // pre-reconciled, and they claim no protocol.
        if (!preReconciled && !protocol.isEmpty()) {
            json.append(",\"reader\":").append(jsonString(protocol));
        }
        if (preReconciled) {
            json.append(",\"pre_reconciled\":true}");
        } else {
            // client_time = this device's clock now, so the server can reconcile our
            // reads to server time (fixes split times if this phone's clock is off).
            json.append(",\"client_time\":\"").append(iso.format(new Date())).append("\"}");
        }
        int code = post("/api/ingest/reads", json.toString());
        if (code == 401) throw new IOException("server rejected reader token (401)");
        // Any other non-2xx used to return false without throwing, so the caller
        // kept the batch, kept believing it was online, and retried the same
        // rejected passes forever behind an amber "Uploading" strip that could
        // never clear. Say what actually happened instead.
        if (code < 200 || code >= 300) throw new IOException("server rejected the passes (HTTP " + code + ")");
        return true;
    }

    /**
     * Restates one chip's crossings, replacing what the server holds for it.
     *
     * The reads endpoint only adds, so a correction made on the device — a
     * nudged time, a swapped pair, a deleted crossing — could never reach the
     * website by re-uploading: it would have added a lap instead of moving one.
     * The device is the authoritative timer for the chips it recorded, so it
     * restates the whole set and the server swaps its own rows for these.
     *
     * An empty list is meaningful: it means this chip has no crossings any more
     * (a cancelled entry), and the server's are removed.
     */
    /** The server has no corrections endpoint — it predates this app build.
     *  Distinct from a refusal, because there is nothing to retry: the caller
     *  stops asking instead of blocking the passes behind it forever. */
    public static final class UnsupportedByServer extends IOException {
        UnsupportedByServer(String message) { super(message); }
    }

    public boolean replaceReads(String epc, List<RaceStore.Passing> rows) throws IOException {
        StringBuilder json = new StringBuilder("{\"epc\":").append(jsonString(epc)).append(",\"reads\":[");
        for (int i = 0; i < rows.size(); i++) {
            RaceStore.Passing row = rows.get(i);
            if (i > 0) json.append(',');
            json.append("{\"read_at\":\"").append(iso.format(new Date(row.readAtMs))).append('"');
            if (row.rssi != null) json.append(",\"rssi\":").append(row.rssi);
            if (row.manual) json.append(",\"manual\":true");
            json.append('}');
        }
        json.append("],\"client_time\":\"").append(iso.format(new Date())).append("\"}");
        int code = post("/api/ingest/replace-reads", json.toString());
        if (code == 401) throw new IOException("server rejected reader token (401)");
        // 404 is the route itself missing, not this correction being wrong: the
        // server has not been updated to the build that has it.
        if (code == 404) throw new UnsupportedByServer("this server cannot take corrections yet");
        if (code < 200 || code >= 300) {
            throw new IOException("server rejected the correction (HTTP " + code + ")");
        }
        return true;
    }

    /** Uploads a locally recorded gun time. The phone is the authoritative timer,
     *  so we force the server to take this gun time even if it already had one
     *  (e.g. after a race restart re-guns the wave a few minutes later). */
    public boolean uploadWaveStart(String name, long startedAtMs) throws IOException {
        String json = "{\"name\":" + jsonString(name)
                + ",\"started_at\":\"" + iso.format(new Date(startedAtMs)) + "\""
                + ",\"client_time\":\"" + iso.format(new Date()) + "\""
                + ",\"force\":true}";
        int code = post("/api/ingest/wave-start", json);
        if (code == 401) throw new IOException("server rejected reader token (401)");
        // A gun time that fails to upload is the worst thing to lose quietly:
        // the website scores the whole wave from the wrong start, or not at all.
        if (code < 200 || code >= 300) throw new IOException("server rejected the gun time (HTTP " + code + ")");
        return true;
    }

    /** Tells the server the race was restarted: un-start every wave so the web
     *  stops showing it live, and (on Discard) drop the reads already uploaded.
     *  Without this a restart only ever cleared the phone. */
    public boolean resetRace(boolean clearReads) throws IOException {
        int code = post("/api/ingest/race-reset", "{\"clear_reads\":" + clearReads + "}");
        if (code == 401) throw new IOException("server rejected reader token (401)");
        if (code < 200 || code >= 300) throw new IOException("server rejected the reset (HTTP " + code + ")");
        return true;
    }

    /** Uploads a race photo (a data:image/...;base64 URL) for the public page. */
    public boolean uploadPhoto(String dataUrl) throws IOException {
        int code = post("/api/ingest/photo", "{\"photo_url\":" + jsonString(dataUrl) + "}");
        if (code == 401) throw new IOException("server rejected reader token (401)");
        return code >= 200 && code < 300;
    }

    /** Tells the website the operator finished the race, so it leaves the
     *  public live page and its clock stops. Results stay as uploaded until
     *  they are posted (finishRace). */
    public boolean endRace() throws IOException {
        int code = post("/api/ingest/race-ended", "{}");
        if (code == 401) throw new IOException("server rejected reader token (401)");
        return code >= 200 && code < 300;
    }

    /** "Live results" switched on or off on the device: off takes the race off
     *  the website's live page (and holds its on-course notifications) while
     *  it runs; on brings it back. Posting the results clears it either way. */
    public boolean setLive(boolean live) throws IOException {
        int code = post("/api/ingest/live", "{\"live\":" + live + "}");
        if (code == 401) throw new IOException("server rejected reader token (401)");
        return code >= 200 && code < 300;
    }

    /** Marks the race finished so it appears under the web's "Finished races".
     *  Sends the app's lap mode so the web computes single-crossing races the
     *  same way (no phantom laps from double reads). */
    public boolean finishRace(boolean recordLaps) throws IOException {
        int code = post("/api/ingest/finish", "{\"record_laps\":" + recordLaps + "}");
        if (code == 401) throw new IOException("server rejected reader token (401)");
        return code >= 200 && code < 300;
    }

    /** Uploads every racer's declared status (DNS/DNF/DSQ, empty = racing) so
     *  the web stops showing no-show racers as "On course". */
    public boolean uploadStatuses(List<RaceStore.Racer> racers) throws IOException {
        boolean ok = true;
        for (int from = 0; from < racers.size(); from += 200) {
            StringBuilder json = new StringBuilder("{\"statuses\":[");
            int to = Math.min(racers.size(), from + 200);
            for (int i = from; i < to; i++) {
                RaceStore.Racer r = racers.get(i);
                if (i > from) json.append(',');
                json.append("{\"bib\":").append(jsonString(r.bib))
                        .append(",\"status\":").append(jsonString(r.status));
                // Always sent, null included, so clearing a late start on the
                // tablet clears it on the website too. The server only reads
                // the key when it is present.
                json.append(",\"late_start\":")
                        .append(r.lateStartMs == null ? "null" : String.valueOf(r.lateStartMs.longValue()));
                json.append('}');
            }
            json.append("]}");
            int code = post("/api/ingest/racer-statuses", json.toString());
            if (code == 401) throw new IOException("server rejected reader token (401)");
            ok &= code >= 200 && code < 300;
        }
        return ok;
    }

    /**
     * Publishes this device's per-distance lap counts, so a checkpoint can cap
     * manual taps at how many times a rider passes. Lap targets are merge-filled
     * server-side and never overwrite the organizer's, so they go every time.
     *
     * `timing` carries the four settings the operator can change HERE, and is
     * null unless they actually did (Prefs.timingDirty). That distinction is the
     * whole point: sending them unconditionally meant a tablet which had not
     * re-synced pushed its stale copy over a change made on the website.
     *
     * `setHere` holds the lap counts the operator changed on this device
     * (Prefs.lapsPending): those do overwrite the website's.
     */
    public boolean uploadLapTargets(java.util.Map<String, Integer> laps, TimingSettings timing,
                                    java.util.Map<String, Integer> setHere) throws IOException {
        StringBuilder json = new StringBuilder("{");
        if (!setHere.isEmpty()) {
            json.append("\"set_laps\":").append(new org.json.JSONObject(setHere)).append(',');
        }
        if (timing != null) {
            json.append("\"record_laps\":").append(timing.recordLaps)
                    .append(",\"leader_ends_race\":").append(timing.leaderEndsRace)
                    .append(",\"suppress_secs\":").append(timing.suppressSecs)
                    .append(",\"min_lap_gap_secs\":").append(timing.lapGapSecs)
                    .append(',');
        }
        json.append("\"lap_targets\":{");
        boolean first = true;
        for (java.util.Map.Entry<String, Integer> e : laps.entrySet()) {
            if (e.getKey() == null || e.getKey().isEmpty()) continue;
            if (!first) json.append(',');
            json.append(jsonString(e.getKey())).append(':').append(e.getValue() == null ? 1 : e.getValue());
            first = false;
        }
        json.append("}}");
        int code = post("/api/ingest/lap-targets", json.toString());
        return code >= 200 && code < 300;
    }

    /**
     * Reports chips seen that match no racer, so the organizer can bind one from
     * the bot by waving it at the mat. These are NOT reads: they are never
     * scored or published, which is what lets them go up even while "Live
     * results" is off.
     */
    public boolean uploadSeen(java.util.List<String> epcs) throws IOException {
        if (epcs == null || epcs.isEmpty()) return true;
        StringBuilder json = new StringBuilder("{\"epcs\":[");
        for (int i = 0; i < epcs.size(); i++) {
            if (i > 0) json.append(',');
            json.append(jsonString(epcs.get(i)));
        }
        json.append("]}");
        int code = post("/api/ingest/seen", json.toString());
        return code >= 200 && code < 300;
    }

    /** Clears every read this checkpoint recorded on the server (fresh count). */
    public boolean clearReads() throws IOException {
        int code = post("/api/ingest/clear-reads", "{}");
        return code >= 200 && code < 300;
    }

    /** Downloads the start list JSON (racers, waves, timing settings). */
    public String downloadStartList() throws IOException {
        HttpURLConnection conn = open("/api/ingest/startlist", "GET");
        int code = conn.getResponseCode();
        String body = readBody(conn, code);
        conn.disconnect();
        if (code != 200) throw new IOException("HTTP " + code + ": " + body);
        return body;
    }

    /** Verifies server + token; returns the server's description of this reader. */
    public String ping() throws IOException {
        HttpURLConnection conn = open("/api/ingest/ping", "GET");
        int code = conn.getResponseCode();
        String body = readBody(conn, code);
        conn.disconnect();
        if (code != 200) throw new IOException("HTTP " + code + ": " + body);
        return body;
    }

    private int post(String path, String json) throws IOException {
        HttpURLConnection conn = open(path, "POST");
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        conn.setDoOutput(true);
        conn.setFixedLengthStreamingMode(body.length);
        OutputStream os = conn.getOutputStream();
        try {
            os.write(body);
        } finally {
            os.close();
        }
        int code = conn.getResponseCode();
        conn.disconnect();
        return code;
    }

    private static String readBody(HttpURLConnection conn, int code) throws IOException {
        InputStream is = code < 400 ? conn.getInputStream() : conn.getErrorStream();
        StringBuilder sb = new StringBuilder();
        if (is != null) {
            BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
            try {
                String line;
                while ((line = reader.readLine()) != null && sb.length() < 262144) sb.append(line);
            } finally {
                reader.close();
            }
        }
        return sb.toString();
    }

    private static String jsonString(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') sb.append('\\').append(c);
            else if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
            else sb.append(c);
        }
        return sb.append('"').toString();
    }

    /** Logs into the web account; returns the response JSON (token + user). */
    public static String login(String serverUrl, String email, String password) throws IOException {
        HttpURLConnection conn = openStatic(serverUrl, "/api/auth/login", "POST", null);
        byte[] body = ("{\"email\":" + jsonString(email) + ",\"password\":" + jsonString(password) + "}")
                .getBytes(StandardCharsets.UTF_8);
        conn.setDoOutput(true);
        conn.setFixedLengthStreamingMode(body.length);
        OutputStream os = conn.getOutputStream();
        try {
            os.write(body);
        } finally {
            os.close();
        }
        int code = conn.getResponseCode();
        String response = readBody(conn, code);
        conn.disconnect();
        if (code != 200) throw new IOException("HTTP " + code + ": " + response);
        return response;
    }

    /** Joins this race as a checkpoint using the short code shown on the web
     *  Manage tab (no login needed). Returns the response JSON, which carries a
     *  freshly-minted checkpoint reader token to pair this phone with. */
    public static String joinCheckpoint(String serverUrl, String code, String name, String jwt) throws IOException {
        HttpURLConnection conn = openStatic(serverUrl, "/api/join/checkpoint", "POST", jwt);
        byte[] body = ("{\"code\":" + jsonString(code) + ",\"name\":" + jsonString(name) + "}")
                .getBytes(StandardCharsets.UTF_8);
        conn.setDoOutput(true);
        conn.setFixedLengthStreamingMode(body.length);
        OutputStream os = conn.getOutputStream();
        try {
            os.write(body);
        } finally {
            os.close();
        }
        int code2 = conn.getResponseCode();
        String response = readBody(conn, code2);
        conn.disconnect();
        if (code2 < 200 || code2 >= 300) throw new IOException("HTTP " + code2 + ": " + response);
        return response;
    }

    /** Lists races this account may operate a checkpoint for (shared access). */
    public static String myCheckpoints(String serverUrl, String jwt) throws IOException {
        HttpURLConnection conn = openStatic(serverUrl, "/api/my/checkpoints", "GET", jwt);
        int code = conn.getResponseCode();
        String response = readBody(conn, code);
        conn.disconnect();
        if (code != 200) throw new IOException("HTTP " + code + ": " + response);
        return response;
    }

    /** Mints a checkpoint reader token for a race the account is authorized for
     *  (organizer or shared operator). Returns the response JSON with the token. */
    public static String checkpointToken(String serverUrl, String jwt, int contestId, String name)
            throws IOException {
        HttpURLConnection conn = openStatic(serverUrl, "/api/contests/" + contestId + "/checkpoint-token", "POST", jwt);
        byte[] body = ("{\"name\":" + jsonString(name) + "}").getBytes(StandardCharsets.UTF_8);
        conn.setDoOutput(true);
        conn.setFixedLengthStreamingMode(body.length);
        OutputStream os = conn.getOutputStream();
        try {
            os.write(body);
        } finally {
            os.close();
        }
        int code = conn.getResponseCode();
        String response = readBody(conn, code);
        conn.disconnect();
        if (code < 200 || code >= 300) throw new IOException("HTTP " + code + ": " + response);
        return response;
    }

    /** Lists the account's races (each carries its app pairing token). */
    public static String myRaces(String serverUrl, String jwt) throws IOException {
        HttpURLConnection conn = openStatic(serverUrl, "/api/my/races", "GET", jwt);
        int code = conn.getResponseCode();
        String response = readBody(conn, code);
        conn.disconnect();
        if (code != 200) throw new IOException("HTTP " + code + ": " + response);
        return response;
    }

    private static HttpURLConnection openStatic(String serverUrl, String path, String method,
                                                String bearer) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(serverUrl.replaceAll("/+$", "") + path).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(15_000);
        conn.setRequestProperty("Content-Type", "application/json");
        if (bearer != null) conn.setRequestProperty("Authorization", "Bearer " + bearer);
        return conn;
    }

    private HttpURLConnection open(String path, String method) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(serverUrl + path).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(15_000);
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("X-Reader-Token", readerToken);
        return conn;
    }
}
