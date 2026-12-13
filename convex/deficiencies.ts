import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  query,
} from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { generateStructured, modelTag } from "./ai/provider";
import {
  DEFICIENCY_TRANSLATION_SYSTEM,
  FACILITY_RISK_SUMMARY_SYSTEM,
  deficiencyTranslationSchema,
  facilityRiskSummarySchema,
} from "./ai/schemas";
import {
  HARM_PHRASE,
  HARM_RANK,
  SPREAD_PHRASE,
  harmLevelFor,
  monthYear,
  reconcileRiskPattern,
  spreadFor,
  type HarmLevel,
  type RiskPattern,
  type Spread,
} from "./lib/severity";
import { allow } from "./limits";

/**
 * Deficiency translation.
 *
 * The whole cost story of this product lives in one decision: translated text
 * is keyed by (tag, scopeSeverity) and by nothing else. There are ~420,000
 * citations on record nationally but only ~1,500 distinct meanings among them,
 * because "F0689 at severity G" means exactly the same thing in Montebello as
 * it does in Moraga. Uncached, a full pass costs ~$510 on a flagship model.
 * Cached, the same work costs under $1. CLAUDE.md section 10.
 *
 * Two consequences the code has to respect:
 *   1. Nothing citation-specific may enter the cached text. The survey date,
 *      the facility, and the correction date are all per-citation, so the
 *      correction clause is appended deterministically at read time instead.
 *   2. Nothing is translated during ingest. Translation is triggered when a
 *      facility is actually viewed.
 */

const cacheKey = (tag: string, scopeSeverity: string) =>
  `${tag}|${scopeSeverity.toUpperCase()}`;

// =============================================================================
// The cache
// =============================================================================

export const getCachedTranslations = internalQuery({
  args: {
    keys: v.array(v.object({ tag: v.string(), scopeSeverity: v.string() })),
  },
  returns: v.record(
    v.string(),
    v.object({ plainEnglish: v.string(), model: v.string() }),
  ),
  handler: async (ctx, { keys }) => {
    const out: Record<string, { plainEnglish: string; model: string }> = {};
    const seen = new Set<string>();
    for (const k of keys) {
      const key = cacheKey(k.tag, k.scopeSeverity);
      if (seen.has(key)) continue;
      seen.add(key);
      const row = await ctx.db
        .query("tagTranslations")
        .withIndex("by_tag_severity", (q) =>
          q.eq("tag", k.tag).eq("scopeSeverity", k.scopeSeverity.toUpperCase()),
        )
        .first();
      if (row) out[key] = { plainEnglish: row.plainEnglish, model: row.model };
    }
    return out;
  },
});

export const putTranslation = internalMutation({
  args: {
    tag: v.string(),
    scopeSeverity: v.string(),
    plainEnglish: v.string(),
    model: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const scopeSeverity = args.scopeSeverity.toUpperCase();
    // Two facility views racing on the same uncached tag would otherwise write
    // two rows. First writer wins; the loser's tokens are already spent but the
    // table stays one row per (tag, severity).
    const existing = await ctx.db
      .query("tagTranslations")
      .withIndex("by_tag_severity", (q) =>
        q.eq("tag", args.tag).eq("scopeSeverity", scopeSeverity),
      )
      .first();
    if (existing) return null;

    await ctx.db.insert("tagTranslations", {
      tag: args.tag,
      scopeSeverity,
      plainEnglish: args.plainEnglish,
      model: args.model,
      createdAt: Date.now(),
    });
    return null;
  },
});

// =============================================================================
// Translation
// =============================================================================

/**
 * The per-citation half of the sentence. Deterministic — a date is not
 * something to spend a model call on, and it must not enter the shared cache.
 */
function correctionClause(correctionDate: number | undefined): string {
  return correctionDate === undefined
    ? "The record does not show a correction date."
    : `Corrected ${monthYear(correctionDate)}.`;
}

function buildPrompt(args: {
  tag: string;
  tagDescription: string;
  scopeSeverity: string;
  harmLevel: HarmLevel;
  spread: Spread;
}): string {
  // Deliberately contains nothing citation-specific — same input, same cached
  // output, for every facility in the country.
  return [
    `What the facility is required to do: ${args.tagDescription}`,
    ``,
    `The inspector found this requirement was not met.`,
    `Harm level: ${HARM_PHRASE[args.harmLevel]}`,
    `How far it spread: ${SPREAD_PHRASE[args.spread]}.`,
    ``,
    `Write the plain-English explanation.`,
  ].join("\n");
}

/**
 * Translate one (tag, severity) pair. Cache first, model only on a miss,
 * write through on the way back.
 *
 * `spread` and the harm level are both functions of the severity letter — the
 * federal grid decides them, not us — so a caller-supplied `spread` is accepted
 * for convenience but the letter is authoritative if the two disagree.
 */
