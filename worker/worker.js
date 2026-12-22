import { DurableObject } from "cloudflare:workers";

// Tender Radar – Cloudflare Worker
// Reads free, public tender sources, keeps the aviation ones, and asks Gemini to score each one
// against the company's services. Returns the matches to the Tender Radar app. Stores nothing.
//
// Settings in Cloudflare (Worker > Settings > Variables and Secrets):
//   GEMINI_API_KEY  (Secret)  your key from Google AI Studio
//   ALLOWED_ORIGIN  (Text)    https://khalidnaguib-ux.github.io  (already in wrangler.jsonc)

const PROFILE = `Company profile (Egyptian aviation technology services company, Middle East and Africa, 20+ years, ICAO TRAINAIR PLUS member):
- Instrument flight procedure design (IFPD, PBN, RNAV/RNP, PinS, heliport procedures), airspace management and design, aeronautical studies
- Aeronautical surveys, terrain and obstacle data (eTOD), obstacle limitation surfaces, aerodrome safeguarding
- Aeronautical information management (AIM/AIS, AIP, NOTAM), aeronautical charts and cartography, GIS for aviation
- Aerodrome certification consultancy, airport planning and design, CNS maintenance, flight validation and inspection
- Aviation training (ICAO STPs: ATS induction, SAR, AVSEC, airworthiness inspectors, NOTAM/AIP, cartography), ATC simulators
- Aviation software: safeguarding tools, airport web geo-portal, radar simulator
Not a fit: construction works, equipment-only supply, catering, cleaning, ground handling, airline operations, IT unrelated to aviation, individual consultant posts (firms only), non-aviation work.`;

const WB_TERMS = ["airport", "aviation", "air navigation", "aeronautical", "airspace", "air traffic", "heliport", "aerodrome"];
const AVIA = /flight procedure|\bifp|\bpbn\b|rnav|\brnp\b|airspace|aeronautic|obstacle|etod|terrain|air navigation|air traffic|\batc\b|\bais\b|\baim\b|\baip\b|notam|cartograph|chart|aerodrome|airport|heliport|\bcns\b|flight inspection|flight validation|aviation|air transport|survey/i;
const MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-2.5-flash-lite"];

