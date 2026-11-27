# Transaction categorization

Every transaction gets a **category** and, where one fits, a **subcategory**
from the household's two-level list (Settings → Categories, stored in the
`categories` table and seeded from `DEFAULT_TAXONOMY` in
`src/lib/finance/categoryDefaults.ts`). Each top-level category has a kind —
spending, saving, income or transfer (not counted) — and every total decides
how a transaction counts from that kind (`outflowKindSQL` in
`src/lib/finance/tools.ts`), never from the name. Renaming or merging a
category in settings, or with the `edit_categories` MCP tool, updates every
transaction, rule, budget and alert that uses it.

**AI categorization can be turned off** (Settings → Categories, or the
`set_ai_categorization` MCP tool). Off, the model is never called: rules apply,
then a new transaction from a payee you've categorized before gets that
payee's last *manual* category (`auto_category_source = 'payee'`), and anything
else waits for you. Mark a payee **always review** (the transaction edit
dialog, or `set_payee_review`) when its category varies, so its new
transactions never copy a category. Categories the AI assigned earlier stay as
placeholders (`auto_category_source = 'ai'`); the transactions page can filter
by status: needs category, AI unreviewed, from your last choice, set by you.

**Payees page** (`/dashboard/payees`): payees with totals, how their categories
were set and what they are, biggest first. Pick a category and apply it to all
of a payee's transactions as your own choice (it then becomes the payee's
default), mark a payee always-review, or note what it is. MCP: `list_payees`,
`categorize_payee`, `set_payee_review` (always-review and notes).

How OpenCoffer assigns a category to each transaction, in priority order:

1. **Manual override** (`override_category`) — set when you recategorize a
   transaction in the UI or via the MCP tools. Authoritative: nothing below
   ever changes it.
2. **Deterministic rules** — merchant/name matching rules you create; applied
   at the start of every categorization run (`applyCategoryRules`).
3. **Merchant cache** — if a transaction's (normalized merchant, amount sign)
   pair has been seen before, the most recent effective category is copied
   with no LLM call. See below.
4. **AI categorizer** — everything still unclassified goes to your configured
   LLM in batches of 25 (`buildPrompt` in `src/lib/finance/categorize.ts`),
   which fills `ai_category`, `ai_subcategory`, transfer/recurring flags, and
   a confidence score. Your **categorization rules** (Settings → Models) are
   injected into every request: a free-form bullet list of personal
   conventions the model can't infer from a bank descriptor ("Costco =
   Shopping", "Poppins Payroll is our nanny → Education", "payments to cards
   not synced here are still Transfers"). In benchmarking, a ~20-line rules
   block was the single biggest accuracy lever: +14 points on the incumbent
   model (73.8% → 87.6%), more than any model swap.

Runs are triggered at the end of every bank sync, after CSV imports, from
`POST /api/finance/categorize`, by the background worker's cron, and via the
MCP `run_categorization` tool.

## Merchant cache

Roughly two-thirds of real transactions repeat a merchant you've already
seen. Before calling the LLM, the categorizer looks up the most recent
transaction with the same **normalized merchant name** (lowercased
`merchant_name`, falling back to `name`) and the same **amount sign**, and
copies its effective category (manual override preferred over AI category),
subcategory, and recurring/transfer flags. `fromCache` in the categorization
report counts these.

Why this design:

- **The amount sign is part of the key.** A refund from a store must not
  inherit the purchase category — a positive-amount Athleta row is
  "Income — Refund", not "Shopping". Keying on sign eliminated essentially
  all copy errors in benchmarking (6.6% → 0.6% of copies).
- **Volatile merchants always go to the model.** Some descriptors legitimately
  span categories row by row — brokerage money-market sweeps, treasury bills
  vs coupon interest, fund purchases vs dividends. Names matching
  `VOLATILE_MERCHANT` (money investor / treasury / vanguard / schwab /
  matured / realizedGainLoss) are never cached.
- **Corrections become sticky.** Because manual overrides win when the cache
  reads past rows, recategorizing one transaction fixes every *future*
  occurrence of that merchant. (To also fix past rows in one step, use the
  `bulk_set_category_by_merchant` MCP tool.)
- **Cost and consistency.** Only genuinely new merchants reach the LLM
  (~40% of rows in practice), and a merchant classified once stays consistent
  instead of being re-rolled on every sync.

Benchmarked on 1,062 real gold-labeled transactions (2026-08): the incumbent
model alone scored 73.8%; with the cache and no human input 78.1%; with
first-occurrence corrections ~86%. Model choice mattered less than the cache:
the best of six tested configurations (deepseek-v4-flash with thinking)
scored 75.1% standalone, and per-transaction LLM cost is negligible at
personal-finance volumes (well under $0.10/month) for every model tested.

## Recategorizing

`mode=all` (UI button or MCP) wipes `ai_*` fields and re-runs everything,
preserving manual overrides. With the cache this is cheap: overridden
merchants re-seed the cache immediately, and each pass's classifications
feed the next pass's lookups.

## Trips

A transaction can be tagged with one trip (for example "2026-11 NYC"), whatever
its category, so flights and lodging sit alongside the meals, outings and
shopping from the same trip. The **Trips** page lists every trip with its total
(money out minus refunds; transfers and card payments are left out) and a
category breakdown. On a trip's page, give it start and end dates to see that
week's charges (a day either side) and tag them in one step, or search any date
for things booked ahead. A transaction's edit panel has a Trip picker, and the
Transactions page can filter by trip. Deleting a trip only removes the tag.
MCP: `list_trips` (totals, tagged transactions, candidates), `edit_trips`,
`set_transaction_trip`.
