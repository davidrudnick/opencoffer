import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeRecurring, classifyCadence, findRecurringStreams, median } from "./recurring";

const d = (s: string) => new Date(`${s}T12:00:00Z`);

test("median handles odd and even lengths", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), 0);
});

test("classifyCadence buckets common billing intervals", () => {
  assert.equal(classifyCadence(7), "weekly");
  assert.equal(classifyCadence(14), "biweekly");
  assert.equal(classifyCadence(31), "monthly");
  assert.equal(classifyCadence(28), "monthly");
  assert.equal(classifyCadence(61), "bimonthly");
  assert.equal(classifyCadence(92), "quarterly");
  assert.equal(classifyCadence(365), "annual");
  assert.equal(classifyCadence(45), "irregular");
  assert.equal(classifyCadence(null), "irregular");
});

test("monthly subscription: next charge and active status", () => {
  const r = analyzeRecurring(
    [
      { date: d("2026-06-05"), amount: -15.49 },
      { date: d("2026-07-05"), amount: -15.49 },
      { date: d("2026-08-05"), amount: -15.49 },
      { date: d("2026-09-05"), amount: -15.49 },
    ],
    d("2026-09-20"),
  )!;
  assert.equal(r.cadence, "monthly");
  assert.equal(r.monthlyEquivalent, 15.49);
  assert.equal(r.nextExpected?.toISOString().slice(0, 10), "2026-10-05");
  assert.equal(r.active, true);
  assert.equal(r.priceChange, null);
});

test("lapsed subscription is inactive", () => {
  const r = analyzeRecurring(
    [
      { date: d("2026-01-05"), amount: -9.99 },
      { date: d("2026-02-05"), amount: -9.99 },
      { date: d("2026-03-05"), amount: -9.99 },
    ],
    d("2026-09-20"),
  )!;
  assert.equal(r.active, false);
});

test("annual charge normalises to a monthly equivalent", () => {
  const r = analyzeRecurring(
    [
      { date: d("2024-03-01"), amount: -120 },
      { date: d("2025-03-01"), amount: -120 },
    ],
    d("2025-06-01"),
  )!;
  assert.equal(r.cadence, "annual");
  assert.equal(r.monthlyEquivalent, 10);
  assert.equal(r.active, true);
});

test("weekly charges scale up to a monthly equivalent", () => {
  const r = analyzeRecurring(
    [
      { date: d("2026-09-01"), amount: -10 },
      { date: d("2026-09-08"), amount: -10 },
      { date: d("2026-09-15"), amount: -10 },
    ],
    d("2026-09-16"),
  )!;
  assert.equal(r.cadence, "weekly");
  assert.equal(r.monthlyEquivalent, 43.33);
});

test("detects a price increase on the latest charge", () => {
  const r = analyzeRecurring(
    [
      { date: d("2026-06-05"), amount: -15.49 },
      { date: d("2026-07-05"), amount: -15.49 },
      { date: d("2026-08-05"), amount: -15.49 },
      { date: d("2026-09-05"), amount: -17.99 },
    ],
    d("2026-09-10"),
  )!;
  assert.deepEqual(r.priceChange, { from: 15.49, to: 17.99, pct: 16.14 });
});

test("ignores small price noise", () => {
  const r = analyzeRecurring(
    [
      { date: d("2026-06-05"), amount: -52.1 },
      { date: d("2026-07-05"), amount: -51.8 },
      { date: d("2026-08-05"), amount: -52.4 },
    ],
    d("2026-08-10"),
  )!;
  assert.equal(r.priceChange, null);
});

const monthly = (start: number, amounts: number[]) =>
  amounts.map((amount, i) => ({
    date: new Date(Date.UTC(2026, start + i, 5, 12)),
    amount: -amount,
  }));

