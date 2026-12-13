import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
} from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { allow, busyMessage } from "./limits";

/**
 * How Ombuds gets paid without taking a cent from a facility.
 *
 * Two offers, both paid by the people the ranking serves:
 *
 *   Shortlist report  one-time, paid by a family. We contact every facility on
 *                     their shortlist on their behalf and send back a written
 *                     comparison: openings, all-in cost, waitlist, night
 *                     staffing, tour dates, next to each home's federal record.
 *   Professional      monthly, paid by someone who places families for a
 *                     living — a hospital discharge planner, a geriatric care
 *                     manager, an elder-law attorney.
 *
 * Payment itself happens on a hosted checkout page (Lemon Squeezy, Paddle,
 * Stripe Payment Links, Dodo, Gumroad — whichever the operator can open an
 * account with). We never see a card. This file records the request, hands the
 * buyer to that page with a reference we can match the payment to later, and
 * counts the funnel so we know whether anyone wants this before building more.
 *
 * With no checkout configured the offer still works, honestly: the family
 * leaves an email address, nothing is charged, and we write back to confirm
 * before taking any money. That is the demand test.
 */

// =============================================================================
// Configuration — set on the deployment, never committed
// =============================================================================

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** One-time price of a family's shortlist report, in US dollars. */
export function reportPriceUsd(): number {
  return envNumber("OMBUDS_REPORT_PRICE_USD", 49);
}

/** Monthly price of a professional seat, in US dollars. */
export function proPriceUsd(): number {
  return envNumber("OMBUDS_PRO_PRICE_USD", 99);
}

/**
 * The hosted checkout link for the report, or null when payments are not open.
 *
 * May contain `{ref}` and `{email}` placeholders, which are filled in and
 * URL-encoded per request. Examples:
 *
 *   Stripe Payment Link
 *     https://buy.stripe.com/abc?client_reference_id={ref}&prefilled_email={email}
 *   Lemon Squeezy
 *     https://ombuds.lemonsqueezy.com/buy/abc?checkout[email]={email}&checkout[custom][ref]={ref}
 *
 * Only https links are honoured, so a typo in the setting can never turn into
 * a redirect somewhere unintended.
 */
function reportCheckoutTemplate(): string | null {
  const raw = process.env.OMBUDS_REPORT_CHECKOUT_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw.replace(/\{ref\}|\{email\}/g, "x"));
    return url.protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

export function fillCheckoutUrl(
  template: string,
  args: { ref: string; email: string },
): string {
  return template
    .replace(/\{ref\}/g, encodeURIComponent(args.ref))
    .replace(/\{email\}/g, encodeURIComponent(args.email));
}

// =============================================================================
// Validation
// =============================================================================

const EMAIL_RE = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[a-z]{2,}$/i;

function cleanEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    throw new ConvexError(
      "That email address does not look complete. It is the only way we can reach you, so please check it.",
    );
  }
  return email;
}

/** Trim, cap, and turn an empty string into "not given". */
function cleanText(raw: string | undefined, max: number): string | undefined {
  const s = raw?.replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : undefined;
}

/** "OMB-7K2QXD": unambiguous characters only, so it survives being read aloud. */
function newRef(): string {
  const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `OMB-${out}`;
}

async function uniqueRef(ctx: MutationCtx): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const ref = newRef();
    const clash = await ctx.db
      .query("leads")
      .withIndex("by_ref", (q) => q.eq("ref", ref))
      .first();
    if (!clash) return ref;
  }
  throw new ConvexError("We could not record that just now. Please try again.");
}

const SOURCE = v.optional(v.string());

function cleanSource(raw: string | undefined): string {
  const s = cleanText(raw, 40)?.toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return s || "unknown";
}

// =============================================================================
// The funnel
// =============================================================================

/**
 * The steps we count. A fixed list, so the stats query can say "zero" for a
 * step nobody reached rather than leaving it out.
 */
export const FUNNEL_EVENTS = [
  "offer_viewed", // the report offer was on screen
  "offer_opened", // they pressed it and saw the form
  "report_requested", // they left an email address
  "checkout_redirected", // and were sent to the payment page
  "pro_opened", // a professional opened the access form
  "pro_requested", // and submitted it
  "seo_page_view", // a public facility or state page was served
  "seo_click_through", // and someone came from it into the app
] as const;

