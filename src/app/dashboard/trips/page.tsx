import { auth } from "@/auth";
import { redirect } from "next/navigation";
import { AppBar } from "@/components/AppBar";
import { listTrips } from "@/lib/finance/trips";
import { TripsClient } from "./TripsClient";

export const dynamic = "force-dynamic";

export default async function TripsPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const trips = await listTrips(session.user.id);
  return (
    <>
      <AppBar title="Trips" subtitle="Tag charges with a trip, in any category, and see what each trip cost" />
      <div className="p-4 pb-24 md:p-8 md:pb-8">
        <TripsClient initial={trips} />
      </div>
    </>
  );
}
