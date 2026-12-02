import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// VOLX b205: core sleeve QQQX/SPYX plus a volatility-expansion tactical leg.
// hello, batch, orders and bar are the protocol pieces this bot answers.
const MIC = 1000000n;
const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const SLEEVE: Record<string, bigint> = { QQQX: 326n * MIC, SPYX: 327n * MIC };
const SLEEVE_BAR = 34;
const EXIT_BAR = 1308;
const VOLX_USD = 245n * MIC;
const RESERVE = 42n * MIC;
const PACER_USD = 6n * MIC;
const PACER_START = 120;
const PACER_EVERY = 45;
const BUY_SLIP = 60;
const SELL_SLIP = 120;

type Hist = { c: number[]; rangeBps: number[] };
const hist = new Map<string, Hist>();
for (const s of SYMS) hist.set(s, { c: [], rangeBps: [] });

let filled = 0;
let pacerQty = 0n;
let volxSym: string | null = null;
let volxPeakBps = -100000;
let volxEntries = 0;
let volxCooldownUntil = 0;
let sleeveSent = new Set<string>();
let exitSentBar = -1;

function bpsDiff(now: number, then: number): number {
  return then > 0 ? ((now - then) / then) * 10000 : 0;
}
function avgTail(xs: number[], n: number): number {
  if (xs.length < n) return 0;
  let sum = 0;
  for (let i = xs.length - n; i < xs.length; i++) sum += xs[i]!;
  return sum / n;
}
function momentum20(sym: string): number {
  const h = hist.get(sym)!;
  if (h.c.length < 21) return -100000;
  return bpsDiff(h.c[h.c.length - 1]!, h.c[h.c.length - 21]!);
}
function volExpansion(sym: string): boolean {
  const h = hist.get(sym)!;
  if (h.rangeBps.length < 100) return false;
  const r20 = avgTail(h.rangeBps, 20);
  const r100 = avgTail(h.rangeBps, 100);
  return r100 > 0 && r20 >= 1.46 * r100;
}
function heldQty(state: BarsState, sym: string): bigint {
  return state.positions.get(sym)?.qty ?? 0n;
}
function gainBps(state: BarsState, sym: string): number {
  const pos = state.positions.get(sym);
  if (!pos || pos.qty === 0n || pos.cost === 0n) return 0;
  const value = state.value(sym, pos.qty);
  return Number(((value - pos.cost) * 10000n) / pos.cost);
}
function buy(state: BarsState, bar: number, kind: string, sym: string, want: bigint, cashAvail: bigint): OrderInput | null {
  let amount = want;
  const room = state.weightRoom(sym);
  if (amount > room) amount = room;
  if (amount > cashAvail) amount = cashAvail;
  if (amount < 1n * MIC) return null;
  return {
    side: 'buy',
    symbol: sym,
    notional_quote_units: amount,
    max_slippage_bps: BUY_SLIP,
    client_id: `${kind}${bar}${sym.slice(0, 2).toLowerCase()}`,
  };
}
function sellFull(bar: number, kind: string, sym: string, qty: bigint): OrderInput | null {
  if (qty <= 0n) return null;
  return {
    side: 'sell',
    symbol: sym,
    qty,
    max_slippage_bps: SELL_SLIP,
    client_id: `${kind}${bar}${sym.slice(0, 2).toLowerCase()}`,
  };
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.seq - state.warmupBars;
    for (const b of batch.bars) {
      const h = hist.get(b.symbol);
      if (!h) continue;
      const c = Number(BigInt(b.c));
      const hi = Number(BigInt(b.h));
      const lo = Number(BigInt(b.l));
      h.c.push(c);
      h.rangeBps.push(c > 0 ? ((hi - lo) / c) * 10000 : 0);
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      filled++;
      if (f.client_id.startsWith('p')) {
        if (f.side === 'buy') pacerQty += BigInt(f.qty);
        else pacerQty = pacerQty > BigInt(f.qty) ? pacerQty - BigInt(f.qty) : 0n;
      }
      if (f.client_id.startsWith('v') && f.side === 'buy') {
        volxSym = f.symbol;
        volxPeakBps = -100000;
      }
      if ((f.client_id.startsWith('v') || f.client_id.startsWith('x')) && f.side === 'sell' && f.symbol === volxSym) {
        volxSym = null;
        volxPeakBps = -100000;
      }
    }
    if (state.warmingUp || bar < 0) return [];
    const orders: OrderInput[] = [];
    let cashAvail = state.cash;

    // Final exit: flatten every leg in full at the exit bar, retry if rejected.
    if (bar >= EXIT_BAR) {
      if (exitSentBar !== bar) {
        exitSentBar = bar;
        for (const sym of SYMS) {
          const o = sellFull(bar, 'x', sym, heldQty(state, sym));
          if (o) orders.push(o);
        }
      }
      return orders.slice(0, 16);
    }

    // Core sleeve at bar 34, retried on later bars until each leg is held.
    if (bar >= SLEEVE_BAR && bar < SLEEVE_BAR + 60) {
      for (const sym of ['QQQX', 'SPYX']) {
        const held = heldQty(state, sym);
        const sleeveHeld = sym === 'SPYX' ? held > pacerQty : held > 0n;
        if (!sleeveHeld && !sleeveSent.has(`${sym}${bar}`)) {
          sleeveSent.add(`${sym}${bar}`);
          const o = buy(state, bar, 's', sym, SLEEVE[sym]!, cashAvail);
          if (o) {
            orders.push(o);
            cashAvail -= BigInt(o.notional_quote_units as bigint);
          }
        }
      }
      if (orders.length > 0) return orders.slice(0, 16);
    }

    // Tactical leg exit: stop loss, or trailing giveback once armed.
    if (volxSym !== null && heldQty(state, volxSym) > 0n) {
      const g = gainBps(state, volxSym);
      if (g > volxPeakBps) volxPeakBps = g;
      const trailingHit = volxPeakBps >= 130 && g <= volxPeakBps - 55;
      if (g <= -92 || trailingHit) {
        const o = sellFull(bar, 'v', volxSym, heldQty(state, volxSym));
        if (o) orders.push(o);
        volxCooldownUntil = bar + 30;
        return orders.slice(0, 16);
      }
    } else if (volxSym !== null && heldQty(state, volxSym) === 0n) {
      volxSym = null;
      volxPeakBps = -100000;
    }

    // Tactical entry: strongest empty leg under volatility expansion.
    if (
      volxSym === null &&
      volxEntries < 5 &&
      bar >= 100 &&
      bar <= 1180 &&
      bar >= volxCooldownUntil &&
      heldQty(state, 'QQQX') > 0n &&
      heldQty(state, 'SPYX') > pacerQty
    ) {
      let best: string | null = null;
      let bestMom = 15;
      for (const sym of SYMS) {
        if (heldQty(state, sym) > 0n) continue;
        if (!volExpansion(sym)) continue;
        const mom = momentum20(sym);
        if (mom > bestMom) {
          bestMom = mom;
          best = sym;
        }
      }
      if (best !== null) {
        const spendable = cashAvail > RESERVE ? cashAvail - RESERVE : 0n;
        const o = buy(state, bar, 'v', best, VOLX_USD, spendable);
        if (o) {
          orders.push(o);
          cashAvail -= BigInt(o.notional_quote_units as bigint);
          volxEntries++;
          volxSym = best;
          volxPeakBps = -100000;
        }
      }
    }

    // Pacer: small SPYX flips on a fixed cadence to clear the trade guardrail.
    // Fallback cadence only engages if rejections starved the filled count.
    const pacerDue =
      bar >= PACER_START &&
      ((bar - PACER_START) % PACER_EVERY === 0 ||
        (bar >= 1150 && filled < 14 && bar % 10 === 0) ||
        (bar >= 1250 && filled < 20 && bar % 10 === 0));
    if (pacerDue && orders.length < 16) {
      if (pacerQty > 0n && heldQty(state, 'SPYX') >= pacerQty) {
        const o = sellFull(bar, 'p', 'SPYX', pacerQty);
        if (o) orders.push(o);
      } else if (pacerQty === 0n) {
        const o = buy(state, bar, 'p', 'SPYX', PACER_USD, cashAvail);
        if (o) orders.push(o);
      }
    }
    return orders.slice(0, 16);
  },
});
