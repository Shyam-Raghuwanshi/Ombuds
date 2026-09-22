# Hackathon log

- **Project:** Ombuds
- **Event:** Convex All Gas Hackathon
- **What it does:** Ranks nearby senior care facilities by their federal inspection record in plain English, then emails each shortlisted facility to ask what is never published — current openings, true monthly cost, waitlist, night staffing, and tour availability.
- **Live app:** https://flexible-reindeer-206.convex.site
- **Repo:** https://github.com/Shyam-Raghuwanshi/Ombuds
- **Frontend:** Convex static hosting
- **Convex deployment:** https://flexible-reindeer-206.convex.cloud
- **Components:** @convex-dev/agent, @agentmail/convex, @firecrawl/firecrawl-convex, @convex-dev/static-hosting, @convex-dev/geospatial, @convex-dev/workpool, @convex-dev/rate-limiter
- **Convex features:** schema, tables, indexes, queries, mutations, internal queries, internal mutations, actions, internal actions, HTTP actions, crons, scheduled functions, pagination, realtime queries, paginated queries, file storage, components
- **Auth:** Convex Auth
- **AI models:** gpt-5-mini, gpt-5. Routed per task in `convex/ai/provider.ts`, the only file that names a model
- **Started:** 2026-08-27T14:32:17Z
- **Last updated:** 2026-09-22T16:01:06Z

## Log

### 2026-08-27 - working tree
Project scoped, no application code yet. Wrote the permanent project brief
(`CLAUDE.md`) covering the product thesis, the CMS scope/severity harm grid, a
draft Convex schema, and a cost-control rule that caches deficiency translations
by tag and severity. Added a phased build plan (`BUILD_PROMPTS.md`).
Set up the build environment: installed the official Convex plugin for Claude
Code (skills, subagents, hooks, and the Convex MCP server) at the user scope,
plus the hackathon build-log skill in `.claude/skills/convex-hackathon-skill/`.
Chose Convex static hosting as the frontend target. No Convex project files
exist yet, so there are no Convex features to report.
The Git repository is initialized but has no commits, so these dates come from
file modification times rather than commit history.

### 2026-08-28 - 3960740
First commit: the full scaffold. A judge opening the app is signed in silently —
anonymous sign-in fires on mount, so there is no login form (`convex/auth.ts`,
`src/App.tsx`). The rest of the UI is a placeholder that only reports backend
and session state.
Backend is schema-complete ahead of the data: facilities, deficiencies,
tagTranslations, penalties, facilityNews, searches, inquiries, and
simulatedFacilities, with indexes on CCN, ZIP, state/city, rating, and
search/thread/status (`convex/schema.ts`). Translations live in their own table
keyed by tag and severity rather than on each citation row, so ~300k citations
share ~1.5k cached meanings.
Registered five components in `convex/convex.config.ts` — agent, AgentMail,
Firecrawl, static hosting, and two named workpools (`inquiryPool`,
`enrichmentPool`) so an email fan-out and a crawl cannot queue behind each
other. `convex/http.ts` keeps the root router: auth routes first, then the
AgentMail webhook and a Firecrawl health probe, with the static-hosting
catch-all registered last so it cannot shadow them.
Not yet built: no queries, mutations, or actions exist, no CMS data is ingested,
and the AgentMail webhook is a stub that returns 501 until the inbound handler
is wired.

### 2026-08-28 - f5db9f7
Federal inspection citations now read as English instead of tag codes. A family
opening a facility gets sentences like "A resident fell because a known hazard
was not fixed. This caused actual harm." in place of "F0689, scope/severity G",
plus a two-to-three sentence summary of the pattern across the facility's whole
history — the thing that separates one corrected incident from the same failure
every year.
Translations are cached by (tag, severity) in their own table and by nothing
else, because F0689 at severity G means the same thing in every state. Loading
all three demo facilities produced 238 citations but only 109 distinct meanings,
24 of which were already shared between facilities. Nothing citation-specific
enters the cached text: the correction date is appended deterministically at
read time so the cache stays reusable. Nothing is translated during ingest —
translation fires on view, once per facility, and the reactive query streams
each sentence into the open page as it lands (`convex/deficiencies.ts`,
`src/useLazyTranslate.ts`).
Every model call in the codebase goes through one file that picks the provider
from an env var and validates both providers against the same zod schema, so
the planned switch is a config change rather than an edit (`convex/ai/provider.ts`,
`convex/ai/schemas.ts`). Ten real citations spanning the whole harm grid are
pinned as golden fixtures with a runner that writes a diffable file, so tone
drift at the switch is visible in minutes (`convex/ai/fixtures.ts`,
`scripts/run-fixtures.mjs`).
Real CMS data is loading: the citation code look-up (643 rows) and three
California facilities chosen for genuinely different records — 14 findings and
no harm, one isolated actual-harm fall, and 196 findings with five immediate
jeopardies. Ingest joins the look-up table because the citation rows truncate
their own descriptions mid-word, filters server-side by CCN so it never touches
the 157 MB bulk file, and calls no model at all (`convex/cms.ts`).
Frontend shows the three side by side and a full detail page. Immediate jeopardy
gets a red banner, and red appears nowhere else in the product (`src/Compare.tsx`,
`src/FacilityDetail.tsx`, `src/severity.ts`).
Blocked: the dev provider's API credits are exhausted and no OpenAI key is set
on the deployment, so the translation and summary paths are deployed and
verified up to the model call but have not yet produced real output.

