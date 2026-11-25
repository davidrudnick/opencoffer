import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import type { StaleInstitution } from "@/lib/finance/accountFreshness";
import { formatDate } from "@/lib/utils";

/**
 * Warns that one or more institutions have stopped updating, so anything
 * computed from their accounts (spending, cash flow, balances) is incomplete.
 * Renders nothing when everything is current.
 */
export function StaleDataNotice({
  institutions,
  linkToConnections = true,
}: {
  institutions: StaleInstitution[];
  linkToConnections?: boolean;
}) {
  if (institutions.length === 0) return null;
  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-2xl border border-outline-variant bg-surface-container px-4 py-3"
    >
      <AlertTriangle size={18} strokeWidth={2} className="mt-0.5 shrink-0 text-error" />
      <div className="min-w-0">
        <div className="body-m text-on-surface">
          {institutions.length === 1
            ? `${institutions[0].name} has stopped updating`
            : `${institutions.length} institutions have stopped updating`}
        </div>
        <ul className="body-s mt-1 space-y-0.5 text-on-surface-variant">
          {institutions.map((inst) => (
            <li key={inst.key}>
              {institutions.length > 1 && <span className="text-on-surface">{inst.name}: </span>}
              {inst.accounts.length} account{inst.accounts.length === 1 ? "" : "s"}, last updated{" "}
              {formatDate(inst.lastUpdated)} ({inst.daysStale} days ago)
            </li>
          ))}
        </ul>
        <div className="body-s mt-1 text-on-surface-variant">
          Spending, cash flow and balances are incomplete until the link is repaired at your
          SimpleFIN bridge.
          {linkToConnections && (
            <>
              {" "}
              <Link href="/settings/connections" className="underline">
                View connections
              </Link>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
