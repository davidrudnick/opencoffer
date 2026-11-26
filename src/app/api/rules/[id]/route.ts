import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/lib/db/client";
import { categoryRules } from "@/lib/db/schema";
import { getTaxonomy, resolveCategory } from "@/lib/finance/taxonomy";
import { applyCategoryRules } from "@/lib/finance/rules";

const patch = z.object({
  enabled: z.boolean().optional(),
  field: z.enum(["merchant", "name"]).optional(),
  matchType: z.enum(["contains", "equals"]).optional(),
  pattern: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  subcategory: z.string().trim().max(64).nullable().optional(),
  applyRetroactively: z.boolean().optional(),
});

function serializeRule(row: typeof categoryRules.$inferSelect) {
  return {
    id: row.id,
    field: row.field,
    matchType: row.matchType,
    pattern: row.pattern,
    category: row.category,
    subcategory: row.subcategory,
    enabled: row.enabled,
    appliedCount: row.appliedCount,
    createdAt: row.createdAt.toISOString(),
  };
}

function revalidateFinancePaths() {
  revalidatePath("/dashboard");
  revalidatePath("/dashboard/charts");
  revalidatePath("/dashboard/transactions");
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = patch.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });

  const { applyRetroactively, ...values } = parsed.data;
  if (values.category !== undefined || values.subcategory !== undefined) {
    const [existing] = await db
      .select({ category: categoryRules.category, subcategory: categoryRules.subcategory })
      .from(categoryRules)
      .where(and(eq(categoryRules.userId, session.user.id), eq(categoryRules.id, id)));
    if (!existing) return NextResponse.json({ error: "not found" }, { status: 404 });
    // A new category without a subcategory clears the old subcategory, which belonged to the old category.
    const cat = values.category ?? existing.category;
    const sub = values.subcategory !== undefined ? values.subcategory : values.category ? null : existing.subcategory;
    const resolved = resolveCategory(await getTaxonomy(session.user.id), cat, sub);
    if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: 400 });
    values.category = resolved.category;
    values.subcategory = resolved.subcategory;
  }
  const [row] = await db
    .update(categoryRules)
    .set(values)
    .where(and(eq(categoryRules.userId, session.user.id), eq(categoryRules.id, id)))
    .returning();
  if (!row) return NextResponse.json({ error: "not found" }, { status: 404 });

  const result = applyRetroactively ? await applyCategoryRules(session.user.id, { ruleId: row.id }) : { affected: 0 };
  if (result.affected > 0) revalidateFinancePaths();
  const [fresh] = await db
    .select()
    .from(categoryRules)
    .where(and(eq(categoryRules.userId, session.user.id), eq(categoryRules.id, id)))
    .limit(1);

  return NextResponse.json({ rule: serializeRule(fresh ?? row), affected: result.affected });
}

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  await db
    .delete(categoryRules)
    .where(and(eq(categoryRules.userId, session.user.id), eq(categoryRules.id, id)));
  return NextResponse.json({ ok: true });
}
