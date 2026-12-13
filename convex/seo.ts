import { v, type Infer } from "convex/values";
import { httpAction, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { facilityName } from "./lib/facilityName";
import { HARM_RANK, type HarmLevel } from "./lib/severity";
import { reportPriceUsd } from "./revenue";
import { allow } from "./limits";

/**
 * Public, server-rendered pages: one per facility, one per state, and the
 * sitemap that lists them.
 *
 * The app is a single page that keeps its screens in React state, so to a
 * search engine all of Ombuds is one URL with an empty <div>. Meanwhile the
 * thing families actually type is a facility's name — "Rio Hondo Subacute
 * reviews", "nursing homes in Pomona" — and the pages that answer it today are
 * referral sites paid by the facility. A family deserves to find the federal
 * record first. Each of these pages is plain HTML that loads without
 * JavaScript, says what the record says in words, and links into the app for
 * everything live.
 *
 * Nothing on these pages is new information: every figure is the CMS record
 * the app already shows, with the same rules — a figure CMS did not publish is
 * left out, never shown as zero, and harm is the only thing in red.
 */

// =============================================================================
// Data
// =============================================================================

/** CMS certifies facilities in every state, DC and five territories. */
export const STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California",
  CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan",
  MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
  NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota",
  OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
  TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia",
  WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
  PR: "Puerto Rico", GU: "Guam", VI: "U.S. Virgin Islands",
  MP: "Northern Mariana Islands", AS: "American Samoa",
};

const finding = v.object({
  harmLevel: v.string(),
  surveyDate: v.number(),
  isComplaint: v.boolean(),
  text: v.string(),
  translated: v.boolean(),
});

const neighbour = v.object({
  ccn: v.string(),
  name: v.string(),
  city: v.string(),
  state: v.string(),
  overallRating: v.number(),
});

const facilityPageData = v.object({
  ccn: v.string(),
  name: v.string(),
  address: v.string(),
  city: v.string(),
  state: v.string(),
  zip: v.string(),
  phone: v.string(),
  ownershipType: v.string(),
  certifiedBeds: v.number(),
  overallRating: v.number(),
  healthInspectionRating: v.number(),
  staffingRating: v.number(),
  qmRating: v.number(),
  abuseIcon: v.boolean(),
  specialFocusStatus: v.union(v.string(), v.null()),
  numberOfFines: v.union(v.number(), v.null()),
  totalFinesUsd: v.union(v.number(), v.null()),
  changedOwnershipLast12Months: v.union(v.boolean(), v.null()),
  rnHoursWeekend: v.union(v.number(), v.null()),
  nurseTurnover: v.union(v.number(), v.null()),
  lastCmsSync: v.number(),
  // False when the findings have never been loaded. The page then says so
  // rather than reporting a record it has not read.
  recordLoaded: v.boolean(),
  counts: v.object({
    total: v.number(),
    immediateJeopardy: v.number(),
    actualHarm: v.number(),
    complaints: v.number(),
  }),
  latestSurveyDate: v.number(),
  worst: v.array(finding),
  riskSummary: v.union(v.string(), v.null()),
  nearby: v.array(neighbour),
});

type FacilityPage = Infer<typeof facilityPageData>;

