"use client";

import { type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  BUCKETS,
  type Assignment,
  type BalanceReading,
  type Plan,
  type PlanSpend,
  categorise,
  cashFromReadings,
  normalisePlan,
  planDays,
  planSpends,
  awayDays,
  setAsideFor,
  setAsideStatus,
  DAILY_BUCKETS,
  txnOverrideKey,
  type ColumnMapping,
  type Debt,
  type Period,
  type PeriodSummary,
  type Profile,
  type Txn,
  bucketLabel,
  debtLogged,
  debtPayoff,
  billDebtLeft,
  debtRemaining,
  debtsForPeriod,
  topUpFor,
  logDebt,
  freshness,
  fromMappedCsv,
  importCsv,
  mergeTxns,
  normaliseDescription,
  normaliseProfile,
  parseAmount,
  parseDate,
  periodFor,
  periodProgress,
  planFor,
  project,
  recentPace,
  savingsGoals,
  summarise,
  topMerchants,
  tracked,
  type Recurring,
  suggestRecurring,
  toAssignment,
  upcomingCharges,
  payDates,
  payPeriodFor,
  shiftPayPeriod,
  CARD_LABELS,
  CARD_DEFAULTS,
  type CashAnchors,
  cashPosition,
} from "@/lib/finance";
import { passphraseProblem, suggestPassphrase } from "@/lib/vault-crypto";
import { MANUAL_VIA } from "@/lib/phone-feed";
import type { PhoneLogEntry, VaultOp } from "@/lib/vault-sync";
import { type PhoneState, type SaveState, type VaultStatus, isWrongPassphrase, useVault } from "./use-vault";

// The data lives in the owner's vault on the site, encrypted in this browser
// with their passphrase (./use-vault.ts). Decrypted data is only ever in memory.

