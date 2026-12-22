// Ports of FreeToSpendRules.kt, ReminderRules.kt (card statements), NetWorthRules.kt and PayerRules.kt.
import { DAY_MS, addMonths, dateOnDay } from "./dates.js";
import {
  balance, balances, countsInBalance, loanPaidInMonth,
} from "./ledger.js";
import { Account, Reminder, Reserve, SHARED, Transaction, kindOf, mainCategory } from "./model.js";

const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((s, x) => s + f(x), 0);
const isShared = (uid: string) => uid.toLowerCase() === SHARED.toLowerCase();

export const DEFAULT_HORIZON_DAYS = 30;

// ---- Who paid (PayerRules.kt) ---------------------------------------------------------------

/** Owner uid of the account the money moved through; the entry's own owner when that account is gone. */
export function payerUid(tx: Transaction, accounts: Map<string, Account>): string {
  const owner = accounts.get(tx.accountId)?.ownerUserId;
  return owner && owner.trim() ? owner : tx.ownerUserId;
}

// ---- Account classification (FreeToSpendRules.kt) -------------------------------------------

export const countsFor = (ownerUserId: string, myUid: string) => ownerUserId === myUid || isShared(ownerUserId);
export const isLiquid = (a: Account) => a.accountType === "ASSET" && kindOf(a) === "SAVINGS_ACCOUNT";
export const isCard = (a: Account) => a.accountType === "LIABILITY" && kindOf(a) === "CREDIT_CARD";

export function nextSalary(salaryDay: number, now: number): number {
  if (!(salaryDay >= 1 && salaryDay <= 31)) return now + DEFAULT_HORIZON_DAYS * DAY_MS;
  const d = new Date(now);
  let year = d.getFullYear(), month = d.getMonth();
  let pay = dateOnDay(year, month, salaryDay, 0);
  if (pay <= now) {
    if (month === 11) { year += 1; month = 0; } else month += 1;
    pay = dateOnDay(year, month, salaryDay, 0);
  }
  return pay;
}

// ---- Credit card statements (ReminderRules.kt) ----------------------------------------------

export interface BillCycle { key: string; statementDate: number; dueDate: number; month: number }

/** The statement made in the given month (0-based), and when it must be paid. */
function cycleFor(account: Account, year: number, month: number): BillCycle {
  const statement = dateOnDay(year, month, account.billingCycleDay, 23, 59, 59, 999);
  let dueYear = year, dueMonth = month;
  if (account.paymentDueDay <= account.billingCycleDay) {
    if (dueMonth === 11) { dueYear += 1; dueMonth = 0; } else dueMonth += 1;
  }
  const due = dateOnDay(dueYear, dueMonth, account.paymentDueDay, 18);
  return { key: `${String(year).padStart(4, "0")}_${String(month + 1).padStart(2, "0")}`, statementDate: statement, dueDate: due, month };
}

/** The most recent statement on or before [now]. */
export function latestStatement(account: Account, now: number): BillCycle {
  const d = new Date(now);
  let year = d.getFullYear(), month = d.getMonth();
  if (dateOnDay(year, month, account.billingCycleDay, 23, 59, 59, 999) > now) {
    if (month === 0) { year -= 1; month = 11; } else month -= 1;
  }
  return cycleFor(account, year, month);
}

export function nextStatement(account: Account, now: number): BillCycle {
  const last = latestStatement(account, now);
  let year = new Date(last.statementDate).getFullYear(), month = last.month + 1;
  if (month === 12) { year += 1; month = 0; }
  return cycleFor(account, year, month);
}

export function paymentsSince(account: Account, txs: Transaction[], statementDate: number): number {
  return sum(txs.filter((t) => countsInBalance(t) && t.debitAccountId === account.accountId && t.date > statementDate), (t) => t.amount);
}

export interface CardLine {
  account: Account;
  owed: number;
  billed: number;
  spentSinceStatement: number;
}

