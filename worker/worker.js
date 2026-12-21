// Kernel Launcher upload gate (Cloudflare Worker).
//
// GitHub Pages cannot check who is visiting, so the upload page lives here instead.
// Every request is checked against ALLOWED_IPS on the server. Anyone else gets a plain
// 404, the same as for an address that does not exist. The allowed address and the
// GitHub token are Worker secrets: they are never in this file, the repo or any page.
//
// Secrets (set with `npx wrangler secret put NAME`):  ALLOWED_IPS, GITHUB_TOKEN
// Variables (wrangler.toml):                           REPO, BRANCH

const API = "https://api.github.com";
const MAX_ZIP = 100 * 1024 * 1024;   // Cloudflare's request limit on the free plan
const MAX_ICON = 3 * 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9-]{0,62}$/, VERSION = /^\d+(\.\d+){0,3}$/, PACKAGE = /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/;

const json = (o, status = 200) => new Response(JSON.stringify(o), {status, headers: {"content-type": "application/json", "cache-control": "no-store"}});
const notFound = () => new Response("Not found", {status: 404, headers: {"content-type": "text/plain"}});
const fail = (message, status = 400) => { const e = new Error(message); e.status = status; return e; };

function allowed(ip, env){
  return String(env.ALLOWED_IPS || "").split(",").map(s => s.trim()).filter(Boolean)
    .some(e => e.endsWith("*") ? ip.startsWith(e.slice(0, -1)) : ip === e);
}
const b64 = s => { const b = new TextEncoder().encode(s); let t = ""; for (let i = 0; i < b.length; i += 0x8000) t += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(t); };
const unb64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, "")), c => c.charCodeAt(0)));
const versionKey = v => v.split(".").map(Number);
const byVersionDesc = (a, b) => { const x = versionKey(a.version), y = versionKey(b.version); for (let i = 0; i < 4; i++){ const d = (y[i] || 0) - (x[i] || 0); if (d) return d; } return 0; };

// Version numbers that were published and then deleted. A headset only compares numbers, so if one
// came back with a different zip, everyone who had the old one would silently keep it.
const retired = (data, id, version) => !!data.removed && Object.hasOwn(data.removed, id) && data.removed[id].includes(version);
const RETIRED = v => "v" + v + " was published before and deleted. Use a new number, or headsets that still have the old one will not get this one";

function gh(env, path, init = {}){
  return fetch(path.startsWith("http") ? path : API + path, {...init, headers: {
    authorization: "Bearer " + env.GITHUB_TOKEN, accept: "application/vnd.github+json",
    "user-agent": "kernel-launcher-upload", "x-github-api-version": "2022-11-28", ...(init.headers || {})}});
}
async function ok(r, what){
  if (r.ok) return r;
  let detail = ""; try { detail = (await r.json()).message || ""; } catch(e){}
  throw fail("GitHub refused to " + what + " (" + r.status + (detail ? ": " + detail : "") + ")", 502);
}
async function fileSha(env, path){
  const r = await gh(env, "/repos/" + env.REPO + "/contents/" + path + "?ref=" + env.BRANCH);
  return r.status === 404 ? null : (await (await ok(r, "read " + path)).json()).sha;
}
async function readCatalog(env){
  const path = "/repos/" + env.REPO + "/contents/games.json?ref=" + env.BRANCH;
  const r = await gh(env, path);
  if (r.status === 404) return {data: {schema: 1, games: []}, sha: null};
  const meta = await (await ok(r, "read games.json")).json();
  const text = meta.content ? unb64(meta.content)   // files over 1 MB come back without content
    : await (await ok(await gh(env, path, {headers: {accept: "application/vnd.github.raw+json"}}), "read games.json")).text();
  const data = JSON.parse(text);
  data.games = data.games || [];
  return {data, sha: meta.sha};
}
function putFile(env, path, content64, message, sha){
  return gh(env, "/repos/" + env.REPO + "/contents/" + path, {method: "PUT",
    body: JSON.stringify({message, content: content64, branch: env.BRANCH, ...(sha ? {sha} : {})})})
    .then(r => ok(r, "write " + path));
}