test("two visits a month apart are not a subscription", () => {
  const r = analyzeRecurring(
    [
      { date: d("2026-06-05"), amount: -19.99 },
      { date: d("2026-07-04"), amount: -17.04 },
    ],
    d("2026-07-10"),
  )!;
  assert.equal(r.cadence, "irregular");
  assert.equal(r.nextExpected, null);
});

test("three evenly spaced visits with different totals are not a subscription", () => {
  const r = analyzeRecurring(
    [
      { date: d("2026-03-02"), amount: -44.05 },
      { date: d("2026-05-01"), amount: -112.4 },
      { date: d("2026-07-01"), amount: -18.2 },
    ],
    d("2026-07-10"),
  )!;
  assert.equal(r.cadence, "irregular");
});

test("a store visited about weekly, but unevenly, is not weekly billing", () => {
  const days = ["01", "03", "10", "11", "18", "26", "27"];
  const r = analyzeRecurring(
    days.map((day, i) => ({ date: d(`2026-08-${day}`), amount: -(20 + i * 7) })),
    d("2026-08-28"),
  )!;
  assert.equal(r.cadence, "irregular");
});

test("a variable monthly bill keeps its cadence but never reports a price change", () => {
  const r = analyzeRecurring(monthly(3, [9.59, 12.1, 8.4, 15.75, 11.02, 19.3]), d("2026-09-10"))!;
  assert.equal(r.cadence, "monthly");
  assert.equal(r.priceChange, null);
});

test("one skipped month does not break a monthly cadence", () => {
  const charges = monthly(0, [30, 30, 30, 30, 30, 30]).filter((_, i) => i !== 3);
  const r = analyzeRecurring(charges, d("2026-06-10"))!;
  assert.equal(r.cadence, "monthly");
});

test("a price increase is reported once, not again the following period", () => {
  const r = analyzeRecurring(monthly(3, [15.49, 15.49, 15.49, 17.99, 17.99]), d("2026-08-10"))!;
  assert.equal(r.cadence, "monthly");
  assert.equal(r.priceChange, null);
});

test("every-other-month billing normalises to half per month", () => {
  const r = analyzeRecurring(
    [
      { date: d("2026-01-10"), amount: -90 },
      { date: d("2026-03-11"), amount: -90 },
      { date: d("2026-05-10"), amount: -90 },
      { date: d("2026-07-10"), amount: -90 },
    ],
    d("2026-07-20"),
  )!;
  assert.equal(r.cadence, "bimonthly");
  assert.equal(r.monthlyEquivalent, 45);
});

test("findRecurringStreams: a plain subscription is one stream for the whole merchant", () => {
  const streams = findRecurringStreams(monthly(3, [15.49, 15.49, 15.49, 15.49]), d("2026-07-10"));
  assert.equal(streams.length, 1);
  assert.equal(streams[0].amount, null);
});

test("findRecurringStreams: a store you just shop at yields nothing", () => {
  const days = ["01", "03", "10", "11", "18", "26", "27"];
  const charges = days.map((day, i) => ({ date: d(`2026-08-${day}`), amount: -(20 + i * 7) }));
  assert.deepEqual(findRecurringStreams(charges, d("2026-08-28")), []);
});

test("findRecurringStreams: separates fixed-price subscriptions billed under one merchant", () => {
  const charges = [
    ...monthly(3, [9.99, 9.99, 9.99, 9.99, 9.99]),
    ...monthly(3, [13.25, 13.25, 13.25, 13.25]).map((c) => ({
      ...c,
      date: new Date(c.date.getTime() + 12 * 86_400_000),
    })),
    { date: d("2026-04-21"), amount: -2.99 },
    { date: d("2026-06-02"), amount: -0.99 },
    { date: d("2026-07-28"), amount: -4.99 },
  ];
  const streams = findRecurringStreams(charges, d("2026-08-20"));
  assert.deepEqual(streams.map((s) => s.amount), [13.25, 9.99]);
  assert.ok(streams.every((s) => s.analysis.cadence === "monthly"));
});