### 2026-08-28 - 1fab767
The federal record publishes a phone number for every one of the 14,690
certified facilities and no website or email at all, so there is no path from a
provider number to an inbox. Firecrawl now builds that path: search finds the
facility's own site, map finds its contact page, and scrape reads the address
off it along with care levels, room types, amenities, and any published price
(`convex/enrichment.ts`, `convex/lib/contact.ts`). Verified live against the
three demo facilities — two resolved to a real published address, the third
resolved to its website but has no address on it. Two search behaviours had to
be found by testing: an unquoted query returns the facility's own site where a
quoted one returns only directories, and the referral networks have to be
excluded server-side or they fill all eight result slots.
Facilities we cannot reach stay on the board. `no_website_found` and
`no_email_found` are ordinary outcomes with their own sentences and the CMS
phone number, not errors, and the board counts them out loud — dropping them
would be the same filtering the product exists to argue against
(`src/ContactPanel.tsx`, `src/Compare.tsx`). Every Firecrawl failure maps to a
message written for a worried reader, including 402 out of credits and 429 rate
limited, and each one says that the federal inspection record is unaffected
(`convex/lib/firecrawlErrors.ts`). A rate limit reschedules itself once through
`ctx.scheduler`; discovery across a shortlist fans out through the bounded
`enrichmentPool` workpool.
Local news search is wired on the same lazy trigger. CMS is months behind by the
time it publishes; the county paper is not. Results are triaged by the model for
whether they are about this exact facility before anything is stored, because
chains share one brand across dozens of buildings and attributing another home's
lawsuit here would be a real harm. Nothing in that section is red — red in this
product means a federal inspector found a resident was hurt — and every item
carries its outlet, its link, and a line saying it is reporting rather than a
finding (`convex/news.ts`, `src/NewsPanel.tsx`).
A durable Firecrawl crawl now covers what CMS does not: assisted living, adult
homes, and enriched housing are licensed by the states and appear nowhere in the
federal data. A crawl of New York's Health Profiles adult care register read 20
pages and extracted 521 licensed facilities, none of which have a federal
inspection record. Progress is a plain `useQuery` over the component's crawl row
— pages read, pages stored, facilities found, and credits used all move on their
own, no polling (`convex/licensing.ts`, `src/LicensingCrawl.tsx`). The completion
callback is an internal mutation that schedules extraction; poll mode is used
until a webhook secret is set. Register pages are parsed deterministically rather
than by a model: the state prints a fixed four-block record per facility, so
reading it exactly is cheaper and more accurate than paying to re-read 530 rows
that follow one pattern, and rows that cannot be parsed cleanly are counted and
reported rather than guessed (`convex/lib/licensing.ts`). 19 of the 20 crawled
pages were navigation and the UI says so.
Blocked: the dev provider's API credits are still exhausted and no OpenAI key is
set on the deployment. The Firecrawl half of the news scan is verified live — a
search returned 19 candidates — but the triage step that decides which of them
are real cannot run, so it degrades to a message and stores nothing rather than
publishing untriaged results.

### 2026-08-28 - c72a645
The email half of the product works end to end. A family's search provisions an
AgentMail inbox, drafts one letter, and writes to every shortlisted facility;
replies come back over the next minute and the board fills in underneath them.
Verified live on a twelve-facility shortlist near Pomona: six real AgentMail
sends went out labelled by search and CCN, six facilities had no published
address and stayed on the board with their inspection record and phone number,
and every row moved queued to sent to replied on its own
(`convex/email.ts`, `convex/searches.ts`, `src/Board.tsx`).

Every inquiry asks the same five things — opening, all-in monthly cost,
waitlist, night and weekend staffing ratio, tour dates. The model writes them in
the family's voice from their care level, budget, and must-haves, but it does
not get to decide which questions are asked: a dropped question is filled from
canonical phrasing before the letter goes out, so a blank on the board always
means a facility dodged something rather than that we forgot to ask
(`convex/lib/questions.ts`, `convex/lib/letter.ts`). The letter is drafted once
per family rather than once per facility, since only the name differs between
the twelve copies.

When a facility answers four questions and leaves one out, the agent writes back
in the same thread asking only for what is missing, then stops. Verified on the
seeded "depends on her care level" reply: round one gave an opening and no
price, the follow-up asked for the base rate and the care tiers, and round two
came back with $6,000 to $7,200 a month. One follow-up, then it stops. A cron
sends one nudge after 72 hours of silence and never a second
(`convex/crons.ts`).

No real nursing home is emailed. Two independent env flags, both off by default,
have to be set before a facility's own address can even be returned by the send
path, and in demo mode every inquiry is routed to an inbox we control and
answered by a seeded persona after 20 to 90 seconds — one with an opening, one
waitlisted six months, one that dodges the price, one that dodges night
staffing, and one dead address that bounces (`convex/lib/sendGuard.ts`,
`convex/lib/personas.ts`). Simulated threads are labelled on screen next to the
address we would have written to. The personas are hand-written rather than
model-generated so the parser is tested against text it did not write, and every
seeded reply is handed to the same `ingestInbound` function AgentMail's webhook
calls — there is one inbound code path, not a demo one and a real one.

Delivery state is the component's own: `onEvent` moves a row from sent to
delivered to bounced with no polling, and the webhook is mounted for real in
`convex/http.ts` where a 501 stub used to be. Search reads are owner-checked —
a search is one family's private list of where they are looking and what they
can afford.

Two blockers found by testing, one fixed. `@agentmail/convex@0.1.0` ships
`defineComponent("agentmail")` with no env contract while its request path reads
`AGENTMAIL_API_KEY` from the component's own `process.env`; Convex isolates
component env, so the key was set on the deployment and invisible inside the
component, and every send failed in the component's workpool. A committed patch
declares the two variables the component already reads, after which sends return
a real message id and thread id (`patches/@agentmail+convex+0.1.0.patch`). Still
open: the same version routes `createInbox`, `listInboxes`, `getThread`, and
`getMessage` through functions the component declares internal, which a mounting
app cannot resolve, so per-search inbox provisioning falls back to the shared org
inbox and records `inboxMode: "shared"` rather than pretending. The deployment's
API credential is separately denied `inbox_create`.