/** One card's dues split into billed (on a statement, unpaid) and still building up. */
export function cardLine(card: Account, txs: Transaction[], now: number, bal: number = balance(card, txs)): CardLine {
  const owed = Math.max(0, bal);
  if (!(card.billingCycleDay >= 1 && card.billingCycleDay <= 31)) return { account: card, owed, billed: owed, spentSinceStatement: 0 };
  const cycle = latestStatement(card, now);
  const statement = balance(card, txs, cycle.statementDate);
  const paid = paymentsSince(card, txs, cycle.statementDate);
  const billed = Math.min(owed, Math.max(0, statement - paid));
  const spent = sum(
    txs.filter((t) => countsInBalance(t) && t.creditAccountId === card.accountId && t.date > cycle.statementDate && t.date <= now),
    (t) => t.amount,
  );
  return { account: card, owed, billed, spentSinceStatement: spent };
}

// ---- Free to spend --------------------------------------------------------------------------

export interface BillLine { reminder: Reminder; dueDate: number }

function nextMonthlyDue(r: Reminder): number {
  const next = new Date(addMonths(r.dueDate, 1));
  const orig = new Date(r.dueDate);
  const anchor = r.dueDay >= 1 && r.dueDay <= 31 ? r.dueDay : orig.getDate();
  return dateOnDay(next.getFullYear(), next.getMonth(), anchor, orig.getHours(), orig.getMinutes());
}

export function billDue(r: Reminder, accounts: Account[], horizon: number): number | null {
  const linked = accounts.find((a) => a.accountId === r.accountId);
  if (r.statementDate > 0 || (linked && isCard(linked))) return null; // card dues are already counted
  let due: number;
  if (!r.isPaid) due = r.dueDate;
  else if (r.isRecurring) due = nextMonthlyDue(r);
  else return null;
  return due <= horizon ? due : null;
}

export function reminderOwner(r: Reminder, accounts: Account[]): string {
  const o = accounts.find((a) => a.accountId === r.accountId)?.ownerUserId;
  return o && o.trim() ? o : r.ownerUserId;
}

export function reserveCountsFor(reserve: Reserve, accounts: Account[], myUid: string): boolean {
  const a = accounts.find((x) => x.accountId === reserve.keptInAccountId);
  return a ? countsFor(a.ownerUserId, myUid) : reserve.createdByUserId === myUid;
}

export interface FreeToSpend {
  bankAndCash: number;
  accounts: Array<{ account: Account; balance: number }>;
  cardDues: number;
  cards: CardLine[];
  upcomingBills: number;
  bills: BillLine[];
  emis: Array<{ account: Account; amount: number }>;
  reserved: number;
  reserves: Reserve[];
  horizon: number;
  freeToSpend: number;
  unreviewed: number;
  unreviewedCount: number;
}

export function computeFreeToSpend(
  myUid: string, accounts: Account[], txs: Transaction[], reminders: Reminder[], reserves: Reserve[],
  salaryDay: number, now: number,
): FreeToSpend {
  const mine = accounts.filter((a) => countsFor(a.ownerUserId, myUid));
  const bal = balances(mine, txs);
  const liquid = mine.filter(isLiquid).map((account) => ({ account, balance: bal.get(account.accountId) ?? 0 }));
  const cards = mine.filter(isCard)
    .map((c) => cardLine(c, txs, now, bal.get(c.accountId) ?? 0))
    .filter((c) => c.owed > 0 || c.spentSinceStatement > 0);

  const horizon = nextSalary(salaryDay, now);
  const bills: BillLine[] = [];
  for (const r of reminders) {
    const owner = reminderOwner(r, accounts);
    if (owner.trim() && !countsFor(owner, myUid)) continue;
    const due = billDue(r, accounts, horizon);
    if (due !== null) bills.push({ reminder: r, dueDate: due });
  }
  bills.sort((a, b) => a.dueDate - b.dueDate);

  // A loan's EMI counts until this month's payment shows up, unless a reminder already covers it.
  const emis = mine
    .filter((a) => kindOf(a) === "LOAN" && a.monthlyEmi > 0)
    .filter((loan) => !reminders.some((r) => r.accountId === loan.accountId) && !loanPaidInMonth(loan.accountId, txs, now))
    .map((account) => ({ account, amount: account.monthlyEmi }));
  const myReserves = reserves.filter((r) => r.amount > 0 && reserveCountsFor(r, accounts, myUid));

  const bankAndCash = sum(liquid, (l) => l.balance);
  const cardDues = sum(cards, (c) => c.owed);
  const upcoming = sum(bills, (b) => b.reminder.amount) + sum(emis, (e) => e.amount);
  const reserved = sum(myReserves, (r) => r.amount);
  const counted = new Set([...liquid.map((l) => l.account.accountId), ...mine.filter(isCard).map((c) => c.accountId)]);
  const pending = txs.filter((t) => t.status === "PENDING_REVIEW" && countsInBalance(t) && (counted.has(t.debitAccountId) || counted.has(t.creditAccountId)));
  return {
    bankAndCash, accounts: liquid, cardDues, cards, upcomingBills: upcoming, bills, emis, reserved,
    reserves: myReserves, horizon, freeToSpend: bankAndCash - cardDues - upcoming - reserved,
    unreviewed: sum(pending, (t) => t.amount), unreviewedCount: pending.length,
  };
}

