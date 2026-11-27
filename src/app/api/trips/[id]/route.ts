import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { auth } from "@/auth";
import { deleteTrip, getTrip, updateTrip } from "@/lib/finance/trips";

const patch = z.object({
  name: z.string().max(200).optional(),
  startDate: z.string().max(10).nullable().optional(),
  endDate: z.string().max(10).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

function revalidate(id: string) {
  revalidatePath("/dashboard/trips");
  revalidatePath(`/dashboard/trips/${id}`);
  revalidatePath("/dashboard/transactions");
}

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const trip = await getTrip(session.user.id, id);
  if (!trip) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(trip);
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = patch.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const r = await updateTrip(session.user.id, id, parsed.data);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 });
  revalidate(id);
  return NextResponse.json(r);
}

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const r = await deleteTrip(session.user.id, id);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 404 });
  revalidate(id);
  return NextResponse.json(r);
}
