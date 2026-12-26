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
- Helipad, helideck and heliport layout design and approval support with the aviation authority (e.g. GACA in Saudi Arabia) for hospitals, military, offshore and rooftop sites; aeronautical surveys for IFPD
- Current work and priority markets: Saudi Arabia (GACA projects, e.g. a hospital helipad layout design and an airport aeronautical survey for IFPD) and the Gulf, then Egypt, Africa and the Middle East
Not a fit: construction works, equipment-only supply, catering, cleaning, ground handling, airline operations, IT unrelated to aviation, individual consultant posts (firms only), non-aviation work.`;

const WB_TERMS = ["airport", "aviation", "civil aviation", "air navigation", "aeronautical", "airspace", "air traffic", "heliport", "aerodrome", "flight procedure", "navigation aids", "obstacle survey", "helipad", "aeronautical survey"];
const AVIA = /flight procedure|helipad|helideck|\bgaca\b|\bifp|\bpbn\b|rnav|\brnp\b|airspace|aeronautic|obstacle|etod|terrain|air navigation|air traffic|\batc\b|\bais\b|\baim\b|\baip\b|notam|cartograph|chart|aerodrome|airport|heliport|\bcns\b|flight inspection|flight validation|aviation|air transport|navaid|navigation aid|\bils\b|dvor|flight check|\batm\b|(?:flight|atc|air traffic|tower|radar|aviation|aircraft) simulator|survey/i;
const AVIA_UN = new RegExp(AVIA.source.replace("|survey", "").replace("|chart", ""), "i");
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

// Retries when a site says it is busy (429) or briefly down (502/503/504), waiting as it asks (up to 20 s).
async function retryFetch(url, opt, tries = 3) {
  let r;
  for (let i = 0; i < tries; i++) {
    r = await fetch(url, opt);
    if (![429, 502, 503, 504].includes(r.status) || i === tries - 1) return r;
    const ra = Number(r.headers.get("Retry-After")) || 0;
    await new Promise(z => setTimeout(z, Math.min(20000, ra ? ra * 1000 : (i ? 15000 : 5000))));
  }
  return r;
}

// EU CPV codes for aviation: airport and ATC equipment, navaids, air-transport services, aerial mapping.
const TED_CPV = ["34960000", "34962000", "34962100", "34962200", "34962210", "34962220", "34962230", "34963000", "34964000", "34965000", "34966000", "34967000", "34968000",
  "63730000", "63731000", "63732000", "71354200", "35613000", "38115000"];
let TED_STATS = null;

async function ted() {
  const since = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10).replace(/-/g, "");
  const words = ["flight procedure", "airspace", "aeronautical", "obstacle data", "air navigation", "air traffic control", "air traffic management", "heliport", "aerodrome", "airport", "aviation", "civil aviation", "navigation aids", "flight inspection", "ATC simulator", "aviation training", "helipad", "helideck", "aeronautical survey"];
  // Words find English notices; CPV codes (the EU's product codes, the same in every language) find the German, French, Spanish... ones.
  const cpv = TED_CPV.map(c => `classification-cpv=${c}`).join(" OR ");
  const wq = words.map(w => `FT~("${w}")`).join(" OR ");
  let query = "(" + wq + " OR " + cpv + `) AND PD>=${since}`, cpvOk = true;
  const fields = ["publication-number", "notice-title", "buyer-name", "buyer-country", "deadline-receipt-tender-date-lot", "deadline-receipt-request-date-lot", "deadline-date-lot", "notice-type", "classification-cpv"];
  let all = [], total = 0;
  for (let page = 1; page <= 3; page++) {
    const r = await retryFetch("https://api.ted.europa.eu/v3/notices/search", {
      method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ query, fields, limit: 100, page, scope: "ACTIVE", paginationMode: "PAGE_NUMBER" }),
    });
    if (r.status === 400 && cpvOk && page === 1) { cpvOk = false; query = "(" + wq + `) AND PD>=${since}`; page = 0; continue; }
    if (!r.ok) { if (page > 1) break; throw new Error("TED " + r.status + (r.status === 429 ? " (busy)" : " " + strip(await r.text()).slice(0, 80))); }
    const d = await r.json(); total = d.totalNoticeCount || total; all = all.concat(d.notices || []);
    if ((d.notices || []).length < 100) break;
  }
  TED_STATS = { total, read: all.length, codes: cpvOk };
  const today = new Date().toISOString().slice(0, 10), out = [];
  for (const n of all) {
    const pn = n["publication-number"]; if (!pn) continue;
    if (/^(can|veat)/i.test(pick(n["notice-type"]))) continue;
    const dl = day(pick(n["deadline-receipt-tender-date-lot"]) || pick(n["deadline-receipt-request-date-lot"]) || pick(n["deadline-date-lot"]));
    if (dl && dl < today) continue;
    out.push({ id: "ted-" + pn, source: "EU TED", title: strip(pick(n["notice-title"])), client: [strip(pick(n["buyer-name"])), pick(n["buyer-country"])].filter(Boolean).join(" · "),
      country: pick(n["buyer-country"]), type: tedType(pick(n["notice-type"])), deadline: dl, funding: "", link: "https://ted.europa.eu/en/notice/-/detail/" + pn,
      text: "", cpvAvia: [].concat(n["classification-cpv"] || []).some(c => TED_CPV.some(k => String(c).startsWith(k.replace(/0+$/, "")))) });
  }
  return out;
}

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// "22-Jan-27" or "22-Dec-2026" -> "2027-01-22"
const dmy = s => { const m = String(s || "").match(/(\d{1,2})-([A-Za-z]{3})-(\d{2,4})/); if (!m || !MON[m[2].toLowerCase()]) return "";
  const y = m[3].length === 2 ? "20" + m[3] : m[3]; return `${y}-${String(MON[m[2].toLowerCase()]).padStart(2, "0")}-${m[1].padStart(2, "0")}`; };
const UA = { "User-Agent": "Mozilla/5.0 (compatible; TenderRadar/1.0)", "Accept-Language": "en" };

// UNDP: one public page lists every open notice.
async function undp() {
  const base = "https://procurement-notices.undp.org/";
  const r = await fetch(base, { headers: UA });
  if (!r.ok) throw new Error("UNDP " + r.status);
  const html = await r.text(), today = new Date().toISOString().slice(0, 10), out = new Map();
  const re = /<a[^>]+href="(view_(?:negotiation|notice)\.cfm\?\w+=(\d+))"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const t = strip(m[3]);
    const g = t.match(/Title\s+(.*?)\s+Ref No\s+(.*?)\s+UNDP Office\/Country\s+(.*?)\s+Process\s+(.*?)\s*Deadline\s+(\S+)/i);
    if (!g) continue;
    const dl = dmy(g[5]); if (dl && dl < today) continue;
    const country = (g[3].split("/").pop() || "").replace(/\b\w+/g, w => w[0] + w.slice(1).toLowerCase());
    const id = "undp-" + m[2];
    out.set(id, { id, source: "UNDP", title: g[1], client: ["UNDP " + g[3].split("/")[0], country].filter(Boolean).join(" · "),
      country, type: g[4].replace(/^\w+\s*-\s*/, ""), deadline: dl, funding: "UNDP", link: base + m[1], text: "Ref " + g[2] });
  }
  if (!out.size && html.length < 5000) throw new Error("UNDP page was empty");
  return [...out.values()];
}

// UNGM: the UN's common marketplace (ICAO, UNOPS, WFP, UNICEF and others). Searched by title words.
async function ungm() {
  const words = ["airport", "aviation", "air navigation", "aeronautical", "airspace", "air traffic", "aerodrome", "heliport", "flight procedure", "obstacle", "helipad", "aeronautical survey"];
  const now = new Date(), d = `${String(now.getUTCDate()).padStart(2, "0")}-${Object.keys(MON)[now.getUTCMonth()].replace(/^./, c => c.toUpperCase())}-${now.getUTCFullYear()}`;
  const today = now.toISOString().slice(0, 10), out = new Map(); let fails = 0, lastErr = "", rows = 0;
  // UNGM wants the security code from its own page (and the cookie that goes with it) on every search.
  const g = await fetch("https://www.ungm.org/Public/Notice", { headers: UA });
  if (!g.ok) throw new Error("UNGM page " + g.status);
  const page = await g.text();
  const token = (page.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/i) || page.match(/value="([^"]+)"[^>]*name="__RequestVerificationToken"/i) || [])[1];
  if (!token) throw new Error("UNGM security code not found");
  const sc = typeof g.headers.getSetCookie === "function" ? g.headers.getSetCookie() : [g.headers.get("set-cookie") || ""];
  const cookie = sc.map(c => c.split(";")[0]).filter(Boolean).join("; ");
  const wait = ms => new Promise(r => setTimeout(r, ms));
  for (const w of words) {
    try {
      const req = () => fetch("https://www.ungm.org/Public/Notice/Search", {
        method: "POST", headers: { ...UA, "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", "RequestVerificationToken": token, "Cookie": cookie,
          "Origin": "https://www.ungm.org", "Referer": "https://www.ungm.org/Public/Notice" },
        body: JSON.stringify({ PageIndex: 0, PageSize: 15, Title: w, Description: "", Reference: "", PublishedFrom: "", PublishedTo: "", DeadlineFrom: d, DeadlineTo: "",
          Countries: [], Agencies: [], UNSPSCs: [], NoticeTypes: [], SortField: "DatePublished", SortAscending: false, isPicker: false, IsSustainable: false, IsActive: true,
          NoticeDisplayType: null, NoticeSearchTotalLabelId: "noticeSearchTotal", TypeOfCompetitions: [] }),
      });
      let r = await req();
      if (r.status === 429) { await wait(3000); r = await req(); }
      if (!r.ok) throw new Error("UNGM " + r.status);
      const html = await r.text();
      const parts = html.split(/data-noticeid="/i).slice(1); rows += parts.length;
      for (const p of parts) {
        const nid = (p.match(/^(\d+)/) || [])[1]; if (!nid) continue;
        const chunk = p.slice(0, 6000);
        const title = strip((chunk.match(/class="[^"]*ungm-title[^"]*"[^>]*>([\s\S]*?)<\/span>/i) || [])[1] || "");
        const txt = strip(chunk);
        const dl = dmy((txt.match(/\d{1,2}-[A-Za-z]{3}-\d{4}/) || [])[0]);
        if (!title || (dl && dl < today)) continue;
        const ref = ((txt.match(/Reference\s+(.+?)(?:\s+Beneficiary|\s*$)/i) || [])[1] || "").slice(0, 60);
        const cells = [...chunk.matchAll(/<div[^>]*class="[^"]*tableCell[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)].map(c => strip(c[1])).filter(Boolean);
        const agency = cells.find(c => /^[A-Z][A-Za-z\- ]{1,30}$/.test(c) && !/Deadline|Reference|Express/i.test(c)) || "";
        const country = (txt.match(/Beneficiary country or territory\s+(.+)$/i) || [])[1] || "";
        if (/^UNDP$/i.test(agency)) continue;
        const id = "ungm-" + nid;
        out.set(id, { id, source: "UNGM" + (agency ? " · " + agency : ""), title, client: [agency, country].filter(Boolean).join(" · "), country,
          type: (txt.match(/\b(Request for (?:proposal|quotation|EOI|information)|Invitation to bid|Expression of interest|Call for proposal)/i) || [])[1] || "",
          deadline: dl, funding: agency, link: "https://www.ungm.org/Public/Notice/" + nid, text: ref ? "Ref " + ref : "" });
      }
    } catch (e) { fails++; lastErr = String(e.message || e); }
    await wait(400);
  }
  if (fails === words.length) throw new Error(lastErr || "UNGM not reachable");
  if (!rows) throw new Error("UNGM answered but listed no notices" + (lastErr ? " (" + lastErr + ")" : ""));
  return [...out.values()];
}

// ---- Extra sources. Each runs in its own robot run (own cron, or its own call from Scan now), keeps its open notices
// in the store, and the main scan only reads what they kept. That keeps every run under Cloudflare's call limit. ----
const todayStr = () => new Date().toISOString().slice(0, 10);
const hash = s => { let h = 5381; for (const c of String(s)) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return h.toString(36); };
async function saveStat(store, name, st) { await store.put("stat:" + name, { ...st, at: new Date().toISOString() }); }

// UK Find a Tender: the UK's official notice service (UK tenders left EU TED after Brexit). Free OCDS feed, no key.
// Reads every notice updated since the last run and keeps the aviation ones.
async function ukFts(store) {
  const name = "UK Find a Tender", started = new Date(), today = todayStr();
  const keep = new Map(((await store.get("raw:" + name)) || []).filter(x => !x.deadline || x.deadline >= today).map(x => [x.id, x]));
  const ck = (await store.get("ftsCk")) || {};
  const from = ck.from || new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 19);
  let url = ck.cursor ? `https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages?limit=100&stages=tender&cursor=${encodeURIComponent(ck.cursor)}`
    : `https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages?limit=100&stages=tender&updatedFrom=${from}`;
  let pages = 0, read = 0, next = "";
  try {
    while (url && pages < 35) {
      const r = await retryFetch(url, { headers: { ...UA, Accept: "application/json" } }, 2);
      if (!r.ok) throw new Error("Find a Tender " + r.status);
      const d = await r.json(); pages++;
      for (const rel of d.releases || []) {
        read++;
        const t = rel.tender || {}, tags = [].concat(rel.tag || []).join(" ");
        if (/cancel/i.test(tags) || /cancelled|complete|unsuccessful|withdrawn/i.test(t.status || "")) { keep.delete("uk-" + rel.ocid); continue; }
        const dl = day((t.tenderPeriod || {}).endDate); if (dl && dl < today) continue;
        const codes = [(t.classification || {}).id].concat(...(t.items || []).map(i => [(i.classification || {}).id, ...(i.additionalClassifications || []).map(c => c.id)])).filter(Boolean);
        const cpvAvia = codes.some(c => TED_CPV.some(k => String(c).startsWith(k.replace(/0+$/, ""))));
        const title = strip(t.title), text = strip(t.description).slice(0, 700);
        if (!cpvAvia && !AVIA_UN.test(title + " " + text)) continue;
        keep.set("uk-" + rel.ocid, { id: "uk-" + rel.ocid, source: "UK Find a Tender", title, client: [strip((rel.buyer || {}).name), "United Kingdom"].filter(Boolean).join(" · "),
          country: "United Kingdom", type: /planning/i.test(tags) ? "Prior notice" : "Tender", deadline: dl, funding: "", link: "https://www.find-tender.service.gov.uk/Notice/" + rel.id, text, cpvAvia });
      }
      next = (d.links || {}).next || ""; url = next;
    }
    // Finished: next time start from now (one hour of overlap). Stopped at the page limit: carry on from the same place next time.
    await store.put("ftsCk", url ? { cursor: (new URL(url).searchParams.get("cursor") || "") } : { from: new Date(started - 3600e3).toISOString().slice(0, 19) });
    const list = [...keep.values()].slice(-300);
    await store.put("raw:" + name, list); await saveStat(store, name, { ok: true, found: list.length, read, pages });
    return { ok: true, found: list.length, read, pages };
  } catch (e) {
    const err = String(e.message || e).slice(0, 100);
    await saveStat(store, name, { ok: false, error: err, kept: keep.size }); return { ok: false, error: err };
  }
}

// Web search: Gemini searches Google for open tenders that match the profile, on any site (Saudi Etimad notices that
// Google has listed, Gulf and African aviation authorities, airport sites, aggregators). Every find needs a future
// closing date; each link is opened once to check it is real, otherwise a Google search for the title is given.
const WEB_ASKS = [
  "Open tenders, RFPs, RFQs or expressions of interest for instrument flight procedure design (PBN, RNAV, RNP), airspace design, aeronautical studies, aeronautical or obstacle surveys, eTOD, aeronautical charts, AIM/AIP or aerodrome certification consultancy, anywhere in the world, especially the Middle East and Africa.",
  "Open tenders in Saudi Arabia and the Gulf (Etimad, GACA, Saudi airports, hospitals, NEOM, Red Sea, UAE GCAA, Oman, Qatar, Kuwait, Bahrain) for helipad, heliport or helideck design and approval, airport or airstrip design, aeronautical surveys or flight procedures. Search in English and Arabic (منافسة، مهبط طائرات عمودية، تصميم مطار، هيئة الطيران المدني، مسح ملاحي).",
  "Open tenders from civil aviation authorities, air navigation service providers and airport companies in Egypt and Africa (NANSC, Egyptian Airports Company, ASECNA, Kenya, Nigeria, Ethiopia, Tanzania, Ghana, Morocco, Tunisia, Sudan, Libya and others) for aviation consultancy, flight procedures, aeronautical surveys, AIM, airport master plans, aviation training or ATC simulators.",
];
async function webSweep(env, store, force) {
  const name = "Web search", today = todayStr();
  const st = (await store.get("stat:" + name)) || {};
  const old = ((await store.get("raw:" + name)) || []).filter(x => x.deadline && x.deadline >= today);
  if (!force && st.at && Date.now() - new Date(st.at) < 6 * 3600e3) return { ...st, skipped: true };
  const base = "https://generativelanguage.googleapis.com/v1beta", headers = { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY };
  const found = [], errs = [];
  for (const ask of WEB_ASKS) {
    const prompt = PROFILE + "\n\nToday is " + today + ". Use Google Search. " + ask +
      "\nList only real notices that are still open: the closing date must be after today. Skip awarded contracts, job posts for individuals, and anything you are not sure is a real current notice." +
      "\nAnswer with only a JSON array (no other text), up to 8 items: [{\"title\":\"\",\"buyer\":\"\",\"country\":\"\",\"deadline\":\"YYYY-MM-DD\",\"link\":\"https://... the notice page\",\"type\":\"Tender / RFP / EOI ...\",\"summary\":\"one short sentence\"}]. If none, answer [].";
    let got = null, lastErr = "";
    for (const model of ["gemini-2.5-flash", "gemini-flash-latest", "gemini-2.5-flash-lite"]) {
      const r = await fetch(`${base}/models/${model}:generateContent`, { method: "POST", headers,
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0 } }) });
      if (!r.ok) { lastErr = "Gemini " + r.status; if (r.status === 400 && /API key/i.test(await r.text())) throw new Error("Gemini key refused"); continue; }
      const d = await r.json(), txt = (d?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
      const a = txt.indexOf("["), b = txt.lastIndexOf("]");
      try { got = a >= 0 && b > a ? JSON.parse(txt.slice(a, b + 1)) : []; } catch (e) { got = null; lastErr = "unreadable answer"; continue; }
      break;
    }
    if (!got) { errs.push(lastErr); continue; }
    for (const x of got) {
      const dl = day(x && x.deadline), title = strip(x && x.title);
      if (!title || !dl || dl < today) continue;
      found.push({ id: "web-" + hash((title + "|" + strip(x.buyer)).toLowerCase()), source: "Web search", title, client: [strip(x.buyer), strip(x.country)].filter(Boolean).join(" · "),
        country: strip(x.country), type: strip(x.type), deadline: dl, funding: "", link: /^https?:\/\//.test(x.link || "") ? String(x.link) : "", text: strip(x.summary).slice(0, 400) });
    }
  }
  if (errs.length === WEB_ASKS.length) { const err = errs[0] || "no answer"; await saveStat(store, name, { ok: false, error: err, kept: old.length }); return { ok: false, error: err }; }
  // Check each new link once (at most 12): a page that does not open is replaced by a Google search for the title.
  const known = new Map(old.map(x => [x.id, x]));
  let checks = 0;
  for (const x of found) {
    if (known.has(x.id)) continue;
    let ok = false;
    if (x.link && checks < 12) {
      checks++;
      try { const c = new AbortController(), tm = setTimeout(() => c.abort(), 6000);
        const r = await fetch(x.link, { headers: UA, redirect: "follow", signal: c.signal }); clearTimeout(tm);
        ok = r.status < 400 || r.status === 403 || r.status === 401;      // 401/403: page exists but asks for a login or blocks robots
      } catch (e) {}
    }
    if (!ok) { x.link = "https://www.google.com/search?q=" + encodeURIComponent(x.title + " " + (x.client || "")); x.text = (x.text ? x.text + " " : "") + "(Link not confirmed: search result.)"; }
    known.set(x.id, x);
  }
  const list = [...known.values()].filter(x => x.deadline >= today).slice(-80);
  await store.put("raw:" + name, list); await saveStat(store, name, { ok: true, found: list.length, newFinds: found.length });
  return { ok: true, found: list.length };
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

// ---- Phone alerts (Web Push). Keys are made once and kept in the store; nothing secret lives in the code. ----
const FB_PROJECT = "tender-radar-30df4", OWNER = "gangahoria@gmail.com";
const b64u = s => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(s).length / 4) * 4, "=")), c => c.charCodeAt(0));
const toB64u = buf => { let t = ""; new Uint8Array(buf).forEach(b => t += String.fromCharCode(b)); return btoa(t).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
let JWKS = null, JWKS_AT = 0;
async function ownerOk(request) {
  try {
    const tok = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const [h, p, sig] = tok.split("."); if (!sig) return false;
    const head = JSON.parse(new TextDecoder().decode(b64u(h))), pay = JSON.parse(new TextDecoder().decode(b64u(p)));
    if (pay.aud !== FB_PROJECT || pay.iss !== "https://securetoken.google.com/" + FB_PROJECT || pay.exp < Date.now() / 1000 || String(pay.email || "").toLowerCase() !== OWNER || !pay.email_verified) return false;
    if (!JWKS || Date.now() - JWKS_AT > 3600e3) { JWKS = (await (await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")).json()).keys; JWKS_AT = Date.now(); }
    const jwk = JWKS.find(k => k.kid === head.kid); if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(sig), new TextEncoder().encode(h + "." + p));
  } catch (e) { return false; }
}
async function vapidKeys(store) {
  let v = await store.get("vapid");
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    v = { priv: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: toB64u(await crypto.subtle.exportKey("raw", kp.publicKey)) };
    await store.put("vapid", v);
  }
  return v;
}
// Sends an alert to every phone that turned alerts on. The text itself is fetched by the phone from /note.
async function pushAll(store, note) {
  await store.put("note", { ...note, at: new Date().toISOString() });
  const subs = (await store.get("subs")) || []; if (!subs.length) return { sent: 0 };
  const v = await vapidKeys(store), enc = new TextEncoder();
  const key = await crypto.subtle.importKey("jwk", v.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const keep = []; let sent = 0, lastErr = "";
  for (const s of subs) {
    try {
      const h = toB64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
      const p = toB64u(enc.encode(JSON.stringify({ aud: new URL(s.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:" + OWNER })));
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(h + "." + p));
      const r = await fetch(s.endpoint, { method: "POST", headers: { Authorization: `vapid t=${h}.${p}.${toB64u(sig)}, k=${v.pub}`, TTL: "86400", Urgency: "high" } });
      if (r.status === 404 || r.status === 410) continue;           // phone turned alerts off
      keep.push(s); if (r.ok) sent++; else lastErr = "push " + r.status + " " + (await r.text()).slice(0, 120);
    } catch (e) { keep.push(s); lastErr = String(e.message || e); }
  }
  await store.put("subs", keep);
  return { sent, phones: keep.length, error: lastErr };
}

export class RadarStore extends DurableObject {
  async get(k) { return (await this.ctx.storage.get(k)) ?? null; }
  async put(k, v) { await this.ctx.storage.put(k, v); }
}

// One scan: read the sources, score only notices not scored before (scores are kept), save the result.
// Same tender published more than once (e.g. a World Bank notice and its re-issue): same client, similar title.
const STOP = new Set("the and for of to in on with a an by from at des de la le du et les services service supply provision consultancy consulting consultant procurement design development system systems airport airports international project tender notice works plan request proposal expression interest invitation bid national".split(" "));
const toks = t => new Set(String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]+/g, " ").split(" ").filter(w => w.length > 2 && !STOP.has(w)));
function sameTender(a, b) {
  if (a.link && a.link === b.link) return true;
  const ta = toks(a.title), tb = toks(b.title), ca = toks(a.client), cb = toks(b.client);
  let i = 0; ta.forEach(w => { if (tb.has(w)) i++; });
  let ci = 0; ca.forEach(w => { if (cb.has(w)) ci++; });
  const j = i / Math.max(1, new Set([...ta, ...tb]).size);
  if (a.deadline && b.deadline && Math.abs(new Date(a.deadline) - new Date(b.deadline)) / 864e5 > 3) return false;   // different closing dates: different tenders
  return (ci > 0 || (a.country && a.country === b.country)) && (j >= 0.3 || (i >= 3 && j >= 0.2) || (ci >= 2 && i >= 2 && j >= 0.2));
}
function dedupe(list) {           // keeps the first of each group (the list is already best-first)
  const out = [];
  for (const x of list) { const d = out.find(y => sameTender(x, y)); if (d) { d.dups = (d.dups || 0) + 1; if (!d.deadline && x.deadline) d.deadline = x.deadline; } else out.push({ ...x }); }
  return out;
}

async function runScan(env) {
  const store = env.STORE.get(env.STORE.idFromName("main"));
  const sources = [];
  let all = [];
  for (const [name, fn] of [["World Bank", worldBank], ["EU TED", ted], ["UNDP", undp]]) {
    try { const r = await fn(); sources.push({ name, ok: true, found: r.length }); all = all.concat(r); await store.put("raw:" + name, r); }
    catch (e) {
      // Keep yesterday's notices from this source so nothing disappears (or comes back as NEW) because of one bad morning.
      const old = (await store.get("raw:" + name)) || [];
      sources.push({ name, ok: false, error: String(e.message || e).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 100), kept: old.length });
      all = all.concat(old);
    }
  }
  // UK Find a Tender and Web search run on their own; here we only read what they kept.
  for (const name of ["UK Find a Tender", "Web search"]) {
    const st = (await store.get("stat:" + name)) || null, raw = (await store.get("raw:" + name)) || [], today = new Date().toISOString().slice(0, 10);
    const open = raw.filter(x => !x.deadline || x.deadline >= today);
    sources.push(!st ? { name, ok: true, found: open.length, pending: true } : st.ok ? { name, ok: true, found: open.length, at: st.at } : { name, ok: false, error: st.error, kept: open.length, at: st.at });
    all = all.concat(open);
  }
  const avia = all.filter(x => x.cpvAvia || /^web-/.test(x.id) || (/^(undp|ungm|uk)-/.test(x.id) ? AVIA_UN : AVIA).test(x.title + " " + (x.project || "") + " " + (x.text || ""))).slice(0, 200);
  const cache = (await store.get("scores")) || {};
  const todo = avia.filter(x => !cache[x.id]).slice(0, 120);
  let scoreError = "";
  if (todo.length) { try { Object.assign(cache, await score(todo, env)); } catch (e) { scoreError = String(e.message || e); } }
  const keep = {}; avia.forEach(x => { if (cache[x.id]) keep[x.id] = cache[x.id]; });
  await store.put("scores", keep);
  const order = { High: 0, Medium: 1, Low: 2 };
  const items = avia.map(x => { const c = keep[x.id] || {}; return { ...x, original: x.title, title: c.en || x.title, fit: c.fit || (scoreError ? "Unscored" : "None"), why: c.why || "" }; })
    .filter(x => x.fit !== "None").map(({ text, project, ...x }) => x)
    .sort((a, b) => (order[a.fit] ?? 3) - (order[b.fit] ?? 3) || String(b.deadline || "").localeCompare(String(a.deadline || "")));
  const itemsD = dedupe(items); items.length = 0; items.push(...itemsD);
  const prev = (await store.get("latest")) || { items: [] }, had = new Set((prev.items || []).map(x => x.id)), seen = new Set((await store.get("seenIds")) || []);
  const fresh = items.filter(x => !had.has(x.id) && !seen.has(x.id));
  // Every notice each source returned, with what happened to it, so the app can show the ones that didn't match.
  const aviaIds = new Set(avia.map(x => x.id));
  const list = all.map(x => { const c = keep[x.id] || {}, st = !aviaIds.has(x.id) ? "other" : c.fit && c.fit !== "None" ? "match" : c.fit === "None" ? "no" : "unscored";
    return { id: x.id, s: x.source, t: (c.en || x.title || "").slice(0, 200), c: (x.client || "").slice(0, 90), d: x.deadline || "", l: x.link || "", st, fit: c.fit || "", why: (c.why || "").slice(0, 160) }; });
  const result = { at: new Date().toISOString(), sources, checked: todo.length, total: avia.length, items, list, scoreError, tedStats: TED_STATS, newCount: fresh.length,
    newHigh: fresh.filter(x => x.fit === "High").length };
  await store.put("latest", result);
  return result;
}

export default {
  async scheduled(event, env, ctx) {
    const store0 = env.STORE.get(env.STORE.idFromName("main"));
    if (event.cron === "20 5 * * *") { ctx.waitUntil(ukFts(store0)); return; }
    if (event.cron === "40 5 * * *") { ctx.waitUntil(webSweep(env, store0, true).catch(e => saveStat(store0, "Web search", { ok: false, error: String(e.message || e).slice(0, 100) }))); return; }
    ctx.waitUntil((async () => {
      const r = await runScan(env), store = env.STORE.get(env.STORE.idFromName("main"));
      if (r.newCount) await pushAll(store, { n: r.newCount, body: r.newCount + " new tender" + (r.newCount > 1 ? "s" : "") + " on the radar" + (r.newHigh ? " (" + r.newHigh + " high fit)" : "") });
    })());
  },
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const ok = (env.ALLOWED_ORIGIN || "").split(",").map(s => s.trim()).includes(origin);
    const cors = { "Access-Control-Allow-Origin": ok ? origin : "null", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Vary": "Origin" };
    const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
    if (request.method === "OPTIONS") return new Response(null, { status: ok ? 204 : 403, headers: cors });
    // Phone alert from the letters robot (uats): "everyone has answered". It carries that robot's key; the first key seen
    // is kept and later alerts must match it. At most one alert every 10 minutes.
    if (request.method === "POST" && new URL(request.url).pathname === "/notify") {
      const st = env.STORE.get(env.STORE.idFromName("main")); let b = {}; try { b = await request.json(); } catch (e) {}
      const key = String(b.key || ""), have = await st.get("notifyKey"); if (key.length < 20) return new Response("no", { status: 403 });
      if (!have) await st.put("notifyKey", key); else if (have !== key) return new Response("no", { status: 403 });
      const last = await st.get("notifyAt"); if (last && Date.now() - last < 600e3) return new Response("later");
      await st.put("notifyAt", Date.now());
      const r = await pushAll(st, { n: 1, body: String(b.body || "New answers on your tender letter").slice(0, 160) });
      return new Response(JSON.stringify(r), { headers: { "Content-Type": "application/json" } });
    }
    if (!ok) return json({ error: "origin not allowed" }, 403);
    if (request.method === "GET" && new URL(request.url).pathname === "/diag") {
      const L = (await env.STORE.get(env.STORE.idFromName("main")).get("latest")) || {}, by = {};
      (L.list || []).forEach(x => { const b = by[x.s] = by[x.s] || { read: 0, aviation: 0, match: 0, no: 0, unscored: 0, titles: [] }; b.read++; if (x.st !== "other") { b.aviation++; b[x.st]++; if (b.titles.length < 40) b.titles.push(x.st.toUpperCase() + " | " + (x.fit || "-") + " | " + x.t + (x.why ? " | " + x.why : "")); } });
      return new Response(JSON.stringify({ at: L.at, sources: L.sources, ted: L.tedStats, scoreError: L.scoreError || "", cards: (L.items || []).length, by }, null, 1), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    if (request.method !== "POST") return json({ error: "use POST" }, 405);
    let body = {}; try { body = await request.json(); } catch (e) {}
    const store = env.STORE.get(env.STORE.idFromName("main")), path = new URL(request.url).pathname;
    if (path === "/vapid") return json({ key: (await vapidKeys(store)).pub });
    if (path === "/note") return json((await store.get("note")) || {});
    if (path === "/subscribe" || path === "/test-alert") {
      if (!(await ownerOk(request))) return json({ error: "not allowed" }, 403);
      if (path === "/subscribe") {
        const sub = body.sub; if (!sub || !/^https:\/\//.test(sub.endpoint || "")) return json({ error: "no subscription" }, 400);
        const subs = ((await store.get("subs")) || []).filter(x => x.endpoint !== sub.endpoint); subs.push({ endpoint: sub.endpoint, at: new Date().toISOString() });
        await store.put("subs", subs.slice(-5)); return json({ ok: true, phones: subs.length });
      }
      return json(await pushAll(store, { n: 1, body: "Test alert: this is how new tenders will reach you" }));
    }
    if (!env.GEMINI_API_KEY) return json({ error: "missing GEMINI_API_KEY" }, 500);
    // Scan now calls these two first, each as its own run. UK at most every 30 minutes, web search at most every 6 hours.
    if (path === "/extra-uk") { const st = (await store.get("stat:UK Find a Tender")) || {};
      if (st.at && Date.now() - new Date(st.at) < 1800e3) return json({ ...st, skipped: true }); return json(await ukFts(store)); }
    if (path === "/extra-web") { try { return json(await webSweep(env, store, false)); }
      catch (e) { const err = String(e.message || e).slice(0, 100); await saveStat(store, "Web search", { ok: false, error: err }); return json({ ok: false, error: err }); } }
    if (Array.isArray(body.seen)) await store.put("seenIds", body.seen.slice(-3000));
    const seen = new Set(Array.isArray(body.seen) ? body.seen : []);
    let r = null;
    if (body.mode === "latest") r = await env.STORE.get(env.STORE.idFromName("main")).get("latest");
    if (!r) r = await runScan(env);
    return json({ ...r, items: (r.items || []).filter(x => !seen.has(x.id)) });
  },
};
