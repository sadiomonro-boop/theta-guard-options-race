// Theta Guard — a deliberately small, deep-in-the-money options book.
//
// Why this shape: the race is scored by annualized MPPM with gamma = 10,
// which punishes variance hard, and paid places require MPPM > 0. For
// long options the quiet enemies are premium decay (theta) and fees, so
// this bot buys far-expiry, deep-ITM contracts whose delta is close to
// one and whose theta is a rounding error, in tiny tranches, and then
// mostly sits still:
//
//   * one Deribit BTC call, strike 0.55x-0.75x spot, target 0.04 BTC,
//     bought as four 0.01 tranches at least 45 minutes apart;
//   * one Deribit ETH put, strike 1.25x-1.55x spot, target 0.4 ETH,
//     bought as four 0.1 tranches on the same cadence. The put partly
//     offsets the call's direction, leaving a slight net long delta;
//   * at most one cheap US listed SPY call (1 contract), only during
//     the NYSE session and only from a real public quote — never a
//     guessed price. A US fill also puts scoring on the 252-day grid.
//
// Total premium at risk is capped at 4% of equity. Hard halts flatten
// the book to cash at -0.4% on the day or -1.2% cumulative: finishing
// at par beats finishing negative. Near the deadline the Deribit legs
// are sold back in minimum steps unless the bid is more than 8% under
// the Deribit mark, in which case holding to the deadline mark is the
// cheaper exit and the decision is logged.
//
// Every order is an option and carries client_order_id
// "mf1.<commit8>.<n>" with n persisted in the state file, so a restart
// can never reuse an id. predicted.gg serves no quotes, so Deribit's
// public API supplies instruments, index prices and tickers, and CBOE
// delayed quotes supply the optional US leg.
//
// Environment (never commit values):
//   CT_API_KEY   predicted.gg agent API key
//   RACE_COMMIT8 first 8 hex chars of the submitted commit SHA
//   BOT_STATE    path of the JSON state file (restart-safe)
//   POLL_SEC     seconds between ticks (default 300)
//   DRY_RUN      "1" = fetch quotes/account, print the plan, no orders
// Optional: PREDICTED_API_URL / CT_API_URL, DERIBIT_API_URL

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// ------------------------------------------------------------------
// Constants: race window, risk caps, tranche plan
// ------------------------------------------------------------------

const DEADLINE_MS = Date.parse('2027-01-04T21:30:00Z');
const ENDGAME_MS = Date.parse('2027-01-04T19:00:00Z');
const FLAT_BY_MS = Date.parse('2027-01-04T20:30:00Z');
const MIN_DAYS_TO_EXPIRY = 25;
const PREMIUM_CAP_FRAC = 0.04;
const DAILY_HALT_FRAC = -0.004;
const CUMULATIVE_HALT_FRAC = -0.012;
const TRANCHE_GAP_MS = 45 * 60 * 1000;
const MAX_SPREAD_FRAC = 0.05; // venue surcharges above 5%, refuses above 10%
const ENDGAME_BID_GAP_FRAC = 0.08;
const OCC_SHAPE = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const US_EARLIEST_EXPIRY = '270115'; // 15 Jan 2027 as YYMMDD
const US_MAX_ASK = 1.5;

const LEGS = [
  {
    key: 'btcCall',
    prefix: 'BTC_USDC-',
    underlying: 'BTC-USD',
    indexName: 'btc_usdc',
    optionType: 'call',
    strikeLo: 0.55,
    strikeHi: 0.75,
    strikeAim: 0.65,
    step: 0.01,
    stepText: '0.01',
    tranches: 4,
  },
  {
    key: 'ethPut',
    prefix: 'ETH_USDC-',
    underlying: 'ETH-USD',
    indexName: 'eth_usdc',
    optionType: 'put',
    strikeLo: 1.25,
    strikeHi: 1.55,
    strikeAim: 1.4,
    step: 0.1,
    stepText: '0.1',
    tranches: 4,
  },
];

// ------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`environment variable ${name} is required`);
  return value;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

