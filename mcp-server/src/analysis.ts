// Spending analysis built on the ledger rules: filtering, category totals and monthly summaries.
import { addMonths, isoDate, monthBounds } from "./dates.js";
import {
  RECONCILIATION_CATEGORY, categoryLabel, incomeOf, isExpenseCategoryFn, isNonSpending, spendOf,
} from "./ledger.js";
import { Account, Member, Transaction } from "./model.js";
import { payerUid } from "./rules.js";

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Resolves "Asha" / an email / a uid / "joint" to the uid used on accounts. */
export function resolvePerson(members: Member[], who: string): string | null {
  const w = who.trim().toLowerCase();
  if (!w) return null;
  if (w === "joint" || w === "shared") return "SHARED";
  const hit = members.find((m) => m.uid.toLowerCase() === w || m.email.toLowerCase() === w || m.firstName.toLowerCase() === w);
  return hit ? hit.uid : null;
}

export function ownerNameFn(members: Member[]): (uid: string) => string {
  return (uid) => {
    const m = members.find((x) => x.uid === uid);
    if (m) return m.firstName || m.email || uid;
    return uid && uid.toLowerCase() !== "shared" && uid.toLowerCase() !== "both" ? uid : "Joint";
  };
}

export interface TxFilter {
  from?: number;      // inclusive
  to?: number;        // exclusive
  accountId?: string;
  category?: string;  // matches category name or id, case-insensitive
  paidByUid?: string; // owner of the account the money went through; "SHARED" for joint
  type?: string;
  minAmount?: number;
  maxAmount?: number;
  text?: string;
  includeIgnored?: boolean;
  onlyConfirmed?: boolean;
}

export function filterTransactions(txs: Transaction[], f: TxFilter, accounts: Account[]): Transaction[] {
  const byId = new Map(accounts.map((a) => [a.accountId, a]));
  const text = f.text?.trim().toLowerCase();
  const cat = f.category?.trim().toLowerCase();
  const catIds = new Set<string>();
  if (cat) for (const a of accounts) if (a.accountName.toLowerCase() === cat || a.accountId.toLowerCase() === cat) catIds.add(a.accountId.toLowerCase()), catIds.add(a.accountName.toLowerCase());
  return txs.filter((t) => {
    if (!f.includeIgnored && t.isIgnored) return false;
    if (f.onlyConfirmed && t.status !== "CONFIRMED") return false;
    if (f.from !== undefined && t.date < f.from) return false;
    if (f.to !== undefined && t.date >= f.to) return false;
    if (f.type && t.type !== f.type.toUpperCase()) return false;
    if (f.accountId && t.accountId !== f.accountId && t.targetAccountId !== f.accountId) return false;
    if (cat && !(t.category.toLowerCase() === cat || catIds.has(t.category.toLowerCase()))) return false;
    if (f.paidByUid) {
      const owner = payerUid(t, byId);
      const joint = !owner.trim() || owner.toLowerCase() === "shared" || owner.toLowerCase() === "both";
      if (f.paidByUid === "SHARED" ? !joint : owner !== f.paidByUid) return false;
    }
    if (f.minAmount !== undefined && t.amount < f.minAmount) return false;
    if (f.maxAmount !== undefined && t.amount > f.maxAmount) return false;
    if (text && !`${t.payeeName} ${t.category} ${t.tag}`.toLowerCase().includes(text)) return false;
    return true;
  });
}

export function txView(t: Transaction, accounts: Account[], ownerName: (uid: string) => string) {
  const byId = new Map(accounts.map((a) => [a.accountId, a]));
  return {
    id: t.transactionId,
    date: isoDate(t.date),
    type: t.type,
    amount: round2(t.amount),
    payee: t.payeeName,
    category: categoryLabel(accounts, t.category),
    account: byId.get(t.accountId)?.accountName ?? t.accountId,
    transferTo: t.targetAccountId ? byId.get(t.targetAccountId)?.accountName ?? t.targetAccountId : undefined,
    paidFromAccountOf: ownerName(payerUid(t, byId)),
    status: t.status,
    flags: [t.isIgnored && "ignored", t.isProbablyDuplicate && "probable_duplicate", t.isLoanEmi && "loan_emi"].filter(Boolean),
    tag: t.tag || undefined,
  };
}