const strip = s => String(s || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const day = d => { if (!d) return ""; const m = String(d).match(/\d{4}-\d{2}-\d{2}/); if (m) return m[0]; const x = new Date(d); return isNaN(x) ? "" : x.toISOString().slice(0, 10); };
const TED_TYPES = { cn: "Tender", pin: "Prior notice", can: "Award", cm: "Change", qu: "Qualification system", veat: "Award", pmc: "Pre-market consultation" };
const tedType = t => { const k = String(t || "").toLowerCase().split("-")[0]; return TED_TYPES[k] || t || ""; };
const pick = v => { if (!v) return ""; if (typeof v === "string") return v; if (Array.isArray(v)) return pick(v[0]);
  return pick(v.eng || v.ENG || v.en || Object.values(v)[0]); };

async function worldBank() {
  const out = new Map(), today = new Date().toISOString().slice(0, 10);
  await Promise.all(WB_TERMS.map(async term => {
    const r = await fetch(`https://search.worldbank.org/api/v2/procnotices?format=json&rows=100&qterm=${encodeURIComponent(term)}`);
    if (!r.ok) throw new Error("World Bank " + r.status);
    const d = await r.json();
    for (const n of d.procnotices || []) {
      const dl = day(n.submission_deadline_date);
      if (!dl || dl < today) continue;
      if (/award|contract/i.test(n.notice_type || "")) continue;
      if ((n.procurement_method_code || "") === "INDV") continue;           // individual consultant posts
      if (n.notice_lang_name && !/english|french/i.test(n.notice_lang_name)) continue;
      out.set("wb-" + n.id, {
        id: "wb-" + n.id, source: "World Bank",
        title: strip(n.bid_description) || strip(n.project_name),
        client: [n.contact_organization, n.project_ctry_name].filter(Boolean).join(" · "),
        country: n.project_ctry_name || "", type: n.notice_type || "", deadline: dl,
        funding: "World Bank" + (n.project_id ? " (" + n.project_id + ")" : ""),
        link: "https://projects.worldbank.org/en/projects-operations/procurement-detail/" + n.id,
        text: strip(n.notice_text).slice(0, 700), project: n.project_name || "",
      });
    }
  }));
  return [...out.values()];
}

async function ted() {
  const since = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10).replace(/-/g, "");
  const words = ["flight procedure", "airspace", "aeronautical", "obstacle data", "air navigation", "air traffic control", "heliport", "aerodrome"];
  const query = "(" + words.map(w => `FT~("${w}")`).join(" OR ") + `) AND PD>=${since}`;
  const r = await fetch("https://api.ted.europa.eu/v3/notices/search", {
    method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ query, fields: ["publication-number", "notice-title", "buyer-name", "buyer-country", "deadline-receipt-tender-date-lot", "deadline-receipt-request-date-lot", "deadline-date-lot", "notice-type"],
      limit: 100, page: 1, scope: "ACTIVE", paginationMode: "PAGE_NUMBER" }),
  });
  if (!r.ok) throw new Error("TED " + r.status + " " + (await r.text()).slice(0, 120));
  const d = await r.json(), today = new Date().toISOString().slice(0, 10), out = [];
  for (const n of d.notices || []) {
    const pn = n["publication-number"]; if (!pn) continue;
    if (/^(can|veat)/i.test(pick(n["notice-type"]))) continue;
    const dl = day(pick(n["deadline-receipt-tender-date-lot"]) || pick(n["deadline-receipt-request-date-lot"]) || pick(n["deadline-date-lot"]));
    if (dl && dl < today) continue;
    out.push({ id: "ted-" + pn, source: "EU TED", title: strip(pick(n["notice-title"])), client: [strip(pick(n["buyer-name"])), pick(n["buyer-country"])].filter(Boolean).join(" · "),
      country: pick(n["buyer-country"]), type: tedType(pick(n["notice-type"])), deadline: dl, funding: "", link: "https://ted.europa.eu/en/notice/-/detail/" + pn, text: "" });
  }
  return out;
}

