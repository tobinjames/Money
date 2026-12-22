// Plain-data versions of the app's Kotlin models (app/src/main/java/com/example/data/Models.kt).
// Only the fields the analysis needs are kept. Raw Firestore documents are turned into these by
// the `parse*` functions, which are lenient because older documents miss newer fields.

export const SHARED = "SHARED";

export type EntryType = "EXPENSE" | "INCOME" | "TRANSFER";
export type TxStatus = "CONFIRMED" | "PENDING_REVIEW";
export type AccountKind = "SAVINGS_ACCOUNT" | "CREDIT_CARD" | "FIXED_DEPOSIT" | "MUTUAL_FUND" | "LOAN";

export interface Account {
  accountId: string;
  accountName: string;
  /** "ASSET", "LIABILITY", "INCOME" or "EXPENSE" (the last two are categories). */
  accountType: string;
  openingBalance: number;
  ownerUserId: string;
  ownerFirstName: string;
  annualInterestRate: number;
  remainingMonths: number;
  monthlyEmi: number;
  billingCycleDay: number;
  paymentDueDay: number;
  customMainCategory: string;
  customSubCategory: string;
  netWorthGroup: string;
  lastReconciledDate: number | null;
}

export interface Transaction {
  transactionId: string;
  amount: number;
  date: number;
  payeeName: string;
  debitAccountId: string;
  creditAccountId: string;
  type: EntryType;
  /** Category name or id (the debit side of an expense, the credit side of income). */
  category: string;
  /** The bank account / card / cash the money moved through. */
  accountId: string;
  targetAccountId: string | null;
  status: TxStatus;
  isIgnored: boolean;
  isProbablyDuplicate: boolean;
  isLoanEmi: boolean;
  paidByUserId: string;
  ownerUserId: string;
  tag: string;
  scope: string;
}

export interface Reminder {
  id: string;
  title: string;
  dueDate: number;
  amount: number;
  type: string;
  isRecurring: boolean;
  isPaid: boolean;
  accountId: string | null;
  dueDay: number;
  statementDate: number;
  ownerUserId: string;
}

export interface Reserve {
  id: string;
  name: string;
  amount: number;
  target: number;
  targetDate: number;
  monthlyContribution: number;
  keptInAccountId: string;
  createdByUserId: string;
}

export interface Budget {
  budgetId: string;
  category: string;
  mainCategory: string;
  subCategory: string;
  monthlyLimit: number;
  isOverall: boolean;
}

export interface Member {
  uid: string;
  firstName: string;
  email: string;
}

// ---- Derived account properties (mirror Account's computed vals in Models.kt) ---------------

export function looksLikeLoan(a: Account): boolean {
  return a.accountType === "LIABILITY" && (a.annualInterestRate > 0 || a.monthlyEmi > 0 || a.remainingMonths > 0);
}

export function mainCategory(a: Account): string {
  if (a.customMainCategory.trim()) return a.customMainCategory;
  switch (a.accountType) {
    case "ASSET": return "Bank Accounts";
    case "LIABILITY": return looksLikeLoan(a) ? "Loans" : "Credit Cards";
    case "INCOME": return "Direct Income";
    case "EXPENSE": return "Indirect Expenses";
    default: return "Bank Accounts";
  }
}

export function subCategory(a: Account): string {
  return a.customSubCategory.trim() ? a.customSubCategory : a.accountName;
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function kindOf(a: Account): AccountKind {
  const main = mainCategory(a);
  if (a.accountType === "LIABILITY" && eq(main, "Loans")) return "LOAN";
  if (a.accountType === "LIABILITY") return "CREDIT_CARD";
  if (a.accountType === "ASSET" && eq(main, "Fixed Deposits")) return "FIXED_DEPOSIT";
  if (a.accountType === "ASSET" && eq(main, "Mutual Funds")) return "MUTUAL_FUND";
  return "SAVINGS_ACCOUNT";
}

// ---- Lenient parsing of raw Firestore data --------------------------------------------------

type Raw = Record<string, unknown>;

const num = (v: unknown, d = 0): number => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return d;
};
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
const bool = (v: unknown, d = false): boolean => (typeof v === "boolean" ? v : d);

/** Epoch millis from a number or a Firestore Timestamp. */
function millis(v: unknown, d = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v && typeof v === "object" && typeof (v as { toMillis?: unknown }).toMillis === "function") {
    return (v as { toMillis(): number }).toMillis();
  }
  return d;
}

