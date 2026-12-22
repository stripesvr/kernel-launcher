package com.kernel.launcher;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * What the UI asks the device to do. The web UI calls these through the shim in
 * native.js. Each mod pack is a .zip containing a run.sh; starting a game means:
 * download the zip, check its sha256, unzip it, and run its run.sh as root. The
 * run.sh (supplied by the pack) does the game-specific work and launches the game.
 */
public class Backend {

    private final Context ctx;
    private final WebView web;
    private volatile String su = "su";          // the su path that last answered
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Map<String, Job> jobs = new ConcurrentHashMap<>();

    /** Per-game working state, carried across the download/verify/extract/run steps. */
    private static final class Job {
        File zip;
        File dir;
        String entry;
        volatile Process proc;
        volatile boolean cancelled;
        volatile long lastOutput;
        final StringBuilder log = new StringBuilder();
    }

    Backend(Context c, WebView w) {
        ctx = c;
        web = w;
    }

    // ---- resolving the JS promises ----

    private void settle(String id, boolean ok, String rawJsArg) {
        final String arg = rawJsArg == null ? "null" : rawJsArg;
        web.post(() -> web.evaluateJavascript(
                "window.__klResolve(" + quote(id) + "," + ok + "," + arg + ")", null));
    }

    private void ok(String id) {
        settle(id, true, null);
    }

    private void okJson(String id, String json) {
        settle(id, true, quote(json));
    }

    private void okBool(String id, boolean value) {
        settle(id, true, value ? "true" : "false");
    }

    private void fail(String id, String message) {
        settle(id, false, quote(message == null ? "failed" : message));
    }

    private Job job(String gid) {
        return jobs.computeIfAbsent(gid, k -> new Job());
    }

    /**
     * Failures carry a code in front so the UI knows what to offer:
     * NOROOT, MISSING, BADPACK, FAILED, STUCK or CANCELLED.
     */
    private static Exception err(String code, String message) {
        return new Exception(code + ": " + message);
    }

    private static void check(Job j) throws Exception {
        if (j.cancelled) throw err("CANCELLED", "Cancelled");
    }

    private boolean hasRoot() {
        Process p = null;
        try {
            p = new ProcessBuilder(su, "-c", "id").redirectErrorStream(true).start();
            return p.waitFor(20, TimeUnit.SECONDS) && readAll(p.getInputStream()).contains("uid=0");
        } catch (Exception e) {
            return false;
        } finally {
            if (p != null) p.destroy();
        }
    }

    /** Ends a start script that is still going, including the root shell behind su. */
    private void kill(Job j) {
        Process p = j.proc;
        if (p == null || !p.isAlive()) return;
        if (j.dir != null && j.entry != null) {
            try {
                String path = new File(j.dir, j.entry).getAbsolutePath();
                // the script and everything it started, children first
                String cmd = "t(){ for c in $(pgrep -P $1); do t $c; done; kill $1 2>/dev/null; }; "
                        + "for p in $(pgrep -f " + shQuote(path) + "); do [ $p != $$ ] && t $p; done";
                Process k = new ProcessBuilder(su, "-c", cmd)
                        .redirectErrorStream(true).start();
                k.waitFor(5, TimeUnit.SECONDS);
                k.destroy();
            } catch (Exception ignored) { }
        }
        p.destroy();
    }

    // ---- bridge methods ----

    @JavascriptInterface
    public void info(final String id, String arg) {
        pool.execute(() -> {
            try {
                JSONObject o = new JSONObject();
                o.put("device", Build.MODEL == null ? "Android device" : Build.MODEL);
                o.put("android", Build.VERSION.RELEASE);
                o.put("kernel", String.valueOf(System.getProperty("os.version")));
                o.put("manager", managerName());
                okJson(id, o.toString());
            } catch (Exception e) {
                fail(id, e.getMessage());
            }
        });
    }

    /** Root managers we know how to open, in the order we look for them. */
    private static final String[][] MANAGERS = {
            {"com.sukisu.ultra", "SukiSU Ultra"},
            {"io.github.sukisu.ultra", "SukiSU Ultra"},
            {"com.sukisu.manager", "SukiSU"},
            {"me.weishu.kernelsu", "KernelSU"},
            {"com.rifsxd.ksunext", "KernelSU Next"},
            {"com.topjohnwu.magisk", "Magisk"},
            {"io.github.vvb2060.magisk", "Magisk"},
    };
    /** Places a su binary can live. KernelSU-style managers answer on the first one. */
    private static final String[] SU_PATHS = {
            "su", "/system/bin/su", "/system/xbin/su", "/sbin/su", "/debug_ramdisk/su",
            "/data/adb/ksu/bin/su", "/data/adb/su/bin/su"};