export interface CategoryTotal { category: string; spent: number; transactions: number; share: number }

/**
 * Net spending (refunds subtracted) per category in [from, to). Like the app, this leaves out
 * "Reconciliation Adjustment" entries: corrections to match a statement, not spending.
 */
export function spendingByCategory(txs: Transaction[], accounts: Account[], from: number, to: number, opts: { paidByUid?: string } = {}): { total: number; categories: CategoryTotal[] } {
  const isExp = isExpenseCategoryFn(accounts);
  const rows = filterTransactions(txs, { from, to, paidByUid: opts.paidByUid, onlyConfirmed: true }, accounts);
  const totals = new Map<string, { spent: number; n: number }>();
  for (const t of rows) {
    const s = spendOf(t, isExp);
    if (s === 0) continue;
    const label = categoryLabel(accounts, t.category.trim());
    const cur = totals.get(label) ?? { spent: 0, n: 0 };
    totals.set(label, { spent: cur.spent + s, n: cur.n + 1 });
  }
  const total = [...totals.values()].reduce((s, v) => s + v.spent, 0);
  const categories = [...totals].map(([category, v]) => ({
    category, spent: round2(v.spent), transactions: v.n, share: total > 0 ? round2((v.spent / total) * 100) / 100 : 0,
  })).sort((a, b) => b.spent - a.spent);
  return { total: round2(total), categories };
}

const lineTotal = (txs: Transaction[], f: (t: Transaction) => number) => txs.reduce((s, t) => s + f(t), 0);

export function monthlySummary(txs: Transaction[], accounts: Account[], members: Member[], monthStart: number) {
  const [start, end] = monthBounds(monthStart);
  const isExp = isExpenseCategoryFn(accounts);
  const name = ownerNameFn(members);
  const byId = new Map(accounts.map((a) => [a.accountId, a]));
  const inMonth = filterTransactions(txs, { from: start, to: end, onlyConfirmed: true }, accounts);
  // Net correction booked by reconciling (positive: the statement had more spending than the app).
  const adjustment = lineTotal(inMonth.filter((t) => t.category.trim().toLowerCase() === RECONCILIATION_CATEGORY.toLowerCase()), (t) => (t.type === "EXPENSE" ? t.amount : t.type === "INCOME" ? -t.amount : 0));
  const waiting = filterTransactions(txs, { from: start, to: end }, accounts).filter((t) => t.status === "PENDING_REVIEW");
  const income = inMonth.reduce((s, t) => s + incomeOf(t, isExp), 0);
  const spent = inMonth.reduce((s, t) => s + spendOf(t, isExp), 0);
  const byPayer = new Map<string, number>();
  for (const t of inMonth) {
    const s = spendOf(t, isExp);
    if (s === 0) continue;
    const who = name(payerUid(t, byId));
    byPayer.set(who, (byPayer.get(who) ?? 0) + s);
  }
  const prevStart = monthBounds(addMonths(start, -1))[0];
  const prev = spendingByCategory(txs, accounts, prevStart, start);
  const cur = spendingByCategory(txs, accounts, start, end);
  const biggest = inMonth.filter((t) => t.type === "EXPENSE" && !isNonSpending(t.category))
    .sort((a, b) => b.amount - a.amount).slice(0, 5).map((t) => txView(t, accounts, name));
  return {
    month: isoDate(start).slice(0, 7),
    income: round2(income),
    spent: round2(spent),
    saved: round2(income - spent),
    savingsRate: income > 0 ? round2((income - spent) / income) : null,
    previousMonthSpent: prev.total,
    changeVsPreviousMonth: round2(spent - prev.total),
    topCategories: cur.categories.slice(0, 8),
    spentByWhoPaid: [...byPayer].map(([who, v]) => ({ who, spent: round2(v) })).sort((a, b) => b.spent - a.spent),
    biggestExpenses: biggest,
    reconciliationCorrectionsNotCounted: round2(adjustment),
    notCountedAwaitingReview: { count: waiting.length, amount: round2(lineTotal(waiting, (t) => t.amount)) },
  };
}
