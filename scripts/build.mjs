// GitHub Actions 事前計算ビルド:
//   Yahoo Finance (NQ=F) 取得 → 4H リサンプル (NY 17:00 起点) → PineTS で
//   TimeCycleAnalyzer13.pine を 1H/4H/1D 実行 → dist/data.json + dist/index.html
//
// 失敗時は例外で終了コード非0になり、Actions のデプロイ自体が行われないため
// 前回公開済みサイトがそのまま残る（古いデータで上書きしない）。
//
// オフラインモード: OFFLINE_DATA_DIR=<dir> を指定すると、そのディレクトリの
// nq_60m.json / nq_1d.json（{openTime,open,high,low,close,volume} 配列）を読む。
import { PineTS } from 'pinets';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OFFLINE_DIR = process.env.OFFLINE_DATA_DIR || '';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const TRIM_BARS = 600; // data.json に載せる直近バー数（絶対インデックスは保持）

const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- Yahoo 取得（リトライ＋バックオフ、失敗は大きく落とす） ---
async function fetchJson(url, label) {
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      console.error(`[fetch] ${label} attempt ${attempt}/4 failed: ${e.message}`);
      if (attempt < 4) await sleep(attempt * 5000); // 5s, 10s, 15s
    }
  }
  throw new Error(`Yahoo fetch failed (${label}): ${lastErr.message}. ` +
    'ビルドを中止します（前回公開済みサイトはそのまま残ります）。');
}

function parseChart(j, label) {
  const r = j?.chart?.result?.[0];
  if (!r?.timestamp?.length) throw new Error(`Yahoo response has no bars (${label})`);
  const ts = r.timestamp, q = r.indicators.quote[0], out = [];
  for (let i = 0; i < ts.length; i++) {
    if (q.close[i] == null || q.open[i] == null) continue;
    out.push({ openTime: ts[i] * 1000, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume?.[i] ?? 0 });
  }
  return out.sort((a, b) => a.openTime - b.openTime);
}

async function yahoo60() {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent('NQ=F')}?range=730d&interval=60m`;
  return parseChart(await fetchJson(url, '60m'), '60m');
}

async function yahooDaily() {
  const start = Date.UTC(2000, 8, 1) / 1000;
  const end = Math.floor(Date.now() / 1000) + 86400;
  const CH = 2 * 365 * 86400;
  const map = new Map();
  for (let p = start; p < end; p += CH) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/NQ%3DF?period1=${p}&period2=${Math.min(p + CH, end)}&interval=1d`;
    const j = await fetchJson(url, `daily ${new Date(p * 1000).getUTCFullYear()}`);
    if (!j?.chart?.result?.[0]?.timestamp) continue;
    for (const b of parseChart(j, 'daily')) map.set(b.openTime, b);
    await sleep(500); // Yahoo への負荷・429 回避のため少し空ける
  }
  return [...map.values()].sort((a, b) => a.openTime - b.openTime);
}

function validate(candles, label, minBars, { checkFresh }) {
  if (candles.length < minBars) throw new Error(`${label}: bar count ${candles.length} < ${minBars}（取得異常の疑い）`);
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].openTime <= candles[i - 1].openTime) throw new Error(`${label}: timestamps not increasing at ${i}`);
  }
  const last = candles[candles.length - 1];
  if (!Number.isFinite(last.close)) throw new Error(`${label}: last close is not finite`);
  if (checkFresh) {
    const ageDays = (Date.now() - last.openTime) / 86400000;
    if (ageDays > 10) throw new Error(`${label}: last bar is ${ageDays.toFixed(1)} days old（古すぎるため中止）`);
  }
  console.log(`${label}: ${candles.length} bars, ${new Date(candles[0].openTime).toISOString()} .. ${new Date(last.openTime).toISOString()}, lastClose=${last.close}`);
}