export type FunnelEvent = (typeof FUNNEL_EVENTS)[number];

const eventName = v.union(...FUNNEL_EVENTS.map((n) => v.literal(n)));

async function insertEvent(
  ctx: MutationCtx,
  row: {
    name: FunnelEvent;
    userId?: Id<"users">;
    searchId?: Id<"searches">;
    ccn?: string;
    source?: string;
  },
) {
  await ctx.db.insert("funnelEvents", { ...row, createdAt: Date.now() });
}

/**
 * Count one step. Silently drops the event when a limit is hit: a lost count
 * is a rounding error, and a visible error over analytics would be absurd.
 */
export const track = mutation({
  args: {
    name: eventName,
    searchId: v.optional(v.id("searches")),
    ccn: v.optional(v.string()),
    source: SOURCE,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = (await getAuthUserId(ctx)) ?? undefined;
    const gate = await allow(ctx, userId ?? null, [
      { name: "eventPerUser", perUser: true },
      { name: "eventGlobal" },
    ]);
    if (!gate.ok) return null;

    // A searchId is only attached when it is the caller's own; otherwise the
    // count still lands, unattributed.
    let searchId: Id<"searches"> | undefined;
    if (args.searchId && userId) {
      const search = await ctx.db.get(args.searchId);
      if (search?.userId === userId) searchId = args.searchId;
    }

    await insertEvent(ctx, {
      name: args.name,
      userId,
      searchId,
      ccn: cleanText(args.ccn, 12),
      source: cleanSource(args.source),
    });
    return null;
  },
});

/** Server-side counting, for the public pages that have no client to call `track`. */
export const recordEvent = internalMutation({
  args: { name: eventName, ccn: v.optional(v.string()), source: SOURCE },
  returns: v.null(),
  handler: async (ctx, args) => {
    const gate = await allow(ctx, null, [{ name: "eventGlobal" }]);
    if (!gate.ok) return null;
    await insertEvent(ctx, {
      name: args.name,
      ccn: args.ccn,
      source: cleanSource(args.source),
    });
    return null;
  },
});

// =============================================================================
// The offers
// =============================================================================

/** What we are selling and whether payment is open, for the UI to render. */
export const offer = query({
  args: {},
  returns: v.object({
    report: v.object({ priceUsd: v.number(), checkoutLive: v.boolean() }),
    pro: v.object({ priceUsd: v.number() }),
  }),
  handler: async () => ({
    report: {
      priceUsd: reportPriceUsd(),
      checkoutLive: reportCheckoutTemplate() !== null,
    },
    pro: { priceUsd: proPriceUsd() },
  }),
});

async function gateLead(ctx: MutationCtx, userId: Id<"users"> | null) {
  const gate = await allow(ctx, userId, [
    { name: "leadPerUser", perUser: true },
    { name: "leadGlobal" },
  ]);
  if (!gate.ok) throw new ConvexError(busyMessage("requests", gate.retryAfter));
}

/**
 * A family asks for the shortlist report.
 *
 * Returns the hosted checkout URL when payment is open, or null when it is not
 * — in which case the request is recorded and we write back by hand before
 * charging anything.
 */
