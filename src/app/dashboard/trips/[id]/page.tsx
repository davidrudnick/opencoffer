import { auth } from "@/auth";
import { notFound, redirect } from "next/navigation";
import { AppBar } from "@/components/AppBar";
import { getTrip } from "@/lib/finance/trips";
import { TripDetailClient } from "./TripDetailClient";

export const dynamic = "force-dynamic";

export default async function TripPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const trip = await getTrip(session.user.id, id);
  if (!trip) notFound();
  return (
    <>
      <AppBar title={trip.name} subtitle="Trip" />
      <div className="p-4 pb-24 md:p-8 md:pb-8">
        <TripDetailClient key={`${trip.id}-${trip.count}-${trip.spend}`} trip={trip} />
      </div>
    </>
  );
}
