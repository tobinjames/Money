import { acc, at, card, cat, pay, spend, tx } from "./helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { monthlySummary, spendingByCategory } from "../src/analysis.js";
import { addMonths, isoDate, parseIsoDate } from "../src/dates.js";
import { balance, monthlySpent } from "../src/ledger.js";
import { kindOf, parseBudget, parseReminder, parseReserve, parseTransaction } from "../src/model.js";
import {
  billDue, cardBillForecast, cardLine, computeFreeToSpend, latestStatement, nextSalary, summarizeNetWorth,
} from "../src/rules.js";

const NOW = at(2026, 11, 20);

test("debit and credit follow the entry's own fields, like toLedger", () => {
  const e = parseTransaction("a", { type: "EXPENSE", category: "Food", accountId: "bank", debitAccountId: "Old name", creditAccountId: "bank" });
  assert.deepEqual([e.debitAccountId, e.creditAccountId], ["Food", "bank"]);
  const i = parseTransaction("b", { type: "INCOME", category: "Salary", accountId: "bank" });
  assert.deepEqual([i.debitAccountId, i.creditAccountId], ["bank", "Salary"]);
  const t = parseTransaction("c", { entryType: "TRANSFER", debitAccountId: "card", creditAccountId: "bank" });
  assert.deepEqual([t.type, t.accountId, t.targetAccountId], ["TRANSFER", "bank", "card"]);
  assert.equal(parseTransaction("d", { ignored: true }).isIgnored, true);
});

test("account kinds, including older loans without a group", () => {
  assert.equal(kindOf(card("c")), "CREDIT_CARD");
  assert.equal(kindOf(card("l", { monthlyEmi: 5000 })), "LOAN");
  assert.equal(kindOf(acc("f", { customMainCategory: "Fixed Deposits" })), "FIXED_DEPOSIT");
});

test("balances: assets, card dues and loans; ignored left out, suspected duplicates counted", () => {
  const txs = [
    spend(100, "bank", NOW), spend(50, "cc", NOW), pay(30, "bank", "cc", NOW), pay(200, "bank", "loan", NOW, { isLoanEmi: true }),
    spend(999, "bank", NOW, "Food", { isIgnored: true }),
    spend(10, "bank", NOW, "Food", { status: "PENDING_REVIEW" }),
    spend(999, "bank", NOW, "Food", { status: "PENDING_REVIEW", isProbablyDuplicate: true }),
  ];
  assert.equal(balance(acc("bank", { openingBalance: 1000 }), txs), -339);
  assert.equal(balance(card("cc"), txs), 20);
  assert.equal(balance(card("loan", { openingBalance: 5000, monthlyEmi: 200 }), txs), -4800);
});

test("card dues split into billed and spent since the statement", () => {
  const txs = [spend(10_000, "cc", at(2026, 11, 10)), spend(3_000, "cc", at(2026, 11, 18)), pay(4_000, "bank", "cc", at(2026, 11, 17))];
  const l = cardLine(card("cc"), txs, NOW);
  assert.deepEqual([l.owed, l.billed, l.spentSinceStatement], [9_000, 6_000, 3_000]);
});

test("statement cycle rolls over the new year", () => {
  const c = latestStatement(card("cc"), at(2027, 1, 3));
  assert.equal(isoDate(c.statementDate), "2026-12-15");
  assert.equal(isoDate(c.dueDate), "2027-01-05");
});

test("card bill forecast uses the usual pace, not this cycle's", () => {
  const txs = [spend(9_000, "cc", NOW - 89 * 86_400_000), spend(5_000, "cc", at(2026, 11, 18))];
  const [f] = cardBillForecast([card("cc")], txs, NOW);
  assert.equal(isoDate(f.nextStatementDate!), "2026-12-15");
  assert.equal(isoDate(f.nextDueDate!), "2027-01-05");
  assert.equal(f.lastStatement!.amount, 9_000);
  assert.ok(Math.abs(f.dailyPace - 14_000 / 89) < 0.01);
  assert.ok(f.projectedNextBill! > 8_900 && f.projectedNextBill! < 9_200);
  const [none] = cardBillForecast([card("x", { billingCycleDay: 0 })], txs, NOW);
  assert.equal(none.projectedNextBill, null);
  assert.equal(cardBillForecast([card("cc", { paymentDueDay: 0 })], txs, NOW)[0].nextDueDate, null);
});

