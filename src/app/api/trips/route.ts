import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { auth } from "@/auth";
import { createTrip, listTrips } from "@/lib/finance/trips";

const body = z.object({
  name: z.string().max(200),
  startDate: z.string().max(10).nullable().optional(),
  endDate: z.string().max(10).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

/** Every trip with its spending total and category breakdown. */
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json({ trips: await listTrips(session.user.id) });
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const r = await createTrip(session.user.id, parsed.data);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 });
  revalidatePath("/dashboard/trips");
  return NextResponse.json(r);
}
