import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { authTables } from "@convex-dev/auth/server";

/**
 * Federal source: CMS Provider Data Catalog, topic "Nursing homes including
 * rehab services". Updated monthly, ~14,600 certified facilities.
 *
 * Scope/severity letters A-L encode harm and spread:
 *   A,B,C -> minimal   D,E,F -> potential
 *   G,H,I -> actual_harm      J,K,L -> immediate_jeopardy
 * G and above is the number families actually need.
 */
const harmLevel = v.union(
  v.literal("minimal"),
  v.literal("potential"),
  v.literal("actual_harm"),
  v.literal("immediate_jeopardy"),
);

const spread = v.union(
  v.literal("isolated"),
  v.literal("pattern"),
  v.literal("widespread"),
);

/**
 * Where a Firecrawl contact-discovery run ended up. `no_website_found` and
 * `no_email_found` are ordinary outcomes, not errors: many nursing homes have
 * no site, a broken one, or no published address.
 */
const contactStatus = v.union(
  v.literal("pending"),
  v.literal("discovered"),
  v.literal("no_website_found"),
  v.literal("no_email_found"),
  v.literal("failed"),
);

/**
 * How worrying a piece of local press is. Assigned by the model, never by us,
 * and always shown next to the outlet and the link so the reader can judge for
 * themselves.
 */
const concernLevel = v.union(
  v.literal("informational"),
  v.literal("concerning"),
  v.literal("serious"),
);

