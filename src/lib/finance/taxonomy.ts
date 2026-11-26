/**
 * The household's two-level category list: categories and their subcategories.
 *
 * One list drives everything: the AI categorizer picks from it, rules and
 * budgets point at it, and every spending/saving/income total asks it how a
 * category counts. A category's `kind` decides that, so renaming a category
 * never silently changes what counts as spending:
 *
 *   spending  living expenses, including taxes
 *   saving    money moved into wealth (retirement, brokerage, 529s, ...)
 *   income    money coming in
 *   transfer  not counted: card payments, moves between your own accounts
 *
 * Transactions store category and subcategory as names. The list lives in the
 * `categories` table per household and is seeded from DEFAULT_TAXONOMY the
 * first time it is read. Names from the older flat list (LEGACY_CATEGORY_MAP)
 * still classify correctly until data is moved to the new list.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  alertRules,
  budgets,
  categories,
  categoryRules,
  transactions,
  users,
} from "@/lib/db/schema";
import { householdUserIds } from "@/lib/household";

export {
  CATEGORY_KINDS,
  KIND_LABELS,
  DEFAULT_TAXONOMY,
  LEGACY_CATEGORY_MAP,
  fallbackKind,
  fallbackKindPairs,
} from "@/lib/finance/categoryDefaults";
export type { CategoryKind, DefaultCategory } from "@/lib/finance/categoryDefaults";
import { CATEGORY_KINDS, DEFAULT_TAXONOMY, KIND_LABELS, type CategoryKind } from "@/lib/finance/categoryDefaults";

/* ------------------------------------------------------------------------- */
/* Reading                                                                    */
/* ------------------------------------------------------------------------- */

export type TaxonomySub = { id: string; name: string; sortOrder: number };
export type TaxonomyNode = { id: string; name: string; kind: CategoryKind; sortOrder: number; subcategories: TaxonomySub[] };

/** The household's id, or the user's own id when they aren't in a household. */
export async function categoryScopeId(userId: string): Promise<string> {
  const [u] = await db.select({ householdId: users.householdId }).from(users).where(eq(users.id, userId)).limit(1);
  return u?.householdId ?? userId;
}

/** Seed the default list for a scope that has none yet. Safe to call repeatedly. */
export async function ensureTaxonomy(scopeId: string): Promise<void> {
  const [existing] = await db.select({ id: categories.id }).from(categories).where(eq(categories.scopeId, scopeId)).limit(1);
  if (existing) return;
  await db.transaction(async (tx) => {
    for (const [i, c] of DEFAULT_TAXONOMY.entries()) {
      const [top] = await tx
        .insert(categories)
        .values({ scopeId, name: c.name, kind: c.kind, sortOrder: i })
        .onConflictDoNothing()
        .returning({ id: categories.id });
      if (!top) continue; // another request seeded it first
      if (c.subcategories.length) {
        await tx.insert(categories).values(
          c.subcategories.map((s, j) => ({ scopeId, parentId: top.id, name: s, kind: c.kind, sortOrder: j })),
        );
      }
    }
  });
}

export async function getTaxonomy(userId: string): Promise<TaxonomyNode[]> {
  const scopeId = await categoryScopeId(userId);
  await ensureTaxonomy(scopeId);
  const rows = await db
    .select()
    .from(categories)
    .where(eq(categories.scopeId, scopeId))
    .orderBy(asc(categories.sortOrder), asc(categories.name));
  const tops = rows.filter((r) => !r.parentId);
  return tops.map((t) => ({
    id: t.id,
    name: t.name,
    kind: (CATEGORY_KINDS as readonly string[]).includes(t.kind) ? (t.kind as CategoryKind) : "spending",
    sortOrder: t.sortOrder,
    subcategories: rows
      .filter((r) => r.parentId === t.id)
      .map((r) => ({ id: r.id, name: r.name, sortOrder: r.sortOrder })),
  }));
}

export type Resolved = { ok: true; category: string; subcategory: string | null } | { ok: false; error: string };

/**
 * Match a category (and optional subcategory) against the list, case-insensitively,
 * and return the stored spelling. Unknown names are an error that lists the choices.
 */