export const requestReport = mutation({
  args: {
    email: v.string(),
    name: v.optional(v.string()),
    searchId: v.optional(v.id("searches")),
    zip: v.optional(v.string()),
    note: v.optional(v.string()),
    source: SOURCE,
  },
  returns: v.object({
    ref: v.string(),
    checkoutUrl: v.union(v.string(), v.null()),
    priceUsd: v.number(),
  }),
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    await gateLead(ctx, userId);
    const email = cleanEmail(args.email);

    // Attach the shortlist only if it is the caller's own. A report about a
    // search we cannot tie to them would be a report about somebody else.
    let searchId: Id<"searches"> | undefined;
    let zip = cleanText(args.zip, 10)?.replace(/[^0-9]/g, "").slice(0, 5);
    if (args.searchId && userId) {
      const search = await ctx.db.get(args.searchId);
      if (search?.userId === userId) {
        searchId = args.searchId;
        zip = zip || search.zip;
      }
    }

    const template = reportCheckoutTemplate();
    const ref = await uniqueRef(ctx);
    const priceUsd = reportPriceUsd();
    const source = cleanSource(args.source);
    const now = Date.now();

    await ctx.db.insert("leads", {
      kind: "family_report",
      ref,
      email,
      name: cleanText(args.name, 80),
      userId: userId ?? undefined,
      searchId,
      zip: zip || undefined,
      note: cleanText(args.note, 1000),
      priceUsd,
      status: template ? "checkout_started" : "requested",
      source,
      createdAt: now,
      updatedAt: now,
    });

    await insertEvent(ctx, {
      name: "report_requested",
      userId: userId ?? undefined,
      searchId,
      source,
    });
    if (template) {
      await insertEvent(ctx, {
        name: "checkout_redirected",
        userId: userId ?? undefined,
        searchId,
        source,
      });
    }

    return {
      ref,
      checkoutUrl: template ? fillCheckoutUrl(template, { ref, email }) : null,
      priceUsd,
    };
  },
});

/** A professional asks for access. Always a conversation before a charge. */
export const requestPro = mutation({
  args: {
    email: v.string(),
    name: v.string(),
    organization: v.string(),
    role: v.string(),
    familiesPerMonth: v.optional(v.number()),
    note: v.optional(v.string()),
    source: SOURCE,
  },
  returns: v.object({ ref: v.string() }),
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    await gateLead(ctx, userId);
    const email = cleanEmail(args.email);
    const name = cleanText(args.name, 80);
    const organization = cleanText(args.organization, 120);
    if (!name || !organization) {
      throw new ConvexError(
        "Please add your name and where you work, so we know who we are writing back to.",
      );
    }
    const families =
      args.familiesPerMonth !== undefined &&
      Number.isFinite(args.familiesPerMonth) &&
      args.familiesPerMonth >= 0
        ? Math.min(Math.round(args.familiesPerMonth), 10_000)
        : undefined;

    const ref = await uniqueRef(ctx);
    const source = cleanSource(args.source);
    const now = Date.now();
    await ctx.db.insert("leads", {
      kind: "professional",
      ref,
      email,
      name,
      organization,
      role: cleanText(args.role, 60),
      familiesPerMonth: families,
      note: cleanText(args.note, 1000),
      userId: userId ?? undefined,
      priceUsd: proPriceUsd(),
      status: "requested",
      source,
      createdAt: now,
      updatedAt: now,
    });
    await insertEvent(ctx, {
      name: "pro_requested",
      userId: userId ?? undefined,
      source,
    });
    return { ref };
  },
});

// =============================================================================
// Operator tools — internal, run from the CLI:
//   npx convex run revenue:funnelStats '{"days":7}' --prod
//   npx convex run revenue:listLeads '{"status":"requested"}' --prod
//   npx convex run revenue:markPaid '{"ref":"OMB-7K2QXD","amountUsd":49}' --prod
// =============================================================================

const leadStatus = v.union(
  v.literal("requested"),
  v.literal("checkout_started"),
  v.literal("paid"),
  v.literal("fulfilled"),
  v.literal("refunded"),
  v.literal("cancelled"),
);

/**
 * Per-step cap. Eight steps of this plus the leads stay well inside Convex's
 * per-query read limit, and 2,500 of anything is plenty to tell whether an
 * offer works; a busier week reads "2500+".
 */
const COUNT_CAP = 2_500;

/**
 * The funnel over the last N days, step by step, with the two conversion rates
 * that decide whether to keep going: viewed → requested, requested → paid.
 */