let cachedModels = null;
async function pickModels(base, headers) {
  if (cachedModels) return cachedModels;
  try {
    const r = await fetch(`${base}/models?pageSize=200`, { headers });
    if (r.ok) {
      const d = await r.json();
      const names = (d.models || []).filter(m => (m.supportedGenerationMethods || []).includes("generateContent"))
        .map(m => m.name.replace(/^models\//, "")).filter(n => /flash/i.test(n) && !/(image|tts|audio|live|thinking|exp|embedding|vision)/i.test(n));
      const rank = n => (/lite/i.test(n) ? 0 : 1) * 2 + (/preview/i.test(n) ? 1 : 0);
      names.sort((a, b) => rank(a) - rank(b) || b.localeCompare(a, undefined, { numeric: true }));
      const list = [...new Set([...MODELS.filter(m => names.includes(m)), ...names.slice(0, 8)])];
      if (list.length) return (cachedModels = list.slice(0, 8));
    }
  } catch (e) {}
  return MODELS;
}

async function score(items, env) {
  const base = "https://generativelanguage.googleapis.com/v1beta";
  const headers = { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY };
  const models = await pickModels(base, headers);
  const scores = {};
  for (let i = 0; i < items.length; i += 30) {
    const batch = items.slice(i, i + 30).map(x => ({ id: x.id, title: x.title, client: x.client, type: x.type, project: x.project || "", text: (x.text || "").slice(0, 400) }));
    const body = {
      contents: [{ role: "user", parts: [{ text: PROFILE + "\n\nScore each tender below for how well it matches this company's services. fit: High = core service, Medium = related or as a partner, Low = small part fits, None = not a fit. why: one short English sentence naming the matching service, or why not. en: the tender title as a short, clear English title (max 12 words), translated if needed.\n\n" + JSON.stringify(batch) }] }],
      generationConfig: { temperature: 0, responseMimeType: "application/json",
        responseSchema: { type: "ARRAY", items: { type: "OBJECT", properties: { id: { type: "STRING" }, fit: { type: "STRING", enum: ["High", "Medium", "Low", "None"] }, why: { type: "STRING" }, en: { type: "STRING" } }, required: ["id", "fit", "why", "en"] } } },
    };
    let done = false;
    for (const model of models) {
      for (let a = 0; a < 2 && !done; a++) {
        const r = await fetch(`${base}/models/${model}:generateContent`, { method: "POST", headers, body: JSON.stringify(body) });
        if (r.ok) {
          try { const d = await r.json(); JSON.parse((d?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("")).forEach(s => { scores[s.id] = s; }); done = true; } catch (e) {}
          break;
        }
        if (r.status === 503 || r.status === 500) { await new Promise(res => setTimeout(res, 1200)); continue; }
        if (r.status === 400 && /API key/i.test(await r.text())) throw new Error("Gemini key refused");
        break;
      }
      if (done) break;
    }
    if (!done) throw new Error("Gemini busy");
  }
  return scores;
}

export class RadarStore extends DurableObject {
  async get(k) { return (await this.ctx.storage.get(k)) ?? null; }
  async put(k, v) { await this.ctx.storage.put(k, v); }
}

// One scan: read the sources, score only notices not scored before (scores are kept), save the result.
async function runScan(env) {
  const store = env.STORE.get(env.STORE.idFromName("main"));
  const sources = [];
  let all = [];
  for (const [name, fn] of [["World Bank", worldBank], ["EU TED", ted]]) {
    try { const r = await fn(); sources.push({ name, ok: true, found: r.length }); all = all.concat(r); }
    catch (e) { sources.push({ name, ok: false, error: String(e.message || e).slice(0, 160) }); }
  }
  const avia = all.filter(x => AVIA.test(x.title + " " + (x.project || "") + " " + (x.text || ""))).slice(0, 200);
  const cache = (await store.get("scores")) || {};
  const todo = avia.filter(x => !cache[x.id]).slice(0, 120);
  let scoreError = "";
  if (todo.length) { try { Object.assign(cache, await score(todo, env)); } catch (e) { scoreError = String(e.message || e); } }
  const keep = {}; avia.forEach(x => { if (cache[x.id]) keep[x.id] = cache[x.id]; });
  await store.put("scores", keep);
  const order = { High: 0, Medium: 1, Low: 2 };
  const items = avia.map(x => { const c = keep[x.id] || {}; return { ...x, original: x.title, title: c.en || x.title, fit: c.fit || (scoreError ? "Unscored" : "None"), why: c.why || "" }; })
    .filter(x => x.fit !== "None").map(({ text, project, ...x }) => x)
    .sort((a, b) => (order[a.fit] ?? 3) - (order[b.fit] ?? 3) || String(a.deadline || "9").localeCompare(String(b.deadline || "9")));
  const result = { at: new Date().toISOString(), sources, checked: todo.length, total: avia.length, items, scoreError };
  await store.put("latest", result);
  return result;
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(runScan(env)); },
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const ok = (env.ALLOWED_ORIGIN || "").split(",").map(s => s.trim()).includes(origin);
    const cors = { "Access-Control-Allow-Origin": ok ? origin : "null", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin" };
    const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
    if (request.method === "OPTIONS") return new Response(null, { status: ok ? 204 : 403, headers: cors });
    if (!ok) return json({ error: "origin not allowed" }, 403);
    if (request.method !== "POST") return json({ error: "use POST" }, 405);
    if (!env.GEMINI_API_KEY) return json({ error: "missing GEMINI_API_KEY" }, 500);
    let body = {}; try { body = await request.json(); } catch (e) {}
    const seen = new Set(Array.isArray(body.seen) ? body.seen : []);
    let r = null;
    if (body.mode === "latest") r = await env.STORE.get(env.STORE.idFromName("main")).get("latest");
    if (!r) r = await runScan(env);
    return json({ ...r, items: (r.items || []).filter(x => !seen.has(x.id)) });
  },
};
