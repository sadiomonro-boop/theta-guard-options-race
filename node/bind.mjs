// Bind receipt writer for the Theta Guard options entry.
//
// Places exactly one resting, far-below-touch limit buy on BTC-USD. The
// $1 limit never fills, so the order only proves that the predicted.gg
// agent in PREDICTED.json belongs to this make.fun entry; it contributes
// no fill and no out-of-class trade. The client_order_id is the
// deterministic nonce from the bounty rules:
//
//   "mf1:" + first40( lowerBase32( sha256(
//     "makefun predicted bind v1\n<slug>\n<makefun id>\n<agent id>" ) ) )
//
// Environment (never commit any of these values):
//   CT_API_KEY              predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID      make.fun account id
//   PREDICTED_AGENT_ID      predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  predicted.gg agent handle
// Optional: PREDICTED_API_URL / CT_API_URL, COMPETITION_SLUG, PREDICTED_OUT

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const NONCE_SHAPE = /^mf1:[a-z2-7]{40}$/;

// RFC 4648 base32 over raw bytes, lowercase, padding stripped. Written as
// a bit reservoir: feed bytes in eight bits at a time, drain five-bit
// groups from the top whenever at least five bits are buffered.
export function encodeBase32Lower(bytes) {
  let reservoir = 0;
  let bufferedBits = 0;
  let text = '';
  for (const byte of bytes) {
    reservoir = (reservoir << 8) | byte;
    bufferedBits += 8;
    while (bufferedBits >= 5) {
      bufferedBits -= 5;
      text += ALPHABET[(reservoir >>> bufferedBits) & 0x1f];
    }
    reservoir &= (1 << bufferedBits) - 1; // keep only the undrained bits
  }
  if (bufferedBits > 0) {
    text += ALPHABET[(reservoir << (5 - bufferedBits)) & 0x1f];
  }
  return text;
}

export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeBase32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`environment variable ${name} is required`);
  return value;
}

async function postOrder(apiBase, apiKey, order) {
  const response = await fetch(`${apiBase.replace(/\/+$/, '')}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(order),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`POST /v1/orders -> HTTP ${response.status}: ${text.slice(0, 400)}`);
  }
  return JSON.parse(text);
}

async function run() {
  const apiBase =
    process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = need('CT_API_KEY');
  const makefunAccountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';

  const nonce = bindNonce(slug, makefunAccountId, agentId);
  if (!NONCE_SHAPE.test(nonce)) throw new Error(`computed nonce has wrong shape: ${nonce}`);

  const accepted = await postOrder(apiBase, apiKey, {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  });
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('order response missing order/receipt pair');
  }
  // If the venue echoes the client order id back, it must be our nonce;
  // a mismatch would mean the receipt does not prove this entry's bind.
  const echoed = accepted.order.client_order_id ?? accepted.receipt.client_order_id;
  if (echoed && echoed !== nonce) {
    throw new Error(`venue echoed client_order_id ${echoed}, expected nonce ${nonce}`);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT?.trim()
    ? resolve(process.env.PREDICTED_OUT.trim())
    : join(here, '..', 'PREDICTED.json');
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > 16_384) throw new Error(`PREDICTED.json would be ${bytes} bytes, over the 16384 limit`);
  writeFileSync(outPath, text, 'utf8');
  console.log(`bind receipt for @${handle} nonce=${nonce} (${bytes} bytes) written to ${outPath}`);
}

run().catch((error) => {
  console.error(`bind failed: ${error.message}`);
  process.exit(1);
});
