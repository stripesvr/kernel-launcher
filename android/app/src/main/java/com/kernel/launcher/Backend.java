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
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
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
    private final ExecutorService pool = Executors.newSingleThreadExecutor();
    private final Map<String, Job> jobs = new HashMap<>();

    /** Per-game working state, carried across the download/verify/extract/run steps. */
    private static final class Job {
        File zip;
        File dir;
        String entry;
        Process proc;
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
        Job j = jobs.get(gid);
        if (j == null) {
            j = new Job();
            jobs.put(gid, j);
        }
        return j;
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
                        if (out.contains("uid=0")) { granted = true; break; }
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

    @JavascriptInterface
    public void task(final String id, final String arg) {
        pool.execute(() -> {
            try {
                JSONObject a = new JSONObject(arg);
                String kind = a.getString("kind");
                JSONObject g = a.getJSONObject("game");
                JSONObject v = a.optJSONObject("version");
                Job j = job(g.getString("id"));
                switch (kind) {
                    case "download": download(j, g.getString("id"), v); break;
                    case "verify":   verify(j, v); break;
                    case "extract":  extract(j, g.getString("id"), v); break;
                    case "run":      run(j); break;
                    case "wait":     awaitReady(j); break;
                    default:         Thread.sleep(150);
                }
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
                Job j = jobs.get(a.getJSONObject("game").getString("id"));
                if (j != null && j.proc != null && j.proc.isAlive()) j.proc.destroy();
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
        j.zip = new File(packDir(gid), "mods-" + safe(v.getString("version")) + ".zip");
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(true);
        c.setConnectTimeout(20000);
        c.setReadTimeout(60000);
        c.connect();
        if (c.getResponseCode() / 100 != 2) {
            throw new Exception("Download failed (HTTP " + c.getResponseCode() + ")");
        }
        try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(j.zip)) {
            copy(in, out);
        } finally {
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
                File out = new File(j.dir, e.getName());
                if (!out.getCanonicalPath().startsWith(canonicalRoot)) {
                    throw new Exception("Refusing unsafe path in zip: " + e.getName());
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
        if (j.entry == null || j.entry.isEmpty()) throw new Exception("This pack has no run.sh");
    }

    private void run(Job j) throws Exception {
        if (j.dir == null || j.entry == null) throw new Exception("Pack is not ready");
        File script = new File(j.dir, j.entry);
        if (!script.exists()) throw new Exception("run.sh is missing from the pack");
        // Hand the pack's run.sh to the root shell. The script stages its own files
        // and starts the game itself.
        String cmd = "sh " + shQuote(script.getAbsolutePath());
        j.proc = new ProcessBuilder("su", "-c", cmd).redirectErrorStream(true).start();

        final Process p = j.proc;
        final StringBuilder log = j.log;
        Thread reader = new Thread(() -> {
            try (BufferedReader br = new BufferedReader(new InputStreamReader(p.getInputStream()))) {
                String line;
                while ((line = br.readLine()) != null) {
                    synchronized (log) { log.append(line).append('\n'); }
                }
            } catch (Exception ignored) { }
        });
        reader.setDaemon(true);
        reader.start();

        // Let the UI move to the "waiting" step once the script is clearly under way,
        // or report a failure if it exits with an error first.
        long deadline = System.currentTimeMillis() + 12000;
        while (System.currentTimeMillis() < deadline) {
            if (marker(log, "armed") || marker(log, "starting") || marker(log, "injection")) return;
            if (!p.isAlive()) {
                if (p.exitValue() != 0) throw new Exception(tail(log));
                return;
            }
            Thread.sleep(150);
        }
    }

    private void awaitReady(Job j) throws Exception {
        if (j.proc == null) return;
        long deadline = System.currentTimeMillis() + 240000;
        while (System.currentTimeMillis() < deadline) {
            if (marker(j.log, "injection ok") || marker(j.log, "injected")) return;
            if (!j.proc.isAlive()) {
                if (j.proc.exitValue() != 0 && !marker(j.log, "ok")) throw new Exception(tail(j.log));
                return;
            }
            Thread.sleep(300);
        }
        // Still running after the script's own timeout: treat as started.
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
