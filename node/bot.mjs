// Parity Harbor Desk - live paper forex bot for predicted-forex-week-01.
//
// Strategy (chosen from a 2024-2026 cross-window backtest, not from
// intuition; full numbers in README):
//   * Selective mean reversion across six majors. For each pair,
//     z = (last daily return - mean of 20 daily returns) / stdev.
//     Only pairs with |z| > 1 trade, fading the extreme move, with
//     target position -clip(z/2, -0.5, 0.5). Momentum variants lost
//     money in every sub-window after costs; this was the only
//     family that stayed positive across windows.
//   * Sizing for MPPM(gamma=10): leverage factor L=2 on the backtest
//     portfolio, so per-pair notional is at most about 16.7% of
//     equity, typical gross 20-60% of equity, hard gross cap 100%.
//     One clip per pair, far below the venue 25%-of-equity order cap.
//     No averaging down, no chasing the field.
//   * Fills discipline: if fewer than three pairs are active, the
//     largest-|z| remaining pairs join at a 5%-of-equity minimum so
//     the 10-fill minimum is reached early, not on the last day.
//   * Enter after the 17:15 New York rollover pause for the next
//     split, flat by 16:30 New York on the split day: no overnight
//     financing, no New Year or weekend gap exposure.
//   * Daily equity stop -0.35% (flatten, halt), profit lock +0.50%
//     (flatten, halt): gamma=10 punishes variance and giving back a
//     good day, so locked days beat round trips.
//   * Every race order is tagged mf1.<commit8>.<n> with a persisted
//     counter burned before sending, so ids are never reused.
//
// One-shot design: a scheduler runs this every 15 minutes; each run
// reconciles against venue positions before deciding anything.
// State lives in STATE_PATH outside the repository.
//
// Environment (keys never committed):
//   CT_API_KEY    predicted.gg agent API key (required)
//   RACE_COMMIT8  first 8 hex chars of the submitted commit (required)
//   STATE_PATH    state JSON path (default ./bot-state.json)
//   DRY_RUN       "1" prints intended orders without sending them

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_PATH = process.env.STATE_PATH || './bot-state.json';
const DRY_RUN = process.env.DRY_RUN === '1';

const PAIRS = [
  { symbol: 'EUR-USD.MASSIVE_FX', feed: 'EURUSD=X' },
  { symbol: 'GBP-USD.MASSIVE_FX', feed: 'GBPUSD=X' },
  { symbol: 'AUD-USD.MASSIVE_FX', feed: 'AUDUSD=X' },
  { symbol: 'USD-JPY.MASSIVE_FX', feed: 'USDJPY=X' },
  { symbol: 'USD-CHF.MASSIVE_FX', feed: 'USDCHF=X' },
  { symbol: 'USD-CAD.MASSIVE_FX', feed: 'USDCAD=X' },
];
const LEVERAGE = 2; // gamma=10 sizing factor on the backtest portfolio
const GROSS_CAP_FRAC = 1.0;
const PAIR_CAP_FRAC = 0.20;
const FILLER_FRAC = 0.05; // minimum size for fills-discipline pairs
const MIN_ACTIVE_PAIRS = 3;
const DAILY_STOP_FRAC = 0.0035;
const DAILY_LOCK_FRAC = 0.005;
const PAIR_DISASTER_FRAC = 0.008; // mark vs avg cost, per pair
// Split days (17:00 New York) in the race.
const SPLITS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04'];

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function loadState() {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  return { counter: 0, splits: {} };
}
function saveState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fresh connection per request plus network-error retry: pooled
// sockets have been dropped by the venue proxy before, and retrying
// an order POST is safe because the client_order_id is identical on
// every attempt. HTTP answers are never retried.
async function api(path, init = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(API + path, {
        ...init,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          connection: 'close',
          authorization: `Bearer ${KEY}`,
          ...(init.headers || {}),
        },
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    } catch (err) {
      if (/^HTTP \d+/.test(err.message)) throw err;
      lastErr = err;
      console.log(`api ${path} attempt ${attempt}/5 network error: ${err.message}`);
      if (attempt < 5) await sleep(400 * attempt);
    }
  }
  throw lastErr;
}