// ---- Net worth (NetWorthRules.kt) -----------------------------------------------------------

export type Scope = "MINE" | "PARTNER" | "COMBINED";

/** How much of [account] belongs to [scope]: 0, ½ (joint account, one partner) or 1. */
export function share(account: Account, scope: Scope, myUid: string | null): number {
  if (scope === "COMBINED" || myUid === null) return 1;
  const joint = !account.ownerUserId.trim() || isShared(account.ownerUserId);
  if (joint) return 0.5;
  const mine = account.ownerUserId === myUid;
  return scope === "MINE" ? (mine ? 1 : 0) : (mine ? 0 : 1);
}

export const countsForNetWorth = (a: Account) => a.accountType === "ASSET" || a.accountType === "LIABILITY";

/** Assets add; card dues and loans take away. */
export function signed(account: Account, bal: number): number {
  if (account.accountType === "ASSET") return bal;
  if (kindOf(account) === "LOAN") return bal; // already negative
  if (account.accountType === "LIABILITY") return -bal;
  return 0;
}

export function netWorthKind(a: Account): string {
  switch (kindOf(a)) {
    case "FIXED_DEPOSIT": return "Fixed deposits";
    case "MUTUAL_FUND": return "Investments";
    case "LOAN": return "Loans";
    case "CREDIT_CARD": return "Credit cards";
    default: {
      const main = mainCategory(a);
      if (main.toLowerCase() === "bank accounts") return "Bank";
      if (main.toLowerCase() === "cash") return "Cash";
      return main.trim() || "Other assets";
    }
  }
}

export interface Slice { label: string; amount: number; share: number }

function slices(groups: Map<string, number>): Slice[] {
  const positive = [...groups].filter(([, v]) => v > 0.005);
  const total = sum(positive, ([, v]) => v);
  if (total <= 0) return [];
  return positive.map(([label, amount]) => ({ label, amount, share: amount / total })).sort((a, b) => b.amount - a.amount);
}

export interface NetLine { label: string; net: number }

function netLines(rows: Array<{ label: string; value: number }>): NetLine[] {
  const m = new Map<string, NetLine>(); // group names are case-insensitive in the app
  for (const { label, value } of rows) {
    const line = m.get(label.toLowerCase()) ?? { label, net: 0 };
    line.net += value;
    m.set(label.toLowerCase(), line);
  }
  return [...m.values()].sort((a, b) => b.net - a.net);
}

export interface NetWorthSummary {
  netWorth: number; assets: number; owed: number;
  byKind: Slice[]; owedByKind: Slice[];
  /** Net per owner and per own group; can be negative, and adds up to net worth. */
  byOwner: NetLine[]; byGroup: NetLine[];
  accounts: Array<{ account: Account; value: number; share: number }>;
}

