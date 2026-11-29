// Vetro per PC: collega l'interfaccia della pagina a Firebase (dati) e a Google Calendar (eventi).
// La pagina chiama window.claude.use("user" | "db" | "mcp" | "sample"): qui quelle funzioni sono
// realizzate con il tuo progetto Firebase, così telefono e PC leggono e scrivono gli stessi documenti.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, collection, doc, setDoc, deleteDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const fs = initializeFirestore(app, { localCache: persistentLocalCache() });
const SCOPE = "https://www.googleapis.com/auth/calendar";
const V = window.__vetro;

// ---------- accesso ----------
let token = null;
try { token = JSON.parse(sessionStorage.getItem("vetro-gtoken") || "null"); } catch { token = null; }
const tokenOk = () => token && token.exp > Date.now();

async function login() {
  const p = new GoogleAuthProvider();
  p.addScope(SCOPE);
  const r = await signInWithPopup(auth, p);
  const c = GoogleAuthProvider.credentialFromResult(r);
  if (c && c.accessToken) {
    token = { t: c.accessToken, exp: Date.now() + 55 * 60 * 1000 };
    try { sessionStorage.setItem("vetro-gtoken", JSON.stringify(token)); } catch {}
    watches.forEach(w => w.run());
  }
}

const overlay = document.createElement("div");
overlay.id = "vetroLogin";
overlay.innerHTML = `<div class="glass" style="max-width:420px;margin:18vh auto 0;padding:28px;display:grid;gap:14px;text-align:center">
  <div style="font-family:var(--f-display);font-size:24px;font-weight:600">Vetro</div>
  <p class="muted" style="margin:0">Accedi con il tuo account Google per vedere calendario, economia e salute, uguali al telefono.</p>
  <button class="btn" id="vetroLoginBtn" style="justify-self:center">Accedi con Google</button>
  <p class="mono" id="vetroLoginMsg" style="margin:0"></p></div>`;
overlay.style.cssText = "position:fixed;inset:0;z-index:60;padding:0 16px;background:var(--scrim);backdrop-filter:blur(10px)";
overlay.hidden = true;
document.body.appendChild(overlay);
overlay.querySelector("#vetroLoginBtn").onclick = async () => {
  overlay.querySelector("#vetroLoginMsg").textContent = "";
  try { await login(); }
  catch (e) { overlay.querySelector("#vetroLoginMsg").textContent = e && e.code === "auth/popup-closed-by-user" ? "Accesso annullato." : "Accesso non riuscito: " + (e && (e.code || e.message)); }
};

// pulsante Esci nella barra
const out = document.createElement("button");
out.className = "icon-btn"; out.title = "Esci"; out.setAttribute("aria-label", "Esci");
out.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>';
out.onclick = () => { try { sessionStorage.removeItem("vetro-gtoken"); } catch {} signOut(auth).then(() => location.reload()); };
document.querySelector("header.bar")?.appendChild(out);

// ---------- db: users/{uid}/docs/{id} ----------
const dbShim = Object.freeze({
  collection() {
    const col = collection(fs, "vetro", "antonio", "docs");
    return {
      onSnapshot(next, err) {
        return onSnapshot(col, { includeMetadataChanges: true }, s => next({
          docs: s.docs.map(d => ({ id: d.id, exists: true, data: () => d.data() })),
          metadata: { fromCache: s.metadata.fromCache, hasPendingWrites: s.metadata.hasPendingWrites },
        }), e => err && err({ code: e.code === "permission-denied" ? "revoked" : "unavailable", message: e.message }));
      },
      doc(id) {
        const r = doc(col, id);
        return { set: d => setDoc(r, JSON.parse(JSON.stringify(d))), delete: () => deleteDoc(r) };
      },
    };
  },
});

