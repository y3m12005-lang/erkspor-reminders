// Erk Spor reminder sender. Runs on GitHub Actions (free) every 5 minutes, day and night.
// - Duyurular: every new announcement from Bülent Hoca goes to every member with notifications on
// - 2 hours before each group's training: "Bugün 19:00'da Kickboks antrenmanın var"
// - 5 days before a membership ends: "Üyeliğinin bitmesine 5 gün kaldı"
// Each notification is sent once (a marker is saved in Firestore "notifs").
import crypto from "node:crypto";

const PROJECT = "erkspor-5e119";
const TZ = "Europe/Istanbul";
const DRY = process.env.DRY_RUN === "1";
const sa = JSON.parse(process.env.FIREBASE_SA || "{}");
if (!sa.client_email) throw new Error("FIREBASE_SA secret missing");

const b64u = b => Buffer.from(b).toString("base64url");
async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64u(JSON.stringify({ iss: sa.client_email, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
    scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging" }));
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), sa.private_key).toString("base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${body}.${sig}` }) });
  const j = await r.json(); if (!j.access_token) throw new Error("auth failed: " + JSON.stringify(j)); return j.access_token;
}
const TOKEN = await accessToken();
const H = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const DB = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

// Firestore REST value -> JS
function val(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return Date.parse(v.timestampValue);
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(val);
  if ("mapValue" in v) return obj(v.mapValue.fields || {});
  return null;
}
const obj = f => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, val(v)]));
async function list(col) {
  const out = []; let page = "";
  do {
    const r = await fetch(`${DB}/${col}?pageSize=300${page ? "&pageToken=" + page : ""}`, { headers: H });
    const j = await r.json(); if (!r.ok) throw new Error(col + ": " + JSON.stringify(j));
    for (const d of j.documents || []) out.push({ id: d.name.split("/").pop(), ...obj(d.fields || {}) });
    page = j.nextPageToken || "";
  } while (page);
  return out;
}
// returns true if this marker is new (so the notification should be sent)
async function claim(id) {
  if (DRY) return true;
  const r = await fetch(`${DB}/notifs/${encodeURIComponent(id)}?currentDocument.exists=false`, { method: "PATCH", headers: H,
    body: JSON.stringify({ fields: { at: { timestampValue: new Date().toISOString() } } }) });
  return r.ok;
}
async function send(uid, token, title, body, tag, kind = "", url = "/?app=1") {
  if (DRY) { console.log("[dry]", uid, "|", title, "|", body); return; }
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, { method: "POST", headers: H,
    body: JSON.stringify({ message: { token, data: { title, body, tag, url, kind },
      webpush: { headers: { Urgency: "high", TTL: "7200" } } } }) });
  if (r.ok) { console.log("sent", uid, title); return; }
  const t = await r.text(); console.warn("send failed", uid, r.status, t.slice(0, 200));
  if (r.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(t)) await fetch(`${DB}/push/${uid}`, { method: "DELETE", headers: H });
}

// Istanbul clock
const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
  .formatToParts(new Date()).map(p => [p.type, p.value]));
const today = `${parts.year}-${parts.month}-${parts.day}`;
const dayIdx = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday);
const nowMin = Number(parts.hour) * 60 + Number(parts.minute);
const toMin = s => { const [h, m] = String(s).split(":").map(Number); return h * 60 + m; };
console.log("Istanbul", today, parts.weekday, parts.hour + ":" + parts.minute);

const [members, branches, pushes, news] = await Promise.all([list("members"), list("branches"), list("push"), list("announcements")]);
const B = new Map(branches.map(b => [b.id, b]));
const tokenOf = new Map(pushes.filter(p => p.token).map(p => [p.id, p.token]));
let sent = 0;

// 0) Duyurular: each new announcement (last 24 h) goes once to every member who has notifications on
const groupOf = new Map(members.map(m => [m.id, m.branch]));
for (const a of news) {
  if (!a.text || !(a.at > Date.now() - 24 * 3600000)) continue;
  if (!(await claim(`a_${a.id}`))) continue;
  const text = String(a.text).replace(/\s+/g, " ").trim();
  const body = text.length > 180 ? text.slice(0, 177) + "…" : text;
  for (const [uid, token] of tokenOf) {
    if (!groupOf.has(uid)) continue;
    if (a.group && groupOf.get(uid) !== a.group) continue;   // duyuru for one group only
    await send(uid, token, "📢 Erk Spor duyurusu", body, `duyuru-${a.id}`, "duyuru", "/?app=1&tab=news");
    sent++;
  }
}

for (const m of members) {
  const token = tokenOf.get(m.id);
  if (!token || m.status !== "active") continue;
  const exp = Number(m.expiresAt) || 0, b = B.get(m.branch);
  const first = m.name || "";

  // 1) training in about 2 hours (window 105–125 min; the job runs every 5 min, the marker stops repeats)
  if (exp > Date.now() && b?.schedule?.length) {
    for (const s of b.schedule) {
      if (Number(s.d) !== dayIdx) continue;
      const left = toMin(s.s) - nowMin;
      if (left < 105 || left > 125) continue;
      if (!(await claim(`t_${today}_${m.id}_${s.d}_${s.s}`))) continue;
      const needs = String(b.needs || "").split("\n").map(x => x.trim()).filter(Boolean).slice(0, 4).join(", ");
      await send(m.id, token, `🥊 ${s.s}'da ${b.name} antrenmanı`, `${first}, antrenmana 2 saat var.${needs ? ` Çantanı hazırla: ${needs}.` : ""}`, `t-${today}`);
      sent++;
    }
  }

  // 2) membership ends within 5 days (sent once per end date, daytime only)
  if (exp > Date.now()) {
    const endKey = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(exp));
    const daysLeft = Math.round((Date.parse(`${endKey}T00:00:00+03:00`) - Date.parse(`${today}T00:00:00+03:00`)) / 86400000);   // whole days
    if (daysLeft <= 5 && nowMin >= 10 * 60 && nowMin <= 21 * 60 && (await claim(`e_${m.id}_${exp}`))) {
      const end = new Date(exp).toLocaleDateString("tr-TR", { timeZone: TZ, day: "numeric", month: "long" });
      await send(m.id, token, "⏳ Üyeliğin bitiyor", `${first}, üyeliğinin bitmesine ${daysLeft} gün kaldı (${end}). Yenilemek için Bülent Hoca ile görüş.`, `e-${exp}`);
      sent++;
    }
  }
}
console.log(`done: ${members.length} members, ${tokenOf.size} with reminders on, ${sent} sent`);
