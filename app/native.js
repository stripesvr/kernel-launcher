// Bridge between the web UI and the Android app.
// On the website and in the Python preview there is no AndroidBackend, so this
// does nothing and the UI falls back to its built-in simulation. Inside the APK,
// AndroidBackend is present and this turns it into the Promise-based LoaderBackend
// the UI calls (info, requestRoot, task, stop).
(function () {
  "use strict";
  var A = window.AndroidBackend;
  if (!A) return;
  var waiters = {}, n = 0;
  window.__klResolve = function (id, ok, payload) {
    var w = waiters[id]; if (!w) return; delete waiters[id];
    try { ok ? w.res(payload != null ? JSON.parse(payload) : undefined) : w.rej(new Error(payload || "failed")); }
    catch (e) { w.rej(e); }
  };
  function call(method, arg) {
    return new Promise(function (res, rej) {
      var id = "k" + (++n); waiters[id] = {res: res, rej: rej};
      try { A[method](id, arg == null ? "" : arg); }
      catch (e) { delete waiters[id]; rej(e); }
    });
  }
  window.LoaderBackend = {
    info: function () { return call("info"); },
    // Resolves true/false for the UI; the reason for a "no" is kept in window.__rootInfo.
    requestRoot: function () {
      return call("requestRoot").then(function (r) {
        var o = r && typeof r === "object" ? r : {};
        window.__rootInfo = o; return !!o.ok;
      });
    },
    openManager: function () { return call("openManager"); },
    checkRoot: function () { return call("checkRoot"); },
    task: function (kind, g, v) { return call("task", JSON.stringify({kind: kind, version: v, game: {id: g.id, name: g.name, "package": g.package}})); },
    stop: function (g) { return call("stop", JSON.stringify({game: {id: g.id}})); }
  };
})();