const aud0 = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD", maximumFractionDigits: 0 });
const aud2 = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });
const money = (n: number) => aud0.format(Math.round(n));
const money2 = (n: number) => `$${n.toFixed(2)}`;
const titleCase = (name: string) => name.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
const short = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-AU", { day: "numeric", month: "short", timeZone: "UTC" });
const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const OVER = "#f87171"; // status: over budget (always paired with text + icon)
const GOOD = "#4ade80"; // money in, and what's left
const FILL = "#d6d3d1"; // spend so far
const ASSIGN_OPTIONS: { id: Assignment; label: string }[] = [
  ...BUCKETS.map((b) => ({ id: b.id as Assignment, label: b.label })),
  { id: "transfer", label: "Transfer (not spending)" },
  { id: "separate", label: "Covered by separate fund" },
  { id: "ignore", label: "Ignore" },
];
const TABS = [
  { id: "overview", label: "Overview" },
  { id: "transactions", label: "Transactions" },
  { id: "savings", label: "Savings" },
  { id: "settings", label: "Settings" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** A correction file ({ "fix": … }): rows to add or remove, merchant categories, and balances. */
/** `within`: days either side of `date` that still match (phone and bank dates can differ by a day or two). */
type FixMatch = { source?: string; date?: string; within?: number; amount?: number; description?: string };
const dayGap = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
type FixFile = {
  add?: Txn[];
  remove?: FixMatch[];
  assign?: Record<string, string>;
  cash?: unknown;
  /** Balances as the banking apps showed them (same as Verify's): cards' totals owed, CommBank's balance. */
  readings?: BalanceReading[];
  /** Accounts that make up the cash on hand, by name: each one given replaces the one with that name. */
  pockets?: { name: string; amount: number }[];
  pocketsAsOf?: string;
  owedToYou?: number;
  /** Money on its way in; replaces the list. */
  incoming?: { label: string; amount: number }[];
  /** Categories for single charges (not every charge at that merchant). */
  assignTxns?: { match: FixMatch; category: string }[];
  /** Plans to add or replace (matched by id), and plans to delete. */
  plans?: unknown[];
  removePlans?: string[];
  /** Changes to a plan without resending it: yen card readings, and spending to add (same date+yen+label once). */
  planUpdates?: { id: string; yenLoaded?: number; yenBalance?: number; yenAsOf?: string; spends?: unknown[]; removeSpendsOn?: string[] }[];
  /** Money held back from a pay period for known costs; replaces what was set aside for the periods given. */
  setAside?: { label: string; amount: number; period: string }[];
  /** Balances repaid inside a regular bill (a phone on a plan), by name: each replaces the one with that name. */
  billDebts?: unknown[];
  removeBillDebts?: string[];
  /**
   * Regular charges to change or add: `match` is part of the charge's name (alternatives separated by "|"). The
   * first found gets the new amount and day; with none found, it's added (category bills unless given).
   */
  recurring?: { match: string; name?: string; amount: number; day: number; category?: string; merchant?: string }[];
  /** Debt repayments to record: `match` is part of the debt's name (several words separated by "|"). */
  debtLog?: { match: string; period: string; amount: number }[];
  /** Settings to change: the savings set aside each pay, and top-ups from savings by period key. */
  profile?: { savingsTarget?: number; topUps?: Record<string, number>; dailyBudget?: number };
};

/** Applies a fix file to the data as it stands; the caller saves the returned ops. */
function applyFixFile(
  fix: FixFile,
  now: { txns: Txn[]; profile: Profile; overrides: Record<string, string> },
): { txns: Txn[]; profile: Profile; ops: VaultOp[]; message: string } {
  let txnsNow = now.txns;
  let profileNow = now.profile;
  const ops: VaultOp[] = [];
  const done: string[] = [];
  const matches = (t: Txn, m: FixMatch) =>
    (!m.source || t.source === m.source) &&
    (!m.date || (typeof m.within === "number" ? dayGap(t.date, m.date) <= m.within : t.date === m.date)) &&
    (typeof m.amount !== "number" || Math.abs(t.amount - m.amount) < 0.005) &&
    (!m.description || normaliseDescription(t.description).includes(normaliseDescription(m.description)));
  const removeIds = txnsNow.filter((t) => (fix.remove ?? []).some((m) => matches(t, m))).map((t) => t.id);
  if (removeIds.length) {
    ops.push({ t: "remove", ids: removeIds });
    txnsNow = txnsNow.filter((t) => !removeIds.includes(t.id));
  }
  const add: Txn[] = (fix.add ?? [])
    .filter((t) => t && typeof t.date === "string" && typeof t.amount === "number" && typeof t.description === "string")
    .map((t) => ({
      ...t,
      id: t.id ?? `manual|${t.source}|${t.date}|${t.amount.toFixed(2)}|${normaliseDescription(t.description)}`,
      kind: t.kind ?? "spend",
      provisional: true,
      via: MANUAL_VIA,
      at: t.at ?? `${t.date}T01:00:00.000Z`,
    }));
  const merged = mergeTxns(txnsNow, add.filter((t) => tracked(t, profileNow)));
  txnsNow = merged.txns;
  if (removeIds.length || merged.added) done.push(`${removeIds.length} removed, ${merged.added} added`);
  const assign = Object.fromEntries(
    Object.entries(fix.assign ?? {}).filter(([, v]) => typeof v === "string").map(([k, v]) => [normaliseDescription(k), v]),
  );
  if (Object.keys(assign).length) {
    ops.push({ t: "assign", entries: assign });
    done.push(`${Object.keys(assign).length} recategorised`);
  }
  const one: Record<string, string> = {};
  const unmatched: string[] = [];
  for (const a of fix.assignTxns ?? []) {
    if (!a || typeof a.category !== "string" || !a.match) continue;
    const hits = txnsNow.filter((t) => matches(t, a.match));
    if (!hits.length) unmatched.push(`${a.match.description ?? "?"} ${typeof a.match.amount === "number" ? money2(a.match.amount) : ""}`.trim());
    for (const t of hits) one[txnOverrideKey(t.id)] = a.category;
  }
  if (Object.keys(one).length) {
    ops.push({ t: "assign", entries: one });
    done.push(`${Object.keys(one).length} single charge${Object.keys(one).length === 1 ? "" : "s"} recategorised`);
  }
  if (unmatched.length) done.push(`not on the page yet (add them with Fix): ${unmatched.join(", ")}`);
  const overridesNow = { ...now.overrides, ...assign, ...one };
  if (fix.cash) {
    profileNow = { ...profileNow, cash: normaliseProfile({ cash: fix.cash }).cash };
    done.push("balances updated");
  }
  if (Array.isArray(fix.pockets) && fix.pockets.length) {
    const pockets = [...(profileNow.cash?.pockets ?? [])];
    for (const x of fix.pockets) {
      if (!x || typeof x.name !== "string" || typeof x.amount !== "number" || !Number.isFinite(x.amount)) continue;
      const i = pockets.findIndex((q) => q.name.trim().toLowerCase() === x.name.trim().toLowerCase());
      if (i >= 0) pockets[i] = { ...pockets[i], amount: x.amount };
      else pockets.push({ name: x.name.trim().slice(0, 60), amount: x.amount });
    }
    const asOf = typeof fix.pocketsAsOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(fix.pocketsAsOf) ? fix.pocketsAsOf : todayIso();
    const total = Math.round(pockets.reduce((a, q) => a + q.amount, 0) * 100) / 100;
    profileNow = { ...profileNow, cash: { ...(profileNow.cash ?? {}), pockets, bank: { amount: total, asOf } } };
    done.push(`accounts updated (${money(total)} in total)`);
  }
  if (Array.isArray(fix.readings) && fix.readings.length) {
    profileNow = { ...profileNow, cash: cashFromReadings(fix.readings, txnsNow, profileNow, overridesNow) };
    done.push(`card balances updated (${fix.readings.map((r) => r.source).join(", ")})`);
  }
  if (Array.isArray(fix.incoming)) {
    const incoming = normaliseProfile({ cash: { incoming: fix.incoming } }).cash?.incoming ?? [];
    profileNow = { ...profileNow, cash: { ...(profileNow.cash ?? {}), incoming } };
    done.push(incoming.length ? `coming in: ${incoming.map((x) => `${x.label} ${money(x.amount)}`).join(", ")}` : "nothing coming in");
  }
  if (typeof fix.owedToYou === "number" && fix.owedToYou >= 0) {
    profileNow = { ...profileNow, cash: { ...(profileNow.cash ?? {}), owedToYou: fix.owedToYou } };
    done.push(`owed to you ${money(fix.owedToYou)}`);
  }
  if (Array.isArray(fix.plans) || Array.isArray(fix.removePlans)) {
    let plans = [...(profileNow.plans ?? [])];
    const gone = new Set((fix.removePlans ?? []).filter((x) => typeof x === "string"));
    plans = plans.filter((p) => !gone.has(p.id));
    let n = 0;
    for (const raw of fix.plans ?? []) {
      const p = normalisePlan(raw);
      if (!p) continue;
      const i = plans.findIndex((x) => x.id === p.id);
      if (i >= 0) plans[i] = p;
      else plans.push(p);
      n++;
    }
    profileNow = { ...profileNow, plans };
    done.push(`${n} plan${n === 1 ? "" : "s"} updated${gone.size ? `, ${gone.size} removed` : ""}`);
  }
  for (const u of fix.planUpdates ?? []) {
    const plans = profileNow.plans ?? [];
    const i = plans.findIndex((p) => p.id === u?.id);
    if (i < 0) {
      done.push(`no plan "${u?.id}" to update`);
      continue;
    }
    const p = { ...plans[i] };
    if (typeof u.yenLoaded === "number") p.yenLoaded = u.yenLoaded;
    if (typeof u.yenBalance === "number") p.yenBalance = u.yenBalance;
    if (typeof u.yenAsOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(u.yenAsOf)) p.yenAsOf = u.yenAsOf;
    let spends = (p.spends ?? []).filter((x) => !(u.removeSpendsOn ?? []).includes(x.date));
    let added = 0;
    for (const s of planSpends(Array.isArray(u.spends) ? u.spends : [])) {
      if (spends.some((x) => x.date === s.date && x.yen === s.yen && (x.label ?? "") === (s.label ?? ""))) continue;
      spends = [...spends, s];
      added++;
    }
    p.spends = spends;
    profileNow = { ...profileNow, plans: plans.map((x, j) => (j === i ? p : x)) };
    done.push(`${p.name}: ${added} spend${added === 1 ? "" : "s"} added${typeof u.yenBalance === "number" ? `, yen balance ¥${Math.round(u.yenBalance).toLocaleString("en-AU")}` : ""}`);
  }
  if (Array.isArray(fix.setAside)) {
    const periods = new Set(fix.setAside.map((x) => x?.period));
    const keep = (profileNow.setAside ?? []).filter((x) => !periods.has(x.period));
    const add = normaliseProfile({ setAside: fix.setAside }).setAside ?? [];
    profileNow = { ...profileNow, setAside: [...keep, ...add] };
    done.push(`${money(add.reduce((a, x) => a + x.amount, 0))} set aside`);
  }
  if (Array.isArray(fix.billDebts) || Array.isArray(fix.removeBillDebts)) {
    const add = normaliseProfile({ billDebts: fix.billDebts ?? [] }).billDebts ?? [];
    const gone = new Set([...(fix.removeBillDebts ?? []), ...add.map((x) => x.name)].map((x) => String(x).trim().toLowerCase()));
    profileNow = { ...profileNow, billDebts: [...(profileNow.billDebts ?? []).filter((x) => !gone.has(x.name.toLowerCase())), ...add] };
    for (const x of add) done.push(`${x.name}: ${money2(x.balance)} owed, ${money2(x.payment)} a month in the ${x.bill ?? "regular"} bill`);
    const removed = (fix.removeBillDebts ?? []).length;
    if (removed) done.push(`${removed} bill-paid balance${removed === 1 ? "" : "s"} removed`);
  }
  for (const r of fix.recurring ?? []) {
    if (!r || typeof r.match !== "string" || typeof r.amount !== "number" || !(r.amount > 0) || typeof r.day !== "number") continue;
    const words = r.match.toLowerCase().split("|").map((w) => w.trim()).filter(Boolean);
    const list = profileNow.recurring ?? [];
    const day = Math.min(31, Math.max(1, Math.round(r.day)));
    const i = list.findIndex((x) => words.some((w) => x.name.toLowerCase().includes(w)));
    if (i >= 0) {
      const before = list[i];
      profileNow = { ...profileNow, recurring: list.map((x, j) => (j === i ? { ...x, amount: r.amount, day } : x)) };
      done.push(`regular charge ${before.name}: ${money2(before.amount)} on the ${before.day}${ordinal(before.day)} → ${money2(r.amount)} on the ${day}${ordinal(day)}`);
    } else {
      const name = (r.name ?? words[0] ?? "Regular charge").trim().slice(0, 60);
      let id = `fix-${normaliseDescription(name).toLowerCase().replace(/\s+/g, "-") || "charge"}`;
      while (list.some((x) => x.id === id)) id += "-2";
      const merchant = r.merchant ? normaliseDescription(r.merchant) : "";
      profileNow = {
        ...profileNow,
        recurring: [...list, { id, name, amount: r.amount, day, category: r.category ?? "bills", ...(merchant ? { match: merchant } : {}) }],
      };
      done.push(`regular charge added: ${name} ${money2(r.amount)} on the ${day}${ordinal(day)}`);
    }
  }
  for (const d of fix.debtLog ?? []) {
    if (!d || typeof d.match !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d.period ?? "") || typeof d.amount !== "number") continue;
    const words = d.match.toLowerCase().split("|").map((w) => w.trim()).filter(Boolean);
    const i = profileNow.debts.findIndex((x) => words.some((w) => x.name.toLowerCase().includes(w)));
    if (i < 0) {
      done.push(`no debt named like "${d.match}" to record`);
      continue;
    }
    const debt = logDebt(profileNow.debts[i], { start: d.period, end: d.period, key: d.period }, d.amount);
    profileNow = { ...profileNow, debts: profileNow.debts.map((x, j) => (j === i ? debt : x)) };
    done.push(`${profileNow.debts[i].name}: ${d.amount > 0 ? `paid ${money(d.amount)}` : "skipped"} for the period from ${short(d.period)}`);
  }
  const savingsTarget = fix.profile?.savingsTarget;
  if (typeof savingsTarget === "number" && savingsTarget >= 0) {
    profileNow = { ...profileNow, savingsTarget };
    done.push(`savings set to ${money(savingsTarget)}`);
  }
  const topUps = normaliseProfile({ topUps: fix.profile?.topUps }).topUps;
  if (topUps) {
    profileNow = { ...profileNow, topUps: { ...profileNow.topUps, ...topUps } };
    done.push("top-up from savings set");
  }
  const dailyBudget = fix.profile?.dailyBudget;
  if (typeof dailyBudget === "number" && dailyBudget >= 0) {
    profileNow = { ...profileNow, dailyBudget };
    done.push(`daily budget ${money(dailyBudget)}`);
  }
  return { txns: txnsNow, profile: profileNow, ops, message: `${done.join(", ") || "nothing to change"}.` };
}

const SOURCE_LABEL: Record<string, string> = {
  amex: "Amex",
  nab: "NAB",
  commbank: "CommBank",
  ing: "ING",
  other: "Other",
  phone: "Phone",
  expected: "Expected",
};

type PendingFile = { name: string; rows: string[][]; mapping: ColumnMapping };

export function FinanceApp({ inApp = false }: { inApp?: boolean }) {
  const vault = useVault();
  const { txns, profile, overrides } = vault.data;
  const ready = vault.status.s === "setup" || vault.status.s === "unlocked";
  const [period, setPeriod] = useState<Period>(() => periodFor(todayIso(), 15));
  const [focus, setFocus] = useState<string | null>(null);
  // One part of the page at a time (kept in the URL hash), so it isn't one long scroll on a phone.
  // Nothing tab-dependent renders on the server (the page waits for the vault), so reading the hash here is safe.
  const [tab, setTabState] = useState<Tab>(() => {
    const fromHash = typeof window === "undefined" ? "" : window.location.hash.slice(1);
    return TABS.find((t) => t.id === fromHash)?.id ?? "overview";
  });
  const setTab = (t: Tab) => {
    setTabState(t);
    try {
      window.history.replaceState(null, "", `#${t}`);
    } catch {}
    window.scrollTo({ top: 0 });
  };
  const [notice, setNotice] = useState<string | null>(null);
  const [detail, setDetail] = useState(false);
  const [pending, setPending] = useState<PendingFile[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);

  // Once the data is open (or replaced from another device), start on the current pay period.
  // Locked: clear import messages and half-mapped files, which show real transactions.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPeriod(payPeriodFor(todayIso(), vault.data.profile, payDates(vault.data.txns, vault.data.profile)));
    if (!ready) {
      setPending([]);
      setNotice(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.status.s]);

  // Pay periods start the day salary lands (or on the payday, if none is recorded nearby).
  const pays = useMemo(() => payDates(txns, profile), [txns, profile]);
  const here = (date: string) => payPeriodFor(date, profile, pays);
  const shift = (p: Period, by: number) => shiftPayPeriod(p, by, profile, pays);
  // When pay lands (or moves), the period being viewed takes its real dates.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPeriod((p) => shiftPayPeriod(p, 0, profile, pays));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pays.join(), profile.payday]);

  const updateProfile = (p: Profile) => vault.apply({ t: "profile", patch: p });
  const updatePlan = (p: Plan) =>
    vault.apply({ t: "profile", patch: { plans: (profile.plans ?? []).map((x) => (x.id === p.id ? p : x)) } });
  function applyUpdate(u: NonNullable<PhoneState["updates"]>[number]) {
    const res = applyFixFile(u.fix as FixFile, { txns, profile, overrides });
    const ops: VaultOp[] = [...res.ops];
    if (res.profile !== profile) ops.unshift({ t: "profile", patch: res.profile });
    const ids = new Set(txns.map((t) => t.id));
    const added = res.txns.filter((t) => !ids.has(t.id));
    if (added.length) ops.push({ t: "txns", add: added });
    vault.apply(ops);
    setNotice(`Update applied: ${res.message}`);
    void vault.dismissNote(u.id).catch(() => undefined);
  }
  const assign = (description: string, value: string) =>
    vault.apply({ t: "assign", entries: { [normaliseDescription(description)]: value } });
  const removeTxn = (t: Txn) => {
    if (window.confirm(`Remove "${t.description}" (${aud2.format(Math.abs(t.amount))})? Use this for phone notifications that weren't real payments.`))
      vault.apply({ t: "remove", ids: [t.id] });
  };

  // Regular charges that send no notification are counted on their usual day (see expectedCharges).
  const summary = useMemo(() => summarise(txns, period, profile, overrides, todayIso()), [txns, period, profile, overrides]);
  // Month by month: every pay period from the first transaction up to this one (or the one being viewed, if
  // later), 6 to 24 columns, none from before the "track from" date.
  const history = useMemo(() => {
    const now = payPeriodFor(todayIso(), profile, pays);
    const last = period.start > now.start ? period : now;
    const first = txns.reduce((min, t) => (t.date < min ? t.date : min), period.start);
    let count = 6;
    while (count < 24 && shiftPayPeriod(last, -(count - 1), profile, pays).start > first) count++;
    const periods = Array.from({ length: count }, (_, i) => shiftPayPeriod(last, i - (count - 1), profile, pays));
    return periods
      .filter((p) => !profile.startDate || p.end >= profile.startDate)
      .map((p) => ({ period: p, s: summarise(txns, p, profile, overrides, todayIso()) }));
  }, [txns, period, profile, overrides, pays]);
  const atStart = !!profile.startDate && period.start <= profile.startDate;
  const fresh = useMemo(() => freshness(txns), [txns]);
  const pace = useMemo(() => recentPace(txns, profile, overrides, todayIso()), [txns, profile, overrides]);
  // What's left of each pay is savings: every finished pay period since "track from" adds pay − debts − spent
  // (a short month takes it back), and the current period's leftover joins when it ends.
  const fromPay = useMemo(() => {
    const today = todayIso();
    const now = payPeriodFor(today, profile, pays);
    // A top-up from savings isn't added here: it comes out of the buffer, so an overspent period shrinks it.
    const left = (p: Period) => {
      const s = summarise(txns, p, profile, overrides, today);
      return (s.income > 0 ? s.income : (profile.payAmount ?? 0)) - debtsForPeriod(profile, p) - s.spent;
    };
    let rolled = 0;
    if (profile.startDate) {
      let p = payPeriodFor(profile.startDate, profile, pays);
      for (let i = 0; i < 120 && p.start < now.start; i++) {
        if (p.start >= profile.startDate) rolled += left(p);
        p = shiftPayPeriod(p, 1, profile, pays);
      }
    }
    return { rolled: Math.round(rolled * 100) / 100, current: Math.round(left(now) * 100) / 100, currentEnd: now.end };
  }, [txns, profile, overrides, pays]);
  const plan = planFor(profile);
  const progress = periodProgress(period, todayIso());

  async function onFiles(files: FileList | null) {
    if (!files) return;
    let txnsNow = txns;
    let profileNow = profile;
    const ops: VaultOp[] = [];
    const messages: string[] = [];
    const needMapping: PendingFile[] = [];
    // Profile and backup files first: the CSV importers use the profile's cardholder lists.
    const ordered = Array.from(files).sort(
      (a, b) => Number(!a.name.toLowerCase().endsWith(".json")) - Number(!b.name.toLowerCase().endsWith(".json")),
    );
    for (const file of ordered) {
      const text = await file.text();
      if (file.name.toLowerCase().endsWith(".json")) {
        try {
          const data = JSON.parse(text);
          if (data && typeof data.fix === "object" && data.fix) {
            // A fix file: corrections prepared outside the page (missing payments, a reversed hold, categories,
            // balances, plans), applied in one go.
            const res = applyFixFile(data.fix as FixFile, { txns: txnsNow, profile: profileNow, overrides });
            txnsNow = res.txns;
            profileNow = res.profile;
            ops.push(...res.ops);
            messages.push(`${file.name}: ${res.message}`);
          } else if (Array.isArray(data.txns)) {
            // A backup made by "Download backup". One from before "track from" was set keeps the date set here.
            const restored = normaliseProfile(data.profile);
            profileNow = { ...restored, startDate: restored.startDate ?? profileNow.startDate };
            const merged = mergeTxns(txnsNow, (data.txns as Txn[]).filter((t) => tracked(t, profileNow)));
            txnsNow = merged.txns;
            if (data.overrides && typeof data.overrides === "object") ops.push({ t: "assign", entries: data.overrides });
            messages.push(`${file.name}: restored backup (${merged.added} new transactions).`);
          } else {
            const imported = normaliseProfile(data);
            const before = profileNow;
            // Re-importing the profile file must not wipe repayments already logged here.
            profileNow = {
              ...imported,
              // A profile file without a "track from" date keeps the one set here.
              startDate: imported.startDate ?? before.startDate,
              debts: imported.debts.map((d: Debt) => {
                const prev = before.debts.find((x) => x.name === d.name);
                return prev?.log?.length ? { ...d, log: prev.log } : d;
              }),
            };
            messages.push(`${file.name}: profile loaded (${Object.keys(profileNow.rules).length} merchant rules).`);
          }
        } catch {
          messages.push(`${file.name}: not a valid JSON file.`);
        }
        continue;
      }
      const res = importCsv(text, profileNow);
      if (res.ok) {
        const keep = res.txns.filter((t) => tracked(t, profileNow));
        const merged = mergeTxns(txnsNow, keep);
        txnsNow = merged.txns;
        const early = res.txns.length - keep.length;
        messages.push(
          `${file.name}: ${merged.added} new transactions (${res.format})${early ? `; ${early} before your start date skipped` : ""}.`,
        );
      } else if (res.needsMapping) {
        needMapping.push({ name: file.name, rows: res.rows, mapping: guessMapping(res.rows) });
      } else {
        messages.push(`${file.name}: ${res.error}`);
      }
    }
    // A profile or backup with a later "track from" date deletes what's stored before it: ask first.
    if (profileNow.startDate && profileNow.startDate !== profile.startDate) {
      const from = `${short(profileNow.startDate)} ${profileNow.startDate.slice(0, 4)}`;
      const n = txns.filter((t) => !tracked(t, profileNow)).length;
      if (
        n > 0 &&
        !window.confirm(
          `This file sets "Track from" to ${from}, which deletes ${n} earlier transaction${n === 1 ? "" : "s"}. Continue?`,
        )
      ) {
        setNotice("Import cancelled; nothing was changed.");
        if (fileInput.current) fileInput.current.value = "";
        return;
      }
      messages.push(`Tracking from ${from}${n ? `; ${n} earlier transaction${n === 1 ? "" : "s"} deleted` : ""}.`);
    }
    if (profileNow !== profile) {
      ops.unshift({ t: "profile", patch: profileNow });
      setPeriod(payPeriodFor(todayIso(), profileNow, payDates(txnsNow, profileNow)));
    }
    const ids = new Set(txns.map((t) => t.id));
    const added = txnsNow.filter((t) => !ids.has(t.id));
    if (added.length) ops.push({ t: "txns", add: added });
    vault.apply(ops);
    setPending((p) => [...p, ...needMapping]);
    setNotice(messages.join(" ") || null);
    if (fileInput.current) fileInput.current.value = "";
  }

  function importMapped(file: PendingFile) {
    const merged = mergeTxns(txns, fromMappedCsv(file.rows, file.mapping, profile).filter((t) => tracked(t, profile)));
    const ids = new Set(txns.map((t) => t.id));
    vault.apply({ t: "txns", add: merged.txns.filter((t) => !ids.has(t.id)) });
    setPending((p) => p.filter((x) => x !== file));
    setNotice(`${file.name}: ${merged.added} new transactions.`);
  }

  function downloadBackup() {
    const blob = new Blob([JSON.stringify({ profile, overrides, txns }, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `finance-backup-${todayIso()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function deleteEverything() {
    if (!window.confirm("Delete all your transactions, rules and settings from the site and this device? This can't be undone.")) return;
    if (
      !window.confirm(
        "Really delete everything? Download a backup first if you might want it back. (Cloudflare's own database backups keep the encrypted copy for up to 30 days.)",
      )
    )
      return;
    try {
      await vault.deleteEverything();
      setNotice("Everything was deleted from the site and this device.");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  }

  const budgetRows = BUCKETS.filter(
    (b) => (profile.targets[b.id] ?? 0) > 0 || Math.abs(summary.byBucket[b.id] ?? 0) > 0.005,
  );
  const uncategorised = summary.txns.filter((t) => t.assignment === "uncategorised");
  const pay = summary.income > 0 ? summary.income : plan.pay;
  // Last period: did it end short (spending past pay − savings − debts), and were any repayments skipped? Savings
  // are what actually went to savings, as its pay equation shows: money saved has left the account either way.
  const prevPeriod = shift(period, -1);
  const prev = summarise(txns, prevPeriod, profile, overrides, todayIso());
  const prevLeft = (prev.income > 0 ? prev.income : plan.pay) + topUpFor(profile, prevPeriod) - prev.saved - debtsForPeriod(profile, prevPeriod) - prev.spent;
  const hasPrev = prev.txns.length > 0 && !(profile.startDate && prevPeriod.end < profile.startDate);
  const carried = hasPrev && prevLeft < 0 ? -prevLeft : 0;
  const skipped = profile.debts.filter((d) => debtLogged(d, prevPeriod) === 0 && debtRemaining(d) > 0);
  const isCurrent = progress > 0 && progress < 1;
  const periodDebts = profile.debts
    .map((d) => {
      const logged = debtLogged(d, period);
      const left = debtRemaining(d);
      return { name: d.name, amount: logged ?? (left > 0 ? Math.min(d.payment, left) : 0), planned: logged === undefined };
    })
    .filter((d) => d.amount > 0);
  const away = awayDays(profile, period.start, period.end);
  const awayName = (profile.plans ?? []).find((x) => x.away && x.to >= period.start && x.from <= period.end)?.name ?? "away";
  const trip = activeTrip(profile, todayIso());
  const setAsideNow = setAsideStatus(setAsideFor(profile, period), summary.txns);
  const runwayDays = isCurrent ? Math.round((Date.parse(period.end) - Date.parse(todayIso())) / 86_400_000) + 1 : 0;
  const runway = isCurrent
    ? {
        // Home days only: days away (a trip) are paid for by their plan.
        days: runwayDays - Array.from(away).filter((d) => d >= todayIso()).length,
        away: Array.from(away).filter((d) => d >= todayIso()).length,
        bills: upcomingCharges(period, profile, todayIso(), txns).reduce((a, x) => a + x.r.amount, 0),
        savingsToGo: Math.max(0, plan.savings - summary.saved),
        setAside: setAsideNow.left,
        setAsideLabels: setAsideNow.items.filter((x) => x.left > 0).map((x) => `${x.label} ${money(x.left)}`),
        until: period.end,
      }
    : undefined;

  const visibleTxns = summary.txns.filter((t) =>
    focus ? t.assignment === focus : t.kind === "spend" || t.kind === "income",
  );

  return (
    <div className="flex flex-1 flex-col">
      {!inApp && (
      <header className="flex items-center justify-between px-4 py-4 sm:px-12 sm:py-6">
        {/* A full page load, not next/link: the finance page's CSP must not follow the user onto other pages. */}
        <a
          href="/experiments"
          className="font-mono text-xs uppercase tracking-[0.18em] text-muted hover:text-foreground transition-colors"
        >
          ← Experiments
        </a>
        <div className="font-mono text-xs uppercase tracking-[0.18em] text-muted">Finance · private</div>
      </header>
      )}

      <section className="px-4 sm:px-12 pt-4 sm:pt-8 pb-4 sm:pb-6 max-w-5xl">
        <h1 className="text-3xl sm:text-5xl font-semibold tracking-[-0.02em]">Spending</h1>
        {txns.length === 0 && (
        <p className="mt-3 max-w-2xl text-sm text-muted leading-relaxed">
          Drop in CSV exports from CommBank, NAB and Amex. They are read in this browser, encrypted with your
          passphrase and saved to your site, so every device you unlock sees the same data. Nobody can read it without
          the passphrase — not even the site.
        </p>
        )}
        {ready && (
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <label className="cursor-pointer rounded border border-rule px-4 py-2 text-sm hover:border-muted">
              Import CSV / profile
              <input
                ref={fileInput}
                type="file"
                accept=".csv,.json,text/csv,application/json"
                multiple
                className="hidden"
                onChange={(e) => onFiles(e.target.files)}
              />
            </label>
            {txns.length > 0 && (
              <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
                Data through{" "}
                {Object.entries(fresh)
                  .map(([s, d]) => `${SOURCE_LABEL[s] ?? s} ${short(d)}`)
                  .join(" · ")}
              </span>
            )}
          </div>
        )}
        {vault.status.s === "unlocked" && <SaveLine save={vault.save} onRetry={vault.retry} />}
        {(notice || vault.notice) && (
          <p className="mt-3 text-sm text-foreground/80">{[vault.notice, notice].filter(Boolean).join(" ")}</p>
        )}
        {vault.status.s === "unlocked" &&
          (vault.phone.updates ?? []).map((u) => (
            <div key={u.id} className="mt-4 max-w-3xl rounded border border-rule p-4 text-sm" role="note">
              <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
                Update waiting · sent {new Date(u.receivedAt).toLocaleString("en-AU", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}
              </p>
              {u.summary.length > 0 && (
                <ul className="mt-2 list-disc space-y-1 pl-5 text-foreground/90">
                  {u.summary.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
              <p className="mt-2 text-muted">Nothing changes until you apply it.</p>
              <div className="mt-3 flex gap-3">
                <button className="rounded border border-rule px-3 py-1 hover:border-muted" onClick={() => applyUpdate(u)}>
                  Apply
                </button>
                <button
                  className="text-muted underline hover:text-foreground"
                  onClick={() => {
                    if (window.confirm("Dismiss this update without applying it?")) void vault.dismissNote(u.id);
                  }}
                >
                  Dismiss
                </button>
              </div>
            </div>
          ))}
      </section>

      <VaultPanel
        status={vault.status}
        onSetup={vault.setup}
        onUnlock={vault.unlock}
        onDelete={deleteEverything}
        onDiscard={() => {
          if (window.confirm("Remove the data shown here from this browser, without saving it to your site?")) {
            vault.discardLocal();
            setPending([]);
            setNotice("Removed from this browser. Nothing was saved to your site.");
          }
        }}
        hasData={txns.length > 0}
      />

      {pending.map((f) => (
        <MappingForm
          key={f.name}
          file={f}
          onChange={(mapping) => setPending((p) => p.map((x) => (x === f ? { ...x, mapping } : x)))}
          onImport={() => importMapped(f)}
          onCancel={() => setPending((p) => p.filter((x) => x !== f))}
        />
      ))}

      {ready && txns.length > 0 && (
        <nav className="sticky top-0 z-10 border-y border-rule bg-background/95 backdrop-blur px-2 sm:px-12" aria-label="Sections">
          <div className="flex max-w-5xl">
            {TABS.map((t) => (
              <button
                key={t.id}
                className={`flex-1 sm:flex-none sm:px-5 py-3 text-sm ${tab === t.id ? "text-foreground font-medium border-b-2 border-foreground" : "text-muted hover:text-foreground border-b-2 border-transparent"}`}
                onClick={() => setTab(t.id)}
                aria-current={tab === t.id ? "page" : undefined}
              >
                {t.label}
                {t.id === "transactions" && uncategorised.length > 0 && (
                  <span className="ml-1 rounded-full bg-foreground/10 px-1.5 text-[10px]">{uncategorised.length}</span>
                )}
              </button>
            ))}
          </div>
        </nav>
      )}

      {!ready ? null : txns.length === 0 ? (
        <section className="border-t border-rule px-4 sm:px-12 py-12 max-w-3xl text-sm text-muted leading-relaxed">
          <p>
            No data yet. Import your profile file first (it holds your merchant rules and monthly allowances), then
            your exports. Re-importing an overlapping export is safe — transactions already stored are skipped.
          </p>
          <Explainer />
        </section>
      ) : (
        <>

          {/* Month (pay period) navigation */}
          {(tab === "overview" || tab === "transactions") && (
          <section className="border-t border-rule px-4 sm:px-12 py-6 flex flex-wrap items-center gap-4">
            <button
              className="rounded border border-rule px-3 py-1 text-sm hover:border-muted disabled:opacity-40 disabled:hover:border-rule"
              onClick={() => setPeriod(shift(period, -1))}
              disabled={atStart}
              aria-label="Previous month"
            >
              ←
            </button>
            <div className="text-lg font-medium">
              {short(period.start)} – {short(period.end)} {period.end.slice(0, 4)}
            </div>
            <button
              className="rounded border border-rule px-3 py-1 text-sm hover:border-muted"
              onClick={() => setPeriod(shift(period, 1))}
              aria-label="Next month"
            >
              →
            </button>
            {!isCurrent && (
              <button
                className="text-sm text-muted underline hover:text-foreground"
                onClick={() => setPeriod(here(todayIso()))}
              >
                This month
              </button>
            )}
            <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
              {pays.includes(period.start)
                ? `Pay period from the day your pay landed (${short(period.start)})`
                : `Pay period from payday (the ${profile.payday}${ordinal(profile.payday)}) until your pay lands`}
              {isCurrent && ` · ${Math.round(progress * 100)}% through`}
            </span>
          </section>
          )}

          {tab === "overview" && (
          <>
          {isCurrent && trip && <TripToday plan={trip} txns={txns} profile={profile} overrides={overrides} today={todayIso()} onPlan={updatePlan} />}

          {/* The number that matters: what can still be spent before payday, and per home day. */}
          <PayEquation
            simple
            pay={pay}
            payNote={summary.income > 0 ? "received this period" : "from settings"}
            topUp={topUpFor(profile, period)}
            buckets={summary.spent}
            separate={summary.separate}
            transactions={summary.txns.filter((t) => t.kind === "spend").length}
            saved={summary.saved}
            savingsTarget={plan.savings}
            debts={periodDebts}
            carried={carried}
            runway={runway}
          />

          <DailyTracker
            period={period}
            today={todayIso()}
            rows={summary.txns}
            budget={dailyBudgetFor(profile, period)}
            perDayLeft={null}
            labels={profile.labels}
            away={away}
            awayLabel={awayName}
            planned={setAsideNow.used}
            uncategorised={uncategorised.length}
            onCategorise={() => setTab("transactions")}
          />

          <OweHave txns={txns} profile={profile} overrides={overrides} today={todayIso()} />

          <PlansCompact
            plans={profile.plans ?? []}
            txns={txns}
            profile={profile}
            overrides={overrides}
            today={todayIso()}
            skip={isCurrent ? trip?.id : undefined}
            onPlan={updatePlan}
          />

          <section className="border-t border-rule px-4 sm:px-12 py-5 max-w-5xl">
            <button className="text-sm text-muted underline hover:text-foreground" onClick={() => setDetail(!detail)}>
              {detail ? "Hide detail" : "More detail: categories, statements, balances"}
            </button>
          </section>

          {detail && (
          <>
          {(carried > 0 || skipped.length > 0) && (
            <section className="border-t border-rule px-4 sm:px-12 py-4 max-w-5xl text-sm" role="note">
              {carried > 0 && (
                <p style={{ color: OVER }}>
                  ⚠ Carried over from {short(prevPeriod.start)} – {short(prevPeriod.end)}: that period spent {money(carried)} more
                  than pay minus savings and debts, so it comes off what&apos;s left this period.
                </p>
              )}
              {skipped.length > 0 && (
                <p className="mt-1 text-foreground/80">
                  Skipped last period: {skipped.map((d) => `${d.name} (${money(d.payment)})`).join(", ")}. The balance
                  didn&apos;t drop, so the payoff date moved out.
                </p>
              )}
            </section>
          )}

          {summary.supplementary > 0 && (
            <section className="border-t border-rule px-4 sm:px-12 py-4 max-w-5xl text-sm">
              <p>
                <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">Supplementary cards</span>{" "}
                <span className="font-medium">{money(summary.supplementary)}</span> this period, not in your budget (to be
                paid back):{" "}
                <span className="text-muted">
                  {Object.entries(summary.supplementaryBy)
                    .sort((x, y) => y[1] - x[1])
                    .map(([who, amt]) => `${titleCase(who)} ${money(amt)}`)
                    .join(" · ")}
                </span>
              </p>
            </section>
          )}


          {/* Category allowances */}
          <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
            <div className="flex items-baseline justify-between">
              <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
                Where it went · left in each category
              </h2>
              {isCurrent && (
                <span className="font-mono text-[11px] text-muted">│ = where you&apos;d be at an even pace</span>
              )}
            </div>
            <ul className="mt-4 divide-y divide-rule">
              {budgetRows.map((b) => (
                <BucketRow
                  key={b.id}
                  id={b.id}
                  label={b.label}
                  spent={summary.byBucket[b.id] ?? 0}
                  target={profile.targets[b.id] ?? 0}
                  pace={isCurrent ? progress : null}
                  open={focus === b.id}
                  onToggle={() => setFocus(focus === b.id ? null : b.id)}
                  merchants={topMerchants(summary.txns, b.id)}
                  charges={summary.txns
                    .filter((t) => t.assignment === b.id)
                    .sort((x, y) => y.date.localeCompare(x.date) || (y.at ?? "").localeCompare(x.at ?? ""))}
                  labels={profile.labels}
                  onShowAll={() => setTab("transactions")}
                  daysLeft={isCurrent ? Math.round((Date.parse(period.end) - Date.parse(todayIso())) / 86_400_000) + 1 : undefined}
                  predicted={
                    isCurrent
                      ? upcomingCharges(period, profile, todayIso(), txns)
                          .filter(({ r }) => (toAssignment(r.category) ?? "bills") === b.id)
                          .map(({ r, date }) => ({ name: r.name, amount: r.amount, date }))
                      : []
                  }
                />
              ))}
            </ul>
            <div className="mt-4 flex flex-wrap gap-x-8 gap-y-1 text-sm text-muted">
              <span>
                Allowances {money(plan.allowances)} · savings {money(plan.savings)} · debts {money(plan.debts)} ·{" "}
                {plan.unallocated >= 0 ? (
                  <>unallocated {money(plan.unallocated)}</>
                ) : (
                  <span style={{ color: OVER }}>⚠ plan is {money(-plan.unallocated)} more than pay</span>
                )}
              </span>
              {summary.supplementary > 0 && (
                <span>Supplementary cards {money(summary.supplementary)} (not counted; to be reimbursed)</span>
              )}
            </div>
          </section>

          <CashPanel
            txns={txns}
            profile={profile}
            overrides={overrides}
            onChange={updateProfile}
            nextPay={shift(here(todayIso()), 1).start}
            planned={debtsForPeriod(profile, shift(here(todayIso()), 1)) + plan.savings}
            pay={plan.pay}
          />
          </>
          )}
          </>
          )}

          {tab === "savings" && (
            <>
              <SavingsSection profile={profile} onChange={updateProfile} pace={pace} fromPay={fromPay} />
              {profile.debts.length > 0 && <DebtsSection profile={profile} period={period} onChange={updateProfile} />}
            </>
          )}

          {tab === "transactions" && (
          <>
          {uncategorised.length > 0 && (
            <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
              <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
                Needs a category ({uncategorised.length})
              </h2>
              <p className="mt-2 text-sm text-muted">Choosing a category applies to every transaction at that merchant.</p>
              <TxnList rows={uncategorised} labels={profile.labels} onAssign={assign} onRemove={removeTxn} />
            </section>
          )}

          <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
            <div className="flex items-baseline justify-between">
              <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
                {focus ? `${bucketLabel(focus)} transactions` : "All transactions this period"}
              </h2>
              {focus && (
                <button className="text-sm text-muted underline hover:text-foreground" onClick={() => setFocus(null)}>
                  Show all
                </button>
              )}
            </div>
            <TxnList rows={visibleTxns} labels={profile.labels} onAssign={assign} onRemove={removeTxn} />
          </section>

          {history.length > 0 && (
            <History
              rows={history}
              profile={profile}
              current={period}
              onOpen={(p) => {
                setPeriod(p);
                setTab("overview");
              }}
            />
          )}
          </>
          )}
        </>
      )}

      {ready && txns.length === 0 && (
        <SavingsSection profile={profile} onChange={updateProfile} pace={null} />
      )}

      {ready && (txns.length === 0 || tab === "settings") && (
        <Settings
          profile={profile}
          onChange={updateProfile}
          onBackup={downloadBackup}
          periodKey={here(todayIso()).key}
          open={txns.length > 0}
          earlierThan={(date) => txns.filter((t) => t.date < date).length}
        >
          <RecurringSettings profile={profile} txns={txns} overrides={overrides} onChange={updateProfile} />
          {vault.status.s === "unlocked" && (
            <PhoneSettings
              phone={vault.phone}
              log={vault.data.phoneLog ?? []}
              txns={txns}
              onRemove={removeTxn}
              onConnect={vault.connectPhone}
              onDisconnect={vault.disconnectPhone}
              onDismiss={vault.dismissNote}
              onCheck={vault.checkPhone}
            />
          )}
          {vault.status.s === "unlocked" && (
            <VaultSettings
              remembered={vault.remembered}
              onChangePassphrase={vault.changePassphrase}
              onLock={vault.lockDevice}
              pendingCount={vault.pendingCount}
              onDelete={deleteEverything}
            />
          )}
        </Settings>
      )}
    </div>
  );
}

function SaveLine({ save, onRetry }: { save: SaveState; onRetry: () => void }) {
  const at = save.at
    ? new Date(save.at).toLocaleString("en-AU", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })
    : null;
  return (
    <p className="mt-3 font-mono text-[11px] uppercase tracking-[0.14em] text-muted" role="status">
      {save.state === "saving" ? (
        "Saving…"
      ) : save.state === "error" ? (
        <span className="normal-case tracking-normal" style={{ color: save.kind === "offline" ? undefined : OVER }}>
          ⚠ {save.error}{" "}
          {save.kind === "signin" && (
            <>
              <a className="underline" href="/experiments/finance" target="_blank" rel="noopener">
                Sign in again
              </a>{" "}
              (opens a new tab), then{" "}
            </>
          )}
          <button className="underline" onClick={onRetry}>
            {save.kind === "signin" ? "try again" : "Try again"}
          </button>
        </span>
      ) : (
        <>🔒 Encrypted · saved to your site{at ? ` · ${at}` : ""}</>
      )}
    </p>
  );
}

/** Two password fields for a new passphrase, with a "suggest one" option. */
function NewPassphrase({
  pass,
  confirm,
  onPass,
  onConfirm,
}: {
  pass: string;
  confirm: string;
  onPass: (v: string) => void;
  onConfirm: (v: string) => void;
}) {
  const [suggested, setSuggested] = useState<string | null>(null);
  const problem = pass ? passphraseProblem(pass) : null;
  return (
    <>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">New passphrase</span>
        <input
          type="password"
          autoComplete="new-password"
          className="rounded border border-rule bg-background px-3 py-2"
          value={pass}
          onChange={(e) => {
            onPass(e.target.value);
            setSuggested(null);
          }}
          autoFocus
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">Type it again</span>
        <input
          type="password"
          autoComplete="new-password"
          className="rounded border border-rule bg-background px-3 py-2"
          value={confirm}
          onChange={(e) => onConfirm(e.target.value)}
        />
      </label>
      <button
        type="button"
        className="self-start text-sm text-muted underline hover:text-foreground"
        onClick={() => {
          const p = suggestPassphrase();
          onPass(p);
          onConfirm(p);
          setSuggested(p);
        }}
      >
        Suggest a strong passphrase
      </button>
      {suggested && (
        <div className="rounded border border-rule px-3 py-2 text-sm">
          <code className="select-all break-all font-mono">{suggested}</code>
          <button
            type="button"
            className="ml-3 text-muted underline hover:text-foreground"
            onClick={() => navigator.clipboard?.writeText(suggested)}
          >
            Copy
          </button>
          <p className="mt-1 text-xs text-muted">Save it in your password manager before you continue.</p>
        </div>
      )}
      {problem && (
        <p className="text-sm" aria-live="polite" style={{ color: OVER }}>
          {problem}
        </p>
      )}
      {confirm.length > 0 && confirm !== pass && (
        <p className="text-sm" aria-live="polite" style={{ color: OVER }}>
          The two passphrases don&apos;t match.
        </p>
      )}
    </>
  );
}

/** First visit: choose a passphrase. Saved but not on this device yet: unlock. */
function VaultPanel({
  status,
  onSetup,
  onUnlock,
  onDelete,
  onDiscard,
  hasData,
}: {
  status: VaultStatus;
  onSetup: (passphrase: string, remember: boolean) => Promise<void>;
  onUnlock: (passphrase: string, remember: boolean) => Promise<void>;
  /** Delete what's saved on the site (asks twice). Needs no passphrase. */
  onDelete: () => void;
  /** Before anything is saved: clear this browser's copy instead. */
  onDiscard: () => void;
  hasData: boolean;
}) {
  const passInput = useRef<HTMLInputElement>(null);
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (status.s === "loading") {
    return <p className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 text-sm text-muted">Loading your data…</p>;
  }
  if (status.s === "unavailable") {
    return (
      <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-2xl text-sm">
        <p role="alert" style={{ color: OVER }}>⚠ Couldn&apos;t load your data. {status.error}</p>
        <div className="mt-4 flex flex-wrap gap-3">
          <button className="rounded border border-rule px-4 py-2 hover:border-muted" onClick={() => location.reload()}>
            {status.signIn ? "Sign in again" : "Reload"}
          </button>
          {status.damaged && (
            <button className="rounded border border-rule px-4 py-2 text-muted hover:border-muted" onClick={onDelete}>
              Delete the saved copy and start again
            </button>
          )}
        </div>
      </section>
    );
  }
  if (status.s === "unlocked") return null;

  const setup = status.s === "setup";
  const blocked = setup ? passphraseProblem(pass) !== null || confirm !== pass : pass.length === 0;
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (blocked) return;
    setBusy(true);
    setError(null);
    try {
      await (setup ? onSetup : onUnlock)(pass, remember);
      setPass("");
      setConfirm("");
    } catch (err) {
      setError(isWrongPassphrase(err) ? "That passphrase doesn't unlock your data." : err instanceof Error ? err.message : String(err));
      passInput.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-2xl">
      <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
        {setup ? "Save to your site" : "Unlock your data"}
      </h2>
      {status.reason && <p className="mt-3 text-sm text-foreground/80">{status.reason}</p>}
      <p className="mt-3 text-sm text-muted leading-relaxed">
        {setup ? (
          <>
            Choose a passphrase. Your data is encrypted with it in this browser before it&apos;s saved, so nobody can read
            it without the passphrase — not even the site. You type it once on each device. Keep it in your password
            manager: if you forget it and no device still remembers it, the saved copy can&apos;t be opened.
            {hasData && " What's on this page now will be saved."}
          </>
        ) : (
          "Enter your passphrase to open your data on this device."
        )}
      </p>
      <form className="mt-4 flex flex-col gap-3 sm:max-w-sm" onSubmit={submit}>
        {/* Lets a password manager file the passphrase under something recognisable. */}
        <input type="text" name="username" autoComplete="username" value="ericlau.io finance" readOnly hidden />
        {setup ? (
          <NewPassphrase pass={pass} confirm={confirm} onPass={setPass} onConfirm={setConfirm} />
        ) : (
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Passphrase</span>
            <input
              ref={passInput}
              type="password"
              autoComplete="current-password"
              className="rounded border border-rule bg-background px-3 py-2"
              value={pass}
              onChange={(e) => setPass(e.target.value)}
              aria-describedby={error ? "vault-error" : undefined}
              autoFocus
            />
          </label>
        )}
        <label className="flex items-center gap-2 text-sm text-muted">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Remember on this device
        </label>
        {error && (
          <p id="vault-error" role="alert" className="text-sm" style={{ color: OVER }}>
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy || blocked}
          className="self-start rounded border border-rule px-4 py-2 text-sm hover:border-muted disabled:opacity-50"
        >
          {busy ? (setup ? "Encrypting and saving…" : "Unlocking…") : setup ? "Save to my site" : "Unlock"}
        </button>
      </form>
      {setup && hasData && (
        <p className="mt-6 text-xs text-muted">
          Shared computer?{" "}
          <button type="button" className="underline hover:text-foreground" onClick={onDiscard}>
            Remove this data from this browser
          </button>{" "}
          without saving it.
        </p>
      )}
      {!setup && (
        <p className="mt-6 text-xs text-muted">
          Forgot your passphrase, and no device remembers it?{" "}
          <button type="button" className="underline hover:text-foreground" onClick={onDelete}>
            Delete the saved data and start again
          </button>
          . Transactions can be re-imported from your bank files and profile.
        </p>
      )}
    </section>
  );
}

function VaultSettings({
  remembered,
  onChangePassphrase,
  onLock,
  onDelete,
  pendingCount,
}: {
  remembered: boolean;
  onChangePassphrase: (passphrase: string, remember: boolean) => Promise<void>;
  onLock: (discardUnsaved?: boolean) => Promise<void>;
  onDelete: () => void;
  pendingCount: () => number;
}) {
  const [open, setOpen] = useState(false);
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>, done: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg(done || null);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  async function lock() {
    setBusy(true);
    setMsg(null);
    try {
      await onLock();
    } catch (e) {
      const n = pendingCount();
      if (n && window.confirm(`${e instanceof Error ? e.message : String(e)} Lock anyway and lose ${n === 1 ? "it" : "them"}?`)) {
        await onLock(true).catch((err) => setMsg(err instanceof Error ? err.message : String(err)));
      } else if (!n) {
        setMsg(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-8">
      <h3 className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted">Passphrase & this device</h3>
      <p className="mt-2 text-sm text-muted">
        {remembered
          ? "This device remembers your passphrase, so the page opens without asking. Lock it on a shared device."
          : "This device asks for your passphrase each visit."}
      </p>
      <div className="mt-3 flex flex-wrap gap-3 text-sm">
        <button className="rounded border border-rule px-4 py-2 hover:border-muted" onClick={() => setOpen(!open)}>
          Change passphrase
        </button>
        <button
          className="rounded border border-rule px-4 py-2 hover:border-muted disabled:opacity-50"
          disabled={busy}
          onClick={lock}
        >
          Lock this device
        </button>
        <button className="rounded border border-rule px-4 py-2 hover:border-muted" onClick={onDelete}>
          Delete everything saved on the site
        </button>
      </div>
      {open && (
        <form
          className="mt-4 flex flex-col gap-3 sm:max-w-sm"
          onSubmit={(e) => {
            e.preventDefault();
            if (passphraseProblem(pass) || pass !== confirm) return;
            void run(async () => {
              await onChangePassphrase(pass, remembered);
              setPass("");
              setConfirm("");
              setOpen(false);
            }, "Passphrase changed. Older saved versions under the old passphrase were deleted from the site (Cloudflare's own database backups keep them for up to 30 days). Other devices will ask for the new one.");
          }}
        >
          <input type="text" name="username" autoComplete="username" value="ericlau.io finance" readOnly hidden />
          <NewPassphrase pass={pass} confirm={confirm} onPass={setPass} onConfirm={setConfirm} />
          <button
            type="submit"
            disabled={busy || passphraseProblem(pass) !== null || pass !== confirm}
            className="self-start rounded border border-rule px-4 py-2 text-sm hover:border-muted disabled:opacity-50"
          >
            {busy ? "Re-encrypting…" : "Save new passphrase"}
          </button>
        </form>
      )}
      {msg && <p className="mt-3 text-sm text-foreground/80">{msg}</p>}
    </div>
  );
}

function monthLabel(offset: number) {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() + offset);
  return d.toLocaleDateString("en-AU", { month: "short", year: "numeric" });
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

const HORIZONS = [6, 12, 24, 36, 60];
const LINE = "#60a5fa"; // savings balance
const DEBT = "#fb923c"; // debt still owed

function niceStep(raw: number) {
  const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  return [1, 2, 2.5, 5, 10].map((m) => m * pow).find((v) => v >= raw) ?? 10 * pow;
}

const toNum = (v: string) => {
  const n = parseAmount(v);
  return n === null || n < 0 ? undefined : n;
};

const yenFmt = new Intl.NumberFormat("en-AU", { maximumFractionDigits: 0 });
const yen = (n: number) => (Math.round(n) < 0 ? `−¥${yenFmt.format(-Math.round(n))}` : `¥${yenFmt.format(Math.round(n))}`);

/** What a plan has used: the hand count when there is one, else "Covered by separate fund" spending in its dates. */
/** Charges a plan names by description (`match`), from 60 days before it starts to its last day. */
function planMatched(plan: Plan, t: Txn) {
  const words = (plan.match ?? "").split("|").map((w) => normaliseDescription(w)).filter(Boolean);
  if (!words.length) return false;
  const earliest = new Date(Date.parse(`${plan.from}T00:00:00Z`) - 60 * 86_400_000).toISOString().slice(0, 10);
  return t.date >= earliest && t.date <= plan.to && words.some((w) => normaliseDescription(t.description).includes(w));
}

function planSpent(plan: Plan, txns: Txn[], profile: Profile, overrides: Record<string, string>) {
  if (typeof plan.spent === "number") return plan.spent;
  const cards = txns
    .filter(
      (t) =>
        t.kind === "spend" &&
        ((t.date >= plan.from && t.date <= plan.to && categorise(t, profile, overrides) === "separate") || planMatched(plan, t)),
    )
    .reduce((a, t) => a + t.amount, 0);
  const yenSpent = (plan.spends ?? []).reduce((a, x) => a + x.yen, 0);
  return cards + (plan.yenRate ? yenSpent / plan.yenRate : 0);
}

function PlanTable({ rows, total, totalLabel }: { rows: Plan["lines"]; total?: { aud: number; yen?: number }; totalLabel?: string }) {
  if (!rows?.length) return null;
  const hasYen = rows.some((r) => typeof r.yen === "number");
  return (
    <table className="mt-2 w-full max-w-2xl text-sm">
      <tbody className="divide-y divide-rule">
        {rows.map((r, i) => (
          <tr key={i}>
            <td className="py-1.5 pr-3 text-foreground/90">
              {r.label}
              {r.note && <span className="block text-xs text-muted">{r.note}</span>}
            </td>
            <td className="py-1.5 pr-3 text-right tabular-nums">{aud2.format(r.amount).replace(/\.00$/, "")}</td>
            {hasYen && <td className="py-1.5 text-right tabular-nums text-muted">{typeof r.yen === "number" ? yen(r.yen) : "—"}</td>}
          </tr>
        ))}
        {total && (
          <tr className="font-medium">
            <td className="py-1.5 pr-3">{totalLabel ?? "Total"}</td>
            <td className="py-1.5 pr-3 text-right tabular-nums">{aud2.format(total.aud).replace(/\.00$/, "")}</td>
            {hasYen && <td className="py-1.5 text-right tabular-nums">{typeof total.yen === "number" ? yen(total.yen) : ""}</td>}
          </tr>
        )}
      </tbody>
    </table>
  );
}

/**
 * A trip spent in yen, day by day: the daily money (rolling forward), today's allowance, the one-off lines
 * (experiences, trip buffer), and the yen card's balance against what's itemised.
 */
function YenDays({
  plan,
  perDayYen,
  today,
  onSpends,
}: {
  plan: Plan;
  perDayYen: number;
  today: string;
  /** Saves the plan's yen spends after a change made here. */
  onSpends?: (spends: PlanSpend[]) => void;
}) {
  const days = planDays(plan);
  const dateOf = (i: number) => new Date(Date.parse(`${plan.from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
  const all = Array.from({ length: days }, (_, i) => dateOf(i));
  const spends = plan.spends ?? [];
  const daily = spends.filter((x) => !x.extra);
  const extras = spends.filter((x) => x.extra);
  const sum = (xs: { yen: number }[]) => xs.reduce((a, x) => a + x.yen, 0);
  const on = (d: string) => sum(daily.filter((x) => x.date === d));
  const started = today >= plan.from;
  const ended = today > plan.to;
  const dayNow = started && !ended ? all.indexOf(today) + 1 : undefined;
  const before = (d: string) => sum(daily.filter((x) => x.date < d));
  // Today: the day's money plus whatever earlier days left unspent.
  const todayAllowance = dayNow ? perDayYen * dayNow - before(today) : undefined;
  const todaySpent = dayNow ? on(today) : 0;
  const daysLeft = dayNow ? days - dayNow + 1 : started ? 0 : days;
  const dailyLeft = perDayYen * days - sum(daily);
  const extraBudget = (plan.lines ?? []).reduce((a, l) => a + (l.yen ?? 0), 0);
  const extraSpent = sum(extras);
  const onCard = plan.yenLoaded !== undefined && plan.yenBalance !== undefined ? plan.yenLoaded - plan.yenBalance : undefined;
  const unlisted = onCard !== undefined ? onCard - sum(spends) : 0;
  const [picked, setPicked] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  // Removing asks for a second tap here, not a pop-up: the phone app's view may not show pop-ups.
  const [removing, setRemoving] = useState<number | null>(null);
  const shown = picked ?? (dayNow ? today : null);
  const label = "font-mono text-[10px] uppercase tracking-[0.18em] text-muted";
  const k = (n: number) => (Math.abs(n) >= 10000 ? `${(n / 1000).toFixed(0)}k` : yenFmt.format(Math.round(n)));
  if (!started && !spends.length && plan.yenBalance === undefined) return null;
  return (
    <div className="mt-4">
      <h3 className={label}>Day by day in yen · ¥{yenFmt.format(perDayYen)} a day, unspent rolls forward</h3>
      <div className="mt-2 flex flex-wrap gap-x-10 gap-y-3 text-sm tabular-nums">
        {todayAllowance !== undefined && (
          <div>
            <div className="text-muted">Today you can spend</div>
            <div className="text-2xl font-semibold" style={{ color: todayAllowance - todaySpent >= 0 ? GOOD : OVER }}>
              {yen(todayAllowance - todaySpent)}
            </div>
            <div className="text-xs text-muted">
              {yen(todaySpent)} spent of {yen(todayAllowance)}
            </div>
          </div>
        )}
        <div>
          <div className="text-muted">Daily money left</div>
          <div className="text-2xl font-semibold" style={{ color: dailyLeft >= 0 ? GOOD : OVER }}>
            {yen(dailyLeft)}
          </div>
          <div className="text-xs text-muted">
            {dayNow
              ? daysLeft > 1
                ? `for today and ${daysLeft - 1} more day${daysLeft === 2 ? "" : "s"}`
                : "for today"
              : !started
                ? `${days} days at ${yen(perDayYen)}`
                : "trip over"}
          </div>
        </div>
        {extraBudget > 0 && (
          <div>
            <div className="text-muted">Experiences + trip buffer</div>
            <div className="text-2xl font-semibold" style={{ color: extraBudget - extraSpent >= 0 ? GOOD : OVER }}>
              {yen(extraBudget - extraSpent)}
            </div>
            <div className="text-xs text-muted">
              {yen(extraSpent)} spent of {yen(extraBudget)}
            </div>
          </div>
        )}
        {plan.yenBalance !== undefined && (
          <div>
            <div className="text-muted">Yen card{plan.yenAsOf ? ` · ${short(plan.yenAsOf)}` : ""}</div>
            <div className="text-2xl font-semibold">{yen(plan.yenBalance)}</div>
            {plan.yenLoaded !== undefined && (
              <div className="text-xs text-muted">
                of {yen(plan.yenLoaded)} loaded
                {unlisted > 1 && ` · ${yen(unlisted)} not itemised yet`}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="mt-4 grid max-w-md grid-cols-7 gap-1 text-center text-[11px] tabular-nums">
        {all.map((d, i) => {
          const future = d > today;
          const spent = on(d);
          const allowance = perDayYen * (i + 1) - before(d);
          const over = !future && spent > allowance;
          return (
            <button
              key={d}
              onClick={() => {
                setPicked(picked === d ? null : d);
                setEditing(null);
              }}
              className={`rounded border px-0.5 py-1 ${d === shown ? "bg-foreground/10" : ""} ${d === today ? "border-foreground" : "border-rule"}`}
              aria-label={`${short(d)}: ${future ? "to come" : `¥${Math.round(spent)} spent`}`}
            >
              <div className="text-muted">{short(d)}</div>
              <div style={over ? { color: OVER } : undefined} className={future ? "text-muted" : "text-foreground/90"}>
                {future && !spent ? "·" : k(spent)}
              </div>
            </button>
          );
        })}
      </div>
      {shown && (
        <div className="mt-3 max-w-md text-sm">
          <div className="flex justify-between gap-4">
            <span className="text-foreground/90">{short(shown)}</span>
            <span className="tabular-nums">
              {yen(on(shown))}
              {extras.some((x) => x.date === shown) && (
                <span className="text-muted"> daily · {yen(sum(extras.filter((x) => x.date === shown)))} experiences</span>
              )}
            </span>
          </div>
          {spends.some((x) => x.date === shown) ? (
            <ul className="mt-1 text-muted">
              {spends.map((x, i) =>
                x.date !== shown ? null : (
                  <li key={i}>
                    <button
                      className="flex w-full justify-between gap-4 py-0.5 text-left"
                      disabled={!onSpends}
                      onClick={() => {
                        setEditing(editing === i ? null : i);
                        setRemoving(null);
                      }}
                    >
                      <span className="min-w-0 break-words">
                        {x.label ?? "Spending"}
                        {x.extra && " (experiences / buffer)"}
                      </span>
                      <span className="tabular-nums">{yen(x.yen)}</span>
                    </button>
                    {onSpends && editing === i && (
                      <div className="flex flex-wrap gap-x-5 gap-y-1 pb-1 text-xs">
                        <button
                          className="underline hover:text-foreground"
                          onClick={() => {
                            onSpends(spends.map((y, j) => (j === i ? { ...y, extra: !y.extra || undefined } : y)));
                            setEditing(null);
                          }}
                        >
                          {x.extra ? "Count it in the daily money" : "Move to experiences + buffer"}
                        </button>
                        <button
                          className="underline hover:text-foreground"
                          style={removing === i ? { color: OVER } : undefined}
                          onClick={() => {
                            if (removing !== i) return setRemoving(i);
                            onSpends(spends.filter((_, j) => j !== i));
                            setEditing(null);
                            setRemoving(null);
                          }}
                        >
                          {removing === i ? "Tap again to remove it" : "Remove"}
                        </button>
                      </div>
                    )}
                  </li>
                ),
              )}
            </ul>
          ) : (
            <p className="mt-1 text-muted">{shown > today ? "Still to come." : "Nothing itemised."}</p>
          )}
        </div>
      )}
      <p className="mt-2 text-xs text-muted">
        From the phone (Wise payments and Verify) and screenshots{onSpends ? ". Tap a payment to move it to experiences or remove it" : ""}.
      </p>
    </div>
  );
}

/** The trip under way today (a plan with daily money in yen), if any. */
function activeTrip(profile: Profile, today: string) {
  return (profile.plans ?? []).find(
    (p) => !p.closed && (p.daily ?? []).some((l) => typeof l.yen === "number") && today >= p.from && today <= p.to,
  );
}

/** While away: today's money in yen first, the full trip budget one tap away. */
function TripToday({
  plan,
  txns,
  profile,
  overrides,
  today,
  onPlan,
}: {
  plan: Plan;
  txns: Txn[];
  profile: Profile;
  overrides: Record<string, string>;
  today: string;
  onPlan?: (p: Plan) => void;
}) {
  const [open, setOpen] = useState(false);
  const perDayYen = (plan.daily ?? []).reduce((a, l) => a + (l.yen ?? 0), 0);
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
        {plan.name} · day {planDays({ from: plan.from, to: today })} of {planDays(plan)}
      </h2>
      <YenDays plan={plan} perDayYen={perDayYen} today={today} onSpends={onPlan && ((spends) => onPlan({ ...plan, spends }))} />
      <button className="mt-3 text-sm text-muted underline hover:text-foreground" onClick={() => setOpen(!open)}>
        {open ? `Hide the ${plan.name} budget` : `The full ${plan.name} budget`}
      </button>
      {open && (
        <div className="mt-4">
          <PlanCard p={plan} txns={txns} profile={profile} overrides={overrides} today={today} noDays />
        </div>
      )}
    </section>
  );
}

/**
 * What you owe (cards as the bank apps show them, and loans) and what you have (cash, money on its way, money
 * owed to you), side by side.
 */
function OweHave({ txns, profile, overrides, today }: { txns: Txn[]; profile: Profile; overrides: Record<string, string>; today: string }) {
  const c = cashPosition(txns, profile, today, overrides);
  const cash = profile.cash ?? {};
  const r2 = (n: number) => Math.round(n * 100) / 100;
  // The page leaves charges the separate fund pays out of each card; add them back to show what the app shows.
  const cards = c.cards.map((x) => {
    const a = cash.cards?.[x.source];
    const atReading = a && typeof a.read === "number" ? Math.max(0, a.read - a.amount) : 0;
    const since = a
      ? txns
          .filter((t) => t.source === x.source && t.kind === "spend" && t.date > a.asOf && t.date <= today && categorise(t, profile, overrides) === "separate")
          .reduce((s2, t) => s2 + t.amount, 0)
      : 0;
    const fund = r2(atReading + since);
    return { ...x, app: r2(x.owed + fund), fund };
  });
  const debts = [
    ...profile.debts.map((d) => ({ name: d.name, left: debtRemaining(d), payment: d.payment, note: "" })),
    ...(profile.billDebts ?? []).map((d) => ({
      name: d.name,
      left: billDebtLeft(d, today),
      payment: d.payment,
      note: ` in the ${d.bill ?? "regular"} bill (${d.day}${ordinal(d.day)})`,
    })),
  ].filter((d) => d.left > 0.005);
  const cardsTotal = cards.reduce((a, x) => a + x.app, 0);
  const owe = cardsTotal + debts.reduce((a, d) => a + d.left, 0);
  const incoming = cash.incoming ?? [];
  const inTotal = incoming.reduce((a, x) => a + x.amount, 0);
  const bankNow = c.bank?.now ?? 0;
  const have = bankNow + inTotal + c.owedToYou;
  const afterCards = have - cardsTotal;
  const label = "font-mono text-[11px] uppercase tracking-[0.18em] text-muted";
  const row = "flex justify-between gap-4";
  const signed = (n: number) => (n < 0 ? `−${money(-n)}` : money(n));
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      <div className="grid gap-8 sm:grid-cols-2">
        <div>
          <h2 className={label}>What you owe</h2>
          <div className="mt-1 text-3xl font-semibold tabular-nums">{money(owe)}</div>
          <ul className="mt-3 space-y-2 text-sm">
            {cards.map((x) => (
              <li key={x.source}>
                <div className={row}>
                  <span className="text-foreground/90">{CARD_LABELS[x.source] ?? x.source} card</span>
                  <span className="tabular-nums">{money(x.app)}</span>
                </div>
                <div className="text-xs" style={x.overdue || (x.statement > 0.005 && x.daysLeft <= 3) ? { color: OVER } : undefined}>
                  <span className={x.overdue || (x.statement > 0.005 && x.daysLeft <= 3) ? "" : "text-muted"}>
                    {x.overdue
                      ? `⚠ Statement overdue (was due ${short(x.due)})`
                      : x.statement > 0.005
                        ? `Pay the statement in full by ${short(x.due)}`
                        : `Nothing due now · next statement due ${short(x.next.due)}`}
                    {x.fund > 0.005 && ` · ${money(x.fund)} of it is covered by the separate fund`}
                  </span>
                </div>
              </li>
            ))}
            {debts.map((d) => (
              <li key={d.name} className={row}>
                <span className="text-foreground/90">
                  {d.name}{" "}
                  <span className="text-xs text-muted">
                    · {money(d.payment)} a month{d.note}
                  </span>
                </span>
                <span className="tabular-nums">{money(d.left)}</span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h2 className={label}>What you have</h2>
          <div className="mt-1 text-3xl font-semibold tabular-nums">{money(have)}</div>
          <ul className="mt-3 space-y-2 text-sm">
            <li>
              <div className={row}>
                <span className="text-foreground/90">Cash</span>
                <span className="tabular-nums">{money(bankNow)}</span>
              </div>
              {c.bank && (
                <div className="text-xs text-muted">
                  {(cash.pockets ?? []).map((x) => `${x.name} ${money(x.amount)}`).join(" · ")} on {short(c.bank.asOf)}
                  {Math.abs(c.bank.moved) > 0.5 && `, ${signed(c.bank.moved)} since`}
                </div>
              )}
            </li>
            {incoming.map((x) => (
              <li key={x.label} className={row}>
                <span className="text-foreground/90">
                  Coming in <span className="text-xs text-muted">· {x.label}</span>
                </span>
                <span className="tabular-nums">{money(x.amount)}</span>
              </li>
            ))}
            {c.owedToYou > 0 && (
              <li className={row}>
                <span className="text-foreground/90">Owed to you</span>
                <span className="tabular-nums">{money(c.owedToYou)}</span>
              </li>
            )}
            <li className={`${row} border-t border-rule pt-2 font-medium`}>
              <span>If the cards were paid off today</span>
              <span className="tabular-nums" style={{ color: afterCards >= 0 ? GOOD : OVER }}>
                {signed(afterCards)} left
              </span>
            </li>
          </ul>
          <p className="mt-2 text-xs text-muted">Loans are paid from each pay, so they&apos;re not taken off here.</p>
        </div>
      </div>
    </section>
  );
}

/** One line per plan (a trip, the sofa): where it stands, with the full budget one tap away. */
function PlansCompact({
  plans,
  txns,
  profile,
  overrides,
  today,
  skip,
  onPlan,
}: {
  plans: Plan[];
  txns: Txn[];
  profile: Profile;
  overrides: Record<string, string>;
  today: string;
  /** A plan already shown above (the trip under way). */
  skip?: string;
  onPlan?: (p: Plan) => void;
}) {
  const [shown, setShown] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  const open = plans.filter((p) => !p.closed && p.to >= today && p.id !== skip).sort((a, b) => a.from.localeCompare(b.from));
  const closed = plans.filter((p) => (p.closed || p.to < today) && p.id !== skip);
  if (!open.length && !closed.length) return null;
  const line = (p: Plan) => {
    const left = p.budget - planSpent(p, txns, profile, overrides);
    const perDayYen = (p.daily ?? []).every((l) => typeof l.yen === "number") && (p.daily ?? []).length
      ? (p.daily ?? []).reduce((a, l) => a + (l.yen ?? 0), 0)
      : undefined;
    const startsIn = Math.round((Date.parse(`${p.from}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
    const when = p.closed ? "closed" : startsIn > 0 && perDayYen ? `starts in ${startsIn} day${startsIn === 1 ? "" : "s"}` : `${short(p.from)} – ${short(p.to)}`;
    const money2 = left >= 0 ? `${money(left)} left of ${money(p.budget)}` : `⚠ ${money(-left)} over ${money(p.budget)}`;
    return { when, money: money2, perDayYen, over: left < 0 };
  };
  const list = (ps: Plan[]) => (
    <ul className="mt-3 divide-y divide-rule text-sm">
      {ps.map((p) => {
        const l = line(p);
        return (
          <li key={p.id} className="py-2">
            <button className="flex w-full flex-wrap items-baseline justify-between gap-2 text-left" onClick={() => setShown(shown === p.id ? null : p.id)}>
              <span className="text-foreground/90">
                {p.name} <span className="text-xs text-muted">· {l.when}</span>
              </span>
              <span className="tabular-nums" style={l.over ? { color: OVER } : undefined}>
                {l.money}
                {l.perDayYen && <span className="text-muted"> · ¥{yenFmt.format(l.perDayYen)} a day</span>}
                <span className="ml-2 text-muted">{shown === p.id ? "▴" : "▾"}</span>
              </span>
            </button>
            {shown === p.id && (
              <div className="mt-3">
                <PlanCard p={p} txns={txns} profile={profile} overrides={overrides} today={today} onPlan={onPlan} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">Plans · paid outside the monthly budget</h2>
      {list(open)}
      {closed.length > 0 && (
        <>
          <button className="mt-2 text-sm text-muted underline hover:text-foreground" onClick={() => setShowClosed(!showClosed)}>
            {showClosed ? "Hide finished plans" : `Finished plans (${closed.length})`}
          </button>
          {showClosed && list(closed)}
        </>
      )}
    </section>
  );
}

function PlanCard({
  p,
  txns,
  profile,
  overrides,
  today,
  onPlan,
  noDays,
}: {
  p: Plan;
  txns: Txn[];
  profile: Profile;
  overrides: Record<string, string>;
  today: string;
  onPlan?: (p: Plan) => void;
  /** The day-by-day yen view is already shown (the trip under way). */
  noDays?: boolean;
}) {
  const days = planDays(p);
  const spent = planSpent(p, txns, profile, overrides);
  const left = p.budget - spent;
  const perDay = (p.daily ?? []).reduce((a, l) => a + l.amount, 0);
  const perDayYen = (p.daily ?? []).every((l) => typeof l.yen === "number")
    ? (p.daily ?? []).reduce((a, l) => a + (l.yen ?? 0), 0)
    : undefined;
  const oneOffs = (p.lines ?? []).reduce((a, l) => a + l.amount, 0);
  const oneOffsYen = (p.lines ?? []).filter((l) => typeof l.yen === "number").reduce((a, l) => a + (l.yen ?? 0), 0);
  const dayNow = today >= p.from && today <= p.to ? planDays({ from: p.from, to: today }) : undefined;
  // Check-ins: the daily money spent by the end of every few days, and the last day.
  const marks = perDayYen
    ? Array.from(new Set([...Array.from({ length: Math.floor(days / 3) }, (_, i) => (i + 1) * 3), days])).filter((d) => d <= days)
    : [];
  const dateOf = (d: number) => {
    const x = new Date(Date.parse(`${p.from}T00:00:00Z`) + (d - 1) * 86_400_000);
    return x.toISOString().slice(0, 10);
  };
  return (
    <div key={p.id}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-base text-foreground/90">
          {p.name}
          {p.closed && <span className="ml-2 font-mono text-[11px] uppercase tracking-[0.14em] text-muted">closed</span>}
        </span>
        <span className="text-muted">
          {short(p.from)} – {short(p.to)} · {days} day{days === 1 ? "" : "s"}
          {dayNow && ` · today is day ${dayNow}`}
        </span>
      </div>
      <p className="mt-1 text-sm">
        Budget <span className="tabular-nums">{money(p.budget)}</span> · used{" "}
        <span className="tabular-nums">{aud2.format(spent)}</span>
        {p.spentAsOf && <span className="text-muted"> (to {short(p.spentAsOf)})</span>} ·{" "}
        {left >= 0 ? (
          <span className="tabular-nums" style={{ color: GOOD }}>
            {aud2.format(left)} left
          </span>
        ) : (
          <span className="tabular-nums" style={{ color: OVER }}>
            ⚠ {aud2.format(-left)} over
          </span>
        )}
        {typeof p.spent !== "number" && !p.closed && (
          <span className="block text-xs text-muted">
            Counts charges marked &ldquo;Covered by separate fund&rdquo; in these dates
            {p.match ? ` and charges at ${p.match.split("|").join(", ")}` : ""}
            {p.yenRate ? ", plus yen spending from the yen card" : ""}.
          </span>
        )}
      </p>
      {perDay > 0 && (
        <>
          <h3 className="mt-4 text-xs uppercase tracking-[0.14em] text-muted">Every day</h3>
          <PlanTable rows={p.daily} total={{ aud: perDay, yen: perDayYen }} totalLabel="Per day" />
          <p className="mt-1 text-sm text-muted">
            × {days} days = <span className="tabular-nums text-foreground/90">{money(perDay * days)}</span>
            {perDayYen !== undefined && ` (${yen(perDayYen * days)})`}. Unspent money rolls into the next day.
          </p>
        </>
      )}
      {oneOffs > 0 && (
        <>
          <h3 className="mt-4 text-xs uppercase tracking-[0.14em] text-muted">On top of the daily money</h3>
          <PlanTable rows={p.lines} total={{ aud: oneOffs, yen: oneOffsYen || undefined }} />
        </>
      )}
      {perDay > 0 && (
        <p className="mt-3 text-sm">
          Whole plan: <span className="tabular-nums">{money(perDay * days + oneOffs)}</span> of{" "}
          <span className="tabular-nums">{money(p.budget)}</span>
          {p.yenRate && <span className="text-muted"> · yen at ~¥{p.yenRate} per dollar</span>}
        </p>
      )}
      {perDayYen !== undefined && !p.closed && !noDays && (
        <YenDays plan={p} perDayYen={perDayYen} today={today} onSpends={onPlan && ((spends) => onPlan({ ...p, spends }))} />
      )}
      {marks.length > 0 && perDayYen !== undefined && !p.closed && (
        <>
          <h3 className="mt-4 text-xs uppercase tracking-[0.14em] text-muted">Check-ins · daily money spent by the end of</h3>
          <ul className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-sm">
            {marks.map((d) => (
              <li key={d} className={dayNow === d ? "text-foreground" : "text-foreground/80"}>
                {short(dateOf(d))} (day {d}): <span className="tabular-nums">{yen(perDayYen * d)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {p.notes?.length ? (
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-muted">
          {p.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function DebtsSection({ profile, period, onChange }: { profile: Profile; period: Period; onChange: (p: Profile) => void }) {
  const [other, setOther] = useState<Record<number, string>>({});
  const setDebt = (i: number, d: Debt) => onChange({ ...profile, debts: profile.debts.map((x, j) => (j === i ? d : x)) });
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">Debts · flexible this month</h2>
      <p className="mt-2 max-w-2xl text-sm text-muted">
        Repayments are planned, not fixed. In a tight month, pay less or skip — the balance only drops by what you
        actually pay, and the payoff date moves out.
      </p>
      <ul className="mt-4 divide-y divide-rule text-sm">
        {profile.debts.map((d, i) => {
          const left = debtRemaining(d);
          const logged = debtLogged(d, period);
          const { payments } = debtPayoff(d);
          const due = Math.min(d.payment, left);
          const finish = Number.isFinite(payments) ? monthLabel((logged !== undefined ? 1 : 0) + payments - 1) : "never";
          return (
            <li key={`${i}-${d.name}`} className="py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-base text-foreground/90">{d.name}</span>
                <span className="text-muted">
                  {left > 0
                    ? `${money(left)} left · usually ${money(d.payment)}/mo · ${payments} payment${payments === 1 ? "" : "s"} to go (last ${finish})`
                    : "✓ paid off"}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {logged !== undefined ? (
                  <>
                    <span className="text-foreground/90">
                      {logged > 0 ? `✓ Paid ${aud2.format(logged)} this month` : "Skipped this month"}
                    </span>
                    <button className="text-muted underline hover:text-foreground" onClick={() => setDebt(i, logDebt(d, period, null))}>
                      Undo
                    </button>
                  </>
                ) : left > 0 ? (
                  <>
                    <button
                      className="rounded border border-rule px-3 py-1 hover:border-muted"
                      onClick={() => setDebt(i, logDebt(d, period, due))}
                    >
                      Paid {money(due)}
                    </button>
                    <input
                      inputMode="decimal"
                      placeholder="Other amount"
                      aria-label={`Other amount paid on ${d.name}`}
                      className="w-32 rounded border border-rule bg-background px-2 py-1"
                      value={other[i] ?? ""}
                      onChange={(e) => setOther({ ...other, [i]: e.target.value })}
                    />
                    <button
                      className="rounded border border-rule px-3 py-1 hover:border-muted"
                      onClick={() => {
                        const n = toNum(other[i] ?? "");
                        if (n === undefined) return;
                        setDebt(i, logDebt(d, period, Math.min(n, left)));
                        setOther({ ...other, [i]: "" });
                      }}
                    >
                      Log
                    </button>
                    <button
                      className="rounded border border-rule px-3 py-1 text-muted hover:border-muted"
                      onClick={() => setDebt(i, logDebt(d, period, 0))}
                    >
                      Skip this month
                    </button>
                  </>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function DebtEditor({ profile, onChange }: { profile: Profile; onChange: (p: Profile) => void }) {
  const update = (i: number, patch: Partial<Debt>) =>
    onChange({ ...profile, debts: profile.debts.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
  return (
    <div className="mt-8">
      <h3 className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted">Debts</h3>
      <p className="mt-1 text-xs text-muted">
        &ldquo;Owed when added&rdquo; is the balance on the day you add the debt; repayments you log come off it.
      </p>
      {profile.debts.map((d, i) => (
        <div key={`${i}-${d.name}`} className="mt-3 grid items-end gap-3 text-sm sm:grid-cols-4">
          <label className="flex flex-col gap-1">
            <span className="text-muted">Name</span>
            <input
              className="rounded border border-rule bg-background px-3 py-2"
              defaultValue={d.name}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v === d.name) return;
                // Debts are matched by name when syncing, so two can't share one.
                if (!v || profile.debts.some((x, j) => j !== i && x.name === v)) {
                  if (v) window.alert(`You already have a debt called “${v}”.`);
                  e.target.value = d.name;
                  return;
                }
                update(i, { name: v });
              }}
            />
          </label>
          <Field label="Owed when added" value={d.balance} onChange={(v) => update(i, { balance: toNum(v) ?? 0 })} />
          <Field label="Usual monthly repayment" value={d.payment} onChange={(v) => update(i, { payment: toNum(v) ?? 0 })} />
          <button
            className="rounded border border-rule px-3 py-2 text-muted hover:border-muted"
            onClick={() => onChange({ ...profile, debts: profile.debts.filter((_, j) => j !== i) })}
          >
            Remove
          </button>
        </div>
      ))}
      <button
        className="mt-3 rounded border border-rule px-3 py-2 text-sm hover:border-muted"
        onClick={() => {
          const names = new Set(profile.debts.map((d) => d.name));
          let n = profile.debts.length + 1;
          while (names.has(`Debt ${n}`)) n++;
          onChange({ ...profile, debts: [...profile.debts, { name: `Debt ${n}`, balance: 0, payment: 0, log: [] }] });
        }}
      >
        Add debt
      </button>
    </div>
  );
}

function SavingsSection({
  profile,
  onChange,
  pace,
  fromPay,
}: {
  profile: Profile;
  onChange: (p: Profile) => void;
  pace: number | null;
  /** Leftover pay rolled into savings so far, and this period's leftover (it joins when the period ends). */
  fromPay?: { rolled: number; current: number; currentEnd: string };
}) {
  const plan = planFor(profile);
  const goals = savingsGoals(profile);
  const [monthly, setMonthly] = useState<number>(profile.savingsTarget ?? 0);
  const [months, setMonths] = useState(24);
  const [rollover, setRollover] = useState(true);
  const hasDebt = profile.debts.some((d) => debtRemaining(d) > 0);
  const start = (profile.startingSavings ?? 0) + Math.max(0, fromPay?.rolled ?? 0);
  const proj = project({
    start,
    monthly,
    months,
    annualRate: profile.interestRate,
    buffer: goals.buffer,
    emergency: goals.emergency,
    debts: profile.debts,
    rollover,
  });
  const end = proj.points[proj.points.length - 1];
  const milestone = (m: number | null) =>
    m === null ? `not within ${months} months` : m === 0 ? "already there" : `${monthLabel(m)} (${m} month${m === 1 ? "" : "s"})`;
  const num = (v: string) => {
    const n = parseAmount(v);
    return n === null ? undefined : n;
  };
  const bufferHave = Math.min(start, goals.buffer);

  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">Savings &amp; buffer</h2>
      <p className="mt-2 max-w-2xl text-sm text-muted leading-relaxed">
        Step 1 is a buffer of one month&apos;s spending ({money(goals.buffer)}). Once it&apos;s full, each payday&apos;s
        money goes into the buffer and you spend last month&apos;s pay — so you never borrow from next month. Step 2 is
        an emergency fund ({money(goals.emergency)}) on top. After that, savings are free for goals.
      </p>

      <div className="mt-5 max-w-xl">
        <div className="flex justify-between text-sm">
          <span className="text-foreground/90">Buffer</span>
          <span className="text-muted">
            {money(bufferHave)} of {money(goals.buffer)}
            {bufferHave >= goals.buffer ? " · ✓ full — spend last month's pay" : ` · ${money(goals.buffer - bufferHave)} to go`}
          </span>
        </div>
        <div className="relative mt-2 h-2 rounded-full bg-rule" title={`Buffer ${money(bufferHave)} of ${money(goals.buffer)}`}>
          <div
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: `${goals.buffer ? (bufferHave / goals.buffer) * 100 : 0}%`, background: LINE }}
          />
        </div>
        {fromPay && (
          <p className="mt-2 text-sm text-muted">
            Whatever is left of each pay becomes savings.
            {fromPay.rolled !== 0 && ` ${money(fromPay.rolled)} so far from past pay periods.`} This period:{" "}
            {fromPay.current >= 0 ? `${money(fromPay.current)} left now` : `${money(-fromPay.current)} over`}; what&apos;s
            left on {short(fromPay.currentEnd)} rolls in.
          </p>
        )}
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-4 text-sm">
        <label className="flex flex-col gap-1">
          <span className="text-muted">{fromPay ? "Saved before tracking" : "Saved so far"}</span>
          <input
            inputMode="decimal"
            className="rounded border border-rule bg-background px-3 py-2"
            key={String(profile.startingSavings ?? "")}
            defaultValue={profile.startingSavings ?? ""}
            onBlur={(e) => {
              if (e.target.value !== String(profile.startingSavings ?? "")) {
                onChange({ ...profile, startingSavings: Math.max(0, num(e.target.value) ?? 0) });
              }
            }}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted">Save each month</span>
          <input
            inputMode="decimal"
            className="rounded border border-rule bg-background px-3 py-2"
            value={Number.isFinite(monthly) ? Math.round(monthly * 100) / 100 : 0}
            onChange={(e) => setMonthly(num(e.target.value) ?? 0)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted">Over</span>
          <select
            className="rounded border border-rule bg-background px-3 py-2"
            value={months}
            onChange={(e) => setMonths(Number(e.target.value))}
          >
            {HORIZONS.map((h) => (
              <option key={h} value={h}>
                {h} months ({monthLabel(h)})
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted">Interest % p.a. (optional)</span>
          <input
            inputMode="decimal"
            className="rounded border border-rule bg-background px-3 py-2"
            key={String(profile.interestRate ?? "")}
            defaultValue={profile.interestRate ?? ""}
            onBlur={(e) => {
              if (e.target.value !== String(profile.interestRate ?? "")) onChange({ ...profile, interestRate: num(e.target.value) });
            }}
          />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap gap-2 text-xs">
        <button
          className="rounded border border-rule px-3 py-1 hover:border-muted"
          onClick={() => setMonthly(plan.savings)}
        >
          My plan: {money(plan.savings)}/mo
        </button>
        {plan.unallocated >= 1 && (
          <button
            className="rounded border border-rule px-3 py-1 hover:border-muted"
            onClick={() => setMonthly(plan.savings + plan.unallocated)}
            title="If the unallocated part of pay also went to savings"
          >
            Plan + unallocated: {money(plan.savings + plan.unallocated)}/mo
          </button>
        )}
        {pace !== null && (
          <button
            className="rounded border border-rule px-3 py-1 hover:border-muted"
            onClick={() => setMonthly(pace)}
            title="Average of pay minus spending over the last 3 finished months"
          >
            If nothing changes: {money(pace)}/mo
          </button>
        )}
      </div>

      {hasDebt && (
        <label className="mt-3 flex items-center gap-2 text-sm text-muted">
          <input type="checkbox" checked={rollover} onChange={(e) => setRollover(e.target.checked)} />
          When a debt is paid off, move its repayment into savings
        </label>
      )}

      <ProjectionChart points={proj.points} buffer={goals.buffer} emergency={goals.buffer + goals.emergency} />

      <ul className="mt-4 space-y-1 text-sm">
        <li>
          <span className="text-muted">Buffer ({money(goals.buffer)}) reached: </span>
          {milestone(proj.bufferMonth)}
        </li>
        <li>
          <span className="text-muted">Buffer + emergency fund ({money(goals.buffer + goals.emergency)}) reached: </span>
          {milestone(proj.emergencyMonth)}
        </li>
        {hasDebt && (
          <li>
            <span className="text-muted">Debt-free (paying the usual amount each month): </span>
            {milestone(proj.debtFreeMonth)}
          </li>
        )}
        <li>
          <span className="text-muted">By {monthLabel(months)}: </span>
          <span className="text-foreground/90 font-medium">{money(end.balance)}</span>
          <span className="text-muted">
            {" "}
            ({money(start)} now{" "}
            {end.contributed >= 0 ? `+ ${money(end.contributed)} saved` : `− ${money(-end.contributed)} shortfall`}
            {end.interest > 0.5 ? ` + ${money(end.interest)} interest` : ""})
          </span>
        </li>
        {monthly <= 0 && (
          <li style={{ color: OVER }}>⚠ At this rate savings don&apos;t grow — spending is using up the whole pay.</li>
        )}
      </ul>
      <details className="mt-4 text-sm">
        <summary className="cursor-pointer text-muted">Show as table</summary>
        <table className="mt-3 tabular-nums">
          <tbody className="divide-y divide-rule">
            {proj.points
              .filter((p) => p.month % (months > 24 ? 6 : 3) === 0)
              .map((p) => (
                <tr key={p.month}>
                  <td className="py-1 pr-8 text-muted">{p.month === 0 ? "Now" : monthLabel(p.month)}</td>
                  <td className="py-1 text-right">{money(p.balance)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}

function ProjectionChart({
  points,
  buffer,
  emergency,
}: {
  points: { month: number; balance: number; debt: number }[];
  buffer: number;
  emergency: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const showDebt = points.some((p) => p.debt > 0);
  const [hover, setHover] = useState<number | null>(null);
  const H = 220;
  const pad = { l: 56, r: 16, t: 12, b: 28 };
  const w = Math.max(width - pad.l - pad.r, 10);
  const h = H - pad.t - pad.b;
  const balances = points.map((p) => p.balance);
  const raw = { max: Math.max(...balances, ...points.map((p) => p.debt), emergency, 1), min: Math.min(0, ...balances) };
  const step = niceStep((raw.max - raw.min) / 4);
  const yMax = Math.ceil(raw.max / step) * step;
  const yMin = Math.floor(raw.min / step) * step;
  const n = points.length - 1;
  const x = (m: number) => pad.l + (n ? (m / n) * w : 0);
  const y = (v: number) => pad.t + h - ((v - yMin) / (yMax - yMin)) * h;
  const ticks = Array.from({ length: Math.round((yMax - yMin) / step) + 1 }, (_, i) => yMin + step * i);
  const xStep = n <= 12 ? 3 : n <= 36 ? 6 : 12;
  const line = (get: (p: (typeof points)[number]) => number) =>
    points.map((p, i) => `${i ? "L" : "M"}${x(p.month).toFixed(1)},${y(get(p)).toFixed(1)}`).join("");
  const kfmt = (v: number) => {
    const a = Math.abs(v);
    const body = a >= 1000 ? `$${+(a / 1000).toFixed(a % 1000 ? 1 : 0)}k` : `$${Math.round(a)}`;
    return v < 0 ? `−${body}` : body;
  };
  const hp = hover !== null ? points[hover] : null;

  return (
    <div ref={ref} className="relative mt-6 w-full">
      {showDebt && (
        <div className="mb-2 flex gap-5 text-xs text-muted">
          <span className="flex items-center gap-2">
            <span className="inline-block h-0.5 w-4" style={{ background: LINE }} /> Savings
          </span>
          <span className="flex items-center gap-2">
            <span className="inline-block h-0.5 w-4" style={{ background: DEBT }} /> Debt owed
          </span>
        </div>
      )}
      {width > 0 && (
        <svg
          width={width}
          height={H}
          role="img"
          aria-label="Projected savings balance by month"
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const m = Math.round(((e.clientX - rect.left - pad.l) / w) * n);
            setHover(m >= 0 && m <= n ? m : null);
          }}
          onMouseLeave={() => setHover(null)}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={pad.l + w} y1={y(t)} y2={y(t)} stroke="var(--rule)" />
              <text x={pad.l - 8} y={y(t) + 4} textAnchor="end" fontSize="11" fill="var(--muted)">
                {kfmt(t)}
              </text>
            </g>
          ))}
          {points
            .filter((p) => p.month % xStep === 0)
            .map((p) => (
              <text
                key={p.month}
                x={x(p.month)}
                y={H - 8}
                textAnchor={p.month === 0 ? "start" : p.month === n ? "end" : "middle"}
                fontSize="11"
                fill="var(--muted)"
              >
                {p.month === 0 ? "Now" : monthLabel(p.month)}
              </text>
            ))}
          {[
            { v: buffer, label: `Buffer ${kfmt(buffer)}` },
            { v: emergency, label: `+ Emergency ${kfmt(emergency)}` },
          ].map((g) => (
            <g key={g.label}>
              <line
                x1={pad.l}
                x2={pad.l + w}
                y1={y(g.v)}
                y2={y(g.v)}
                stroke="var(--muted)"
                strokeDasharray="4 4"
              />
              <text x={pad.l + 4} y={y(g.v) - 5} fontSize="11" fill="var(--muted)">
                {g.label}
              </text>
            </g>
          ))}
          {showDebt && <path d={line((p) => p.debt)} fill="none" stroke={DEBT} strokeWidth={2} strokeLinejoin="round" />}
          <path d={line((p) => p.balance)} fill="none" stroke={LINE} strokeWidth={2} strokeLinejoin="round" />
          {hp && (
            <g>
              <line x1={x(hp.month)} x2={x(hp.month)} y1={pad.t} y2={pad.t + h} stroke="var(--muted)" />
              {showDebt && (
                <circle cx={x(hp.month)} cy={y(hp.debt)} r={4} fill={DEBT} stroke="var(--background)" strokeWidth={2} />
              )}
              <circle cx={x(hp.month)} cy={y(hp.balance)} r={4} fill={LINE} stroke="var(--background)" strokeWidth={2} />
            </g>
          )}
        </svg>
      )}
      {hp && (
        <div
          className="pointer-events-none absolute top-0 rounded border border-rule bg-background px-2 py-1 text-xs"
          style={{ left: Math.min(Math.max(x(hp.month) - 60, 0), Math.max(width - 150, 0)) }}
        >
          <div className="text-muted">{hp.month === 0 ? "Now" : monthLabel(hp.month)}</div>
          <div className="text-foreground">Savings {money(hp.balance)}</div>
          {showDebt && <div className="text-foreground">Debt owed {money(hp.debt)}</div>}
        </div>
      )}
    </div>
  );
}

function ordinal(n: number) {
  if (n % 100 >= 11 && n % 100 <= 13) return "th";
  return ["th", "st", "nd", "rd"][n % 10] ?? "th";
}

const longDay = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const inDays = (n: number) => (n === 0 ? "today" : n === 1 ? "tomorrow" : n < 0 ? `${-n} day${n === -1 ? "" : "s"} ago` : `in ${n} days`);

/**
 * Bank balance against the cards: what's still owed on each statement and when it's due (paying the
 * statement in full by then avoids interest), whether the bank covers it, and what's building up next.
 */
function CashPanel({
  txns,
  profile,
  overrides,
  onChange,
  nextPay,
  planned,
  pay,
}: {
  txns: Txn[];
  profile: Profile;
  overrides: Record<string, string>;
  onChange: (p: Profile) => void;
  nextPay: string;
  planned: number;
  pay: number;
}) {
  const today = todayIso();
  const c = cashPosition(txns, profile, today, overrides);
  const cash = profile.cash ?? {};
  const [editing, setEditing] = useState(!cash.bank);
  const [details, setDetails] = useState(false);
  const blankCard = (k: string) => ({
    owed: cash.cards?.[k]?.amount?.toString() ?? "",
    statement: cash.cards?.[k]?.statement?.toString() ?? "",
    due: cash.cards?.[k]?.due ?? "",
    closeDay: String(cash.cards?.[k]?.closeDay ?? CARD_DEFAULTS[k]?.closeDay ?? 1),
  });
  const [form, setForm] = useState(() => ({
    pockets: (cash.pockets?.length
      ? cash.pockets.map((x) => ({ name: x.name, amount: x.amount.toString() }))
      : [{ name: "CommBank", amount: cash.bank?.amount?.toString() ?? "" }]) as { name: string; amount: string }[],
    owedToYou: cash.owedToYou?.toString() ?? "",
    cards: { nab: blankCard("nab"), amex: blankCard("amex") } as Record<string, ReturnType<typeof blankCard>>,
  }));
  const setCard = (k: string, patch: Partial<ReturnType<typeof blankCard>>) =>
    setForm((f) => ({ ...f, cards: { ...f.cards, [k]: { ...f.cards[k], ...patch } } }));
  function save() {
    const num = (v: string) => {
      const n = parseAmount(v);
      return n === null ? undefined : Math.abs(n);
    };
    const next: CashAnchors = { cards: {} };
    const pockets = form.pockets
      .map((x) => ({ name: x.name.trim() || "Cash", amount: parseAmount(x.amount) }))
      .filter((x): x is { name: string; amount: number } => x.amount !== null);
    if (pockets.length) {
      next.bank = { amount: Math.round(pockets.reduce((t, x) => t + x.amount, 0) * 100) / 100, asOf: today };
      next.pockets = pockets;
    }
    for (const [k, v] of Object.entries(form.cards)) {
      const owed = num(v.owed);
      if (owed === undefined) continue;
      const st = num(v.statement);
      const day = Math.round(Number(v.closeDay));
      next.cards![k] = {
        amount: owed,
        asOf: today,
        ...(st !== undefined ? { statement: st } : {}),
        ...(day >= 1 && day <= 31 ? { closeDay: day } : {}),
      };
    }
    const owedToYou = num(form.owedToYou);
    if (owedToYou) next.owedToYou = owedToYou;
    onChange({ ...profile, cash: next });
    setEditing(false);
  }
  const signed = (n: number) => (n < 0 ? `−${money(-n)}` : money(n));
  const ready = !!c.bank && c.cards.length > 0;
  const afterPay = ready ? c.net! + pay - planned : 0;
  const input = "rounded border border-rule bg-background px-3 py-2";
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      {/* The number that matters most: after paying every statement that's due, how short (or how much spare). */}
      {ready && (
        <div className="mb-5">
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
            {(c.usable ?? 0) < 0 ? "After paying what's due, you'd still be short by" : "After paying what's due, you'd have spare"}
          </p>
          <p className="mt-1 text-4xl sm:text-6xl font-semibold tracking-tight tabular-nums" style={(c.usable ?? 0) < 0 ? { color: OVER } : undefined}>
            {money(Math.abs(c.usable ?? 0))}
          </p>
          <p className="mt-1 text-sm text-muted">
            {money(c.bank!.now)} cash − {money(c.dues.reduce((x, d) => x + d.amount, 0))} in statements due
            {c.owedToYou > 0 && `. If you're paid back the ${money(c.owedToYou)} owed to you: ${(c.usable ?? 0) + c.owedToYou < 0 ? `short by ${money(-((c.usable ?? 0) + c.owedToYou))}` : `${money((c.usable ?? 0) + c.owedToYou)} spare`}`}
          </p>
        </div>
      )}

      {/* The warning that matters most: what's still owed on each statement, by when, and whether the bank covers it. */}
      {ready &&
        c.dues.map((d) => {
          const isShort = d.bankAfter !== undefined && d.bankAfter < 0;
          const urgent = d.overdue || isShort || d.daysLeft <= 3;
          return (
            <div
              key={d.source}
              role="alert"
              className="mb-3 rounded border px-4 py-3"
              style={{ borderColor: urgent ? OVER : "#f59e0b", background: urgent ? "rgba(248,113,113,0.08)" : "rgba(245,158,11,0.08)" }}
            >
              <p className="text-base font-medium" style={{ color: urgent ? OVER : "#f59e0b" }}>
                {d.overdue ? "⚠ Overdue: " : "⚠ "}Still owe {money(d.amount)} to {CARD_LABELS[d.source] ?? d.source} — due{" "}
                {longDay(d.due)} ({inDays(d.daysLeft)}){!d.overdue && d.due < nextPay ? `, before your next pay on ${short(nextPay)}` : ""}
              </p>
              <p className="mt-1 text-sm text-foreground/80">
                {d.overdue
                  ? "Interest is now being charged on this statement. Pay it as soon as you can."
                  : isShort
                    ? `Your cash can't cover this: ${money(-d.bankAfter!)} short. Pay the full amount by the due date to avoid interest.`
                    : `Your cash covers it, leaving ${money(d.bankAfter ?? 0)} after this payment. Pay in full by the due date to stay interest-free.`}
              </p>
            </div>
          );
        })}
      {ready && c.dues.length === 0 && (
        <p className="mb-3 text-sm text-muted">✓ Every card statement is paid. Nothing due right now.</p>
      )}

      {ready && !details ? null : (
        <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">Cash position · right now</h2>
      )}
      {ready && !details ? null : ready ? (
        <>
          <div className="mt-4 grid grid-cols-2 md:grid-cols-4 gap-6">
            <Tile
              label="Cash I have now"
              value={money(c.bank!.now)}
              note={`${(profile.cash?.pockets ?? []).map((x) => `${x.name} ${money(x.amount)}`).join(" + ") || "entered"} on ${short(c.bank!.asOf)}${c.bank!.moved ? `, ${signed(c.bank!.moved)} since` : ""}`}
            />
            <Tile
              label="Due on statements"
              value={money(c.dues.reduce((x, d) => x + d.amount, 0))}
              note={c.dues.length ? c.dues.map((d) => `${CARD_LABELS[d.source] ?? d.source} by ${short(d.due)}`).join(" · ") : "all paid"}
            />
            <Tile
              label="Owed on cards in total"
              value={money(c.owed)}
              note={c.net! >= 0 ? `your cash covers it all, ${money(c.net!)} spare` : `${money(-c.net!)} more than you have, incl. next statements`}
              warn={c.net! < 0}
            />
            <Tile label="After next pay" value={signed(afterPay)} note={`if everything owed is paid · pay ${money(pay)} − repayments & savings ${money(planned)}`} warn={afterPay < 0} />
          </div>
          <ul className="mt-4 space-y-1 text-sm text-muted">
            {c.cards.map((x) => (
              <li key={x.source}>
                <span className="text-foreground/90">{CARD_LABELS[x.source] ?? x.source}</span>: {money(x.owed)} owed ·{" "}
                {x.statement > 0.005 ? `${money(x.statement)} due ${short(x.due)}` : "statement paid"} · next statement (closes{" "}
                {short(x.next.closes)}, due {short(x.next.due)}): {money(x.next.amount)} so far
              </li>
            ))}
            <li className="text-xs">
              Paying each statement in full by its due date keeps the card interest-free; spending after a statement closes is due on the next one.
              New spending and repayments since {short(c.bank!.asOf)} come in from your phone and imports. Update balances whenever you check your apps.
            </li>
          </ul>
        </>
      ) : (
        <p className="mt-3 text-sm text-muted">
          Enter the cash you have now (add each account or stash; they&apos;re summed) and, for each card, what the app shows: total owed and the statement amount still to pay. Due dates follow each card&apos;s statement cycle (closing day + 14 days).
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-x-5 text-sm">
        {ready && (
          <button className="text-muted underline hover:text-foreground" onClick={() => setDetails(!details)}>
            {details ? "Hide cash details" : "Cash details"}
          </button>
        )}
        <button className="text-muted underline hover:text-foreground" onClick={() => setEditing(!editing)}>
          {editing ? "Cancel" : "Update balances"}
        </button>
      </div>
      {editing && (
        <form
          className="mt-4 grid gap-4 text-sm sm:grid-cols-3 max-w-4xl"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-2">
              <span className="text-muted">Cash I have now (each account or stash)</span>
              {form.pockets.map((x, i) => (
                <div key={i} className="flex gap-2">
                  <input
                    className={`${input} w-28`}
                    value={x.name}
                    placeholder="Where"
                    onChange={(e) => setForm({ ...form, pockets: form.pockets.map((y, j) => (j === i ? { ...y, name: e.target.value } : y)) })}
                  />
                  <input
                    inputMode="decimal"
                    className={`${input} min-w-0 flex-1`}
                    value={x.amount}
                    placeholder="0.00"
                    onChange={(e) => setForm({ ...form, pockets: form.pockets.map((y, j) => (j === i ? { ...y, amount: e.target.value } : y)) })}
                  />
                  {form.pockets.length > 1 && (
                    <button
                      type="button"
                      className="text-muted hover:text-foreground"
                      aria-label={`Remove ${x.name || "this"}`}
                      onClick={() => setForm({ ...form, pockets: form.pockets.filter((_, j) => j !== i) })}
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
              <div className="flex items-center justify-between">
                <button
                  type="button"
                  className="text-muted underline hover:text-foreground"
                  onClick={() => setForm({ ...form, pockets: [...form.pockets, { name: "", amount: "" }] })}
                >
                  + Add another
                </button>
                <span>
                  Total{" "}
                  <span className="font-medium">
                    {money(form.pockets.reduce((t, x) => t + (parseAmount(x.amount) ?? 0), 0))}
                  </span>
                </span>
              </div>
            </div>
            <label className="flex flex-col gap-1">
              <span className="text-muted">Owed to you (e.g. supplementary cards)</span>
              <input inputMode="decimal" className={input} value={form.owedToYou} onChange={(e) => setForm({ ...form, owedToYou: e.target.value })} />
            </label>
          </div>
          {(["nab", "amex"] as const).map((k) => (
            <div key={k} className="flex flex-col gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-muted">{CARD_LABELS[k]}: total owed today (incl. pending)</span>
                <input inputMode="decimal" className={input} value={form.cards[k].owed} onChange={(e) => setCard(k, { owed: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-muted">{CARD_LABELS[k]}: statement still to pay (0 if paid)</span>
                <input inputMode="decimal" className={input} value={form.cards[k].statement} onChange={(e) => setCard(k, { statement: e.target.value })} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-muted">{CARD_LABELS[k]}: statement closes on day (due 14 days later)</span>
                <input inputMode="numeric" className={input} value={form.cards[k].closeDay} onChange={(e) => setCard(k, { closeDay: e.target.value })} />
              </label>
            </div>
          ))}
          <button type="submit" className="self-end rounded border border-rule px-4 py-2 hover:border-muted sm:col-span-3 sm:justify-self-start">
            Save balances (as of today) and recalculate
          </button>
        </form>
      )}
    </section>
  );
}

/** Pay − spent so far (buckets + money moved to savings + debt repayments) = remaining, as one equation. */
/** The daily allowance: the one set in Settings, else the allowances (bar bills) spread over the period's days. */
function dailyBudgetFor(profile: Profile, period: Period) {
  if (profile.dailyBudget !== undefined) return profile.dailyBudget;
  const days = Math.round((Date.parse(period.end) - Date.parse(period.start)) / 86_400_000) + 1;
  const allowances = BUCKETS.filter((b) => b.id !== "bills").reduce((a, b) => a + (profile.targets[b.id] ?? 0), 0);
  return days > 0 ? allowances / days : 0;
}

/**
 * Each day of the period against the daily budget: what was spent (bills and subscriptions left out, as they're
 * planned), in red on days over budget. Tap a day for its charges.
 */
function DailyTracker({
  period,
  today,
  rows,
  budget,
  perDayLeft,
  labels,
  away = new Set<string>(),
  awayLabel = "away",
  planned = new Set<string>(),
  uncategorised = 0,
  onCategorise,
}: {
  /** What to show on days away (the plan's name). */
  awayLabel?: string;
  /** Charges paid from money set aside: not counted against the day. */
  planned?: Set<string>;
  /** Charges with no category yet (not counted anywhere until they have one). */
  uncategorised?: number;
  onCategorise?: () => void;
  period: Period;
  today: string;
  rows: PeriodSummary["txns"];
  budget: number;
  /** This period only: what's left to spend each day until payday. */
  perDayLeft: number | null;
  labels?: Record<string, string>;
  /** Days away (a trip with its own budget): no home budget, shown as away. */
  away?: Set<string>;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const days: string[] = [];
  for (let d = period.start; d <= period.end; d = new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10)) days.push(d);
  const daily = rows.filter((t) => t.kind === "spend" && !t.expected && DAILY_BUCKETS.has(t.assignment) && !planned.has(t.id));
  // Spending on the day that isn't counted against it (just because, one-offs, set aside): listed, not added.
  const notDaily = rows.filter(
    (t) => t.kind === "spend" && !t.expected && !daily.includes(t) && (BUCKETS.some((b) => b.id === t.assignment && b.id !== "bills") || t.assignment === "uncategorised"),
  );
  const spentOn = (d: string) => daily.filter((t) => t.date === d).reduce((a, t) => a + t.amount, 0);
  // Days away are paid for by their plan: "so far" is home days only.
  const past = days.filter((d) => d <= today && !away.has(d));
  const spentSoFar = past.reduce((a, d) => a + spentOn(d), 0);
  const budgetSoFar = budget * past.length;
  const spentToday = spentOn(today);
  const lead = (new Date(`${period.start}T00:00:00Z`).getUTCDay() + 6) % 7;
  const label = "font-mono text-[10px] uppercase tracking-[0.18em] text-muted";
  const shown = picked ?? (days.includes(today) ? today : null);
  const charges = shown ? daily.filter((t) => t.date === shown).sort((x, y) => (y.at ?? "").localeCompare(x.at ?? "")) : [];
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      <h2 className={label}>
        Day by day · budget {money(budget)} a day at home{away.size > 0 && ` · ${away.size} day${away.size === 1 ? "" : "s"} away (see Plans)`}
      </h2>
      <div className="mt-3 flex flex-wrap gap-x-10 gap-y-3 text-sm tabular-nums">
        {days.includes(today) && !away.has(today) && (
          <div>
            <div className="text-muted">Today</div>
            <div className="text-2xl font-semibold" style={{ color: spentToday > budget ? OVER : undefined }}>
              {money(spentToday)} <span className="text-base font-normal text-muted">of {money(budget)}</span>
            </div>
          </div>
        )}
        {perDayLeft !== null && (
          <div>
            <div className="text-muted">Left each home day to payday</div>
            <div className="text-2xl font-semibold" style={{ color: perDayLeft >= budget ? GOOD : OVER }}>
              {perDayLeft < 0 ? `−${money(-perDayLeft)}` : money(perDayLeft)}
            </div>
          </div>
        )}
        <div>
          <div className="text-muted">
            {past.length} {away.size > 0 ? "home " : ""}day{past.length === 1 ? "" : "s"} so far
          </div>
          <div className="text-2xl font-semibold" style={{ color: spentSoFar > budgetSoFar ? OVER : undefined }}>
            {money(spentSoFar)} <span className="text-base font-normal text-muted">of {money(budgetSoFar)}</span>
          </div>
          <div className="text-xs" style={{ color: spentSoFar > budgetSoFar ? OVER : GOOD }}>
            {spentSoFar > budgetSoFar ? `⚠ ${money(spentSoFar - budgetSoFar)} over` : `${money(budgetSoFar - spentSoFar)} under`}
          </div>
        </div>
      </div>

      <div className="mt-5 grid max-w-md grid-cols-7 gap-1 text-center text-[11px] tabular-nums">
        {["M", "T", "W", "T", "F", "S", "S"].map((d, i) => (
          <div key={i} className="text-muted">
            {d}
          </div>
        ))}
        {Array.from({ length: lead }, (_, i) => (
          <div key={`lead${i}`} />
        ))}
        {days.map((d) => {
          const future = d > today;
          const spent = spentOn(d);
          const isAway = away.has(d);
          const over = !future && spent > (isAway ? 0 : budget);
          return (
            <button
              key={d}
              onClick={() => setPicked(picked === d ? null : d)}
              className={`rounded border px-0.5 py-1 ${d === shown ? "bg-foreground/10" : ""} ${d === today ? "border-foreground" : "border-rule"}`}
              aria-label={`${short(d)}: ${future ? "to come" : `${money(spent)} spent of ${money(budget)}`}`}
            >
              <div className="text-muted">{Number(d.slice(8))}</div>
              <div className={future ? "text-muted" : over ? "" : "text-foreground/90"} style={over ? { color: OVER } : undefined}>
                {isAway && (future || spent === 0) ? awayLabel : future ? "·" : money(spent)}
              </div>
            </button>
          );
        })}
      </div>

      {shown && (
        <div className="mt-4 max-w-md text-sm">
          <div className="flex justify-between gap-4">
            <span className="text-foreground/90">{short(shown)}</span>
            {away.has(shown) ? (
              <span className="text-muted">{awayLabel}</span>
            ) : (
              <span className="tabular-nums" style={{ color: spentOn(shown) > budget ? OVER : undefined }}>
                {money(spentOn(shown))} of {money(budget)}
                {spentOn(shown) > budget && ` · ⚠ ${money(spentOn(shown) - budget)} over`}
              </span>
            )}
          </div>
          {charges.length > 0 ? (
            <ul className="mt-1 text-muted">
              {charges.map((t) => (
                <li key={t.id} className="flex justify-between gap-4">
                  <span className="min-w-0 break-words">{labels?.[normaliseDescription(t.description)] ?? t.description}</span>
                  <span className="tabular-nums">{aud2.format(t.amount)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-muted">
              {away.has(shown) ? `Paid from the ${awayLabel} budget, not this one.` : shown > today ? "Still to come." : "Nothing spent."}
            </p>
          )}
          {away.has(shown) && charges.length > 0 && (
            <p className="mt-1 text-xs text-muted">
              Charged to a card, so it counts as home spending. If it was for the trip, give it the category &ldquo;Covered by separate
              fund&rdquo;.
            </p>
          )}
          {notDaily.filter((t) => t.date === shown).length > 0 && (
            <>
              <p className="mt-2 text-xs text-muted">Not counted in the day (comes out of what&apos;s left until payday):</p>
              <ul className="text-muted">
                {notDaily
                  .filter((t) => t.date === shown)
                  .map((t) => (
                    <li key={t.id} className="flex justify-between gap-4">
                      <span className="min-w-0 break-words">
                        {labels?.[normaliseDescription(t.description)] ?? t.description}{" "}
                        <span className="text-xs">
                          · {t.assignment === "uncategorised" ? "needs a category" : planned.has(t.id) ? "set aside" : bucketLabel(t.assignment)}
                        </span>
                      </span>
                      <span className="tabular-nums">{aud2.format(t.amount)}</span>
                    </li>
                  ))}
              </ul>
            </>
          )}
        </div>
      )}
      {uncategorised > 0 && (
        <p className="mt-3 text-sm">
          <button className="underline" onClick={onCategorise}>
            {uncategorised} charge{uncategorised === 1 ? "" : "s"} need{uncategorised === 1 ? "s" : ""} a category
          </button>{" "}
          <span className="text-muted">(not counted until they have one)</span>
        </p>
      )}
      <p className="mt-3 text-xs text-muted">
        Counts food, entertainment and others. Bills, just because and one-off purchases are left out of the day; they come
        out of what you can spend until payday.
      </p>
    </section>
  );
}

function PayEquation({
  pay,
  payNote,
  topUp = 0,
  buckets,
  transactions,
  saved,
  savingsTarget,
  debts,
  carried,
  runway,
  separate = 0,
  simple = false,
}: {
  /** Just the headline; the statement behind "How this is worked out". */
  simple?: boolean;
  pay: number;
  payNote: string;
  /** Brought in from savings to cover this period. */
  topUp?: number;
  buckets: number;
  transactions: number;
  saved: number;
  savingsTarget: number;
  debts: { name: string; amount: number; planned: boolean }[];
  carried: number;
  /** This period only: days left to payday (incl. today), regular charges still to come, savings still to move. */
  runway?: { days: number; away?: number; bills: number; savingsToGo: number; setAside?: number; setAsideLabels?: string[]; until?: string };
  /** Spending covered by the separate fund (kept out of everything above). */
  separate?: number;
}) {
  const parts = [
    { label: `Buckets (${transactions} purchases)`, amount: buckets },
    { label: `Savings${savingsTarget > 0 ? ` (of ${money(savingsTarget)} planned)` : ""}`, amount: saved },
    ...debts.map((d) => ({ label: `${d.name}${d.planned ? " (planned)" : ""}`, amount: d.amount })),
    ...(carried > 0 ? [{ label: "Carried over from last period", amount: carried }] : []),
  ];
  const out = parts.reduce((a, p) => a + p.amount, 0);
  const left = pay + topUp - out;
  const signed = (n: number) => (n < 0 ? `−${money(-n)}` : money(n));
  const free = runway ? left - runway.bills - runway.savingsToGo - (runway.setAside ?? 0) : left;
  const perDay = runway && runway.days > 0 ? free / runway.days : null;
  const label = "font-mono text-[10px] uppercase tracking-[0.18em] text-muted";
  const [showWorking, setShowWorking] = useState(false);
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      {/* The headline: what can still be spent before payday, and what that is per day. */}
      <div className="flex flex-wrap items-end gap-x-10 gap-y-4">
        <div>
          <div className={label}>
            {runway ? `You can spend until payday${runway.until ? ` (${short(new Date(Date.parse(`${runway.until}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10))})` : ""}` : "Remaining"}
          </div>
          <div className="mt-1 text-5xl sm:text-6xl font-semibold tracking-tight tabular-nums" style={{ color: free >= 0 ? GOOD : OVER }}>
            {signed(free)}
          </div>
        </div>
        {perDay !== null && (
          <div>
            <div className={label}>
              {runway!.days} home day{runway!.days === 1 ? "" : "s"} to payday{runway!.away ? ` (+${runway!.away} away)` : ""}
            </div>
            <div className="mt-1 text-4xl sm:text-5xl font-semibold tracking-tight tabular-nums" style={{ color: perDay >= 0 ? GOOD : OVER }}>
              {signed(perDay)}
              <span className="text-lg font-normal text-muted"> / day</span>
            </div>
          </div>
        )}
      </div>
      {!simple && runway && runway.bills + runway.savingsToGo + (runway.setAside ?? 0) > 0 && (
        <p className="mt-2 text-sm text-muted">
          {money(left)} left of your pay
          {runway.bills > 0 && ` − ${money(runway.bills)} of bills still due`}
          {runway.savingsToGo > 0 && ` − ${money(runway.savingsToGo)} savings still to move`}
          {(runway.setAside ?? 0) > 0 && ` − ${money(runway.setAside ?? 0)} set aside (${(runway.setAsideLabels ?? []).join(", ")})`}
        </p>
      )}
      {free < 0 && <p className="mt-1 text-sm" style={{ color: OVER }}>⚠ More is committed than is left of this pay.</p>}
      {runway && (runway.away ?? 0) > 0 && (
        <p className="mt-1 text-sm text-muted">Days away are paid for by their plan, so they&apos;re not in the per-day figure.</p>
      )}
      {simple && (
        <button className="mt-2 text-sm text-muted underline hover:text-foreground" onClick={() => setShowWorking(!showWorking)}>
          {showWorking ? "Hide how this is worked out" : "How this is worked out"}
        </button>
      )}

      {/* Where the pay went, as a small statement. */}
      {(!simple || showWorking) && (
      <ul className="mt-5 max-w-md rounded border border-rule px-4 py-3 text-sm tabular-nums">
        <li className="flex justify-between gap-4">
          <span className="text-muted">Pay {payNote}</span>
          <span style={{ color: GOOD }}>{money(pay)}</span>
        </li>
        {topUp > 0 && (
          <li className="flex justify-between gap-4">
            <span className="text-muted">+ Top-up from savings</span>
            <span style={{ color: GOOD }}>{money(topUp)}</span>
          </li>
        )}
        {parts.map((p) => (
          <li key={p.label} className="flex justify-between gap-4 text-muted">
            <span>− {p.label}</span>
            <span className="text-foreground/80">{money(p.amount)}</span>
          </li>
        ))}
        <li className="mt-1 flex justify-between gap-4 border-t border-rule pt-1 font-medium">
          <span>= Remaining of pay</span>
          <span style={{ color: left >= 0 ? GOOD : OVER }}>{signed(left)}</span>
        </li>
        {runway && runway.bills > 0 && (
          <li className="flex justify-between gap-4 text-muted">
            <span>− Bills still to come</span>
            <span className="text-foreground/80">{money(runway.bills)}</span>
          </li>
        )}
        {runway && runway.savingsToGo > 0 && (
          <li className="flex justify-between gap-4 text-muted">
            <span>− Savings still to move</span>
            <span className="text-foreground/80">{money(runway.savingsToGo)}</span>
          </li>
        )}
        {runway && (runway.setAside ?? 0) > 0 && (
          <li className="flex justify-between gap-4 text-muted">
            <span>− Set aside ({(runway.setAsideLabels ?? []).join(", ")})</span>
            <span className="text-foreground/80">{money(runway.setAside ?? 0)}</span>
          </li>
        )}
        {runway && (
          <li className="mt-1 flex justify-between gap-4 border-t border-rule pt-1 font-medium">
            <span>= You can spend until payday</span>
            <span style={{ color: free >= 0 ? GOOD : OVER }}>{signed(free)}</span>
          </li>
        )}
      </ul>
      )}
      {!simple && separate > 0 && (
        <p className="mt-3 max-w-md text-sm text-muted">
          Covered by your separate fund: <span className="text-foreground/90 tabular-nums">{money(separate)}</span>. It&apos;s
          left out of the numbers above; move that much in from the fund to cover it.
        </p>
      )}
    </section>
  );
}

function Tile({ label, value, note, warn }: { label: string; value: string; note: string; warn?: boolean }) {
  return (
    <div>
      <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted">{label}</div>
      <div className="mt-2 text-3xl font-semibold tracking-tight" style={warn ? { color: OVER } : undefined}>
        {value}
      </div>
      <div className="mt-1 text-xs text-muted">{note}</div>
    </div>
  );
}

function BucketRow(props: {
  id: string;
  label: string;
  spent: number;
  target: number;
  pace: number | null;
  open: boolean;
  onToggle: () => void;
  merchants: { merchant: string; amount: number; count: number }[];
  /** This period only: days to payday (incl. today), to spread what's left evenly. */
  daysLeft?: number;
  /** Regular charges in this bucket still to come before payday: counted as expected, not yet spent. */
  predicted?: { name: string; amount: number; date: string }[];
  /** This bucket's transactions this period, newest first (shown when the row is open). */
  charges?: Txn[];
  labels?: Record<string, string>;
  onShowAll?: () => void;
}) {
  const { label, spent, target, pace, open, onToggle, merchants, daysLeft } = props;
  const predicted = props.predicted ?? [];
  const expected = predicted.reduce((a, p) => a + p.amount, 0);
  const afterExpected = target - spent - expected;
  const left = target - spent;
  const over = target > 0 && left < 0;
  const ratio = target > 0 ? Math.min(Math.max(spent / target, 0), 1) : 0;
  const status =
    target <= 0 ? "no allowance set" : over ? `⚠ over by ${money(-left)}` : `${money(left)} left`;
  return (
    <li className="py-4">
      <button className="w-full text-left" onClick={onToggle} aria-expanded={open}>
        <div className="flex items-baseline justify-between gap-4">
          <span className="text-base text-foreground/90">{label}</span>
          <span className="text-sm text-muted shrink-0">
            <span className="text-foreground/90">{money(spent)}</span>
            {target > 0 && <> of {money(target)}</>}
            {" · "}
            <span style={over ? { color: OVER } : undefined}>{status}</span>
          </span>
        </div>
        {target > 0 && (
          <div
            className="relative mt-2 h-2 rounded-full bg-rule"
            title={`${label}: ${money(spent)} spent of ${money(target)}`}
          >
            <div
              className="absolute inset-y-0 left-0 rounded-full"
              style={{ width: `${ratio * 100}%`, background: over ? OVER : FILL }}
            />
            {expected > 0 && !over && (
              <div
                className="absolute inset-y-0 rounded-full opacity-35"
                title={`${money(expected)} expected before payday`}
                style={{
                  left: `${ratio * 100}%`,
                  width: `${Math.min(expected / target, 1 - ratio) * 100}%`,
                  background: FILL,
                }}
              />
            )}
            {pace !== null && (
              <div className="absolute -inset-y-1 w-0.5 bg-muted" style={{ left: `calc(${pace * 100}% - 1px)` }} />
            )}
          </div>
        )}
        {expected > 0 && target > 0 && (
          <div className="mt-1.5 text-xs text-muted">
            {money(expected)} predicted before payday ·{" "}
            <span style={afterExpected < 0 ? { color: OVER } : undefined}>
              {afterExpected < 0 ? `${money(-afterExpected)} short once they're paid` : `${money(afterExpected)} left once they're paid`}
            </span>
          </div>
        )}
        {daysLeft !== undefined && daysLeft > 0 && target > 0 && left > 0 && props.id !== "bills" && (
          <div className="mt-1.5 text-xs text-muted">
            ≈ <span className="text-foreground/90">{money(left / daysLeft)}</span> a day for {daysLeft} day{daysLeft === 1 ? "" : "s"}
          </div>
        )}
      </button>
      {predicted.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm">
          {predicted.map((p) => (
            <li key={`${p.name}-${p.date}`} className="flex items-baseline justify-between gap-4 text-muted">
              <span className="truncate">
                {p.name}{" "}
                <span className="font-mono text-[10px] uppercase tracking-[0.12em]">· predicted · due {short(p.date)}</span>
              </span>
              <span className="shrink-0 tabular-nums">{money(p.amount)}</span>
            </li>
          ))}
        </ul>
      )}
      {open && (
        <div className="mt-3">
          {merchants.length > 0 && (
            <p className="mb-2 text-xs text-muted">
              Most: {merchants.slice(0, 3).map((m) => `${m.merchant} ${money(m.amount)}${m.count > 1 ? ` ×${m.count}` : ""}`).join(" · ")}
            </p>
          )}
          <div className="mb-1 flex items-baseline justify-between text-xs text-muted">
            <span>
              {(props.charges ?? []).length} charge{(props.charges ?? []).length === 1 ? "" : "s"} · newest first
            </span>
            {props.onShowAll && (
              <button className="underline hover:text-foreground" onClick={props.onShowAll}>
                Edit in Transactions
              </button>
            )}
          </div>
          {(props.charges ?? []).length === 0 ? (
            <p className="text-sm text-muted">Nothing yet this period.</p>
          ) : (
            <ul className="max-h-80 overflow-y-auto overscroll-contain rounded border border-rule divide-y divide-rule">
              {(props.charges ?? []).map((t) => (
                <li key={t.id} className="flex items-baseline gap-3 px-3 py-2 text-sm">
                  <span className="w-12 shrink-0 font-mono text-xs text-muted">{short(t.date)}</span>
                  <span className="min-w-0 flex-1 truncate text-foreground/90">
                    {props.labels?.[normaliseDescription(t.description)] ?? t.description}
                    {t.provisional && (
                      <span className="ml-1.5 font-mono text-[10px] uppercase text-muted">· {t.via === MANUAL_VIA ? "added" : "phone"}</span>
                    )}
                    {t.expected && <span className="ml-1.5 font-mono text-[10px] uppercase text-muted">· expected</span>}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] uppercase text-muted">{SOURCE_LABEL[t.source] ?? t.source}</span>
                  <span className="w-20 shrink-0 text-right tabular-nums">
                    {t.amount < 0 ? `+${aud2.format(-t.amount)}` : aud2.format(t.amount)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

/** Charges that come every month without a notification (e.g. a subscription on a card). */
function RecurringSettings({
  profile,
  txns,
  overrides,
  onChange,
}: {
  profile: Profile;
  txns: Txn[];
  overrides: Record<string, string>;
  onChange: (p: Profile) => void;
}) {
  const list = profile.recurring ?? [];
  const suggestions = useMemo(() => suggestRecurring(txns, profile, overrides), [txns, profile, overrides]);
  const set = (next: Recurring[]) => onChange({ ...profile, recurring: next });
  const update = (id: string, patch: Partial<Recurring>) => set(list.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const newId = () => (typeof crypto.randomUUID === "function" ? crypto.randomUUID() : String(Date.now()));
  return (
    <div className="mt-8">
      <h3 className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted">Regular charges</h3>
      <p className="mt-1 text-xs text-muted">
        For charges that never send a notification, like a subscription on your card. Each one counts on its usual day
        until the real charge shows up (from a statement), so nothing is counted twice.
      </p>
      {list.map((r) => (
        <div key={r.id} className="mt-3 grid items-end gap-3 text-sm grid-cols-2 sm:grid-cols-5">
          <label className="col-span-2 flex flex-col gap-1">
            <span className="text-muted">Name</span>
            <input
              key={r.name}
              className="rounded border border-rule bg-background px-3 py-2"
              defaultValue={r.name}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v && v !== r.name) update(r.id, { name: v });
              }}
            />
          </label>
          <Field
            label="Amount"
            value={r.amount}
            onChange={(v) => {
              const n = parseAmount(v);
              if (n !== null && n >= 0) update(r.id, { amount: n });
            }}
          />
          <Field
            label="Day of month"
            value={r.day}
            onChange={(v) => {
              const n = Math.round(Number(v));
              if (n >= 1 && n <= 31) update(r.id, { day: n });
            }}
          />
          <div className="flex items-end gap-2">
            <select
              className="flex-1 rounded border border-rule bg-background px-2 py-2 text-xs"
              value={toBucket(r.category)}
              onChange={(e) => update(r.id, { category: e.target.value })}
              aria-label={`Category for ${r.name}`}
            >
              {BUCKETS.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.label}
                </option>
              ))}
            </select>
            <button
              className="rounded border border-rule px-3 py-2 text-muted hover:border-muted"
              onClick={() => set(list.filter((x) => x.id !== r.id))}
              aria-label={`Remove ${r.name}`}
            >
              ✕
            </button>
          </div>
        </div>
      ))}
      <button
        className="mt-3 rounded border border-rule px-3 py-2 text-sm hover:border-muted"
        onClick={() => set([...list, { id: newId(), name: "New charge", amount: 0, day: 1, category: "bills" }])}
      >
        Add a regular charge
      </button>
      {suggestions.length > 0 && (
        <div className="mt-4 text-sm">
          <p className="text-muted">Looks regular in your history:</p>
          <ul className="mt-2 space-y-1">
            {suggestions.map((sg) => (
              <li key={sg.match} className="flex flex-wrap items-center gap-x-3">
                <span className="text-foreground/90">{sg.name}</span>
                <span className="text-muted">
                  {money(sg.amount)} around the {sg.day}
                  {ordinal(sg.day)} · {bucketLabel(toBucket(sg.category))}
                </span>
                <button className="underline text-muted hover:text-foreground" onClick={() => set([...list, { ...sg, id: newId() }])}>
                  Add
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** A category from the rules ("groceries") or a bucket id, as the bucket it counts against. */
const toBucket = (category: string) => (BUCKETS.some((b) => b.id === category) ? category : (toAssignment(category) ?? "others"));

/** Connecting the phone feed: Google Wallet, Amex, NAB, CommBank, ING (and Wise, in yen) notifications, sent by the Finance Feed app. */
function PhoneSettings({
  phone,
  onConnect,
  onDisconnect,
  onDismiss,
  onCheck,
  log,
  txns,
  onRemove,
}: {
  phone: PhoneState;
  log: PhoneLogEntry[];
  txns: Txn[];
  onRemove: (t: Txn) => void;
  onConnect: () => Promise<string>;
  onDisconnect: () => Promise<void>;
  onDismiss: (id: string) => Promise<void>;
  onCheck: () => Promise<void>;
}) {
  const [phoneKey, setPhoneKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const endpoint = typeof window === "undefined" ? "/api/finance/notify" : `${window.location.origin}/api/finance/notify`;
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const when = (iso?: string) =>
    iso ? new Date(iso).toLocaleString("en-AU", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "";
  const copy = (text: string) => void navigator.clipboard?.writeText(text).then(() => setMsg("Copied."));
  return (
    <div className="mt-8">
      <h3 className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted">Your phone</h3>
      <p className="mt-2 text-sm text-muted">
        {phone.connected
          ? `Connected${phone.connectedAt ? ` (key from ${when(phone.connectedAt)})` : ""}. Payments your phone reports appear here within a minute while this page is open.${phone.checkedAt ? ` Last checked ${when(phone.checkedAt)}${phone.filed ? `, ${phone.filed} new` : ""}.` : ""}`
          : "Not connected. The Finance Feed app on your phone can send each payment notification (Google Wallet, Amex, NAB, CommBank, ING, and Wise in yen on a trip) here as it happens, encrypted on arrival."}
      </p>
      <div className="mt-3 flex flex-wrap gap-3 text-sm">
        <button
          className="rounded border border-rule px-4 py-2 hover:border-muted disabled:opacity-50"
          disabled={busy}
          onClick={() =>
            run(async () => {
              if (phone.connected && !window.confirm("Make a new phone key? The current one stops working until you put the new one in the Finance Feed app.")) return;
              setPhoneKey(await onConnect());
            })
          }
        >
          {phone.connected ? "New phone key" : "Connect your phone"}
        </button>
        {phone.connected && (
          <>
            <button className="rounded border border-rule px-4 py-2 hover:border-muted disabled:opacity-50" disabled={busy} onClick={() => run(onCheck)}>
              Check now
            </button>
            <button
              className="rounded border border-rule px-4 py-2 hover:border-muted disabled:opacity-50"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  if (!window.confirm("Disconnect your phone? Its key stops working and anything waiting is deleted.")) return;
                  await onDisconnect();
                  setPhoneKey(null);
                })
              }
            >
              Disconnect
            </button>
          </>
        )}
      </div>
      {phoneKey && (
        <div className="mt-4 max-w-2xl rounded border border-rule p-4 text-sm leading-relaxed">
          <p className="text-foreground/80">
            In the Finance Feed app on your phone, open the Feed tab, paste this key into Phone key and tap Save. The key is
            shown only now.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <code className="break-all font-mono text-xs select-all">{phoneKey}</code>
            <button className="underline text-muted" onClick={() => copy(phoneKey)}>
              Copy
            </button>
          </div>
          <p className="mt-3 text-muted">
            The app sends to {endpoint} by default. Tap Send a test in the app, then press Check now here. Anyone with this
            key can add to your drop box (never read from it): if it leaks, press New phone key.
          </p>
        </div>
      )}
      {phone.unreadable.length > 0 && (
        <div className="mt-4 max-w-2xl text-sm">
          <p className="text-foreground/80">Notifications with an amount that couldn&apos;t be filed ({phone.unreadable.length}):</p>
          <ul className="mt-2 divide-y divide-rule">
            {phone.unreadable.map((u) => (
              <li key={u.id} className="flex flex-wrap items-start gap-x-3 py-2">
                <span className="flex-1 min-w-[12rem] text-muted">
                  <span className="text-foreground/90">{u.note.title}</span> {u.note.text} <span className="text-xs">({u.note.app})</span>
                </span>
                <button className="underline text-muted hover:text-foreground" onClick={() => run(() => onDismiss(u.id))}>
                  Dismiss
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {log.length > 0 && <PhoneLog log={log} txns={txns} onRemove={onRemove} when={when} />}
      {msg && <p className="mt-3 text-sm text-foreground/80">{msg}</p>}
    </div>
  );
}

/** Everything the phone sent lately and what the page made of it, so a misread notification can be spotted and removed. */
function PhoneLog({
  log,
  txns,
  onRemove,
  when,
}: {
  log: PhoneLogEntry[];
  txns: Txn[];
  onRemove: (t: Txn) => void;
  when: (iso?: string) => string;
}) {
  const [show, setShow] = useState<"all" | "filed" | "skipped">("all");
  const byId = useMemo(() => new Map(txns.map((t) => [t.id, t])), [txns]);
  const rows = log.filter((e) => show === "all" || (show === "filed" ? e.result === "filed" : e.result !== "filed")).slice(0, 100);
  const filed = log.filter((e) => e.result === "filed").length;
  return (
    <div className="mt-6 max-w-3xl text-sm">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <p className="text-foreground/80">
          What your phone sent ({log.length}: {filed} filed, {log.length - filed} skipped)
        </p>
        {(["all", "filed", "skipped"] as const).map((k) => (
          <button key={k} className={`text-xs ${show === k ? "text-foreground underline" : "text-muted hover:text-foreground"}`} onClick={() => setShow(k)}>
            {k}
          </button>
        ))}
      </div>
      <ul className="mt-2 divide-y divide-rule">
        {rows.map((e) => {
          const t = e.txnId ? byId.get(e.txnId) : undefined;
          return (
            <li key={e.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2">
              <span className="w-28 shrink-0 font-mono text-xs text-muted">{when(e.receivedAt)}</span>
              <span className="flex-1 min-w-[12rem]">
                <span className="text-xs text-muted">{e.app || "(no app name)"}</span>
                <span className="block text-foreground/90">{e.title}</span>
                <span className="block whitespace-pre-wrap break-words text-muted">{e.text}</span>
              </span>
              <span className="w-44 shrink-0 text-right text-xs">
                {e.result === "filed" ? (
                  t ? (
                    <>
                      <span className="text-foreground/80">
                        Filed: {t.description} {aud2.format(Math.abs(t.amount))}
                      </span>
                      <button className="ml-2 underline text-muted hover:text-foreground" onClick={() => onRemove(t)}>
                        Remove
                      </button>
                    </>
                  ) : e.why ? (
                    <span className="text-foreground/80">Filed: {e.why}</span>
                  ) : (
                    <span className="text-muted">Filed (since replaced or removed)</span>
                  )
                ) : (
                  <span className="text-muted">
                    {e.result === "skipped" ? "Skipped" : "Couldn't read"}: {e.why}
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function TxnList({
  rows,
  labels,
  onAssign,
  onRemove,
}: {
  rows: (Txn & { assignment: string })[];
  labels?: Record<string, string>;
  onAssign: (description: string, value: string) => void;
  onRemove?: (t: Txn) => void;
}) {
  if (!rows.length) return <p className="mt-4 text-sm text-muted">Nothing here.</p>;
  return (
    <ul className="mt-4 divide-y divide-rule text-sm">
      {rows.slice(0, 300).map((t) => (
        <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
          <span className="w-14 shrink-0 font-mono text-xs text-muted">{short(t.date)}</span>
          <span className="flex-1 min-w-[10rem] truncate text-foreground/90">
            {labels?.[normaliseDescription(t.description)] ? (
              <span title={t.description}>{labels[normaliseDescription(t.description)]}</span>
            ) : (
              t.description
            )}
            {t.provisional && (
              <span className="ml-2 font-mono text-[10px] uppercase text-muted" title={`${t.via === MANUAL_VIA ? "Added by hand" : `From your phone (${t.via ?? "notification"})`}; replaced when the statement row arrives`}>
                · {t.via === MANUAL_VIA ? "added" : "phone"}
              </span>
            )}
            {t.expected && (
              <span className="ml-2 font-mono text-[10px] uppercase text-muted" title="A regular charge, counted on its usual day until the real one shows up">
                · expected
              </span>
            )}
          </span>
          {t.provisional && onRemove && (
            <button
              className="shrink-0 text-xs text-muted hover:text-foreground"
              onClick={() => onRemove(t)}
              aria-label={`Remove ${t.description}`}
              title="Remove (not a real payment)"
            >
              ✕
            </button>
          )}
          <span className="w-16 shrink-0 font-mono text-[10px] uppercase text-muted">
            {SOURCE_LABEL[t.source] ?? t.source}
          </span>
          <span className="w-24 shrink-0 text-right tabular-nums">
            {t.amount < 0 ? `+${aud2.format(-t.amount)}` : aud2.format(t.amount)}
          </span>
          {t.expected ? (
            <span className="w-44 shrink-0 text-xs text-muted">{bucketLabel(t.category ?? "")}</span>
          ) : t.kind === "spend" ? (
            <select
              className="w-44 shrink-0 rounded border border-rule bg-background px-2 py-1 text-xs"
              value={t.assignment === "uncategorised" ? "" : t.assignment}
              onChange={(e) => onAssign(t.description, e.target.value)}
              aria-label={`Category for ${t.description}`}
            >
              {t.assignment === "uncategorised" && <option value="">Choose…</option>}
              {ASSIGN_OPTIONS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : (
            <span className="w-44 shrink-0 text-xs text-muted">{t.kind === "income" ? "Income" : t.kind}</span>
          )}
        </li>
      ))}
      {rows.length > 300 && <li className="py-2 text-muted">…and {rows.length - 300} more</li>}
    </ul>
  );
}

function History({
  rows,
  profile,
  current,
  onOpen,
}: {
  rows: { period: Period; s: ReturnType<typeof summarise> }[];
  profile: Profile;
  current: Period;
  onOpen: (p: Period) => void;
}) {
  const plan = planFor(profile);
  // Start scrolled to the newest months (the table is wider than a phone).
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [rows.length]);
  const buckets = BUCKETS.filter(
    (b) => (profile.targets[b.id] ?? 0) > 0 || rows.some((r) => Math.abs(r.s.byBucket[b.id] ?? 0) > 0.005),
  );
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8">
      <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">Month by month</h2>
      <p className="mt-1 text-xs text-muted">Tap a month to open it.</p>
      {/* Only the table scrolls sideways; the category column stays in view. */}
      <div ref={scroller} className="mt-4 overflow-x-auto">
      <table className="min-w-[44rem] text-sm tabular-nums">
        <thead>
          <tr className="text-left text-muted">
            <th className="sticky left-0 bg-background py-2 pr-6 font-normal">Category</th>
            {rows.map((r) => (
              <th key={r.period.start} className="py-2 pr-6 text-right font-normal whitespace-nowrap">
                <button
                  className={
                    r.period.start === current.start ? "text-foreground underline" : "hover:text-foreground hover:underline"
                  }
                  onClick={() => onOpen(r.period)}
                  aria-label={`Open ${short(r.period.start)} ${r.period.start.slice(0, 4)}`}
                >
                  {short(r.period.start)}
                  {r.period.start.slice(5, 7) === "01" || r.period.start.slice(5, 7) === "12" ? ` ${r.period.start.slice(2, 4)}` : ""}
                </button>
              </th>
            ))}
            <th className="py-2 text-right font-normal">Allowance</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-rule">
          {buckets.map((b) => {
            const target = profile.targets[b.id] ?? 0;
            return (
              <tr key={b.id}>
                <td className="sticky left-0 bg-background py-2 pr-6 text-foreground/90">{b.label}</td>
                {rows.map((r) => {
                  const v = r.s.byBucket[b.id] ?? 0;
                  const over = target > 0 && v > target;
                  return (
                    <td key={r.period.start} className="py-2 pr-6 text-right" style={over ? { color: OVER } : undefined}>
                      {v ? money(v) : "—"}
                      {over && " ▲"}
                    </td>
                  );
                })}
                <td className="py-2 text-right text-muted">{target ? money(target) : "—"}</td>
              </tr>
            );
          })}
          {rows.some((r) => r.s.byBucket.uncategorised) && (
            <tr>
              <td className="sticky left-0 bg-background py-2 pr-6 text-muted">Uncategorised</td>
              {rows.map((r) => (
                <td key={r.period.start} className="py-2 pr-6 text-right text-muted">
                  {r.s.byBucket.uncategorised ? money(r.s.byBucket.uncategorised) : "—"}
                </td>
              ))}
              <td />
            </tr>
          )}
          <tr className="font-medium">
            <td className="sticky left-0 bg-background py-2 pr-6">Total spent</td>
            {rows.map((r) => (
              <td key={r.period.start} className="py-2 pr-6 text-right">
                {money(r.s.spent)}
              </td>
            ))}
            <td className="py-2 text-right text-muted">{money(plan.allowances)}</td>
          </tr>
          <tr>
            <td className="sticky left-0 bg-background py-2 pr-6 text-muted">Pay − debts − spent</td>
            {rows.map((r) => {
              const pay = r.s.income > 0 ? r.s.income : plan.pay;
              const left = pay - debtsForPeriod(profile, r.period) - r.s.spent;
              const short_ = left < plan.savings;
              return (
                <td
                  key={r.period.start}
                  className="py-2 pr-6 text-right"
                  style={short_ ? { color: OVER } : undefined}
                  title={short_ ? "Less than the savings target was left" : undefined}
                >
                  {money(left)}
                  {short_ && " ▲"}
                </td>
              );
            })}
            <td className="py-2 text-right text-muted">save {money(plan.savings)}</td>
          </tr>
        </tbody>
      </table>
      </div>
      <p className="mt-3 text-xs text-muted">
        ▲ = over the allowance, or less than the savings target left over. Debts use what you logged that month,
        otherwise the usual repayment.
      </p>
    </section>
  );
}

function Settings({
  profile,
  onChange,
  onBackup,
  periodKey,
  earlierThan,
  open,
  children,
}: {
  profile: Profile;
  onChange: (p: Profile) => void;
  onBackup: () => void;
  /** Start expanded (on the Settings tab). */
  open?: boolean;
  /** The current pay period's key, for its top-up from savings. */
  periodKey?: string;
  /** How many stored transactions fall before a date (for the "track from" warning). */
  earlierThan?: (date: string) => number;
  children?: ReactNode;
}) {
  const num = (v: string) => {
    const n = parseAmount(v);
    return n === null || n < 0 ? undefined : n;
  };
  const plan = planFor(profile);
  return (
    <details open={open} className="border-t border-rule px-4 sm:px-12 py-6 sm:py-8 max-w-5xl">
      <summary className="cursor-pointer font-mono text-[11px] uppercase tracking-[0.18em] text-muted">
        Plan & settings
      </summary>
      <div className="mt-6 grid gap-6 sm:grid-cols-3">
        <Field label="Take-home pay per month" value={profile.payAmount} onChange={(v) => onChange({ ...profile, payAmount: num(v) })} />
        <Field
          label="Payday (day of month)"
          value={profile.payday}
          onChange={(v) => {
            const n = Math.round(Number(v));
            if (n >= 1 && n <= 31) onChange({ ...profile, payday: n });
          }}
        />
        <Field
          label="Savings, set aside first"
          value={profile.savingsTarget}
          onChange={(v) => onChange({ ...profile, savingsTarget: num(v) })}
        />
        <Field
          label="Daily spending budget (blank = allowances bar bills ÷ days)"
          value={profile.dailyBudget}
          onChange={(v) => onChange({ ...profile, dailyBudget: num(v) })}
        />
        {periodKey && (
          <Field
            label="Top-up from savings this pay period"
            value={profile.topUps?.[periodKey]}
            onChange={(v) => {
              const topUps = { ...profile.topUps };
              const n = num(v);
              if (n) topUps[periodKey] = n;
              else delete topUps[periodKey];
              onChange({ ...profile, topUps });
            }}
          />
        )}
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Transfers that count as savings (comma-separated, e.g. Raiz)</span>
          <input
            key={(profile.savingsMatch ?? []).join(", ")}
            className="rounded border border-rule bg-background px-3 py-2"
            defaultValue={(profile.savingsMatch ?? []).join(", ")}
            onBlur={(e) => {
              const list = e.target.value.split(",").map((m) => m.trim()).filter(Boolean);
              if (list.join(",") !== (profile.savingsMatch ?? []).join(",")) onChange({ ...profile, savingsMatch: list });
            }}
          />
        </label>
        <Field
          label="Buffer (blank = one month of allowances)"
          value={profile.bufferTarget}
          onChange={(v) => onChange({ ...profile, bufferTarget: num(v) })}
        />
        <Field
          label="Emergency fund (blank = 3 months)"
          value={profile.emergencyTarget}
          onChange={(v) => onChange({ ...profile, emergencyTarget: num(v) })}
        />
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Track from (earlier transactions are deleted)</span>
          <input
            key={profile.startDate ?? ""}
            type="date"
            className="rounded border border-rule bg-background px-3 py-2"
            defaultValue={profile.startDate ?? ""}
            onBlur={(e) => {
              // A half-typed date reads as "": put the saved one back rather than clearing it.
              if (e.target.validity.badInput) {
                e.target.value = profile.startDate ?? "";
                return;
              }
              const v = e.target.value || undefined;
              if (v === profile.startDate) return;
              if (v && earlierThan && earlierThan(v) > 0) {
                const n = earlierThan(v);
                if (!window.confirm(`Delete ${n} transaction${n === 1 ? "" : "s"} before ${short(v)} ${v.slice(0, 4)}? Re-importing your files won't bring them back while this date is set.`)) {
                  e.target.value = profile.startDate ?? "";
                  return;
                }
              }
              onChange({ ...profile, startDate: v });
            }}
          />
        </label>
      </div>
      <h3 className="mt-8 font-mono text-[10px] uppercase tracking-[0.18em] text-muted">Monthly allowance per category</h3>
      <div className="mt-3 grid gap-4 sm:grid-cols-3">
        {BUCKETS.map((b) => (
          <Field
            key={b.id}
            label={b.label}
            value={profile.targets[b.id]}
            onChange={(v) => onChange({ ...profile, targets: { ...profile.targets, [b.id]: num(v) } })}
          />
        ))}
      </div>
      <DebtEditor profile={profile} onChange={onChange} />
      <p className="mt-6 text-sm text-muted">
        Pay {money(plan.pay)} − savings {money(plan.savings)} − debts {money(plan.debts)} − allowances{" "}
        {money(plan.allowances)} ={" "}
        <span style={plan.unallocated < 0 ? { color: OVER } : undefined}>
          {money(plan.unallocated)} unallocated
        </span>
        {plan.unallocated < 0 && " ⚠ — the plan spends more than you earn"}
      </p>
      <div className="mt-6 flex flex-wrap gap-3 text-sm">
        <button className="rounded border border-rule px-4 py-2 hover:border-muted" onClick={onBackup}>
          Download backup (unencrypted)
        </button>
      </div>
      {children}
      <Explainer />
    </details>
  );
}

function Field({ label, value, onChange }: { label: string; value: number | undefined; onChange: (v: string) => void }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-muted">{label}</span>
      <input
        inputMode="decimal"
        className="rounded border border-rule bg-background px-3 py-2"
        // Keyed by the stored value, so a change saved from another device shows up here.
        key={String(value ?? "")}
        defaultValue={value ?? ""}
        onBlur={(e) => {
          if (e.target.value !== String(value ?? "")) onChange(e.target.value);
        }}
      />
    </label>
  );
}

function Explainer() {
  return (
    <div className="mt-6 max-w-2xl space-y-2 text-sm text-muted leading-relaxed">
      <p className="text-foreground/80">How the budget works</p>
      <p>
        A month runs from payday to the day before the next payday. On payday, savings come off the top; the rest is
        split into category allowances. Every purchase lands in one category, and each category shows what&apos;s left
        of its allowance. The pace marker shows where spending would be if it were spread evenly across the month.
      </p>
      <p>
        Card repayments and transfers between your own accounts are not spending, so they are excluded (otherwise a
        purchase would count twice: once on the card and again when the card is paid). Refunds reduce their category.
        Supplementary cardholders&apos; spending is shown separately and not counted against your allowances.
      </p>
      <p className="text-foreground/80">How your data is kept private</p>
      <p>
        Files are read in this browser. Before anything is saved, it is encrypted here with a key made from your
        passphrase, so the site only ever stores scrambled data that it cannot read. Each device you unlock downloads
        that copy and decrypts it locally. The passphrase never leaves your device. If you forget it and no device
        still remembers it, the saved copy can&apos;t be opened. The unlock screen lets you delete it and start again:
        transactions can be re-imported from your bank files, but category choices, logged repayments and settings
        made here are lost unless you downloaded a backup. Keep the passphrase in your password manager.
      </p>
    </div>
  );
}

function guessMapping(rows: string[][]): ColumnMapping {
  const first = rows[0] ?? [];
  const hasHeader = !first.some((c) => parseDate(c));
  const sample = hasHeader ? rows[1] ?? [] : first;
  const date = Math.max(0, sample.findIndex((c) => parseDate(c)));
  const amount = Math.max(0, sample.findIndex((c, i) => i !== date && parseAmount(c) !== null));
  const description = Math.max(
    0,
    sample.findIndex((c, i) => i !== date && i !== amount && parseAmount(c) === null && c.trim().length > 2),
  );
  return { source: "other", hasHeader, date, description, amount, spendSign: "negative" };
}

function MappingForm({
  file,
  onChange,
  onImport,
  onCancel,
}: {
  file: PendingFile;
  onChange: (m: ColumnMapping) => void;
  onImport: () => void;
  onCancel: () => void;
}) {
  const m = file.mapping;
  const header = m.hasHeader ? file.rows[0] : file.rows[0].map((_, i) => `Column ${i + 1}`);
  const sample = file.rows[m.hasHeader ? 1 : 0] ?? [];
  const cols = header.map((h, i) => ({ i, label: `${h || `Column ${i + 1}`} — e.g. ${sample[i] ?? ""}`.slice(0, 60) }));
  const pick = (key: "date" | "description" | "amount") => (
    <label className="flex flex-col gap-1">
      <span className="text-muted capitalize">{key}</span>
      <select
        className="rounded border border-rule bg-background px-2 py-1"
        value={m[key]}
        onChange={(e) => onChange({ ...m, [key]: Number(e.target.value) })}
      >
        {cols.map((c) => (
          <option key={c.i} value={c.i}>
            {c.label}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <section className="border-t border-rule px-4 sm:px-12 py-6 max-w-5xl text-sm">
      <p className="text-foreground/90">
        {file.name}: I don&apos;t recognise this layout. Which columns are which?
      </p>
      <div className="mt-4 grid gap-4 sm:grid-cols-3">
        {pick("date")}
        {pick("description")}
        {pick("amount")}
        <label className="flex flex-col gap-1">
          <span className="text-muted">Account</span>
          <select
            className="rounded border border-rule bg-background px-2 py-1"
            value={m.source}
            onChange={(e) => onChange({ ...m, source: e.target.value })}
          >
            {Object.entries(SOURCE_LABEL).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted">Purchases appear as</span>
          <select
            className="rounded border border-rule bg-background px-2 py-1"
            value={m.spendSign}
            onChange={(e) => onChange({ ...m, spendSign: e.target.value as ColumnMapping["spendSign"] })}
          >
            <option value="negative">negative numbers (−45.20)</option>
            <option value="positive">positive numbers (45.20)</option>
          </select>
        </label>
        <label className="flex items-center gap-2 self-end">
          <input type="checkbox" checked={m.hasHeader} onChange={(e) => onChange({ ...m, hasHeader: e.target.checked })} />
          <span className="text-muted">First row is a header</span>
        </label>
      </div>
      <div className="mt-4 flex gap-3">
        <button className="rounded border border-rule px-4 py-2 hover:border-muted" onClick={onImport}>
          Import
        </button>
        <button className="text-muted underline hover:text-foreground" onClick={onCancel}>
          Skip this file
        </button>
      </div>
    </section>
  );
}
