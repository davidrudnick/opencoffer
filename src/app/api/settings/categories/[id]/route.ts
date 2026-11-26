import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { CATEGORY_KINDS, deleteCategory, mergeInto, renameCategory, setCategoryKind } from "@/lib/finance/taxonomy";
import { revalidateCategoryPaths } from "../revalidate";

const patchBody = z.union([
  z.object({ name: z.string().trim().min(1).max(64) }).strict(),
  z.object({ kind: z.enum(CATEGORY_KINDS) }).strict(),
  z
    .object({
      mergeInto: z.object({
        category: z.string().trim().min(1).max(64),
        subcategory: z.string().trim().min(1).max(64).nullable(),
      }),
    })
    .strict(),
]);

/** Rename, change kind, or merge into another category or subcategory. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = patchBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const body = parsed.data;
  const result =
    "name" in body
      ? await renameCategory(session.user.id, id, body.name)
      : "kind" in body
        ? await setCategoryKind(session.user.id, id, body.kind)
        : await mergeInto(session.user.id, id, body.mergeInto);
  if (!result.ok) return NextResponse.json(result, { status: 400 });
  revalidateCategoryPaths();
  return NextResponse.json(result);
}

/** Remove an unused category or subcategory. */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = await deleteCategory(session.user.id, id);
  if (!result.ok) return NextResponse.json(result, { status: 400 });
  revalidateCategoryPaths();
  return NextResponse.json(result);
}
