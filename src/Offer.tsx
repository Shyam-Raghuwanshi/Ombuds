import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";

/**
 * What Ombuds sells, and to whom.
 *
 * Every referral service in this market is paid by the facility it sends a
 * family to. These offers are the alternative: the family pays for work done
 * for the family, or the professional pays for a tool they use every week, and
 * nothing a facility does can change what either of them is told.
 *
 * Until a checkout link is configured on the deployment, a request costs
 * nothing: we record it, say so plainly, and write back before taking any
 * money. That is how we learn whether anyone wants this before building more.
 */

type Source = "board" | "home" | "offer_page" | "seo";

function usd(n: number): string {
  return `$${n.toLocaleString("en-US")}`;
}

function errorText(e: unknown): string {
  return e instanceof ConvexError && typeof e.data === "string"
    ? e.data
    : "We could not record that just now. Nothing was charged — trying again usually works.";
}

/** Fire-and-forget funnel counting. A lost count never interrupts a family. */
export function useTrack() {
  const track = useMutation(api.revenue.track);
  return (
    name: Parameters<typeof track>[0]["name"],
    extra: { searchId?: Id<"searches">; ccn?: string; source?: string } = {},
  ) => {
    void track({ name, ...extra }).catch(() => {});
  };
}

const inputClass =
  "t-body mt-2 w-full rounded-md border border-rule-strong bg-transparent px-3 py-2.5";

const REPORT_INCLUDES = [
  "Openings, the all-in monthly cost, the waitlist, night staffing and tour dates — from every home on your shortlist, in writing and dated.",
  "Each home's inspection record in plain English, with the findings that matter most for your parent's care.",
  "Questions to ask on the tour, written for the homes you are actually considering.",
  "Thirty days of alerts if any of them picks up a new finding that harmed a resident.",
  "A full refund if fewer than half of the homes answer.",
];

/**
 * The family offer. One-time, and the only thing on the screen that costs
 * money, so it says exactly what is bought and what happens next.
 */