//
// Internal. It takes the requirement text from the caller and writes the model's
// answer into the cache every facility in the country reads from, so as a
// public action anyone could have chosen the words shown under a real
// facility's name for any pair not yet cached — and paid for it with our key.
export const translateDeficiency = internalAction({
  args: {
    tag: v.string(),
    tagDescription: v.string(),
    scopeSeverity: v.string(),
    spread: v.optional(v.string()),
    correctionDate: v.optional(v.number()),
  },
  returns: v.object({
    tag: v.string(),
    scopeSeverity: v.string(),
    harmLevel: v.string(),
    spread: v.string(),
    plainEnglish: v.string(), // cached half — shared by every facility
    full: v.string(), // cached half + this citation's correction clause
    model: v.string(),
    cached: v.boolean(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    tag: string;
    scopeSeverity: string;
    harmLevel: string;
    spread: string;
    plainEnglish: string;
    full: string;
    model: string;
    cached: boolean;
  }> => {
    const scopeSeverity = args.scopeSeverity.trim().toUpperCase();
    const harmLevel = harmLevelFor(scopeSeverity);
    const spread = spreadFor(scopeSeverity);

    const hit = await ctx.runQuery(internal.deficiencies.getCachedTranslations, {
      keys: [{ tag: args.tag, scopeSeverity }],
    });
    const cachedRow = hit[cacheKey(args.tag, scopeSeverity)];

    let plainEnglish: string;
    let model: string;
    let cached: boolean;

    if (cachedRow) {
      plainEnglish = cachedRow.plainEnglish;
      model = cachedRow.model;
      cached = true;
    } else {
      const result = await generateStructured({
        task: "deficiencyTranslation",
        system: DEFICIENCY_TRANSLATION_SYSTEM,
        prompt: buildPrompt({
          tag: args.tag,
          tagDescription: args.tagDescription,
          scopeSeverity,
          harmLevel,
          spread,
        }),
        schema: deficiencyTranslationSchema,
        schemaName: "deficiency_translation",
        schemaDescription:
          "A plain-English explanation of one federal nursing home inspection finding.",
      });
      plainEnglish = result.object.plainEnglish.trim();
      model = result.model;
      cached = false;
      await ctx.runMutation(internal.deficiencies.putTranslation, {
        tag: args.tag,
        scopeSeverity,
        plainEnglish,
        model,
      });
    }

    return {
      tag: args.tag,
      scopeSeverity,
      harmLevel,
      spread,
      plainEnglish,
      full: `${plainEnglish} ${correctionClause(args.correctionDate)}`,
      model,
      cached,
    };
  },
});

// =============================================================================
// Lazy translation for one facility — the on-view entry point
// =============================================================================

export const distinctPairsForFacility = internalQuery({
  args: { ccn: v.string() },
  returns: v.array(
    v.object({
      tag: v.string(),
      scopeSeverity: v.string(),
      tagDescription: v.string(),
    }),
  ),
  handler: async (ctx, { ccn }) => {
    const rows = await ctx.db
      .query("deficiencies")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .collect();
    const byKey = new Map<
      string,
      { tag: string; scopeSeverity: string; tagDescription: string }
    >();
    for (const r of rows) {
      const key = cacheKey(r.tag, r.scopeSeverity);
      if (!byKey.has(key)) {
        byKey.set(key, {
          tag: r.tag,
          scopeSeverity: r.scopeSeverity,
          tagDescription: r.tagDescription,
        });
      }
    }
    return [...byKey.values()];
  },
});

/**
 * Called when a family opens a facility. A facility with 196 citations
 * typically has ~40 distinct (tag, severity) pairs, and most of those are
 * already in the cache from some other facility in some other state — so the
 * second facility a family opens usually costs nothing at all.
 */
export const translateFacility = action({
  args: { ccn: v.string() },
  returns: v.object({
    ccn: v.string(),
    distinctPairs: v.number(),
    alreadyCached: v.number(),
    translated: v.number(),
    failed: v.number(),
  }),
  handler: async (
    ctx,
    { ccn },
  ): Promise<{
    ccn: string;
    distinctPairs: number;
    alreadyCached: number;
    translated: number;
    failed: number;
  }> => {
    type Pair = { tag: string; scopeSeverity: string; tagDescription: string };
    let pairs: Pair[] = await ctx.runQuery(
      internal.deficiencies.distinctPairsForFacility,
      { ccn },
    );
    if (pairs.length === 0) {
      // Possibly a record nobody has loaded yet rather than a clean one. Load
      // it (one CMS query, no model) and look again; the page is reactive, so
      // the findings appear as soon as they land.
      const loaded = await ctx.runAction(internal.cms.ensureDeficiencies, { ccns: [ccn] });
      if (loaded.pulled > 0) {
        pairs = await ctx.runQuery(internal.deficiencies.distinctPairsForFacility, { ccn });
      }
    }
    if (pairs.length === 0) {
      return { ccn, distinctPairs: 0, alreadyCached: 0, translated: 0, failed: 0 };
    }

    const cache = await ctx.runQuery(internal.deficiencies.getCachedTranslations, {
      keys: pairs.map((p) => ({ tag: p.tag, scopeSeverity: p.scopeSeverity })),
    });
    const misses = pairs.filter(
      (p) => !cache[cacheKey(p.tag, p.scopeSeverity)],
    );

    // Counted only when there is something to pay for. A facility whose every
    // meaning is already cached — nearly all of them — is never limited.
    if (misses.length > 0) {
      const budget = await allow(ctx, await getAuthUserId(ctx), [
        { name: "translatePerUser", perUser: true },
        { name: "translatePairsGlobal", count: misses.length },
      ]);
      if (!budget.ok) {
        // The rows stay in their "translating" state and the next view retries.
        return {
          ccn,
          distinctPairs: pairs.length,
          alreadyCached: pairs.length - misses.length,
          translated: 0,
          failed: misses.length,
        };
      }
    }

    let translated = 0;
    let failed = 0;
    // Small batches: enough parallelism that the board fills in while the judge
    // is still reading it, few enough that we stay well under rate limits.
    const BATCH = 5;
    for (let i = 0; i < misses.length; i += BATCH) {
      const results = await Promise.allSettled(
        misses.slice(i, i + BATCH).map(async (p) => {
          const result = await generateStructured({
            task: "deficiencyTranslation",
            system: DEFICIENCY_TRANSLATION_SYSTEM,
            prompt: buildPrompt({
              tag: p.tag,
              tagDescription: p.tagDescription,
              scopeSeverity: p.scopeSeverity,
              harmLevel: harmLevelFor(p.scopeSeverity),
              spread: spreadFor(p.scopeSeverity),
            }),
            schema: deficiencyTranslationSchema,
            schemaName: "deficiency_translation",
            schemaDescription:
              "A plain-English explanation of one federal nursing home inspection finding.",
          });
          // Write through one at a time so a partial batch still lands in the
          // cache and streams into the open page.
          await ctx.runMutation(internal.deficiencies.putTranslation, {
            tag: p.tag,
            scopeSeverity: p.scopeSeverity,
            plainEnglish: result.object.plainEnglish.trim(),
            model: result.model,
          });
        }),
      );
      for (const r of results) {
        if (r.status === "fulfilled") translated++;
        else {
          failed++;
          console.error("translation failed", r.reason);
        }
      }
    }

    return {
      ccn,
      distinctPairs: pairs.length,
      alreadyCached: pairs.length - misses.length,
      translated,
      failed,
    };
  },
});

// =============================================================================
// Per-facility risk summary — the pattern, not a list
// =============================================================================

export const riskSummaryBasis = internalQuery({
  args: { ccn: v.string() },
  returns: v.object({
    facilityName: v.string(),
    found: v.boolean(),
    citationCount: v.number(),
    // Actual harm plus immediate jeopardy: what the pattern label is held to.
    harmFindings: v.number(),
    latestSurveyDate: v.number(),
    cached: v.union(
      v.null(),
      v.object({
        summary: v.string(),
        pattern: v.string(),
        citationCount: v.number(),
        latestSurveyDate: v.number(),
        model: v.string(),
      }),
    ),
    digest: v.string(),
  }),
  handler: async (ctx, { ccn }) => {
    const facility = await ctx.db
      .query("facilities")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .unique();
    const rows = await ctx.db
      .query("deficiencies")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .collect();
    const existing = await ctx.db
      .query("facilityRiskSummaries")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .first();

    const latestSurveyDate = rows.reduce((m, r) => Math.max(m, r.surveyDate), 0);

    return {
      facilityName: facility?.name ?? "",
      found: facility !== null,
      citationCount: rows.length,
      harmFindings: rows.filter(
        (r) => r.harmLevel === "actual_harm" || r.harmLevel === "immediate_jeopardy",
      ).length,
      latestSurveyDate,
      cached: existing
        ? {
            summary: existing.summary,
            pattern: existing.pattern,
            citationCount: existing.citationCount,
            latestSurveyDate: existing.latestSurveyDate,
            model: existing.model,
          }
        : null,
      digest: buildDigest(facility?.name ?? ccn, rows),
    };
  },
});

/**
 * Compress a whole citation history into the few hundred tokens that actually
 * carry the pattern: what repeats, across which inspections, and how bad it got.
 * Sending 196 raw rows would cost more and read worse.
 */
function buildDigest(
  facilityName: string,
  rows: Array<{
    tag: string;
    tagDescription: string;
    scopeSeverity: string;
    harmLevel: HarmLevel;
    surveyDate: number;
    correctionDate?: number;
    isComplaint: boolean;
  }>,
): string {
  if (rows.length === 0) {
    return `${facilityName} has no citations on record in the federal inspection data.`;
  }

  const years = new Map<string, number>();
  const byTag = new Map<
    string,
    { description: string; years: Set<string>; count: number; worst: HarmLevel }
  >();
  const harmCounts: Record<HarmLevel, number> = {
    minimal: 0,
    potential: 0,
    actual_harm: 0,
    immediate_jeopardy: 0,
  };
  const serious: string[] = [];

  for (const r of rows) {
    const year = new Date(r.surveyDate).getUTCFullYear().toString();
    years.set(year, (years.get(year) ?? 0) + 1);
    harmCounts[r.harmLevel]++;

    const entry = byTag.get(r.tag) ?? {
      description: r.tagDescription,
      years: new Set<string>(),
      count: 0,
      worst: r.harmLevel,
    };
    entry.years.add(year);
    entry.count++;
    if (HARM_RANK[r.harmLevel] > HARM_RANK[entry.worst]) entry.worst = r.harmLevel;
    byTag.set(r.tag, entry);

    if (r.harmLevel === "actual_harm" || r.harmLevel === "immediate_jeopardy") {
      serious.push(
        `- ${year}: ${r.tagDescription} — ${HARM_PHRASE[r.harmLevel]}` +
          (r.correctionDate ? ` Corrected ${monthYear(r.correctionDate)}.` : "") +
          (r.isComplaint ? " Found after a complaint." : ""),
      );
    }
  }

  const repeated = [...byTag.entries()]
    .filter(([, e]) => e.years.size >= 2)
    .sort((a, b) => b[1].years.size - a[1].years.size || b[1].count - a[1].count)
    .slice(0, 12)
    .map(
      ([, e]) =>
        `- ${e.description} — cited in ${e.years.size} separate inspection years ` +
        `(${[...e.years].sort().join(", ")}), ${e.count} times in total`,
    );

  const yearLine = [...years.entries()]
    .sort()
    .map(([y, n]) => `${y}: ${n}`)
    .join(", ");

  return [
    `Facility: ${facilityName}`,
    `Total findings on record: ${rows.length}`,
    `Findings per inspection year: ${yearLine}`,
    ``,
    `Harm breakdown:`,
    `- ${harmCounts.immediate_jeopardy} placed residents in immediate jeopardy`,
    `- ${harmCounts.actual_harm} caused actual harm to a resident`,
    `- ${harmCounts.potential} had potential for more than minimal harm, no harm occurred`,
    `- ${harmCounts.minimal} were minimal`,
    ``,
    serious.length
      ? `Every finding that caused harm or worse:\n${serious.sort().reverse().join("\n")}`
      : `No finding on record caused actual harm or immediate jeopardy.`,
    ``,
    repeated.length
      ? `Requirements the facility failed in more than one inspection year:\n${repeated.join("\n")}`
      : `No requirement was failed in more than one inspection year.`,
  ].join("\n");
}

export const putRiskSummary = internalMutation({
  args: {
    ccn: v.string(),
    summary: v.string(),
    pattern: v.union(
      v.literal("clean"),
      v.literal("isolated_incident"),
      v.literal("improving"),
      v.literal("recurring"),
      v.literal("severe_recurring"),
    ),
    citationCount: v.number(),
    latestSurveyDate: v.number(),
    model: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("facilityRiskSummaries")
      .withIndex("by_ccn", (q) => q.eq("ccn", args.ccn))
      .first();
    const doc = { ...args, createdAt: Date.now() };
    if (existing) await ctx.db.replace(existing._id, doc);
    else await ctx.db.insert("facilityRiskSummaries", doc);
    return null;
  },
});

/**
 * Two to three sentences about the pattern across a facility's whole history.
 * Cached per CCN and regenerated only when the citation history actually
 * changes — CMS refreshes monthly, so this is one call per facility per month
 * at worst. Never generated during ingest.
 */
const riskSummaryResult = v.object({
  ccn: v.string(),
  summary: v.string(),
  pattern: v.string(),
  model: v.string(),
  cached: v.boolean(),
});

type RiskSummaryResult = {
  ccn: string;
  summary: string;
  pattern: string;
  model: string;
  cached: boolean;
};

/**
 * Whether a stored summary has to be written again before it is shown.
 *
 * Three reasons, and the last two were found on the front page: the record
 * changed; the summary was written by a provider the product no longer runs on
 * (a build-time model's row survived the switch and was labelled with its
 * model name under a real facility — CLAUDE.md section 11); or its pattern
 * label contradicts the harm counts it sits beside.
 */
function riskSummaryIsStale(
  cached: { citationCount: number; latestSurveyDate: number; model: string; pattern: string },
  basis: { citationCount: number; latestSurveyDate: number; harmFindings: number },
): boolean {
  const provider = modelTag("facilityRiskSummary").split(":")[0];
  return (
    cached.citationCount !== basis.citationCount ||
    cached.latestSurveyDate !== basis.latestSurveyDate ||
    !cached.model.startsWith(`${provider}:`) ||
    reconcileRiskPattern(cached.pattern as RiskPattern, basis.harmFindings) !==
      cached.pattern
  );
}

async function runRiskSummary(
  ctx: ActionCtx,
  ccn: string,
  force: boolean,
  userId: string | null,
): Promise<RiskSummaryResult> {
    const basis = await ctx.runQuery(internal.deficiencies.riskSummaryBasis, { ccn });
    if (!basis.found) throw new Error(`No facility ingested for CCN ${ccn}`);

    const stale = basis.cached === null || riskSummaryIsStale(basis.cached, basis);

    if (basis.cached && !stale && !force) {
      return {
        ccn,
        summary: basis.cached.summary,
        pattern: basis.cached.pattern,
        model: basis.cached.model,
        cached: true,
      };
    }

    // Counted only when a model is about to be paid. A visitor opening a
    // facility someone else already opened costs nothing and is never limited.
    if (!force) {
      const budget = await allow(ctx, userId, [
        { name: "summaryPerUser", perUser: true },
        { name: "summaryGlobal" },
      ]);
      if (!budget.ok) {
        if (basis.cached) {
          return {
            ccn,
            summary: basis.cached.summary,
            pattern: reconcileRiskPattern(
              basis.cached.pattern as RiskPattern,
              basis.harmFindings,
            ),
            model: basis.cached.model,
            cached: true,
          };
        }
        throw new Error("risk summary is rate limited; try again shortly");
      }
    }

    const { object, model } = await generateStructured({
      task: "facilityRiskSummary",
      system: FACILITY_RISK_SUMMARY_SYSTEM,
      prompt: basis.digest,
      schema: facilityRiskSummarySchema,
      schemaName: "facility_risk_summary",
      schemaDescription:
        "A two-to-three sentence description of the pattern in one facility's federal inspection history.",
    });

    // The label is held to the counts it will be shown beside.
    const pattern = reconcileRiskPattern(object.pattern, basis.harmFindings);

    await ctx.runMutation(internal.deficiencies.putRiskSummary, {
      ccn,
      summary: object.summary.trim(),
      pattern,
      citationCount: basis.citationCount,
      latestSurveyDate: basis.latestSurveyDate,
      model,
    });

    return { ccn, summary: object.summary.trim(), pattern, model, cached: false };
}

/** On view. Regenerates only when the stored summary is stale. */
export const summarizeFacilityRisk = action({
  args: { ccn: v.string() },
  returns: riskSummaryResult,
  handler: async (ctx, { ccn }): Promise<RiskSummaryResult> =>
    runRiskSummary(ctx, ccn, false, await getAuthUserId(ctx)),
});

/** Rewrite one facility's summary regardless of the cache. Operators only. */
export const regenerateRiskSummary = internalAction({
  args: { ccn: v.string() },
  returns: riskSummaryResult,
  handler: async (ctx, { ccn }): Promise<RiskSummaryResult> =>
    runRiskSummary(ctx, ccn, true, null),
});

// =============================================================================
// Read-time queries — reactive, so translations stream into an open page
// =============================================================================

const citationValidator = v.object({
  _id: v.id("deficiencies"),
  tag: v.string(),
  tagDescription: v.string(),
  scopeSeverity: v.string(),
  harmLevel: v.string(),
  spread: v.string(),
  surveyDate: v.number(),
  correctionDate: v.optional(v.number()),
  isComplaint: v.boolean(),
  plainEnglish: v.union(v.string(), v.null()), // null while the translation is in flight
  full: v.union(v.string(), v.null()),
});

/** Join one page of citations to their cached translations. */
async function joinTranslations(
  ctx: { db: any },
  rows: Array<any>,
): Promise<Array<any>> {
  const cache = new Map<string, string>();
  for (const r of rows) {
    const key = cacheKey(r.tag, r.scopeSeverity);
    if (cache.has(key)) continue;
    const t = await ctx.db
      .query("tagTranslations")
      .withIndex("by_tag_severity", (q: any) =>
        q.eq("tag", r.tag).eq("scopeSeverity", r.scopeSeverity),
      )
      .first();
    if (t) cache.set(key, t.plainEnglish);
  }
  return rows.map((r) => {
    const plainEnglish = cache.get(cacheKey(r.tag, r.scopeSeverity)) ?? null;
    return {
      _id: r._id,
      tag: r.tag,
      tagDescription: r.tagDescription,
      scopeSeverity: r.scopeSeverity,
      harmLevel: r.harmLevel,
      spread: r.spread,
      surveyDate: r.surveyDate,
      correctionDate: r.correctionDate,
      isComplaint: r.isComplaint,
      plainEnglish,
      full: plainEnglish
        ? `${plainEnglish} ${correctionClause(r.correctionDate)}`
        : null,
    };
  });
}

/**
 * Everything the facility detail page needs, in one reactive query.
 *
 * `immediateJeopardy` is separated out deliberately: it is the only thing in
 * this product that gets a red banner (CLAUDE.md section 8).
 */
export const facilityDetail = query({
  args: { ccn: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      facility: v.object({
        ccn: v.string(),
        name: v.string(),
        city: v.string(),
        state: v.string(),
        zip: v.string(),
        phone: v.string(),
        ownershipType: v.string(),
        certifiedBeds: v.number(),
        overallRating: v.number(),
        healthInspectionRating: v.number(),
        abuseIcon: v.boolean(),
        lastCmsSync: v.number(),
        // The columns CMS already computes that a star rating hides. Null means
        // CMS published nothing, which is never the same as zero.
        specialFocusStatus: v.union(v.string(), v.null()),
        numberOfFines: v.union(v.number(), v.null()),
        totalFinesUsd: v.union(v.number(), v.null()),
        changedOwnershipLast12Months: v.union(v.boolean(), v.null()),
        rnHoursWeekend: v.union(v.number(), v.null()),
        nurseTurnover: v.union(v.number(), v.null()),
      }),
      counts: v.object({
        total: v.number(),
        immediateJeopardy: v.number(),
        actualHarm: v.number(),
        potential: v.number(),
        minimal: v.number(),
        translated: v.number(),
      }),
      latestSurveyDate: v.number(),
      immediateJeopardy: v.array(citationValidator),
      worstFirst: v.array(citationValidator),
      riskSummary: v.union(
        v.null(),
        v.object({
          summary: v.string(),
          pattern: v.string(),
          model: v.string(),
          stale: v.boolean(),
        }),
      ),
    }),
  ),
  handler: async (ctx, { ccn }) => {
    const facility = await ctx.db
      .query("facilities")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .unique();
    if (!facility) return null;

    const rows = await ctx.db
      .query("deficiencies")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .collect();

    const counts = {
      total: rows.length,
      immediateJeopardy: rows.filter((r) => r.harmLevel === "immediate_jeopardy").length,
      actualHarm: rows.filter((r) => r.harmLevel === "actual_harm").length,
      potential: rows.filter((r) => r.harmLevel === "potential").length,
      minimal: rows.filter((r) => r.harmLevel === "minimal").length,
      translated: 0,
    };

    const sorted = [...rows].sort(
      (a, b) =>
        HARM_RANK[b.harmLevel] - HARM_RANK[a.harmLevel] || b.surveyDate - a.surveyDate,
    );
    const ij = await joinTranslations(ctx, sorted.filter((r) => r.harmLevel === "immediate_jeopardy"));
    const worstFirst = await joinTranslations(ctx, sorted.slice(0, 25));
    counts.translated = worstFirst.filter((r) => r.plainEnglish !== null).length;

    const summaryRow = await ctx.db
      .query("facilityRiskSummaries")
      .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
      .first();
    const latestSurveyDate = rows.reduce((m, r) => Math.max(m, r.surveyDate), 0);

    return {
      facility: {
        ccn: facility.ccn,
        name: facility.name,
        city: facility.city,
        state: facility.state,
        zip: facility.zip,
        phone: facility.phone,
        ownershipType: facility.ownershipType,
        certifiedBeds: facility.certifiedBeds,
        overallRating: facility.overallRating,
        healthInspectionRating: facility.healthInspectionRating,
        abuseIcon: facility.abuseIcon,
        lastCmsSync: facility.lastCmsSync,
        specialFocusStatus: facility.specialFocusStatus ?? null,
        numberOfFines: facility.numberOfFines ?? null,
        totalFinesUsd: facility.totalFinesUsd ?? null,
        changedOwnershipLast12Months: facility.changedOwnershipLast12Months ?? null,
        rnHoursWeekend: facility.rnHoursWeekend ?? null,
        nurseTurnover: facility.nurseTurnover ?? null,
      },
      counts,
      latestSurveyDate,
      immediateJeopardy: ij,
      worstFirst,
      riskSummary: summaryRow
        ? {
            summary: summaryRow.summary,
            // Held to the counts on the same card even before the stored row
            // is rewritten, so the label can never read "No harm on record"
            // above a finding that harmed a resident.
            pattern: reconcileRiskPattern(
              summaryRow.pattern,
              counts.actualHarm + counts.immediateJeopardy,
            ),
            model: summaryRow.model,
            stale: riskSummaryIsStale(summaryRow, {
              citationCount: rows.length,
              latestSurveyDate,
              harmFindings: counts.actualHarm + counts.immediateJeopardy,
            }),
          }
        : null,
    };
  },
});

