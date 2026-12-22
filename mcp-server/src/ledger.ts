// Port of LedgerRules.kt (balances, what counts as spending) and BudgetRules.kt.
import { monthBounds } from "./dates.js";
import { Account, Budget, Transaction, kindOf, mainCategory, subCategory } from "./model.js";

export const RECONCILIATION_CATEGORY = "Reconciliation Adjustment";
export const INVESTMENT_CHANGE_CATEGORY = "Investment Gain/Loss";

const lc = (s: string) => s.toLowerCase();

/** Moves a balance: everything except ignored entries (suspected duplicates count, as in the app). */
export function countsInBalance(t: Transaction): boolean {
  return !t.isIgnored;
}

/** Confirmed and not ignored: what spending, income and budgets are worked out from. */
export function isCounted(t: Transaction): boolean {
  return !t.isIgnored && t.status === "CONFIRMED";
}

/** Investment value changes and reconcile corrections are neither spending nor income. */
export function isNonSpending(category: string): boolean {
  const c = lc(category.trim());
  return c === lc(INVESTMENT_CHANGE_CATEGORY) || c === lc(RECONCILIATION_CATEGORY);
}

export type IsExpenseCategory = (category: string) => boolean;

/** An expense adds its amount, a refund (income against an expense category) takes it back. */
export function spendOf(t: Transaction, isExpenseCategory: IsExpenseCategory): number {
  if (!isCounted(t) || isNonSpending(t.category)) return 0;
  if (t.type === "EXPENSE") return t.amount;
  if (t.type === "INCOME" && isExpenseCategory(t.category.trim())) return -t.amount;
  return 0;
}

/** Real income only: not refunds or investment value changes. */
export function incomeOf(t: Transaction, isExpenseCategory: IsExpenseCategory): number {
  return isCounted(t) && t.type === "INCOME" && !isNonSpending(t.category) && !isExpenseCategory(t.category.trim()) ? t.amount : 0;
}

export function fromSums(account: Account, debitSum: number, creditSum: number): number {
  const isBalanceSheet = account.accountType === "ASSET" || account.accountType === "LIABILITY";
  const opening = isBalanceSheet ? account.openingBalance : 0;
  if (kindOf(account) === "LOAN") return -(Math.abs(opening) + creditSum - debitSum);
  if (account.accountType === "LIABILITY") return opening + creditSum - debitSum;
  return opening + debitSum - creditSum;
}

/**
 * Account balance from the ledger. Assets: opening + debits - credits. Credit cards: dues,
 * opening + credits - debits. Loans: negative outstanding. [upTo] counts only entries on or before it.
 */
export function balance(account: Account, txs: Transaction[], upTo?: number): number {
  let debit = 0, credit = 0;
  for (const t of txs) {
    if (!countsInBalance(t) || (upTo !== undefined && t.date > upTo)) continue;
    if (t.debitAccountId === account.accountId) debit += t.amount;
    if (t.creditAccountId === account.accountId) credit += t.amount;
  }
  return fromSums(account, debit, credit);
}

export function balances(accounts: Account[], txs: Transaction[]): Map<string, number> {
  const debits = new Map<string, number>();
  const credits = new Map<string, number>();
  for (const t of txs) {
    if (!countsInBalance(t)) continue;
    debits.set(t.debitAccountId, (debits.get(t.debitAccountId) ?? 0) + t.amount);
    credits.set(t.creditAccountId, (credits.get(t.creditAccountId) ?? 0) + t.amount);
  }
  return new Map(accounts.map((a) => [a.accountId, fromSums(a, debits.get(a.accountId) ?? 0, credits.get(a.accountId) ?? 0)]));
}

export function loanPaidInMonth(loanId: string, txs: Transaction[], time: number): boolean {
  const [start, end] = monthBounds(time);
  return txs.some((t) => !t.isIgnored && t.isLoanEmi && t.debitAccountId === loanId && t.date >= start && t.date < end);
}

// ---- Categories and budgets (BudgetRules.kt) -----------------------------------------------

function findAccount(accounts: Account[], name: string): Account | undefined {
  return accounts.find((a) => lc(a.accountName) === lc(name) || lc(a.accountId) === lc(name));
}

/** The category account a transaction's category name or id refers to. */
export function categoryAccount(categories: Account[], category: string): Account | undefined {
  return findAccount(categories, category);
}

export function categoryLabel(categories: Account[], category: string): string {
  return findAccount(categories, category)?.accountName ?? category;
}

export function grouping(categories: Account[]): (category: string) => [string, string] {
  return (category) => {
    const c = findAccount(categories, category);
    return [c ? mainCategory(c).trim() : "", c ? subCategory(c).trim() : category];
  };
}

export function isExpenseCategoryFn(categories: Account[]): IsExpenseCategory {
  return (category) => findAccount(categories, category)?.accountType === "EXPENSE";
}

export function budgetMatches(b: Budget, category: string, main: string, sub: string): boolean {
  if (b.isOverall) return true;
  const matchesSub = b.subCategory.trim() !== "" && (lc(b.subCategory) === lc(sub) || lc(b.subCategory) === lc(category));
  const matchesMain = b.subCategory.trim() === "" && b.mainCategory.trim() !== "" && (lc(b.mainCategory) === lc(main) || lc(b.mainCategory) === lc(category));
  const matchesLegacy = b.category.trim() !== "" && (lc(b.category) === lc(category) || lc(b.category) === lc(main) || lc(b.category) === lc(sub));
  return matchesSub || matchesMain || matchesLegacy;
}

/** Counted spending toward a budget in the calendar month containing [now], net of refunds. */
export function monthlySpent(b: Budget, txs: Transaction[], categories: Account[], now: number): number {
  const [start, end] = monthBounds(now);
  const isExp = isExpenseCategoryFn(categories);
  const group = grouping(categories);
  let total = 0;
  for (const t of txs) {
    if (t.date < start || t.date >= end) continue;
    const amount = spendOf(t, isExp);
    if (amount === 0) continue;
    const category = t.category.trim();
    const [main, sub] = group(category);
    if (budgetMatches(b, category, main, sub)) total += amount;
  }
  return total;
}

export function budgetAlertStage(spent: number, limit: number): "over" | "80" | null {
  if (limit <= 0) return null;
  if (spent > limit) return "over";
  if (spent >= 0.8 * limit) return "80";
  return null;
}

export function budgetLabel(b: Budget): string {
  if (b.isOverall) return "Family budget";
  return b.subCategory.trim() || b.mainCategory.trim() || b.category;
}
