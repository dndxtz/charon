import { test } from 'node:test';
import assert from 'node:assert/strict';

// Keep the test off the real database and off any real API keys.
process.env.DB_PATH = ':memory:';
process.env.TRADING_MODE = 'dry_run';

const { initDb, db } = await import('../src/db/connection.js');
const { createDryRunPosition, positionStats } = await import('../src/db/positions.js');
const { checkCircuitBreaker, resetCircuitBreaker } = await import('../src/execution/circuitBreaker.js');
const { activeStrategy, updateStrategyConfig } = await import('../src/db/settings.js');
const { createTradeIntent, intentById } = await import('../src/db/intents.js');

initDb();

const candidate = {
  token: { mint: 'TestMint1111', symbol: 'TST' },
  metrics: { priceUsd: 0.001, marketCapUsd: 12000, holderCount: 42 },
  signals: {},
};

function insertClosedLoss(mint, closedAtMs) {
  db.prepare(`
    INSERT INTO dry_run_positions (
      candidate_id, mint, symbol, status, opened_at_ms, closed_at_ms, size_sol,
      tp_percent, sl_percent, trailing_enabled, trailing_percent, trailing_armed,
      pnl_percent, pnl_sol, execution_mode, snapshot_json
    ) VALUES (NULL, ?, ?, 'closed', ?, ?, 0.1, 50, -25, 0, 0, 0, -20, -0.02, 'dry_run', '{}')
  `).run(mint, mint.slice(0, 4), closedAtMs - 60_000, closedAtMs);
}

test('dry-run entry stores the holder count from the candidate', () => {
  const id = createDryRunPosition(
    1,
    candidate,
    { verdict: 'BUY', suggested_tp_percent: 50, suggested_sl_percent: -25 },
    'test_entry',
  );
  assert.equal(typeof id, 'number');
  const row = db.prepare('SELECT * FROM dry_run_positions WHERE id = ?').get(id);
  assert.equal(row.status, 'open');
  assert.equal(row.execution_mode, 'dry_run');
  assert.equal(row.holder_count_at_entry, 42);
});

test('positionStats reports open and closed positions', () => {
  const stats = positionStats();
  assert.equal(stats.open, 1);
  assert.equal(stats.closed, 0);
  assert.equal(stats.winRate, null);
});

test('circuit breaker trips on consecutive losses and clears after a reset', () => {
  const at = Date.now();
  insertClosedLoss('LossMint1', at - 3000);
  insertClosedLoss('LossMint2', at - 2000);
  insertClosedLoss('LossMint3', at - 1000);

  const tripped = checkCircuitBreaker();
  assert.equal(tripped.tripped, true);
  assert.match(String(tripped.reason), /Consecutive losses/);

  resetCircuitBreaker();
  assert.equal(checkCircuitBreaker().tripped, false);
});


test('trade intent records the active strategy size, not the dry-run default', () => {
  const strat = activeStrategy();
  const config = { ...strat };
  delete config.id;
  delete config.name;
  config.position_size_sol = 0.25;
  updateStrategyConfig(strat.id, config);

  const id = createTradeIntent(
    1,
    candidate,
    { verdict: 'BUY', confidence: 80, reason: 'test' },
    'confirm',
    'pending_confirmation',
  );
  assert.equal(intentById(id).size_sol, 0.25);
});


test('min_liquidity_usd rejects a thin pool and keeps a deep one', async () => {
  const { filterCandidate } = await import('../src/pipeline/candidateBuilder.js');
  const strat = {
    id: 'test', min_liquidity_usd: 5000, min_mcap_usd: 0, max_mcap_usd: 0,
    min_holders: 0, max_top20_holder_percent: 100, min_saved_wallet_holders: 0,
    max_ath_distance_pct: 0, min_ath_distance_pct: 0, require_fee_claim: false,
    min_gmgn_total_fee_sol: 0, min_graduated_volume_usd: 0, trending_min_volume_usd: 0,
    trending_min_swaps: 0, trending_max_rug_ratio: 0, trending_max_bundler_rate: 0,
  };
  const base = {
    token: { mint: 'LiquidityMint' },
    metrics: { marketCapUsd: 50000 },
    holders: { maxHolderPercent: 10 },
    savedWalletExposure: { holderCount: 0, checked: 0 },
    feeClaim: null,
    graduation: null,
    trending: null,
    chart: null,
  };

  const thin = filterCandidate({ ...base, metrics: { marketCapUsd: 50000, liquidityUsd: 900 } }, strat);
  assert.equal(thin.passed, false);
  assert.match(thin.failures.join('; '), /liquidity/);

  const deep = filterCandidate({ ...base, metrics: { marketCapUsd: 50000, liquidityUsd: 9000 } }, strat);
  assert.equal(deep.passed, true);
});


test('standalone fee gate follows the strategy, not the global setting', async () => {
  const { handleFeeClaim, setCandidateHandler } = await import('../src/signals/feeClaim.js');
  const { graduated } = await import('../src/signals/graduated.js');
  const { setSetting } = await import('../src/db/settings.js');

  setSetting('min_fee_claim_sol', '2');
  const strat = activeStrategy();
  const config = { ...strat };
  delete config.id;
  delete config.name;
  config.min_fee_claim_sol = 0.5;
  updateStrategyConfig(strat.id, config);

  graduated.set('FeeGateMint', { coinMint: 'FeeGateMint', seenAt: Date.now() });
  const seen = [];
  setCandidateHandler(async payload => { seen.push(payload.mint); });

  await handleFeeClaim({ mint: 'FeeGateMint', distributed: 900_000_000n, shareholders: [] }, 'sigBig');
  assert.deepEqual(seen, ['FeeGateMint'], '0.9 SOL passes a 0.5 SOL strategy floor');

  await handleFeeClaim({ mint: 'FeeGateMint', distributed: 300_000_000n, shareholders: [] }, 'sigSmall');
  assert.deepEqual(seen, ['FeeGateMint'], '0.3 SOL stays under the 0.5 SOL floor');
});