/**
 * Full citation history, newest inspection first, paginated.
 *
 * It used to read the `by_ccn` index in descending creation order, which is the
 * reverse of the order CMS happened to return rows in — close to oldest first,
 * and described nowhere. The survey date is the order a family reads a history
 * in, so it has its own index.
 */
export const facilityCitations = query({
  args: { ccn: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { ccn, paginationOpts }) => {
    const page = await ctx.db
      .query("deficiencies")
      .withIndex("by_ccn_survey", (q) => q.eq("ccn", ccn))
      .order("desc")
      .paginate(paginationOpts);
    return { ...page, page: await joinTranslations(ctx, page.page) };
  },
});

/** How full the shared translation cache is. Surfaced in the UI as evidence. */
export const cacheStats = query({
  args: { ccns: v.array(v.string()) },
  returns: v.object({
    cachedMeanings: v.number(),
    citationsCovered: v.number(),
    citationsTotal: v.number(),
  }),
  handler: async (ctx, { ccns }) => {
    // Bounded by construction: 643 federal tags × 12 severity letters is the
    // hard ceiling on this table, and the realistic figure is nearer 1,500.
    const translations = await ctx.db.query("tagTranslations").collect();
    const keys = new Set(translations.map((t) => cacheKey(t.tag, t.scopeSeverity)));

    // Coverage is measured over the facilities on screen, by index.
    //
    // This used to read every citation we hold. That was affordable while the
    // table only contained the handful of facilities anyone had opened, and
    // stopped being affordable the moment the full provider catalogue was
    // ingested and the monthly refresh began pulling citation histories to
    // match: the query crossed Convex's 32,000-document read limit and took
    // the front page down with it. Nothing about the claim needs a full scan —
    // reuse is just as visible over the facilities being compared.
    let citationsCovered = 0;
    let citationsTotal = 0;
    // Bounded: the list comes from the browser, and each entry is a read.
    for (const ccn of [...new Set(ccns)].slice(0, 24)) {
      const rows = await ctx.db
        .query("deficiencies")
        .withIndex("by_ccn", (q) => q.eq("ccn", ccn))
        .collect();
      citationsTotal += rows.length;
      citationsCovered += rows.filter((c) =>
        keys.has(cacheKey(c.tag, c.scopeSeverity)),
      ).length;
    }

    return { cachedMeanings: keys.size, citationsCovered, citationsTotal };
  },
});