async function getJson(url, headers = {}, timeoutMs = 20_000) {
  const response = await fetch(url, {
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`GET ${url} -> HTTP ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// ------------------------------------------------------------------
// Venue client (predicted.gg) — key only ever in the auth header
// ------------------------------------------------------------------

class Venue {
  constructor(baseUrl, apiKey) {
    this.base = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  async call(path, init = {}) {
    const response = await fetch(`${this.base}${path}`, {
      ...init,
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> HTTP ${response.status}: ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : {};
  }

  account() {
    return this.call('/v1/account');
  }

  async positions() {
    const doc = await this.call('/v1/positions');
    const items = doc.items ?? doc.positions ?? [];
    const bySymbol = new Map();
    for (const item of items) {
      const symbol = String(item.symbol ?? '');
      if (!symbol) continue;
      bySymbol.set(symbol, {
        symbol,
        qty: num(item.qty ?? item.quantity) ?? 0,
        qtyText: String(item.qty ?? item.quantity ?? '0'),
        mark: num(item.mark_price ?? item.markPrice),
        assetClass: String(item.asset_class ?? 'option'),
      });
    }
    return bySymbol;
  }

  async optionSymbols(underlying) {
    // Best-effort existence check; the list is paged, so absence from
    // the first page is a warning, not proof the symbol is unlisted.
    try {
      // The venue caps limit at 500, which still covers a whole
      // Deribit underlying's option list in one page.
      const doc = await this.call(
        `/v1/instruments?asset_class=option&underlying=${encodeURIComponent(underlying)}&limit=500`,
      );
      return new Set((doc.items ?? []).map((item) => String(item.symbol ?? '')));
    } catch (error) {
      log(`instrument list for ${underlying} unavailable (${error.message}); continuing`);
      return null;
    }
  }

  placeOrder(order) {
    return this.call('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  }
}

// ------------------------------------------------------------------
// Deribit public market data (no key): instruments, index, tickers
// ------------------------------------------------------------------

class Deribit {
  constructor(baseUrl) {
    this.base = baseUrl.replace(/\/+$/, '');
    this.instrumentCache = null;
    this.instrumentCacheAt = 0;
  }

  async result(path) {
    const doc = await getJson(`${this.base}${path}`);
    if (doc.error) throw new Error(`Deribit ${path}: ${JSON.stringify(doc.error).slice(0, 200)}`);
    return doc.result;
  }

  async usdcOptions() {
    // USDC-settled BTC/ETH options are listed under currency=USDC with
    // BTC_USDC-/ETH_USDC- prefixes — the same symbols predicted.gg uses.
    const freshForMs = 30 * 60 * 1000;
    if (this.instrumentCache && Date.now() - this.instrumentCacheAt < freshForMs) {
      return this.instrumentCache;
    }
    const items = await this.result('/get_instruments?currency=USDC&kind=option&expired=false');
    this.instrumentCache = Array.isArray(items) ? items : [];
    this.instrumentCacheAt = Date.now();
    return this.instrumentCache;
  }

  async indexPrice(indexName) {
    const result = await this.result(`/get_index_price?index_name=${encodeURIComponent(indexName)}`);
    return num(result?.index_price);
  }

  async ticker(symbol) {
    const result = await this.result(`/ticker?instrument_name=${encodeURIComponent(symbol)}`);
    const bid = num(result?.best_bid_price);
    const ask = num(result?.best_ask_price);
    const mark = num(result?.mark_price);
    const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : mark;
    return {
      symbol,
      bid,
      ask,
      mark,
      mid,
      spreadFrac: bid > 0 && ask > 0 && mid > 0 ? (ask - bid) / mid : null,
      underlying: num(result?.underlying_price),
      delta: num(result?.greeks?.delta),
      theta: num(result?.greeks?.theta),
    };
  }
}

// Pick one contract for a leg: nearest expiry at least 25 days out,
// strike inside the deep-ITM band closest to the aim ratio, then walk
// outward through candidates until one quotes with a tight spread.
async function chooseContract(deribit, leg, spot) {
  const all = await deribit.usdcOptions();
  const now = Date.now();
  const mine = all.filter(
    (item) =>
      item.is_active !== false &&
      String(item.instrument_name ?? '').startsWith(leg.prefix) &&
      item.option_type === leg.optionType &&
      num(item.expiration_timestamp) >= now + MIN_DAYS_TO_EXPIRY * 86_400_000,
  );
  if (!mine.length) throw new Error(`no far-expiry ${leg.prefix} ${leg.optionType} instruments listed`);
  const nearestExpiry = Math.min(...mine.map((item) => num(item.expiration_timestamp)));
  const sameExpiry = mine.filter((item) => num(item.expiration_timestamp) === nearestExpiry);
  const inBand = sameExpiry
    .map((item) => ({ item, ratio: num(item.strike) / spot }))
    .filter(({ ratio }) => ratio >= leg.strikeLo && ratio <= leg.strikeHi)
    .sort((a, b) => Math.abs(a.ratio - leg.strikeAim) - Math.abs(b.ratio - leg.strikeAim));
  if (!inBand.length) {
    throw new Error(
      `no ${leg.prefix} ${leg.optionType} strike in ${leg.strikeLo}-${leg.strikeHi}x spot ${spot} at nearest far expiry`,
    );
  }
  let lastProblem = 'no candidate quoted';
  for (const { item, ratio } of inBand.slice(0, 8)) {
    const symbol = String(item.instrument_name);
    try {
      const quote = await deribit.ticker(symbol);
      if (!(quote.bid > 0) || !(quote.ask > 0)) {
        lastProblem = `${symbol} missing bid/ask`;
        continue;
      }
      if (quote.spreadFrac > MAX_SPREAD_FRAC) {
        lastProblem = `${symbol} spread ${(quote.spreadFrac * 100).toFixed(2)}% over cap`;
        continue;
      }
      return { symbol, strike: num(item.strike), ratio, expiryMs: nearestExpiry, quote };
    } catch (error) {
      lastProblem = `${symbol} ticker failed: ${error.message}`;
    }
  }
  throw new Error(`no tradable ${leg.key} contract (${lastProblem})`);
}

// ------------------------------------------------------------------
// Persistent state: sequence, equity anchors, halts, tranche ledger
// ------------------------------------------------------------------

function freshState() {
  return {
    seq: 0,
    startEquity: null,
    dayKey: null,
    dayStartEquity: null,
    halted: false,
    haltReason: null,
    chosen: {}, // leg key -> symbol (locked once picked)
    tranches: {}, // leg key -> { count, lastAtMs }
    plannedTranches: null, // leg key -> count after premium-cap sizing
    usAttemptDay: null,
    usBought: false,
    usSymbol: null,
    finalLogged: false,
  };
}

function loadState(path) {
  if (!existsSync(path)) return freshState();
  try {
    return { ...freshState(), ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch (error) {
    log(`state file unreadable (${error.message}); starting from fresh state`);
    return freshState();
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path); // atomic-ish: a crash never leaves half a state
}

// ------------------------------------------------------------------
// Order plumbing: every order tagged, sequence persisted BEFORE sending
// so a crash mid-flight can never cause an id to be reused.
// ------------------------------------------------------------------

class Trader {
  constructor(venue, commit8, state, statePath, dryRun) {
    this.venue = venue;
    this.commit8 = commit8;
    this.state = state;
    this.statePath = statePath;
    this.dryRun = dryRun;
  }

  async order({ symbol, side, qtyText, note }) {
    const nextSeq = this.state.seq + 1;
    const clientOrderId = `mf1.${this.commit8}.${nextSeq}`;
    if (this.dryRun) {
      // Advance the in-memory sequence so the printed plan shows the
      // distinct ids a live run would use, without persisting anything.
      this.state.seq = nextSeq;
      log(`DRY_RUN would ${side} ${qtyText} ${symbol} id=${clientOrderId} (${note})`);
      return { dryRun: true, clientOrderId };
    }
    this.state.seq = nextSeq;
    saveState(this.statePath, this.state);
    const accepted = await this.venue.placeOrder({
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'option',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'day',
    });
    const status = accepted?.order?.status ?? 'accepted';
    const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
    log(`${side} ${qtyText} ${symbol} id=${clientOrderId} order=${orderId} status=${status} (${note})`);
    return { dryRun: false, clientOrderId, status };
  }
}

// ------------------------------------------------------------------
// Optional US listed leg: one cheap SPY call from CBOE delayed quotes
// ------------------------------------------------------------------

function nyseSessionOpen(now) {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minutes >= 14 * 60 + 30 && minutes < 21 * 60; // 09:30-16:00 ET approx
}

async function fetchSpyChain() {
  const doc = await getJson('https://cdn.cboe.com/api/global/delayed_quotes/options/SPY.json', {}, 25_000);
  const rows = doc?.data?.options ?? doc?.options ?? [];
  if (!Array.isArray(rows) || !rows.length) throw new Error('CBOE SPY chain empty or unexpected shape');
  return rows
    .map((row) => ({
      symbol: String(row.option ?? row.symbol ?? '').replace(/\s+/g, '').toUpperCase(),
      bid: num(row.bid),
      ask: num(row.ask),
    }))
    .filter((row) => OCC_SHAPE.test(row.symbol));
}

function pickUsCall(rows) {
  const candidates = rows.filter((row) => {
    const expiry = row.symbol.slice(-15, -9); // YYMMDD inside the OCC symbol
    const kind = row.symbol.slice(-9, -8);
    if (kind !== 'C' || expiry < US_EARLIEST_EXPIRY) return false;
    if (!(row.bid > 0) || !(row.ask > 0) || row.ask > US_MAX_ASK) return false;
    const mid = (row.bid + row.ask) / 2;
    return (row.ask - row.bid) / mid <= 0.5;
  });
  candidates.sort((a, b) => a.ask - b.ask);
  return candidates[0] ?? null;
}

async function maybeBuyUsCall(ctx, positions) {
  const { state, statePath, trader, dryRun } = ctx;
  const now = new Date();
  if (state.usBought || [...positions.keys()].some((s) => OCC_SHAPE.test(s))) return;
  if (!nyseSessionOpen(now)) {
    if (dryRun) log('US leg: NYSE session closed now; will try once per session day from CBOE quotes');
    return;
  }
  const today = now.toISOString().slice(0, 10);
  if (state.usAttemptDay === today) return;
  if (!dryRun) {
    state.usAttemptDay = today; // one attempt per day, success or not
    saveState(statePath, state);
  }
  try {
    const pick = pickUsCall(await fetchSpyChain());
    if (!pick) {
      log('US leg: no SPY call met ask/bid/spread/expiry filters; skipping today');
      return;
    }
    log(`US leg candidate ${pick.symbol} bid=${pick.bid} ask=${pick.ask} (premium $${(pick.ask * 100).toFixed(2)})`);
    await trader.order({ symbol: pick.symbol, side: 'buy', qtyText: '1', note: 'us listed leg' });
    if (!dryRun) {
      state.usBought = true;
      state.usSymbol = pick.symbol;
      saveState(statePath, state);
    }
  } catch (error) {
    log(`US leg skipped: quote unavailable (${error.message})`);
  }
}

// ------------------------------------------------------------------
// Flattening (halts + endgame): sell minimum steps, one per position
// per tick, so exits are gradual and spread-aware.
// ------------------------------------------------------------------

function stepForSymbol(symbol) {
  if (symbol.startsWith('BTC_USDC-')) return { step: 0.01, text: '0.01', decimals: 2 };
  if (symbol.startsWith('ETH_USDC-')) return { step: 0.1, text: '0.1', decimals: 1 };
  return { step: 1, text: '1', decimals: 0 }; // US listed: whole contracts
}

async function flattenStep(ctx, positions, reason, respectBidGap) {
  for (const position of positions.values()) {
    if (position.qty <= 0) continue;
    const { step, text, decimals } = stepForSymbol(position.symbol);
    const sellQty = Math.min(step, position.qty);
    const qtyText = sellQty.toFixed(decimals);
    if (respectBidGap && !OCC_SHAPE.test(position.symbol)) {
      try {
        const quote = await ctx.deribit.ticker(position.symbol);
        if (quote.bid > 0 && quote.mark > 0 && quote.bid < quote.mark * (1 - ENDGAME_BID_GAP_FRAC)) {
          log(
            `endgame hold ${position.symbol}: bid ${quote.bid} is >8% under mark ${quote.mark}; ` +
              'holding to deadline mark is cheaper than crossing that gap',
          );
          continue;
        }
      } catch (error) {
        log(`endgame quote check failed for ${position.symbol} (${error.message}); selling anyway`);
      }
    }
    if (OCC_SHAPE.test(position.symbol)) {
      if (!nyseSessionOpen(new Date())) {
        log(`US position ${position.symbol} waits for NYSE session to sell`);
        continue;
      }
      try {
        const rows = await fetchSpyChain();
        const row = rows.find((r) => r.symbol === position.symbol);
        if (!row || !(row.bid > 0)) {
          log(`US position ${position.symbol}: no positive bid in CBOE chain; holding this tick`);
          continue;
        }
      } catch (error) {
        log(`US position ${position.symbol}: quote fetch failed (${error.message}); holding this tick`);
        continue;
      }
    }
    try {
      await ctx.trader.order({ symbol: position.symbol, side: 'sell', qtyText, note: reason });
    } catch (error) {
      log(`sell ${qtyText} ${position.symbol} refused: ${error.message}`);
    }
  }
}

// ------------------------------------------------------------------
// One strategy tick
// ------------------------------------------------------------------

async function tick(ctx) {
  const { venue, deribit, state, statePath, dryRun } = ctx;
  const nowMs = Date.now();
  const account = await venue.account();
  const equity = num(account.equity);
  if (!(equity > 0)) throw new Error('account equity missing or non-positive');
  const positions = await venue.positions();

  if (state.startEquity == null) state.startEquity = equity;
  const today = new Date(nowMs).toISOString().slice(0, 10);
  if (state.dayKey !== today) {
    state.dayKey = today;
    state.dayStartEquity = equity;
  }
  saveState(statePath, state);

  const held = [...positions.values()].filter((p) => p.qty > 0);
  log(
    `equity=${equity.toFixed(2)} start=${state.startEquity.toFixed(2)} dayStart=${state.dayStartEquity.toFixed(2)} ` +
      `positions=${held.map((p) => `${p.symbol}x${p.qtyText}`).join(',') || 'none'} halted=${state.halted}`,
  );

  if (nowMs >= DEADLINE_MS) {
    if (!state.finalLogged) {
      log(`deadline passed; final equity=${equity.toFixed(2)} open=${held.length}; stopping trading`);
      state.finalLogged = true;
      saveState(statePath, state);
    }
    return 'done';
  }

  // Hard halts first: cash at par beats a negative MPPM.
  const dayPnlFrac = (equity - state.dayStartEquity) / state.dayStartEquity;
  const cumPnlFrac = (equity - state.startEquity) / state.startEquity;
  if (!state.halted && (dayPnlFrac <= DAILY_HALT_FRAC || cumPnlFrac <= CUMULATIVE_HALT_FRAC)) {
    state.halted = true;
    state.haltReason =
      dayPnlFrac <= DAILY_HALT_FRAC
        ? `daily ${(dayPnlFrac * 100).toFixed(3)}%`
        : `cumulative ${(cumPnlFrac * 100).toFixed(3)}%`;
    saveState(statePath, state);
    log(`HALT triggered (${state.haltReason}); flattening to cash and staying there`);
  }
  if (state.halted) {
    await flattenStep(ctx, positions, `halt flatten: ${state.haltReason}`, false);
    return 'continue';
  }

  if (nowMs >= ENDGAME_MS) {
    const phase = nowMs >= FLAT_BY_MS ? 'final endgame' : 'endgame';
    if (held.length) await flattenStep(ctx, positions, phase, true);
    else log('endgame: book already flat');
    return 'continue';
  }

  // Resolve (once) and quote both Deribit legs.
  const legs = [];
  for (const leg of LEGS) {
    let spot = await deribit.indexPrice(leg.indexName).catch(() => null);
    let pick = null;
    if (state.chosen[leg.key]) {
      const quote = await deribit.ticker(state.chosen[leg.key]);
      spot = spot ?? quote.underlying;
      pick = { symbol: state.chosen[leg.key], quote, strike: null, ratio: null };
    } else {
      if (!(spot > 0)) throw new Error(`no index price for ${leg.indexName}`);
      pick = await chooseContract(deribit, leg, spot);
      const listed = await venue.optionSymbols(leg.underlying);
      if (listed && listed.size && !listed.has(pick.symbol)) {
        log(`note: ${pick.symbol} not in first instrument page for ${leg.underlying} (paged list; proceeding)`);
      } else if (listed?.has(pick.symbol)) {
        log(`verified ${pick.symbol} listed on predicted.gg under ${leg.underlying}`);
      }
      if (!dryRun) {
        state.chosen[leg.key] = pick.symbol;
        saveState(statePath, state);
      }
    }
    legs.push({ leg, spot, ...pick });
    const q = pick.quote;
    log(
      `${leg.key} ${pick.symbol} spot=${spot?.toFixed(2)} bid=${q.bid} ask=${q.ask} mark=${q.mark} ` +
        `spread=${q.spreadFrac != null ? (q.spreadFrac * 100).toFixed(2) + '%' : 'n/a'} ` +
        `delta=${q.delta ?? 'n/a'} theta=${q.theta ?? 'n/a'}`,
    );
  }

  // Premium-cap sizing: shrink tranche counts (never below one per leg
  // while that fits) until the full plan's premium fits under the cap.
  if (!state.plannedTranches) {
    const planned = Object.fromEntries(LEGS.map((leg) => [leg.key, leg.tranches]));
    const premiumOf = () =>
      legs.reduce((sum, { leg, quote }) => sum + (quote.ask ?? 0) * leg.step * planned[leg.key], 0);
    while (premiumOf() > equity * PREMIUM_CAP_FRAC) {
      const reducible = LEGS.filter((leg) => planned[leg.key] > 1);
      if (!reducible.length) break;
      const biggest = reducible.sort(
        (a, b) =>
          legs.find((l) => l.leg.key === b.key).quote.ask * b.step -
          legs.find((l) => l.leg.key === a.key).quote.ask * a.step,
      )[0];
      planned[biggest.key] -= 1;
    }
    state.plannedTranches = planned;
    if (!dryRun) saveState(statePath, state);
    log(
      `plan: ${LEGS.map((leg) => `${leg.key} ${planned[leg.key]}x${leg.stepText}`).join(' + ')} ` +
        `premium estimate $${premiumOf().toFixed(2)} vs cap $${(equity * PREMIUM_CAP_FRAC).toFixed(2)}`,
    );
    if (premiumOf() > equity * PREMIUM_CAP_FRAC) {
      log('even minimum tranches exceed the premium cap; not entering');
      return 'continue';
    }
  }

  // Tranche entries, reconciled against live positions so a restart or
  // a manual fill can never push the book past its targets.
  for (const { leg, symbol, quote } of legs) {
    const ledger = state.tranches[leg.key] ?? { count: 0, lastAtMs: 0 };
    const heldQty = positions.get(symbol)?.qty ?? 0;
    const heldTranches = Math.round(heldQty / leg.step);
    const done = Math.max(ledger.count, heldTranches);
    const planned = state.plannedTranches[leg.key];
    if (done >= planned) {
      log(`${leg.key}: target reached (${done}/${planned} tranches, held ${heldQty})`);
      continue;
    }
    if (nowMs - (ledger.lastAtMs || 0) < TRANCHE_GAP_MS && ledger.count > 0) {
      const waitMin = Math.ceil((TRANCHE_GAP_MS - (nowMs - ledger.lastAtMs)) / 60000);
      log(`${leg.key}: next tranche in ~${waitMin} min (${done}/${planned} done)`);
      continue;
    }
    if (quote.spreadFrac != null && quote.spreadFrac > MAX_SPREAD_FRAC) {
      log(`${leg.key}: spread ${(quote.spreadFrac * 100).toFixed(2)}% too wide this tick; waiting`);
      continue;
    }
    try {
      await ctx.trader.order({
        symbol,
        side: 'buy',
        qtyText: leg.stepText,
        note: `${leg.key} tranche ${done + 1}/${planned} ask~${quote.ask}`,
      });
      if (!dryRun) {
        state.tranches[leg.key] = { count: done + 1, lastAtMs: nowMs };
        saveState(statePath, state);
      } else {
        log(`DRY_RUN plan: ${leg.key} would then wait 45 min before tranche ${done + 2}`);
      }
    } catch (error) {
      log(`${leg.key} buy refused: ${error.message}`);
    }
  }

  await maybeBuyUsCall(ctx, positions);
  return 'continue';
}

// ------------------------------------------------------------------
// Main loop
// ------------------------------------------------------------------

async function main() {
  const apiBase =
    process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = need('CT_API_KEY');
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');
  const statePath = process.env.BOT_STATE?.trim() || './theta-guard-state.json';
  const pollSec = Math.max(30, num(process.env.POLL_SEC ?? process.env.POLL_INTERVAL_SEC) ?? 300);
  const dryRun = process.env.DRY_RUN === '1';

  const state = loadState(statePath);
  // Seed the sequence above anything time-like a previous life may have
  // used, while keeping persisted monotonicity the primary guarantee.
  if (!state.seq) state.seq = Math.floor(Date.now() / 1000) % 100000;

  const venue = new Venue(apiBase, apiKey);
  const deribit = new Deribit(process.env.DERIBIT_API_URL?.trim() || 'https://www.deribit.com/api/v2/public');
  const trader = new Trader(venue, commit8, state, statePath, dryRun);
  const ctx = { venue, deribit, trader, state, statePath, dryRun };

  log(
    `Theta Guard starting commit8=${commit8} poll=${pollSec}s dryRun=${dryRun} state=${statePath} seq=${state.seq}`,
  );
  for (;;) {
    let outcome = 'continue';
    try {
      outcome = await tick(ctx);
    } catch (error) {
      log(`tick error: ${error.message}`);
    }
    if (dryRun || outcome === 'done') break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollSec * 1000));
  }
  log('Theta Guard exiting cleanly');
}

main().catch((error) => {
  console.error(`fatal: ${error.message}`);
  process.exit(1);
});
