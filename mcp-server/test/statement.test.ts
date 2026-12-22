import { at, pay, spend } from "./helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { StatementLine, compareStatement, entriesForAccount } from "../src/statement.js";

const line = (day: number, amount: number, description = "", direction: "debit" | "credit" = "debit"): StatementLine =>
  ({ date: at(2026, 11, day, 0), amount, direction, description });
const run = (lines: StatementLine[], txs: ReturnType<typeof spend>[], opts = {}) => compareStatement(lines, entriesForAccount("cc", txs), opts);
const day = (d: number, h = 12) => at(2026, 11, d, h);

test("purchases and the card payment match, posting days apart", () => {
  const r = run([line(3, 450, "SWIGGY"), line(10, 5_000, "PAYMENT RECEIVED", "credit")],
    [spend(450, "cc", day(1, 22)), pay(5_000, "bank", "cc", day(9)), spend(77, "other", day(3))]);
  assert.equal(r.summary.matched, 2);
  assert.deepEqual([r.missingInApp, r.mismatched, r.onlyInApp, r.possibleDuplicatesInApp], [[], [], [], []]);
});

test("missing lines and entries only in the app", () => {
  const r = run([line(1, 100), line(20, 250, "Amazon")], [spend(100, "cc", day(1)), spend(60, "cc", day(12))]);
  assert.deepEqual(r.missingInApp.map((l) => l.index), [1]);
  assert.deepEqual(r.onlyInApp.map((e) => e.amount), [60]);
});

test("a second copy in the app is a possible duplicate; two real purchases are not", () => {
  const twice = [spend(300, "cc", day(5, 10)), spend(300, "cc", day(5, 11))];
  assert.equal(run([line(5, 300)], twice).possibleDuplicatesInApp.length, 1);
  const both = run([line(5, 300), line(5, 300)], twice);
  assert.deepEqual([both.summary.matched, both.possibleDuplicatesInApp.length], [2, 0]);
});

test("amount, date and direction mismatches", () => {
  const reason = (l: StatementLine, t: ReturnType<typeof spend>) => run([l], [t]).mismatched.map((m) => m.reason);
  assert.deepEqual(reason(line(5, 1_250, "Decathlon Bangalore"), spend(1_205, "cc", day(5), "x", { payeeName: "DECATHLON" })), ["amount_differs"]);
  assert.deepEqual(reason(line(5, 700), spend(700, "cc", day(12))), ["date_differs"]);
  assert.deepEqual(reason(line(5, 700, "Refund", "credit"), spend(700, "cc", day(5))), ["direction_differs"]);
  assert.deepEqual(reason(line(5, 700, "Uber"), spend(650, "cc", day(5), "x", { payeeName: "Zomato" })), []);
});

test("entries just outside the statement period are not reported, unless the period is given", () => {
  const txs = [spend(100, "cc", day(5)), spend(40, "cc", day(3)), spend(60, "cc", day(7))];
  assert.equal(run([line(5, 100)], txs).onlyInApp.length, 0);
  assert.equal(run([line(5, 100)], txs, { periodStart: day(1, 0), periodEnd: day(30, 0) }).onlyInApp.length, 2);
});

test("a missing line points at the ignored entry it belongs to", () => {
  const r = run([line(5, 100)], [spend(100, "cc", day(5), "Food", { isIgnored: true })]);
  assert.equal(r.missingInApp.length, 1);
  assert.equal(r.missingInApp[0].leftOutInApp?.amount, 100);
});