// =============================================================================
// The provider switch
// =============================================================================

/**
 * Delete cached translations, so a provider switch cannot leave mixed voices.
 *
 * Rows written by one model sitting alongside rows written by another means two
 * facilities get described in two different registers, which is visible on
 * camera and reads as sloppiness rather than as a caching strategy. The `model`
 * field records which model wrote each row, so this can clear only the outgoing
 * model's rows and leave the rest of a re-warmed cache intact — pass
 * `modelPrefix: "openai:gpt-5-mini"` to drop just those.
 *
 * Batched and self-chaining: the table is small (~1,500 rows at most) but a
 * delete-everything loop is exactly the kind of thing that should not assume so.
 */
export const clearTagTranslations = internalMutation({
  args: {
    modelPrefix: v.optional(v.string()),
    cursor: v.union(v.string(), v.null()),
    deleted: v.optional(v.number()),
  },
  returns: v.object({ deleted: v.number(), done: v.boolean() }),
  handler: async (ctx, { modelPrefix, cursor, deleted }) => {
    const page = await ctx.db
      .query("tagTranslations")
      .paginate({ cursor, numItems: 200 });

    let removed = deleted ?? 0;
    for (const row of page.page) {
      if (modelPrefix && !row.model.startsWith(modelPrefix)) continue;
      await ctx.db.delete(row._id);
      removed += 1;
    }

    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.deficiencies.clearTagTranslations, {
        modelPrefix,
        cursor: page.continueCursor,
        deleted: removed,
      });
      return { deleted: removed, done: false };
    }

    console.log(
      `[deficiencies] cleared ${removed} cached translations` +
        (modelPrefix ? ` written by ${modelPrefix}*` : ""),
    );
    return { deleted: removed, done: true };
  },
});