    private String managerPackage() {
        PackageManager pm = ctx.getPackageManager();
        for (String[] m : MANAGERS) {
            try {
                pm.getPackageInfo(m[0], 0);
                return m[0];
            } catch (PackageManager.NameNotFoundException ignored) { }
        }
        return null;
    }

    private String managerName() {
        String pkg = managerPackage();
        if (pkg == null) return "none found";
        for (String[] m : MANAGERS) if (m[0].equals(pkg)) return m[1];
        return pkg;
    }

    @JavascriptInterface
    public void requestRoot(final String id, String arg) {
        pool.execute(() -> {
            JSONObject res = new JSONObject();
            try {
                StringBuilder why = new StringBuilder();
                boolean granted = false;
                for (String su : SU_PATHS) {
                    try {
                        // The root manager is asked here. KernelSU-family managers only
                        // answer for apps switched on in their Superuser list; Magisk asks.
                        Process p = new ProcessBuilder(su, "-c", "id").redirectErrorStream(true).start();
                        if (!p.waitFor(60, TimeUnit.SECONDS)) {
                            p.destroy();
                            why.append(su).append(": no answer in 60s; ");
                            continue;
                        }
                        String out = readAll(p.getInputStream()).trim();
                        if (out.contains("uid=0")) { granted = true; this.su = su; break; }
                        why.append(su).append(": ").append(out.isEmpty() ? "exit " + p.exitValue() : firstLine(out)).append("; ");
                    } catch (Exception e) {
                        // not at this path; try the next one
                    }
                }
                res.put("ok", granted);
                res.put("manager", managerName());
                res.put("canOpen", managerPackage() != null);
                res.put("detail", granted ? "" : (why.length() == 0 ? "No su binary found" : why.toString().trim()));
                okJson(id, res.toString());
            } catch (Exception e) {
                fail(id, e.getMessage());
            }
        });
    }

    /** Opens the root manager app so the user can switch this app on. */
    @JavascriptInterface
    public void openManager(final String id, String arg) {
        pool.execute(() -> {
            try {
                String pkg = managerPackage();
                Intent i = pkg == null ? null : ctx.getPackageManager().getLaunchIntentForPackage(pkg);
                if (i == null) { okBool(id, false); return; }
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
                okBool(id, true);
            } catch (Exception e) {
                okBool(id, false);
            }
        });
    }

    /** A quick "do we still have root?" for when the app comes back to the front. */
    @JavascriptInterface
    public void checkRoot(final String id, String arg) {
        pool.execute(() -> okBool(id, hasRoot()));
    }

    @JavascriptInterface
    public void task(final String id, final String arg) {
        pool.execute(() -> {
            try {
                JSONObject a = new JSONObject(arg);
                String kind = a.getString("kind");
                String gid = a.getJSONObject("game").getString("id");
                JSONObject v = a.optJSONObject("version");
                if (kind.equals("download")) {          // a new attempt drops whatever was left
                    Job old = jobs.remove(gid);
                    if (old != null) { old.cancelled = true; kill(old); }
                }
                Job j = job(gid);
                switch (kind) {
                    case "download": download(j, gid, v); break;
                    case "verify":   verify(j, v); break;
                    case "extract":  extract(j, gid, v); break;
                    case "run":      run(j, gid, v); break;
                    case "wait":     awaitReady(j); break;
                    default:         Thread.sleep(150);
                }
                check(j);
                ok(id);
            } catch (Exception e) {
                fail(id, e.getMessage());
            }
        });
    }

    @JavascriptInterface
    public void stop(final String id, final String arg) {
        pool.execute(() -> {
            try {
                JSONObject a = new JSONObject(arg);
                Job j = jobs.remove(a.getJSONObject("game").getString("id"));
                if (j != null) { j.cancelled = true; kill(j); }
                ok(id);
            } catch (Exception e) {
                fail(id, e.getMessage());
            }
        });
    }

    // ---- the steps ----

    private File packDir(String gid) {
        File d = new File(ctx.getFilesDir(), "packs/" + safe(gid));
        d.mkdirs();
        return d;
    }

