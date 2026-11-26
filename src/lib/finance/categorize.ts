/**
 * Background LLM categorizer.
 *
 * Finds transactions that haven't been AI-classified yet, batches them, and
 * asks the user's default LLM to assign:
 *   - category    — one of the household's categories (Settings → Categories)
 *   - subcategory — one of that category's subcategories, or none
 *   - is_transfer — model's second opinion vs our regex heuristic
 *   - confidence  — 0..1 self-reported
 *
 * The result lands in transactions.ai_* columns. Spending tools then prefer
 * ai_category over the raw category from the aggregator (which is null for
 * SimpleFIN anyway). Idempotent: only touches rows where ai_classified_at IS NULL.
 *
 * With AI categorization turned off (Settings → Categories), the model is never
 * called: rules apply, then each new transaction from a payee you've categorized
 * before gets that payee's last MANUAL category (auto_category_source = "payee"),
 * and everything else waits for you. Payees marked "always review" never get a
 * copied category in either mode.
 *
 * Triggered from:
 *   - End of every syncConnection (fire-and-forget so the API call returns fast).
 *   - Manual POST /api/finance/categorize.
 *   - Worker cron.
 */

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { transactions, financialAccounts, llmCredentials, users } from "@/lib/db/schema";
import { applyCategoryRules } from "@/lib/finance/rules";
import { DEFAULT_TAXONOMY, getTaxonomy, type TaxonomyNode } from "@/lib/finance/taxonomy";
import { aiCategorizationEnabled, alwaysReviewKeys } from "@/lib/finance/payees";
import { getModel } from "@/lib/llm/providers";
import { streamText } from "ai";

/** Snapshot of the household's category list the categorizer validates against. */
export type CategoryChoices = Array<{ name: string; kind: string; subcategories: string[] }>;

/** The default list, for callers (and tests) that have no household list at hand. */
export const DEFAULT_CHOICES: CategoryChoices = DEFAULT_TAXONOMY.map((c) => ({
  name: c.name,
  kind: c.kind,
  subcategories: c.subcategories,
}));

function toChoices(tree: TaxonomyNode[]): CategoryChoices {
  return tree.map((c) => ({ name: c.name, kind: c.kind, subcategories: c.subcategories.map((s) => s.name) }));
}

/** A model's (category, subcategory) checked against the list: stored spelling, or null if unknown. */
export function checkChoice(
  choices: CategoryChoices,
  category: string,
  subcategory: string | null,
): { category: string; subcategory: string | null } | null {
  const c = choices.find((x) => x.name.toLowerCase() === category.trim().toLowerCase());
  if (!c) return null;
  const sub = subcategory == null ? null : c.subcategories.find((x) => x.toLowerCase() === String(subcategory).trim().toLowerCase()) ?? null;
  return { category: c.name, subcategory: sub };
}

const BATCH_SIZE = 25;

type Row = {
  id: string;
  date: Date;
  amount: string;
  name: string;
  merchantName: string | null;
  isTransfer: boolean;
  accountName: string;
  accountType: string;
};

type Verdict = {
  id: string;
  category: string;
  subcategory: string | null;
  is_transfer: boolean;
  is_recurring: boolean;
  recurrence_cadence: string | null;
  confidence: number;
};

export type CategorizeReport = {
  scanned: number;
  classified: number;
  fromCache: number;
  failedBatches: number;
  flippedToTransfer: number;
};

/**
 * Merchant descriptors whose category legitimately varies between rows with
 * the same merchant string (money-market sweeps vs T-bill buys vs coupon
 * interest, fund buys vs dividends). These always go to the model.
 */
const VOLATILE_MERCHANT = /money investor|treasury|vanguard|schwab|matured|realizedgainloss/i;

type MerchantCacheEntry = {
  category: string;
  subcategory: string | null;
  is_recurring: boolean;
  recurrence_cadence: string | null;
  is_transfer: boolean;
};

/**
 * Most recent effective category (manual override wins over AI) per
 * (normalized merchant, amount sign) for this user. Copying beats re-asking
 * the model for a merchant we've already seen: it's free, instant, consistent,
 * and it makes manual overrides sticky for future syncs. The amount sign is
 * part of the key so refunds never inherit the purchase category.
 */
