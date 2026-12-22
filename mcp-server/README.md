# Money: read-only spending analysis for Claude

A small MCP server that runs on your own computer and lets Claude read the household's data from
Firestore, so you can ask things like "why is my card bill higher this month?". It only reads.
There is no tool that adds, edits or deletes anything.

> **⚠️ The key file opens your family's financial data. This repository is public.**
>
> - Never commit the service account key, paste it in a chat, or put it anywhere inside this folder.
>   The server refuses to start reading if the key is inside the repository, and `.gitignore`
>   blocks the usual file names, but a renamed file could still slip through.
> - If a key is ever exposed, delete it at once: Google Cloud console > IAM & Admin > Service
>   Accounts > the account > Keys.
> - What the tools return goes to Claude as part of your conversation.

## 1. Make a read-only key

Don't use the "Generate new private key" button in Firebase project settings. That key can change
and delete everything. Make one that can only read:

1. Open the [service accounts page](https://console.cloud.google.com/iam-admin/serviceaccounts) and
   pick the app's Firebase project.
2. **Create service account**, name it `money-readonly`, and continue.
3. Give it the single role **Cloud Datastore Viewer** (`roles/datastore.viewer`; it covers Firestore).
4. Open the new account, then **Keys > Add key > Create new key > JSON**.
5. Move the downloaded file out of Downloads to somewhere private and outside this repository, for
   example `C:\Users\you\keys\money-readonly.json`.

With this role Google itself refuses writes, whatever the code does.

## 2. Build the server

Needs [Node.js](https://nodejs.org) 20 or newer.

```
git clone https://github.com/tobinjames/Money
cd Money/mcp-server
npm ci
npm run build
```

## 3. Connect Claude

Use full paths. The Windows examples below assume the repository is in `C:\Users\you\Money`.

### Claude Desktop

Open **Settings > Developer > Edit Config** and add this to `claude_desktop_config.json` (in JSON
each `\` is written twice), then quit Claude fully and open it again:

```json
{
  "mcpServers": {
    "money": {
      "command": "node",
      "args": ["C:\\Users\\you\\Money\\mcp-server\\dist\\server.js"],
      "env": {
        "MONEY_FIREBASE_KEY_PATH": "C:\\Users\\you\\keys\\money-readonly.json"
      }
    }
  }
}
```

### Claude Code

```
claude mcp add --scope user --env MONEY_FIREBASE_KEY_PATH=C:/Users/you/keys/money-readonly.json --transport stdio money -- node C:/Users/you/Money/mcp-server/dist/server.js
```

Check it with `claude mcp list`.

### Settings

| Variable | Meaning |
| --- | --- |
| `MONEY_FIREBASE_KEY_PATH` | Path of the key file. `GOOGLE_APPLICATION_CREDENTIALS` also works. |
| `MONEY_FIREBASE_KEY_JSON` | The key's contents, instead of a path. Prefer the path. |
| `MONEY_HOUSEHOLD_ID` | Only needed when the project has more than one household. |
| `MONEY_TIMEZONE` | Where days and months begin and end. Default `Asia/Kolkata`. |
| `MONEY_CACHE_SECONDS` | How long data is reused before it is read again. Default 120. |

Each refresh reads the whole household, one Firestore read per document. With 5,000 transactions,
ten refreshes use about 50,000 reads, the free plan's daily allowance, which the app shares.
Raise `MONEY_CACHE_SECONDS` if you have a long history.

## Tools

| Tool | What it answers |
| --- | --- |
| `list_accounts` | Accounts, cards and loans with owner and balance |
| `list_transactions` | Transactions by date, account, category, who paid, type, amount or text |
| `spending_by_category` | Net spending per category for any period |
| `monthly_summary` | Income, spending, savings, top categories, who paid, change from last month |
| `budgets` | Each budget with spent, left and alert stage |
| `free_to_spend` | What one person can really spend until salary day |
| `net_worth` | Combined, or one person's with joint accounts counted half |
| `card_bill_forecast` | Last statement, what is unpaid, and an estimate of the next bill |
| `compare_statement` | Checks statement lines you paste in chat against the app |

Things to try:

- "What will my next card bill be, and can I cover it?"
- "Compare last month's spending with the month before. What changed?"
- "Here is my HDFC card statement. What is missing or entered twice in the app?"

Leave card numbers and customer ids out of a statement you paste; only date, amount and description
are needed. `compare_statement` just reports. You make any corrections in the app.

## How the figures relate to the app

`src/ledger.ts` and `src/rules.ts` are ports of the Kotlin rules in
`app/src/main/java/com/example/domain`. When a rule changes there, change it here too.

- Salary day is kept on the phone, not in Firestore, so tell Claude the day. Without it,
  `free_to_spend` looks 30 days ahead, as the app does.
- The next-bill estimate is not in the app. It adds purchases so far this cycle to your average daily
  card spend over the last 90 days, until the statement closes. Unpaid dues are shown separately.

## Tests

`npm test` runs the rules and every tool against made-up data. It needs no key.