    private void download(Job j, String gid, JSONObject v) throws Exception {
        String url = v.getString("zip");
        File zip = new File(packDir(gid), "mods-" + safe(v.getString("version")) + ".zip");
        File part = new File(packDir(gid), zip.getName() + "." + System.nanoTime() + ".part");
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(true);
        c.setConnectTimeout(20000);
        c.setReadTimeout(60000);
        c.connect();
        if (c.getResponseCode() / 100 != 2) {
            throw new Exception("Download failed (HTTP " + c.getResponseCode() + ")");
        }
        try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(part)) {
            byte[] buf = new byte[65536];
            int r;
            while ((r = in.read(buf)) > 0) {
                check(j);
                out.write(buf, 0, r);
            }
            out.flush();
            check(j);
            zip.delete();
            if (!part.renameTo(zip)) throw new Exception("Could not save the download");
            j.zip = zip;
        } finally {
            part.delete();
            c.disconnect();
        }
    }

    private void verify(Job j, JSONObject v) throws Exception {
        String want = v == null ? "" : v.optString("sha256", "");
        if (want.isEmpty()) return;                 // nothing recorded to check against
        if (j.zip == null || !j.zip.exists()) throw new Exception("Nothing downloaded to verify");
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new java.io.FileInputStream(j.zip)) {
            byte[] buf = new byte[65536];
            int r;
            while ((r = in.read(buf)) > 0) md.update(buf, 0, r);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest()) sb.append(String.format(Locale.US, "%02x", b));
        if (!sb.toString().equalsIgnoreCase(want)) {
            throw new Exception("Checksum does not match; download may be corrupt");
        }
    }

    private void extract(Job j, String gid, JSONObject v) throws Exception {
        if (j.zip == null || !j.zip.exists()) throw new Exception("Nothing downloaded to extract");
        j.dir = new File(packDir(gid), safe(v.getString("version")));
        deleteTree(j.dir);
        j.dir.mkdirs();
        String canonicalRoot = j.dir.getCanonicalPath() + File.separator;
        try (ZipInputStream zin = new ZipInputStream(new java.io.FileInputStream(j.zip))) {
            ZipEntry e;
            while ((e = zin.getNextEntry()) != null) {
                check(j);
                File out = new File(j.dir, e.getName());
                if (!out.getCanonicalPath().startsWith(canonicalRoot)) {
                    throw err("BADPACK", "Refusing unsafe path in zip: " + e.getName());
                }
                if (e.isDirectory()) {
                    out.mkdirs();
                } else {
                    File parent = out.getParentFile();
                    if (parent != null) parent.mkdirs();
                    try (OutputStream os = new FileOutputStream(out)) {
                        copy(zin, os);
                    }
                }
                zin.closeEntry();
            }
        }
        j.entry = v.optString("entry", "");
        if (j.entry.isEmpty()) j.entry = findRunSh(j.dir, j.dir.getPath().length() + 1);
        if (j.entry == null || j.entry.isEmpty()) throw err("BADPACK", "This pack has no run.sh");
        new File(j.dir, READY).createNewFile();     // only a finished unpack is ever run
    }

    private static final String READY = ".kl-ready";

    private void run(Job j, String gid, JSONObject v) throws Exception {
        // After the app has been closed nothing is in memory, so find the pack on disk again.
        if (j.dir == null || j.entry == null) {
            File dir = new File(packDir(gid), safe(v.getString("version")));
            if (!new File(dir, READY).exists()) throw err("MISSING", "The pack is not on this device");
            String entry = v.optString("entry", "");
            if (entry.isEmpty()) entry = findRunSh(dir, dir.getPath().length() + 1);
            if (entry == null || entry.isEmpty()) throw err("BADPACK", "This pack has no run.sh");
            j.dir = dir;
            j.entry = entry;
        }
        File script = new File(j.dir, j.entry);
        if (!script.exists()) throw err("MISSING", "run.sh is missing from the pack");
        if (!hasRoot()) throw err("NOROOT", "Root was refused");
        check(j);
        kill(j);
        // A new buffer each time, so an old run's "injected" cannot count for this one.
        final StringBuilder log = j.log;
        synchronized (log) { log.setLength(0); }
        j.lastOutput = System.currentTimeMillis();
        // Hand the pack's run.sh to the root shell. The script stages its own files
        // and starts the game itself.
        String cmd = "sh " + shQuote(script.getAbsolutePath());
        try {
            j.proc = new ProcessBuilder(su, "-c", cmd).redirectErrorStream(true).start();
        } catch (IOException e) {
            throw err("NOROOT", "su could not be started");
        }
        if (j.cancelled) {                      // Cancel arrived while su was starting
            kill(j);
            check(j);
        }

        final Process p = j.proc;
        Thread reader = new Thread(() -> {
            try (BufferedReader br = new BufferedReader(new InputStreamReader(p.getInputStream()))) {
                String line;
                while ((line = br.readLine()) != null) {
                    if (j.proc != p) break;
                    synchronized (log) { log.append(line).append('\n'); }
                    j.lastOutput = System.currentTimeMillis();
                }
            } catch (Exception ignored) { }
        });
        reader.setDaemon(true);
        reader.start();

        // Let the UI move to the "waiting" step once the script is clearly under way,
        // or report a failure if it exits with an error first.
        long deadline = System.currentTimeMillis() + 12000;
        while (System.currentTimeMillis() < deadline) {
            check(j);
            if (marker(log, "armed") || marker(log, "starting") || marker(log, "injection")) return;
            if (!p.isAlive()) {
                reader.join(1000);
                if (p.exitValue() != 0) throw scriptFailure(j);
                return;
            }
            Thread.sleep(150);
        }
    }

    private Exception scriptFailure(Job j) {
        return hasRoot() ? err("FAILED", tail(j.log)) : err("NOROOT", "Root went away while run.sh was running");
    }

    /** Waits for run.sh to report success. Silence or too long is reported, never assumed fine. */
    private void awaitReady(Job j) throws Exception {
        Process p = j.proc;
        if (p == null) return;
        long start = System.currentTimeMillis(), rootCheck = start;
        while (true) {
            check(j);
            if (marker(j.log, "injection ok") || marker(j.log, "injected")) return;
            if (!p.isAlive()) {
                Thread.sleep(300);                      // let the last lines arrive
                if (marker(j.log, "injection ok") || marker(j.log, "injected")) return;
                if (p.exitValue() != 0) throw scriptFailure(j);
                return;
            }
            long now = System.currentTimeMillis();
            if (now - rootCheck > 20000) {
                rootCheck = now;
                if (!hasRoot()) throw err("NOROOT", "Root went away while run.sh was running");
            }
            if (now - Math.max(j.lastOutput, start) > 60000 || now - start > 180000) {
                boolean quiet;
                synchronized (j.log) { quiet = j.log.toString().trim().isEmpty(); }
                throw err("STUCK", quiet ? "No output from run.sh" : tail(j.log));
            }
            Thread.sleep(300);
        }
    }

    // ---- helpers ----

    private static boolean marker(StringBuilder log, String needle) {
        synchronized (log) {
            return log.toString().toLowerCase(Locale.US).contains(needle);
        }
    }

    private static String tail(StringBuilder log) {
        String s;
        synchronized (log) { s = log.toString().trim(); }
        if (s.isEmpty()) return "The start script reported an error";
        String[] lines = s.split("\n");
        StringBuilder out = new StringBuilder();
        for (int i = Math.max(0, lines.length - 3); i < lines.length; i++) {
            if (out.length() > 0) out.append(" / ");
            out.append(lines[i].trim());
        }
        String t = out.toString();
        return t.length() > 300 ? t.substring(t.length() - 300) : t;
    }

    private static String findRunSh(File dir, int cut) {
        File[] kids = dir.listFiles();
        if (kids == null) return null;
        for (File f : kids) if (f.isFile() && f.getName().equals("run.sh")) {
            return f.getPath().substring(cut);
        }
        for (File f : kids) if (f.isDirectory()) {
            String hit = findRunSh(f, cut);
            if (hit != null) return hit;
        }
        return null;
    }

    private static void copy(InputStream in, OutputStream out) throws Exception {
        byte[] buf = new byte[65536];
        int r;
        while ((r = in.read(buf)) > 0) out.write(buf, 0, r);
        out.flush();
    }

    private static String readAll(InputStream in) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(in))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
        }
        return sb.toString();
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTree(k);
        }
        f.delete();
    }

    private static String safe(String s) {
        return s.replaceAll("[^A-Za-z0-9._-]", "_");
    }

    private static String firstLine(String s) {
        int n = s.indexOf('\n');
        String t = n < 0 ? s : s.substring(0, n);
        return t.length() > 120 ? t.substring(0, 120) : t;
    }

    private static String shQuote(String s) {
        return "'" + s.replace("'", "'\\''") + "'";
    }

    private static String quote(String s) {
        if (s == null) return "\"\"";
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':  sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format(Locale.US, "\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.append('"').toString();
    }
}