Blocked, unchanged from the previous entry: the dev provider's API credits are
exhausted and no OpenAI key is set, so the two model-dependent steps — drafting
the personalised letter and parsing a reply into structured fields — fall back to
canonical text and leave the availability column empty. Both were verified by
driving the parse chain directly with realistic parse results: the row settled
to answered with cost, waitlist, and night ratio, and the dodged-price row went
to clarifying and fired its follow-up.

### 2026-08-29 - d9b5c6a
Corrects the previous entry: the model-dependent steps are no longer blocked.
Letters are drafted and replies are parsed for real, on a working key.

A facility that answers four questions out of five now gets asked the fifth,
by the agent, in the same email thread, on its own. Verified end to end against
real CMS records and seeded AgentMail personas: a home that replied "it really
depends on her care level" was written back to and answered $6,000-$7,200 a
month plus a $3,000 move-in fee, and the rounds counter on its board row moved
from 1 to 2 while the page was open.

The loop runs inside Convex through `@convex-dev/agent`, which was registered
since the first commit and is now actually used (`convex/agentLoop.ts`). One
agent thread per conversation, so round two is reasoned about with round one in
front of it, and five tools: `lookupFacility`, `parseReply`, `sendFollowUp`,
`sendInquiry`, `rankResults`. The model decides whether to write back; it does
not decide whether it is allowed to. The two-round cap, an idempotency check on
"has a letter already gone out for this round", and the existing send guard all
refuse the agent exactly as they refuse anything else. A reconciliation runs
behind every turn and checks the outcome rather than the intention: if a reply
went unread or a follow-up went unsent, it does the work itself. Convex
features: internal actions, scheduled functions, agent component.

Four crons, each tied to something that changes on a clock nobody is watching
(`convex/crons.ts`). One polite nudge after 72 hours of silence and never a
second one — the check and the increment are a single mutation, so two sweeps
cannot both win; nudged-and-still-silent settles at `no_response`, which is an
answer a family can act on. The monthly CMS re-ingest diffs the new record
against the old one and raises an alert on every active search watching a
facility that picked up a harm-level citation since it was shortlisted
(`convex/cms.ts`). Answers older than thirty days are marked stale, because
"one room open now" was true in March and is worth nothing in July.

Every model call now lands in one ledger with its tokens priced, shown in a
small footer under the board (`convex/usage.ts`, `convex/ai/provider.ts`). A
model we have no published rate for records its tokens and no dollars rather
than a confident wrong number. Ingest also picks up the CMS staffing, turnover,
fines, and special-focus columns, so a facility's own claim about who is on the
floor at 3am can sit beside the registered-nurse hours the federal record
publishes for that building.

Four bugs found by running it rather than by reading it. A tool declared with an
empty parameter object is one this model will not call: it burned its steps and
answered in prose, and a whole rehearsal ended with four replies received and
none of them read — which is also why the reconciliation now covers an unread
reply and not just an unsent follow-up. Tools that act on one conversation are
built per turn with the ids closed over, after the model transposed a character
in a Convex id and a follow-up silently never went out. A second round was
overwriting the first round's answers in the unanswered list, so a facility that
had answered everything appeared to have answered almost nothing. And a fallback
letter written during a provider outage was being cached as if it were a result,
which would have kept sending the unpersonalised letter long after the provider
recovered.

The dev API credential is on a free tier that caps the larger model at 20
requests a minute, which a six-facility campaign exceeds, so both tiers point at
the small model during rehearsal via the existing model-id override. The
shipping target in `convex/ai/provider.ts` is unchanged.


### 2026-08-29 - 7792f41
Design pass over the whole frontend. Every colour became a semantic token in one
file, and dark mode a token swap through `@theme inline` rather than a `dark:`
variant per element — the ~144 of those across `src/` fell to 2, so light and
dark parity is structural instead of something to remember on one element out of
two hundred (`src/index.css`). Red is four tokens named for harm and never for
decoration; errors are deliberately not red, because an error is not a harm
finding.

Two measured WCAG failures fixed. Interactive control borders sat at 1.38:1
where a UI component needs 3:1. The focus ring was `outline-current`, which
computes to 1.02:1 against the immediate-jeopardy banner and simply disappears;
it is now a 3px ring with a white override on filled harm surfaces. Also: mobile
overflow from an unbreakable "$10,000-$15,000" and an offscreen skip link,
per-row Safety and Availability headings for the phone layout where the columns
stack, and an empty grey footer on rows with no discovered address that now says
what actually happened.

Empty, loading and error states are named components alongside the provenance
labels and an error boundary, so having all three on a screen is checkable
rather than a matter of memory (`src/ui.tsx`, wrapped per screen and at the root
in `src/App.tsx`). The boundary was verified against a real render throw rather
than assumed.

The cold open used to await inbox provisioning, an LLM letter draft and the
whole fan-out before returning anything, so a judge watched a disabled button
through a model call. The rows are now written first with no model involved, and
the letter is drafted while the family is already reading real inspection
records (`convex/searches.ts`). Reply delays became a deterministic ladder from
about eight seconds keyed to roster position, with the pricing-dodger early so
its follow-up round finishes inside the budget (`convex/lib/personas.ts`) — this
replaces the randomised 20-90 second delay the project brief describes, which
cannot fit a 60 second budget that also has to show a second round. Measured
with a stopwatch, twice: board 1.4s, twelve real facility rows 1.6s, first live
reply 15.0s, multi-round follow-up 21.9s.

The reordering introduced a failure mode where a draft error stranded all twelve
rows at "Queued to send" with nothing to explain it, so the draft is bounded to
12s against the existing canonical letter and dispatch no longer depends on the
draft succeeding.

### 2026-08-30 - e853342
Live at https://flexible-reindeer-206.convex.site. A judge opens the URL, is
signed in anonymously without a form, and clicks one button; the board fills
with twelve real Pomona-area facilities and their federal inspection records in
about seven seconds, the first facility reply lands at thirteen, the agent sends
its own in-thread clarifying follow-up by twenty-four, and the run settles at
thirty-six seconds with four replies, two openings, and one bounce. Verified
against production through the same actions the button calls, from a fresh
anonymous session with no cookies.