async function loadMerchantCache(userId: string, manualOnly = false): Promise<Map<string, MerchantCacheEntry>> {
  const source = manualOnly ? sql`override_category` : sql`coalesce(override_category, ai_category)`;
  const res = await db.execute(sql`
    select distinct on (key, neg)
      lower(coalesce(merchant_name, name)) as key,
      (amount < 0) as neg,
      coalesce(override_category, ai_category) as category,
      case when override_category is not null then override_subcategory else ai_subcategory end as subcategory,
      is_recurring,
      recurrence_cadence,
      is_transfer
    from transactions
    where user_id = ${userId}
      and ${source} is not null
    order by key, neg, date desc
  `);
  const map = new Map<string, MerchantCacheEntry>();
  for (const r of res.rows as Array<MerchantCacheEntry & { key: string; neg: boolean }>) {
    if (VOLATILE_MERCHANT.test(r.key)) continue;
    map.set(`${r.key}|${r.neg}`, r);
  }
  return map;
}

export type CategorizeStatus = {
  total: number;
  classified: number;
  manualOverrides: number;
  uncategorized: number;
};

export async function getCategorizeStatus(userId: string): Promise<CategorizeStatus> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      classified: sql<number>`count(*) filter (where ${transactions.aiClassifiedAt} is not null)::int`,
      manualOverrides: sql<number>`count(*) filter (where ${transactions.overrideCategory} is not null)::int`,
      uncategorized: sql<number>`count(*) filter (where ${transactions.aiClassifiedAt} is null and ${transactions.overrideCategory} is null)::int`,
    })
    .from(transactions)
    .where(eq(transactions.userId, userId));

  return {
    total: row?.total ?? 0,
    classified: row?.classified ?? 0,
    manualOverrides: row?.manualOverrides ?? 0,
    uncategorized: row?.uncategorized ?? 0,
  };
}