export function summarizeNetWorth(
  accounts: Account[], txs: Transaction[], myUid: string | null, scope: Scope, ownerName: (a: Account) => string,
): NetWorthSummary {
  const counted = accounts.filter((a) => countsForNetWorth(a) && share(a, scope, myUid) > 0);
  const bal = balances(counted, txs);
  const rows = counted.map((account) => ({
    account, share: share(account, scope, myUid),
    value: signed(account, bal.get(account.accountId) ?? 0) * share(account, scope, myUid),
  }));
  const pos = (v: number) => Math.max(v, 0), neg = (v: number) => -Math.min(v, 0);
  const group = (key: (a: Account) => string, f: (v: number) => number) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(key(r.account), (m.get(key(r.account)) ?? 0) + f(r.value));
    return m;
  };
  const assets = sum(rows, (r) => pos(r.value));
  const owed = sum(rows, (r) => neg(r.value));
  return {
    netWorth: assets - owed, assets, owed,
    byKind: slices(group(netWorthKind, pos)),
    owedByKind: slices(group(netWorthKind, neg)),
    byOwner: scope === "COMBINED" ? netLines(rows.map((r) => ({ label: ownerName(r.account), value: r.value }))) : [],
    byGroup: netLines(rows.map((r) => ({ label: r.account.netWorthGroup.trim() || "Not in a group", value: r.value }))),
    accounts: rows.sort((a, b) => Math.abs(b.value) - Math.abs(a.value)),
  };
}

// ---- Card bill forecast ----------------------------------------------------------------------

/** How far back the usual daily card spend is averaged over. */
export const PACE_DAYS = 90;

export interface CardForecast {
  card: Account;
  owedNow: number;
  lastStatement: { date: number; dueDate: number | null; amount: number; paidSince: number; stillUnpaid: number } | null;
  spentSinceStatement: number;
  nextStatementDate: number | null;
  nextDueDate: number | null;
  /** Average charge per day over the last [PACE_DAYS] days (or since the first charge). */
  dailyPace: number;
  /** New purchases on the next bill: spent so far this cycle plus the usual pace until it closes. */
  projectedNextBill: number | null;
}

/**
 * Per card: the last statement and what of it is unpaid, spending since, and an estimate of the
 * next bill. The estimate is not in the app. It uses a 90-day pace rather than this cycle's,
 * so one big purchase just after a statement doesn't blow it up. Unpaid dues are not in it.
 */
export function cardBillForecast(cards: Account[], txs: Transaction[], now: number): CardForecast[] {
  return cards.map((card) => {
    const line = cardLine(card, txs, now);
    const charges = txs.filter((t) => countsInBalance(t) && t.creditAccountId === card.accountId && t.date <= now && t.date > now - PACE_DAYS * DAY_MS);
    const firstCharge = charges.reduce((m, t) => Math.min(m, t.date), now);
    // At least 30 days, so a new card's first few purchases aren't read as a daily habit.
    const days = Math.min(PACE_DAYS, Math.max(30, (now - firstCharge) / DAY_MS));
    const dailyPace = sum(charges, (t) => t.amount) / days;
    if (!(card.billingCycleDay >= 1 && card.billingCycleDay <= 31)) {
      return { card, owedNow: line.owed, lastStatement: null, spentSinceStatement: 0, nextStatementDate: null, nextDueDate: null, dailyPace, projectedNextBill: null };
    }
    const last = latestStatement(card, now);
    const next = nextStatement(card, now);
    const hasDueDay = card.paymentDueDay >= 1 && card.paymentDueDay <= 31;
    return {
      card, owedNow: line.owed,
      lastStatement: {
        date: last.statementDate, dueDate: hasDueDay ? last.dueDate : null,
        amount: Math.max(0, balance(card, txs, last.statementDate)),
        paidSince: paymentsSince(card, txs, last.statementDate), stillUnpaid: line.billed,
      },
      spentSinceStatement: line.spentSinceStatement,
      nextStatementDate: next.statementDate, nextDueDate: hasDueDay ? next.dueDate : null,
      dailyPace,
      projectedNextBill: line.spentSinceStatement + dailyPace * ((next.statementDate - now) / DAY_MS),
    };
  });
}