export function parseAccount(id: string, d: Raw): Account {
  return {
    accountId: str(d.accountId) || id,
    accountName: str(d.accountName),
    accountType: str(d.accountType, "ASSET"),
    openingBalance: num(d.openingBalance),
    ownerUserId: str(d.ownerUserId),
    ownerFirstName: str(d.ownerFirstName),
    annualInterestRate: num(d.annualInterestRate),
    remainingMonths: num(d.remainingMonths),
    monthlyEmi: num(d.monthlyEmi),
    billingCycleDay: num(d.billingCycleDay),
    paymentDueDay: num(d.paymentDueDay),
    customMainCategory: str(d.customMainCategory),
    customSubCategory: str(d.customSubCategory),
    netWorthGroup: str(d.netWorthGroup),
    lastReconciledDate: d.lastReconciledDate == null ? null : millis(d.lastReconciledDate),
  };
}

/**
 * Mirrors LedgerRules.toLedger, which the app applies to everything it loads: debit and credit
 * always follow type, category and accounts. The stored debit/credit only fill in missing fields.
 */
export function parseTransaction(id: string, d: Raw): Transaction {
  const entry = str(d.type) || str(d.entryType, "EXPENSE");
  const type: EntryType = entry === "INCOME" || entry === "TRANSFER" ? entry : "EXPENSE";
  const storedDebit = str(d.debitAccountId);
  const storedCredit = str(d.creditAccountId);
  const accountId = str(d.accountId) || (type === "INCOME" ? storedDebit : storedCredit);
  const category = type === "TRANSFER"
    ? str(d.category) || "Transfer"
    : str(d.category) || (type === "EXPENSE" ? storedDebit || "Others" : storedCredit || "Salary");
  const target = type === "TRANSFER" ? str(d.targetAccountId) || storedDebit : null;
  const debit = type === "EXPENSE" ? category : type === "INCOME" ? accountId : target ?? "";
  const credit = type === "INCOME" ? category : accountId;
  const tid = str(d.transactionId) || str(d.id) || id;
  const payee = str(d.payeeName) || str(d.narration);
  return {
    transactionId: tid,
    amount: num(d.amount),
    date: millis(d.date) || millis(d.timestamp),
    payeeName: payee,
    debitAccountId: debit,
    creditAccountId: credit,
    type,
    category,
    accountId,
    targetAccountId: target,
    status: str(d.status) === "PENDING_REVIEW" ? "PENDING_REVIEW" : "CONFIRMED",
    // Firestore's Android mapper drops the "is" of an unannotated Boolean, so this can be stored
    // as "ignored"; accept both names.
    isIgnored: bool(d.isIgnored) || bool(d.ignored),
    isProbablyDuplicate: bool(d.isProbablyDuplicate),
    isLoanEmi: bool(d.isLoanEmi),
    paidByUserId: str(d.paidByUserId),
    ownerUserId: str(d.ownerUserId),
    tag: str(d.tag),
    scope: str(d.scope, "FAMILY"),
  };
}

export function parseReminder(id: string, d: Raw): Reminder {
  return {
    id: str(d.id) || id,
    title: str(d.title),
    dueDate: millis(d.dueDate),
    amount: num(d.amount),
    type: str(d.type, "Credit Card"),
    isRecurring: bool(d.isRecurring),
    isPaid: bool(d.isPaid),
    accountId: d.accountId == null ? null : str(d.accountId),
    dueDay: num(d.dueDay),
    statementDate: millis(d.statementDate),
    ownerUserId: str(d.ownerUserId),
  };
}

export function parseReserve(id: string, d: Raw): Reserve {
  return {
    id: str(d.id) || id,
    name: str(d.name),
    amount: num(d.amount),
    target: num(d.target),
    targetDate: millis(d.targetDate),
    monthlyContribution: num(d.monthlyContribution),
    keptInAccountId: str(d.keptInAccountId),
    createdByUserId: str(d.createdByUserId),
  };
}

export function parseBudget(id: string, d: Raw): Budget {
  return {
    budgetId: str(d.budgetId) || id,
    category: str(d.category),
    mainCategory: str(d.mainCategory),
    subCategory: str(d.subCategory),
    monthlyLimit: num(d.monthlyLimit),
    isOverall: bool(d.isOverall),
  };
}

export function parseMembers(household: Raw): Member[] {
  const members = (household.members ?? {}) as Record<string, Raw>;
  return Object.entries(members).map(([uid, m]) => ({
    uid,
    firstName: str(m?.firstName),
    email: str(m?.email),
  }));
}