export async function categorizeUncategorized(
  userId: string,
  opts: { limit?: number; credentialId?: string } = {},
): Promise<CategorizeReport> {
  await applyCategoryRules(userId);

  const aiOn = await aiCategorizationEnabled(userId);
  // Pick a credential: explicit override > useForAnalysis > isDefault > first.
  const creds = aiOn ? await db.select().from(llmCredentials).where(eq(llmCredentials.userId, userId)) : [];
  const cred = opts.credentialId
    ? creds.find((c) => c.id === opts.credentialId)
    : creds.find((c) => c.useForAnalysis) ??
      creds.find((c) => c.isDefault) ??
      creds[0];
  if (aiOn && !cred) {
    console.warn("[categorize] no LLM credential for user", userId);
    return { scanned: 0, classified: 0, fromCache: 0, failedBatches: 0, flippedToTransfer: 0 };
  }
  if (cred) console.log(`[categorize] using ${cred.label} (${cred.provider}/${cred.model})`);
  else console.log("[categorize] AI categorization is off: applying payee defaults only");

  // Pull unclassified rows joined with account context so the model has enough signal.
  const rows: Row[] = await db
    .select({
      id: transactions.id,
      date: transactions.date,
      amount: transactions.amount,
      name: transactions.name,
      merchantName: transactions.merchantName,
      isTransfer: transactions.isTransfer,
      accountName: financialAccounts.name,
      accountType: financialAccounts.type,
    })
    .from(transactions)
    .leftJoin(financialAccounts, eq(financialAccounts.id, transactions.accountId))
    // Skip rows the user manually overrode — they're authoritative.
    .where(
      and(
        eq(transactions.userId, userId),
        isNull(transactions.aiClassifiedAt),
        isNull(transactions.overrideCategory),
      ),
    )
    // Newest first: with AI off, payees you haven't categorized stay pending, so
    // a fixed window must not keep starving the latest transactions.
    .orderBy(desc(transactions.date))
    .limit(opts.limit ?? 1000)
    .then((r) =>
      r.map((x) => ({
        id: x.id,
        date: x.date,
        amount: x.amount,
        name: x.name,
        merchantName: x.merchantName,
        isTransfer: x.isTransfer,
        accountName: x.accountName ?? "Unknown",
        accountType: x.accountType ?? "other",
      })),
    );

  const report: CategorizeReport = {
    scanned: rows.length,
    classified: 0,
    fromCache: 0,
    failedBatches: 0,
    flippedToTransfer: 0,
  };
  if (rows.length === 0) return report;

  const choices = toChoices(await getTaxonomy(userId));
  const reviewKeys = await alwaysReviewKeys(userId);

  // First pass: known merchants get their category copied instead of an LLM call.
  // With AI off, only your own (manual) choices are copied.
  const cache = await loadMerchantCache(userId, !aiOn);
  const needModel: Row[] = [];
  const now0 = new Date();
  for (const row of rows) {
    const payee = (row.merchantName ?? row.name).toLowerCase();
    if (reviewKeys.has(payee)) continue; // always waits for a manual category
    const key = `${payee}|${Number(row.amount) < 0}`;
    const cached = VOLATILE_MERCHANT.test(key) ? undefined : cache.get(key);
    // A cached category from an older list that no longer exists goes to the model.
    const checked = cached ? checkChoice(choices, cached.category, cached.subcategory) : null;
    const hit = cached && checked ? { ...cached, ...checked } : undefined;
    if (!hit) {
      needModel.push(row);
      continue;
    }
    // Copying your manual choice copies its transfer status too: only "transfer"-kind
    // categories are transfers. (With AI on, keep the older never-un-flag behavior.)
    const kind = choices.find((c) => c.name === hit.category)?.kind;
    const newIsTransfer = !aiOn && kind ? kind === "transfer" : row.isTransfer || hit.is_transfer;
    if (!row.isTransfer && newIsTransfer) report.flippedToTransfer++;
    await db
      .update(transactions)
      .set({
        aiCategory: hit.category,
        aiSubcategory: hit.subcategory,
        aiConfidence: aiOn ? "0.95" : null,
        aiClassifiedAt: now0,
        autoCategorySource: aiOn ? "ai" : "payee",
        isTransfer: newIsTransfer,
        isRecurring: hit.is_recurring,
        recurrenceCadence: hit.recurrence_cadence,
      })
      .where(eq(transactions.id, row.id));
    report.fromCache++;
    report.classified++;
  }
  if (needModel.length === 0 || !aiOn || !cred) return report;

  const model = await getModel(cred);

  // Personal conventions the model can't infer from bank descriptors
  // (benchmarked at +14pts accuracy on this task). Edited in Settings → Models.
  const [userRow] = await db
    .select({ rules: users.categorizationRules })
    .from(users)
    .where(eq(users.id, userId));
  const userRules = userRow?.rules?.trim() || null;

  for (let i = 0; i < needModel.length; i += BATCH_SIZE) {
    const batch = needModel.slice(i, i + BATCH_SIZE);
    const prompt = buildPrompt(batch, userRules, choices);
    let raw = "";
    try {
      const result = streamText({ model, prompt });
      for await (const delta of result.textStream) raw += delta;
    } catch (e) {
      console.error("[categorize] LLM stream failed:", (e as Error).message);
      report.failedBatches++;
      continue;
    }

    const verdicts = parseVerdicts(raw, choices);
    if (verdicts.length === 0) {
      console.warn("[categorize] could not parse LLM output, raw:", raw.slice(0, 300));
      report.failedBatches++;
      continue;
    }

    // Persist
    const now = new Date();
    for (const v of verdicts) {
      const row = batch.find((r) => r.id === v.id);
      if (!row) continue;
      const newIsTransfer = row.isTransfer || v.is_transfer === true; // never un-flag
      if (!row.isTransfer && newIsTransfer) report.flippedToTransfer++;
      await db
        .update(transactions)
        .set({
          aiCategory: v.category,
          aiSubcategory: v.subcategory,
          aiConfidence: String(Math.max(0, Math.min(1, v.confidence ?? 0))),
          aiClassifiedAt: now,
          autoCategorySource: "ai",
          isTransfer: newIsTransfer,
          isRecurring: v.is_recurring === true,
          recurrenceCadence: v.is_recurring ? (v.recurrence_cadence ?? "monthly") : null,
        })
        .where(eq(transactions.id, v.id));
      report.classified++;
    }
  }
  return report;
}

