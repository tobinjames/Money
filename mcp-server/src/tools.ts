// The MCP tools. Every one only reads the household it is given and computes.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  filterTransactions, monthlySummary, ownerNameFn, resolvePerson, round2, spendingByCategory, txView,
} from "./analysis.js";
import { isoDate, monthBounds, parseIsoDate, startOfDay, endOfDay } from "./dates.js";
import { budgetAlertStage, budgetLabel, balances, monthlySpent } from "./ledger.js";
import { Account, Budget, Member, Reminder, Reserve, Transaction, kindOf, mainCategory } from "./model.js";
import { cardBillForecast, computeFreeToSpend, countsForNetWorth, isCard, summarizeNetWorth, Scope } from "./rules.js";
import { compareStatement, entriesForAccount } from "./statement.js";

export interface Household {
  id: string;
  name: string;
  members: Member[];
  accounts: Account[];
  transactions: Transaction[];
  budgets: Budget[];
  reminders: Reminder[];
  reserves: Reserve[];
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] });
const safe = <A>(fn: (a: A) => Promise<unknown>) => async (a: A) => { try { return ok(await fn(a)); } catch (e) { return fail(e); } };

function findAccount(all: Account[], ref: string): Account {
  // Categories live in the same collection; only real accounts can be asked for here.
  const accounts = all.filter(countsForNetWorth);
  const r = ref.trim().toLowerCase();
  const hits = accounts.filter((a) => a.accountId.toLowerCase() === r || a.accountName.toLowerCase() === r);
  const loose = hits.length ? hits : accounts.filter((a) => a.accountName.toLowerCase().includes(r));
  if (loose.length === 1) return loose[0];
  if (loose.length === 0) throw new Error(`No account matches "${ref}". Use list_accounts to see names.`);
  throw new Error(`"${ref}" matches several accounts: ${loose.map((a) => a.accountName).join(", ")}. Be more specific.`);
}

const money = round2;
const date = z.string().describe("YYYY-MM-DD, in the household's time zone");
const person = z.string().optional().describe("A member's first name or email, or 'joint'. Omit for everyone.");

function who(members: Member[], p: string | undefined): string | undefined {
  if (!p) return undefined;
  const uid = resolvePerson(members, p);
  if (!uid) throw new Error(`No household member matches "${p}". Members: ${members.map((m) => m.firstName || m.email).join(", ")}`);
  return uid;
}

