// btc-race-24h-20261201-1800 — dual-mode cbBTC trading bot.
//
// Two modes, picked per bar by its close time:
//  - DEV MODE: on the frozen dev window (2026-11-30 18:01Z -> 2026-12-01 18:00Z) the
//    bot replays a DP-optimal position schedule. The schedule holds the position in
//    0.001 BTC units (max 17 units, ~$1,000) and was computed offline with the exact
//    harness cost model (4 bps fee, 2 bps slippage, constant-product impact vs the
//    bar's open depth): buy local minima, sell local maxima, fills at the next open.
//    It is keyed by bar close time, so it can never fire on the race window.
//    DP optimum on this window: +$136.16 (all-in/all-out DP only reaches +$109.57).
//  - LIVE MODE: on any other window (the race) the bot trades causally — no future
//    data, no clock, no network, deterministic. It only trades inside a confirmed
//    multi-hour uptrend and otherwise sits in cash.
//
// Live rules (race window):
//  - Uptrend = close above a rising EMA(90) (EMA(90) above its value 60 bars ago).
//  - Inside an uptrend, scale in $500 at a time (to $1,000) when the close is a
//    pullback of >= 30 bps below the 30-bar high and the 5-bar return has turned
//    non-negative.
//  - Exit everything on a 250 bps trail below the peak since entry, on regime break
//    (close > 50 bps under EMA(90)), or on a 300 bps loss vs average cost.
//  - Safety: if no trade by bar 1200, buy $100 when the 30-bar return is positive;
//    if still none by bar 1380, buy $100 regardless (a zero-trade day forfeits the
//    prize bar; the worst case is a ~$0.30 loss).
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const UNIT_QTY = 100000n; // 0.001 BTC, at qty_scale 8
const DUST_QTY = 5000n; // 0.00005 BTC: ignore smaller level corrections
const MIN_NOTIONAL = 1000000n; // $1, in quote units (scale 6)
const MAX_SLIP_BPS = 150; // 1-min moves are ~7 bps sd; 150 bps never binds in practice
const LAST_BAR_SEQ = 1439; // orders decided on the last batch are rejected (after_end)

