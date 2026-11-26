import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { aiCategorizationEnabled, setAiCategorization } from "@/lib/finance/payees";
import { revalidateCategoryPaths } from "../revalidate";

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json({ aiCategorization: await aiCategorizationEnabled(session.user.id) });
}

const body = z.object({ aiCategorization: z.boolean() });

/** Turn AI categorization on or off. Off: payee defaults and manual categories only. */
export async function PUT(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  await setAiCategorization(session.user.id, parsed.data.aiCategorization);
  revalidateCategoryPaths();
  return NextResponse.json({ ok: true, aiCategorization: parsed.data.aiCategorization });
}
