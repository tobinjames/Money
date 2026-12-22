// Compares statement lines (typed in chat by the user) with the app's transactions for one
// account. Pure and read-only: it reports differences and never changes anything.
import { DAY_MS, endOfDay, isoDate, startOfDay } from "./dates.js";
import { countsInBalance } from "./ledger.js";
import { Transaction } from "./model.js";

export interface StatementLine {
  /** Local date, epoch ms (start of day). */
  date: number;
  /** Always positive. */
  amount: number;
  /** "debit": money out of a bank account or a charge on a card. "credit": money in or a card payment/refund. */
  direction: "debit" | "credit";
  description: string;
}

export interface AppEntry {
  id: string;
  date: number;
  amount: number;
  direction: "debit" | "credit";
  description: string;
  status: string;
  /** False for entries the app leaves out of balances: ignored, or suspected duplicates. */
  counted: boolean;
}

/**
 * Account-relative direction of a ledger entry: the credit side of the account is money out of a
 * bank account, and a charge on a card; the debit side is money in, or a card payment.
 */
export function entriesForAccount(accountId: string, txs: Transaction[]): AppEntry[] {
  const out: AppEntry[] = [];
  for (const t of txs) {
    const isCredit = t.creditAccountId === accountId;
    const isDebit = t.debitAccountId === accountId;
    if (!isCredit && !isDebit) continue;
    out.push({
      id: t.transactionId, date: t.date, amount: t.amount, direction: isCredit ? "debit" : "credit",
      description: t.payeeName, status: t.status, counted: countsInBalance(t),
    });
  }
  return out;
}

export interface CompareOptions {
  /** Days a posting date may differ from the app's date and still match. Default 3. */
  dateToleranceDays?: number;
  /** Amounts within this are equal. Default 0.01. */
  amountTolerance?: number;
  /** The statement's own period (epoch ms, inclusive days). Defaults to the first and last line. */
  periodStart?: number;
  periodEnd?: number;
}

/** The same amount up to this many days away is reported as a date difference. */
const FAR_DAYS = 10;

const STOP = new Set(["upi", "pos", "ach", "imps", "neft", "the", "and", "to", "from", "payment", "txn", "ref", "inr", "debit", "credit", "card", "online"]);
function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)));
}
function similarity(a: string, b: string): number {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const w of ta) if (tb.has(w)) hit++;
  return hit / Math.min(ta.size, tb.size);
}

export interface Mismatch {
  statement: StatementLine & { index: number };
  appEntry: AppEntry;
  reason: "amount_differs" | "date_differs" | "direction_differs";
  detail: string;
}

export interface CompareResult {
  summary: {
    statementLines: number; appEntriesInPeriod: number; matched: number;
    missingInApp: number; mismatched: number; possibleDuplicatesInApp: number; onlyInApp: number;
    statementTotalDebit: number; statementTotalCredit: number; appTotalDebit: number; appTotalCredit: number;
  };
  matched: Array<{ statementIndex: number; appId: string }>;
  missingInApp: Array<StatementLine & { index: number; leftOutInApp?: AppEntry }>;
  mismatched: Mismatch[];
  possibleDuplicatesInApp: Array<{ appEntry: AppEntry; duplicateOfStatementIndex: number }>;
  onlyInApp: AppEntry[];
}

const sumAmt = (xs: Array<{ amount: number }>) => Math.round(xs.reduce((s, x) => s + x.amount, 0) * 100) / 100;