export const funnelStats = internalQuery({
  args: { days: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, { days }) => {
    const windowDays = Math.max(1, Math.min(days ?? 30, 365));
    const since = Date.now() - windowDays * 86_400_000;

    const events: Record<string, number | string> = {};
    for (const name of FUNNEL_EVENTS) {
      const rows = await ctx.db
        .query("funnelEvents")
        .withIndex("by_name_time", (q) => q.eq("name", name).gte("createdAt", since))
        .take(COUNT_CAP + 1);
      events[name] = rows.length > COUNT_CAP ? `${COUNT_CAP}+` : rows.length;
    }

    const leads = await ctx.db
      .query("leads")
      .withIndex("by_created", (q) => q.gte("createdAt", since))
      .take(5_000);
    const byStatus: Record<string, number> = {};
    let revenueUsd = 0;
    for (const l of leads) {
      const key = `${l.kind}:${l.status}`;
      byStatus[key] = (byStatus[key] ?? 0) + 1;
      revenueUsd += l.amountPaidUsd ?? 0;
    }

    const num = (x: number | string) => (typeof x === "number" ? x : COUNT_CAP);
    const pct = (a: number, b: number) =>
      b === 0 ? null : `${((100 * a) / b).toFixed(1)}%`;
    const families = leads.filter((l) => l.kind === "family_report");
    const paid = families.filter((l) =>
      ["paid", "fulfilled"].includes(l.status),
    ).length;

    return {
      windowDays,
      events,
      leads: byStatus,
      revenueUsd,
      conversion: {
        offerViewedToRequested: pct(
          num(events.report_requested),
          num(events.offer_viewed),
        ),
        requestedToPaid: pct(paid, families.length),
        seoViewToClickThrough: pct(
          num(events.seo_click_through),
          num(events.seo_page_view),
        ),
      },
    };
  },
});

export const listLeads = internalQuery({
  args: { status: v.optional(leadStatus), limit: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, { status, limit }) => {
    const n = Math.max(1, Math.min(limit ?? 50, 500));
    const rows = status
      ? await ctx.db
          .query("leads")
          .withIndex("by_status", (q) => q.eq("status", status))
          .order("desc")
          .take(n)
      : await ctx.db.query("leads").withIndex("by_created").order("desc").take(n);
    return rows.map((l) => ({
      ref: l.ref,
      kind: l.kind,
      status: l.status,
      email: l.email,
      name: l.name ?? null,
      organization: l.organization ?? null,
      role: l.role ?? null,
      familiesPerMonth: l.familiesPerMonth ?? null,
      zip: l.zip ?? null,
      searchId: l.searchId ?? null,
      note: l.note ?? null,
      priceUsd: l.priceUsd,
      source: l.source,
      createdAt: new Date(l.createdAt).toISOString(),
    }));
  },
});

async function setStatus(
  ctx: MutationCtx,
  ref: string,
  patch: Partial<{
    status: "paid" | "fulfilled" | "refunded" | "cancelled";
    paidAt: number;
    amountPaidUsd: number;
    fulfilledAt: number;
  }>,
) {
  const lead = await ctx.db
    .query("leads")
    .withIndex("by_ref", (q) => q.eq("ref", ref.trim().toUpperCase()))
    .unique();
  if (!lead) throw new ConvexError(`No request with reference ${ref}.`);
  await ctx.db.patch(lead._id, { ...patch, updatedAt: Date.now() });
  return { ref: lead.ref, email: lead.email, status: patch.status ?? lead.status };
}

/** Record a payment the checkout provider confirmed. */
export const markPaid = internalMutation({
  args: { ref: v.string(), amountUsd: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, { ref, amountUsd }) => {
    const lead = await ctx.db
      .query("leads")
      .withIndex("by_ref", (q) => q.eq("ref", ref.trim().toUpperCase()))
      .unique();
    return setStatus(ctx, ref, {
      status: "paid",
      paidAt: Date.now(),
      amountPaidUsd: amountUsd ?? lead?.priceUsd,
    });
  },
});

export const markFulfilled = internalMutation({
  args: { ref: v.string() },
  returns: v.any(),
  handler: async (ctx, { ref }) =>
    setStatus(ctx, ref, { status: "fulfilled", fulfilledAt: Date.now() }),
});

export const markRefunded = internalMutation({
  args: { ref: v.string() },
  returns: v.any(),
  handler: async (ctx, { ref }) => setStatus(ctx, ref, { status: "refunded" }),
});
