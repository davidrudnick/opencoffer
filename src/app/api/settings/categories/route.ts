import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { addCategory, categoryUsage, CATEGORY_KINDS, getTaxonomy, reassignUnlisted } from "@/lib/finance/taxonomy";
import { revalidateCategoryPaths } from "./revalidate";

/** The household's category list with how many transactions use each entry. */
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const [tree, usage] = await Promise.all([getTaxonomy(session.user.id), categoryUsage(session.user.id)]);
  return NextResponse.json({ tree, usage });
}

const addBody = z.object({
  name: z.string().trim().min(1).max(64),
  kind: z.enum(CATEGORY_KINDS).optional(),
  parent: z.string().trim().min(1).max(64).nullable().optional(),
});

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = addBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const result = await addCategory(session.user.id, parsed.data);
  if (!result.ok) return NextResponse.json(result, { status: 400 });
  revalidateCategoryPaths();
  return NextResponse.json(result);
}

const moveBody = z.object({
  name: z.string().min(1).max(200),
  category: z.string().trim().min(1).max(64),
  subcategory: z.string().trim().min(1).max(64).nullable(),
});

/** Move transactions that use a name not on the list to a listed category. */
export async function PUT(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = moveBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const { name, ...target } = parsed.data;
  const result = await reassignUnlisted(session.user.id, name, target);
  if (!result.ok) return NextResponse.json(result, { status: 400 });
  revalidateCategoryPaths();
  return NextResponse.json(result);
}
