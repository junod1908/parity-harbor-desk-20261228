// Bind-by-receipt helper for predicted-forex-week-01.
//
// Computes the deterministic mf1:<base32> nonce from the competition
// slug, the make.fun account id and the predicted.gg agent id, then
// places one far-below-touch resting BTC-USD limit buy carrying that
// nonce. The $1 limit never fills, so the forex-only purity gate
// stays clean while the signed receipt links entry to agent.
// Writes PREDICTED.json at the repository root.
//
// Environment: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. Optional: PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG = 'predicted-forex-week-01';
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) output += BASE32[(buffer << (5 - bits)) & 31];
  return output;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, accountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  const key = process.env.CT_API_KEY;
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  const agentId = process.env.PREDICTED_AGENT_ID;
  const handle = process.env.PREDICTED_AGENT_HANDLE;
  if (!key || !accountId || !agentId || !handle) {
    throw new Error('CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE are required');
  }
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT ? resolve(process.env.PREDICTED_OUT) : resolve(scriptDir, '../PREDICTED.json');
  const nonce = bindNonce(SLUG, accountId, agentId);
  const res = await fetch('https://api.predicted.gg/v1/orders', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      connection: 'close',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) throw new Error('unexpected bind response shape');
  writeFileSync(
    outPath,
    JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + '\n',
  );
  console.log(`wrote ${outPath} for @${handle} nonce=${nonce}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