export function compareStatement(lines: StatementLine[], entries: AppEntry[], opts: CompareOptions = {}): CompareResult {
  const tolDays = opts.dateToleranceDays ?? 3;
  const tolAmt = opts.amountTolerance ?? 0.01;
  const window = tolDays * DAY_MS;
  const indexed = lines.map((l, index) => ({ ...l, index }));

  // Entries just outside the period can match a line, but are never reported on their own.
  const periodStart = opts.periodStart ?? lines.reduce((m, l) => Math.min(m, l.date), Infinity);
  const periodEnd = endOfDay(opts.periodEnd ?? lines.reduce((m, l) => Math.max(m, l.date), -Infinity));
  const reach = Math.max(window, FAR_DAYS * DAY_MS);
  const near = entries.filter((e) => e.date >= periodStart - reach && e.date <= periodEnd + reach);
  const pool = near.filter((e) => e.counted);
  const inPeriod = pool.filter((e) => e.date >= periodStart && e.date <= periodEnd);

  const usedApp = new Set<string>();
  const usedLine = new Set<number>();
  const matched: CompareResult["matched"] = [];
  const sameAmt = (a: number, b: number) => Math.abs(a - b) <= tolAmt;
  const dayDiff = (a: number, b: number) => Math.round(Math.abs(startOfDay(a) - startOfDay(b)) / DAY_MS) * DAY_MS;

  // Pass 1: same direction, same amount, date within the window. Closest date (then description) first.
  const candidates: Array<{ li: number; app: AppEntry; score: number }> = [];
  for (const l of indexed) {
    for (const e of pool) {
      if (e.direction !== l.direction || !sameAmt(e.amount, l.amount)) continue;
      const dd = dayDiff(e.date, l.date);
      if (dd > window) continue;
      candidates.push({ li: l.index, app: e, score: dd / DAY_MS - similarity(l.description, e.description) * 0.5 });
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  for (const c of candidates) {
    if (usedLine.has(c.li) || usedApp.has(c.app.id)) continue;
    usedLine.add(c.li); usedApp.add(c.app.id);
    matched.push({ statementIndex: c.li, appId: c.app.id });
  }

  // Pass 2: leftovers that look like the same entry recorded slightly differently, best first.
  const mismatched: Mismatch[] = [];
  const close: Array<Mismatch & { score: number }> = [];
  for (const l of indexed) {
    if (usedLine.has(l.index)) continue;
    for (const e of pool) {
      if (usedApp.has(e.id)) continue;
      const dd = dayDiff(e.date, l.date);
      const sim = similarity(l.description, e.description);
      const equal = sameAmt(e.amount, l.amount), sameDir = e.direction === l.direction;
      const pair = { statement: l, appEntry: e };
      if (equal && !sameDir && dd <= window) {
        close.push({ ...pair, reason: "direction_differs", detail: `statement says ${l.direction}, app has it as ${e.direction}`, score: 3 + sim });
      } else if (equal && sameDir && dd <= FAR_DAYS * DAY_MS) {
        close.push({ ...pair, reason: "date_differs", detail: `statement ${isoDate(l.date)}, app ${isoDate(e.date)}`, score: 2 + sim - dd / DAY_MS / 100 });
      } else if (!equal && sameDir && dd <= window && sim >= 0.5) {
        close.push({ ...pair, reason: "amount_differs", detail: `statement ${l.amount.toFixed(2)}, app ${e.amount.toFixed(2)}; similar description, may still be two different entries`, score: sim - Math.abs(l.amount - e.amount) / Math.max(l.amount, e.amount) });
      }
    }
  }
  close.sort((a, b) => b.score - a.score);
  for (const { score: _score, ...m } of close) {
    if (usedLine.has(m.statement.index) || usedApp.has(m.appEntry.id)) continue;
    usedLine.add(m.statement.index); usedApp.add(m.appEntry.id);
    mismatched.push(m);
  }

  // A missing line may be in the app after all, but ignored or set aside as a suspected duplicate.
  const leftOut = near.filter((e) => !e.counted);
  const missingInApp = indexed.filter((l) => !usedLine.has(l.index)).map((l) => {
    const i = leftOut.findIndex((e) => e.direction === l.direction && sameAmt(e.amount, l.amount) && dayDiff(e.date, l.date) <= window);
    return i < 0 ? l : { ...l, leftOutInApp: leftOut.splice(i, 1)[0] };
  });

  // Leftover app entries: a copy of something already matched is a possible duplicate; the rest are only in the app.
  const matchedApp = new Map(matched.map((m) => [m.appId, m.statementIndex]));
  const matchedEntries = pool.filter((e) => matchedApp.has(e.id));
  const possibleDuplicatesInApp: CompareResult["possibleDuplicatesInApp"] = [];
  const onlyInApp: AppEntry[] = [];
  for (const e of inPeriod) {
    if (usedApp.has(e.id)) continue;
    const twin = matchedEntries.find((m) => m.direction === e.direction && sameAmt(m.amount, e.amount) && dayDiff(m.date, e.date) <= window);
    if (twin) possibleDuplicatesInApp.push({ appEntry: e, duplicateOfStatementIndex: matchedApp.get(twin.id)! });
    else onlyInApp.push(e);
  }

  const dir = (xs: Array<{ direction: string; amount: number }>, d: string) => sumAmt(xs.filter((x) => x.direction === d));
  return {
    summary: {
      statementLines: lines.length, appEntriesInPeriod: inPeriod.length, matched: matched.length,
      missingInApp: missingInApp.length, mismatched: mismatched.length,
      possibleDuplicatesInApp: possibleDuplicatesInApp.length, onlyInApp: onlyInApp.length,
      statementTotalDebit: dir(lines, "debit"), statementTotalCredit: dir(lines, "credit"),
      appTotalDebit: dir(inPeriod, "debit"), appTotalCredit: dir(inPeriod, "credit"),
    },
    matched, missingInApp, mismatched, possibleDuplicatesInApp, onlyInApp,
  };
}