/**
 * Entry point for the switch. Returns immediately; the sweep chains behind it.
 *
 *   npx convex run --prod deficiencies:resetTranslationCache '{}'
 */
export const resetTranslationCache = internalAction({
  args: { modelPrefix: v.optional(v.string()) },
  returns: v.object({ started: v.boolean() }),
  handler: async (ctx, { modelPrefix }): Promise<{ started: boolean }> => {
    await ctx.scheduler.runAfter(0, internal.deficiencies.clearTagTranslations, {
      modelPrefix,
      cursor: null,
    });
    return { started: true };
  },
});

// =============================================================================
// Pre-warming the cache
// =============================================================================

/**
 * The distinct (tag, severity) pairs we hold citations for and have not yet
 * translated, one page of citations at a time.
 *
 * Paginated rather than collected. The whole point of this table is that it is
 * large — it is the one CMS dataset that must never be loaded in full — and a
 * query that reads all of it is what took the front page down.
 */
export const uncachedPairsPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()), size: v.number() },
  returns: v.object({
    pairs: v.array(v.object({ tag: v.string(), scopeSeverity: v.string() })),
    cursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
  }),
  handler: async (ctx, { cursor, size }) => {
    const page = await ctx.db
      .query("deficiencies")
      .paginate({ cursor, numItems: size });

    const seen = new Set<string>();
    const pairs: Array<{ tag: string; scopeSeverity: string }> = [];
    for (const row of page.page) {
      const scopeSeverity = row.scopeSeverity.toUpperCase();
      const key = cacheKey(row.tag, scopeSeverity);
      if (seen.has(key)) continue;
      seen.add(key);

      const cached = await ctx.db
        .query("tagTranslations")
        .withIndex("by_tag_severity", (q) =>
          q.eq("tag", row.tag).eq("scopeSeverity", scopeSeverity),
        )
        .first();
      if (!cached) pairs.push({ tag: row.tag, scopeSeverity });
    }

    return { pairs, cursor: page.continueCursor, isDone: page.isDone };
  },
});

