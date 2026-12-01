/**
 * Reproducible check of the settlement adapter and its finality rules, with no network.
 *
 *   npm run check:adapter      (type-checks, then runs this file, then loads the settle command)
 *
 * A fake GenLayer client keeps two states, ACCEPTED and FINALIZED, and answers reads according to
 * the `transactionHashVariant` the adapter asks for. That lets the tests prove the adapter
 *   - reads the ruling from FINALIZED state and refuses an accepted-but-not-finalized ruling,
 *   - verifies FINALIZED + successful execution of the transaction it submits (GEN settle()),
 *   - applies exactly the stored split, amount, parties and escrow id.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Decimal } from "decimal.js";
import { privateKeyToAddress, generatePrivateKey } from "viem/accounts";
import { TransactionHashVariant } from "genlayer-js/types";
import { settleEscrow, checkRuling, expectedPercent } from "../scripts/lib/adapter.js";
import { type EscrowRecord, type Hex, type ChainClient } from "../scripts/lib/court.js";
import { LIVE, WS_URL, QUORUM, ASSET, AMOUNT, liveRoom, dryRoom } from "../scripts/lib/yellow_room.js";
import * as settleCli from "../scripts/settle.js";

const BUYER_PK = generatePrivateKey(), SELLER_PK = generatePrivateKey(), COURT_PK = generatePrivateKey();
const BUYER = privateKeyToAddress(BUYER_PK), SELLER = privateKeyToAddress(SELLER_PK);
const CONTRACT = "0x4153658F4d825bAd5a58B09CFAF6139eFe4090dF" as Hex;
const RULES = ["names the project", "lists three features", "links a live demo"];

function record(over: Partial<EscrowRecord> = {}, passed = [true, true, false]): EscrowRecord {
  const p = passed.filter(Boolean).length;
  return {
    escrow_id: "esc-001", buyer: BUYER, seller: SELLER, rules: RULES, amount: "10", asset: "usdc",
    state: "RULED", deliverable_url: "https://example.com", funded_wei: "0", payout: {},
    ruling: { source: "VALIDATORS", rules_passed: p, rules_total: 3, rule_results: passed, rule_reasons: ["", "", ""], seller_percent: expectedPercent(p, 3), verdict: "SPLIT" },
    ...over,
  } as EscrowRecord;
}

/** Fake chain: reads answer from `final` or `accepted` depending on the requested variant. */
function fakeChain(init: { final: EscrowRecord | null; accepted?: EscrowRecord | null; receipt?: any; onSettle?: (st: any) => void }) {
  const st = { final: init.final, accepted: init.accepted ?? init.final, reads: [] as any[], writes: [] as any[], waits: [] as any[] };
  const client: ChainClient = {
    async readContract(a: any) {
      st.reads.push(a);
      const rec = a.transactionHashVariant === TransactionHashVariant.LATEST_FINAL ? st.final : st.accepted;
      return rec ? JSON.stringify(rec) : "";
    },
    async writeContract(a: any) { st.writes.push(a); init.onSettle?.(st); return "0x" + "ab".repeat(32); },
    async waitForTransactionReceipt(a: any) { st.waits.push(a); return init.receipt ?? { statusName: "FINALIZED", txExecutionResultName: "FINISHED_WITH_RETURN" }; },
  };
  return { client, st };
}

function fakeRoom(openId?: string) {
  const calls = { open: 0, settle: [] as any[], madeFor: [] as string[] };
  const make = async (rec: EscrowRecord) => {
    calls.madeFor.push(rec.escrow_id);
    return {
      open: async () => { calls.open++; return openId ?? rec.escrow_id; },
      deposit: async () => { throw new Error("settle must never deposit"); },
      settle: async (s: Decimal, b: Decimal, f: "seller" | "buyer") => { calls.settle.push([s.toString(), b.toString(), f]); },
    };
  };
  return { calls, make };
}

const base = (chain: ChainClient, room: ReturnType<typeof fakeRoom>, over: any = {}) => ({
  escrowId: "esc-001", contract: CONTRACT, reader: chain, sender: chain, live: false,
  keys: { buyer: BUYER_PK, seller: SELLER_PK, court: COURT_PK }, makeRoom: room.make, waitSeconds: 0, ...over,
});

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) { await fn(); passed++; console.log("PASS", name); }

// ------------------------------------------------------------------ finalized reads
await test("reads the escrow from FINALIZED state (transactionHashVariant: latest-final)", async () => {
  const { client, st } = fakeChain({ final: record() });
  await settleEscrow(base(client, fakeRoom()));
  assert.ok(st.reads.length >= 1 && st.reads.every((r) => r.transactionHashVariant === TransactionHashVariant.LATEST_FINAL));
});

await test("refuses a ruling that is accepted but not yet finalized (nothing is settled)", async () => {
  const { client, st } = fakeChain({ final: record({ state: "SUBMITTED", ruling: {} } as any), accepted: record() });
  const room = fakeRoom();
  await assert.rejects(settleEscrow(base(client, room)), /not RULED.*not finalized yet/s);
  assert.equal(room.calls.settle.length, 0); assert.equal(st.writes.length, 0);
});

await test("refuses when the escrow does not exist in finalized state", async () => {
  const { client } = fakeChain({ final: null });
  await assert.rejects(settleEscrow(base(client, fakeRoom())), /not found in finalized state/);
});

// ------------------------------------------------------------------ the stored split is what gets applied
await test("applies the stored split to the stored amount, not the environment", async () => {
  process.env.ESCROW_AMOUNT = "999";
  const { client } = fakeChain({ final: record({ amount: "10" }) });
  const room = fakeRoom();
  const res = await settleEscrow(base(client, room));
  assert.deepEqual(room.calls.settle, [["6.7", "3.3", "seller"]]);
  assert.equal(res.sellerPercent, 67);
});