// --- 4H リサンプル（NY 17:00 起点、既存 update_and_run_20261211.mjs と同一） ---
const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
function nyParts(ms) { const p = {}; for (const part of dtf.formatToParts(new Date(ms))) p[part.type] = part.value; return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second }; }
function nyOffsetMs(ms) { const p = nyParts(ms); return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000; }
function nyWallToUtcMs(y, mo, d, h, mi = 0) { const g = Date.UTC(y, mo - 1, d, h, mi, 0); return g - nyOffsetMs(g); }
function resample4hNY(candles) {
  const map = new Map();
  for (const c of candles) {
    const p = nyParts(c.openTime);
    let s;
    if (p.h >= 17) s = nyWallToUtcMs(p.y, p.mo, p.d, 17);
    else { const prev = new Date(Date.UTC(p.y, p.mo - 1, p.d - 1)); s = nyWallToUtcMs(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate(), 17); }
    const b = s + Math.floor((c.openTime - s) / (4 * 3600 * 1000)) * 4 * 3600 * 1000;
    const cur = map.get(b);
    if (!cur) map.set(b, { ...c, openTime: b });
    else { cur.high = Math.max(cur.high, c.high); cur.low = Math.min(cur.low, c.low); cur.close = c.close; cur.volume += c.volume; }
  }
  return [...map.values()].sort((a, b) => a.openTime - b.openTime);
}

// --- ピボット（チャートの三角マーカー＋直近ピボット表示用） ---
function pivots(candles, len) {
  const out = [];
  for (let i = len; i < candles.length - len; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= len; j++) {
      if (candles[i - j].high > candles[i].high || candles[i + j].high > candles[i].high) isH = false;
      if (candles[i - j].low < candles[i].low || candles[i + j].low < candles[i].low) isL = false;
    }
    if (isH) out.push({ idx: i, type: 'H', price: candles[i].high, time: candles[i].openTime });
    if (isL) out.push({ idx: i, type: 'L', price: candles[i].low, time: candles[i].openTime });
  }
  return out;
}

// --- PineTS 結果抽出（boxes/labels/tables の最終スナップショット） ---
function extract(plots) {
  const fv = k => { const s = plots[k]; if (!s || !s.data?.length) return []; return s.data[s.data.length - 1].value ?? []; };
  const tables = fv('__tables__').map(t => ({ position: t.position, cells: (t.cells ?? []).map(row => row.map(c => c && typeof c === 'object' ? (c.text ?? null) : c)) }));
  const boxes = fv('__boxes__').filter(b => !b._deleted).map(b => ({ text: b.text ?? '', left: b.left, right: b.right, top: b.top, bottom: b.bottom }));
  const labels = fv('__labels__').filter(l => !l._deleted).map(l => ({ x: l.x, text: l.text ?? '' }));
  return { tables, boxes, labels };
}

const BOX_STYLE = [
  { color: '#F23645' }, // L-L
  { color: '#2962FF' }, // H-H
  { color: '#00BCD4' }, // rise
  { color: '#FF9800' }, // fall
  { color: '#2962FF' }, // 50-70 from High (up)
  { color: '#F23645' }, // 50-70 from Low (down)
];
const TEXT_COLOR = { 'L-L': '#F23645', 'H-H': '#2962FF' };