function buildPrompt(batch: Row[], userRules: string | null = null, choices: CategoryChoices = DEFAULT_CHOICES): string {
  const txJson = batch.map((r) => ({
    id: r.id,
    date: r.date.toISOString().slice(0, 10),
    amount: Number(r.amount),
    description: r.name,
    merchant: r.merchantName,
    account: r.accountName,
    account_type: r.accountType,
    flagged_as_transfer: r.isTransfer,
  }));

  return `You are categorizing personal-finance transactions.

Sign convention: NEGATIVE amount = money OUT of the user (spending). POSITIVE amount = money IN (income, transfer-in, refund).

Account types: depository=checking/savings, credit=credit card, investment=brokerage/401k/HSA, loan=mortgage/student/auto.

For each transaction below, return one JSON object with:
  - "id": exact id string from input
  - "category": one of the categories listed below, spelled EXACTLY as shown
  - "subcategory": one of THAT category's subcategories listed below, spelled exactly, or null if none fits
  - "is_transfer": true ONLY if this is an internal movement (credit-card payment, transfer between user's own accounts, brokerage core-position pass-through, etc) — NOT real spending or real income. If unsure, copy the "flagged_as_transfer" value.
  - "is_recurring": true if you recognize this as a recurring/subscription pattern (Spotify, Netflix, Verizon, rent, gym, insurance auto-debit, recurring 401k contribution, etc.). False for one-off purchases.
  - "recurrence_cadence": if is_recurring, one of "monthly" | "weekly" | "biweekly" | "quarterly" | "annual" | "other"; else null.
  - "confidence": number 0..1

CATEGORIES (kind in brackets: spending = living expense, saving = money into savings/investments, income = money in, transfer = not counted, e.g. card payments and moves between the user's own accounts):
${choices.map((c) => `  ${JSON.stringify(c.name)} [${c.kind}]: ${c.subcategories.map((s) => JSON.stringify(s)).join(", ") || "(no subcategories)"}`).join("\n")}

Pick the category by what the money was for, then the closest subcategory. Use a "transfer"-kind category only for card payments and moves between the user's own accounts, and a "saving"-kind category for contributions to retirement, brokerage, 529, HSA or similar accounts (NOT transfer). If the list has an "Income" category, paychecks, dividends, refunds and Zelle FROM a person go there.

${userRules ? `USER CONTEXT & RULES (these override the general guidance when they apply):\n${userRules}\n\n` : ""}Respond with a JSON array of objects, ONE per input. No prose, no markdown fences, JSON only.

INPUT:
${JSON.stringify(txJson, null, 2)}
`;
}

export function parseVerdicts(raw: string, choices: CategoryChoices = DEFAULT_CHOICES): Verdict[] {
  // Strip possible markdown fences and any leading prose.
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  // Find first '[' and last ']'.
  const start = s.indexOf("[");
  const end = s.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) return [];
  try {
    const arr = JSON.parse(s.slice(start, end + 1));
    if (!Array.isArray(arr)) return [];
    const out: Verdict[] = [];
    for (const v of arr) {
      if (!v || typeof v !== "object") continue;
      const id = String(v.id ?? "");
      const cat = String(v.category ?? "");
      const checked = id ? checkChoice(choices, cat, v.subcategory == null ? null : String(v.subcategory)) : null;
      if (!checked) continue;
      out.push({
        id,
        category: checked.category,
        subcategory: checked.subcategory,
        is_transfer: v.is_transfer === true,
        is_recurring: v.is_recurring === true,
        recurrence_cadence: v.recurrence_cadence == null ? null : String(v.recurrence_cadence).slice(0, 16),
        confidence: typeof v.confidence === "number" ? v.confidence : 0.5,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Re-categorize EVERY transaction with the AI (wipes ai_classified_at first).
 *  Refused while AI categorization is off, since it would erase the placeholders. */
export async function recategorizeAll(
  userId: string,
  opts: { credentialId?: string; limit?: number; onProgress?: (report: CategorizeReport) => void | Promise<void> } = {},
): Promise<CategorizeReport> {
  if (!(await aiCategorizationEnabled(userId))) {
    throw new Error("AI categorization is off. Turn it on in Settings → Categories to recategorize with AI.");
  }
  await db
    .update(transactions)
    .set({ aiClassifiedAt: null, aiCategory: null, aiSubcategory: null, aiConfidence: null, autoCategorySource: null })
    .where(eq(transactions.userId, userId));

  const total: CategorizeReport = {
    scanned: 0,
    classified: 0,
    fromCache: 0,
    failedBatches: 0,
    flippedToTransfer: 0,
  };

  while (true) {
    const pass = await categorizeUncategorized(userId, {
      credentialId: opts.credentialId,
      limit: opts.limit ?? 1000,
    });
    if (pass.scanned === 0) break;

    total.scanned += pass.scanned;
    total.classified += pass.classified;
    total.fromCache += pass.fromCache;
    total.failedBatches += pass.failedBatches;
    total.flippedToTransfer += pass.flippedToTransfer;
    await opts.onProgress?.({ ...total });

    // Avoid retrying the same failing rows forever if the model/API cannot
    // produce usable output for the remaining batch.
    if (pass.classified === 0) break;
  }

  return total;
}
