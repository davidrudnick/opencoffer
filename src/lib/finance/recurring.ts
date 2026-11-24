/**
 * Recurring-charge analysis.
 *
 * Pure functions over a merchant's charge history — no DB access — so the
 * Recurring page, the chat tool, and the price-increase alert all agree on
 * what "monthly", "next charge", and "price went up" mean.
 */

export type Cadence =
  | "weekly"
  | "biweekly"
  | "monthly"
  | "bimonthly"
  | "quarterly"
  | "annual"
  | "irregular";

export type Charge = { date: Date; amount: number };

export type RecurringAnalysis = {
  cadence: Cadence;
  /** Median days between consecutive charges; null with fewer than 2 charges. */
  intervalDays: number | null;
  /** Median charge amount (absolute). */
  typicalAmount: number;
  /** Most recent charge amount (absolute). */
  lastAmount: number;
  /** typicalAmount normalised to a per-month cost using the detected cadence. */
  monthlyEquivalent: number;
  lastDate: Date;
  /** lastDate + cadence period; null when the cadence is irregular. */
  nextExpected: Date | null;
  /** False once a charge is overdue by more than half a period (likely cancelled). */
  active: boolean;
  /**
   * Set when the latest charge broke from a settled price: the charges before it
   * agreed with each other, and this one differs by ≥ 5% and ≥ $1. Bills whose
   * amount moves every period (utilities, usage-based services) never qualify.
   */
  priceChange: { from: number; to: number; pct: number } | null;
};

const DAY = 86_400_000;

const CADENCES: Array<{ cadence: Exclude<Cadence, "irregular">; days: number; tolerance: number }> = [
  { cadence: "weekly", days: 7, tolerance: 2 },
  { cadence: "biweekly", days: 14, tolerance: 3 },
  { cadence: "monthly", days: 30.44, tolerance: 6 },
  { cadence: "bimonthly", days: 60.88, tolerance: 10 },
  { cadence: "quarterly", days: 91.3, tolerance: 15 },
  { cadence: "annual", days: 365.25, tolerance: 30 },
];