export function resolveCategory(tree: TaxonomyNode[], category: string, subcategory?: string | null): Resolved {
  const c = tree.find((n) => n.name.toLowerCase() === category.trim().toLowerCase());
  if (!c) {
    return { ok: false, error: `Unknown category "${category}". Categories: ${tree.map((n) => n.name).join(", ")}.` };
  }
  if (subcategory == null || subcategory.trim() === "") return { ok: true, category: c.name, subcategory: null };
  const s = c.subcategories.find((x) => x.name.toLowerCase() === subcategory.trim().toLowerCase());
  if (!s) {
    return {
      ok: false,
      error: `"${subcategory}" is not a subcategory of ${c.name}. Its subcategories: ${c.subcategories.map((x) => x.name).join(", ") || "none"}.`,
    };
  }
  return { ok: true, category: c.name, subcategory: s.name };
}

/** Transaction counts per (category, subcategory) for the household, by effective values. */
export async function categoryUsage(userId: string): Promise<Array<{ category: string; subcategory: string | null; count: number }>> {
  const ids = await householdUserIds(userId);
  const rows = await db
    .select({
      category: sql<string>`coalesce(${transactions.overrideCategory}, ${transactions.aiCategory}, ${transactions.category}, 'Uncategorized')`,
      subcategory: sql<string | null>`case when ${transactions.overrideCategory} is not null then ${transactions.overrideSubcategory} else coalesce(${transactions.aiSubcategory}, ${transactions.subcategory}) end`,
      count: sql<number>`count(*)::int`,
    })
    .from(transactions)
    .where(inArray(transactions.userId, ids))
    .groupBy(sql`1`, sql`2`);
  return rows;
}

/**
 * A manual category decides whether a transaction is a transfer: categories of
 * kind "transfer" (Not counted) are, everything else is not. The bank feed's own
 * transfer guess is overridden, so a payee you file as Insurance is never left
 * out of totals because the feed once guessed "transfer". Run after any change
 * to manual categories or to a category's kind.
 */
export async function syncTransferFlags(userId: string): Promise<number> {
  const scopeId = await categoryScopeId(userId);
  const ids = await householdUserIds(userId);
  await ensureTaxonomy(scopeId);
  const res = await db.execute(sql`
    update transactions t set override_is_transfer = (c.kind = 'transfer')
    from categories c
    where t.user_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
      and t.override_category is not null
      and c.scope_id = ${scopeId} and c.parent_id is null and c.name = t.override_category
      and coalesce(t.override_is_transfer, t.is_transfer, false) is distinct from (c.kind = 'transfer')
  `);
  return res.rowCount ?? 0;
}

/* ------------------------------------------------------------------------- */
/* Editing                                                                    */
/* ------------------------------------------------------------------------- */

export type EditResult = { ok: true; message: string; updatedTransactions?: number } | { ok: false; error: string };

async function scopeAndTree(userId: string) {
  const scopeId = await categoryScopeId(userId);
  const tree = await getTaxonomy(userId);
  const ids = await householdUserIds(userId);
  return { scopeId, tree, ids };
}

function findNode(tree: TaxonomyNode[], id: string) {
  for (const c of tree) {
    if (c.id === id) return { category: c, sub: null as TaxonomySub | null };
    const s = c.subcategories.find((x) => x.id === id);
    if (s) return { category: c, sub: s };
  }
  return null;
}

const cleanName = (s: string) => s.trim().replace(/\s+/g, " ");

export async function addCategory(
  userId: string,
  input: { name: string; kind?: CategoryKind; parent?: string | null },
): Promise<EditResult> {
  const { scopeId, tree } = await scopeAndTree(userId);
  const name = cleanName(input.name);
  if (!name || name.length > 64) return { ok: false, error: "A name needs 1 to 64 characters." };
  if (input.parent) {
    const parent = tree.find((c) => c.id === input.parent || c.name.toLowerCase() === input.parent!.toLowerCase());
    if (!parent) return { ok: false, error: `Unknown category "${input.parent}".` };
    if (parent.subcategories.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `${parent.name} already has "${name}".` };
    }
    await db.insert(categories).values({
      scopeId, parentId: parent.id, name, kind: parent.kind,
      sortOrder: Math.max(-1, ...parent.subcategories.map((s) => s.sortOrder)) + 1,
    });
    return { ok: true, message: `Added ${parent.name} › ${name}.` };
  }
  if (tree.some((c) => c.name.toLowerCase() === name.toLowerCase())) return { ok: false, error: `"${name}" already exists.` };
  await db.insert(categories).values({
    scopeId, name, kind: input.kind ?? "spending",
    sortOrder: Math.max(-1, ...tree.map((c) => c.sortOrder)) + 1,
  });
  return { ok: true, message: `Added ${name}.` };
}

/**
 * Point every stored use of one category/subcategory at another: transactions
 * (override, AI and raw values), rules, budgets and alert rules. With `to.sub`
 * undefined a whole category moves and keeps its subcategory names.
 */
