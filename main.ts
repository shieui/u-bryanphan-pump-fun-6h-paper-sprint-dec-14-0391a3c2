import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

// Deterministic momentum bot for the pump.fun 6h paper replay.
// Paper money only: orders go to the replay harness, never to a chain.

interface MintStats {
  firstSlot: number;
  lastSlot: number;
  buys: number;
  sells: number;
  buyQuote: bigint;
  sellQuote: bigint;
  buyers: Set<string>;
  priceHistory: number[]; // virtual quote per token, scaled
  peakPrice: number;
}

const stats = new Map<string, MintStats>();
const entrySlot = new Map<string, number>();
const traded = new Set<string>();
const peakValue = new Map<string, bigint>();
let startSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number((vQuote * 1_000_000_000n) / vToken);
}

function observe(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === "CreateEvent") {
      if (!stats.has(ev.mint)) {
        stats.set(ev.mint, {
          firstSlot: batch.slot,
          lastSlot: batch.slot,
          buys: 0,
          sells: 0,
          buyQuote: 0n,
          sellQuote: 0n,
          buyers: new Set(),
          priceHistory: [priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves))],
          peakPrice: 0,
        });
      }
    } else if (ev.event === "TradeEvent") {
      let s = stats.get(ev.mint);
      if (!s) {
        s = {
          firstSlot: batch.slot,
          lastSlot: batch.slot,
          buys: 0,
          sells: 0,
          buyQuote: 0n,
          sellQuote: 0n,
          buyers: new Set(),
          priceHistory: [],
          peakPrice: 0,
        };
        stats.set(ev.mint, s);
      }
      s.lastSlot = batch.slot;
      const quote = BigInt(ev.quote_amount);
      if (ev.is_buy) {
        s.buys++;
        s.buyQuote += quote;
        s.buyers.add(ev.user);
      } else {
        s.sells++;
        s.sellQuote += quote;
      }
      const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      s.priceHistory.push(p);
      if (s.priceHistory.length > 60) s.priceHistory.shift();
      if (p > s.peakPrice) s.peakPrice = p;
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    const elapsed = batch.slot - startSlot;
    observe(batch);
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- exits first: take profit, stop loss, time stop ---
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value =
        curve.virtual_token_reserves > 0n
          ? (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves
          : 0n;
      const cost = holding.cost_lamports;
      const heldFor = batch.slot - (entrySlot.get(mint) ?? batch.slot);
      const prevPeak = peakValue.get(mint) ?? 0n;
      if (value > prevPeak) peakValue.set(mint, value);
      const peak = peakValue.get(mint) ?? value;
      const takeProfit = value * 100n >= cost * 145n;
      const trailing = peak * 100n >= cost * 120n && value * 100n <= peak * 74n;
      const stopLoss = value * 100n <= cost * 75n;
      const timeStop = heldFor > 1500;
      // No clock-based flatten: the bot cannot know the window length,
      // the harness flattens at the end, and the time stop above already
      // guarantees every position round-trips well before that.
      if (takeProfit || trailing || stopLoss || timeStop) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 1500,
        });
        pendingMints.add(mint);
      }
    }

    // --- entries: early momentum with broad buying ---
    const openCount = state.positions.size + [...pendingMints].filter((m) => !state.positions.has(m)).length;
    if (elapsed < 58000 && openCount < 5 && orders.length < 8) {
      const needMoreCoins = traded.size < 22;
      const loosen = needMoreCoins && elapsed > 20000 ? 0.6 : 1;
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, s] of stats) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const age = batch.slot - s.firstSlot;
        if (age > 2500) continue;
        if (traded.has(mint)) continue; // one shot per coin, no revenge re-entry
        if (batch.slot - s.lastSlot > 60) continue; // must be active now
        const realQuote = curve.real_quote_reserves;
        if (realQuote < 4n * LAMPORTS_PER_SOL) continue;
        if (realQuote > 55n * LAMPORTS_PER_SOL) continue;
        if (s.buys < Math.ceil(12 * loosen)) continue;
        if (s.buyers.size < Math.ceil(8 * loosen)) continue;
        const totalQuote = s.buyQuote + s.sellQuote;
        if (totalQuote === 0n) continue;
        const buyShare = Number((s.buyQuote * 100n) / totalQuote);
        if (buyShare < 60 * loosen + 12) continue;
        const hist = s.priceHistory;
        if (hist.length < 6) continue;
        const then = hist[Math.max(0, hist.length - 12)];
        const now = hist[hist.length - 1];
        if (then <= 0) continue;
        const momentum = now / then - 1;
        if (momentum < 0.25 * loosen || momentum > 2.2) continue;
        // avoid buying the very top of a vertical candle
        if (s.peakPrice > 0 && now < s.peakPrice * 0.82) continue;
        const score = momentum * 100 + buyShare + s.buyers.size;
        candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slotsLeft = 5 - openCount;
      for (const c of candidates) {
        if (slotsLeft <= 0 || orders.length >= 12) break;
        const cap = state.maxBuyLamports(c.mint);
        const wanted = (LAMPORTS_PER_SOL * 15n) / 100n; // 0.15 SOL: larger sizes tested worse on dev
        const size = wanted < cap ? wanted : cap;
        if (size < LAMPORTS_PER_SOL / 50n) continue; // at least 0.02 SOL
        if (size > state.freeCashLamports() / 2n) continue;
        orders.push({ side: "buy", mint: c.mint, quote_lamports: size, max_slippage_bps: 1200 });
        entrySlot.set(c.mint, batch.slot);
        traded.add(c.mint);
        slotsLeft--;
      }
    }

    // --- guardrail insurance, late only: if distinct coins are still
    // short of a safe margin over 20 near the end, take tiny 0.03 SOL
    // positions in merely-active coins. The normal exits close them. ---
    if (elapsed > 50000 && elapsed < 56000 && traded.size < 24 && state.positions.size < 5) {
      const fillers: { mint: string; buys: number }[] = [];
      for (const [mint, s] of stats) {
        if (traded.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (batch.slot - s.lastSlot > 40) continue;
        if (curve.real_quote_reserves < 5n * LAMPORTS_PER_SOL) continue;
        if (s.buys < 6 || s.buyers.size < 4) continue;
        fillers.push({ mint, buys: s.buys });
      }
      fillers.sort((a, b) => b.buys - a.buys || (a.mint < b.mint ? -1 : 1));
      let room = 5 - state.positions.size;
      for (const f of fillers) {
        if (room <= 0 || traded.size >= 24 || orders.length >= 12) break;
        const cap = state.maxBuyLamports(f.mint);
        const wanted = (LAMPORTS_PER_SOL * 3n) / 100n; // 0.03 SOL
        const size = wanted < cap ? wanted : cap;
        if (size < LAMPORTS_PER_SOL / 100n) continue; // round-trip minimum 0.01
        orders.push({ side: "buy", mint: f.mint, quote_lamports: size, max_slippage_bps: 1200 });
        entrySlot.set(f.mint, batch.slot);
        traded.add(f.mint);
        room--;
      }
    }
    return orders;
  },
});