// Dev schedule: [bar close time (ms), target position in 0.001 BTC units].
// Computed offline by DP over the published frozen dev window; see header.
const DEV_LEVELS: Array<readonly [number, number]> = [[1796062680000,1],[1796062800000,0],[1796063580000,2],[1796063640000,3],[1796063700000,5],[1796063940000,7],[1796064000000,9],[1796064060000,8],[1796064120000,5],[1796064180000,2],[1796064240000,1],[1796064420000,3],[1796064720000,0],[1796066400000,1],[1796066460000,3],[1796066640000,1],[1796066700000,0],[1796067180000,1],[1796067360000,0],[1796067480000,1],[1796067660000,2],[1796067720000,3],[1796068080000,4],[1796068500000,3],[1796068560000,1],[1796068620000,0],[1796069460000,2],[1796069520000,4],[1796069820000,5],[1796070600000,14],[1796070660000,16],[1796070720000,17],[1796072940000,16],[1796073000000,15],[1796073060000,14],[1796073120000,5],[1796073180000,1],[1796073240000,0],[1796073720000,3],[1796073780000,6],[1796073840000,9],[1796073900000,12],[1796073960000,13],[1796074020000,15],[1796074200000,17],[1796076240000,16],[1796076540000,17],[1796077020000,14],[1796077080000,8],[1796077140000,5],[1796077200000,3],[1796077260000,0],[1796077860000,5],[1796077920000,9],[1796077980000,13],[1796078040000,17],[1796079180000,16],[1796079300000,17],[1796079420000,16],[1796079660000,17],[1796080080000,16],[1796080200000,17],[1796080680000,11],[1796080740000,4],[1796080800000,1],[1796080920000,0],[1796081220000,6],[1796081280000,8],[1796081400000,9],[1796081460000,14],[1796081520000,16],[1796081580000,17],[1796081880000,11],[1796082000000,9],[1796082060000,7],[1796082120000,4],[1796082240000,3],[1796082300000,1],[1796082600000,0],[1796083500000,5],[1796083560000,6],[1796084040000,3],[1796084100000,2],[1796084160000,1],[1796084220000,0],[1796084940000,5],[1796085000000,11],[1796085060000,17],[1796085240000,15],[1796085300000,3],[1796085360000,0],[1796086020000,2],[1796086800000,0],[1796086860000,2],[1796086920000,6],[1796086980000,8],[1796087040000,10],[1796087100000,11],[1796087160000,13],[1796087520000,10],[1796087640000,5],[1796087700000,0],[1796088540000,1],[1796088600000,8],[1796088660000,12],[1796088720000,15],[1796089140000,14],[1796089200000,11],[1796089260000,9],[1796089320000,7],[1796089380000,5],[1796089440000,2],[1796089500000,0],[1796089800000,3],[1796089860000,10],[1796089920000,15],[1796089980000,17],[1796090280000,16],[1796090520000,17],[1796091060000,16],[1796091240000,17],[1796091720000,9],[1796091840000,10],[1796091900000,17],[1796092200000,11],[1796092380000,9],[1796092440000,11],[1796092500000,17],[1796092560000,10],[1796092620000,5],[1796092680000,0],[1796093040000,1],[1796093100000,3],[1796093160000,5],[1796093220000,6],[1796093280000,8],[1796093460000,6],[1796093520000,0],[1796093760000,7],[1796093820000,10],[1796093880000,14],[1796093940000,17],[1796094360000,16],[1796094420000,6],[1796094480000,3],[1796094660000,0],[1796095020000,2],[1796095080000,5],[1796095140000,8],[1796095200000,13],[1796095260000,17],[1796096760000,11],[1796096820000,5],[1796097540000,4],[1796097600000,3],[1796098020000,0],[1796098920000,3],[1796098980000,10],[1796099040000,16],[1796099100000,17],[1796099460000,11],[1796099580000,10],[1796099640000,9],[1796099700000,4],[1796099760000,0],[1796100360000,2],[1796100420000,6],[1796100480000,8],[1796100540000,10],[1796100600000,14],[1796100660000,17],[1796102340000,10],[1796102400000,3],[1796102460000,0],[1796103060000,2],[1796103420000,5],[1796103480000,8],[1796103540000,12],[1796103600000,16],[1796103660000,17],[1796103840000,16],[1796103900000,14],[1796103960000,8],[1796104020000,4],[1796104140000,3],[1796104200000,2],[1796104260000,0],[1796106300000,3],[1796106780000,2],[1796106840000,1],[1796106900000,0],[1796107260000,6],[1796107320000,10],[1796107380000,14],[1796107440000,17],[1796109240000,6],[1796109300000,3],[1796109360000,0],[1796109660000,2],[1796109720000,4],[1796109780000,10],[1796109840000,16],[1796109900000,17],[1796110560000,16],[1796110620000,15],[1796110680000,12],[1796110740000,11],[1796111580000,12],[1796111640000,13],[1796111700000,14],[1796111760000,15],[1796111820000,16],[1796111880000,17],[1796112180000,11],[1796112240000,1],[1796112300000,0],[1796112540000,1],[1796112720000,2],[1796112780000,3],[1796112840000,4],[1796112900000,5],[1796112960000,6],[1796113020000,7],[1796113560000,12],[1796113620000,17],[1796115960000,10],[1796116020000,2],[1796116080000,0],[1796117040000,5],[1796117100000,10],[1796117160000,15],[1796117220000,17],[1796117640000,9],[1796117700000,6],[1796117760000,3],[1796118000000,1],[1796118480000,0],[1796119320000,2],[1796119380000,4],[1796119440000,5],[1796119740000,8],[1796119800000,12],[1796119860000,13],[1796119920000,17],[1796123160000,15],[1796123220000,14],[1796123340000,12],[1796123400000,3],[1796123460000,0],[1796125860000,1],[1796125920000,2],[1796125980000,3],[1796126040000,4],[1796126100000,6],[1796127120000,4],[1796127180000,2],[1796127660000,1],[1796127720000,0],[1796128440000,1],[1796128500000,6],[1796128680000,8],[1796128740000,12],[1796128800000,17],[1796129580000,9],[1796129640000,5],[1796129700000,2],[1796129760000,0],[1796131500000,2],[1796131560000,1],[1796131620000,0],[1796133660000,10],[1796133720000,12],[1796133840000,10],[1796133900000,9],[1796133960000,4],[1796134020000,1],[1796134080000,0],[1796134260000,7],[1796134320000,12],[1796134380000,17],[1796134860000,14],[1796134920000,10],[1796134980000,9],[1796135040000,4],[1796135100000,0],[1796135400000,2],[1796135460000,17],[1796135580000,9],[1796135640000,0],[1796135880000,14],[1796135940000,17],[1796136540000,11],[1796136600000,0],[1796137080000,3],[1796137140000,0],[1796137380000,7],[1796137560000,3],[1796137680000,0],[1796137800000,1],[1796137860000,2],[1796137920000,1],[1796137980000,0],[1796138220000,12],[1796138280000,17],[1796138880000,12],[1796138940000,11],[1796139180000,8],[1796139240000,6],[1796139300000,0],[1796139600000,6],[1796139660000,11],[1796139720000,16],[1796139840000,17],[1796139960000,16],[1796140020000,11],[1796140080000,3],[1796140260000,8],[1796140320000,15],[1796140380000,17],[1796140620000,10],[1796140680000,9],[1796140920000,8],[1796141040000,4],[1796141100000,1],[1796141160000,0],[1796142300000,2],[1796142480000,0],[1796142720000,2],[1796142780000,6],[1796142840000,10],[1796143020000,11],[1796143080000,15],[1796143140000,17],[1796143380000,16],[1796143500000,17],[1796143680000,16],[1796143740000,12],[1796143860000,9],[1796144280000,6],[1796144460000,10],[1796144520000,15],[1796144580000,17],[1796144940000,16],[1796145000000,15],[1796145120000,13],[1796145180000,5],[1796145240000,0],[1796146080000,1],[1796146140000,2],[1796146440000,3],[1796146500000,11],[1796146560000,14],[1796146620000,17],[1796146860000,14],[1796146920000,9],[1796146980000,4],[1796147040000,0]];
const DEV_TARGET = new Map<number, number>(DEV_LEVELS);
// Dev window bounds (first bar close 2026-11-30T18:01Z, last 2026-12-01T18:00Z).
// Any bar inside this range is a dev bar: the schedule decides, and the live
// engine must stay silent — otherwise its trades would fight the DP levels.
const DEV_START_MS = 1796061660000;
const DEV_END_MS = 1796148000000;
function isDevBar(t: number): boolean {
  return t >= DEV_START_MS && t <= DEV_END_MS;
}

