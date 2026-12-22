import { acc, at, card, cat, spend } from "./helpers.js";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseBudget } from "../src/model.js";
import { createServer } from "../src/tools.js";

const NOW = at(2026, 11, 20);
const household = {
  id: "h", name: "Test family",
  members: [{ uid: "me", firstName: "Asha", email: "asha@example.com" }, { uid: "her", firstName: "Ravi", email: "ravi@example.com" }],
  accounts: [acc("b1", { accountName: "HDFC Bank", openingBalance: 10_000 }), card("c1", { accountName: "HDFC Card" }), cat("Food")],
  transactions: [spend(500, "c1", at(2026, 11, 18)), spend(200, "b1", at(2026, 11, 2))],
  budgets: [parseBudget("b", { isOverall: true, monthlyLimit: 800 })], reminders: [], reserves: [],
};

test("every tool answers over MCP and is marked read-only", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([createServer(async () => household, () => NOW).connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
  };

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "budgets", "card_bill_forecast", "compare_statement", "free_to_spend", "list_accounts", "list_transactions",
    "monthly_summary", "net_worth", "spending_by_category",
  ]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));

  assert.deepEqual((await call("list_accounts")).accounts.map((x: { balance: number }) => x.balance), [9_800, 500]);
  assert.equal((await call("list_transactions", { account: "HDFC Card", who_paid: "asha", from: "2026-11-18", to: "2026-11-18" })).matching, 1);
  assert.match((await call("list_transactions", { account: "hdfc" })).error, /several accounts/);
  assert.match((await call("list_transactions", { who_paid: "nobody" })).error, /No household member/);
  assert.equal((await call("spending_by_category", { from: "2026-11-01", to: "2026-11-30" })).total, 700);
  assert.equal((await call("monthly_summary")).spent, 700);
  const [budget] = (await call("budgets")).budgets;
  assert.deepEqual([budget.spent, budget.alert], [700, "80"]);
  assert.equal((await call("free_to_spend", { person: "Asha", salary_day: 1 })).freeToSpend, 9_300);
  assert.equal((await call("net_worth")).netWorth, 9_300);
  assert.equal((await call("card_bill_forecast")).totalOwedNow, 500);
  const cmp = await call("compare_statement", { account: "HDFC Card", lines: [{ date: "2026-11-18", amount: 500, direction: "debit" }, { date: "2026-11-19", amount: 90, direction: "debit" }] });
  assert.deepEqual([cmp.summary.matched, cmp.missingInApp.length], [1, 1]);
  await client.close();
});

test("the code that touches Firestore has no write calls", () => {
  for (const f of readdirSync("src")) {
    const code = readFileSync(`src/${f}`, "utf8");
    if (code.includes("firebase-admin")) assert.doesNotMatch(code, /\.(set|update|delete|add|create|batch|bulkWriter|runTransaction)\(/, f);
  }
});