export const facilityPage = internalQuery({
  args: { ccn: v.string() },
  returns: v.union(
    v.null(),
    facilityPageData,
  ),
  handler: async (ctx, { ccn }) => {
    const f = await ctx.db
      .query("facilities")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .unique();
    if (!f) return null;

    const rows = await ctx.db
      .query("deficiencies")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .collect();
    const counts = {
      total: rows.length,
      immediateJeopardy: rows.filter((r) => r.harmLevel === "immediate_jeopardy").length,
      actualHarm: rows.filter((r) => r.harmLevel === "actual_harm").length,
      complaints: rows.filter((r) => r.isComplaint).length,
    };
    const latestSurveyDate = rows.reduce((m, r) => Math.max(m, r.surveyDate), 0);

    // The findings that harmed someone, worst and newest first. Only harm is
    // listed on the public page; the full history is one click away in the app.
    const harmful = rows
      .filter((r) => HARM_RANK[r.harmLevel as HarmLevel] >= HARM_RANK.actual_harm)
      .sort(
        (a, b) =>
          HARM_RANK[b.harmLevel as HarmLevel] - HARM_RANK[a.harmLevel as HarmLevel] ||
          b.surveyDate - a.surveyDate,
      )
      .slice(0, 8);
    const worst = [];
    for (const r of harmful) {
      // Cached translations only. A crawler fetching a page must never cost a
      // model call; an untranslated finding shows the federal wording instead.
      const t = await ctx.db
        .query("tagTranslations")
        .withIndex("by_tag_severity", (q) =>
          q.eq("tag", r.tag).eq("scopeSeverity", r.scopeSeverity),
        )
        .first();
      worst.push({
        harmLevel: r.harmLevel,
        surveyDate: r.surveyDate,
        isComplaint: r.isComplaint,
        text: t?.plainEnglish ?? r.tagDescription,
        translated: Boolean(t),
      });
    }

    const summary = await ctx.db
      .query("facilityRiskSummaries")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .first();
    // A summary written from an older record could describe a pattern the
    // current record contradicts, so it is only shown while its basis holds.
    const riskSummary =
      summary &&
      summary.citationCount === rows.length &&
      summary.latestSurveyDate === latestSurveyDate
        ? summary.summary
        : null;

    const sameCity = await ctx.db
      .query("facilities")
      .withIndex("by_state_city", (q) => q.eq("state", f.state).eq("city", f.city))
      .take(13);
    const nearby = sameCity
      .filter((n) => n.ccn !== ccn)
      .slice(0, 12)
      .map((n) => ({
        ccn: n.ccn,
        name: n.name,
        city: n.city,
        state: n.state,
        overallRating: n.overallRating,
      }));

    return {
      ccn: f.ccn,
      name: f.name,
      address: f.address,
      city: f.city,
      state: f.state,
      zip: f.zip,
      phone: f.phone,
      ownershipType: f.ownershipType,
      certifiedBeds: f.certifiedBeds,
      overallRating: f.overallRating,
      healthInspectionRating: f.healthInspectionRating,
      staffingRating: f.staffingRating,
      qmRating: f.qmRating,
      abuseIcon: f.abuseIcon,
      specialFocusStatus: f.specialFocusStatus ?? null,
      numberOfFines: f.numberOfFines ?? null,
      totalFinesUsd: f.totalFinesUsd ?? null,
      changedOwnershipLast12Months: f.changedOwnershipLast12Months ?? null,
      rnHoursWeekend: f.rnHoursWeekend ?? null,
      nurseTurnover: f.nurseTurnover ?? null,
      lastCmsSync: f.lastCmsSync,
      recordLoaded: Boolean(f.deficienciesSyncedAt) || rows.length > 0,
      counts,
      latestSurveyDate,
      worst,
      riskSummary,
      nearby,
    };
  },
});

export const stateFacilities = internalQuery({
  args: { state: v.string() },
  returns: v.array(
    v.object({
      ccn: v.string(),
      name: v.string(),
      city: v.string(),
      overallRating: v.number(),
      abuseIcon: v.boolean(),
      specialFocus: v.boolean(),
      numberOfFines: v.union(v.number(), v.null()),
      lastCmsSync: v.number(),
    }),
  ),
  handler: async (ctx, { state }) => {
    const rows = await ctx.db
      .query("facilities")
      .withIndex("by_state_city", (q) => q.eq("state", state))
      .collect();
    return rows.map((f) => ({
      ccn: f.ccn,
      name: f.name,
      city: f.city,
      overallRating: f.overallRating,
      abuseIcon: f.abuseIcon,
      specialFocus: Boolean(f.specialFocusStatus),
      numberOfFines: f.numberOfFines ?? null,
      lastCmsSync: f.lastCmsSync,
    }));
  },
});

// =============================================================================
// Rendering
// =============================================================================

function esc(s: string | number): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80)
      .replace(/-+$/, "") || "facility"
  );
}

export function facilityPath(f: { ccn: string; name: string; state: string }): string {
  return `/nursing-homes/${f.state.toLowerCase()}/${encodeURIComponent(f.ccn)}-${slugify(f.name)}`;
}