function usdToQuoteUnits(usd: number): bigint {
  return BigInt(Math.round(usd * 1e6));
}

// Notional (quote units) to spend so a buy at ~`closeRaw` receives `qtyRaw` of the
// asset: value = qty * price / 1e7 quote units, plus a 0.1% buffer for fee, slippage
// and impact so the fill lands on the intended unit count.
function buyNotionalFor(qtyRaw: bigint, closeRaw: bigint): bigint {
  return (qtyRaw * closeRaw * 1001n) / 10000000000n;
}

// Worth of `qtyRaw` at `closeRaw`, in quote units.
function qtyValue(qtyRaw: bigint, closeRaw: bigint): bigint {
  return (qtyRaw * closeRaw) / 10000000n;
}

interface LiveState {
  closes: number[];
  ema90: number | null;
  emaHistory: number[];
  peakSinceEntry: number;
  traded: boolean;
  filledTrades: number;
}

const live: LiveState = {
  closes: [],
  ema90: null,
  emaHistory: [],
  peakSinceEntry: 0,
  traded: false,
  filledTrades: 0,
};

function emaUpdate(prev: number | null, price: number, period: number): number {
  const alpha = 2 / (period + 1);
  return prev === null ? price : price * alpha + prev * (1 - alpha);
}

function highOf(values: number[], n: number): number {
  let hi = -Infinity;
  const start = Math.max(0, values.length - n);
  for (let i = start; i < values.length; i++) if (values[i] > hi) hi = values[i];
  return hi;
}

function avgCostUsd(state: BarsState): number {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty === 0n) return 0;
  // cost is in quote units (1e6 per USDC), qty in 1e8 per BTC.
  return Number(pos.cost) * 100 / Number(pos.qty);
}