export default defineSchema({
  ...authTables,

  facilities: defineTable({
    ccn: v.string(), // CMS federal provider number — unique key
    name: v.string(),
    address: v.string(),
    city: v.string(),
    state: v.string(),
    zip: v.string(),
    county: v.string(),
    phone: v.string(),
    ownershipType: v.string(), // for-profit / non-profit / government
    certifiedBeds: v.number(),
    overallRating: v.number(),
    healthInspectionRating: v.number(),
    staffingRating: v.number(),
    qmRating: v.number(),
    abuseIcon: v.boolean(), // CMS flags facilities with abuse citations
    latitude: v.number(),
    longitude: v.number(),
    // Columns most builders skip, and the reason the agent can do something
    // nobody else does: when a facility emails us "one caregiver to twelve
    // residents at night", we can put the federal staffing figure on the same
    // line. Optional throughout because CMS genuinely publishes "" for some
    // facilities, and an absent figure must read as absent rather than as zero
    // (CLAUDE.md section 6).
    rnHoursWeekend: v.optional(v.number()), // RN hours per resident per day, weekend
    totalNurseHours: v.optional(v.number()), // total nurse staffing hours per resident per day
    nurseTurnover: v.optional(v.number()), // total nursing staff turnover, percent
    specialFocusStatus: v.optional(v.string()), // CMS's own chronic-poor-performer flag
    numberOfFines: v.optional(v.number()),
    totalFinesUsd: v.optional(v.number()),
    changedOwnershipLast12Months: v.optional(v.boolean()),
    // CMS publishes a phone number and nothing else — no website, no email.
    // Everything below this line was found on the open web by Firecrawl.
    website: v.optional(v.string()),
    contactEmail: v.optional(v.string()),
    // The honest outcome of a discovery run. A facility we could not reach
    // keeps its place on the board with its safety record and its CMS phone
    // number: hiding it would reproduce exactly the filtering that A Place for
    // Mom does. 30-50% of runs end at `no_website_found` or `no_email_found`
    // and that is the expected, documented result (CLAUDE.md section 4).
    contactStatus: v.optional(contactStatus),
    // Provenance: the exact page the address was read off, so a family can go
    // and look at it themselves.
    contactSourceUrl: v.optional(v.string()),
    // Why a run failed, in words we are willing to show a user. Never swallowed.
    enrichmentError: v.optional(v.string()),
    enrichment: v.optional(
      v.object({
        careLevels: v.array(v.string()),
        roomTypes: v.array(v.string()),
        amenities: v.array(v.string()),
        publishedPricing: v.optional(v.string()),
      }),
    ),
    enrichedAt: v.optional(v.number()),
    newsScannedAt: v.optional(v.number()),
    // How many search results the last scan judged. Kept so a facility with
    // no publishable coverage can say what was actually done — "we reviewed
    // twelve results and none were about this home" is a finding; a blank
    // section is indistinguishable from a feature that never ran.
    newsResultsReviewed: v.optional(v.number()),
    // When this facility's inspection findings were last pulled from CMS.
    // Findings are loaded lazily, one facility at a time, so "no rows" means
    // either a clean record or a record nobody has loaded yet — and those must
    // never be confused. A facility loaded before this field existed is
    // recognised by having rows at all.
    deficienciesSyncedAt: v.optional(v.number()),
    lastCmsSync: v.number(),
  })
    .index("by_ccn", ["ccn"])
    .index("by_zip", ["zip"])
    .index("by_state_city", ["state", "city"])
    .index("by_rating", ["overallRating"])
    .index("by_contact_status", ["contactStatus"]),

  deficiencies: defineTable({
    ccn: v.string(),
    surveyDate: v.number(),
    tag: v.string(), // e.g. "F689"
    tagDescription: v.string(),
    scopeSeverity: v.string(), // "A".."L"
    harmLevel,
    spread,
    isComplaint: v.boolean(),
    correctionDate: v.optional(v.number()),
    // NO plainEnglish here. Translation lives in tagTranslations, joined at
    // read time. 300,000 rows share ~1,500 meanings. See CLAUDE.md section 10.
  })
    .index("by_ccn", ["ccn"])
    .index("by_ccn_harm", ["ccn", "harmLevel"])
    // The full history, newest inspection first, a page at a time. A facility
    // can carry two hundred findings; the detail page shows the worst 25 and
    // pages through the rest in date order rather than loading them all.
    .index("by_ccn_survey", ["ccn", "surveyDate"]),

  // The ONLY place OpenAI-translated text lives. Cached by (tag, scopeSeverity)
  // — this is the difference between ~$1 and ~$510.
  tagTranslations: defineTable({
    tag: v.string(), // "F689"
    scopeSeverity: v.string(), // "G"
    plainEnglish: v.string(),
    model: v.string(), // which model produced it — provenance
    createdAt: v.number(),
  }).index("by_tag_severity", ["tag", "scopeSeverity"]),

  // Full, untruncated citation text. The `deficiency_description` on a citation
  // row is truncated mid-sentence ("...prevent acc"), so ingest joins to the CMS
  // Citation Code Look-up (dataset tagd-9999, 643 rows) for the real wording.
  // Cheap, static, and shared by every facility — no LLM involved.
  tagCatalog: defineTable({
    tag: v.string(), // "F0689"
    prefix: v.string(), // "F"
    number: v.string(), // "0689"
    description: v.string(), // full CMS text
    category: v.string(), // "Quality of Life and Care Deficiencies"
  }).index("by_tag", ["tag"]),

  // Per-facility risk summary. Unlike tagTranslations this cannot be shared
  // between facilities — it describes one facility's pattern over time — so it
  // is cached per CCN and regenerated only when the citation history changes.
  // Generated LAZILY on facility view, never during ingest (CLAUDE.md s10).
  facilityRiskSummaries: defineTable({
    ccn: v.string(),
    summary: v.string(), // 2-3 sentences about the pattern, not a list
    pattern: v.union(
      v.literal("clean"),
      v.literal("isolated_incident"),
      v.literal("improving"),
      v.literal("recurring"),
      v.literal("severe_recurring"),
    ),
    citationCount: v.number(), // basis: how many citations it was written from
    latestSurveyDate: v.number(), // basis: newest survey it saw
    model: v.string(), // provenance — which model wrote it
    createdAt: v.number(),
  }).index("by_ccn", ["ccn"]),

  // Firecrawl search over recent local press.
  //
  // This table exists because of a timing gap, not a data gap. A state survey
  // is written up, disputed, and finally published to CMS months after the
  // inspector walked out; the county paper runs the lawsuit the week it is
  // filed. Everything here is dated and attributed to its outlet, and it is
  // never mixed in with the federal record on screen.
  facilityNews: defineTable({
    ccn: v.string(),
    title: v.string(),
    url: v.string(),
    outlet: v.string(), // hostname — the reader should see who published it
    snippet: v.string(),
    publishedAt: v.number(), // 0 when the outlet published no date
    concernLevel, // assigned by the model
    // One sentence on why this matters, written by the model from the snippet.
    whyItMatters: v.string(),
    model: v.string(), // provenance — which model judged it
    foundAt: v.number(),
  })
    .index("by_ccn", ["ccn"])
    // Dedupe key: the same story resurfaces on every rescan.
    .index("by_ccn_url", ["ccn", "url"]),

  // =========================================================================
  // State assisted-living licensing — coverage the federal record does not have
  // =========================================================================
  //
  // CMS certifies nursing homes. Assisted living, adult homes, and enriched
  // housing are licensed by the STATES and appear nowhere in the federal data,
  // so for a family whose parent does not need skilled nursing the CMS record
  // is silent. A durable Firecrawl crawl of a state licensing portal is how we
  // extend past that edge (CLAUDE.md section 4).

  // One durable crawl of one state's portal. The component owns the crawl's
  // own progress row; this is our app-side record of why we started it and
  // what we got out of it.
  licensingCrawls: defineTable({
    state: v.string(), // "NY"
    portalName: v.string(), // "NYS Health Profiles — Adult Care Facilities"
    url: v.string(),
    crawlId: v.string(), // Firecrawl component crawl id — subscribe to this
    jobId: v.optional(v.string()),
    mode: v.union(v.literal("webhook"), v.literal("poll")),
    status: v.union(
      v.literal("scraping"),
      v.literal("completed"),
      v.literal("failed"),
      v.literal("cancelled"),
    ),
    pagesStored: v.number(),
    facilitiesExtracted: v.number(),
    pagesWithNoRows: v.number(), // honest: most portal pages are navigation
    error: v.optional(v.string()),
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_state", ["state"])
    .index("by_crawl", ["crawlId"]),

  // A state-licensed facility that has no CMS certification number, because
  // the federal government does not regulate it.
  licensedFacilities: defineTable({
    state: v.string(),
    name: v.string(),
    address: v.string(),
    city: v.string(),
    zip: v.string(),
    phone: v.string(),
    careTypes: v.array(v.string()), // "Adult Home", "Assisted Living Residence"
    sourceUrl: v.string(), // provenance — the state page this was read from
    crawlId: v.string(),
    foundAt: v.number(),
  })
    .index("by_state", ["state"])
    .index("by_crawl", ["crawlId"])
    .index("by_state_city", ["state", "city"]),

  // One family's search.
  searches: defineTable({
    userId: v.id("users"),
    label: v.string(),
    zip: v.string(),
    radiusMiles: v.number(),
    careLevel: v.union(
      v.literal("independent"),
      v.literal("assisted"),
      v.literal("memory"),
      v.literal("skilled"),
    ),
    budgetMax: v.optional(v.number()),
    mustHaves: v.array(v.string()),
    // The AgentMail inbox this search's threads live in. One inbox per search
    // is the intended architecture; when the AgentMail plan will not issue
    // another inbox we fall back to the org inbox and record that here rather
    // than pretending, so the UI can say which it is.
    inboxId: v.string(),
    inboxEmail: v.string(),
    inboxMode: v.union(v.literal("dedicated"), v.literal("shared")),
    // False only when both OMBUDS_DEMO_MODE=false and OMBUDS_ALLOW_REAL_SENDS=true
    // at the moment the campaign ran. See convex/lib/sendGuard.ts.
    demoMode: v.boolean(),
    isSample: v.boolean(), // true for the judge cold-open run
    campaignStartedAt: v.optional(v.number()),
    // The opening letter, drafted once per family rather than once per
    // facility. Only the facility's name differs between the twelve copies, so
    // drafting it twelve times would pay a large model twelve times to write
    // the same letter. Cached here and interpolated at send time.
    letterDraft: v.optional(
      v.object({
        subject: v.string(),
        opening: v.string(),
        questions: v.array(v.object({ key: v.string(), text: v.string() })),
        closing: v.string(),
        model: v.string(),
        draftedAt: v.number(),
      }),
    ),
    createdAt: v.number(),
  }).index("by_user", ["userId"]),

  // One facility x one search = one email thread.
  inquiries: defineTable({
    searchId: v.id("searches"),
    ccn: v.string(),
    facilityName: v.string(),
    toEmail: v.string(),
    threadId: v.optional(v.string()), // AgentMail thread
    outboundId: v.optional(v.string()), // component row — subscribe for lifecycle
    outboundMessageId: v.optional(v.string()), // AgentMail message id, once sent
    // The component's own delivery lifecycle, mirrored so the board can show
    // it without a per-row subquery. The component remains the source of truth.
    deliveryStatus: v.optional(v.string()),
    deliveryError: v.optional(v.string()),
    // Demo labelling. `simulated` drives the badge in the UI; `intendedTo` is
    // the address we would have written to had live sending been armed, shown
    // beside the badge so the screen never implies we contacted a real home.
    simulated: v.boolean(),
    persona: v.optional(v.string()),
    intendedTo: v.optional(v.string()),
    // No email address was ever found for this facility. It keeps its place on
    // the board with its inspection record and its CMS phone number.
    noEmailFound: v.optional(v.boolean()),
    status: v.union(
      v.literal("queued"),
      v.literal("sent"),
      v.literal("delivered"),
      v.literal("replied"),
      v.literal("clarifying"),
      v.literal("answered"),
      v.literal("bounced"),
      v.literal("no_response"),
    ),
    sentAt: v.optional(v.number()),
    lastNudgeAt: v.optional(v.number()),
    nudgeCount: v.number(),
    rounds: v.number(), // how many back-and-forths — surface this in the UI
    lastInboundAt: v.optional(v.number()),
    answeredAt: v.optional(v.number()),
    // parsed answers — every one optional, because absent is a different fact
    // from zero and must never be rendered as one
    hasOpening: v.optional(v.boolean()),
    monthlyCostLow: v.optional(v.number()),
    monthlyCostHigh: v.optional(v.number()),
    oneTimeFee: v.optional(v.number()),
    waitlistWeeks: v.optional(v.number()),
    tourOffered: v.optional(v.boolean()),
    staffRatioNights: v.optional(v.string()),
    confidence: v.optional(v.number()), // 0-1 from the parser
    unanswered: v.array(v.string()), // which of our 5 questions they dodged
    replySummary: v.optional(v.string()),
    // The Convex Agent thread that reasons about this one conversation. The
    // agent reads each reply on this thread, so by round two it has the whole
    // exchange in front of it rather than one message in isolation.
    agentThreadId: v.optional(v.string()),
    // Why the agent wrote back a second time. `unanswered` is the ordinary
    // case; `low_confidence` is a reply that technically contained numbers but
    // was too hedged to put on a board, which is a different thing and is
    // labelled differently in the UI.
    followUpReason: v.optional(
      v.union(v.literal("unanswered"), v.literal("low_confidence")),
    ),
    // Set by the monthly re-verification sweep once what a facility told us is
    // more than thirty days old. Openings and waitlists move; a four-month-old
    // "room available now" is not a fact any more and must not be shown as one.
    staleAt: v.optional(v.number()),
  })
    .index("by_search", ["searchId"])
    .index("by_thread", ["threadId"])
    .index("by_search_status", ["searchId", "status"])
    // The monthly CMS refresh asks the reverse question — "which families are
    // watching this facility?" — so it needs to reach inquiries by CCN without
    // scanning every conversation in the system.
    .index("by_ccn", ["ccn"])
    // The stale-answer sweep walks answered inquiries in age order.
    .index("by_status_answered", ["status", "answeredAt"])
    // The nudge sweeps ask "which letters have been out too long?" across every
    // family at once, so they need to reach unanswered inquiries by age without
    // reading the conversations that already settled.
    .index("by_status_sent", ["status", "sentAt"])
    .index("by_status_nudged", ["status", "lastNudgeAt"]),

  // Demo only — we never email real facilities. See CLAUDE.md section 7.1.
  //
  // The seeded roster for one campaign: which persona each facility is playing,
  // how long it will wait before replying, and the inbox we control that its
  // mail is routed to. Written when a demo campaign starts, so the simulation
  // is inspectable rather than hidden in code.
  simulatedFacilities: defineTable({
    searchId: v.id("searches"),
    ccn: v.string(),
    inboxId: v.string(),
    persona: v.string(),
    responseDelayMs: v.number(),
  })
    .index("by_search", ["searchId"])
    .index("by_search_ccn", ["searchId", "ccn"]),

  // Both halves of every conversation, in one place.
  //
  // AgentMail's component stores the inbound side and we could read it back per
  // thread, but the board needs the family's own outgoing letters in the same
  // ordered list, and it needs them the instant they are drafted rather than
  // after a round trip. So this is our app-side mirror: one row per message,
  // either direction, with the provenance of who or what composed it.
  threadMessages: defineTable({
    inquiryId: v.id("inquiries"),
    searchId: v.id("searches"),
    direction: v.union(v.literal("outbound"), v.literal("inbound")),
    round: v.number(), // 1 = opening letter and its reply, 2 = the follow-up
    subject: v.string(),
    body: v.string(),
    fromAddress: v.string(),
    toAddress: v.string(),
    messageId: v.optional(v.string()), // AgentMail message id, when there is one
    threadId: v.optional(v.string()),
    // True for a persona's reply. Rendered with a visible badge, always.
    simulated: v.boolean(),
    // Which model drafted an outbound letter, or which persona played a reply.
    model: v.optional(v.string()),
    persona: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_inquiry", ["inquiryId"])
    .index("by_search", ["searchId"])
    .index("by_message", ["messageId"]),

  // =========================================================================
  // The agent loop, and what it costs
  // =========================================================================

  // Our index into the Convex Agent component's own threads.
  //
  // The component owns the messages, the tool calls, and the token counts; this
  // table is only how we get from a family's search back to the agent threads
  // that belong to it, which is what makes "what has this search cost" a
  // question we can answer at all.
  agentThreads: defineTable({
    threadId: v.string(), // Agent component thread id
    searchId: v.id("searches"),
    inquiryId: v.optional(v.id("inquiries")),
    purpose: v.string(), // "inquiry" | "ranking"
    createdAt: v.number(),
  })
    .index("by_thread", ["threadId"])
    .index("by_search", ["searchId"])
    .index("by_inquiry", ["inquiryId"]),

  // One row per model call, with the tokens it burned and what they cost.
  //
  // We pay for this ourselves and there are no credits (CLAUDE.md section 10),
  // so the number is real and it is shown to the family rather than hidden in a
  // dashboard. `priced: false` means we have no published rate for that model:
  // the tokens still count, the dollars deliberately do not.
  modelUsage: defineTable({
    searchId: v.optional(v.id("searches")),
    inquiryId: v.optional(v.id("inquiries")),
    threadId: v.optional(v.string()), // agent thread, when it came from the agent
    purpose: v.string(), // the Task name, or "agentLoop"
    provider: v.string(),
    model: v.string(),
    inputTokens: v.number(),
    outputTokens: v.number(),
    cachedInputTokens: v.number(),
    reasoningTokens: v.number(),
    costUsd: v.number(),
    priced: v.boolean(),
    createdAt: v.number(),
  })
    .index("by_search", ["searchId"])
    .index("by_inquiry", ["inquiryId"]),

  // =========================================================================
  // What changed since the family last looked
  // =========================================================================

  // CMS republishes the whole inspection record every month. A facility a
  // family is actively considering can pick up a new harm-level citation
  // between the day they shortlisted it and the day they sign a contract, and
  // nothing in the world tells them. The monthly refresh diffs the old record
  // against the new one and writes a row here for every harm-level citation
  // that was not there before, attached to the searches that are watching.
  facilityAlerts: defineTable({
    searchId: v.id("searches"),
    ccn: v.string(),
    facilityName: v.string(),
    kind: v.union(
      v.literal("new_actual_harm"),
      v.literal("new_immediate_jeopardy"),
    ),
    tag: v.string(), // "F0689"
    tagDescription: v.string(),
    scopeSeverity: v.string(), // "G".."L"
    surveyDate: v.number(), // when the inspection happened
    detectedAt: v.number(), // when our refresh noticed
    dismissedAt: v.optional(v.number()),
  })
    .index("by_search", ["searchId"])
    .index("by_search_ccn", ["searchId", "ccn"]),

  // Inboxes we have provisioned, so a re-run reuses them instead of asking
  // AgentMail for another one. `purpose` is "search:<id>" for a family's own
  // inbox and "demo_facilities" for the one every simulated facility answers
  // from.
  agentInboxes: defineTable({
    purpose: v.string(),
    inboxId: v.string(),
    email: v.string(),
    mode: v.union(v.literal("dedicated"), v.literal("shared")),
    createdAt: v.number(),
  }).index("by_purpose", ["purpose"]),

  // Where a ZIP code is, so a family's "near me" has an origin to measure from.
  //
  // CMS ships latitude/longitude on every facility but publishes nothing about
  // ZIP codes themselves, and a family types a ZIP, not a coordinate. We used
  // to derive each ZIP from the facilities CMS places inside it and fall back
  // to the three-digit postal area otherwise. Measured against the real
  // gazetteer that was wrong for three quarters of the country: only 21.5% of
  // the 41,488 real ZIPs contain a certified facility, and the fallback placed
  // the rest a median of 20.8 miles from where they actually are — wider than
  // the 25-mile radius the search defaults to. A family in downtown Anchorage
  // was told nothing was near them while three homes sat a mile away.
  //
  // So this is the gazetteer itself: every US ZIP and where it is, from the
  // GeoNames postal-code export (CC BY 4.0, `data/us-zip-locations.csv`). One
  // indexed lookup, exact everywhere, and a ZIP that is not in here is not a
  // ZIP — which is the only way to tell a family they mistyped.
  zipLocations: defineTable({
    zip: v.string(),
    latitude: v.number(),
    longitude: v.number(),
    // Shown when a search falls outside its own ZIP, so a family can see we
    // understood where they meant.
    city: v.string(),
    state: v.string(),
  }).index("by_zip", ["zip"]),

  // =========================================================================
  // Revenue — paid by families and professionals, never by facilities
  // =========================================================================
  //
  // The referral model pays a placement service roughly a month's rent per
  // move-in, and that is the money Ombuds refuses. Whatever we charge has to
  // come from the people the ranking serves, so there are exactly two payers
  // here: a family buying a report on its own shortlist, and a professional
  // (discharge planner, care manager, elder-law attorney) who places families
  // every month. See BUSINESS.md.

  // One request to pay us. A family's shortlist report, or a professional
  // asking for access. Written before any payment is taken, so a request that
  // never reaches checkout is still a measured signal of demand.
  leads: defineTable({
    kind: v.union(v.literal("family_report"), v.literal("professional")),
    // Short public reference, e.g. "OMB-7K2QXD". Passed to the hosted checkout
    // so a payment can be matched to the request without our storing anything
    // the payment provider already holds.
    ref: v.string(),
    email: v.string(),
    name: v.optional(v.string()),
    userId: v.optional(v.id("users")),
    searchId: v.optional(v.id("searches")),
    zip: v.optional(v.string()),
    // Professionals only.
    organization: v.optional(v.string()),
    role: v.optional(v.string()),
    familiesPerMonth: v.optional(v.number()),
    note: v.optional(v.string()),
    // The price shown at the moment they asked, so a later price change never
    // rewrites what someone agreed to.
    priceUsd: v.number(),
    status: v.union(
      v.literal("requested"), // left their details; no checkout configured
      v.literal("checkout_started"), // sent to the hosted checkout
      v.literal("paid"),
      v.literal("fulfilled"),
      v.literal("refunded"),
      v.literal("cancelled"),
    ),
    // Where the request came from: "board", "home", "facility_page", "seo".
    source: v.string(),
    paidAt: v.optional(v.number()),
    amountPaidUsd: v.optional(v.number()),
    fulfilledAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_ref", ["ref"])
    .index("by_status", ["status", "createdAt"])
    .index("by_email", ["email"])
    .index("by_created", ["createdAt"]),

  // The funnel, one row per step a visitor took. Counted, never profiled: no
  // IP, no user agent, no fingerprint. Enough to answer "of the families who
  // saw the offer, how many asked for it?" and nothing more.
  funnelEvents: defineTable({
    name: v.string(),
    userId: v.optional(v.id("users")),
    searchId: v.optional(v.id("searches")),
    ccn: v.optional(v.string()),
    source: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_name_time", ["name", "createdAt"]),
});
