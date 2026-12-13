# Ombuds: the business

*Written December 2026. Revisit at each decision gate below.*

## The one-line version

Families pay a little for work done for them, professionals pay monthly for a tool they use every week, and facilities pay nothing. That last part is the product.

## Why there is money here

- The dominant model in senior-care placement is a referral fee paid by the facility. It is roughly a month's rent, commonly put at **$4,000–$15,000 per move-in**. The family thinks the advice is free. Ombuds' whole positioning is that it refuses this money, so every dollar has to come from the family or a professional.
- A family choosing a nursing home is spending **$8,000–$12,000 a month** and deciding under time pressure, often from a hospital. A **$49** answer to "which of these twelve homes has a bed, what does it really cost, and has it hurt anyone?" is cheap next to that.
- What Ombuds has that others don't is the **answers that no facility publishes**: openings, all-in cost, waitlist, night staffing and tour dates. It gets them by asking every home in writing and putting the answers next to the federal record. The inspection data itself is public and anyone can copy it. The emailed answers and the interpretation can't be copied.

## Offers and pricing

| Offer | Who pays | Price | Status |
|---|---|---|---|
| Search, ranking, plain-English record, live email board | nobody | free | live |
| **Shortlist report**: we contact every home on the family's shortlist, follow up until they answer, and send a written comparison in 3 business days. Includes the inspection record in plain English, tour questions and 30 days of harm alerts. Refunded if fewer than half the homes answer. | family | **$49 once** (`OMBUDS_REPORT_PRICE_USD`) | offer live; payment off until a checkout link is set |
| **Professional access**: unlimited searches, campaigns sent under the organisation's name, a printable comparison per family, alerts | discharge planners, social workers, geriatric care managers, elder-law attorneys | **from $99/month per seat** (`OMBUDS_PRO_PRICE_USD`) | lead form live; sold by conversation |

**Never:** facility ads, "featured" placement, lead fees, or payment to be listed or removed. Each of these breaks the one promise that makes the rest worth paying for.

### Unit economics, shortlist report

| | per report |
|---|---|
| Price | $49.00 |
| Payment fees (merchant of record, ~5% + $0.50) | −$2.95 |
| Model calls (about $0.09 per campaign; allow for 3 rounds) | −$0.30 |
| Email and Firecrawl | −$0.20 |
| **Gross margin before your time** | **≈ $45.50 (93%)** |
| Your time, first 20 orders (manual) | ~45 min |
| Your time once fulfilment is automated (Phase 2) | ~10 min |

At $45 net, **$3,000/month takes about 66 reports**, or 22 reports plus 20 professional seats.

## What was built (this branch)

1. **Offers in the product.** The report offer sits under every board, after the family has read their shortlist. The front page has a three-column pricing section. `/?offer=report` and `/?offer=pro` open an offer page. See `src/Offer.tsx`.
2. **Requests and payment hand-off.** `convex/revenue.ts` records every request with a reference like `OMB-7K2QXD`. If `OMBUDS_REPORT_CHECKOUT_URL` is set, the buyer is sent to that hosted checkout with the reference and email filled in. If it isn't set, nothing is charged, the family is told exactly that, and you write back by hand. That is the demand test.
3. **Funnel counting.** Steps counted: offer viewed → opened → requested → sent to checkout, and professional opened → requested. Public pages count page viewed → clicked into the app. Counts only: no IP, no user agent, no fingerprint.
4. **Public facility pages for search engines.** `convex/seo.ts` serves `/nursing-homes`, `/nursing-homes/<state>`, and a page per facility at `/nursing-homes/<state>/<ccn>-<name>`, plus `/sitemap.xml` and `/robots.txt`. Each page is plain HTML. It shows the federal record in words, links to nearby homes, and ends with "compare homes near this ZIP" and the report offer. This is the main acquisition channel: families type facility names into Google, and today the pages that answer them belong to referral sites.
5. **A correctness fix that protects the brand.** Inspection findings are loaded per facility, on demand. Before this change, a ZIP search far from anywhere already looked at showed every home with **zero harm findings**, because its record had never been read, not because it was clean. Findings now load when a search shortlists a facility, when a family opens one, and on the first view of its public page. A page whose findings aren't loaded says so and is marked `noindex`.
6. **Independence disclaimer.** Every state runs a government "Long-Term Care Ombudsman Program". The footer now says Ombuds is not part of it or endorsed by it.

