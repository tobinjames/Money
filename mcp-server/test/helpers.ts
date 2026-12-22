// Imported first by every test: months and days are cut in India's time zone.
process.env.TZ = "Asia/Kolkata";
import { Account, Transaction, parseAccount, parseTransaction } from "../src/model.js";

export const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();
export const acc = (id: string, d: Record<string, unknown> = {}): Account =>
  parseAccount(id, { accountName: id, accountType: "ASSET", ownerUserId: "me", ...d });
export const card = (id: string, d: Record<string, unknown> = {}) =>
  acc(id, { accountType: "LIABILITY", billingCycleDay: 15, paymentDueDay: 5, ...d });
export const cat = (id: string, type = "EXPENSE") => acc(id, { accountType: type, ownerUserId: "" });

let n = 0;
export const tx = (d: Record<string, unknown>): Transaction =>
  parseTransaction(`t${++n}`, { type: "EXPENSE", status: "CONFIRMED", ...d });
export const spend = (amount: number, accountId: string, date: number, category = "Food", more = {}) =>
  tx({ amount, accountId, date, category, ...more });
export const pay = (amount: number, from: string, to: string, date: number, more = {}) =>
  tx({ type: "TRANSFER", amount, accountId: from, targetAccountId: to, date, ...more });
