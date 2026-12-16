// account orders (account.js) with axiom's cost model
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
globalThis.ScanPNLCore = require("../core.js");
const account = require("../account.js");

const MINT = "So11111111111111111111111111111111111111112";
const panel = {
  source: "axiom-native-panel",
  costs: { platform: 0.01, fee: 0.0125, slip: 0, fixed: 0.002 },
  tolerance: 0.2,
  referenceUsd: 0.01,
};

function filled(settings = panel)
{
  let s = account.normalize(undefined);
  s.preferences.executionDelayMs = 0;
  const now = Date.now();
  const { state, order } = account.begin(
    s,
    {
      id: "order-0001",
      side: "buy",
      mint: MINT,
      amount: 1,
      walletCount: 1,
      nativeSettings: settings,
    },
    now,
  );
  return account.fill(
    state,
    order,
    { mint: MINT, name: "TKN", usd: 0.01, solUsd: 100, at: now },
    now,
  );
}

test("new accounts default to paper mode with the platform fee", () =>
{
  const s = account.normalize(undefined);
  assert.equal(s.preferences.paperEnabled, true);
  assert.equal(s.preferences.costs.platform, 0.01);
});

test("orders fill with Axiom's platform fee and the token tax", () =>
{
  const s = filled();
  const t = s.trades[0];
  assert.equal(s.orders[0].status, "filled");
  assert.ok(t.platformFee > 0.0099 && t.platformFee < 0.01, `platformFee=${t.platformFee}`);
  assert.ok(t.taxFee > 0.012 && t.taxFee < 0.0125, `taxFee=${t.taxFee}`);
  assert.equal(s.balance, 9);
});

test("orders from an unknown settings source are refused", () =>
{
  assert.throws(() => filled({ ...panel, source: "page" }), /Invalid native execution settings/);
});

test("a price move beyond the slippage tolerance fails the fill", () =>
{
  let s = account.normalize(undefined);
  s.preferences.executionDelayMs = 0;
  const now = Date.now();
  const { state, order } = account.begin(
    s,
    { id: "order-0002", side: "buy", mint: MINT, amount: 1, nativeSettings: panel },
    now,
  );
  assert.throws(
    () => account.fill(state, order, { mint: MINT, usd: 0.0125, solUsd: 100, at: now }, now),
    /slippage tolerance exceeded/,
  );
});

test("preferences accept a platform fee and reject an out-of-range one", () =>
{
  const p = account.normalize(undefined).preferences;
  assert.doesNotThrow(() =>
    account.validatePreferences({ ...p, costs: { ...p.costs, platform: 0.0075 } }),
  );
  assert.throws(
    () => account.validatePreferences({ ...p, costs: { ...p.costs, platform: 1 } }),
    /Invalid simulation costs/,
  );
});

test("backups round-trip and keep fee breakdowns", () =>
{
  const s = filled();
  const restored = account.restore(account.backup(s));
  assert.equal(restored.trades[0].platformFee, s.trades[0].platformFee);
  assert.equal(restored.balance, s.balance);
});

// places a limit order on a fresh account; `buy` first holds 1 sol of the token when given
function limit(side, trigger, holdFirst = false)
{
  let s = holdFirst ? filled() : account.normalize(undefined);
  const now = Date.now();
  const { state, order } = account.begin(
    s,
    { id: "limit-" + side, side, mint: MINT, amount: side === "buy" ? 1 : 0.5, nativeSettings: panel, trigger },
    now,
  );
  return { state, order, now };
}

test("limit orders wait for their trigger, then fill at the market price", () =>
{
  const { state, order, now } = limit("buy", { usd: 0.008, above: false, label: "8K MC" });
  assert.equal(order.status, "pending");
  assert.equal(order.nativeSettings, undefined);
  assert.deepEqual([...account.limitMints(state)], [MINT]);

  // above the trigger: nothing happens
  const early = account.fillTriggered(state, { mint: MINT, usd: 0.009, solUsd: 100, at: now }, now);
  assert.deepEqual(early.changed, []);
  assert.equal(early.account, state);

  // crossed: fills at the quote, not at the trigger
  const hit = account.fillTriggered(state, { mint: MINT, usd: 0.0075, solUsd: 100, at: now }, now);
  assert.deepEqual(hit.changed, [order.id]);
  assert.equal(hit.account.orders.at(-1).status, "filled");
  assert.equal(hit.account.trades.at(-1).usd, 0.0075);
  assert.equal(account.limitMints(hit.account).size, 0);
});