## How to switch it on

```bash
npx convex deploy
npm run deploy
npx convex run cms:startFullIngest '{}' --prod     # all 14,690 facilities, needed for the public pages
```

Then:

1. Open `https://<deployment>.convex.site/nursing-homes/ca` and one facility page to check them.
2. Add the site to **Google Search Console** and submit `/sitemap.xml`. Do the same in Bing Webmaster Tools.
3. Watch the numbers weekly:
   ```bash
   npx convex run revenue:funnelStats '{"days":7}' --prod
   npx convex run revenue:listLeads '{"status":"requested"}' --prod
   ```
4. Answer every request within one business day. That promise is on screen.

### Taking payment from India

Stripe in India is invite-only for new accounts, and Stripe Atlas for Indian residents requires an Indian LLP and ODI compliance first. The fastest legitimate route is a **merchant of record** (Lemon Squeezy, Paddle or Dodo Payments). It sells to US customers in your name, handles US sales tax, and pays out to an Indian bank account. Create one product at $49 and paste its link into `OMBUDS_REPORT_CHECKOUT_URL` with the `{ref}` and `{email}` placeholders. Income is taxable in India; talk to a CA before the first payout.

## The next 90 days

### Weeks 1–2: is there demand?
- Deploy, run the full ingest, and submit the sitemap.
- Leave checkout **off**. Every report request is a free pre-order you follow up by hand.
- Post the free tool where caregivers already ask this question, and answer people instead of advertising: r/AgingParents, r/CaregiverSupport, r/eldercare, caregiver Facebook groups, and AgingCare forums. Lead with the free search. The report is the footnote.
- Message 30 hospital discharge planners and geriatric care managers on LinkedIn. Show them a board for their own ZIP. Ask one question: "Would this save you time with families?"
- **Gate:** at least 300 offer views and a request rate of **3% or more** means open checkout. Under 1% means change the offer (price, wording, or concierge versus DIY) before building anything.

### Weeks 3–6: will they pay?
- Set `OMBUDS_REPORT_CHECKOUT_URL`. Fulfil the first 20 reports **by hand**. Write to facilities yourself from a dedicated Ombuds address that says who you are and that you are writing for a named family. Use the board's comparison as the skeleton of the report.
- Track the time each report takes and what the families valued.
- **Gate:** 10 paid reports and fewer than 2 refunds means automate fulfilment (Phase 2). Fewer than 3 paid means talk to the people who requested and didn't pay, then re-price or re-scope.

### Weeks 6–12: automate and add the monthly customers
**Phase 2 engineering, in order:**
1. **Live sending for paid searches only.** Today live sending is a global switch with two flags (`convex/lib/sendGuard.ts`). Add a per-search authorisation set only by a paid order, so a paying family's letters go to real facilities while every free search stays simulated. It needs a custom sending domain, an honest sender line ("on behalf of the Alvarez family, via Ombuds"), a one-line opt-out, and a per-facility suppression list and weekly cap.
2. **Payment webhook.** Verify the merchant-of-record signature, then call `markPaid` automatically and start the live campaign.
3. **Report document.** Render the board, the plain-English record and tour questions as a PDF, and email it when the campaign settles.
4. **Operator view.** A password-protected page listing requests, payments and campaigns, so you stop fulfilling from the CLI.

**Professionals:** turn the conversations into 3 paid pilots at $99/month. Each pilot asks for something; build what two of them ask for.

## Risks, and what to do about them

| Risk | Mitigation |
|---|---|
| Facilities treat real inquiries as spam | Only paid, family-authorised searches send live. Honest sender identity, an opt-out line in every letter, a per-facility weekly cap and a suppression list. |
| A page says something false about a facility | Every figure is CMS's own, dated and attributed. Unloaded records are labelled and not indexed. Keep a corrections address in the footer, and answer it the same day. |
| Confusion with the government ombudsman program | Footer disclaimer (done). Consider a trademark search and a clearer brand before spending on marketing. |
| Free public data, so it can be copied | The moat is the emailed answers, the follow-up agent and trust. Keep growing the answer history by facility. |
| Health and personal data | Ombuds isn't a HIPAA covered entity, but still collect only what the report needs. Keep the "what matters most" note optional, and delete fulfilled report data after 12 months. |
| One person, two time zones | Promise "one business day", not hours. Automate fulfilment before you advertise. |