async function remap(
  ids: string[],
  from: { cat: string; sub: string | null },
  to: { cat: string; sub: string | null | undefined },
): Promise<number> {
  let changed = 0;
  await db.transaction(async (tx) => {
    const inHousehold = inArray(transactions.userId, ids);
    if (from.sub === null) {
      const keepSub = to.sub === undefined;
      const r1 = await tx.update(transactions)
        .set(keepSub ? { overrideCategory: to.cat } : { overrideCategory: to.cat, overrideSubcategory: to.sub ?? null })
        .where(and(inHousehold, eq(transactions.overrideCategory, from.cat))).returning({ id: transactions.id });
      const r2 = await tx.update(transactions)
        .set(keepSub ? { aiCategory: to.cat } : { aiCategory: to.cat, aiSubcategory: to.sub ?? null })
        .where(and(inHousehold, eq(transactions.aiCategory, from.cat))).returning({ id: transactions.id });
      const r3 = await tx.update(transactions)
        .set(keepSub ? { category: to.cat } : { category: to.cat, subcategory: to.sub ?? null })
        .where(and(inHousehold, eq(transactions.category, from.cat))).returning({ id: transactions.id });
      changed = new Set([...r1, ...r2, ...r3].map((r) => r.id)).size;
      await tx.update(categoryRules)
        .set(keepSub ? { category: to.cat } : { category: to.cat, subcategory: to.sub ?? null })
        .where(and(inArray(categoryRules.userId, ids), eq(categoryRules.category, from.cat)));
      await tx.update(budgets).set({ category: to.cat })
        .where(and(inArray(budgets.userId, ids), eq(budgets.category, from.cat)));
      await tx.update(alertRules).set({ category: to.cat })
        .where(and(inArray(alertRules.userId, ids), eq(alertRules.category, from.cat)));
    } else {
      const sub = to.sub ?? null;
      const r1 = await tx.update(transactions).set({ overrideCategory: to.cat, overrideSubcategory: sub })
        .where(and(inHousehold, eq(transactions.overrideCategory, from.cat), eq(transactions.overrideSubcategory, from.sub)))
        .returning({ id: transactions.id });
      const r2 = await tx.update(transactions).set({ aiCategory: to.cat, aiSubcategory: sub })
        .where(and(inHousehold, eq(transactions.aiCategory, from.cat), eq(transactions.aiSubcategory, from.sub)))
        .returning({ id: transactions.id });
      changed = new Set([...r1, ...r2].map((r) => r.id)).size;
      await tx.update(categoryRules).set({ category: to.cat, subcategory: sub })
        .where(and(inArray(categoryRules.userId, ids), eq(categoryRules.category, from.cat), eq(categoryRules.subcategory, from.sub)));
    }
  });
  return changed;
}

/** Rename a category or subcategory. Renaming onto an existing name merges the two. */
export async function renameCategory(userId: string, id: string, newName: string): Promise<EditResult> {
  const { tree, ids } = await scopeAndTree(userId);
  const found = findNode(tree, id);
  if (!found) return { ok: false, error: "That category no longer exists." };
  const name = cleanName(newName);
  if (!name || name.length > 64) return { ok: false, error: "A name needs 1 to 64 characters." };
  if (!found.sub) {
    if (name === found.category.name) return { ok: true, message: "No change." };
    const target = tree.find((c) => c.id !== id && c.name.toLowerCase() === name.toLowerCase());
    if (target) return mergeInto(userId, id, { category: target.name, subcategory: null });
    const n = await remap(ids, { cat: found.category.name, sub: null }, { cat: name, sub: undefined });
    await db.update(categories).set({ name, updatedAt: new Date() }).where(eq(categories.id, id));
    await syncTransferFlags(userId);
    return { ok: true, message: `Renamed ${found.category.name} to ${name}.`, updatedTransactions: n };
  }
  if (name === found.sub.name) return { ok: true, message: "No change." };
  const sibling = found.category.subcategories.find((s) => s.id !== id && s.name.toLowerCase() === name.toLowerCase());
  if (sibling) return mergeInto(userId, id, { category: found.category.name, subcategory: sibling.name });
  const n = await remap(ids, { cat: found.category.name, sub: found.sub.name }, { cat: found.category.name, sub: name });
  await db.update(categories).set({ name, updatedAt: new Date() }).where(eq(categories.id, id));
  return { ok: true, message: `Renamed ${found.category.name} › ${found.sub.name} to ${name}.`, updatedTransactions: n };
}