/**
 * How many translations one run is allowed to make.
 *
 * Each is a model call of a few seconds, so this is the number that keeps a run
 * comfortably inside an action's time limit while still making real progress.
 */
const WARM_PER_RUN = 25;

/** Citations scanned per run while looking for untranslated pairs. */
const WARM_SCAN_PAGE = 2_000;

/**
 * Translate every meaning we hold a citation for, ahead of anyone reading one.
 *
 * Normally translation is lazy — CLAUDE.md section 10 forbids translating during
 * ingest, because doing it per citation is the difference between a dollar and
 * five hundred. This is not that. It walks the citations we already hold, takes
 * the distinct (tag, severity) pairs, and fills only the gaps: a few thousand
 * calls at most, once, because `F0689 at severity G` means the same thing in
 * every facility in the country.
 *
 * Worth doing before a demo because an empty cache makes the product look like
 * it has done no work — the front page counts the meanings it holds, and a
 * freshly cleared cache reads as "2".
 */
export const warmTranslationCache = internalAction({
  args: {
    cursor: v.union(v.string(), v.null()),
    translated: v.optional(v.number()),
    budget: v.optional(v.number()),
  },
  returns: v.object({ translated: v.number(), done: v.boolean() }),
  handler: async (
    ctx,
    { cursor, translated, budget },
  ): Promise<{ translated: number; done: boolean }> => {
    let done = translated ?? 0;
    const cap = budget ?? 4_000;

    const page: {
      pairs: Array<{ tag: string; scopeSeverity: string }>;
      cursor: string | null;
      isDone: boolean;
    } = await ctx.runQuery(internal.deficiencies.uncachedPairsPage, {
      cursor,
      size: WARM_SCAN_PAGE,
    });

    const batch = page.pairs.slice(0, WARM_PER_RUN);
    const descriptions: Record<string, string> = await ctx.runQuery(
      internal.cms.lookupTagDescriptions,
      { tags: batch.map((p) => p.tag) },
    );

    for (const pair of batch) {
      if (done >= cap) break;
      try {
        await ctx.runAction(internal.deficiencies.translateDeficiency, {
          tag: pair.tag,
          // The catalogue holds the untruncated federal wording; the citation
          // row's own copy is cut off mid-sentence (section 6, fact 3).
          tagDescription: descriptions[pair.tag] ?? pair.tag,
          scopeSeverity: pair.scopeSeverity,
        });
        done += 1;
      } catch (error) {
        // One tag the model refuses must not stop the sweep.
        console.error(
          `[deficiencies] warm failed for ${pair.tag}/${pair.scopeSeverity}: ${error}`,
        );
      }
    }

    // Only advance the cursor once this page has nothing left to translate,
    // so a page with more than WARM_PER_RUN gaps is revisited rather than
    // half-done and abandoned.
    const pageExhausted = page.pairs.length <= WARM_PER_RUN;
    const nextCursor = pageExhausted ? page.cursor : cursor;
    const finished = (pageExhausted && page.isDone) || done >= cap;

    if (!finished) {
      await ctx.scheduler.runAfter(0, internal.deficiencies.warmTranslationCache, {
        cursor: nextCursor,
        translated: done,
        budget: cap,
      });
      return { translated: done, done: false };
    }

    console.log(`[deficiencies] cache warm complete: ${done} meanings translated`);
    return { translated: done, done: true };
  },
});

/** Kick off the warm and return immediately; it chains through the scheduler. */
export const startCacheWarm = internalAction({
  args: { budget: v.optional(v.number()) },
  returns: v.object({ started: v.boolean() }),
  handler: async (ctx, { budget }): Promise<{ started: boolean }> => {
    await ctx.scheduler.runAfter(0, internal.deficiencies.warmTranslationCache, {
      cursor: null,
      budget,
    });
    return { started: true };
  },
});