The whole federal catalog is now in production: 14,690 facilities, which is
every Medicare-certified nursing home in the country, plus the 643-row citation
look-up that supplies the untruncated tag text. Ingest is paged a thousand rows
at a time and chained through the scheduler, and writes in chunks below the
transaction limit, so fifteen CMS round trips and fifteen thousand upserts never
sit in one action (`cms:ingestAllFacilities`, `cms:upsertFacilityBatch`). It
touches no model and costs nothing. The single-facility pull and the full
catalog now share one row-to-document mapper, so there is exactly one place a
CMS column name is spelled. Health Deficiencies stays lazy and per-facility, as
it has to at 419,479 rows — the twelve facilities on the sample board carry
their real citation histories, from 14 for the five-star to 201 for the one-star.

Both webhooks are registered and reachable. Firecrawl crawls pick webhook mode
on their own wherever a signing secret is configured and fall back to polling
where there is none, so a laptop and production differ by an environment
variable rather than a code path (`convex/licensing.ts`).

Firecrawl found a published contact address for five of the twelve shortlisted
facilities. The other seven keep their place on the board with their inspection
record and the CMS phone number, labelled as having no published address —
hiding them would reproduce exactly the filtering this project exists to
document. Three of the five discoveries needed a retry through a rate limit and
got one.

Two things are not right yet and are worth writing down. Dedicated per-search
AgentMail inboxes are not being created — the call fails to resolve and every
search falls back to the shared organisation inbox, correctly labelled in the UI
but not the multi-inbox architecture intended. The dev deployment shows the same
fallback on every past run, so this predates the deployment rather than being
caused by it. Separately, production is still pointed at the build-time model
provider, whose free tier caps at 500 requests a day; that cap was reached
during the verification run and several reply parses failed against it. The
shipping provider switch in `convex/ai/provider.ts` is a one-variable change and
is the next thing to do.


### 2026-09-05 - eb714ca
Per-search AgentMail inboxes provision, which closes the first of the two gaps
the last entry left open. There were two causes and both were real. The
component ships its inbox and thread calls as `internalAction`, so a mounting
app cannot reference them at all and the call never resolved;
`patches/@agentmail+convex+0.1.0.patch` now exposes createInbox, listInboxes,
getInboxRemote, deleteInbox, listThreads, getThread and getMessage as public
actions, alongside the env declaration that patch already carried. Underneath
that, AgentMail validates `client_id` against `/^[A-Za-z0-9._~-]+$/` and our
purpose keys are colon-separated, so every create came back 400. The colons now
collapse to hyphens through one stable mapping, which is the part that matters:
`client_id` is an idempotency key, so the same purpose has to produce the same
value or a retry would open a second inbox (`convex/email.ts`).

Falling back to the shared inbox is no longer permanent. `provisionInbox`
returned whatever row it found, so once a purpose had fallen back, fixing the
underlying cause could not heal it and the only way out was deleting the row by
hand. A dedicated row still short-circuits; a shared one is retried and upgraded
in place the first time the retry succeeds.

Tooling for the provider switch is in, but the switch has not happened.
`deficiencies:resetTranslationCache` clears the translation cache in
self-chaining batches of 200, optionally filtered by the `model` prefix that
records who wrote each row, so a half-re-warmed cache can drop one provider's
rows and keep the other's — two facilities described in two different registers
is visible on camera (`convex/deficiencies.ts`). Production still runs the
build-time provider; that remains the next thing to do.

### 2026-09-05 - 8a7a28b
A comprehension pass over the interface. No backend change: every number below
was already a live Convex subscription, and this is the same data made legible.

The front page now states what the product is before it states what is wrong
with the incumbent. The thesis it was built around — public records tell you
whether a facility is safe, only email tells you whether it is available — was
nowhere on screen, and the mechanism that makes the second half possible was
not shown at all, so a reader had no way to see why a federal record and an
inbox are hard to connect. Both are now on the page, the second as three
numbered steps naming what does the work at each one (`src/App.tsx`). The row
of `CCN 055016` buttons is gone; the facility names in the comparison are the
way into the full record, which is where a reader was already looking
(`src/Compare.tsx`). That section also carried the page's second `<h1>` and
opened with two dense paragraphs of caching and crawl statistics before a
single fact about a nursing home — it is an `<h2>` now, and those notes sit
underneath the records they annotate.

On the board, the live counters are a boxed scoreboard rather than a line of
small text, and a progress bar tracks replies against the facilities we can
actually write to — never against the whole shortlist, since a facility that
publishes no address can never answer and would hold the bar permanently short
of the end. The board has always been sorted (openings first, then by
inspection record) and never said so, so a deliberate order was
indistinguishable from none; it says so now. The column headings are sticky,
because the distinction between what an inspector recorded and what a facility
claims is the whole product and should not scroll away, and each row rules its
two halves apart instead of separating them with whitespace. The five questions
every facility is asked are listed on the board — the right-hand column was
full of answers to questions the screen never stated. The demo-mode disclosure
was the tail of a muted sentence after the inbox address; it is its own notice
now, because not sending hackathon traffic to understaffed nursing homes is a
decision and reads as a limitation when it looks like an afterthought
(`src/Board.tsx`).

In a thread, outbound letters were labelled "The family". A family did not
write them — an agent drafted them from what the family said it needed — so
they now read "Ombuds, for the family", with a Sent/Reply marker on each
message (`src/ThreadView.tsx`).

One thing found and not fixed: `rankSearch` in `convex/agentLoop.ts` is a
complete agent action, with its own tools and thread, that nothing calls. The
ranking it would produce is a listed use of the model provider and is currently
invisible in the product.


