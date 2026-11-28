import { test } from 'node:test';
import assert from 'node:assert/strict';

// Keep the test off the real database and off any real API keys.
process.env.DB_PATH = ':memory:';
process.env.TRADING_MODE = 'dry_run';

const { initDb, db } = await import('../src/db/connection.js');
const { createDryRunPosition, positionStats } = await import('../src/db/positions.js');
const { checkCircuitBreaker, resetCircuitBreaker } = await import('../src/execution/circuitBreaker.js');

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