test("free to spend: my and joint accounts, cards, bills, EMI and reserves", () => {
  const accounts = [
    acc("bank", { openingBalance: 50_000 }), acc("joint", { openingBalance: 20_000, ownerUserId: "SHARED" }),
    acc("hers", { openingBalance: 90_000, ownerUserId: "her" }), acc("fd", { openingBalance: 500_000, customMainCategory: "Fixed Deposits" }),
    card("cc"), card("loan", { openingBalance: 100_000, monthlyEmi: 5_000 }),
  ];
  const txs = [spend(10_000, "cc", at(2026, 11, 10))];
  const reminders = [
    parseReminder("rent", { title: "Rent", amount: 15_000, dueDate: at(2026, 11, 28), ownerUserId: "me" }),
    parseReminder("hers", { title: "Hers", amount: 7_000, dueDate: at(2026, 11, 28), ownerUserId: "her" }),
    parseReminder("bill", { title: "Card", amount: 10_000, dueDate: at(2026, 11, 28), accountId: "cc" }),
    parseReminder("late", { title: "Later", amount: 1, dueDate: at(2026, 12, 20), ownerUserId: "me" }),
  ];
  const reserves = [parseReserve("r", { amount: 2_000, keptInAccountId: "bank" }), parseReserve("s", { amount: 900, keptInAccountId: "hers" })];
  const f = computeFreeToSpend("me", accounts, txs, reminders, reserves, 1, NOW);
  assert.equal(f.bankAndCash, 70_000);
  assert.equal(f.cardDues, 10_000);
  assert.equal(f.upcomingBills, 20_000);
  assert.equal(f.reserved, 2_000);
  assert.equal(f.freeToSpend, 38_000);
  const paid = computeFreeToSpend("me", accounts, [...txs, pay(4_000, "bank", "loan", NOW, { isLoanEmi: true })], reminders, reserves, 1, NOW);
  assert.equal(paid.upcomingBills, 15_000);
});

test("month arithmetic clamps like the phone's calendar", () => {
  assert.equal(isoDate(addMonths(at(2026, 1, 31), 1)), "2026-02-28");
  assert.equal(isoDate(nextSalary(31, at(2026, 2, 10))), "2026-02-28");
  assert.equal(isoDate(nextSalary(10, at(2026, 12, 20))), "2027-01-10");
  const r = parseReminder("r", { amount: 1, isPaid: true, isRecurring: true, dueDate: at(2026, 1, 31), dueDay: 31 });
  assert.equal(isoDate(billDue(r, [], at(2026, 3, 1))!), "2026-02-28");
  assert.throws(() => parseIsoDate("2026-02-30"));
});

test("net worth: joint accounts count half each, so the two add up to combined", () => {
  const accounts = [
    acc("bank", { openingBalance: 1_000 }), acc("joint", { openingBalance: 600, ownerUserId: "SHARED" }),
    acc("hers", { openingBalance: 300, ownerUserId: "her" }), card("cc", { openingBalance: 200, ownerUserId: "her" }),
  ];
  const run = (scope: "MINE" | "PARTNER" | "COMBINED") => summarizeNetWorth(accounts, [], "me", scope, (a) => a.ownerUserId);
  assert.equal(run("MINE").netWorth, 1_300);
  assert.equal(run("PARTNER").netWorth, 400);
  assert.equal(run("COMBINED").netWorth, 1_700);
  assert.equal(run("COMBINED").byOwner.reduce((s, o) => s + o.net, 0), 1_700);
});

test("spending nets refunds and leaves out transfers, investment changes and unreviewed entries", () => {
  const accounts = [acc("bank"), acc("joint", { ownerUserId: "SHARED" }), card("cc"), cat("Food"), cat("Fuel"), cat("Salary", "INCOME")];
  const txs = [
    spend(500, "cc", NOW), spend(200, "joint", NOW, "Fuel"), tx({ type: "INCOME", amount: 100, category: "Food", accountId: "cc", date: NOW }),
    pay(400, "bank", "cc", NOW), spend(50, "bank", NOW, "Investment Gain/Loss"), spend(70, "bank", NOW, "Food", { status: "PENDING_REVIEW" }),
    tx({ type: "INCOME", amount: 5_000, category: "Salary", accountId: "bank", date: NOW }),
    spend(30, "bank", NOW, "Reconciliation Adjustment"), spend(300, "bank", at(2026, 10, 5)),
  ];
  const r = spendingByCategory(txs, accounts, at(2026, 11, 1, 0), at(2026, 12, 1, 0));
  assert.equal(r.total, 600);
  assert.deepEqual(r.categories.map((c) => [c.category, c.spent]), [["Food", 400], ["Fuel", 200]]);
  assert.equal(spendingByCategory(txs, accounts, at(2026, 11, 1, 0), at(2026, 12, 1, 0), { paidByUid: "SHARED" }).total, 200);
  const m = monthlySummary(txs, accounts, [{ uid: "me", firstName: "Asha", email: "" }], NOW);
  assert.deepEqual([m.month, m.income, m.spent, m.saved, m.previousMonthSpent], ["2026-11", 5_000, 600, 4_400, 300]);
  assert.deepEqual(m.spentByWhoPaid, [{ who: "Asha", spent: 400 }, { who: "Joint", spent: 200 }]);
  assert.equal(m.reconciliationCorrectionsNotCounted, 30);
  assert.deepEqual(m.notCountedAwaitingReview, { count: 1, amount: 70 });
});

test("budgets match by overall, main or sub category", () => {
  const cats = [acc("Groceries", { accountType: "EXPENSE", customMainCategory: "Food" })];
  const txs = [spend(80, "bank", NOW, "groceries"), spend(20, "bank", NOW, "Fuel")];
  const spent = (d: Record<string, unknown>) => monthlySpent(parseBudget("b", d), txs, cats, NOW);
  assert.equal(spent({ isOverall: true }), 100);
  assert.equal(spent({ mainCategory: "Food" }), 80);
  assert.equal(spent({ subCategory: "Fuel" }), 20);
});