test("limit sells trigger upward and need a holding when placed", () =>
{
  assert.throws(() => limit("sell", { usd: 0.02, above: true }), /No paper position to sell/);
  const { state, now } = limit("sell", { usd: 0.02, above: true }, true);
  const hit = account.fillTriggered(state, { mint: MINT, usd: 0.021, solUsd: 100, at: now }, now);
  assert.equal(hit.account.trades.at(-1).side, "sell");
  assert.ok(hit.account.positions[MINT].qty > 0);
});

test("stale quotes never fill a limit order; a fill that fails marks it failed", () =>
{
  const { state, now } = limit("buy", { usd: 0.008, above: false });
  const stale = account.fillTriggered(state, { mint: MINT, usd: 0.001, solUsd: 100, at: now - 60000 }, now);
  assert.deepEqual(stale.changed, []);
  const broke = { ...state, balance: 0.5 };
  const failed = account.fillTriggered(broke, { mint: MINT, usd: 0.001, solUsd: 100, at: now }, now);
  assert.equal(failed.account.orders.at(-1).status, "failed");
  assert.match(failed.account.orders.at(-1).reason, /Insufficient paper SOL/);
});

test("limit orders survive the orphan sweep and reloads; bad triggers are refused", () =>
{
  const { state, now } = limit("buy", { usd: 0.008, above: false });
  assert.equal(account.cancelOrphans(state, now + 3600000).orders.at(-1).status, "pending");
  assert.equal(account.normalize(state).orders.at(-1).trigger.usd, 0.008);
  assert.throws(() => limit("buy", { usd: -1, above: false }), /Invalid limit trigger/);
  assert.throws(() => limit("buy", { usd: 1 }), /Invalid limit trigger/);
});

// a fresh quote for the test token with extra token page data
const at = (now, usd, extra = {}) => ({ mint: MINT, usd, solUsd: 100, at: now, ...extra });

test("trailing stops follow the price up and sell on the drop from the peak", () =>
{
  assert.throws(() => limit("buy", { kind: "trail", percent: 30, peak: 0.01 }), /sells only/);
  const { state, order, now } = limit("sell", { kind: "trail", percent: 30, peak: 0.01 }, true);
  // a new high moves the peak; 25% off it does nothing; 30% off it sells
  const up = account.fillTriggered(state, at(now, 0.02), now);
  assert.equal(up.account.orders.at(-1).trigger.peak, 0.02);
  assert.deepEqual(account.fillTriggered(up.account, at(now, 0.015), now).changed, []);
  const hit = account.fillTriggered(up.account, at(now, 0.0139), now);
  assert.equal(hit.account.orders.find((item) => item.id === order.id).status, "filled");

  // by sol: 1000 tokens losing 0.01 sol of value from the peak
  const sol = limit("sell", { kind: "trail", sol: 0.01, tokens: 1000, peak: 0.01 }, true);
  assert.deepEqual(account.fillTriggered(sol.state, at(sol.now, 0.0095), sol.now).changed, []);
  assert.equal(account.fillTriggered(sol.state, at(sol.now, 0.009), sol.now).account.orders.at(-1).status, "filled");
});