/** The tools, with the data source passed in so they can be tested without Firebase. */
export function createServer(loadHousehold: () => Promise<Household>, clock: () => number = Date.now): McpServer {
  const server = new McpServer({ name: "money-readonly", version: "0.1.0" });

  server.registerTool("list_accounts", {
    description: "List the household's bank accounts, cards, cash, deposits, investments and loans with owner and current balance (cards show dues, loans show negative outstanding). Categories are excluded.",
    inputSchema: { include_categories: z.boolean().optional().describe("Also list expense/income categories") },
    annotations: READ_ONLY,
  }, safe(async ({ include_categories }) => {
    const h = await loadHousehold();
    const name = ownerNameFn(h.members);
    const bal = balances(h.accounts, h.transactions);
    const list = h.accounts.filter((a) => include_categories || a.accountType === "ASSET" || a.accountType === "LIABILITY");
    return {
      household: h.name,
      members: h.members.map((m) => m.firstName || m.email),
      accounts: list.map((a) => ({
        id: a.accountId, name: a.accountName, accountType: a.accountType, kind: kindOf(a), group: mainCategory(a),
        owner: name(a.ownerUserId), balance: money(bal.get(a.accountId) ?? 0),
        netWorthGroup: a.netWorthGroup || undefined,
        billingCycleDay: a.billingCycleDay || undefined, paymentDueDay: a.paymentDueDay || undefined,
        monthlyEmi: a.monthlyEmi || undefined,
      })),
      note: "Balances follow the app: assets = opening + in - out; cards = dues; loans = negative outstanding.",
    };
  }));

  server.registerTool("list_transactions", {
    description: "List transactions with filters. Amounts are in the app's currency, newest first. 'who_paid' is the owner of the account or card the money went through ('joint' for joint accounts).",
    inputSchema: {
      from: date.optional(), to: date.optional().describe("Inclusive end date"),
      account: z.string().optional().describe("Account name or id"),
      category: z.string().optional(), who_paid: person,
      type: z.enum(["EXPENSE", "INCOME", "TRANSFER"]).optional(),
      min_amount: z.number().optional(), max_amount: z.number().optional(),
      text: z.string().optional().describe("Matches payee, category or tag"),
      include_ignored: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional().describe("Default 100"),
    },
    annotations: READ_ONLY,
  }, safe(async (a) => {
    const h = await loadHousehold();
    const acct = a.account ? findAccount(h.accounts, a.account) : undefined;
    const rows = filterTransactions(h.transactions, {
      from: a.from ? parseIsoDate(a.from) : undefined, to: a.to ? endOfDay(parseIsoDate(a.to)) + 1 : undefined,
      accountId: acct?.accountId, category: a.category, paidByUid: who(h.members, a.who_paid), type: a.type,
      minAmount: a.min_amount, maxAmount: a.max_amount, text: a.text, includeIgnored: a.include_ignored,
    }, h.accounts).sort((x, y) => y.date - x.date);
    const limit = a.limit ?? 100;
    const name = ownerNameFn(h.members);
    return {
      matching: rows.length, returned: Math.min(limit, rows.length),
      totalAmount: money(rows.reduce((s, t) => s + t.amount, 0)),
      transactions: rows.slice(0, limit).map((t) => txView(t, h.accounts, name)),
    };
  }));

  server.registerTool("spending_by_category", {
    description: "Net spending per expense category over a period as the app counts it: refunds subtracted; ignored entries and ones awaiting review left out; reconciliation adjustments included as their own category.",
    inputSchema: { from: date, to: date.describe("Inclusive end date"), who_paid: person },
    annotations: READ_ONLY,
  }, safe(async (a) => {
    const h = await loadHousehold();
    const r = spendingByCategory(h.transactions, h.accounts, parseIsoDate(a.from), endOfDay(parseIsoDate(a.to)) + 1, { paidByUid: who(h.members, a.who_paid) });
    return { from: a.from, to: a.to, ...r };
  }));

  server.registerTool("monthly_summary", {
    description: "Income, spending, savings, top categories, who paid, biggest expenses and change versus the previous month, for one calendar month.",
    inputSchema: { month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("YYYY-MM, default current month") },
    annotations: READ_ONLY,
  }, safe(async ({ month }) => {
    const h = await loadHousehold();
    const start = month ? parseIsoDate(`${month}-01`) : monthBounds(clock())[0];
    return monthlySummary(h.transactions, h.accounts, h.members, start);
  }));

  server.registerTool("budgets", {
    description: "Monthly budgets with what is spent so far this month (or a given month), percent used and alert stage (80% / over).",
    inputSchema: { month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("YYYY-MM, default current month") },
    annotations: READ_ONLY,
  }, safe(async ({ month }) => {
    const h = await loadHousehold();
    const at = month ? parseIsoDate(`${month}-01`) : clock();
    return {
      month: isoDate(monthBounds(at)[0]).slice(0, 7),
      budgets: h.budgets.map((b) => {
        const spent = monthlySpent(b, h.transactions, h.accounts, at);
        return {
          name: budgetLabel(b), monthlyLimit: money(b.monthlyLimit), spent: money(spent), remaining: money(b.monthlyLimit - spent),
          percentUsed: b.monthlyLimit > 0 ? Math.round((spent / b.monthlyLimit) * 100) : null, alert: budgetAlertStage(spent, b.monthlyLimit),
        };
      }),
    };
  }));

  server.registerTool("free_to_spend", {
    description: "What one person can really spend until their next salary: bank + cash, minus everything owed on their credit cards, bills due before payday, loan EMIs not yet paid, and reserves. Joint accounts count for both partners.",
    inputSchema: {
      person: z.string().describe("Member first name or email"),
      salary_day: z.number().int().min(1).max(31).optional().describe("Day of month salary arrives (the app keeps it on the phone, so say it here). Default: look 30 days ahead."),
    },
    annotations: READ_ONLY,
  }, safe(async (a) => {
    const h = await loadHousehold();
    const uid = who(h.members, a.person);
    if (!uid || uid === "SHARED") throw new Error("Give a member's name, not 'joint'.");
    const now = clock();
    const f = computeFreeToSpend(uid, h.accounts, h.transactions, h.reminders, h.reserves, a.salary_day ?? 0, now);
    return {
      freeToSpend: money(f.freeToSpend),
      bankAndCash: money(f.bankAndCash), cardDues: money(f.cardDues), upcomingBills: money(f.upcomingBills), reserved: money(f.reserved),
      billsCountedUntil: isoDate(f.horizon),
      accounts: f.accounts.map((x) => ({ name: x.account.accountName, balance: money(x.balance) })),
      cards: f.cards.map((c) => ({ name: c.account.accountName, owed: money(c.owed), billed: money(c.billed), spentSinceStatement: money(c.spentSinceStatement) })),
      bills: f.bills.map((b) => ({ title: b.reminder.title, due: isoDate(b.dueDate), amount: money(b.reminder.amount) })),
      loanEmis: f.emis.map((e) => ({ loan: e.account.accountName, emi: money(e.amount) })),
      reserves: f.reserves.map((r) => ({ name: r.name, amount: money(r.amount) })),
      unreviewedSmsAlreadyCounted: { amount: money(f.unreviewed), count: f.unreviewedCount },
    };
  }));

  server.registerTool("net_worth", {
    description: "Net worth with assets, what is owed, and splits by kind, owner and the user's own groups. Joint accounts count HALF for each partner. Scope: combined (default), or one member.",
    inputSchema: { person: person },
    annotations: READ_ONLY,
  }, safe(async ({ person: p }) => {
    const h = await loadHousehold();
    const name = ownerNameFn(h.members);
    let scope: Scope = "COMBINED";
    let myUid: string | null = null;
    if (p && !["combined", "all", "family"].includes(p.trim().toLowerCase())) {
      myUid = who(h.members, p) ?? null;
      if (!myUid || myUid === "SHARED") throw new Error("Give a member's name or 'combined'.");
      scope = "MINE";
    }
    const s = summarizeNetWorth(h.accounts, h.transactions, myUid, scope, (acc) => name(acc.ownerUserId));
    const slice = (xs: Array<{ label: string; amount: number; share: number }>) => xs.map((x) => ({ label: x.label, amount: money(x.amount), share: money(x.share) }));
    return {
      scope: scope === "COMBINED" ? "combined" : name(myUid!), netWorth: money(s.netWorth), assets: money(s.assets), owed: money(s.owed),
      assetsByKind: slice(s.byKind), owedByKind: slice(s.owedByKind), netByOwner: s.byOwner.map((x) => ({ label: x.label, net: money(x.net) })), netByGroup: s.byGroup.map((x) => ({ label: x.label, net: money(x.net) })),
      accounts: s.accounts.map((r) => ({ name: r.account.accountName, owner: name(r.account.ownerUserId), valueCounted: money(r.value), shareCounted: r.share })),
    };
  }));

  server.registerTool("card_bill_forecast", {
    description: "For each credit card: dues now, the last statement and how much of it is still unpaid and when it is due, spending since the statement, and an estimate of new purchases on the next bill (spent so far plus the usual daily pace of the last 90 days). Unpaid dues are not in the estimate.",
    inputSchema: { person: person },
    annotations: READ_ONLY,
  }, safe(async ({ person: p }) => {
    const h = await loadHousehold();
    const uid = who(h.members, p);
    const name = ownerNameFn(h.members);
    const cards = h.accounts.filter(isCard).filter((c) => !uid || (uid === "SHARED" ? !c.ownerUserId.trim() || c.ownerUserId.toLowerCase() === "shared" : c.ownerUserId === uid || c.ownerUserId.toLowerCase() === "shared"));
    const f = cardBillForecast(cards, h.transactions, clock());
    return {
      totalOwedNow: money(f.reduce((s, c) => s + c.owedNow, 0)),
      cards: f.map((c) => ({
        name: c.card.accountName, owner: name(c.card.ownerUserId), owedNow: money(c.owedNow),
        lastStatement: c.lastStatement && { statementDate: isoDate(c.lastStatement.date), dueDate: c.lastStatement.dueDate ? isoDate(c.lastStatement.dueDate) : undefined, amount: money(c.lastStatement.amount), paidSince: money(c.lastStatement.paidSince), stillUnpaid: money(c.lastStatement.stillUnpaid) },
        spentSinceStatement: money(c.spentSinceStatement),
        nextStatementDate: c.nextStatementDate ? isoDate(c.nextStatementDate) : undefined,
        nextDueDate: c.nextDueDate ? isoDate(c.nextDueDate) : undefined,
        usualSpendPerDay: money(c.dailyPace),
        projectedNextBill: c.projectedNextBill === null ? undefined : money(c.projectedNextBill),
        note: c.lastStatement ? undefined : "No billing cycle day set on this card in the app, so no statement split is possible.",
      })),
    };
  }));

  server.registerTool("compare_statement", {
    description: "READ-ONLY reconciliation helper. Pass statement lines the user typed or pasted in chat for one account or card, and get back which lines are missing in the app, which entries differ (amount, date or direction), possible duplicates in the app, and app entries not on the statement. It never writes or fixes anything: the user makes any changes in the app. Statement amounts are positive; direction 'debit' = money out of a bank account / a purchase on a card, 'credit' = money in / a card payment or refund.",
    inputSchema: {
      account: z.string().describe("Account or card name or id"),
      lines: z.array(z.object({
        date: date, amount: z.number().positive(), direction: z.enum(["debit", "credit"]), description: z.string().optional(),
      })).min(1).max(1000),
      period_start: date.optional().describe("First day of the statement, YYYY-MM-DD. Give it with period_end when known, so app entries before the first line are checked too."),
      period_end: date.optional().describe("Last day of the statement, YYYY-MM-DD"),
      date_tolerance_days: z.number().int().min(0).max(10).optional().describe("Default 3"),
    },
    annotations: READ_ONLY,
  }, safe(async (a) => {
    const h = await loadHousehold();
    const acct = findAccount(h.accounts, a.account);
    const lines = a.lines.map((l) => ({ date: startOfDay(parseIsoDate(l.date)), amount: l.amount, direction: l.direction, description: l.description ?? "" }));
    const r = compareStatement(lines, entriesForAccount(acct.accountId, h.transactions), {
      dateToleranceDays: a.date_tolerance_days,
      periodStart: a.period_start ? parseIsoDate(a.period_start) : undefined, periodEnd: a.period_end ? parseIsoDate(a.period_end) : undefined,
    });
    const d = (t: number) => isoDate(t);
    const line = (l: { index: number; date: number; amount: number; direction: string; description: string }) => ({ index: l.index, date: d(l.date), amount: l.amount, direction: l.direction, description: l.description });
    const app = (e: { id: string; date: number; amount: number; direction: string; description: string; status: string }) => ({ id: e.id, date: d(e.date), amount: money(e.amount), direction: e.direction, description: e.description, status: e.status });
    return {
      account: acct.accountName, readOnly: "Nothing was changed in the app.", summary: r.summary,
      missingInApp: r.missingInApp.map((l) => ({ ...line(l), inAppButIgnoredOrSuspectedDuplicate: l.leftOutInApp && app(l.leftOutInApp) })),
      mismatched: r.mismatched.map((m) => ({ reason: m.reason, detail: m.detail, statement: line(m.statement), app: app(m.appEntry) })),
      possibleDuplicatesInApp: r.possibleDuplicatesInApp.map((x) => ({ duplicateOfStatementLine: x.duplicateOfStatementIndex, app: app(x.appEntry) })),
      onlyInApp: r.onlyInApp.map(app),
    };
  }));

  return server;
}
