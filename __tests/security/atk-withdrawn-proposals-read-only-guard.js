/**
 * Ratchet: withdrawn proposals are read-only.
 *
 * PUT /api/v0/proposals/:proposalId must return 400 when the stored status is
 * withdrawnByProposer or withdrawnByAdmin, before any field is applied.
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const proposalsPath = path.resolve(__dirname, "../../routes/api/v0/proposals.js");
const source = await fs.readFile(proposalsPath, "utf8");

const routeStart = source.search(/@route PUT \/api\/v0\/proposals\/:proposalId$/m);
const routeEnd = source.indexOf("proposal.status = status;", routeStart);
const route = routeStart === -1 || routeEnd === -1 ? "" : source.slice(routeStart, routeEnd);

const refusal =
  /if \(\s*proposal\.status === "withdrawnByProposer"\s*\|\|\s*proposal\.status === "withdrawnByAdmin"\s*\) \{\s*return res\.status\(400\)/;

if (!route) {
  console.error("Could not locate the PUT /api/v0/proposals/:proposalId handler.");
  process.exit(1);
}
if (!refusal.test(route)) {
  console.error(
    "PUT /api/v0/proposals/:proposalId must return 400 for withdrawnByProposer and withdrawnByAdmin proposals.",
  );
  process.exit(1);
}

console.log("Withdrawn proposals read-only guard check passed.");