await test("attaches to the escrow's own Yellow session and never deposits or opens another", async () => {
  const { client } = fakeChain({ final: record({ escrow_id: "esc-001" }) });
  const room = fakeRoom();
  await settleEscrow(base(client, room));
  assert.deepEqual(room.calls.madeFor, ["esc-001"]); assert.equal(room.calls.open, 1);
  await assert.rejects(settleEscrow(base(fakeChain({ final: record() }).client, fakeRoom("some-other-session"))), /session id differs/);
});

await test("buyer side wins: 33% goes to the buyer-favoured settlement", async () => {
  const { client } = fakeChain({ final: record({}, [false, true, false]) });
  const room = fakeRoom();
  await settleEscrow(base(client, room));
  assert.deepEqual(room.calls.settle, [["3.3", "6.7", "buyer"]]);
});

await test("live mode refuses wallet keys that are not the recorded buyer and seller", async () => {
  const { client } = fakeChain({ final: record() });
  const room = fakeRoom();
  await assert.rejects(settleEscrow(base(client, room, { live: true, keys: { buyer: generatePrivateKey(), seller: SELLER_PK, court: COURT_PK } })), /do not match the buyer and seller/);
  assert.equal(room.calls.open, 0);
  await settleEscrow(base(client, room, { live: true })); // the right keys pass
});

await test("refuses an inconsistent ruling (seller_percent not equal to round(100 x met / total))", async () => {
  const bad = record(); (bad.ruling as any).seller_percent = 80;
  await assert.rejects(settleEscrow(base(fakeChain({ final: bad }).client, fakeRoom())), /does not equal round/);
  assert.throws(() => checkRuling(record({ rules: ["only one"] })), /every agreed rule/);
});

// ------------------------------------------------------------------ GEN rail: the adapter submits settle() and verifies it
const genFinal = (over: Partial<EscrowRecord> = {}) => record({ asset: "GEN", amount: "10", funded_wei: "10000000000000000000", ...over });
const settledAfter = (payout: any) => (st: any) => { st.final = { ...genFinal(), state: "SETTLED", payout }; };
const GOOD_PAYOUT = { seller_wei: "6700000000000000000", buyer_wei: "3300000000000000000" };

await test("GEN: submits settle(), waits until FINALIZED, verifies the payout", async () => {
  const { client, st } = fakeChain({ final: genFinal(), onSettle: settledAfter(GOOD_PAYOUT) });
  const res = await settleEscrow(base(client, fakeRoom()));
  assert.equal(st.writes.length, 1); assert.equal(st.writes[0].functionName, "settle"); assert.deepEqual(st.writes[0].args, ["esc-001"]);
  assert.equal(st.waits[0].waitUntil, "finalized");
  assert.deepEqual([res.seller, res.buyer, res.rail], ["6.7", "3.3", "GEN"]);
});

await test("GEN: fails if the settle transaction executed with an error", async () => {
  const { client } = fakeChain({ final: genFinal(), receipt: { statusName: "FINALIZED", txExecutionResultName: "FINISHED_WITH_ERROR" }, onSettle: settledAfter(GOOD_PAYOUT) });
  await assert.rejects(settleEscrow(base(client, fakeRoom())), /did not execute successfully/);
});

await test("GEN: fails if the settle transaction is not FINALIZED", async () => {
  const { client } = fakeChain({ final: genFinal(), receipt: { statusName: "ACCEPTED", txExecutionResultName: "FINISHED_WITH_RETURN" }, onSettle: settledAfter(GOOD_PAYOUT) });
  await assert.rejects(settleEscrow(base(client, fakeRoom())), /not finalized/);
});

await test("GEN: fails if the finalized payout differs from the stored split", async () => {
  const { client } = fakeChain({ final: genFinal(), onSettle: settledAfter({ seller_wei: "10000000000000000000", buyer_wei: "0" }) });
  await assert.rejects(settleEscrow(base(client, fakeRoom())), /differs from the stored split/);
});

await test("GEN: an already settled escrow is not settled twice", async () => {
  const { client, st } = fakeChain({ final: genFinal({ state: "SETTLED", payout: GOOD_PAYOUT } as any) });
  const res = await settleEscrow(base(client, fakeRoom()));
  assert.equal(st.writes.length, 0); assert.equal(res.alreadySettled, true);
});

// ------------------------------------------------------------------ the advertised command loads
await test("scripts/settle.ts and its Yellow helper imports load (exports restored)", () => {
  assert.equal(typeof settleCli.main, "function"); assert.equal(typeof settleCli.parseEscrowId, "function");
  assert.equal(typeof liveRoom, "function"); assert.equal(typeof dryRoom, "function");
  assert.equal(typeof LIVE, "boolean"); assert.equal(typeof WS_URL, "string"); assert.equal(QUORUM, 2);
  assert.equal(typeof ASSET, "string"); assert.ok(AMOUNT instanceof Decimal);
  assert.equal(settleCli.parseEscrowId(["--escrow", "abc"]), "abc"); assert.equal(settleCli.parseEscrowId(["--escrow=x=y"]), "x=y");
  assert.throws(() => settleCli.parseEscrowId([]), /Usage/);
});

await test("`npm run settle` starts and reports usage (no module or export errors)", () => {
  const r = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["tsx", "scripts/settle.ts"], { encoding: "utf8" });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  assert.match(out, /Usage: npm run settle -- --escrow/); assert.doesNotMatch(out, /ERR_MODULE_NOT_FOUND|does not provide an export|SyntaxError/);
  assert.equal(r.status, 1);
});

console.log(`\n${passed} adapter checks passed`);
