#!/usr/bin/env node
// Entry point: a read-only MCP server for the Money app over stdio.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadHousehold } from "./data.js";
import { createServer } from "./tools.js";

// Months and days are cut in this time zone, like on the phone.
process.env.TZ = process.env.MONEY_TIMEZONE || "Asia/Kolkata";

// stdout belongs to the protocol; messages go to stderr.
createServer(loadHousehold).connect(new StdioServerTransport())
  .then(() => process.stderr.write("money-readonly MCP server running (read-only).\n"))
  .catch((e) => { process.stderr.write(`${e instanceof Error ? e.message : e}\n`); process.exit(1); });