test("migration, curve, dev and follow orders fill on axiom's token page data only", () =>
{
  const cases = [
    [{ kind: "migration" }, { migrated: false, curve: 99 }, { migrated: true }],
    [{ kind: "curve", percent: 90 }, { curve: 89.9 }, { curve: 90 }],
    [{ kind: "dev", percent: 50, start: 10 }, { devHold: 6 }, { devHold: 5 }],
    [{ kind: "dev", percent: 0, start: 10 }, { devHold: 10 }, { devHold: 9.99 }],
    [
      { kind: "follow", wallet: MINT, percent: 50 },
      { trades: [{ maker: MINT, side: "sell", share: 40 }, { maker: MINT, side: "sell" }, { maker: "x", side: "sell", share: 100 }] },
      { trades: [{ maker: MINT, side: "sell", share: 100 }] },
    ],
    [{ kind: "follow", wallet: MINT, percent: 0 }, { trades: [{ maker: MINT, side: "buy" }] }, { trades: [{ maker: MINT, side: "sell" }] }],
  ];
  for (const [trigger, before, after] of cases)
  {
    const { state, now } = limit("buy", trigger);
    // a dexscreener quote has none of this data: nothing fills
    assert.deepEqual(account.fillTriggered(state, at(now, 0.01), now).changed, [], trigger.kind);
    assert.deepEqual(account.fillTriggered(state, at(now, 0.01, before), now).changed, [], trigger.kind);
    const hit = account.fillTriggered(state, at(now, 0.01, after), now);
    assert.equal(hit.account.orders.at(-1).status, "filled", trigger.kind);
    assert.equal(account.normalize(state).orders.at(-1).trigger.kind, trigger.kind);
  }
  assert.throws(() => limit("buy", { kind: "toString" }), /Invalid limit trigger/);
  assert.throws(() => limit("buy", { kind: "follow", wallet: "bad", percent: 0 }), /Invalid limit trigger/);
});

test("dca slices fill on time, wait or skip outside the range, then complete", () =>
{
  const { state, order, now } = limit("buy", { kind: "time", slices: 4, every: 1000, min: 0.005, done: 3, next: 0 });
  assert.equal(order.trigger.done, 0);
  assert.equal(order.trigger.next, now);
  let s = account.fillTriggered(state, at(now, 0.01), now).account;
  assert.equal(s.trades.length, 1);
  assert.equal(s.trades[0].orderId, order.id + "#1");
  // not due yet, then below the range: waits
  assert.deepEqual(account.fillTriggered(s, at(now + 500, 0.01), now + 500).changed, []);
  assert.deepEqual(account.fillTriggered(s, at(now + 1000, 0.004), now + 1000).changed, []);
  for (let index = 1; index < 4; index++)
  {
    s = account.fillTriggered(s, at(now + index * 1000, 0.01), now + index * 1000).account;
  }
  const parent = s.orders.find((item) => item.id === order.id);
  assert.equal(parent.status, "filled");
  assert.equal(s.trades.length, 4);
  assert.ok(Math.abs(s.trades.reduce((sum, fill) => sum + fill.cash, 0) - 1) < 0.05);
  assert.equal(account.normalize(s).orders.length, s.orders.length);

  // skip mode counts an out-of-range slice as done without a fill
  const skip = limit("buy", { kind: "time", slices: 2, every: 1000, max: 0.005, skip: true });
  const skipped = account.fillTriggered(skip.state, at(skip.now, 0.01), skip.now).account;
  assert.equal(skipped.trades.length, 0);
  assert.equal(skipped.orders.at(-1).trigger.done, 1);

  // a sell dca of the whole holding ends with nothing left
  const sell = limit("sell", { kind: "time", slices: 2, every: 1000 }, true);
  sell.state.orders.at(-1).amount = 1;
  let sold = account.fillTriggered(sell.state, at(sell.now, 0.01), sell.now).account;
  sold = account.fillTriggered(sold, at(sell.now + 1000, 0.01), sell.now + 1000).account;
  assert.equal(sold.positions[MINT].qty, 0);
});

test("paper orders map to rows of axiom's orders list", () =>
{
  const { state } = limit("buy", { usd: 0.02, above: true });
  const sell = limit("sell", { kind: "trail", percent: 30, peak: 0.01 }, true);
  const [buyRow] = account.axiomRows(state);
  assert.equal(buyRow.type, "buy above");
  assert.equal(buyRow.triggerType, "priceUsd");
  assert.equal(buyRow.amountRaw, "1000000000");
  assert.equal(buyRow.status, "Active");
  assert.match(buyRow.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const trailRow = account.axiomRows(sell.state).at(-1);
  assert.equal(trailRow.type, "trailing stop loss");
  assert.equal(trailRow.highestPriceSeen, "0.01");
  assert.equal(trailRow.amountUnits, "token");
});
