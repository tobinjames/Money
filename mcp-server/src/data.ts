// Read-only access to the household's Firestore data. Only `.get()` calls are made here; no
// write API of the Admin SDK is imported or used anywhere in this server.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { Firestore, getFirestore } from "firebase-admin/firestore";
import {
  parseAccount, parseBudget, parseMembers, parseReminder, parseReserve, parseTransaction,
} from "./model.js";
import type { Household } from "./tools.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function loadServiceAccount(): Record<string, unknown> {
  const inline = process.env.MONEY_FIREBASE_KEY_JSON;
  if (inline && inline.trim()) {
    try { return JSON.parse(inline); } catch { throw new Error("MONEY_FIREBASE_KEY_JSON is not valid JSON."); }
  }
  const p = process.env.MONEY_FIREBASE_KEY_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!p) {
    throw new Error(
      "No Firebase service account key configured. Set MONEY_FIREBASE_KEY_PATH (or GOOGLE_APPLICATION_CREDENTIALS) " +
      "to the path of the key file, kept OUTSIDE this git repository. See mcp-server/README.md.",
    );
  }
  const resolved = path.resolve(p);
  if (!existsSync(resolved)) throw new Error(`Service account key not found at ${resolved}`);
  const rel = path.relative(REPO_ROOT, resolved);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    throw new Error(
      `The key file ${resolved} is inside the Money git repository, which is PUBLIC. ` +
      "Move it outside the repository (for example to your home folder) and update the path.",
    );
  }
  // The parser's own message can quote the file, so it is not passed on.
  try { return JSON.parse(readFileSync(resolved, "utf8")); } catch { throw new Error(`${resolved} is not a valid key file.`); }
}

let db: Firestore | null = null;
function firestore(): Firestore {
  if (db) return db;
  if (!getApps().length) initializeApp({ credential: cert(loadServiceAccount() as never) });
  db = getFirestore();
  return db;
}

async function pickHousehold(fs: Firestore): Promise<string> {
  const wanted = process.env.MONEY_HOUSEHOLD_ID?.trim();
  if (wanted) return wanted;
  const snap = await fs.collection("households").get();
  if (snap.size === 1) return snap.docs[0].id;
  if (snap.empty) throw new Error("No household found in Firestore.");
  const ids = snap.docs.map((d) => `${d.id} (${String(d.get("name") ?? "")})`).join(", ");
  throw new Error(`Several households found; set MONEY_HOUSEHOLD_ID to one of: ${ids}`);
}

const CACHE_MS = Number(process.env.MONEY_CACHE_SECONDS ?? "120") * 1000;
let cache: (Household & { loadedAt: number }) | null = null;

/** Loads the whole household (cached for MONEY_CACHE_SECONDS to stay within Firestore's free read quota). */
export async function loadHousehold(): Promise<Household> {
  if (cache && Date.now() - cache.loadedAt < CACHE_MS) return cache;
  const fs = firestore();
  const hid = await pickHousehold(fs);
  const ref = fs.collection("households").doc(hid);
  const [household, accounts, transactions, budgets, reminders, reserves] = await Promise.all([
    ref.get(), ref.collection("accounts").get(), ref.collection("transactions").get(),
    ref.collection("budgets").get(), ref.collection("reminders").get(), ref.collection("reserves").get(),
  ]);
  if (!household.exists) throw new Error(`Household ${hid} does not exist.`);
  const hdata = household.data() ?? {};
  cache = {
    id: hid,
    name: String(hdata.name ?? ""),
    members: parseMembers(hdata),
    accounts: accounts.docs.map((d) => parseAccount(d.id, d.data())),
    transactions: transactions.docs.map((d) => parseTransaction(d.id, d.data())),
    budgets: budgets.docs.map((d) => parseBudget(d.id, d.data())),
    reminders: reminders.docs.map((d) => parseReminder(d.id, d.data())),
    reserves: reserves.docs.map((d) => parseReserve(d.id, d.data())),
    loadedAt: Date.now(),
  };
  return cache;
}