const MONTHS_PER_PERIOD: Record<Exclude<Cadence, "irregular">, number> = {
  weekly: 12 / 52,
  biweekly: 12 / 26,
  monthly: 1,
  bimonthly: 2,
  quarterly: 3,
  annual: 12,
};

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function classifyCadence(intervalDays: number | null): Cadence {
  if (intervalDays == null) return "irregular";
  for (const c of CADENCES) {
    if (Math.abs(intervalDays - c.days) <= c.tolerance) return c.cadence;
  }
  return "irregular";
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

function within(a: number, b: number, fraction: number) {
  return Math.abs(a - b) <= Math.max(b * fraction, 0.01);
}

/** Share of gaps that must sit inside the cadence's tolerance. */
const MIN_GAP_FIT = 0.7;
/** Charges needed before spacing alone is believed. */
const MIN_CHARGES = 4;
/** With fewer charges than that, the amounts must also agree this closely. */
const SMALL_SAMPLE_AMOUNT_SPREAD = 0.1;
/** How many preceding charges must agree for a price to count as settled. */
const SETTLED_RUN = 3;
/** Two charges this close are the same price. */
const PRICE_NOISE = 0.02;

/**
 * A median gap near 30 days is not enough to call something monthly: two
 * restaurant visits a month apart have one, and so does a grocery store you
 * happen to visit about weekly. Downgrade to "irregular" unless the spacing is
 * consistent and there is enough history to trust it.
 *
 *   - most gaps (≥ 70%) must fall inside the cadence's tolerance, so one
 *     skipped or late charge is forgiven but scattered visits are not;
 *   - 4+ charges are believed on spacing alone, which keeps variable bills
 *     (utilities, usage-based services);
 *   - 3 charges need perfect spacing and near-identical amounts;
 *   - annual charges can only ever show twice in the lookback, so two are
 *     accepted when the amounts are near-identical.
 */
function hasCadenceEvidence(
  cadence: Cadence,
  gaps: number[],
  amounts: number[],
  typicalAmount: number,
): Cadence {
  if (cadence === "irregular") return cadence;
  const spec = CADENCES.find((c) => c.cadence === cadence)!;
  const fit = gaps.filter((g) => Math.abs(g - spec.days) <= spec.tolerance).length / gaps.length;
  const charges = gaps.length + 1;
  const sameAmount = amounts.every((a) => within(a, typicalAmount, SMALL_SAMPLE_AMOUNT_SPREAD));

  if (cadence === "annual") return charges >= 2 && sameAmount ? cadence : "irregular";
  if (charges >= MIN_CHARGES) return fit >= MIN_GAP_FIT ? cadence : "irregular";
  if (charges === 3) return fit === 1 && sameAmount ? cadence : "irregular";
  return "irregular";
}

export function analyzeRecurring(charges: Charge[], now = new Date()): RecurringAnalysis | null {
  if (charges.length === 0) return null;
  const sorted = [...charges].sort((a, b) => a.date.getTime() - b.date.getTime());
  const amounts = sorted.map((c) => Math.abs(c.amount));

  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const gap = (sorted[i].date.getTime() - sorted[i - 1].date.getTime()) / DAY;
    // Same-day duplicates (split charges, refunds re-billed) aren't a cadence signal.
    if (gap >= 1) gaps.push(gap);
  }
  const intervalDays = gaps.length ? round2(median(gaps)) : null;
  const typicalAmount = round2(median(amounts));
  const cadence = hasCadenceEvidence(classifyCadence(intervalDays), gaps, amounts, typicalAmount);

  const last = sorted[sorted.length - 1];
  const lastAmount = round2(Math.abs(last.amount));

  let monthlyEquivalent: number;
  let nextExpected: Date | null = null;
  let active: boolean;
  if (cadence === "irregular") {
    // Fall back to spreading total spend over the observed span.
    const spanMonths = Math.max(
      1,
      (last.date.getTime() - sorted[0].date.getTime()) / (30.44 * DAY),
    );
    monthlyEquivalent = round2(amounts.reduce((s, a) => s + a, 0) / spanMonths);
    active = now.getTime() - last.date.getTime() <= 45 * DAY;
  } else {
    const period = CADENCES.find((c) => c.cadence === cadence)!.days;
    monthlyEquivalent = round2(typicalAmount / MONTHS_PER_PERIOD[cadence]);
    nextExpected = new Date(last.date.getTime() + Math.round(period) * DAY);
    active = now.getTime() - nextExpected.getTime() <= (period / 2) * DAY;
  }

  let priceChange: RecurringAnalysis["priceChange"] = null;
  if (cadence !== "irregular" && amounts.length >= 3) {
    // Compare against the charge just before, and only when the run leading up
    // to it was settled. Comparing against a long-run median instead keeps
    // re-reporting the same increase every period until the median catches up,
    // and reports a "change" every month for bills that are never the same twice.
    const prior = amounts.slice(0, -1);
    const prev = round2(prior[prior.length - 1]);
    const settled = prior.slice(-SETTLED_RUN).every((a) => within(a, prev, PRICE_NOISE));
    const delta = lastAmount - prev;
    if (settled && prev > 0 && Math.abs(delta) >= 1 && Math.abs(delta) / prev >= 0.05) {
      priceChange = { from: prev, to: lastAmount, pct: round2((delta / prev) * 100) };
    }
  }

  return {
    cadence,
    intervalDays,
    typicalAmount,
    lastAmount,
    monthlyEquivalent,
    lastDate: last.date,
    nextExpected,
    active,
    priceChange,
  };
}

export type RecurringStream = {
  /** Set when this is one fixed-price charge among a merchant's mixed activity. */
  amount: number | null;
  charges: Charge[];
  analysis: RecurringAnalysis;
};

/** Fixed-price streams need this many charges; exact-amount matches are easy to get by chance. */
const MIN_STREAM_CHARGES = 4;

/**
 * Finds the recurring charges within one merchant's history.
 *
 * Usually that is the merchant as a whole. But some merchants bill several
 * things under one name — app-store subscriptions, two insurance policies with
 * one carrier, a membership fee among ordinary purchases. Taken together those
 * look irregular, so when the whole history has no cadence, charges are grouped
 * by exact amount and each group is checked on its own.
 *
 * Returns an empty array when nothing about the merchant recurs.
 */
export function findRecurringStreams(charges: Charge[], now = new Date()): RecurringStream[] {
  const whole = analyzeRecurring(charges, now);
  if (!whole) return [];
  if (whole.cadence !== "irregular") return [{ amount: null, charges, analysis: whole }];

  const byAmount = new Map<number, Charge[]>();
  for (const c of charges) {
    const cents = Math.round(Math.abs(c.amount) * 100);
    const group = byAmount.get(cents);
    if (group) group.push(c);
    else byAmount.set(cents, [c]);
  }

  const streams: RecurringStream[] = [];
  for (const [cents, group] of byAmount) {
    if (group.length < MIN_STREAM_CHARGES) continue;
    const analysis = analyzeRecurring(group, now);
    if (analysis && analysis.cadence !== "irregular") {
      streams.push({ amount: cents / 100, charges: group, analysis });
    }
  }
  return streams.sort((a, b) => b.analysis.monthlyEquivalent - a.analysis.monthlyEquivalent);
}
