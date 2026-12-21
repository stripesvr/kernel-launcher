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
        return new Response(ADMIN.replaceAll("%SITE%", "https://" + owner + ".github.io/" + name + "/"), {headers: {"content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex"}});
      }
      if (route === "GET /api/games") return json((await readCatalog(env)).data);
      if (route === "PUT /api/zip") return await uploadZip(request, env, url);
      if (route === "POST /api/publish") return await publish(request, env);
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
header a{margin-left:auto;color:var(--sec);text-decoration:none;font-weight:600}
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
#msg{min-height:22px;font-weight:600}
#msg.err{color:var(--red)}#msg.ok{color:var(--ok)}
@media (max-width:820px){form{grid-template-columns:1fr}}
</style></head><body><div class="wrap">
<header><img src="%SITE%app/icon.png" alt=""><h1>Push a mod</h1><a href="%SITE%">Open the website</a></header>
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
</form></div>
<script>
"use strict";
var $ = function(i){ return document.getElementById(i); }, games = [];
function slug(s){ return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60); }
function say(t, cls){ $("msg").textContent = t; $("msg").className = cls || ""; }
function bar(p){ $("bar").style.width = p + "%"; }
function hex(buf){ return Array.prototype.map.call(new Uint8Array(buf), function(b){ return ("0" + b.toString(16)).slice(-2); }).join(""); }
function bump(v){ var p = v.split("."); p[p.length - 1] = +p[p.length - 1] + 1; return p.join("."); }

fetch("/api/games").then(function(r){ return r.json(); }).then(function(d){
  games = d.games || [];
  games.forEach(function(g){ var o = document.createElement("option"); o.value = g.id; o.textContent = g.name + "  (v" + g.versions[0].version + ")"; $("game").append(o); });
}).catch(function(){});
$("game").onchange = function(){
  var g = games.filter(function(x){ return x.id === $("game").value; })[0];
  $("name").value = g ? g.name : ""; $("pkg").value = g ? g.package : ""; $("desc").value = g ? g.description : "";
  $("ver").value = g ? bump(g.versions[0].version) : "1.0.0";
  $("pic").innerHTML = g && g.cover ? "<img alt=''>" : "PNG";
  if (g && g.cover) $("pic").firstChild.src = "%SITE%" + g.cover;
  $("iconName").textContent = g ? "Game icon (keep current, or pick a new one)" : "Game icon";
};
$("icon").onchange = function(){
  var f = $("icon").files[0]; if (!f) return;
  $("iconName").textContent = f.name; $("pic").innerHTML = "<img alt=''>"; $("pic").firstChild.src = URL.createObjectURL(f);
};
$("zip").onchange = function(){ var f = $("zip").files[0]; if (f) $("zipName").textContent = f.name + "  (" + (f.size / 1048576).toFixed(1) + " MB)"; };
["dIcon", "dZip"].forEach(function(id){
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
  } catch(err){ bar(0); say(err.message, "err"); }
  $("go").disabled = false;
};
</script></body></html>`;