// Current wall clock in America/New_York as {date, minute}.
function etNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minute: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Which split are we trading right now? Entries open after 17:15 ET
// on the evening before a split day and must be flat by 16:30 ET on
// the split day itself. The market is closed from Dec 31 17:00 ET
// to Jan 3 17:00 ET, so the Jan 4 split is entered on Jan 3 evening.
function currentSplit(et) {
  for (const split of SPLITS) {
    const entryEvening = split === '2027-01-04' ? '2027-01-03' : addDays(split, -1);
    if (et.date === entryEvening && et.minute >= 17 * 60 + 15) return split;
    if (et.date === split && et.minute < 17 * 60) return split;
  }
  return null;
}

// z-score of the last daily log return versus the prior 20, from a
// public daily chart feed. Null when the feed is unusable; entries
// then wait while stops and flattening still run on venue marks.
async function pairZ(feedSymbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(feedSymbol)}` +
    '?interval=1d&range=3mo';
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) return null;
  const doc = await res.json();
  const closes = (doc?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || [])
    .filter((c) => c != null && c > 0);
  if (closes.length < 25) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const last = rets[rets.length - 1];
  const window = rets.slice(-21, -1);
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  const variance = window.reduce((a, b) => a + (b - mean) ** 2, 0) / window.length;
  const sd = Math.sqrt(variance);
  if (!(sd > 0)) return null;
  return (last - mean) / sd;
}

async function placeOrder(state, order) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  saveState(state); // burn the counter before sending
  const body = { client_order_id: clientOrderId, asset_class: 'fx', time_in_force: 'day', ...order };
  if (DRY_RUN) {
    console.log('DRY_RUN order', JSON.stringify(body));
    return { order: { status: 'dry_run' } };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log(
    `order ${clientOrderId} ${body.side} ${body.symbol} ` +
    `${body.notional ? '$' + body.notional : body.qty} status=${accepted.order?.status} ` +
    `filled=${accepted.order?.filled_qty ?? '?'}`,
  );
  return accepted;
}

async function flatten(state, positions, reason) {
  for (const pos of positions) {
    const qty = Number(pos.qty);
    if (!Number.isFinite(qty) || qty === 0) continue;
    const side = qty > 0 ? 'sell' : 'buy';
    console.log(`flatten ${pos.symbol} qty=${pos.qty} side=${side} reason=${reason}`);
    await placeOrder(state, { symbol: pos.symbol, side, type: 'market', qty: String(Math.abs(qty)) });
  }
}

async function main() {
  const state = loadState();
  const et = etNow();
  const split = currentSplit(et);
  if (!split) {
    console.log(`${et.date} ET minute=${et.minute} is outside a race split; nothing to do`);
    return;
  }
  const day = (state.splits[split] ||= {
    startEquity: null, halted: false, entered: {}, plan: null,
  });

  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  const positions = (posList.items || []).filter(
    (p) => p.asset_class === 'fx' && Number(p.qty) !== 0,
  );
  if (day.startEquity == null) day.startEquity = equity;
  const dayReturn = equity / day.startEquity - 1;
  console.log(
    `split=${split} ET ${et.date} minute=${et.minute} equity=${equity.toFixed(2)} ` +
    `day=${(dayReturn * 100).toFixed(3)}% positions=` +
    `${positions.map((p) => `${p.symbol}x${p.qty}`).join(',') || 'flat'} halted=${day.halted}`,
  );

  // Flat by 16:30 ET on the split day; never hold into rollover.
  if (et.date === split && et.minute >= 16 * 60 + 30) {
    await flatten(state, positions, 'split_flat');
    day.halted = true;
    saveState(state);
    return;
  }
  if (day.halted) { saveState(state); return; }

  if (dayReturn <= -DAILY_STOP_FRAC) {
    await flatten(state, positions, 'daily_stop');
    day.halted = true;
    saveState(state);
    return;
  }
  if (dayReturn >= DAILY_LOCK_FRAC && positions.length > 0) {
    await flatten(state, positions, 'profit_lock');
    day.halted = true;
    saveState(state);
    return;
  }

  // Disaster stop per pair on the venue mark.
  for (const pos of positions) {
    const avg = Number(pos.avg_cost);
    const mark = pos.mark_price != null ? Number(pos.mark_price) : null;
    const qty = Number(pos.qty);
    if (mark == null || !(avg > 0)) continue;
    const adverse = qty > 0 ? mark / avg - 1 : 1 - mark / avg;
    if (adverse <= -PAIR_DISASTER_FRAC) {
      await flatten(state, [pos], 'pair_disaster_stop');
      day.entered[pos.symbol] = 'stopped';
      saveState(state);
      return;
    }
  }

  // Build the day's plan once, from z-scores, then execute it in
  // clips across ticks until every planned pair is at target.
  if (!day.plan) {
    const scored = [];
    for (const pair of PAIRS) {
      const z = await pairZ(pair.feed);
      console.log(`${pair.symbol} z=${z == null ? 'unavailable' : z.toFixed(2)}`);
      if (z != null) scored.push({ ...pair, z });
    }
    if (scored.length < 3) {
      console.log('too few usable feeds; waiting for a later tick');
      saveState(state);
      return;
    }
    const plan = [];
    for (const s of scored) {
      if (Math.abs(s.z) <= 1) continue;
      const position = -Math.max(-0.5, Math.min(0.5, s.z / 2));
      const frac = Math.min(PAIR_CAP_FRAC, (LEVERAGE * Math.abs(position)) / PAIRS.length);
      plan.push({ symbol: s.symbol, side: position > 0 ? 'buy' : 'sell', frac, z: s.z });
    }
    // Fills discipline: top up with the largest-|z| inactive pairs.
    const inactive = scored
      .filter((s) => !plan.some((p) => p.symbol === s.symbol))
      .sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
    while (plan.length < MIN_ACTIVE_PAIRS && inactive.length > 0) {
      const s = inactive.shift();
      plan.push({ symbol: s.symbol, side: s.z > 0 ? 'sell' : 'buy', frac: FILLER_FRAC, z: s.z });
    }
    // Hard gross cap: scale down proportionally if ever exceeded.
    const gross = plan.reduce((a, p) => a + p.frac, 0);
    if (gross > GROSS_CAP_FRAC) {
      for (const p of plan) p.frac *= GROSS_CAP_FRAC / gross;
    }
    day.plan = plan;
    console.log('plan', JSON.stringify(plan));
    saveState(state);
  }

  for (const target of day.plan) {
    if (day.entered[target.symbol] === 'stopped') continue;
    if (typeof day.entered[target.symbol] === 'number' && day.entered[target.symbol] >= 4) continue;
    const held = positions.find((p) => p.symbol === target.symbol);
    const heldValue = held
      ? Math.abs(Number(held.market_value ?? Number(held.qty) * Number(held.avg_cost)))
      : 0;
    const targetValue = equity * target.frac;
    if (heldValue >= targetValue * 0.9) continue;
    const remaining = targetValue - heldValue;
    if (remaining < 500) continue;
    const notional = Math.floor(Math.min(remaining, equity * PAIR_CAP_FRAC) * 100) / 100;
    await placeOrder(state, {
      symbol: target.symbol, side: target.side, type: 'market', notional: notional.toFixed(2),
    });
    day.entered[target.symbol] = (day.entered[target.symbol] || 0) + 1;
    saveState(state);
    if (day.entered[target.symbol] >= 4) {
      console.log(`${target.symbol} entry attempts exhausted; accepting partial position`);
    }
  }
  saveState(state);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