export function ReportOffer({
  source,
  searchId,
  zip,
  startOpen = false,
}: {
  source: Source;
  searchId?: Id<"searches">;
  zip?: string;
  startOpen?: boolean;
}) {
  const offer = useQuery(api.revenue.offer, {});
  const request = useMutation(api.revenue.requestReport);
  const track = useTrack();

  const [open, setOpen] = useState(startOpen);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ ref: string; email: string } | null>(null);

  // Counted once per mount, which is once per time the offer was on screen.
  const viewed = useRef(false);
  useEffect(() => {
    if (viewed.current) return;
    viewed.current = true;
    track("offer_viewed", { searchId, source });
    if (startOpen) track("offer_opened", { searchId, source });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!offer) return null;
  const price = usd(offer.report.priceUsd);
  const live = offer.report.checkoutLive;

  function openForm() {
    setOpen(true);
    track("offer_opened", { searchId, source });
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    void request({
      email,
      name: name || undefined,
      note: note || undefined,
      searchId,
      zip,
      source,
    })
      .then((r) => {
        if (r.checkoutUrl) {
          window.location.assign(r.checkoutUrl);
          return;
        }
        setDone({ ref: r.ref, email: email.trim() });
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  }

  return (
    <section className="card p-6 sm:p-7" aria-labelledby="report-offer-title">
      <p className="t-label">Shortlist report · {price}, one time</p>
      <h2 id="report-offer-title" className="t-heading mt-2">
        Rather we did the asking for you?
      </h2>
      <p className="t-body measure mt-2">
        We contact every facility on your shortlist on your behalf, follow up
        until they answer, and send you a written comparison within three
        business days.
      </p>
      <ul className="t-body measure mt-4 list-disc space-y-1.5 pl-5">
        {REPORT_INCLUDES.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <p className="t-meta measure mt-3">
        Facilities never pay us, which is why the report can say what it says.
        A referral service is paid roughly a month's rent by the home it sends
        you to.
      </p>

      {done ? (
        <div className="mt-5 rounded-r border-l-4 border-rule-strong bg-sunk px-4 py-3" role="status">
          <p className="t-body font-bold">We have your request — nothing has been charged.</p>
          <p className="t-body measure mt-1">
            We will write to <span className="font-semibold">{done.email}</span>{" "}
            within one business day to confirm your shortlist and what matters
            most to your family, and only then send a payment link. Your
            reference is <span className="t-code">{done.ref}</span>.
          </p>
        </div>
      ) : !open ? (
        <button onClick={openForm} className="btn btn-primary mt-5">
          Get the shortlist report — {price}
        </button>
      ) : (
        <form onSubmit={submit} className="mt-5 max-w-xl">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="report-email" className="t-name block">
                Your email
              </label>
              <input
                id="report-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor="report-name" className="t-name block">
                Your name <span className="t-meta">(optional)</span>
              </label>
              <input
                id="report-name"
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className={inputClass}
              />
            </div>
          </div>
          <div className="mt-4">
            <label htmlFor="report-note" className="t-name block">
              What matters most? <span className="t-meta">(optional)</span>
            </label>
            <textarea
              id="report-note"
              rows={3}
              maxLength={1000}
              placeholder="Memory care, a move within a month, Medicaid accepted, near Route 9…"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={inputClass}
            />
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button type="submit" disabled={busy} className="btn btn-primary">
              {busy
                ? "Recording…"
                : live
                  ? `Continue to payment — ${price}`
                  : "Request my report"}
            </button>
            <span className="t-meta measure">
              {live
                ? "Payment is taken on a secure checkout page. Refunded in full if fewer than half the homes answer."
                : "Nothing is charged now. We confirm the details with you first."}
            </span>
          </div>
          {error && <p className="t-body mt-3 font-semibold">{error}</p>}
        </form>
      )}
    </section>
  );
}

const PRO_ROLES = [
  "Hospital discharge planner",
  "Social worker",
  "Geriatric care manager",
  "Elder-law attorney",
  "Financial planner",
  "Other",
];

/**
 * The professional offer. People who place families every month need the same
 * neutral record and the same five answers, for many families at once — and
 * they are the customers who pay every month rather than once.
 */
export function ProOffer({
  source,
  startOpen = false,
}: {
  source: Source;
  startOpen?: boolean;
}) {
  const offer = useQuery(api.revenue.offer, {});
  const request = useMutation(api.revenue.requestPro);
  const track = useTrack();

  const [open, setOpen] = useState(startOpen);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [organization, setOrganization] = useState("");
  const [role, setRole] = useState(PRO_ROLES[0]);
  const [families, setFamilies] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneRef, setDoneRef] = useState<string | null>(null);

  if (!offer) return null;

  function openForm() {
    setOpen(true);
    track("pro_opened", { source });
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const n = Number(families.replace(/[^0-9]/g, ""));
    void request({
      email,
      name,
      organization,
      role,
      familiesPerMonth: families && Number.isFinite(n) ? n : undefined,
      note: note || undefined,
      source,
    })
      .then((r) => setDoneRef(r.ref))
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  }

  return (
    <section className="card p-6 sm:p-7" aria-labelledby="pro-offer-title">
      <p className="t-label">
        For professionals · from {usd(offer.pro.priceUsd)} a month
      </p>
      <h2 id="pro-offer-title" className="t-heading mt-2">
        You place families every week. Hand them a list no facility paid for.
      </h2>
      <p className="t-body measure mt-2">
        For discharge planners, social workers, care managers and elder-law
        attorneys: unlimited searches, shortlist campaigns run under your
        organisation's name, a printable comparison for each family, and alerts
        when a home you refer to picks up a new harm finding.
      </p>

      {doneRef ? (
        <div className="mt-5 rounded-r border-l-4 border-rule-strong bg-sunk px-4 py-3" role="status">
          <p className="t-body font-bold">Thank you — we will be in touch within one business day.</p>
          <p className="t-body mt-1">
            Your reference is <span className="t-code">{doneRef}</span>. Nothing
            has been charged.
          </p>
        </div>
      ) : !open ? (
        <button onClick={openForm} className="btn btn-quiet mt-5">
          Ask about professional access
        </button>
      ) : (
        <form onSubmit={submit} className="mt-5 max-w-2xl">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="pro-name" className="t-name block">Your name</label>
              <input id="pro-name" required autoComplete="name" value={name}
                onChange={(e) => setName(e.target.value)} className={inputClass} />
            </div>
            <div>
              <label htmlFor="pro-email" className="t-name block">Work email</label>
              <input id="pro-email" type="email" required autoComplete="email" value={email}
                onChange={(e) => setEmail(e.target.value)} className={inputClass} />
            </div>
            <div>
              <label htmlFor="pro-org" className="t-name block">Organisation</label>
              <input id="pro-org" required autoComplete="organization" value={organization}
                onChange={(e) => setOrganization(e.target.value)} className={inputClass} />
            </div>
            <div>
              <label htmlFor="pro-role" className="t-name block">Role</label>
              <select id="pro-role" value={role} onChange={(e) => setRole(e.target.value)}
                className="t-body mt-2 w-full rounded-md border border-rule-strong bg-paper px-3 py-2.5">
                {PRO_ROLES.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="pro-families" className="t-name block">
                Families you help each month <span className="t-meta">(roughly)</span>
              </label>
              <input id="pro-families" inputMode="numeric" value={families}
                onChange={(e) => setFamilies(e.target.value.replace(/[^0-9]/g, "").slice(0, 5))}
                className={`${inputClass} tabular-nums`} />
            </div>
          </div>
          <div className="mt-4">
            <label htmlFor="pro-note" className="t-name block">
              Anything we should know? <span className="t-meta">(optional)</span>
            </label>
            <textarea id="pro-note" rows={3} maxLength={1000} value={note}
              onChange={(e) => setNote(e.target.value)} className={inputClass} />
          </div>
          <button type="submit" disabled={busy} className="btn btn-primary mt-4">
            {busy ? "Sending…" : "Request access"}
          </button>
          {error && <p className="t-body mt-3 font-semibold">{error}</p>}
        </form>
      )}
    </section>
  );
}

/**
 * The three ways to use Ombuds, side by side, on the front page. The free
 * column comes first and is the longest, because it is most of the product.
 */
export function Pricing({ onOpen }: { onOpen: (which: "report" | "pro") => void }) {
  const offer = useQuery(api.revenue.offer, {});
  if (!offer) return null;
  const tiers = [
    {
      label: "Free",
      price: "$0",
      body: "Every certified facility near you, ranked by its inspection record in plain English. We email your shortlist and show you every answer, live.",
      action: null as null | { text: string; which: "report" | "pro" },
    },
    {
      label: "Shortlist report",
      price: `${usd(offer.report.priceUsd)} once`,
      body: "We do the asking for you, follow up until homes answer, and send a written comparison in three business days. Refunded if fewer than half answer.",
      action: { text: "Get the report", which: "report" as const },
    },
    {
      label: "Professionals",
      price: `from ${usd(offer.pro.priceUsd)}/month`,
      body: "For discharge planners, social workers, care managers and elder-law attorneys who place families every month.",
      action: { text: "Ask about access", which: "pro" as const },
    },
  ];
  return (
    <section className="mx-auto max-w-7xl px-6 py-12" aria-labelledby="pricing-title">
      <h2 id="pricing-title" className="t-label">
        Who pays for Ombuds — never a facility
      </h2>
      <ul className="mt-5 grid gap-6 sm:grid-cols-3">
        {tiers.map((t) => (
          <li key={t.label} className="card flex flex-col p-5">
            <span className="t-name">{t.label}</span>
            <span className="t-figure mt-2">{t.price}</span>
            <p className="t-body mt-3">{t.body}</p>
            {t.action && (
              <button
                onClick={() => onOpen(t.action!.which)}
                className="btn btn-quiet mt-auto self-start"
                style={{ marginTop: "1.25rem" }}
              >
                {t.action.text}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The page a pricing button or a public facility page links to. */
export function OfferPage({
  focus,
  zip,
  onSearch,
}: {
  focus: "report" | "pro";
  zip?: string;
  onSearch: () => void;
}) {
  return (
    <div className="mx-auto max-w-4xl space-y-8 px-6 py-10">
      <div>
        <h1 className="t-title">Paid for by families, never by facilities</h1>
        <p className="t-lede measure mt-4 text-muted">
          The free search covers most of what a family needs.{" "}
          <button onClick={onSearch} className="link font-bold">
            Start one near a ZIP code
          </button>
          . When you would rather hand the work to someone, or you place
          families for a living, this is what we offer.
        </p>
      </div>
      {focus === "pro" ? (
        <>
          <ProOffer source="offer_page" startOpen />
          <ReportOffer source="offer_page" zip={zip} />
        </>
      ) : (
        <>
          <ReportOffer source="offer_page" zip={zip} startOpen />
          <ProOffer source="offer_page" />
        </>
      )}
    </div>
  );
}