function fmtDate(ms: number): string {
  if (!ms) return "date not published";
  return new Date(ms).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

function fmtUsd(n: number): string {
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

function stars(n: number): string {
  return n >= 1 && n <= 5 ? `${n} of 5` : "not published by CMS";
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

const CSS = `
:root{--paper:#fbfbfc;--sunk:#f1f2f5;--ink:#14171a;--muted:#5b6570;--rule:#d8dce1;--focus:#005ea2;--harm:#b3241c;--harm-soft:#fdf0ef}
@media (prefers-color-scheme:dark){:root{--paper:#101315;--sunk:#171b1e;--ink:#e8ebee;--muted:#9aa4ad;--rule:#2b3236;--focus:#7cc4ff;--harm:#ff8a80;--harm-soft:#2a1210}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 "Public Sans",system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--focus)}
header,main,footer{max-width:860px;margin:0 auto;padding:0 20px}
header{padding-top:18px;padding-bottom:14px;border-bottom:1px solid var(--rule);max-width:none}
header a{font-weight:800;letter-spacing:.16em;text-transform:uppercase;color:var(--ink);text-decoration:none}
h1{font-size:30px;line-height:1.1;letter-spacing:-.02em;margin:28px 0 8px}
h2{font-size:20px;margin:32px 0 8px}
.muted{color:var(--muted)}
.meta{font-size:13px;color:var(--muted)}
.harm{color:var(--harm);font-weight:700}
.banner{background:var(--harm-soft);border-left:4px solid var(--harm);padding:12px 16px;margin:16px 0}
dl.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px 28px;margin:12px 0}
dl.facts dt{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);font-weight:700}
dl.facts dd{margin:2px 0 0}
ul.findings{list-style:none;padding:0}
ul.findings li{border-top:1px solid var(--rule);padding:12px 0}
.cta{background:var(--sunk);border:1px solid var(--rule);border-radius:8px;padding:18px 20px;margin:28px 0}
.btn{display:inline-block;background:var(--ink);color:var(--paper);border:1px solid var(--ink);font-weight:700;padding:10px 16px;border-radius:6px;text-decoration:none;margin:8px 8px 0 0}
.btn.quiet{background:transparent;color:var(--ink);border-color:var(--muted)}
ul.list{padding-left:18px}
ul.list li{margin:4px 0}
footer{margin-top:48px;padding-top:16px;padding-bottom:32px;border-top:1px solid var(--rule)}
`;

function page(args: {
  title: string;
  description: string;
  canonical: string;
  body: string;
  jsonLd?: object;
  noindex?: boolean;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(args.title)}</title>
<meta name="description" content="${esc(args.description)}">
<link rel="canonical" href="${esc(args.canonical)}">${args.noindex ? '\n<meta name="robots" content="noindex">' : ""}
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(args.title)}">
<meta property="og:description" content="${esc(args.description)}">
<meta property="og:url" content="${esc(args.canonical)}">
<link rel="icon" type="image/svg+xml" href="/logo.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Public+Sans:wght@400;700;800&display=swap">
<style>${CSS}</style>
${args.jsonLd ? `<script type="application/ld+json">${JSON.stringify(args.jsonLd).replace(/</g, "\\u003c")}</script>` : ""}
</head>
<body>
<header><a href="/">Ombuds</a></header>
<main>
${args.body}
</main>
<footer>
<p class="meta">Inspection data is the public federal record from the CMS Provider Data Catalog, updated monthly. Plain-English explanations are generated from that record. Ombuds takes no money from facilities — none can pay to appear, rank higher, or be left out. This is not medical, legal, or financial advice. Ombuds is independent and is not part of, or endorsed by, any state Long-Term Care Ombudsman Program; your <a href="https://theconsumervoice.org/get_help">state ombudsman</a> is a free government advocate for residents.</p>
<p class="meta"><a href="/nursing-homes">Nursing homes by state</a> · <a href="/">Search near a ZIP code</a> · <a href="/?offer=report&amp;from=seo">Shortlist report</a> · <a href="/?offer=pro&amp;from=seo">For professionals</a></p>
</footer>
</body>
</html>`;
}

const HARM_WORDS: Record<string, string> = {
  immediate_jeopardy: "Immediate jeopardy — serious injury or death was likely",
  actual_harm: "A resident was harmed",
};

export function renderFacility(f: FacilityPage, origin: string): string {
  const name = facilityName(f.name);
  const stateName = STATES[f.state] ?? f.state;
  const harmTotal = f.counts.actualHarm + f.counts.immediateJeopardy;
  const price = reportPriceUsd();

  const facts: [string, string, boolean?][] = [
    ["CMS overall rating", stars(f.overallRating)],
    ["Health inspections", stars(f.healthInspectionRating)],
    ["Staffing", stars(f.staffingRating)],
    ["Quality measures", stars(f.qmRating)],
    ["Ownership", f.ownershipType || "not published"],
    ["Certified beds", f.certifiedBeds ? String(f.certifiedBeds) : "not published"],
  ];
  if (f.numberOfFines !== null) {
    facts.push([
      "Federal fines",
      f.numberOfFines === 0
        ? "None on record"
        : `${plural(f.numberOfFines, "fine")}${f.totalFinesUsd !== null ? `, ${fmtUsd(f.totalFinesUsd)} in total` : ""}`,
    ]);
  }
  if (f.rnHoursWeekend !== null) {
    facts.push([
      "Registered nurse time at weekends",
      `${f.rnHoursWeekend.toFixed(2)} hours per resident per day`,
    ]);
  }
  if (f.nurseTurnover !== null) {
    facts.push(["Nursing staff turnover", `${f.nurseTurnover.toFixed(1)}% in a year`]);
  }
  if (f.changedOwnershipLast12Months !== null) {
    facts.push([
      "Change of ownership",
      f.changedOwnershipLast12Months ? "Yes, in the last 12 months" : "None in the last 12 months",
    ]);
  }

  const banners: string[] = [];
  if (f.counts.immediateJeopardy > 0) {
    banners.push(
      `<p class="banner"><span class="harm">${plural(f.counts.immediateJeopardy, "finding")} of immediate jeopardy</span> — inspectors found residents at risk of serious injury or death.</p>`,
    );
  }
  if (f.specialFocusStatus) {
    const code = f.specialFocusStatus.trim().toUpperCase();
    const status =
      code === "SFF"
        ? "is on CMS's Special Focus Facility list"
        : code === "SFF CANDIDATE"
          ? "is a candidate for CMS's Special Focus Facility list"
          : `has CMS special focus status "${f.specialFocusStatus}"`;
    banners.push(
      `<p class="banner"><span class="harm">This facility ${esc(status)}.</span> CMS uses that list for facilities with a sustained history of serious quality problems.</p>`,
    );
  }
  if (f.abuseIcon) {
    banners.push(
      `<p class="banner"><span class="harm">CMS flags this facility for abuse citations.</span></p>`,
    );
  }

  const lede = !f.recordLoaded
    ? `We have not loaded ${esc(name)}'s inspection findings yet, so this page does not say whether inspectors found problems. <a href="/?facility=${encodeURIComponent(f.ccn)}&amp;from=seo">Open the full record</a> to load them — it takes a few seconds.`
    : f.counts.total === 0
      ? `The federal record holds no inspection findings for ${esc(name)}.`
      : `Federal inspectors recorded ${plural(f.counts.total, "finding")} at ${esc(name)}${
          harmTotal > 0
            ? `, <span class="harm">${harmTotal.toLocaleString("en-US")} of which harmed a resident or put residents in immediate jeopardy</span>`
            : ", none of which harmed a resident"
        }. The most recent inspection on record was ${esc(fmtDate(f.latestSurveyDate))}.`;

  const findings =
    f.worst.length === 0
      ? ""
      : `<h2>Findings that harmed a resident</h2>
<ul class="findings">
${f.worst
  .map(
    (w) => `<li><span class="harm">${esc(HARM_WORDS[w.harmLevel] ?? w.harmLevel)}</span>
<div class="meta">Inspected ${esc(fmtDate(w.surveyDate))}${w.isComplaint ? " · found after a complaint" : ""}</div>
<p>${esc(w.text)}</p>${w.translated ? "" : `<p class="meta">Federal wording; the plain-English version is in the full record.</p>`}</li>`,
  )
  .join("\n")}
</ul>
${harmTotal > f.worst.length ? `<p class="muted">${plural(harmTotal - f.worst.length, "more harm finding")} in the <a href="/?facility=${encodeURIComponent(f.ccn)}&amp;from=seo">full record</a>.</p>` : ""}`;

  const nearby =
    f.nearby.length === 0
      ? ""
      : `<h2>Other certified nursing homes in ${esc(facilityName(f.city))}</h2>
<ul class="list">
${f.nearby
  .map(
    (n) =>
      `<li><a href="${esc(facilityPath(n))}">${esc(facilityName(n.name))}</a> <span class="meta">· CMS rating ${esc(stars(n.overallRating))}</span></li>`,
  )
  .join("\n")}
</ul>`;

  const body = `
<p class="meta"><a href="/nursing-homes">Nursing homes</a> › <a href="/nursing-homes/${esc(f.state.toLowerCase())}">${esc(stateName)}</a></p>
<h1>${esc(name)}</h1>
<p class="muted">${esc(facilityName(f.address))}, ${esc(facilityName(f.city))}, ${esc(f.state)} ${esc(f.zip)}${f.phone ? ` · ${esc(f.phone)}` : ""} · Medicare-certified nursing home, CCN ${esc(f.ccn)}</p>
${banners.join("\n")}
<p>${lede}</p>
${f.riskSummary ? `<p><strong>The pattern:</strong> ${esc(f.riskSummary)}</p>` : ""}
<dl class="facts">
${facts.map(([t, d]) => `<div><dt>${esc(t)}</dt><dd>${esc(d)}</dd></div>`).join("\n")}
</dl>
<p class="meta">Federal record · CMS Provider Data Catalog, synced ${esc(fmtDate(f.lastCmsSync))}.</p>

<div class="cta">
<strong>What the record cannot tell you: does ${esc(name)} have a bed, and what does it really cost?</strong>
<p class="muted">No facility publishes its openings, its all-in monthly price, its waitlist or its night staffing. Ombuds asks every home on your shortlist by email and puts the answers next to the inspection record.</p>
<a class="btn" href="/?zip=${encodeURIComponent(f.zip)}&amp;from=seo">Compare homes near ${esc(f.zip)}</a>
<a class="btn quiet" href="/?facility=${encodeURIComponent(f.ccn)}&amp;from=seo">Every finding in plain English</a>
<p class="meta" style="margin-top:14px">Short on time? For ${esc(fmtUsd(price))}, one time, we contact every home on your shortlist for you and send a written comparison. <a href="/?offer=report&amp;zip=${encodeURIComponent(f.zip)}&amp;from=seo">Get a shortlist report</a>. Facilities never pay us.</p>
</div>

${findings}
${nearby}`;

  return page({
    title: `${name}, ${facilityName(f.city)} ${f.state} — inspections, fines and staffing | Ombuds`,
    description: !f.recordLoaded
      ? `${name} in ${facilityName(f.city)}, ${f.state}: CMS ratings, fines and staffing from the federal record, from a service that takes no money from facilities.`
      : `${name} in ${facilityName(f.city)}, ${f.state}: ${plural(f.counts.total, "inspection finding")}, ${harmTotal} that harmed a resident${
      f.numberOfFines ? `, ${plural(f.numberOfFines, "federal fine")}` : ""
    }. The federal record in plain English, from a service that takes no money from facilities.`,
    canonical: origin + facilityPath(f),
    body,
    // An unread record is not a page anyone should land on from a search.
    // The next crawl, after the findings have loaded, gets the real one.
    noindex: !f.recordLoaded,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "MedicalOrganization",
      name,
      telephone: f.phone || undefined,
      address: {
        "@type": "PostalAddress",
        streetAddress: f.address,
        addressLocality: facilityName(f.city),
        addressRegion: f.state,
        postalCode: f.zip,
        addressCountry: "US",
      },
    },
  });
}

type StateRow = {
  ccn: string;
  name: string;
  city: string;
  overallRating: number;
  abuseIcon: boolean;
  specialFocus: boolean;
  numberOfFines: number | null;
};

export function renderState(code: string, rows: StateRow[], origin: string): string {
  const stateName = STATES[code];
  const byCity = new Map<string, StateRow[]>();
  for (const r of rows) {
    const city = facilityName(r.city);
    byCity.set(city, [...(byCity.get(city) ?? []), r]);
  }
  const cities = [...byCity.keys()].sort((a, b) => a.localeCompare(b));
  const flagged = rows.filter((r) => r.specialFocus || r.abuseIcon).length;

  const body =
    rows.length === 0
      ? `<h1>Nursing homes in ${esc(stateName)}</h1><p>We have not loaded ${esc(stateName)}'s federal records yet. <a href="/">Search by ZIP code</a> instead.</p>`
      : `
<p class="meta"><a href="/nursing-homes">Nursing homes</a> › ${esc(stateName)}</p>
<h1>Nursing homes in ${esc(stateName)}, by inspection record</h1>
<p>${plural(rows.length, "Medicare-certified nursing home")} in ${esc(stateName)}, in ${plural(cities.length, "city", "cities")}. ${
          flagged > 0
            ? `<span class="harm">${plural(flagged, "is", "are")} flagged by CMS</span> for abuse citations or as a Special Focus Facility.`
            : ""
        } Every facility links to its full federal record in plain English.</p>
<div class="cta"><strong>Looking for a bed near a particular town?</strong>
<p class="muted">Ombuds ranks every certified home near a ZIP code by its inspection record, then emails each one to ask about openings and real monthly cost.</p>
<a class="btn" href="/?from=seo&amp;offer=search">Search near a ZIP code</a></div>
${cities
  .map(
    (city) => `<h2>${esc(city)}</h2>
<ul class="list">
${byCity
  .get(city)!
  .sort((a, b) => a.name.localeCompare(b.name))
  .map(
    (r) =>
      `<li><a href="${esc(facilityPath({ ...r, state: code }))}">${esc(facilityName(r.name))}</a> <span class="meta">· CMS rating ${esc(stars(r.overallRating))}${
        r.numberOfFines ? ` · ${plural(r.numberOfFines, "fine")}` : ""
      }</span>${r.specialFocus ? ` <span class="harm">· Special Focus</span>` : ""}${r.abuseIcon ? ` <span class="harm">· abuse citation</span>` : ""}</li>`,
  )
  .join("\n")}
</ul>`,
  )
  .join("\n")}`;

  return page({
    title: `Nursing homes in ${stateName}: inspection records, fines and ratings | Ombuds`,
    description: `Every Medicare-certified nursing home in ${stateName}, with its federal inspection record, fines and staffing in plain English. Ombuds takes no money from facilities.`,
    canonical: `${origin}/nursing-homes/${code.toLowerCase()}`,
    body,
  });
}

export function renderStateIndex(origin: string): string {
  const body = `
<h1>Nursing homes by state</h1>
<p>Every Medicare-certified nursing home in the United States, with its federal inspection record read in plain English. No facility pays to appear here, and none can pay to be left out.</p>
<ul class="list" style="columns:2">
${Object.entries(STATES)
  .sort((a, b) => a[1].localeCompare(b[1]))
  .map(([code, name]) => `<li><a href="/nursing-homes/${code.toLowerCase()}">${esc(name)}</a></li>`)
  .join("\n")}
</ul>`;
  return page({
    title: "Nursing homes by state — federal inspection records in plain English | Ombuds",
    description:
      "Look up any Medicare-certified nursing home's inspection findings, fines and staffing. Ombuds takes no money from facilities.",
    canonical: `${origin}/nursing-homes`,
    body,
  });
}

// =============================================================================
// HTTP
// =============================================================================

function siteOrigin(req: Request): string {
  const configured = process.env.OMBUDS_PUBLIC_URL?.trim().replace(/\/+$/, "");
  return configured || new URL(req.url).origin;
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}

function notFound(origin: string): Response {
  return html(
    page({
      title: "Not found | Ombuds",
      description: "That page does not exist.",
      canonical: `${origin}/nursing-homes`,
      body: `<h1>We could not find that facility.</h1><p>It may have closed or lost its Medicare certification. <a href="/nursing-homes">Browse by state</a> or <a href="/">search near a ZIP code</a>.</p>`,
    }),
    404,
  );
}

const BOT_UA = /bot|crawl|spider|slurp|preview|fetch|monitor|headless|lighthouse/i;

/** /nursing-homes, /nursing-homes/ca, /nursing-homes/ca/055016-mount-san-antonio-gardens */
export const nursingHomes = httpAction(async (ctx, req) => {
  const origin = siteOrigin(req);
  const parts = new URL(req.url).pathname
    .split("/")
    .filter(Boolean)
    .slice(1)
    .map((p) => decodeURIComponent(p));
  const human = !BOT_UA.test(req.headers.get("user-agent") ?? "");

  if (parts.length === 0) return html(renderStateIndex(origin));

  const code = parts[0].toUpperCase();
  if (!STATES[code]) return notFound(origin);

  if (parts.length === 1) {
    const rows = await ctx.runQuery(internal.seo.stateFacilities, { state: code });
    if (human) {
      await ctx.runMutation(internal.revenue.recordEvent, {
        name: "seo_page_view",
        source: "state",
      });
    }
    return html(renderState(code, rows, origin), rows.length === 0 ? 404 : 200);
  }

  const ccn = parts[1].split("-")[0].toUpperCase();
  if (!/^[0-9A-Z]{6}$/.test(ccn)) return notFound(origin);
  let f = await ctx.runQuery(internal.seo.facilityPage, { ccn });
  if (!f) return notFound(origin);

  // First view of a facility nobody has looked at: load its findings from CMS
  // now, within a budget, rather than publish a page that reads as clean.
  if (!f.recordLoaded) {
    const gate = await allow(ctx, null, [{ name: "publicRecordPull" }]);
    if (gate.ok) {
      try {
        await ctx.runAction(internal.cms.ensureDeficiencies, { ccns: [ccn] });
        f = (await ctx.runQuery(internal.seo.facilityPage, { ccn })) ?? f;
      } catch (error) {
        console.error(`[seo] could not load findings for ${ccn}: ${error}`);
      }
    }
  }

  // One address per facility. A stale slug or a wrong state redirects rather
  // than serving the same page at two URLs.
  const canonicalPath = facilityPath(f);
  if (new URL(req.url).pathname !== canonicalPath) {
    return new Response(null, {
      status: 301,
      headers: { location: origin + canonicalPath },
    });
  }

  if (human) {
    await ctx.runMutation(internal.revenue.recordEvent, {
      name: "seo_page_view",
      ccn,
      source: "facility",
    });
  }
  return html(renderFacility(f, origin));
});

export const robots = httpAction(async (_ctx, req) => {
  const origin = siteOrigin(req);
  return new Response(
    `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /agentmail/\nDisallow: /firecrawl/\n\nSitemap: ${origin}/sitemap.xml\n`,
    { headers: { "content-type": "text/plain; charset=utf-8" } },
  );
});

/** A sitemap index: one child sitemap per state, so no single read is large. */
export const sitemapIndex = httpAction(async (_ctx, req) => {
  const origin = siteOrigin(req);
  const entries = [
    `<sitemap><loc>${origin}/sitemaps/index.xml</loc></sitemap>`,
    ...Object.keys(STATES).map(
      (code) => `<sitemap><loc>${origin}/sitemaps/${code.toLowerCase()}.xml</loc></sitemap>`,
    ),
  ];
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</sitemapindex>\n`,
    { headers: { "content-type": "application/xml; charset=utf-8" } },
  );
});

/** /sitemaps/index.xml (the hub pages) and /sitemaps/<state>.xml. */
export const sitemapPart = httpAction(async (ctx, req) => {
  const origin = siteOrigin(req);
  const name = new URL(req.url).pathname.split("/").pop() ?? "";
  const key = name.replace(/\.xml$/, "");
  const urls: { loc: string; lastmod?: number }[] = [];

  if (key === "index") {
    urls.push({ loc: `${origin}/` }, { loc: `${origin}/nursing-homes` });
  } else {
    const code = key.toUpperCase();
    if (!STATES[code]) return new Response("Not found", { status: 404 });
    const rows = await ctx.runQuery(internal.seo.stateFacilities, { state: code });
    if (rows.length > 0) {
      urls.push({ loc: `${origin}/nursing-homes/${code.toLowerCase()}` });
    }
    for (const r of rows) {
      urls.push({
        loc: origin + facilityPath({ ...r, state: code }),
        lastmod: r.lastCmsSync,
      });
    }
  }

  const body = urls
    .map(
      (u) =>
        `<url><loc>${esc(u.loc)}</loc>${u.lastmod ? `<lastmod>${new Date(u.lastmod).toISOString().slice(0, 10)}</lastmod>` : ""}</url>`,
    )
    .join("\n");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`,
    { headers: { "content-type": "application/xml; charset=utf-8" } },
  );
});
