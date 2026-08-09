import { NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema";

const body = z.object({
  // ~350 tokens of rules benchmarked well; cap generously below prompt-bloat territory.
  rules: z.string().max(8000),
});

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const [row] = await db
    .select({ rules: users.categorizationRules })
    .from(users)
    .where(eq(users.id, session.user.id));
  return NextResponse.json({ rules: row?.rules ?? "" });
}

export async function PUT(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  const rules = parsed.data.rules.trim();
  await db
    .update(users)
    .set({ categorizationRules: rules.length > 0 ? rules : null })
    .where(eq(users.id, session.user.id));
  return NextResponse.json({ ok: true });
}