// ---------- Google Calendar (API ufficiale) ----------
async function gapi(method, path, body) {
  if (!tokenOk()) throw { code: "needs_reauth", message: "Accesso a Google Calendar da rinnovare" };
  const r = await fetch("https://www.googleapis.com/calendar/v3" + path, {
    method, headers: { Authorization: "Bearer " + token.t, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) { token = null; try { sessionStorage.removeItem("vetro-gtoken"); } catch {} throw { code: "needs_reauth", message: "Accesso scaduto" }; }
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw { code: r.status >= 500 ? "server_unavailable" : "tool_error", message: (j.error && j.error.message) || String(r.status) };
  return j;
}
const iso = s => new Date(s).toISOString();
function evBody(i) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const b = {};
  ["summary", "location", "description"].forEach(k => { if (k in i) b[k] = i[k]; });
  if (i.startTime) {
    if (i.allDay) { b.start = { date: i.startTime.slice(0, 10) }; b.end = { date: i.endTime.slice(0, 10) }; }
    else { b.start = { dateTime: i.startTime, timeZone: tz }; b.end = { dateTime: i.endTime, timeZone: tz }; }
  }
  return b;
}
async function runTool(name, i = {}) {
  const cal = encodeURIComponent(i.calendarId || "primary");
  switch (name) {
    case "list_calendars": return { calendars: (await gapi("GET", "/users/me/calendarList?maxResults=250")).items || [] };
    case "list_events": {
      const q = new URLSearchParams({ timeMin: iso(i.startTime), timeMax: iso(i.endTime), singleEvents: "true", orderBy: "startTime", maxResults: String(i.pageSize || 250) });
      if (i.calendarId) return { events: (await gapi("GET", `/calendars/${cal}/events?${q}`)).items || [] };
      // "Principale": come in Google Calendar, tutti i calendari che hai attivi (spuntati)
      const cals = ((await gapi("GET", "/users/me/calendarList?maxResults=250")).items || []).filter(c => c.selected || c.primary);
      const lists = await Promise.all(cals.map(c => gapi("GET", `/calendars/${encodeURIComponent(c.id)}/events?${q}`).then(r => (r.items || []).map(e => ({ ...e, _calId: c.primary ? "primary" : c.id, _calName: c.summaryOverride || c.summary || "Google" }))).catch(() => [])));
      return { events: lists.flat() };
    }
    case "create_event": return gapi("POST", `/calendars/${cal}/events`, evBody(i));
    case "update_event": return gapi("PATCH", `/calendars/${cal}/events/${encodeURIComponent(i.eventId)}`, evBody(i));
    case "delete_event": return gapi("DELETE", `/calendars/${cal}/events/${encodeURIComponent(i.eventId)}`);
    default: throw { code: "not_in_manifest", message: name };
  }
}
const watches = new Set();
const mcpShim = Object.freeze({
  watchTool(server, name, input, handler, opts) {
    const w = { run: async () => {
      try { handler({ type: "data", result: { payload: await runTool(name, input) } }); }
      catch (e) { handler({ type: "error", error: { code: e.code || "upstream_error", message: e.message || "" } }); }
    } };
    watches.add(w);
    setTimeout(w.run, 0);
    const iv = setInterval(() => { if (!document.hidden) w.run(); }, Math.max(30000, (opts && opts.refetchInterval) || 60000));
    return () => { clearInterval(iv); watches.delete(w); };
  },
  async callTool(server, name, input) {
    if (!tokenOk()) await login(); // dal clic: apre la finestra di Google
    return { payload: await runTool(name, input) };
  },
  async invalidate() { watches.forEach(w => w.run()); },
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) watches.forEach(w => w.run()); });

// ---------- barra "Collega calendario" quando l'accesso a Google Calendar manca o è scaduto ----------
const calBar = document.createElement("div");
calBar.className = "banner glass";
calBar.hidden = true;
calBar.innerHTML = '<span class="pill wait dot">Calendario</span><span style="flex:1">Per vedere i tuoi calendari Google su questo PC serve un clic.</span><button class="btn small" id="vetroCalBtn">Collega Google Calendar</button>';
document.querySelector(".wrap")?.insertBefore(calBar, document.querySelector(".wrap").children[1] || null);
calBar.querySelector("#vetroCalBtn").onclick = async () => { try { await login(); } catch {} refreshCalBar(); };
function refreshCalBar() { calBar.hidden = !auth.currentUser || tokenOk(); }
setInterval(refreshCalBar, 30000);

// ---------- avvio ----------
let ready = false;
onAuthStateChanged(auth, user => {
  overlay.hidden = !!user;
  refreshCalBar();
  if (user && !ready) {
    ready = true;
    V.resolve("user", Object.freeze({ id: async () => user.uid }));
    V.resolve("db", dbShim);
    V.resolve("mcp", mcpShim);
    V.resolve("sample", null);
  }
});