// The zip is stored as a GitHub Release asset: it is streamed straight through, so it
// never sits in the Worker's memory and never bloats the repository's history.
async function uploadZip(request, env, url){
  const id = url.searchParams.get("id") || "", version = url.searchParams.get("version") || "";
  const length = +request.headers.get("content-length");
  if (!ID.test(id) || !VERSION.test(version)) throw fail("Bad game id or version");
  if (!length || !request.body) throw fail("No zip received");
  if (length > MAX_ZIP) throw fail("Zip is over 100 MB", 413);
  const {data} = await readCatalog(env);
  const game = data.games.find(g => g.id === id);
  if (game && game.versions.some(v => v.version === version)) throw fail("v" + version + " is already published; versions are never overwritten", 409);
  if (retired(data, id, version)) throw fail(RETIRED(version), 409);

  const tag = id + "-v" + version, asset = "mods-" + version + ".zip", repo = "/repos/" + env.REPO;
  let r = await gh(env, repo + "/releases/tags/" + tag), rel;
  if (r.status === 404){
    r = await gh(env, repo + "/releases", {method: "POST", body: JSON.stringify({tag_name: tag, target_commitish: env.BRANCH,
      name: (url.searchParams.get("name") || id) + " mods v" + version})});
    rel = await (await ok(r, "create the release")).json();
  } else {
    rel = await (await ok(r, "read the release")).json();
    for (const a of rel.assets || []) if (a.name === asset) await ok(await gh(env, repo + "/releases/assets/" + a.id, {method: "DELETE"}), "replace the half-uploaded zip");
  }
  const body = typeof FixedLengthStream === "undefined" ? await request.arrayBuffer() : request.body.pipeThrough(new FixedLengthStream(length));
  r = await gh(env, rel.upload_url.replace(/\{.*$/, "") + "?name=" + asset, {method: "POST", body,
    headers: {"content-type": "application/zip", "content-length": String(length)}});
  const done = await (await ok(r, "store the zip")).json();
  return json({url: done.browser_download_url, size: done.size});
}

async function publish(request, env){
  const b = await request.json();
  const id = String(b.id || ""), version = String(b.version || "");
  if (!ID.test(id) || !VERSION.test(version)) throw fail("Bad game id or version");
  if (!String(b.zip || "").startsWith("https://github.com/" + env.REPO + "/releases/download/")) throw fail("Zip was not uploaded through this page");
  if (b.package && !PACKAGE.test(b.package)) throw fail("Package must look like com.studio.game");

  let cover = null;
  if (b.icon && b.icon.data){
    const ext = String(b.icon.ext || "").toLowerCase();
    if (!["png", "jpg", "jpeg", "webp", "svg"].includes(ext)) throw fail("Icon must be png, jpg, webp or svg");
    if (b.icon.data.length > MAX_ICON * 1.4) throw fail("Icon is over 3 MB", 413);
    cover = "games/" + id + "/cover." + ext;
    await putFile(env, cover, b.icon.data, "Icon for " + (b.name || id), await fileSha(env, cover));
  }
  const {data, sha} = await readCatalog(env);
  if (retired(data, id, version)) throw fail(RETIRED(version), 409);
  let game = data.games.find(g => g.id === id);
  if (!game){
    if (!b.name) throw fail("A new game needs a name");
    game = {id, name: "", package: "", description: "", cover: "", versions: []};
    data.games.push(game);
  }
  if (game.versions.some(v => v.version === version)) throw fail("v" + version + " is already published", 409);
  if (b.name) game.name = String(b.name).slice(0, 80);
  if (b.package) game.package = b.package;
  if (b.description != null && b.description !== "") game.description = String(b.description).slice(0, 300);
  if (cover) game.cover = cover;
  game.versions.push({version, date: new Date().toISOString().slice(0, 10), zip: b.zip, size: +b.size || 0,
    sha256: /^[0-9a-f]{64}$/.test(b.sha256 || "") ? b.sha256 : "",
    entry: /^[^\0]{1,200}$/.test(b.entry || "") && /(^|\/)run\.sh$/.test(b.entry) ? b.entry : "",
    notes: (b.notes || []).map(n => String(n).slice(0, 200)).filter(Boolean).slice(0, 20),
    files: (b.files || []).slice(0, 500).map(f => ({name: String(f.name).slice(0, 200), size: +f.size || 0}))});
  game.versions.sort(byVersionDesc);
  await putFile(env, "games.json", b64(JSON.stringify(data, null, 2) + "\n"), game.name + " v" + version, sha);
  return json({ok: true, game: game.name, version});
}

// The app's own APK. Same idea as a mod version: stored as a release asset, its
// version recorded in games.json under "app", never overwritten.
async function uploadApk(request, env, url){
  const version = url.searchParams.get("version") || "";
  const length = +request.headers.get("content-length");
  if (!VERSION.test(version)) throw fail("Bad version");
  if (!length || !request.body) throw fail("No APK received");
  if (length > MAX_ZIP) throw fail("APK is over 100 MB", 413);
  const {data} = await readCatalog(env);
  if (data.app && (data.app.versions || []).some(v => v.version === version)) throw fail("App v" + version + " is already published; versions are never overwritten", 409);
  const tag = "app-v" + version, asset = "kernel-launcher-" + version + ".apk", repo = "/repos/" + env.REPO;
  let r = await gh(env, repo + "/releases/tags/" + tag), rel;
  if (r.status === 404){
    r = await gh(env, repo + "/releases", {method: "POST", body: JSON.stringify({tag_name: tag, target_commitish: env.BRANCH, name: "Kernel Launcher v" + version})});
    rel = await (await ok(r, "create the release")).json();
  } else {
    rel = await (await ok(r, "read the release")).json();
    for (const a of rel.assets || []) if (a.name === asset) await ok(await gh(env, repo + "/releases/assets/" + a.id, {method: "DELETE"}), "replace the half-uploaded APK");
  }
  const body = typeof FixedLengthStream === "undefined" ? await request.arrayBuffer() : request.body.pipeThrough(new FixedLengthStream(length));
  r = await gh(env, rel.upload_url.replace(/\{.*$/, "") + "?name=" + asset, {method: "POST", body,
    headers: {"content-type": "application/vnd.android.package-archive", "content-length": String(length)}});
  const done = await (await ok(r, "store the APK")).json();
  return json({url: done.browser_download_url, size: done.size});
}

async function publishApp(request, env){
  const b = await request.json();
  const version = String(b.version || "");
  if (!VERSION.test(version)) throw fail("Bad version");
  if (!String(b.apk || "").startsWith("https://github.com/" + env.REPO + "/releases/download/")) throw fail("APK was not uploaded through this page");
  const {data, sha} = await readCatalog(env);
  if (!data.app || !Array.isArray(data.app.versions)) data.app = {versions: []};
  if (data.app.versions.some(v => v.version === version)) throw fail("App v" + version + " is already published", 409);
  data.app.versions.push({version, date: new Date().toISOString().slice(0, 10), apk: b.apk, size: +b.size || 0,
    sha256: /^[0-9a-f]{64}$/.test(b.sha256 || "") ? b.sha256 : "",
    notes: (b.notes || []).map(n => String(n).slice(0, 200)).filter(Boolean).slice(0, 20)});
  data.app.versions.sort(byVersionDesc);
  await putFile(env, "games.json", b64(JSON.stringify(data, null, 2) + "\n"), "App v" + version, sha);
  return json({ok: true, version});
}

// Deleting a mod. The catalog is rewritten first, because it is what the launcher and
// the website read. Then the files behind it go: each version's release, and the game's
// icon. Only things made for that exact game and version (by this page or by
// tools/add_game.py) are ever touched, and never anything the catalog still points at.
const COVER = /^cover\.(png|jpe?g|webp|svg)$/, NUMS = /^\d+(\.\d+){0,9}$/;
const INLINE = 8;   // versions cleaned up per request, to stay inside the Worker's limit on GitHub calls
const used = (data, s) => JSON.stringify(data).includes(s);
function missing(r, also){   // GitHub says it is already gone
  if (r.status !== 404 && r.status !== also) return false;
  if (r.body) r.body.cancel().catch(() => {});   // the reply is not read, so free its connection
  return true;
}

// One version's zip: the asset "mods-<version>.zip" on the release tagged "<id>-v<version>".
async function dropRelease(env, id, version, data){
  const repo = "/repos/" + env.REPO, tag = id + "-v" + version, asset = "mods-" + version + ".zip";
  if (used(data, "/releases/download/" + tag + "/" + asset + '"')) return;
  let r = await gh(env, repo + "/releases/tags/" + tag);
  if (!missing(r)){
    const rel = await (await ok(r, "read the release " + tag)).json(), all = rel.assets || [];
    const mine = all.filter(a => a.name === asset);
    if (mine.length < all.length){   // the release holds something else as well: take out only the zip
      for (const a of mine){
        r = await gh(env, repo + "/releases/assets/" + a.id, {method: "DELETE"});
        if (!missing(r)) await ok(r, "delete " + asset);
      }
      return;
    }
    r = await gh(env, repo + "/releases/" + rel.id, {method: "DELETE"});
    if (!missing(r)) await ok(r, "delete the release " + tag);
  }
  r = await gh(env, repo + "/git/refs/tags/" + tag, {method: "DELETE"});
  if (!missing(r, 422)) await ok(r, "delete the tag " + tag);
}

// Files kept in the repository for a game: its icon, and zips put there by tools/add_game.py.
async function dropFiles(env, id, data, versions, covers, why){
  const dir = "/repos/" + env.REPO + "/contents/games/" + id, zips = versions.map(v => "mods-" + v + ".zip");
  const r = await gh(env, dir + "?ref=" + env.BRANCH);
  if (missing(r)) return;
  const list = await (await ok(r, "list games/" + id)).json();
  for (const f of Array.isArray(list) ? list : []){
    if (f.type !== "file" || !(zips.includes(f.name) || (covers && COVER.test(f.name)))) continue;
    if (used(data, '"games/' + id + "/" + f.name + '"')) continue;
    const d = await gh(env, dir + "/" + f.name, {method: "DELETE", body: JSON.stringify({message: why, sha: f.sha, branch: env.BRANCH})});
    if (!missing(d)) await ok(d, "delete games/" + id + "/" + f.name);
  }
}

// {id, version} removes one version, {id, all: true} the whole game. A game left with no versions goes too.
// The whole game has to be asked for by name, so a missing or broken version can never mean "everything".
async function removeMod(request, env){
  const b = await request.json();
  const id = String(b.id || ""), all = b.all === true, version = !all && typeof b.version === "string" ? b.version : "";
  if (!id || id.length > 100 || version.length > 100 || (!all && !version)) throw fail("Bad game id or version");
  const {data, sha} = await readCatalog(env);
  const at = data.games.findIndex(g => g.id === id), game = data.games[at];
  if (!game) throw fail("That mod is not in the catalog any more", 404);
  const name = String(game.name || id), list = game.versions = Array.isArray(game.versions) ? game.versions : [];
  let gone;
  if (!all){
    const k = list.findIndex(v => v.version === version);
    if (k < 0) throw fail(name + " v" + version + " is not in the catalog any more", 404);
    gone = list.splice(k, 1);
  } else gone = list.splice(0);
  const whole = !list.length;
  if (whole) data.games.splice(at, 1);
  if (ID.test(id)){
    const old = data.removed && Object.hasOwn(data.removed, id) ? data.removed[id] : [];
    data.removed = {...data.removed, [id]: [...new Set([...old, ...gone.map(v => String(v.version))])]};
  }
  await putFile(env, "games.json", b64(JSON.stringify(data, null, 2) + "\n"), "Remove " + name + (whole ? "" : " v" + version), sha);

  // From here on the mod is gone for everyone. What cannot be cleaned up is reported, and the page asks again.
  const tidy = ID.test(id), mine = tidy ? gone.map(v => String(v.version)).filter(v => NUMS.test(v)) : [];
  const now = mine.slice(0, INLINE), left = new Set(mine.slice(INLINE));
  let cover = false, warning = "";
  for (const v of now){
    try { await dropRelease(env, id, v, data); } catch(e){ left.add(v); warning = e.message; }
  }
  if (tidy){
    try { await dropFiles(env, id, data, now, whole, "Remove files for " + name); }
    catch(e){ now.forEach(v => left.add(v)); cover = whole; warning = e.message; }
  }
  return json({ok: true, name, whole, removed: gone.map(v => String(v.version)), left: {versions: [...left], cover}, warning});
}

// Second pass, asked for by the page when the first could not finish (a GitHub hiccup, or
// a game with many versions). Refuses anything the catalog still lists.
async function cleanup(request, env){
  const b = await request.json();
  const id = String(b.id || ""), version = String(b.version || "");
  if (!ID.test(id) || version.length > 60 || (version && !NUMS.test(version))) throw fail("Bad game id or version");
  const {data} = await readCatalog(env);
  const game = data.games.find(g => g.id === id);
  if (!version && game) return json({ok: true});   // published again since: the icon belongs to it now
  if (version && game && (game.versions || []).some(v => v.version === version)) throw fail("That is still published. Delete it from the list first.", 409);
  if (version){
    await dropRelease(env, id, version, data);
    await dropFiles(env, id, data, [version], false, "Remove files for " + id + " v" + version);
  } else await dropFiles(env, id, data, [], true, "Remove icon for " + id);
  return json({ok: true});
}

export default {
  async fetch(request, env){
    const url = new URL(request.url), ip = request.headers.get("cf-connecting-ip") || "";
    if (!env.ALLOWED_IPS){   // first run: tell the visitor their own address so it can be saved as the secret
      return url.pathname !== "/" ? notFound() : new Response("Upload gate is not set up yet.\n\nYou are visiting from: " + ip +
        "\n\nIf this is you, run:  npx wrangler secret put ALLOWED_IPS\nand paste that address. Nothing can be uploaded until then.\n", {headers: {"content-type": "text/plain"}});
    }
    if (!allowed(ip, env)) return notFound();
    if (request.method !== "GET"){   // only this page may post here, not some other site open in the same browser
      const origin = request.headers.get("origin");
      if ((origin && origin !== url.origin) || request.headers.get("x-kl") !== "1") return notFound();
    }
    try {
      if (!env.GITHUB_TOKEN || !env.REPO) throw fail("GITHUB_TOKEN or REPO is not set on the Worker", 500);
      const route = request.method + " " + url.pathname;
      if (route === "GET /"){
        const [owner, name] = env.REPO.split("/");
        return new Response(ADMIN.replaceAll("%SITE%", "https://" + owner + ".github.io/" + name + "/"), {headers: {"content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex",
          "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'"}});
      }
      if (route === "GET /api/games") return json((await readCatalog(env)).data);
      if (route === "PUT /api/zip") return await uploadZip(request, env, url);
      if (route === "POST /api/publish") return await publish(request, env);
      if (route === "PUT /api/apk") return await uploadApk(request, env, url);
      if (route === "POST /api/publishApp") return await publishApp(request, env);
      if (route === "POST /api/delete") return await removeMod(request, env);
      if (route === "POST /api/cleanup") return await cleanup(request, env);
      return notFound();
    } catch(e){
      return json({error: e.message || "Something went wrong"}, e.status || 500);
    }
  }
};

// The upload page. Only ever sent to an allowed address. (No backticks or dollar-braces inside.)
const ADMIN = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Kernel Launcher - upload</title>
<link rel="icon" href="%SITE%app/icon.png">
<style>
:root{--bg:#000;--raised:#111110;--btn:#1f1e1c;--btn-h:#2c2a27;--div:#262421;--text:#b8b0a3;--c:#fff6e8;--sec:#8a8377;--brand:#f5a524;--hl:rgba(245,165,36,.16);--red:#ff496e;--ok:#7bd88f}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:500 15px/1.5 Inter,"Segoe UI Variable Text","Segoe UI",Roboto,system-ui,sans-serif}
.wrap{max-width:1040px;margin:0 auto;padding:28px 24px 60px}
header{display:flex;align-items:center;gap:12px;margin-bottom:26px}
header img{width:44px;height:44px;border-radius:12px}
h1{margin:0;color:var(--c);font-size:24px;font-weight:800}
header a{margin-left:16px;color:var(--sec);text-decoration:none;font-weight:600}
header a:hover{color:var(--c)}
form{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:18px;align-items:start}
.box{background:var(--raised);border-radius:18px;padding:20px;display:grid;gap:16px}
label{display:grid;gap:6px;font-size:13px;font-weight:700;color:var(--sec);text-transform:uppercase;letter-spacing:.05em}
label small{text-transform:none;letter-spacing:0;font-weight:500}
input,select,textarea{font:500 15px/1.4 inherit;font-family:inherit;color:var(--c);background:var(--bg);border:1px solid var(--div);border-radius:12px;padding:11px 13px;width:100%;outline:0}
textarea{resize:vertical;min-height:74px}
input:focus,select:focus,textarea:focus{border-color:var(--brand);box-shadow:0 0 0 3px var(--hl)}
.two{display:grid;grid-template-columns:1fr 150px;gap:14px;align-items:start}
.drop{position:relative;display:flex;align-items:center;gap:14px;padding:16px;border:1.5px dashed var(--div);border-radius:14px;background:var(--bg);cursor:pointer;text-transform:none;letter-spacing:0;font-size:15px;color:var(--text);font-weight:500}
.drop:hover,.drop.over{border-color:var(--brand)}
.drop input{position:absolute;inset:0;opacity:0;cursor:pointer}
.drop .pic{width:64px;height:64px;border-radius:14px;background:var(--btn);flex:none;display:grid;place-items:center;color:var(--sec);font-weight:800;overflow:hidden}
.drop .pic img{width:100%;height:100%;object-fit:cover}
.drop b{display:block;color:var(--c);font-weight:700;overflow-wrap:anywhere}
button{font:inherit;font-weight:800;font-size:17px;height:54px;border:0;border-radius:14px;background:var(--brand);color:#1c0d00;cursor:pointer}
button:hover{filter:brightness(1.1)}
button[disabled]{opacity:.5;pointer-events:none}
.bar{height:8px;border-radius:9px;background:var(--btn);overflow:hidden}
.bar i{display:block;height:100%;width:0;background:var(--brand);border-radius:9px;transition:width .2s}
#msg,#amsg{min-height:22px;font-weight:600}
.err{color:var(--red)}.ok{color:var(--ok)}
.nav{display:flex;gap:4px;margin-left:auto}
.tab{height:36px;font-size:14px;font-weight:700;padding:0 14px;border-radius:10px;background:var(--btn);color:var(--sec)}
.tab.on{background:var(--hl);color:var(--brand)}
.hidden{display:none}
.single{grid-template-columns:minmax(0,560px);justify-content:center}
.curr{font-size:13px;color:var(--sec);font-weight:600}
#fd{display:grid;gap:14px;max-width:760px;margin:0 auto}
#fd.hidden{display:none}
#dmsg{min-height:22px;font-weight:600;overflow-wrap:anywhere}
.mod{background:var(--raised);border-radius:18px;padding:18px 20px}
.mhead{display:flex;align-items:center;gap:14px}
.mhead .pic{width:56px;height:56px;border-radius:13px;background:var(--btn);flex:none;overflow:hidden}
.mhead .pic img{width:100%;height:100%;object-fit:cover;display:block}
.mhead .t{flex:1;min-width:0;overflow-wrap:anywhere;font-size:13px;color:var(--sec)}
.mhead .t b{display:block;font-size:18px;font-weight:800;color:var(--c)}
.vrow{display:flex;align-items:center;gap:12px;padding:10px 0 10px 70px;border-top:1px solid var(--div);font-size:14px}
.mhead + .vrow{margin-top:16px}
.vrow b{color:var(--c)}
.vrow span{flex:1;min-width:0;color:var(--sec)}
.del,.plain{height:36px;font-size:14px;font-weight:700;padding:0 14px;border-radius:10px;flex:none;background:var(--btn);color:var(--c)}
.del{color:var(--red)}
.del:hover{background:var(--red);color:#fff;filter:none}
.del.sure{background:var(--red);color:#fff}
:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
dialog{border:1px solid var(--div);border-radius:20px;background:var(--raised);color:var(--text);padding:24px;width:min(440px,calc(100vw - 32px))}
dialog::backdrop{background:rgba(0,0,0,.72)}
dialog h2{margin:0 0 8px;color:var(--c);font-size:20px;overflow-wrap:anywhere}
dialog p{margin:0 0 20px}
dialog div{display:flex;justify-content:flex-end;gap:10px}
dialog button{height:44px;padding:0 18px}
@media (max-width:820px){form{grid-template-columns:1fr}header{flex-wrap:wrap}.vrow{padding-left:0}}
</style></head><body><div class="wrap">
<header><img src="%SITE%app/icon.png" alt=""><h1 id="title">Push a mod</h1><nav class="nav"><button type="button" class="tab on" data-t="mod">Mod</button><button type="button" class="tab" data-t="app">App update</button><button type="button" class="tab" data-t="del">Delete mods</button></nav><a href="%SITE%">Open the website</a></header>
<form id="f">
  <div class="box">
    <label>Game<select id="game"><option value="">New game</option></select></label>
    <label>Game name<input id="name" required maxlength="80" placeholder="My Game"></label>
    <label>App package <small>the com. name the launcher starts</small><input id="pkg" required placeholder="com.studio.mygame" spellcheck="false" autocapitalize="off"></label>
    <label>Description<textarea id="desc" maxlength="300" placeholder="One or two lines about the game or the mods."></textarea></label>
    <div class="two">
      <label>What changed <small>optional, one per line</small><textarea id="notes" placeholder="First release"></textarea></label>
      <label>Version<input id="ver" required value="1.0.0" spellcheck="false"></label>
    </div>
  </div>
  <div class="box">
    <label class="drop" id="dIcon"><span class="pic" id="pic">PNG</span><span><b id="iconName">Game icon</b>png, jpg, webp or svg</span><input type="file" id="icon" accept=".png,.jpg,.jpeg,.webp,.svg"></label>
    <label class="drop" id="dZip"><span class="pic">ZIP</span><span><b id="zipName">Mods .zip</b>must contain run.sh, up to 100 MB</span><input type="file" id="zip" accept=".zip" required></label>
    <div class="bar"><i id="bar"></i></div>
    <div id="msg"></div>
    <button id="go">Publish</button>
  </div>
</form>
<form id="fa" class="hidden">
  <div class="box single">
    <div class="curr" id="acurr"></div>
    <div class="two">
      <label>What changed <small>optional, one per line</small><textarea id="anotes" placeholder="First release"></textarea></label>
      <label>App version<input id="aver" required value="0.1.0" spellcheck="false"></label>
    </div>
    <label class="drop" id="dApk"><span class="pic">APK</span><span><b id="apkName">App .apk</b>a built APK, up to 100 MB</span><input type="file" id="apk" accept=".apk"></label>
    <div class="bar"><i id="abar"></i></div>
    <div id="amsg"></div>
    <button id="ago">Publish app update</button>
  </div>
</form>
<section id="fd" class="hidden"><div id="dmsg" role="status"></div><div id="dlist" style="display:grid;gap:14px"></div></section>
<dialog id="ask" aria-labelledby="askT"><h2 id="askT"></h2><p id="askP"></p><div><button type="button" class="plain" id="askNo" autofocus>Cancel</button><button type="button" class="del sure" id="askYes">Delete</button></div></dialog>
</div>
<script>
"use strict";
var $ = function(i){ return document.getElementById(i); }, games = [], removed = {}, app = {versions: []};
var deleting = false, publishing = false;   // one at a time: both rewrite the same catalog
function slug(s){ return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60); }
function say(t, cls){ $("msg").textContent = t; $("msg").className = cls || ""; }
function bar(p){ $("bar").style.width = p + "%"; }
function hex(buf){ return Array.prototype.map.call(new Uint8Array(buf), function(b){ return ("0" + b.toString(16)).slice(-2); }).join(""); }
function bump(v){ var p = v.split("."); p[p.length - 1] = +p[p.length - 1] + 1; return p.join("."); }

function cmp(a, b){ a = a.split("."); b = b.split("."); for (var i = 0; i < 4; i++){ var d = (+b[i] || 0) - (+a[i] || 0); if (d) return d; } return 0; }
function gone(id){ return Object.prototype.hasOwnProperty.call(removed, id) ? removed[id] : []; }
function next(id){   // one above every number this game has ever used, deleted ones included
  var g = games.filter(function(x){ return x.id === id; })[0], all = (g ? g.versions.map(function(v){ return v.version; }) : []).concat(gone(id)).sort(cmp);
  return all.length ? bump(all[0]) : "1.0.0";
}
function newest(g){ return g.versions && g.versions[0] ? g.versions[0].version : ""; }
function showGames(){
  var sel = $("game"), was = sel.value;
  sel.length = 1;
  games.forEach(function(g){ var o = document.createElement("option"); o.value = g.id; o.textContent = g.name + (newest(g) ? "  (v" + newest(g) + ")" : ""); sel.append(o); });
  sel.value = games.some(function(g){ return g.id === was; }) ? was : "";
  if (sel.value !== was) sel.onchange();   // the picked game was deleted: empty the form
  showDelete();
}
function loadGames(){
  return fetch("/api/games").then(function(r){ return r.json().then(function(d){ if (!r.ok) throw new Error(d.error || "Failed (" + r.status + ")"); return d; }); })
    .then(function(d){ games = d.games || []; removed = d.removed || {}; showGames(); return d; });
}
loadGames().then(function(d){
  app = (d.app && d.app.versions) ? d.app : {versions: []};
  if (app.versions.length){ $("aver").value = bump(app.versions[0].version); $("acurr").textContent = "Latest published app version: v" + app.versions[0].version; }
  else $("acurr").textContent = "No app version published yet.";
}).catch(function(e){ sayD("Could not load the mods: " + e.message, "err"); });

Array.prototype.forEach.call(document.querySelectorAll(".tab"), function(t){
  t.onclick = function(){
    var tab = t.dataset.t;
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function(x){ x.classList.toggle("on", x === t); });
    $("f").classList.toggle("hidden", tab !== "mod");
    $("fa").classList.toggle("hidden", tab !== "app");
    $("fd").classList.toggle("hidden", tab !== "del");
    $("title").textContent = {mod: "Push a mod", app: "Push an app update", del: "Delete mods"}[tab];
  };
});
$("apk").onchange = function(){ var f = $("apk").files[0]; if (f) $("apkName").textContent = f.name + "  (" + (f.size / 1048576).toFixed(1) + " MB)"; };
$("game").onchange = function(){
  $("icon").value = "";
  var g = games.filter(function(x){ return x.id === $("game").value; })[0];
  $("name").value = g ? g.name : ""; $("pkg").value = g ? g.package : ""; $("desc").value = g ? g.description : "";
  $("ver").value = g ? next(g.id) : "1.0.0";
  $("pic").innerHTML = g && g.cover ? "<img alt=''>" : "PNG";
  if (g && g.cover) $("pic").firstChild.src = "%SITE%" + g.cover;
  $("iconName").textContent = g ? "Game icon (keep current, or pick a new one)" : "Game icon";
};
$("icon").onchange = function(){
  var f = $("icon").files[0]; if (!f) return;
  $("iconName").textContent = f.name; $("pic").innerHTML = "<img alt=''>"; $("pic").firstChild.src = URL.createObjectURL(f);
};
$("zip").onchange = function(){ var f = $("zip").files[0]; if (f) $("zipName").textContent = f.name + "  (" + (f.size / 1048576).toFixed(1) + " MB)"; };
["dIcon", "dZip", "dApk"].forEach(function(id){
  var d = $(id);
  d.ondragover = function(){ d.classList.add("over"); }; d.ondragleave = d.ondrop = function(){ d.classList.remove("over"); };
});

// Reads the file names inside the zip (its central directory) so the launcher can list the mods.
function listZip(buf){
  var v = new DataView(buf), n = buf.byteLength, i, out = [], td = new TextDecoder();
  for (i = n - 22; i >= Math.max(0, n - 65557); i--) if (v.getUint32(i, true) === 0x06054b50) break;
  if (i < 0 || v.getUint32(i, true) !== 0x06054b50) return out;
  var count = v.getUint16(i + 10, true), p = v.getUint32(i + 16, true);
  for (var k = 0; k < count && p + 46 <= n && v.getUint32(p, true) === 0x02014b50; k++){
    var nl = v.getUint16(p + 28, true), name = td.decode(new Uint8Array(buf, p + 46, nl));
    if (name.slice(-1) !== "/") out.push({name: name, size: v.getUint32(p + 24, true)});
    p += 46 + nl + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return out;
}
function send(method, url, body, type, progress){
  return new Promise(function(res, rej){
    var x = new XMLHttpRequest(); x.open(method, url);
    x.setRequestHeader("X-KL", "1"); x.setRequestHeader("Content-Type", type);
    if (progress) x.upload.onprogress = function(e){ if (e.lengthComputable) progress(e.loaded / e.total); };
    x.onload = function(){ var d = {}; try { d = JSON.parse(x.responseText); } catch(e){} if (x.status < 300) res(d); else rej(new Error(d.error || "Failed (" + x.status + ")")); };
    x.onerror = function(){ rej(new Error("Connection lost")); };
    x.send(body);
  });
}
function dataOf(file){ return new Promise(function(res, rej){ var r = new FileReader(); r.onload = function(){ res(String(r.result).split(",")[1]); }; r.onerror = rej; r.readAsDataURL(file); }); }

// ---- Delete mods ----
var leftovers = [];   // deleted mods whose files GitHub would not remove yet
function sayD(t, cls){ $("dmsg").textContent = t; $("dmsg").className = cls || ""; }
function node(tag, cls, text){ var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function mb(n){ return n ? (n / 1048576).toFixed(1) + " MB" : ""; }
function delBtn(text, label, run){
  var b = node("button", "del", text); b.type = "button"; b.disabled = deleting || publishing; b.setAttribute("aria-label", label); b.onclick = run; return b;
}
function showDelete(){
  var box = $("dlist"); box.textContent = "";
  leftovers.forEach(function(l){
    var row = node("div", "mod mhead"), again = node("button", "plain", "Try again");
    again.type = "button"; again.disabled = deleting || publishing; again.setAttribute("aria-label", "Try again to remove the files of " + l.what);
    again.onclick = async function(){ deleting = true; showDelete(); sayD("Removing the files of " + l.what); await tidy(l); deleting = false; showDelete(); };
    row.append(node("div", "t", l.what + " is off the launcher and the website, but some of its files are still on GitHub. " + l.why), again);
    box.append(row);
  });
  if (!games.length) return box.append(node("div", "mod", "No mods published."));
  games.forEach(function(g){
    var card = node("div", "mod"), head = node("div", "mhead"), pic = node("span", "pic"), t = node("div", "t"), vs = g.versions || [];
    if (g.cover){ var im = node("img"); im.alt = ""; im.onerror = function(){ im.remove(); }; im.src = "%SITE%" + g.cover; pic.append(im); }
    t.append(node("b", "", g.name), document.createTextNode(vs.length + (vs.length === 1 ? " version" : " versions")));
    head.append(pic, t, delBtn("Delete mod", "Delete " + g.name, function(){ askDelete(g, ""); }));
    card.append(head);
    vs.forEach(function(v){
      var row = node("div", "vrow");
      row.append(node("b", "", "v" + v.version), node("span", "", [v.date, mb(v.size)].filter(Boolean).join(" \u00b7 ")),
        delBtn("Delete", "Delete " + g.name + " v" + v.version, function(){ askDelete(g, v.version); }));
      card.append(row);
    });
    box.append(card);
  });
}
function askDelete(g, version){
  var n = (g.versions || []).length, whole = !version || n < 2;
  $("askT").textContent = "Delete " + g.name + (version ? " v" + version : "") + "?";
  $("askP").textContent = (!whole ? "This version is removed from the launcher and the website, and its zip is deleted from GitHub."
    : version ? "This is its only version, so the whole mod is removed from the launcher and the website, and its zip and icon are deleted from GitHub."
    : "The mod" + (n > 1 ? " and all " + n + " versions are" : " is") + " removed from the launcher and the website, and the " + (n > 1 ? "zips" : "zip") + " and icon are deleted from GitHub.") + " This cannot be undone.";
  $("askYes").onclick = function(){ $("ask").close(); doDelete(g, version); };
  $("ask").showModal();
}
$("askNo").onclick = function(){ $("ask").close(); };
function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
function post(url, o){ return send("POST", url, JSON.stringify(o), "application/json"); }
// Asks for whatever the first request could not clean up. A few tries each: GitHub can be briefly behind.
async function finish(id, left){
  var jobs = left.versions.map(function(v){ return {id: id, version: v}; }), stuck = {versions: [], cover: false}, why = "";
  if (left.cover) jobs.push({id: id});
  for (var i = 0; i < jobs.length; i++){
    for (var n = 1; ; n++){
      try { await post("/api/cleanup", jobs[i]); break; }
      catch(e){
        if (n < 3){ await wait(1500 * n); continue; }
        why = e.message; if (jobs[i].version) stuck.versions.push(jobs[i].version); else stuck.cover = true;
        break;
      }
    }
  }
  return {left: stuck, why: why};
}
async function tidy(l){
  var r = await finish(l.id, l.left);
  leftovers = leftovers.filter(function(x){ return x !== l; });
  if (!r.left.versions.length && !r.left.cover) return sayD(l.what + " is deleted. The launcher and website catch up within a few minutes.", "ok");
  leftovers.push({id: l.id, what: l.what, left: r.left, why: r.why}); sayD("");
}
async function doDelete(g, version){
  if (deleting || publishing) return;
  var what = g.name + (version ? " v" + version : "");
  deleting = true; showDelete(); sayD("Deleting " + what);
  try {
    var d = await post("/api/delete", version ? {id: g.id, version: version} : {id: g.id, all: true});
    if (d.whole) what = g.name;
    // Use the answer, not a fresh read: GitHub can serve the old list for a moment.
    if (d.whole) games = games.filter(function(x){ return x.id !== g.id; });
    else games.forEach(function(x){ if (x.id === g.id) x.versions = x.versions.filter(function(v){ return d.removed.indexOf(v.version) < 0; }); });
    removed[g.id] = gone(g.id).concat(d.removed);
    showGames();
    await tidy({id: g.id, what: what, left: d.left, why: ""});
  } catch(err){ sayD(err.message, "err"); await loadGames().catch(function(){}); }
  deleting = false; showDelete();
}

$("fa").onsubmit = async function(e){
  e.preventDefault();
  function sayA(t, cls){ $("amsg").textContent = t; $("amsg").className = cls || ""; }
  var apk = $("apk").files[0], ver = $("aver").value.trim();
  if (!/^\d+(\.\d+){0,3}$/.test(ver)) return sayA("Version must look like 0.1.0", "err");
  if (!apk) return sayA("Pick the app .apk", "err");
  if (!/\.apk$/i.test(apk.name)) return sayA("That is not an .apk file", "err");
  if (apk.size > 100 * 1048576) return sayA("That APK is over 100 MB.", "err");
  if (app.versions.some(function(v){ return v.version === ver; })) return sayA("App v" + ver + " is already published.", "err");
  if (deleting || publishing) return sayA("Wait for the other upload or delete to finish.", "err");
  publishing = true; showDelete();
  $("ago").disabled = true; $("abar").style.width = "3%";
  try {
    sayA("Reading the APK");
    var buf = await apk.arrayBuffer(), sha = hex(await crypto.subtle.digest("SHA-256", buf));
    sayA("Uploading the APK");
    var up = await send("PUT", "/api/apk?version=" + encodeURIComponent(ver), apk, "application/vnd.android.package-archive", function(p){ $("abar").style.width = (5 + p * 85) + "%"; });
    sayA("Publishing"); $("abar").style.width = "92%";
    await send("POST", "/api/publishApp", JSON.stringify({version: ver, notes: $("anotes").value.split("\n").map(function(s){ return s.trim(); }).filter(Boolean), apk: up.url, size: up.size, sha256: sha}), "application/json");
    $("abar").style.width = "100%"; sayA("App v" + ver + " is published. The website updates in about a minute.", "ok");
    $("apk").value = ""; $("apkName").textContent = "App .apk";
  } catch(err){ $("abar").style.width = "0"; sayA(err.message, "err"); }
  $("ago").disabled = false; publishing = false; showDelete();
};

$("f").onsubmit = async function(e){
  e.preventDefault();
  var zip = $("zip").files[0], icon = $("icon").files[0], id = $("game").value || slug($("name").value), ver = $("ver").value.trim();
  var isNew = !$("game").value;
  if (!id) return say("Give the game a name.", "err");
  if (isNew && games.some(function(g){ return g.id === id; })) return say("That game already exists. Pick it in the Game list to add a version.", "err");
  if (isNew && !icon) return say("Pick an icon for the new game.", "err");
  if (!/^\d+(\.\d+){0,3}$/.test(ver)) return say("Version must look like 1.2.0", "err");
  if (!zip) return say("Pick the mods .zip", "err");
  if (zip.size > 100 * 1048576) return say("That zip is over 100 MB.", "err");
  if (gone(id).indexOf(ver) >= 0) return say("v" + ver + " was used before and deleted. Headsets that still have it would not get this one, so use v" + next(id) + " or higher.", "err");
  if (deleting || publishing) return say("Wait for the other upload or delete to finish.", "err");
  publishing = true; showDelete();
  $("go").disabled = true; bar(2);
  try {
    say("Reading the zip");
    var buf = await zip.arrayBuffer(), sha = hex(await crypto.subtle.digest("SHA-256", buf)), files = listZip(buf);
    var entry = files.map(function(f){ return f.name; }).filter(function(n){ return /(^|\/)run\.sh$/.test(n); }).sort(function(a, b){ return a.split("/").length - b.split("/").length; })[0];
    if (!entry) throw new Error("This zip has no run.sh. The launcher starts a pack by running its run.sh as root.");
    say("Uploading the zip");
    var up = await send("PUT", "/api/zip?id=" + encodeURIComponent(id) + "&version=" + encodeURIComponent(ver) + "&name=" + encodeURIComponent($("name").value), zip, "application/zip", function(p){ bar(5 + p * 80); });
    say("Publishing to the catalog"); bar(90);
    await send("POST", "/api/publish", JSON.stringify({id: id, version: ver, name: $("name").value.trim(), package: $("pkg").value.trim(), description: $("desc").value.trim(),
      notes: $("notes").value.split("\n").map(function(s){ return s.trim(); }).filter(Boolean), zip: up.url, size: up.size, sha256: sha, files: files, entry: entry,
      icon: icon ? {ext: icon.name.split(".").pop(), data: await dataOf(icon)} : null}), "application/json");
    bar(100); say($("name").value + " v" + ver + " is published. The website updates in about a minute.", "ok");
    $("zip").value = ""; $("zipName").textContent = "Mods .zip";
    // The icon must not carry over: the next upload would re-send it and overwrite another game's cover.
    $("icon").value = ""; $("iconName").textContent = "Game icon"; $("pic").textContent = "PNG";
    $("game").value = ""; $("name").value = ""; $("pkg").value = ""; $("desc").value = ""; $("notes").value = ""; $("ver").value = "1.0.0";
    loadGames().catch(function(){});
  } catch(err){ bar(0); say(err.message, "err"); }
  $("go").disabled = false; publishing = false; showDelete();
};
</script></body></html>`;