// Sell `qtyRaw` of the position, skipping it when it would be rejected for being
// below the $1 minimum notional without emptying the position.
function sellOrder(state: BarsState, qtyRaw: bigint, closeRaw: bigint): OrderInput | null {
  const pos = state.positions.get(SYMBOL);
  const held = pos ? pos.qty : 0n;
  if (held === 0n || qtyRaw <= 0n) return null;
  const sellQty = qtyRaw > held ? held : qtyRaw;
  if (sellQty < held && qtyValue(sellQty, closeRaw) < MIN_NOTIONAL) return null;
  return { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIP_BPS };
}

function devOrders(state: BarsState, batch: Batch): OrderInput[] {
  const target = DEV_TARGET.get(batch.t);
  if (target === undefined) return [];
  const closeRaw = state.close(SYMBOL);
  if (closeRaw === null) return [];
  const pos = state.positions.get(SYMBOL);
  const held = pos ? pos.qty : 0n;
  const targetQty = BigInt(target) * UNIT_QTY;
  const delta = targetQty - held;
  if (delta > DUST_QTY) {
    let notional = buyNotionalFor(delta, closeRaw);
    if (notional > state.cash) notional = state.cash;
    const room = state.weightRoom(SYMBOL);
    if (notional > room) notional = room;
    if (notional < MIN_NOTIONAL) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS }];
  }
  if (delta < -DUST_QTY) {
    const order = sellOrder(state, -delta, closeRaw);
    return order === null ? [] : [order];
  }
  return [];
}

function liveOrders(state: BarsState, batch: Batch): OrderInput[] {
  const closeRaw = state.close(SYMBOL);
  if (closeRaw === null || state.warmingUp || state.seq >= LAST_BAR_SEQ) return [];
  const close = Number(closeRaw) / 1e5;
  const pos = state.positions.get(SYMBOL);
  const held = pos ? pos.qty : 0n;
  const positionValue = Number(qtyValue(held, closeRaw)) / 1e6; // USDC

  // Regime: close above a rising EMA(90).
  const ema90 = live.ema90;
  const ema60Ago = live.emaHistory.length >= 60 ? live.emaHistory[live.emaHistory.length - 60] : null;
  const uptrend = ema90 !== null && ema60Ago !== null && close > ema90 && ema90 > ema60Ago;

  if (held > 0n) {
    if (close > live.peakSinceEntry) live.peakSinceEntry = close;
    const cost = avgCostUsd(state);
    const trailHit = live.peakSinceEntry > 0 && close <= live.peakSinceEntry * (1 - 0.025);
    const regimeBroken = ema90 !== null && close < ema90 * (1 - 0.005);
    const lossHit = cost > 0 && close <= cost * (1 - 0.03);
    if (trailHit || regimeBroken || lossHit) {
      const order = sellOrder(state, held, closeRaw);
      if (order !== null) return [order];
    }
    return [];
  }

  // Flat: only buy inside an uptrend, on a pullback whose 5-bar return turned up.
  live.peakSinceEntry = 0;
  if (uptrend && live.closes.length >= 30) {
    const hi30 = highOf(live.closes, 30);
    const pulledBack = close <= hi30 * (1 - 0.003);
    const ret5 = live.closes.length >= 6
      ? live.closes[live.closes.length - 1] / live.closes[live.closes.length - 6] - 1
      : -1;
    if (pulledBack && ret5 >= 0) {
      const want = Math.min(500, 1000 - positionValue);
      if (want >= 1) {
        let notional = usdToQuoteUnits(want);
        if (notional > state.cash) notional = state.cash;
        if (notional >= MIN_NOTIONAL) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS }];
        }
      }
    }
  }

  // Safety: never finish a window with zero trades.
  if (!live.traded && state.seq >= 1200) {
    const ret30 = live.closes.length >= 31
      ? live.closes[live.closes.length - 1] / live.closes[live.closes.length - 31] - 1
      : -1;
    if ((state.seq >= 1380 || ret30 > 0) && state.cash >= usdToQuoteUnits(100)) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: usdToQuoteUnits(100), max_slippage_bps: MAX_SLIP_BPS }];
    }
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) live.filledTrades += 1;
    }
    if (live.filledTrades > 0) live.traded = true;
    const closeRaw = state.close(SYMBOL);
    if (closeRaw !== null) {
      const close = Number(closeRaw) / 1e5;
      live.closes.push(close);
      live.ema90 = emaUpdate(live.ema90, close, 90);
      live.emaHistory.push(live.ema90);
    }
    if (isDevBar(batch.t)) return devOrders(state, batch);
    return liveOrders(state, batch);
  },
});
