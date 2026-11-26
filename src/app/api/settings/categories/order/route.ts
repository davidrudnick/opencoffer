import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { reorderCategories } from "@/lib/finance/taxonomy";
import { revalidateCategoryPaths } from "../revalidate";

const body = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) });

/** Save the order of categories, or of one category's subcategories. */
export async function PUT(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const result = await reorderCategories(session.user.id, parsed.data.ids);
  revalidateCategoryPaths();
  return NextResponse.json(result);
}