export async function setCategoryKind(userId: string, id: string, kind: CategoryKind): Promise<EditResult> {
  const { scopeId, tree } = await scopeAndTree(userId);
  const c = tree.find((n) => n.id === id);
  if (!c) return { ok: false, error: "Only a top-level category has a kind." };
  await db.update(categories).set({ kind, updatedAt: new Date() })
    .where(and(eq(categories.scopeId, scopeId), sql`(${categories.id} = ${id} or ${categories.parentId} = ${id})`));
  await syncTransferFlags(userId);
  return { ok: true, message: `${c.name} now counts as ${KIND_LABELS[kind].toLowerCase()}.` };
}

/** Put categories (or one category's subcategories) in the given order. */
export async function reorderCategories(userId: string, orderedIds: string[]): Promise<EditResult> {
  const { scopeId } = await scopeAndTree(userId);
  await db.transaction(async (tx) => {
    for (const [i, id] of orderedIds.entries()) {
      await tx.update(categories).set({ sortOrder: i }).where(and(eq(categories.id, id), eq(categories.scopeId, scopeId)));
    }
  });
  return { ok: true, message: "Order saved." };
}

/**
 * Move every use of a category or subcategory to another place, then delete it.
 * A category's subcategories go with it: they land on the target category with
 * no subcategory, unless the target is a subcategory.
 */
export async function mergeInto(
  userId: string,
  id: string,
  target: { category: string; subcategory: string | null },
): Promise<EditResult> {
  const { tree, ids } = await scopeAndTree(userId);
  const found = findNode(tree, id);
  if (!found) return { ok: false, error: "That category no longer exists." };
  const to = resolveCategory(tree, target.category, target.subcategory);
  if (!to.ok) return to;
  const fromLabel = found.sub ? `${found.category.name} › ${found.sub.name}` : found.category.name;
  const toLabel = to.subcategory ? `${to.category} › ${to.subcategory}` : to.category;
  if (found.sub && to.category === found.category.name && to.subcategory === found.sub.name) {
    return { ok: false, error: "A category can't merge into itself." };
  }
  if (!found.sub && to.category === found.category.name) return { ok: false, error: "A category can't merge into itself." };
  let n = 0;
  if (found.sub) {
    n = await remap(ids, { cat: found.category.name, sub: found.sub.name }, { cat: to.category, sub: to.subcategory });
  } else {
    for (const s of found.category.subcategories) {
      n += await remap(ids, { cat: found.category.name, sub: s.name }, { cat: to.category, sub: to.subcategory });
    }
    n += await remap(ids, { cat: found.category.name, sub: null }, { cat: to.category, sub: to.subcategory });
  }
  await db.delete(categories).where(eq(categories.id, id));
  await syncTransferFlags(userId);
  return { ok: true, message: `Moved ${fromLabel} into ${toLabel} and removed it.`, updatedTransactions: n };
}

/**
 * Move every use of a category name that isn't on the list (left over from an
 * older list or the bank's own categories) to a category or subcategory.
 */
export async function reassignUnlisted(
  userId: string,
  name: string,
  target: { category: string; subcategory: string | null },
): Promise<EditResult> {
  const { tree, ids } = await scopeAndTree(userId);
  if (tree.some((c) => c.name === name)) return { ok: false, error: `"${name}" is on the list; merge it instead.` };
  const to = resolveCategory(tree, target.category, target.subcategory);
  if (!to.ok) return to;
  const n = await remap(ids, { cat: name, sub: null }, { cat: to.category, sub: to.subcategory });
  await syncTransferFlags(userId);
  return { ok: true, message: `Moved "${name}" to ${to.subcategory ? `${to.category} › ${to.subcategory}` : to.category}.`, updatedTransactions: n };
}

/** Delete an unused category or subcategory. One in use must be merged instead. */
export async function deleteCategory(userId: string, id: string): Promise<EditResult> {
  const { tree } = await scopeAndTree(userId);
  const found = findNode(tree, id);
  if (!found) return { ok: false, error: "That category no longer exists." };
  const usage = await categoryUsage(userId);
  const used = usage.filter((u) =>
    found.sub ? u.category === found.category.name && u.subcategory === found.sub.name : u.category === found.category.name,
  ).reduce((s, u) => s + u.count, 0);
  if (used > 0) {
    return { ok: false, error: `${used} transactions use it. Pick where they should go and merge it instead.` };
  }
  await db.delete(categories).where(eq(categories.id, id));
  return { ok: true, message: `Removed ${found.sub ? `${found.category.name} › ${found.sub.name}` : found.category.name}.` };
}