### 2026-09-06 - 7620918
Production runs on OpenAI. gpt-5-mini and gpt-5, routed per task, and nothing
else in the tree: the second adapter, its models, its prices and its env
overrides are gone, and the package is uninstalled. Ten golden deficiency
translations from the shipping model are kept in `fixtures/` so a future model
change can be diffed against real output rather than trusted.

The switch was three faults deep, and each was hidden by the one before it. A
leftover `OPENAI_BASE_URL` pointed every call at a third-party router, and
`OPENAI_MODEL_SMALL`/`LARGE` carried router-style `openai/gpt-5-mini` names —
both answered 404, and the real message ("the model does not exist or you do
not have access to it") only appeared once the stack trace was read past. Then
the GPT-5 family turned out to reject `temperature` and warn on every call, and
at default reasoning effort to overrun the twelve-second letter deadline, so
the family's letter fell back to the canonical one on every run and the agent
loop lost its round-2 tool call to the reconciliation sweep. Effort is pinned
low and the deadline is 22s; the personalised letter and the agent's own
follow-up both came back (`convex/ai/provider.ts`, `convex/email.ts`).

A family can now search their own ZIP code, which is the thing the product
described from the first day and could not do. The cold open is hardwired to
twelve facilities in Pomona; the other 14,678 sat in the database with no way
to reach them. CMS ships coordinates on every facility but publishes nothing
about where a ZIP is, so rather than take a geocoding dependency for one
number, each ZIP's centre is averaged from the facilities CMS already places
inside it — and a ZIP with no certified facility of its own falls back to its
three-digit postal area, which the screen says plainly instead of quietly
measuring from somewhere else. The radius query reads a latitude band off a new
index and refines it with haversine, so a search reads a few hundred rows
rather than scanning 14,690 (`convex/geo.ts`, `convex/schema.ts`). Convex
features: indexed range query, pagination, scheduled functions, realtime
queries.

The half of that which nearly shipped broken was discovery. The cold open's
twelve facilities were enriched days ago, so an address exists before the
fan-out ever runs; a family's twelve have never been looked at, and the first
Chicago test returned twelve facilities, eleven of them flagged for harm, and
not one conversation — every row marked `no_email_found` and settled. The
campaign now starts immediately so the board fills at once, Firecrawl runs
behind it, and a sweep at 45s, 100s and 180s sends to whichever facilities have
acquired an address since. Three passes because their rate limit means twelve
facilities do not come back together. On a Portland run the contacted count
climbed from one to five as discovery reported in, and two facilities answered
with a real opening and a real monthly figure (`convex/searches.ts`).

The facility list under the ZIP field is a live query rather than a preview
built on submit — five digits and real homes appear, nearest first, before
anything has been created. It lists every facility in range, one-star and
special-focus homes included. Filtering those out is precisely what a referral
service paid by facilities does (`src/NewSearch.tsx`).


### 2026-09-06 - 36f0d7c
The front page stopped drawing, and the cause was three days and two files away
from the symptom. `deficiencies:cacheStats` — the line under the comparison
counting how many distinct meanings have been translated — read every citation
held. That was affordable while the table only contained facilities somebody had
opened. Ingesting the full provider catalogue changed the arithmetic: the
monthly refresh pages facilities and pulls a citation history for each, so
14,690 facilities turned a cheap cron into the bulk load of Health Deficiencies
that is ruled out on purpose — 419,479 rows and ~29,000 CMS round trips for a
table meant to be read lazily, one facility at a time. The citations table grew,
the query crossed Convex's 32,000-document read limit, and the error boundary
did its job on a screen that had nothing wrong with its data.

Both halves are fixed. Coverage is now counted over the facilities actually on
screen through the `by_ccn` index, which evidences reuse just as well as a whole
table did. The refresh walks only facilities a family is watching — every CCN
with an inquiry against it — and nothing is lost by narrowing it, because
`raiseAlerts` only ever alerted a search holding a live inquiry for that
facility, so re-pulling an unwatched one could not have produced an alert
(`convex/cms.ts`, `convex/deficiencies.ts`). Convex features: indexed queries,
pagination, crons.

Also adds a cache warm, which exists because of a smaller version of the same
mistake. Translation is lazy by design, so clearing the cache on the provider
switch left the front page truthfully reporting two translated meanings and
looking like a product that had done no work. The warm walks held citations page
by page — deliberately paginated, since scanning that table is what broke the
page in the first place — takes the distinct tag-and-severity pairs and fills
only the gaps. A few thousand calls once, not per citation, because a tag at a
given severity means the same thing in every facility in the country.


### 2026-09-06 - ac75346
The radius search runs on the geospatial component. Facility positions live in
an S2 cell index keyed by CCN — already the unique key for a facility everywhere
else in this codebase, so a point and its row cannot drift apart — and a search
asks for the nearest N within a distance and gets them back ordered and bounded.
The handler now reads only the rows it is about to return, where the latitude
band it replaces read a strip of the country and discarded most of it. Checked
against the old path before switching: Pomona returns the same three facilities
at the same distances, and Portland, Chicago and Manhattan all resolve correctly
(`convex/geo.ts`, `convex/convex.config.ts`). The `by_latitude` index went with
it — an index nothing reads still costs a write on every one of 14,690 facility
upserts.

A family can now take the comparison away as a CSV. Choosing a care home is not
done in one sitting and rarely alone: it happens over weeks, and gets argued
about with a sibling who has never seen this screen, so a board that only exists
behind a session is no use in the conversation that actually decides it. The
file holds every facility, its federal record, and what it told us, sorted worst
safety record first — a family scanning a spreadsheet reads from the top, and
the homes that hurt someone are the ones they must not miss. Convex features:
file storage (`convex/exports.ts`, `src/Board.tsx`).

CSV rather than PDF on purpose: the thing a family does with this is sort it,
filter it and send it on, and a spreadsheet does all three where a PDF only
looks more finished. Every column carries its provenance, the file states in its
own header that a federal finding and a facility's claim are not the same kind
of fact, and an export taken in demo mode says on its fourth line that the
replies were written by a seeded persona and that no real facility was emailed —
so a file forwarded to someone who has never seen the product cannot imply
otherwise.


### 2026-09-07 - 1b14d2c
A family who had already run one search could never get back to the pitch, the
ZIP-code search, or any search but their newest: the effect that lands a
returning family on their board re-ran every time the view returned home and put
them straight back. It now decides where to land once, the moment we first know
whether this family has a search, and never again — which is what it was always
meant to mean (`src/App.tsx`).

The product had no font-family declared anywhere, so every screen rendered in
the browser default. It is now set in Public Sans, the typeface of the US Web
Design System — the same place #005ea2 came from — with IBM Plex Mono for the
things that are codes rather than words: F0689, a scope/severity letter, a
crawled URL. A family should be able to see which part of a sentence they would
type into a government website (`index.html`, `src/index.css`).

Every size in the product now comes from one eight-step scale defined as tokens
in `src/index.css`, and no component sets a font size of its own — 203 ad-hoc
sizes across eleven files are gone. A page that shows a federal harm finding
beside a facility's own sales claim has to make the difference legible at a
glance, and it cannot do that if forty components each chose their own emphasis.

Paper moved off pure white to #FBFBFC and sunk to #F1F2F5. Every ratio was
recomputed rather than assumed: ink 17.40:1, muted 5.74:1, focus 6.50:1, harm
6.37:1 on paper, white on harm-solid 6.59:1 — all AA or better, and the comments
beside each token now state the measured values. Dark is unchanged; nothing in
it failed.

Cards lift off the page with a shadow instead of a second border, and the boxes
that used to sit inside boxes — the counter grid, the three how-it-works steps,
the figures beside the headline — are held apart by whitespace now. The rules
that survived are the ones that separate genuinely different kinds of claim: the
divider between the federal record and what a facility said about itself is the
whole product and it stays. Numbers are tabular everywhere they form a column,
so the live counter no longer shifts sideways as it ticks.

Red is still only harm. The one place it had leaked — a failed CSV download
reporting itself in the harm colour — now says so in ordinary ink, because a
file that would not build is not a resident who was hurt (`src/Board.tsx`).

Checked at 375px and 1280px in both themes with the real compiled CSS: no
horizontal overflow, fonts loading, the title stepping down on small phones, and
focus rings and 120ms hover transitions on every control, with reduced-motion
still zeroing them.

The logo is in the product, and the tab had no icon at all until now — every
judge with this open beside eleven other submissions got the blank page glyph.
Both `logo.svg` and `logo-with-text.svg` were drawn in a hardcoded #111111 on a
560x160 artboard that was 91% empty. They now carry a tight viewBox and are
drawn in `currentColor`, so the mark takes the ink of whatever it sits in.

The header mark is inlined as a component rather than loaded through an <img>,
and the reason is the theme toggle: an image is an isolated document that cannot
see the `data-theme` attribute, so it can only follow the operating system. A
reader whose laptop is in light mode but who chose Dark in the header would have
got a near-black mark on a near-black bar — the one element on the page ignoring
their choice. Checked all three states: OS light, OS dark, and OS light with
Dark chosen explicitly (`src/Logo.tsx`, `src/App.tsx`).

The standalone files keep their own prefers-color-scheme rule for the contexts
that genuinely cannot inherit — the favicon, a README, a social card. Writing
that rule is what surfaced the bug worth recording: naming the CSS custom
property in an XML comment put a double hyphen inside it, which is illegal in
XML, and a browser answers that by silently refusing to draw the file at all.
The favicon was rendering at zero by zero and nothing said so. Both files are
now checked for well-formedness, and the colour swap is verified rendering as an
image in both schemes (`logo.svg`, `logo-with-text.svg`, `index.html`).

### 2026-09-08 - 9c41779
A TikTok video was scored "concerning" and shown against a real facility's harm
record. `tiktok.com` had been on `NEWS_EXCLUDE_DOMAINS` the whole time: the list
is passed to Firecrawl as `excludeDomains` and is not honoured, so none of it
was in force — not the social domains, and not the lawyer-marketing and SEO-spam
domains that make up most of the list. On a rescan of the worst facility in the
sample, ten of fifteen results came from domains already named as not sources.
The list is now applied in `normalizeNewsHits`, with subdomains counting, and
`saveNews` sweeps stored rows whose domain is excluded — a rescan only upserts,
so a story we have decided is not a source would otherwise sit on a facility's
record forever (`convex/news.ts`).

### 2026-09-08 - c22740b
Real AgentMail delivery is on in production, and turning it on made a latent
bug visible. A follow-up threads onto `threadAnchor`, which falls back to our
own sent letter whenever the reply being answered was a seeded persona — a
simulated reply has no AgentMail message to hang off. Replying to your own
message addresses it back to yourself, so every round-two letter and every nudge
went to the family's own inbox. The board was right, because the persona reply
is generated locally either way; the mailbox was wrong. `ReplyArgs` takes an
optional `to`, so both reply sites now name the recipient while keeping the same
anchor and the conversation stays one thread (`convex/email.ts`).

Verified end to end against the live deployment: anonymous sign-in with no form,
the cold-open button returning in about a second, a dedicated per-search
AgentMail inbox, seven real sends — five first letters and two in-thread
follow-ups — all addressed to the inbox we control, and the board filling from
queued through replied and clarifying to answered. Per-search inboxes provision
only while an inbox slot is free; the free tier allows three, and a search that
cannot get one falls back to the shared inbox and records `inboxMode: "shared"`
rather than pretending. Deficiency translations covered 865 of 865 citations
from 1,412 cached meanings, and one full campaign cost $0.088 in model calls.

### 2026-09-14 - 472a4f3
AgentMail raised the organisation's inbox limit from three to twenty-five, so
every judge who opens the live app now gets a search with its own inbox; the
three-inbox cap described in the previous entry no longer applies. Nothing in
the app had to change for that — provisioning was already one inbox per search,
and only fell back to the shared inbox when AgentMail refused. Verified against
the live deployment: two fresh anonymous sessions each provisioned a dedicated
inbox, holding the organisation at four inboxes at once, past the old cap; both
probes were then deleted.
The board used to explain a shared inbox as the plan's doing. With the cap
raised, a search lands there only when provisioning fails for another reason, so
the copy now says what happened — AgentMail could not issue this search its own
— rather than naming a cause we no longer know to be the cause
(`src/Board.tsx`).

### 2026-09-14 - 051aace
Anonymous sign-in makes an identity free, so "signed in" was protecting nothing:
any visitor could call the CMS ingest, the translation-cache reset, the index
rebuilds, or an action that opened a new AgentMail inbox per call. Those are now
internal, which took the public API from 47 functions to 33, and
`translateDeficiency` no longer lets a caller choose the text written into the
translation cache every facility reads. Everything a family's screen still needs
that spends money — campaigns, contact discovery, news scans, uncached
translations, risk summaries, exports — is bounded per visitor and globally
through a seventh component, `@convex-dev/rate-limiter` (`convex/limits.ts`);
cached work is never counted. State register crawls get a daily cap and a
24-hour cooldown that shows the recent crawl instead of paying for the same
pages. Discovery now treats "no website" and "no address" as settled for a week;
before, those facilities were searched, mapped and scraped again on every view.

The front page labelled one of its three facilities "No harm on record" directly
under its actual-harm fall, because the model's pattern label was shown as-is.
The label is now held to the harm counts on write and on read, and a summary
written by a provider the product no longer runs on is rewritten on next view
(`convex/lib/severity.ts`, `convex/deficiencies.ts`). A facility's full
citation history now pages 25 at a time, newest inspection first, off a new
`by_ccn_survey` index (`src/FacilityDetail.tsx`). Back from a facility opened on
a board returns to the board. The repo has a README and an `.env.example` that
names the variables the code actually reads.

Verified against the live deployment: five cold opens run concurrently from
fresh anonymous sessions each got a dedicated inbox, sent both in-thread
follow-ups to the facility inbox, reached round two at 57–63 seconds, and
settled with three openings and one bounce, at $0.08–$0.11 each. Stored
citations for the three comparison facilities matched the CMS API row for row,
including tag format, harm level, spread, and dates. Convex features: rate
limiting, internal functions, indexes, paginated queries.

### 2026-09-14 - e1f7b45
The facility page now shows what CMS already computes and a star rating hides:
Special Focus Facility status in words, fines, a change of ownership, weekend
registered-nurse hours and staff turnover, each as published and omitted rather
than shown as zero when CMS has no figure. The worst of the three comparison
facilities turns out to be on CMS's Special Focus list with eight fines — a fact
the product had ingested from the first day and never displayed
(`src/FacilityDetail.tsx`). A weekly contact re-check that comes back empty no
longer relabels a facility that still has the address it was found with
(`convex/enrichment.ts`), and the contact panel's description list passes axe.
Checked at 375px and 1280px in light and dark with no overflow, no axe
violations and no console errors.

### 2026-09-16 - d15ab41
A single failed HTTP call to AgentMail used to end a conversation permanently.
The send worker caught the error, marked the row bounced, and the seeded reply —
scheduled only after a successful send — never came. On a judge's screen that is
a dead row explained by a claim about the facility's address rather than about
us. Sends are now retried by the pool (three attempts, backing off from 1.5s),
and an onComplete handler decides only once every attempt has failed: a real
facility gets an honest "we could not deliver this letter", and in demo mode the
letter is recorded as composed, the persona answers it so the board still fills,
and the row, the thread and the provenance strip all say AgentMail could not
accept it (`convex/email.ts`, `src/board.ts`). Convex features: workpool retries
with an onComplete callback.

Tested by forcing it. `OMBUDS_SIMULATE_SEND_FAILURE` refuses every send, and a
full campaign was run on the dev deployment with it set: eighteen refused sends
across six facilities, not one row bounced, six letters recorded, every persona
replied, two conversations still reached round two, and the bounce persona
stayed distinct from the failures. Production was then verified with a real
campaign: a dedicated inbox, seven real sends, all delivered, none recorded
locally, round two at 68 seconds, settled at 118, $0.082 in model calls.
AgentMail also raised this organisation's daily send limit from 100 to 1,000,
which is about 140 judge sessions a day rather than 14.

### 2026-09-16 - 0315356
A family in downtown Anchorage searching 99501 within 25 miles was told nothing
was near them. Three certified homes sit about a mile away. CMS gives us a
coordinate per facility but nothing that says where a ZIP is, so we derive each
ZIP from the facilities inside it — and when the typed ZIP holds none, we fell
back to averaging every ZIP sharing its first three digits. The 995 area is
Anchorage, Bethel and Cordova; Bethel is 600 miles west, so the average landed
in Cook Inlet and every radius was measured from open water. The fallback now
takes the numerically nearest known ZIP instead, because the post office hands
out ZIPs within a sectional centre in rough geographic order — 99501's
neighbour is 99504, which is Anchorage (`convex/geo.ts`). Convex features:
internal queries, reactive queries, @convex-dev/geospatial radius search.

A neighbour is still a guess, so `resolveZip` now reports how far wrong it could
be — the distance to the furthest ZIP in that area, and no confidence at all for
an area we know a single ZIP of, which is how 969 stands in for Guam and Saipan
120 miles apart. Where that bound is loose the search widens by it so no
facility is hidden, and the board labels the distances rough instead of printing
them as fact. Two smaller fixes rode along: a ZIP is validated before it is
sliced, so "91767x" and a pasted phone number no longer resolve to Pomona; and
the submit button no longer disables itself on an empty result, which had made
both of the backend's explanations unreachable and left the button telling
someone who had typed five digits to enter a ZIP code (`src/NewSearch.tsx`).

Tested against the full federal dataset. All 14,690 facilities were ingested
into the dev deployment and both indexes rebuilt, then a 24-ZIP national sample
was run before and after: 16 results identical, 8 changed, and all 8 moved
closer — Bozeman 13.2mi to 0.0, Santa Fe 16.0 to 0.1, Las Cruces 19.5 to 0.0,
Montpelier 3.0 to 0.4. Anchorage went from zero results to the three Anchorage
homes at under two miles, correctly ordered ahead of Wasilla and Palmer. Twelve
malformed inputs were rejected and real ZIP+4 still accepted. One limit stands:
a well-formed ZIP that does not exist still resolves to its postal area rather
than an error, which we cannot distinguish without a full ZIP table.

### 2026-09-16 - 038ba91
47300 is not a ZIP code, and Ombuds returned four nursing homes in Muncie for
it. That prompted a measurement, and the measurement was worse than the bug.
CMS publishes a coordinate for every facility and nothing about where a ZIP is,
so we had inferred each ZIP from the facilities inside it and fallen back to the
three-digit postal area otherwise. Against the real gazetteer: only 21.5% of the
41,705 US ZIPs contain a certified facility, and the fallback placed the other
75.5% a median of 20.8 miles from where they actually are — a third of all ZIPs
off by more than the entire 25-mile search radius. The product's core claim is
that it tells a family what is genuinely near them, so this was the claim
failing, not an edge case.

Loaded the gazetteer instead: every US ZIP and its coordinate from the GeoNames
postal-code export, CC BY 4.0, 41,705 rows committed as
`data/us-zip-locations.csv` and seeded by `npm run seed:zips`. `resolveZip` is
now one indexed lookup on a new `zipLocations` table, exact everywhere, and a
ZIP absent from it is reported as not a ZIP — the only way to tell a family they
mistyped. All the guessing came out: the centroid builder, the three-digit
fallback, the spread bound, the widened sweep, and the approximate-or-not branch
every screen carried. `convex/geo.ts` went from 738 lines to 536
(`convex/schema.ts`, `convex/geo.ts`, `src/NewSearch.tsx`). Convex features:
indexed lookup, internal queries, paginated internal query, batch internal
mutation.

Two data traps worth recording. GeoNames' `US.txt` has no rows at all for Puerto
Rico, the Virgin Islands, Guam, the Northern Marianas or American Samoa — those
are separate downloads, and shipping only `US.txt` would have told every family
in PR and Guam their ZIP does not exist while CMS certifies facilities in both.
The territory files also put a numeric admin code where `US.txt` puts the state.
Separately, the 511 overseas military APO/FPO ZIPs carry no state and a foreign
coordinate; a first pass silently dropped them, and they are now kept so a
search from one honestly finds nothing rather than being refused.

Verified on the dev deployment against all 14,690 facilities and all 41,705
ZIPs. 47300, 99999, 00000, 47301, 12346 and 98999 are refused; 31999 and 73301
are real and resolve, the latter having been wrongly refused before. Anchorage
3.2mi, Schenectady 1.5mi, Manhattan 1.4mi, San Juan 2.7mi, Barrigada 3.1mi. Six
ZIPs CMS still lists were retired by USPS, including 02146, 02174 and 02181;
their facilities stay reachable from the live ZIP that replaced them because the
spatial index keys on coordinates rather than ZIPs — CARE ONE AT BROOKLINE shows
at 1.1mi from 02445. Known gap: GeoNames omits PO-box-only ZIPs such as 91799,
which are refused.

### 2026-09-17 - 2dbf9e3
Four things a stranger would have met first. The progress line kept a bounced
address in "facilities we can write to", so a finished campaign read "1 still to
answer" forever; a bounce now leaves the denominator and is reported in its own
sentence, the way facilities with no published address already were
(`src/Board.tsx`). The four care levels were told apart only by the weight of
their labels, which on a dark screen reads as one live option and three
disabled ones — every option now carries the same weight and a drawn radio
control, and both it and the must-have chips show a focus ring
(`src/NewSearch.tsx`). The `penalties` table held nothing and was read by
nothing: fines reach the facility page from the Provider Information columns CMS
already computes, so it is gone from the schema (`convex/schema.ts`).

The local-news section said only that nothing was found, which is
indistinguishable from a search that never ran. It now reports what was actually
done: "We searched the local press for the past year and reviewed 10 results.
None of them was confirmed to be about this exact facility, so none is shown."
Every scan records the number it judged (`convex/news.ts`, `src/NewsPanel.tsx`).
All fourteen facilities in the demo region were scanned live: ten to twelve
results each, none publishable. A search for the worst of them returns a
bankruptcy PDF, social posts about other facilities, and law-firm pages written
to rank for "<facility> lawsuit" — two of those domains joined the exclude list.
That is the triage working, not an empty feature: what exists for these homes is
advertising, and advertising is not reporting.

### 2026-09-22 - e3ec2d9
The family's opening letter is written by gpt-5, with a canonical stand-in when
the model is too slow — and the stand-in was firing far more often than anyone
had checked. Across the first thirty production searches the draft takes a
median of 15.8s and at most 22.0s when it succeeds, against a 22s deadline: five
of the thirty aborted and sent the unpersonalised letter, and one success
cleared the bar by fourteen milliseconds. Nothing else in a campaign can start
until the letter exists, which is why that bound is deliberately tight; but a
deadline set at the observed maximum is a coin toss. Raised to 30s, which sits
above the tail and only changes what happens on a slow call, since a normal one
has long since returned. Reasoning effort was already low in
`convex/ai/provider.ts` — this was the clock, not the model (`convex/email.ts`).