async function main() {
  let h1, d1, mode;
  if (OFFLINE_DIR) {
    mode = `offline (${OFFLINE_DIR})`;
    const dir = resolve(ROOT, OFFLINE_DIR);
    h1 = JSON.parse(readFileSync(join(dir, 'nq_60m.json'), 'utf8'));
    d1 = JSON.parse(readFileSync(join(dir, 'nq_1d.json'), 'utf8'));
  } else {
    mode = 'live (Yahoo Finance)';
    h1 = await yahoo60();
    d1 = await yahooDaily();
  }
  console.log(`mode: ${mode}`);
  validate(h1, '1H', 1000, { checkFresh: !OFFLINE_DIR });
  validate(d1, '1D', 1000, { checkFresh: !OFFLINE_DIR });
  const h4 = resample4hNY(h1);
  validate(h4, '4H', 200, { checkFresh: false });

  // Pine ソースは公開リポジトリに置かない。GitHub Actions では Secret PINE_SOURCE から注入し、
  // ローカル開発時のみ src/TimeCycleAnalyzer13.pine（.gitignore 済み）を読む。
  // Pine ソースは無改変。PineTS の ClosedWorldViolation 回避パッチは実行時文字列にのみ適用。
  let rawSrc = process.env.PINE_SOURCE;
  if (!rawSrc) {
    try { rawSrc = readFileSync(join(ROOT, 'src/TimeCycleAnalyzer13.pine'), 'utf8'); }
    catch { throw new Error('Pine source not found: set PINE_SOURCE env (GitHub Actions Secret) or place src/TimeCycleAnalyzer13.pine locally'); }
  }
  if (!rawSrc.includes('indicator(')) throw new Error('PINE_SOURCE does not look like a Pine indicator script');
  const src = rawSrc.replace(
    '    if barsBack >= 0\n        // 過去/現在バー: TradingView の実際の履歴時刻を使用\n        time[barsBack]',
    '    int pastTime = barsBack >= 0 ? time[barsBack] : na\n    if barsBack >= 0\n        pastTime');
  if (!src.includes('int pastTime')) throw new Error('PineTS runtime patch failed（Pine ソース側の該当箇所が変わった可能性）');

  const out = {
    generatedAt: new Date().toISOString(),
    mode,
    symbol: 'NQ=F',
    source: 'Yahoo Finance (NQ=F, CME Nasdaq-100 futures)',
    indicator: 'Time Cycle Analyzer 13 (pivot 1H=16/4H=8/1D=10, IQR width)',
    note: '時間窓（ボックス）は未検証の表示です。',
    timeframes: {},
  };

  for (const [name, candles, tf, len] of [['1H', h1, '60', 16], ['4H', h4, '240', 8], ['1D', d1, 'D', 10]]) {
    const { plots } = await new PineTS(candles, 'CME:NQ1!', tf).run(src);
    const { tables, boxes, labels } = extract(plots);
    if (!boxes.length) throw new Error(`${name}: PineTS returned no boxes（実行異常の疑い）`);
    const statsTable = tables.find(t => t.cells?.[0]?.[0] === 'サイクル') ?? tables[0];
    const statsRows = (statsTable?.cells ?? []).filter(r => r.some(c => c));
    const startIdx = Math.max(0, candles.length - TRIM_BARS);
    const allPiv = pivots(candles, len);
    const lastLow = [...allPiv].reverse().find(p => p.type === 'L') ?? null;
    const lastHigh = [...allPiv].reverse().find(p => p.type === 'H') ?? null;
    out.timeframes[name] = {
      pivotLen: len,
      totalBars: candles.length,
      startIdx,
      lastIdx: candles.length - 1,
      last: candles[candles.length - 1],
      candles: candles.slice(startIdx).map((c, i) => ({ idx: startIdx + i, openTime: c.openTime, open: c.open, high: c.high, low: c.low, close: c.close })),
      pivots: allPiv.filter(p => p.idx >= startIdx),
      lastLowPivot: lastLow && { idx: lastLow.idx, time: lastLow.time, price: lastLow.price },
      lastHighPivot: lastHigh && { idx: lastHigh.idx, time: lastHigh.time, price: lastHigh.price },
      boxes: boxes.map((b, i) => ({
        ...b,
        color: TEXT_COLOR[b.text] ?? BOX_STYLE[i % BOX_STYLE.length].color,
        // 端ラベルの改行はリテラル "\n" 2文字で返るため空白に置換する
        edgeLabels: [
          (labels.filter(l => l.x === b.left).map(l => l.text)[0] ?? '').replace(/\\n/g, ' '),
          (labels.filter(l => l.x === b.right).map(l => l.text)[0] ?? '').replace(/\\n/g, ' '),
        ],
      })),
      statsRows,
    };
    console.log(`${name}: done, boxes=${boxes.length}, statsRows=${statsRows.length}, trimmed candles=${out.timeframes[name].candles.length} (idx ${startIdx}..${candles.length - 1})`);
  }

  mkdirSync(join(ROOT, 'dist'), { recursive: true });
  writeFileSync(join(ROOT, 'dist/data.json'), JSON.stringify(out));
  copyFileSync(join(ROOT, 'public/index.html'), join(ROOT, 'dist/index.html'));
  console.log('written dist/data.json + dist/index.html');
}

main().catch(e => { console.error('BUILD FAILED:', e.message); process.exit(1); });
