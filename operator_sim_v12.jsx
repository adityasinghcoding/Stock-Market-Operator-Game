import { useState, useEffect, useRef, useCallback, useMemo } from "react";

// ─── INSTRUMENTS ──────────────────────────────────────────────────────────────
const INSTRUMENTS = {
  BTC:    { name:"BTC/USD",   base:67500,  tick:0.5,     decimals:1, spread:15,      pip:1,       unit:"$",  volatility:0.0018,  color:"#f7931a", contractSize:1,     fundingRate:0.0001,  swapLong:-2.5,  swapShort:1.2  },
  EURUSD: { name:"EUR/USD",   base:1.0842, tick:0.00001, decimals:5, spread:0.00002, pip:0.0001,  unit:"",   volatility:0.00008, color:"#4ea8de", contractSize:100000, fundingRate:0,       swapLong:-0.8,  swapShort:0.4  },
  GOLD:   { name:"XAU/USD",   base:2342,   tick:0.1,     decimals:1, spread:0.3,     pip:0.1,     unit:"$",  volatility:0.0009,  color:"#d4af37", contractSize:100,    fundingRate:0,       swapLong:-3.1,  swapShort:0.9  },
  CRUDE:  { name:"CL/USD",    base:78.42,  tick:0.01,    decimals:2, spread:0.04,    pip:0.01,    unit:"$",  volatility:0.0012,  color:"#cd7f32", contractSize:1000,   fundingRate:0,       swapLong:-4.2,  swapShort:1.5  },
  TBOND:  { name:"US T-Bond", base:118.25, tick:0.01,    decimals:2, spread:0.03,    pip:0.01,    unit:"$",  volatility:0.0004,  color:"#50fa7b", contractSize:1000,   fundingRate:0,       swapLong: 1.8,  swapShort:-2.1 },
};

// ─── TIMEFRAME CONFIG ─────────────────────────────────────────────────────────
// Base tick = 30 minutes. All HTF candles aggregate from 30m ticks.
const TF_CONFIG = {
  "30m":    { label:"30M",    ticksPerCandle:1,    totalCandles:120 },
  "3H":     { label:"3H",     ticksPerCandle:6,    totalCandles:80  },
  "Daily":  { label:"Daily",  ticksPerCandle:48,   totalCandles:60  },
  "Weekly": { label:"Weekly", ticksPerCandle:336,  totalCandles:30  },
};

const WYCKOFF_PHASES = [
  { id:"PS",   label:"Preliminary Support",        color:"#50fa7b", desc:"First buying appears after prolonged decline" },
  { id:"SC",   label:"Selling Climax",             color:"#ff5555", desc:"Panic selling exhaustion, wide spread bars" },
  { id:"AR",   label:"Automatic Rally",            color:"#8be9fd", desc:"Short covering bounce, tests supply" },
  { id:"ST",   label:"Secondary Test",             color:"#ffb86c", desc:"Price retests SC low on lower volume" },
  { id:"LPS",  label:"Last Point of Support",      color:"#bd93f9", desc:"Springs complete, markup begins" },
  { id:"SOS",  label:"Sign of Strength",           color:"#00bcd4", desc:"Wide spread up on high volume" },
  { id:"LPSY", label:"Last Point of Supply",       color:"#ff79c6", desc:"Distribution complete, markdown begins" },
  { id:"UTAD", label:"Upthrust After Distribution",color:"#ff5555", desc:"Final trap of buyers before decline" },
];

const LEVERAGE_OPTIONS = [1, 5, 10, 20, 50, 100];
const STARTING_CAPITAL = 1_000_000;
const MARGIN_CALL_PCT  = 0.20;
const BASE_TICKS = 600; // number of 30m base ticks to maintain

// ─── HELPERS ─────────────────────────────────────────────────────────────────
const fmt  = (p, inst) => (INSTRUMENTS[inst].unit) + p.toFixed(INSTRUMENTS[inst].decimals);
const fmtS = (p, inst) => p.toFixed(INSTRUMENTS[inst].decimals);
const fmtK = (n) => n >= 1e6 ? `$${(n/1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n/1e3).toFixed(1)}K` : `$${n.toFixed(0)}`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ─── GENERATE BASE 30m TICK HISTORY ──────────────────────────────────────────
// Single source of truth for price. All TFs aggregate from this.
function genBaseTicks(instrument, count) {
  const inst = INSTRUMENTS[instrument];
  let price = inst.base;
  const now = Date.now();
  const tickMs = 30 * 60 * 1000;
  // Mild random walk: occasionally shift trend phase
  let trendPhase = 0;    // -1 bear, 0 neutral, 1 bull
  let phaseTicks  = 0;
  return Array.from({ length: count }, (_, i) => {
    // Rotate through phases every 15-40 ticks for realistic structure
    if (phaseTicks <= 0) {
      const r = Math.random();
      trendPhase = r < 0.38 ? 1 : r < 0.62 ? 0 : -1;
      phaseTicks = 15 + Math.floor(Math.random() * 25);
    }
    phaseTicks--;
    // Gentle mean-reversion to base keeps price from drifting far
    const reversion = (inst.base - price) / inst.base * 0.15;
    // Small directional bias from current phase, dominated by noise
    const trendBias = trendPhase * inst.volatility * 0.08;
    const noise = (Math.random() - 0.5) * 2;  // [-1, 1]
    const vol   = inst.volatility * (0.4 + Math.random() * 0.5);
    const move  = price * (vol * noise + trendBias + reversion);
    const open  = price;
    const close = open + move;
    // Wicks: proportional but capped so no giant shadows
    const bodySize = Math.abs(move);
    const topWick  = bodySize * (0.05 + Math.random() * 0.45);
    const botWick  = bodySize * (0.05 + Math.random() * 0.45);
    const high = Math.max(open, close) + topWick;
    const low  = Math.min(open, close) - botWick;
    const volume = 300 + Math.random() * 5000;
    const buyVol = volume * (0.35 + Math.random() * 0.3);
    price = close;
    return { open, close, high, low, volume, buyVol, sellVol: volume - buyVol,
             time: now - (count - i) * tickMs };
  });
}

// ─── AGGREGATE BASE TICKS INTO HTF CANDLES ────────────────────────────────────
function aggregateTicks(baseTicks, ticksPerCandle) {
  const candles = [];
  for (let i = 0; i + ticksPerCandle <= baseTicks.length; i += ticksPerCandle) {
    const slice = baseTicks.slice(i, i + ticksPerCandle);
    candles.push({
      open:   slice[0].open,
      close:  slice[slice.length - 1].close,
      high:   Math.max(...slice.map(c => c.high)),
      low:    Math.min(...slice.map(c => c.low)),
      volume: slice.reduce((s, c) => s + c.volume, 0),
      buyVol: slice.reduce((s, c) => s + c.buyVol, 0),
      sellVol:slice.reduce((s, c) => s + c.sellVol, 0),
      time:   slice[slice.length - 1].time,
    });
  }
  return candles;
}

// ─── DETECT MARKET STRUCTURE ─────────────────────────────────────────────────
function detectStructure(candles) {
  const marks = [];
  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];
    if (c.high > candles[i-1].high && c.high > candles[i-2].high &&
        c.high > candles[i+1].high && c.high > candles[i+2].high)
      marks.push({ type:"SWING_H", price:c.high, idx:i });
    if (c.low < candles[i-1].low && c.low < candles[i-2].low &&
        c.low < candles[i+1].low && c.low < candles[i+2].low)
      marks.push({ type:"SWING_L", price:c.low, idx:i });
  }
  const highs = marks.filter(m => m.type === "SWING_H");
  const lows  = marks.filter(m => m.type === "SWING_L");
  const result = [];
  for (let i = 1; i < highs.length; i++)
    result.push({ ...highs[i], type: highs[i].price > highs[i-1].price ? "HH" : "LH" });
  for (let i = 1; i < lows.length; i++)
    result.push({ ...lows[i],  type: lows[i].price  < lows[i-1].price  ? "LL" : "HL" });
  return result;
}

// ─── VOLUME PROFILE ──────────────────────────────────────────────────────────
function computeVolProfile(candles, bins = 20) {
  if (!candles.length) return [];
  const hi = Math.max(...candles.map(c => c.high));
  const lo = Math.min(...candles.map(c => c.low));
  const step = (hi - lo) / bins;
  const profile = Array.from({ length: bins }, (_, i) => ({ price: lo + step * (i + 0.5), vol: 0 }));
  candles.forEach(c => profile.forEach(p => {
    if (p.price >= c.low && p.price <= c.high) p.vol += c.volume / bins;
  }));
  return profile;
}

// ─── DETECT FAIR VALUE GAPS ──────────────────────────────────────────────────
function detectFVG(candles) {
  const fvgs = [];
  for (let i = 2; i < candles.length - 1; i++) {
    const a = candles[i-2], b = candles[i-1], c = candles[i];
    // Bullish FVG: candle B gapped up leaving an unfilled gap above A's high
    if (b.low > a.high && b.low > c.high)
      fvgs.push({ hi: b.low, lo: Math.max(a.high, c.high), bull: true, idx: i });
    // Bearish FVG: candle B gapped down leaving an unfilled gap below A's low
    if (b.high < a.low && b.high < c.low)
      fvgs.push({ lo: b.high, hi: Math.min(a.low, c.low), bull: false, idx: i });
  }
  return fvgs.slice(-8);
}

// ─── EQUITY CURVE ────────────────────────────────────────────────────────────
function EquityCurve({ history, w = 460, h = 68 }) {
  if (history.length < 2) return (
    <div style={{ height: h, display: "flex", alignItems: "center", justifyContent: "center", color: "#45475a", fontSize: 9 }}>
      Building curve...
    </div>
  );
  const vals = history.map(e => e.equity);
  const mn = Math.min(...vals), mx = Math.max(...vals), range = mx - mn || 1;
  const px = i => (i / (history.length - 1)) * (w - 2) + 1;
  const py = v => h - 2 - ((v - mn) / range) * (h - 4);
  const pts = history.map((e, i) => `${px(i)},${py(e.equity)}`).join(" ");
  const fillPts = `1,${h} ${pts} ${w-1},${h}`;
  const lastAbove = history[history.length - 1].equity >= STARTING_CAPITAL;
  const lineCol = lastAbove ? "#50fa7b" : "#ff5555";
  return (
    <svg width={w} height={h} style={{ display: "block" }}>
      <defs>
        <linearGradient id="eqGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={lineCol} stopOpacity={0.3} />
          <stop offset="100%" stopColor={lineCol} stopOpacity={0} />
        </linearGradient>
      </defs>
      {mn < STARTING_CAPITAL && mx > STARTING_CAPITAL && (
        <line x1={1} x2={w-1} y1={py(STARTING_CAPITAL)} y2={py(STARTING_CAPITAL)}
          stroke="#45475a" strokeWidth={0.5} strokeDasharray="3,2" />
      )}
      <polygon points={fillPts} fill="url(#eqGrad)" />
      <polyline points={pts} fill="none" stroke={lineCol} strokeWidth={1.5} />
      <circle cx={px(history.length-1)} cy={py(history[history.length-1].equity)} r={2.5} fill={lineCol} />
    </svg>
  );
}

// ─── MISSIONS ────────────────────────────────────────────────────────────────
const MISSIONS = [
  { id:"m1", name:"Silent Accumulator", desc:"Build a LONG ≥50 lots keeping stealth >70%", difficulty:"EASY",
    checkProgress:({position,stealth})=>{ const prog=Math.min(100,((position.size||0)/50)*100); const complete=position.size>=50&&stealth>70; return {prog,label:`Size:${position.size||0}/50 | Stealth:${stealth.toFixed(0)}%`,complete,stars:stealth>90?3:stealth>75?2:1}; }},
  { id:"m2", name:"Trap the Herd", desc:"Trap 500 participants total via any actions", difficulty:"MEDIUM",
    checkProgress:({trapped})=>{ const total=trapped.buyers+trapped.sellers; return {prog:Math.min(100,(total/500)*100),label:`Trapped:${total}/500`,complete:total>=500,stars:total>=1000?3:total>=700?2:1}; }},
  { id:"m3", name:"Grow the Book", desc:"Grow capital to $1.1M through trading profits", difficulty:"HARD",
    checkProgress:({capital})=>{ return {prog:Math.min(100,(capital/1100000)*100),label:`Capital:$${(capital/1000).toFixed(0)}K/$1100K`,complete:capital>=1100000,stars:capital>=1300000?3:capital>=1200000?2:1}; }},
  { id:"m4", name:"Ghost Operator", desc:"Score 200 pts while keeping stealth >85%", difficulty:"HARD",
    checkProgress:({score,stealth})=>{ return {prog:Math.min(100,(score/200)*100),label:`Score:${score}/200 | Stealth:${stealth.toFixed(0)}%`,complete:score>=200&&stealth>85,stars:stealth>95?3:2}; }},
  { id:"m5", name:"Liquidity Raid", desc:"Sweep both sides: trap 100+ buyers AND 100+ sellers", difficulty:"MEDIUM",
    checkProgress:({trapped})=>{ const done=trapped.buyers>=100&&trapped.sellers>=100; return {prog:Math.min(100,((trapped.buyers+trapped.sellers)/200)*100),label:`Buyers:${trapped.buyers} | Sellers:${trapped.sellers}`,complete:done,stars:trapped.buyers+trapped.sellers>=500?3:trapped.buyers+trapped.sellers>=300?2:1}; }},
  { id:"m6", name:"Capital Doubler", desc:"Double starting capital to $2M", difficulty:"LEGENDARY",
    checkProgress:({capital})=>{ return {prog:Math.max(0,Math.min(100,((capital-1000000)/1000000)*100)),label:`$${(capital/1000).toFixed(0)}K/$2000K`,complete:capital>=2000000,stars:capital>=3000000?3:capital>=2500000?2:1}; }},
  { id:"m7", name:"Retail Crusher", desc:"Stop out 300 retail participants", difficulty:"MEDIUM",
    checkProgress:({participants})=>{ const s=participants?.retailers?.stopped||0; return {prog:Math.min(100,(s/300)*100),label:`Retailers stopped:${s}/300`,complete:s>=300,stars:s>=600?3:s>=450?2:1}; }},
  { id:"m8", name:"Algo Slayer", desc:"Push algo stress to 90%+ while holding a profitable position", difficulty:"HARD",
    checkProgress:({participants,capital})=>{ const str=participants?.algos?.stress||0; return {prog:Math.min(100,(str/90)*100),label:`Algo stress:${str.toFixed(0)}% | Profit:${capital>1000000?"✓":"✗"}`,complete:str>=90&&capital>1000000,stars:str>=99?3:2}; }},
  { id:"m9", name:"Spoofing Maestro", desc:"Trap 300 participants using only Spoof Bid/Ask without regulatory flag", difficulty:"HARD",
    checkProgress:({trapped,stealth})=>{ const total=trapped.buyers+trapped.sellers; return {prog:Math.min(100,(total/300)*100),label:`Trapped:${total}/300 | Clean:${stealth>30?"✓":"✗"}`,complete:total>=300&&stealth>30,stars:total>=600?3:total>=400?2:1}; }},
  { id:"m10", name:"Rival Dominator", desc:"Rival stress ≥80% while your stealth stays above 60%", difficulty:"LEGENDARY",
    checkProgress:({participants,stealth})=>{ const rs=participants?.rival?.stress||0; return {prog:Math.min(100,(rs/80)*100),label:`Rival stress:${rs.toFixed(0)}% | Stealth:${stealth.toFixed(0)}%`,complete:rs>=80&&stealth>60,stars:rs>=95?3:2}; }},
  { id:"m11", name:"Perfect Spring", desc:"Execute SPRING then reach $1.05M capital", difficulty:"MEDIUM",
    checkProgress:({capital})=>{ return {prog:Math.min(100,(capital/1050000)*100),label:`Capital:$${(capital/1000).toFixed(0)}K/$1050K`,complete:capital>=1050000,stars:capital>=1150000?3:capital>=1100000?2:1}; }},
  { id:"m12", name:"Composite Man Arc", desc:"Reach score 500 — full accumulation-markup-distribution cycle", difficulty:"LEGENDARY",
    checkProgress:({score})=>{ return {prog:Math.min(100,(score/500)*100),label:`Score:${score}/500`,complete:score>=500,stars:score>=1000?3:score>=750?2:1}; }},
];

// ─── MAIN COMPONENT ──────────────────────────────────────────────────────────
export default function OperatorSim() {

  // ── Master price store: base 30m ticks per instrument ─────────────────────
  // This is the single source of truth. All TF views derive from here.
  const masterTicksRef = useRef({});
  const initMasterTicks = useCallback((inst) => {
    if (!masterTicksRef.current[inst]) {
      masterTicksRef.current[inst] = genBaseTicks(inst, BASE_TICKS);
    }
    return masterTicksRef.current[inst];
  }, []);

  // ── core state ────────────────────────────────────────────────────────────
  const [instrument,    setInstrument]    = useState("BTC");
  const [timeframe,     setTimeframe]     = useState("30m");
  const [baseTicks,     setBaseTicks]     = useState(() => genBaseTicks("BTC", BASE_TICKS));
  const [tickData,      setTickData]      = useState([]);
  const [orderBook,     setOrderBook]     = useState({ bids: [], asks: [] });
  const [phase,         setPhase]         = useState("SC");
  const [stealth,       setStealth]       = useState(100);
  const [position,      setPosition]      = useState({ size: 0, direction: 0, avgPrice: 0 });
  const [trapped,       setTrapped]       = useState({ buyers: 0, sellers: 0 });
  const [score,         setScore]         = useState(0);
  const [log,           setLog]           = useState([]);
  const [stopZones,     setStopZones]     = useState([]);
  const [activeAction,  setActiveAction]  = useState(null);
  const [execMethod,    setExecMethod]    = useState("TWAP");
  const [orderSize,     setOrderSize]     = useState(10);
  const [hoveredCandle, setHoveredCandle] = useState(null);
  const [crosshair,     setCrosshair]     = useState(null); // {x, y, price, time}
  const [news,          setNews]          = useState(null);
  const [trap,          setTrap]          = useState({ type: null, active: false, progress: 0 });

  // ── Chart view state (zoom/pan) ───────────────────────────────────────────
  const [chartZoom,     setChartZoom]     = useState(60);   // visible candles
  const [chartOffset,   setChartOffset]   = useState(0);    // candles from right (0 = live)
  const [isDragging,    setIsDragging]    = useState(false);
  const dragStartRef    = useRef(null);
  const chartSvgRef     = useRef(null);

  // ── v3 intel ──────────────────────────────────────────────────────────────
  const [activePanel,    setActivePanel]    = useState("console");
  const [imbalanceRatio, setImbalanceRatio] = useState(0.5);
  const [sentiment,      setSentiment]      = useState(50);
  const [trapResults,    setTrapResults]    = useState([]);
  const [intentLog,      setIntentLog]      = useState([]);
  const [cotData,        setCotData]        = useState({ operator: 0, retail: 0, institutional: 0 });

  // ── v4 Risk & Capital ─────────────────────────────────────────────────────
  const [capital,         setCapital]        = useState(STARTING_CAPITAL);
  const [leverage,        setLeverage]       = useState(10);
  const [maxDrawdown,     setMaxDrawdown]    = useState(30);
  const [equityHistory,   setEquityHistory]  = useState([{ equity: STARTING_CAPITAL, time: Date.now() }]);
  const [realizedPnl,     setRealizedPnl]    = useState(0);
  const [unrealizedPnl,   setUnrealizedPnl]  = useState(0);
  const [marginUsed,      setMarginUsed]     = useState(0);
  const [slippageEnabled, setSlippageEnabled]= useState(true);
  const [fundingAccrued,  setFundingAccrued] = useState(0);
  const [marginCallFired, setMarginCallFired]= useState(false);
  const [rrTarget,        setRrTarget]       = useState({ entry: 0, stopLoss: 0, takeProfit: 0, rr: 0, active: false });
  const [tradeHistory,    setTradeHistory]   = useState([]);
  const [peakCapital,     setPeakCapital]    = useState(STARTING_CAPITAL);
  const [maxDrawdownHit,  setMaxDrawdownHit] = useState(0);

  // ── v5 MTF ────────────────────────────────────────────────────────────────
  const [premDiscZone, setPremDiscZone] = useState({ premium: 0, discount: 0, mid: 0 });
  const [mtfBias,      setMtfBias]      = useState({ weekly: "NEUTRAL", daily: "NEUTRAL", h4: "NEUTRAL" });

  // ── v6 Participants ───────────────────────────────────────────────────────
  const [participants,   setParticipants]   = useState({
    retailers: { net: 0, stress: 0, avgEntry: 0, stopped: 0, label: "Retail Herd",    color: "#ff5555", emoji: "👥" },
    algos:     { net: 0, stress: 0, avgEntry: 0, stopped: 0, label: "Algo Funds",     color: "#8be9fd", emoji: "🤖" },
    rival:     { net: 0, stress: 0, avgEntry: 0, stopped: 0, label: "Rival Operator", color: "#ffb86c", emoji: "⚔️" },
  });
  const [trapConfirm,    setTrapConfirm]    = useState(null);
  const [participantLog, setParticipantLog] = useState([]);
  const [rivalAction,    setRivalAction]    = useState(null);

  // ── v7 Missions ───────────────────────────────────────────────────────────
  const [currentMission,   setCurrentMission]   = useState(null);
  const [missionProgress,  setMissionProgress]  = useState({});
  const [completedMissions,setCompletedMissions]= useState([]);
  const [missionPanel,     setMissionPanel]     = useState(false);

  // ── v8 Chart Tools ────────────────────────────────────────────────────────
  const [drawings,     setDrawings]     = useState([]);
  const [drawMode,     setDrawMode]     = useState(null);
  const [drawStart,    setDrawStart]    = useState(null);
  const [anchoredVwap, setAnchoredVwap] = useState(null);
  const [showFootprint,setShowFootprint]= useState(false);
  const [showCumDelta, setShowCumDelta] = useState(false);
  const [showTpo,      setShowTpo]      = useState(false);
  // Clean chart: these heavy overlays are OFF by default, user can toggle
  const [showLiqHeatmap,   setShowLiqHeatmap]   = useState(false);
  const [showFvg,          setShowFvg]          = useState(false);
  const [showPremDisc,     setShowPremDisc]      = useState(false);
  const [showStructure,    setShowStructure]     = useState(false);
  const [showHtfLevels,    setShowHtfLevels]    = useState(true);  // useful, subtle

  // ── v9 Sound ──────────────────────────────────────────────────────────────
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [tensionLevel, setTensionLevel] = useState(0);
  const audioCtxRef   = useRef(null);
  const tensionOscRef = useRef(null);

  // ── v10 Terminal ──────────────────────────────────────────────────────────
  const [multiPositions,   setMultiPositions]   = useState({ BTC:{size:0,dir:0,avg:0},EURUSD:{size:0,dir:0,avg:0},GOLD:{size:0,dir:0,avg:0},CRUDE:{size:0,dir:0,avg:0},TBOND:{size:0,dir:0,avg:0} });
  const [correlationMatrix,setCorrelationMatrix]= useState({});
  const [macroCalendar,    setMacroCalendar]    = useState([]);
  const [nextEvent,        setNextEvent]        = useState(null);
  const [darkPoolPrints,   setDarkPoolPrints]   = useState([]);
  const [spoofingWarnings, setSpoofingWarnings] = useState(0);
  const [regulatoryAlert,  setRegulatoryAlert]  = useState(false);
  const [sessionPnlTracker,setSessionPnlTracker]= useState({ daily:0, weekly:0, monthly:0, session:0 });
  const [journalEntries,   setJournalEntries]   = useState([]);
  const [showJournal,      setShowJournal]      = useState(false);
  const [multiPrices,      setMultiPrices]      = useState({ BTC:67500, EURUSD:1.0842, GOLD:2342, CRUDE:78.42, TBOND:118.25 });
  const [leaderboard,      setLeaderboard]      = useState([
    { rank:1, name:"ShadowOp_X", score:48200, stealth:94, trapped:3841 },
    { rank:2, name:"DarkPool99", score:41700, stealth:88, trapped:2960 },
    { rank:3, name:"GhostLiq",   score:37500, stealth:91, trapped:2450 },
    { rank:4, name:"YOU",        score:0,     stealth:0,  trapped:0,    isPlayer:true },
  ]);
  const [liquidityNodes,  setLiquidityNodes]  = useState([]);

  // ─── REFS ──────────────────────────────────────────────────────────────────
  const baseTicksRef   = useRef(baseTicks);
  baseTicksRef.current = baseTicks;
  const positionRef    = useRef(position);
  positionRef.current  = position;
  const participantsRef= useRef(participants);
  participantsRef.current = participants;
  const lastTickRef    = useRef(Date.now());

  // ─── DERIVED CANDLES (from baseTicks for current TF) ─────────────────────
  // This is the key fix: candles always derived from base ticks, never re-initialized
  const candles = useMemo(() => {
    const tpc = TF_CONFIG[timeframe].ticksPerCandle;
    return aggregateTicks(baseTicks, tpc);
  }, [baseTicks, timeframe]);

  // MTF candles — all derived from same baseTicks source
  const mtfCandles = useMemo(() => {
    const result = {};
    Object.keys(TF_CONFIG).forEach(tf => {
      result[tf] = aggregateTicks(baseTicks, TF_CONFIG[tf].ticksPerCandle);
    });
    return result;
  }, [baseTicks]);

  // HTF levels derived from actual price data
  const htfLevels = useMemo(() => {
    const daily  = mtfCandles["Daily"]  || [];
    const weekly = mtfCandles["Weekly"] || [];
    const levels = [];
    if (daily.length) {
      const hi = Math.max(...daily.slice(-20).map(c => c.high));
      const lo = Math.min(...daily.slice(-20).map(c => c.low));
      levels.push({ price: hi, label: "D-RES", color: "#ff79c6" });
      levels.push({ price: lo, label: "D-SUP", color: "#50fa7b" });
    }
    if (weekly.length) {
      const hi = Math.max(...weekly.slice(-8).map(c => c.high));
      const lo = Math.min(...weekly.slice(-8).map(c => c.low));
      levels.push({ price: hi, label: "W-RES", color: "#ff5555" });
      levels.push({ price: lo, label: "W-SUP", color: "#8be9fd" });
    }
    return levels;
  }, [mtfCandles]);

  const fvgZones      = useMemo(() => detectFVG(candles), [candles]);
  const structureMarks= useMemo(() => detectStructure(candles), [candles]);
  const volProfile    = useMemo(() => computeVolProfile(candles.slice(-60)), [candles]);

  const cumDeltaData = useMemo(() => {
    let cum = 0;
    return candles.map(c => { cum += (c.buyVol - c.sellVol); return { cum, time: c.time }; });
  }, [candles]);

  // MTF bias
  useEffect(() => {
    const d = mtfCandles["Daily"] || [];
    const w = mtfCandles["Weekly"] || [];
    const h = mtfCandles["3H"] || [];
    const bias = tf => {
      if (tf.length < 4) return "NEUTRAL";
      return tf[tf.length-1].close > tf[tf.length-4].close ? "BULLISH" : "BEARISH";
    };
    setMtfBias({ weekly: bias(w), daily: bias(d), h4: bias(h) });
    // Premium/discount from daily range
    if (d.length >= 5) {
      const rangeHi = Math.max(...d.slice(-5).map(c => c.high));
      const rangeLo = Math.min(...d.slice(-5).map(c => c.low));
      setPremDiscZone({ premium: rangeHi, discount: rangeLo, mid: (rangeHi + rangeLo) / 2 });
    }
  }, [mtfCandles]);

  // Current price
  const currentPrice = candles.length ? candles[candles.length - 1].close : INSTRUMENTS[instrument].base;
  const prevClose    = candles.length > 1 ? candles[candles.length - 2].close : currentPrice;
  const priceChange  = currentPrice - prevClose;
  const priceChangePct = (priceChange / prevClose) * 100;

  // Equity
  const equity          = capital + unrealizedPnl;
  const marginCallLevel = STARTING_CAPITAL * MARGIN_CALL_PCT;
  const drawdownPct     = peakCapital > 0 ? ((peakCapital - equity) / peakCapital) * 100 : 0;
  const marginRatio     = marginUsed > 0 ? (equity / marginUsed) * 100 : Infinity;

  // ─── CHART VIEWPORT COMPUTATION ──────────────────────────────────────────
  const CANVAS_W = 700, CANVAS_H = 300;
  const PAD = { t: 24, r: 60, b: 32, l: 8 };
  const chartW = CANVAS_W - PAD.l - PAD.r;
  const chartH = CANVAS_H - PAD.t - PAD.b;

  // visC: the currently visible slice of candles based on zoom+offset
  const visC = useMemo(() => {
    const n = Math.min(chartZoom, candles.length);
    const off = Math.min(chartOffset, candles.length - n);
    const start = candles.length - n - off;
    return candles.slice(Math.max(0, start), candles.length - off || candles.length);
  }, [candles, chartZoom, chartOffset]);

  const prices = visC.flatMap(c => [c.high, c.low]);
  const pMin = prices.length ? Math.min(...prices) : 0;
  const pMax = prices.length ? Math.max(...prices) : 1;
  const pRange = pMax - pMin || 1;
  const cW  = Math.max(2, chartW / Math.max(visC.length, 1) - 1);
  const gap = chartW / Math.max(visC.length, 1);
  const pyC = p => PAD.t + chartH - ((p - pMin) / pRange) * chartH;
  const pxC = i => PAD.l + i * gap + gap / 2;

  // ─── LOG HELPERS ──────────────────────────────────────────────────────────
  const addLog    = useCallback((msg, type = "info") => {
    setLog(l => [{ msg, type, time: new Date().toLocaleTimeString() }, ...l.slice(0, 49)]);
  }, []);
  const addIntent = useCallback((msg) => {
    setIntentLog(l => [{ msg, time: new Date().toLocaleTimeString() }, ...l.slice(0, 29)]);
  }, []);

  // ─── SOUND ENGINE ────────────────────────────────────────────────────────
  const playSound = useCallback((type, params = {}) => {
    if (!soundEnabled) return;
    try {
      if (!audioCtxRef.current)
        audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
      const ctx = audioCtxRef.current;
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      if (type === "tick") {
        osc.frequency.value = params.size > 300 ? 660 : 440;
        gain.gain.setValueAtTime(params.size > 300 ? 0.3 : 0.06, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
        osc.start(); osc.stop(ctx.currentTime + 0.08);
      } else if (type === "trap") {
        osc.type = "sawtooth"; osc.frequency.value = 220;
        gain.gain.setValueAtTime(0.4, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
        osc.start(); osc.stop(ctx.currentTime + 0.35);
      } else if (type === "alert") {
        osc.type = "square"; osc.frequency.value = 880;
        gain.gain.setValueAtTime(0.25, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
        osc.start(); osc.stop(ctx.currentTime + 0.2);
      } else if (type === "profit") {
        osc.type = "triangle"; osc.frequency.value = 523;
        osc.frequency.linearRampToValueAtTime(783, ctx.currentTime + 0.15);
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
        osc.start(); osc.stop(ctx.currentTime + 0.4);
      } else if (type === "stealth_warn") {
        osc.type = "sawtooth"; osc.frequency.value = 110;
        gain.gain.setValueAtTime(0.2, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);
        osc.start(); osc.stop(ctx.currentTime + 0.6);
      }
    } catch (e) {}
  }, [soundEnabled]);

  // ─── INSTRUMENT CHANGE: initialize master ticks if not present ────────────
  useEffect(() => {
    if (!masterTicksRef.current[instrument]) {
      masterTicksRef.current[instrument] = genBaseTicks(instrument, BASE_TICKS);
    }
    const ticks = masterTicksRef.current[instrument];
    setBaseTicks(ticks);
    setStopZones([]);
    setChartOffset(0);
    // Rebuild order book from current price
    const inst = INSTRUMENTS[instrument];
    const mid = ticks[ticks.length - 1].close;
    setOrderBook({
      bids: Array.from({ length: 12 }, (_, i) => ({ price: mid - inst.pip * (i+1), size: Math.floor(100 + Math.random() * 900) })),
      asks: Array.from({ length: 12 }, (_, i) => ({ price: mid + inst.pip * (i+1), size: Math.floor(100 + Math.random() * 900) })),
    });
    // Liquidity nodes
    const c = aggregateTicks(ticks, 1);
    const liq = [];
    for (let i = 5; i < c.length - 5; i += 10) {
      liq.push({ price: c[i].high + inst.pip * 2, size: Math.floor(500 + Math.random() * 3000), type: "buy_stops" });
      liq.push({ price: c[i].low  - inst.pip * 2, size: Math.floor(500 + Math.random() * 3000), type: "sell_stops" });
    }
    setLiquidityNodes(liq);
    setCotData({ operator: Math.floor(-30+Math.random()*60), retail: Math.floor(-40+Math.random()*80), institutional: Math.floor(-20+Math.random()*40) });
  }, [instrument]);

  // ─── LIVE TICK SIMULATION ─────────────────────────────────────────────────
  // Appends to master baseTicks array — all TF views update automatically
  useEffect(() => {
    const inst = INSTRUMENTS[instrument];
    const interval = setInterval(() => {
      const now = Date.now();
      if (now - lastTickRef.current < 600) return;
      lastTickRef.current = now;

      setBaseTicks(prev => {
        const last = prev[prev.length - 1];
        // Gentle mean-reversion + small noise, no upward bias
        const reversion = (inst.base - last.close) / inst.base * 0.03;
        const noise = (Math.random() - 0.5) * 2;
        const move = last.close * inst.volatility * 0.15 * noise + last.close * reversion;
        const newClose = last.close + move;
        const dVol = 30 + Math.random() * 80;
        const dBuy = dVol * (0.3 + Math.random() * 0.4);
        // 5% chance to close current tick and open a new one
        if (Math.random() < 0.05) {
          const newTick = {
            open: last.close, close: newClose,
            high: Math.max(last.close, newClose) + Math.abs(move) * Math.random() * 0.25,
            low:  Math.min(last.close, newClose) - Math.abs(move) * Math.random() * 0.25,
            volume: dVol, buyVol: dBuy, sellVol: dVol - dBuy,
            time: now,
          };
          // Keep rolling window; keep max BASE_TICKS + 200 for buffer
          return [...prev.slice(-(BASE_TICKS + 199)), newTick];
        }
        // Update last tick in place
        const updated = {
          ...last,
          close: newClose,
          high: Math.max(last.high, newClose),
          low:  Math.min(last.low, newClose),
          volume: last.volume + dVol,
          buyVol: last.buyVol + dBuy,
          sellVol: last.sellVol + (dVol - dBuy),
        };
        return [...prev.slice(0, -1), updated];
      });

      // Order book update
      setOrderBook(prev => {
        const mid = baseTicksRef.current[baseTicksRef.current.length - 1]?.close || inst.base;
        return {
          bids: prev.bids.map((b, i) => ({ price: mid - inst.pip * (i+1), size: Math.max(10, b.size + Math.floor((Math.random() - .5) * 100)) })),
          asks: prev.asks.map((a, i) => ({ price: mid + inst.pip * (i+1), size: Math.max(10, a.size + Math.floor((Math.random() - .5) * 100)) })),
        };
      });

      const last = baseTicksRef.current[baseTicksRef.current.length - 1];
      if (last) {
        setTickData(t => [{ price: last.close + inst.pip * (Math.random() > .5 ? 1 : -1), size: Math.floor(10 + Math.random() * 500), side: Math.random() > .5 ? "B" : "S", time: new Date().toLocaleTimeString() }, ...t.slice(0, 29)]);
        if (soundEnabled && Math.random() < 0.15) playSound("tick", { size: Math.random() * 600 });
      }

      setImbalanceRatio(r => clamp(r + (Math.random() - .5) * 0.05, 0.05, 0.95));
      setSentiment(s => clamp(s + (Math.random() - .5) * 2, 0, 100));
      setCotData(c => ({
        operator:      clamp(c.operator      + (Math.random() - .5) * 2, -100, 100),
        retail:        clamp(c.retail        + (Math.random() - .5) * 3, -100, 100),
        institutional: clamp(c.institutional + (Math.random() - .5) * 1.5, -100, 100),
      }));

      // Unrealized P&L
      const pos = positionRef.current;
      if (pos.size > 0 && last) {
        const slip = slippageEnabled ? inst.pip * Math.random() * 0.5 * pos.size * 0.01 : 0;
        // Unrealized = (current - entry) × direction × lots × contractSize
        setUnrealizedPnl((last.close - pos.avgPrice) * pos.direction * pos.size * inst.contractSize - slip);
        // Margin used = (entry price × lots × contractSize) / leverage
        setMarginUsed((pos.avgPrice * pos.size * inst.contractSize) / leverage);
      } else {
        setUnrealizedPnl(0);
        setMarginUsed(0);
      }

      setStealth(s => Math.min(100, s + 0.08));
    }, 300);
    return () => clearInterval(interval);
  }, [instrument, leverage, slippageEnabled, soundEnabled, playSound]);

  // Tension meter
  useEffect(() => {
    if (!candles.length || !liquidityNodes.length) return;
    const last = candles[candles.length - 1];
    const inst = INSTRUMENTS[instrument];
    const nearest = Math.min(...liquidityNodes.map(n => Math.abs(n.price - last.close)));
    setTensionLevel(clamp(100 - Math.floor((nearest / (inst.pip * 50)) * 100), 0, 100));
  }, [candles, liquidityNodes, instrument]);

  // Stealth warning sound
  const prevStealthRef = useRef(stealth);
  useEffect(() => {
    if (stealth < 25 && prevStealthRef.current >= 25) playSound("stealth_warn");
    prevStealthRef.current = stealth;
  }, [stealth, playSound]);

  // Peak capital tracking
  useEffect(() => {
    if (equity > peakCapital) setPeakCapital(equity);
    const dd = peakCapital > 0 ? ((peakCapital - equity) / peakCapital) * 100 : 0;
    if (dd > maxDrawdownHit) setMaxDrawdownHit(dd);
  }, [equity, peakCapital]);

  // Equity history
  useEffect(() => {
    const timer = setInterval(() => {
      setEquityHistory(h => [...h.slice(-199), { equity, time: Date.now() }]);
    }, 3000);
    return () => clearInterval(timer);
  }, [equity]);

  // Funding/swap
  useEffect(() => {
    const timer = setInterval(() => {
      const pos = positionRef.current;
      if (pos.size === 0) return;
      const inst = INSTRUMENTS[instrument];
      let cost = 0;
      if (inst.fundingRate !== 0) {
        // Crypto funding: notional × fundingRate × direction (longs pay, shorts receive when rate > 0)
        cost = pos.avgPrice * pos.size * inst.contractSize * inst.fundingRate * pos.direction;
      } else {
        // FX/Commodity swap: per-lot daily cost (already in $ per lot terms)
        cost = (pos.direction > 0 ? inst.swapLong : inst.swapShort) * pos.size;
      }
      setFundingAccrued(f => f + cost);
      setCapital(c => c + cost);
      if (Math.abs(cost) > 0.01) addLog(`💰 ${inst.fundingRate !== 0 ? "Funding" : "Swap"}: ${cost >= 0 ? "+" : ""}$${cost.toFixed(2)}`, cost >= 0 ? "profit" : "loss");
    }, 30000);
    return () => clearInterval(timer);
  }, [instrument, addLog]);

  // Margin call
  useEffect(() => {
    if (equity <= marginCallLevel && !marginCallFired && positionRef.current.size > 0) {
      setMarginCallFired(true);
      addLog("🚨 MARGIN CALL — auto-flattening!", "error");
      flattenPosition("MARGIN_CALL");
    }
  }, [equity, marginCallFired]);

  // Max drawdown
  useEffect(() => {
    if (drawdownPct >= maxDrawdown && positionRef.current.size > 0) {
      addLog(`⛔ MAX DRAWDOWN ${maxDrawdown}% — flattening`, "error");
      flattenPosition("DD_LIMIT");
    }
  }, [drawdownPct, maxDrawdown]);

  // AI Participants
  useEffect(() => {
    const interval = setInterval(() => {
      const last = baseTicksRef.current[baseTicksRef.current.length - 1];
      if (!last) return;
      const mid = last.close;
      const inst = INSTRUMENTS[instrument];
      setParticipants(prev => {
        const np = { ...prev };
        const retailBias = Math.random() > 0.5 ? 1 : -1;
        np.retailers = { ...np.retailers, net: clamp(np.retailers.net + retailBias * Math.floor(Math.random() * 50), -500, 500), stress: clamp(np.retailers.stress + (Math.abs(np.retailers.avgEntry - mid) > inst.pip * 10 ? 2 : -1), 0, 100), avgEntry: mid + inst.pip * retailBias * 3 };
        const momBias = last.close > last.open ? 1 : -1;
        np.algos = { ...np.algos, net: clamp(np.algos.net + momBias * Math.floor(Math.random() * 80), -800, 800), stress: clamp(np.algos.stress + (Math.random() < 0.1 ? 5 : -1), 0, 100), avgEntry: mid };
        const rivalBias = Math.random() > 0.55 ? 1 : -1;
        np.rival = { ...np.rival, net: clamp(np.rival.net + rivalBias * Math.floor(Math.random() * 40), -400, 400), stress: clamp(np.rival.stress + (Math.random() < 0.05 ? 3 : -1), 0, 100), avgEntry: mid + inst.pip * rivalBias * 2 };
        return np;
      });
      if (Math.random() < 0.04) {
        const ra = ["⚔️ Rival front-runs your zone", "⚔️ Rival absorbing your supply", "⚔️ Rival spoofing opposite side", "⚔️ Rival hunting same liquidity"][Math.floor(Math.random() * 4)];
        setRivalAction(ra);
        setParticipantLog(l => [{ msg: ra, time: new Date().toLocaleTimeString() }, ...l.slice(0, 19)]);
        setTimeout(() => setRivalAction(null), 3000);
      }
    }, 2000);
    return () => clearInterval(interval);
  }, [instrument]);

  // Mission tracker
  useEffect(() => {
    if (!currentMission) return;
    const m = MISSIONS.find(x => x.id === currentMission);
    if (!m) return;
    const progress = m.checkProgress({ trapped, score, capital, position, stealth, participants });
    setMissionProgress(progress);
    if (progress.complete && !completedMissions.includes(currentMission)) {
      const stars = progress.stars || 1;
      setCompletedMissions(c => [...c, currentMission]);
      setScore(s => s + stars * 500);
      addLog(`🎖️ MISSION COMPLETE: ${m.name} — ${stars}⭐ (+${stars * 500} pts)`, "profit");
      playSound("profit");
    }
  }, [trapped, score, position, stealth, capital, currentMission, participants]);

  // News
  useEffect(() => {
    const events = ["Fed minutes released — rate path unchanged", "CPI beats expectations by 0.2%", "Geopolitical tensions escalate", "Major hedge fund liquidating crypto", "ECB signals rate cuts Q3", "US jobs: 250K vs 180K expected", "OPEC+ extends production cuts", "Treasury auction: strong demand"];
    const interval = setInterval(() => {
      if (Math.random() < 0.15) {
        const n = events[Math.floor(Math.random() * events.length)];
        setNews(n); addLog(`📰 NEWS: ${n}`, "news");
        setSentiment(s => clamp(s + (Math.random() > .5 ? 15 : -15), 0, 100));
        setTimeout(() => setNews(null), 6000);
      }
    }, 15000);
    return () => clearInterval(interval);
  }, [addLog]);

  // Multi-instrument price ticker (independent from main chart)
  useEffect(() => {
    const interval = setInterval(() => {
      setMultiPrices(prev => {
        const np = { ...prev };
        Object.keys(INSTRUMENTS).forEach(k => {
          if (k === instrument) {
            np[k] = baseTicksRef.current[baseTicksRef.current.length - 1]?.close || INSTRUMENTS[k].base;
          } else {
            const inst = INSTRUMENTS[k];
            const move = prev[k] * inst.volatility * 0.3 * (Math.random() > .5 ? 1 : -1);
            np[k] = Math.max(inst.base * 0.5, prev[k] + move);
          }
        });
        return np;
      });
      setCorrelationMatrix({
        "BTC-GOLD":     parseFloat((0.3  + Math.random() * 0.4).toFixed(2)),
        "BTC-CRUDE":    parseFloat((-0.1 + Math.random() * 0.4).toFixed(2)),
        "BTC-EURUSD":   parseFloat((-0.2 + Math.random() * 0.5).toFixed(2)),
        "GOLD-TBOND":   parseFloat((0.4  + Math.random() * 0.3).toFixed(2)),
        "CRUDE-EURUSD": parseFloat((0.1  + Math.random() * 0.4).toFixed(2)),
        "TBOND-EURUSD": parseFloat((-0.3 + Math.random() * 0.4).toFixed(2)),
      });
    }, 1500);
    return () => clearInterval(interval);
  }, [instrument]);

  // Macro calendar
  useEffect(() => {
    const events = [
      { name:"FOMC Rate Decision",      impact:"HIGH",   time:"14:00 ET", color:"#ff5555", countdown: Math.floor(30  + Math.random() * 300) },
      { name:"US NFP Report",           impact:"HIGH",   time:"08:30 ET", color:"#ff5555", countdown: Math.floor(120 + Math.random() * 600) },
      { name:"CPI Data Release",        impact:"MEDIUM", time:"08:30 ET", color:"#ffb86c", countdown: Math.floor(60  + Math.random() * 400) },
      { name:"ECB Press Conference",    impact:"MEDIUM", time:"12:45 ET", color:"#ffb86c", countdown: Math.floor(90  + Math.random() * 500) },
      { name:"OPEC+ Production Decide", impact:"MEDIUM", time:"10:00 ET", color:"#cd7f32", countdown: Math.floor(200 + Math.random() * 700) },
      { name:"Treasury Auction 10Y",    impact:"LOW",    time:"13:00 ET", color:"#50fa7b", countdown: Math.floor(40  + Math.random() * 200) },
    ].sort((a, b) => a.countdown - b.countdown);
    setMacroCalendar(events);
    setNextEvent(events[0]);
    const tick = setInterval(() => {
      setMacroCalendar(prev => prev.map(e => ({ ...e, countdown: Math.max(0, e.countdown - 1) })));
      setNextEvent(prev => prev ? { ...prev, countdown: Math.max(0, prev.countdown - 1) } : null);
    }, 1000);
    return () => clearInterval(tick);
  }, []);

  // Macro event fire
  useEffect(() => {
    if (!nextEvent || nextEvent.countdown > 0) return;
    const spike = 0.003 + Math.random() * 0.015;
    const dir = Math.random() > .5 ? 1 : -1;
    setBaseTicks(prev => {
      const last = prev[prev.length - 1];
      const nc = { ...last, close: last.close * (1 + spike * dir), high: last.close * (1 + spike * Math.abs(dir) * 1.3), low: last.close * (1 - spike * 0.5), volume: last.volume * 3 };
      return [...prev.slice(0, -1), nc];
    });
    addLog(`⚡ MACRO: ${nextEvent.name} — volatility spike!`, "news");
    playSound("alert");
    setSentiment(s => clamp(s + dir * 20, 0, 100));
  }, [nextEvent?.countdown, addLog, playSound]);

  // Dark pool
  useEffect(() => {
    const interval = setInterval(() => {
      if (Math.random() < 0.08) {
        const last = baseTicksRef.current[baseTicksRef.current.length - 1];
        if (!last) return;
        const print = { price: last.close * (1 + (Math.random() - .5) * 0.002), size: Math.floor(5000 + Math.random() * 50000), side: Math.random() > .5 ? "BUY" : "SELL", delay: Math.floor(2 + Math.random() * 8), time: new Date().toLocaleTimeString() };
        setTimeout(() => {
          setDarkPoolPrints(p => [print, ...p.slice(0, 14)]);
          if (print.size > 30000) { addLog(`🌑 DARK POOL: ${print.side} ${print.size.toLocaleString()} lots`, "stealth"); playSound("alert"); }
        }, print.delay * 1000);
      }
    }, 5000);
    return () => clearInterval(interval);
  }, [addLog, playSound]);

  // Spoofing regulatory detector
  useEffect(() => {
    if (spoofingWarnings >= 5 && !regulatoryAlert) {
      setRegulatoryAlert(true);
      setStealth(s => Math.max(0, s - 30));
      addLog("🚨 REGULATORY FLAG: Spoofing detected — stealth -30", "error");
      playSound("alert");
      setTimeout(() => setRegulatoryAlert(false), 8000);
    }
  }, [spoofingWarnings, regulatoryAlert, addLog, playSound]);

  // Journal auto-log
  useEffect(() => {
    if (!tradeHistory.length) return;
    const t = tradeHistory[0];
    setJournalEntries(j => {
      if (j.length && j[0].time === t.time) return j;
      const phaseObj = WYCKOFF_PHASES.find(p => p.id === phase) || WYCKOFF_PHASES[0];
      return [{ ...t, phase: phaseObj?.id || "", sentiment, stealth, participants: { retailers: participants.retailers.net, algos: participants.algos.net, rival: participants.rival.net } }, ...j.slice(0, 49)];
    });
    setSessionPnlTracker(s => ({ ...s, session: s.session + t.pnl, daily: s.daily + t.pnl }));
    if (t.pnl > 0) playSound("profit");
  }, [tradeHistory]);

  // Leaderboard update
  useEffect(() => {
    setLeaderboard(lb => lb.map(e => e.isPlayer ? { ...e, score, stealth: Math.round(stealth), trapped: trapped.buyers + trapped.sellers } : e).sort((a, b) => b.score - a.score).map((e, i) => ({ ...e, rank: i + 1 })));
  }, [score, stealth, trapped]);

  // ─── FLATTEN POSITION ─────────────────────────────────────────────────────
  const flattenPosition = useCallback((reason) => {
    setPosition(pos => {
      if (pos.size === 0) return pos;
      const last = baseTicksRef.current[baseTicksRef.current.length - 1];
      const mid = last?.close || pos.avgPrice;
      const inst = INSTRUMENTS[instrument];
      // P&L = (exit - entry) × direction × lots × contractSize
      const pnlVal = (mid - pos.avgPrice) * pos.direction * pos.size * inst.contractSize;
      setRealizedPnl(r => r + pnlVal);
      setCapital(c => c + pnlVal);
      setTradeHistory(h => [{ instrument, direction: pos.direction > 0 ? "LONG" : "SHORT", size: pos.size, entry: pos.avgPrice, exit: mid, pnl: pnlVal, reason, time: new Date().toLocaleTimeString() }, ...h.slice(0, 49)]);
      addLog(`${reason}: FLAT @ ${fmt(mid, instrument)} | P&L: ${pnlVal > 0 ? "+" : ""}$${pnlVal.toFixed(0)}`, pnlVal > 0 ? "profit" : "loss");
      setUnrealizedPnl(0); setMarginUsed(0);
      setMultiPositions(mp => ({ ...mp, [instrument]: { size: 0, dir: 0, avg: 0 } }));
      return { size: 0, direction: 0, avgPrice: 0 };
    });
    setMarginCallFired(false);
  }, [instrument, addLog]);

  // ─── RESET SESSION ────────────────────────────────────────────────────────
  const resetSession = useCallback(() => {
    flattenPosition("RESET");
    setCapital(STARTING_CAPITAL); setRealizedPnl(0); setUnrealizedPnl(0);
    setScore(0); setTrapped({ buyers: 0, sellers: 0 }); setStealth(100);
    setEquityHistory([{ equity: STARTING_CAPITAL, time: Date.now() }]);
    setPeakCapital(STARTING_CAPITAL); setMaxDrawdownHit(0); setFundingAccrued(0);
    setTradeHistory([]); setJournalEntries([]); setLog([]);
    setSessionPnlTracker({ daily: 0, weekly: 0, monthly: 0, session: 0 });
    setSpoofingWarnings(0); setMarginCallFired(false);
    setMultiPositions({ BTC:{size:0,dir:0,avg:0}, EURUSD:{size:0,dir:0,avg:0}, GOLD:{size:0,dir:0,avg:0}, CRUDE:{size:0,dir:0,avg:0}, TBOND:{size:0,dir:0,avg:0} });
    addLog("🔄 SESSION RESET — Capital restored to $1M", "info");
  }, [flattenPosition, addLog]);

  // ─── R:R CALCULATOR ───────────────────────────────────────────────────────
  const calcRR = useCallback((entry, sl, tp) => {
    if (!entry || !sl || !tp) return;
    const risk = Math.abs(entry - sl), reward = Math.abs(tp - entry);
    const rr = risk > 0 ? reward / risk : 0;
    setRrTarget({ entry, stopLoss: sl, takeProfit: tp, rr, active: true });
    addLog(`📐 R:R — Entry:${fmtS(entry, instrument)} SL:${fmtS(sl, instrument)} TP:${fmtS(tp, instrument)} → ${rr.toFixed(2)}:1`, "info");
  }, [instrument, addLog]);

  // ─── EXECUTE ACTION ───────────────────────────────────────────────────────
  const executeAction = useCallback((action) => {
    const inst = INSTRUMENTS[instrument];
    const last = baseTicksRef.current[baseTicksRef.current.length - 1];
    if (!last) return;
    const mid = last.close;
    setActiveAction(action);
    setStealth(s => Math.max(0, s - (["SPOOF_BID","SPOOF_ASK","ICEBERG","ABSORPTION","TWAP"].includes(action) ? 3 : 8)));
    setTimeout(() => setActiveAction(null), 2000);

    const rateAction = (act, trapped, escaped) => {
      const ratio = trapped / Math.max(1, trapped + escaped);
      const rating = ratio > .75 ? "⭐⭐⭐" : ratio > .5 ? "⭐⭐" : "⭐";
      setTrapResults(r => [{ action: act, trapped, escaped, rating, time: new Date().toLocaleTimeString() }, ...r.slice(0, 9)]);
    };

    const slippage = slippageEnabled ? inst.pip * orderSize * 0.005 : 0;

    switch (action) {
      case "BUY": {
        const fillPrice = mid + slippage;
        // Margin required = (price × lots × contractSize) / leverage
        const marginReq = (fillPrice * orderSize * inst.contractSize) / leverage;
        if (marginReq > capital) { addLog("Insufficient margin", "error"); return; }
        setPosition(p => {
          if (p.direction === -1 && p.size > 0) {
            // Close SHORT: profit = (entry - exit) × lots × contractSize
            const pnlVal = (p.avgPrice - fillPrice) * p.size * inst.contractSize;
            setRealizedPnl(r => r + pnlVal); setCapital(c => c + pnlVal);
            setTradeHistory(h => [{ instrument, direction:"SHORT", size:p.size, entry:p.avgPrice, exit:fillPrice, pnl:pnlVal, reason:"CLOSE", time:new Date().toLocaleTimeString() }, ...h.slice(0,49)]);
            addLog(`✅ CLOSED SHORT @ ${fmt(fillPrice,instrument)} P&L:${pnlVal>=0?"+":""}$${pnlVal.toFixed(0)}`, pnlVal >= 0 ? "profit" : "loss");
            setScore(s => s + (pnlVal > 0 ? 50 : 0)); setUnrealizedPnl(0); setMarginUsed(0);
            setMultiPositions(mp => ({ ...mp, [instrument]: { size: 0, dir: 0, avg: 0 } }));
            return { size: 0, direction: 0, avgPrice: 0 };
          }
          const newSize = (p.size || 0) + orderSize;
          const newAvg  = ((p.avgPrice || fillPrice) * (p.size || 0) + fillPrice * orderSize) / newSize;
          setMultiPositions(mp => ({ ...mp, [instrument]: { size: newSize, dir: 1, avg: newAvg } }));
          return { size: newSize, direction: 1, avgPrice: newAvg };
        });
        addLog(`🟢 BUY ${orderSize} @ ${fmt(fillPrice,instrument)} [${leverage}x] via ${execMethod}`, "buy");
        addIntent(`OPERATOR INTENT: Accumulating LONG at ${fmt(fillPrice,instrument)} — ${leverage}x — targeting markup`);
        setSentiment(s => clamp(s + 5, 0, 100));
        const sl = fillPrice * (1 - inst.volatility * 3), tp = fillPrice * (1 + inst.volatility * 6);
        setRrTarget({ entry: fillPrice, stopLoss: sl, takeProfit: tp, rr: Math.abs(tp - fillPrice) / Math.abs(fillPrice - sl), active: true });
        break;
      }
      case "SELL": {
        const fillPrice = mid - slippage;
        const marginReq2 = (fillPrice * orderSize * inst.contractSize) / leverage;
        if (marginReq2 > capital) { addLog("Insufficient margin", "error"); return; }
        setPosition(p => {
          if (p.direction === 1 && p.size > 0) {
            // Close LONG: profit = (exit - entry) × lots × contractSize
            const pnlVal = (fillPrice - p.avgPrice) * p.size * inst.contractSize;
            setRealizedPnl(r => r + pnlVal); setCapital(c => c + pnlVal);
            setTradeHistory(h => [{ instrument, direction:"LONG", size:p.size, entry:p.avgPrice, exit:fillPrice, pnl:pnlVal, reason:"CLOSE", time:new Date().toLocaleTimeString() }, ...h.slice(0,49)]);
            addLog(`✅ CLOSED LONG @ ${fmt(fillPrice,instrument)} P&L:${pnlVal>=0?"+":""}$${pnlVal.toFixed(0)}`, pnlVal >= 0 ? "profit" : "loss");
            setScore(s => s + (pnlVal > 0 ? 50 : 0)); setUnrealizedPnl(0); setMarginUsed(0);
            setMultiPositions(mp => ({ ...mp, [instrument]: { size: 0, dir: 0, avg: 0 } }));
            return { size: 0, direction: 0, avgPrice: 0 };
          }
          const newSize = (p.size || 0) + orderSize;
          const newAvg  = ((p.avgPrice || fillPrice) * (p.size || 0) + fillPrice * orderSize) / newSize;
          setMultiPositions(mp => ({ ...mp, [instrument]: { size: newSize, dir: -1, avg: newAvg } }));
          return { size: newSize, direction: -1, avgPrice: newAvg };
        });
        addLog(`🔴 SELL ${orderSize} @ ${fmt(fillPrice,instrument)} [${leverage}x] via ${execMethod}`, "sell");
        addIntent(`OPERATOR INTENT: Distributing SHORT at ${fmt(fillPrice,instrument)} — offloading into retail buying`);
        setSentiment(s => clamp(s - 5, 0, 100));
        const sl2 = fillPrice * (1 + inst.volatility * 3), tp2 = fillPrice * (1 - inst.volatility * 6);
        setRrTarget({ entry: fillPrice, stopLoss: sl2, takeProfit: tp2, rr: Math.abs(fillPrice - tp2) / Math.abs(sl2 - fillPrice), active: true });
        break;
      }
      case "ICEBERG": {
        addLog(`🧊 ICEBERG: Splitting ${orderSize*10} into hidden layers`, "stealth");
        setTrapped(t => ({ ...t, buyers: t.buyers + Math.floor(Math.random() * 30) }));
        setScore(s => s + 25); setStealth(s => Math.min(100, s + 2));
        addIntent(`OPERATOR INTENT: Iceberg — hiding true size, accumulating invisibly`);
        rateAction("ICEBERG", Math.floor(20+Math.random()*40), Math.floor(5+Math.random()*15));
        break;
      }
      case "TWAP": {
        addLog(`⏱ TWAP: Time-weighted execution — blending into market flow`, "stealth");
        setScore(s => s + 15);
        addIntent(`OPERATOR INTENT: TWAP — spreading orders across time to avoid detection`);
        break;
      }
      case "ABSORPTION": {
        const absorbed = Math.floor(500 + Math.random() * 1500);
        addLog(`🌊 ABSORB: ${absorbed} lots absorbed — stealth accumulation`, "stealth");
        setTrapped(t => ({ ...t, sellers: t.sellers + Math.floor(absorbed / 10) }));
        setScore(s => s + 40);
        addIntent(`OPERATOR INTENT: Absorbing ${absorbed} lots — building wall, preventing breakdown`);
        rateAction("ABSORPTION", Math.floor(absorbed/10), Math.floor(absorbed/30));
        setImbalanceRatio(r => clamp(r + 0.1, 0.05, 0.95));
        break;
      }
      case "SPOOF_BID": {
        const sp = mid - inst.pip * (2 + Math.floor(Math.random() * 3)), ss = 5000 + Math.floor(Math.random() * 5000);
        setOrderBook(ob => ({ ...ob, bids: [{ price: sp, size: ss }, ...ob.bids] }));
        setTimeout(() => setOrderBook(ob => ({ ...ob, bids: ob.bids.slice(1) })), 3000);
        const nt = Math.floor(30+Math.random()*70), esc = Math.floor(5+Math.random()*20);
        setTrapped(t => ({ ...t, buyers: t.buyers + nt }));
        addLog(`👻 SPOOF BID @ ${fmt(sp,instrument)} sz ${ss} — ${nt} trapped`, "trap");
        setScore(s => s + 30); setStealth(s => Math.max(0, s - 5));
        addIntent(`OPERATOR INTENT: Fake bid at ${fmt(sp,instrument)} — pull wall when retail commits long`);
        rateAction("SPOOF BID", nt, esc);
        setSentiment(s => clamp(s + 8, 0, 100));
        setSpoofingWarnings(w => w + 1);
        playSound("trap");
        break;
      }
      case "SPOOF_ASK": {
        const sp = mid + inst.pip * (2 + Math.floor(Math.random() * 3)), ss = 5000 + Math.floor(Math.random() * 5000);
        setOrderBook(ob => ({ ...ob, asks: [{ price: sp, size: ss }, ...ob.asks] }));
        setTimeout(() => setOrderBook(ob => ({ ...ob, asks: ob.asks.slice(1) })), 3000);
        const nt = Math.floor(30+Math.random()*70), esc = Math.floor(5+Math.random()*20);
        setTrapped(t => ({ ...t, sellers: t.sellers + nt }));
        addLog(`👻 SPOOF ASK @ ${fmt(sp,instrument)} sz ${ss} — ${nt} loaded`, "trap");
        setScore(s => s + 30); setStealth(s => Math.max(0, s - 5));
        addIntent(`OPERATOR INTENT: Fake offer at ${fmt(sp,instrument)} — suppress rally, squeeze shorts`);
        rateAction("SPOOF ASK", nt, esc);
        setSentiment(s => clamp(s - 8, 0, 100));
        setSpoofingWarnings(w => w + 1);
        playSound("trap");
        break;
      }
      case "STOP_HUNT_HIGH": {
        const swH = Math.max(...baseTicksRef.current.slice(-20).map(c => c.high));
        setStopZones(z => [...z.slice(-5), { price: swH, type: "buy_stops", label: "BUY STOPS" }]);
        // Actually push price up to sweep the high
        setBaseTicks(prev => {
          const last = prev[prev.length - 1];
          const swept = { ...last, high: swH * 1.002, close: swH * 1.001 };
          return [...prev.slice(0, -1), swept];
        });
        const hunted = Math.floor(100+Math.random()*300), esc = Math.floor(20+Math.random()*80);
        setTrapped(t => ({ ...t, buyers: t.buyers + hunted }));
        addLog(`🎯 STOP HUNT HIGH: Swept ${hunted} buy stops @ ${fmt(swH,instrument)}`, "trap");
        setScore(s => s + 80); setStealth(s => Math.max(0, s - 15));
        addIntent(`OPERATOR INTENT: Raided buy-stop pool above ${fmt(swH,instrument)} — harvested ${hunted} orders`);
        rateAction("HUNT HIGH", hunted, esc);
        setLiquidityNodes(n => n.filter(node => Math.abs(node.price - swH) > inst.pip * 5));
        const rs = Math.floor(hunted*.6), as_ = Math.floor(hunted*.25), rv = Math.floor(hunted*.15);
        setParticipants(p => ({ ...p, retailers: { ...p.retailers, stopped: p.retailers.stopped + rs, stress: Math.min(100, p.retailers.stress + 20) }, algos: { ...p.algos, stopped: p.algos.stopped + as_, stress: Math.min(100, p.algos.stress + 10) }, rival: { ...p.rival, stopped: p.rival.stopped + rv } }));
        setTrapConfirm({ msg: "🎯 STOP HUNT HIGH RESULT", retail: rs, algo: as_, rival: rv, total: hunted, time: Date.now() });
        setTimeout(() => setTrapConfirm(null), 4000);
        playSound("trap");
        break;
      }
      case "STOP_HUNT_LOW": {
        const swL = Math.min(...baseTicksRef.current.slice(-20).map(c => c.low));
        setStopZones(z => [...z.slice(-5), { price: swL, type: "sell_stops", label: "SELL STOPS" }]);
        setBaseTicks(prev => {
          const last = prev[prev.length - 1];
          const swept = { ...last, low: swL * 0.998, close: swL * 0.999 };
          return [...prev.slice(0, -1), swept];
        });
        const hunted = Math.floor(100+Math.random()*300), esc = Math.floor(20+Math.random()*80);
        setTrapped(t => ({ ...t, sellers: t.sellers + hunted }));
        addLog(`🎯 STOP HUNT LOW: Swept ${hunted} sell stops @ ${fmt(swL,instrument)}`, "trap");
        setScore(s => s + 80); setStealth(s => Math.max(0, s - 15));
        addIntent(`OPERATOR INTENT: Flushed ${hunted} weak longs below ${fmt(swL,instrument)}`);
        rateAction("HUNT LOW", hunted, esc);
        setLiquidityNodes(n => n.filter(node => Math.abs(node.price - swL) > inst.pip * 5));
        const rs2 = Math.floor(hunted*.55), as2 = Math.floor(hunted*.3), rv2 = Math.floor(hunted*.15);
        setParticipants(p => ({ ...p, retailers: { ...p.retailers, stopped: p.retailers.stopped + rs2, stress: Math.min(100, p.retailers.stress + 25) }, algos: { ...p.algos, stopped: p.algos.stopped + as2, stress: Math.min(100, p.algos.stress + 12) }, rival: { ...p.rival, stopped: p.rival.stopped + rv2 } }));
        setTrapConfirm({ msg: "🎯 SWEEP LOW RESULT", retail: rs2, algo: as2, rival: rv2, total: hunted, time: Date.now() });
        setTimeout(() => setTrapConfirm(null), 4000);
        playSound("trap");
        break;
      }
      case "UPTHRUST": {
        setTrap({ type: "UPTHRUST", active: true, progress: 0 });
        addLog(`🔺 UPTHRUST: Fake breakout — 3 candle sequence`, "trap");
        addIntent(`OPERATOR INTENT: Push above resistance → trigger FOMO → reverse`);
        let p = 0;
        const run = setInterval(() => {
          p += 33; setTrap(t => ({ ...t, progress: p }));
          if (p >= 100) {
            clearInterval(run); setTrap({ type: null, active: false, progress: 0 });
            const h = Math.floor(200+Math.random()*500), e = Math.floor(50+Math.random()*150);
            setTrapped(t => ({ ...t, buyers: t.buyers + h }));
            addLog(`✅ UPTHRUST: ${h} buyers trapped above resistance`, "success");
            setScore(s => s + 120); setStealth(s => Math.max(0, s - 20));
            rateAction("UPTHRUST", h, e); setSentiment(s => clamp(s - 20, 0, 100));
          }
        }, 1000);
        break;
      }
      case "SPRING": {
        setTrap({ type: "SPRING", active: true, progress: 0 });
        addLog(`🔻 SPRING: Fake breakdown — shaking weak hands`, "trap");
        addIntent(`OPERATOR INTENT: Brief dip below support → sweep stops → markup launch`);
        let p = 0;
        const run = setInterval(() => {
          p += 33; setTrap(t => ({ ...t, progress: p }));
          if (p >= 100) {
            clearInterval(run); setTrap({ type: null, active: false, progress: 0 });
            const h = Math.floor(200+Math.random()*500), e = Math.floor(50+Math.random()*150);
            setTrapped(t => ({ ...t, sellers: t.sellers + h }));
            addLog(`✅ SPRING: ${h} sellers trapped below support`, "success");
            setScore(s => s + 120); setStealth(s => Math.max(0, s - 20));
            rateAction("SPRING", h, e); setSentiment(s => clamp(s + 20, 0, 100));
          }
        }, 1000);
        break;
      }
      default: break;
    }
  }, [instrument, orderSize, execMethod, capital, leverage, slippageEnabled, addLog, addIntent, playSound, flattenPosition]);

  // ─── KEYBOARD SHORTCUTS ───────────────────────────────────────────────────
  useEffect(() => {
    const keys = {
      b: () => executeAction("BUY"),   s: () => executeAction("SELL"),
      h: () => executeAction("STOP_HUNT_HIGH"), l: () => executeAction("STOP_HUNT_LOW"),
      u: () => executeAction("UPTHRUST"), p: () => executeAction("SPRING"),
      q: () => executeAction("SPOOF_BID"), w: () => executeAction("SPOOF_ASK"),
      a: () => executeAction("ABSORPTION"), i: () => executeAction("ICEBERG"),
      d: () => setDrawMode(m => m === "line" ? null : "line"),
      r: () => setDrawMode(m => m === "rect" ? null : "rect"),
      m: () => setSoundEnabled(s => !s),
      j: () => setShowJournal(s => !s),
      f: () => flattenPosition("MANUAL_FLAT"),
      Escape: () => { setDrawMode(null); setDrawStart(null); },
    };
    const handler = e => { if (!e.target.closest("input,select,textarea")) keys[e.key]?.(); };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [executeAction, flattenPosition]);

  // ─── CHART MOUSE HANDLERS ─────────────────────────────────────────────────
  const handleChartWheel = useCallback((e) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? 1.15 : 0.87;
    setChartZoom(z => Math.round(clamp(z * delta, 10, Math.min(candles.length, 400))));
  }, [candles.length]);

  // React's synthetic onWheel is passive by default, so e.preventDefault() inside it
  // is silently ignored and the page still scrolls. Fix: attach a non-passive native
  // wheel listener directly on the SVG element via useEffect.
  useEffect(() => {
    const el = chartSvgRef.current;
    if (!el) return;
    const onWheel = (e) => {
      e.preventDefault();
      const delta = e.deltaY > 0 ? 1.15 : 0.87;
      setChartZoom(z => Math.round(clamp(z * delta, 10, Math.min(candles.length, 400))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [candles.length]);

  const handleChartMouseDown = useCallback((e) => {
    if (drawMode) {
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = ((e.clientX - rect.left) / rect.width) * CANVAS_W;
      const sy = ((e.clientY - rect.top) / rect.height) * CANVAS_H;
      setDrawStart({ x: sx, y: sy });
    } else {
      setIsDragging(true);
      dragStartRef.current = { x: e.clientX, offset: chartOffset };
    }
  }, [drawMode, chartOffset]);

  const handleChartMouseMove = useCallback((e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * CANVAS_W;
    const my = ((e.clientY - rect.top) / rect.height) * CANVAS_H;

    // Crosshair
    if (mx >= PAD.l && mx <= CANVAS_W - PAD.r && my >= PAD.t && my <= CANVAS_H - PAD.b) {
      const price = pMax - ((my - PAD.t) / chartH) * pRange;
      const candleIdx = Math.floor((mx - PAD.l) / gap);
      const c = visC[clamp(candleIdx, 0, visC.length - 1)];
      setCrosshair({ x: mx, y: my, price, candle: c });
      setHoveredCandle(c || null);
    } else {
      setCrosshair(null);
      setHoveredCandle(null);
    }

    // Pan
    if (isDragging && dragStartRef.current && !drawMode) {
      const dx = e.clientX - dragStartRef.current.x;
      const pixelsPerCandle = chartW / Math.max(visC.length, 1);
      const candleDelta = Math.round(-dx / pixelsPerCandle);
      const newOffset = clamp(dragStartRef.current.offset + candleDelta, 0, Math.max(0, candles.length - chartZoom));
      setChartOffset(newOffset);
    }
  }, [isDragging, drawMode, pMax, pRange, chartH, gap, visC, candles.length, chartZoom]);

  const handleChartMouseUp = useCallback((e) => {
    if (drawMode && drawStart) {
      const rect = e.currentTarget.getBoundingClientRect();
      const ex = ((e.clientX - rect.left) / rect.width) * CANVAS_W;
      const ey = ((e.clientY - rect.top) / rect.height) * CANVAS_H;
      if (Math.abs(ex - drawStart.x) > 3 || Math.abs(ey - drawStart.y) > 3) {
        setDrawings(d => [...d, { type: drawMode, x1: drawStart.x, y1: drawStart.y, x2: ex, y2: ey, color: "#89b4fa" }]);
      }
      setDrawStart(null);
    }
    setIsDragging(false);
    dragStartRef.current = null;
  }, [drawMode, drawStart]);

  const handleChartMouseLeave = useCallback(() => {
    setCrosshair(null);
    setHoveredCandle(null);
    setIsDragging(false);
    dragStartRef.current = null;
  }, []);

  // ─── DERIVED VALUES ───────────────────────────────────────────────────────
  const currentPhase = WYCKOFF_PHASES.find(p => p.id === phase) || WYCKOFF_PHASES[0];
  const stealthColor = stealth > 70 ? "#50fa7b" : stealth > 40 ? "#ffb86c" : "#ff5555";
  const deltaCandle  = candles.length ? candles[candles.length - 1] : null;
  const buyVolPct    = deltaCandle ? (deltaCandle.buyVol / (deltaCandle.volume || 1)) * 100 : 50;
  const sentiment_label = sentiment > 75 ? "EXTREME GREED" : sentiment > 60 ? "GREED" : sentiment > 40 ? "NEUTRAL" : sentiment > 25 ? "FEAR" : "EXTREME FEAR";
  const sentColor    = sentiment > 60 ? "#50fa7b" : sentiment > 40 ? "#ffb86c" : "#ff5555";
  const maxVolP      = Math.max(...volProfile.map(v => v.vol), 1);
  const wins         = tradeHistory.filter(t => t.pnl > 0).length;
  const winRate      = tradeHistory.length > 0 ? ((wins / tradeHistory.length) * 100).toFixed(0) : "-";
  const logColors    = { info:"#aaa", buy:"#50fa7b", sell:"#ff5555", trap:"#ffb86c", stealth:"#8be9fd", news:"#bd93f9", profit:"#50fa7b", loss:"#ff5555", success:"#00bcd4", error:"#ff5555" };

  // Whether chart is panned away from live edge
  const isPanned = chartOffset > 0;

  // ─── RENDER ───────────────────────────────────────────────────────────────
  return (
    <div style={{ background:"#0a0b0f", color:"#cdd6f4", fontFamily:"'JetBrains Mono','Fira Code',monospace", minHeight:"100vh", fontSize:11, userSelect:"none" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;500;600;700&display=swap');
        ::-webkit-scrollbar{width:3px} ::-webkit-scrollbar-track{background:#181825} ::-webkit-scrollbar-thumb{background:#45475a}
        .btn{background:#181825;border:1px solid #313244;color:#cdd6f4;padding:4px 8px;border-radius:3px;cursor:pointer;font-family:inherit;font-size:10px;transition:all .12s}
        .btn:hover{background:#1e1e2e;border-color:#7f849c} .btn.active{background:#1e3a5f;border-color:#89b4fa;color:#89b4fa}
        .btn.buy{border-color:#50fa7b;color:#50fa7b} .btn.buy:hover{background:#1a2e1a}
        .btn.sell{border-color:#ff5555;color:#ff5555} .btn.sell:hover{background:#2e1a1a}
        .btn.trap{border-color:#ffb86c;color:#ffb86c} .btn.trap:hover{background:#2a1e0a}
        .btn.stealth{border-color:#8be9fd;color:#8be9fd} .btn.stealth:hover{background:#0a1e2e}
        .btn.lev{padding:3px 6px;font-size:9px;border-radius:2px}
        .btn.lev.active{background:#ff555520;border-color:#ff5555;color:#ff5555}
        .tab{background:transparent;border:none;border-bottom:2px solid transparent;color:#6c7086;padding:5px 10px;font-size:10px;cursor:pointer;font-family:inherit;transition:all .12s}
        .tab:hover{color:#cdd6f4} .tab.on{color:#cdd6f4;border-bottom-color:#89b4fa}
        .lbl{font-size:9px;color:#6c7086;text-transform:uppercase;letter-spacing:.1em;margin-bottom:2px}
        select{background:#181825;border:1px solid #313244;color:#cdd6f4;padding:3px 5px;border-radius:3px;font-family:inherit;font-size:10px}
        input[type=number]{background:#181825;border:1px solid #313244;color:#cdd6f4;padding:3px 5px;border-radius:3px;font-family:inherit;font-size:10px;width:55px}
        input[type=range]{accent-color:#89b4fa;width:100%}
        .kbd{background:#181825;border:1px solid #45475a;border-radius:2px;padding:1px 3px;font-size:8px;color:#7f849c}
        .bar{height:3px;background:#313244;border-radius:1px;overflow:hidden}
        .bar-fill{height:100%;border-radius:1px;transition:width .4s}
        .stat-box{background:#181825;border-radius:3px;padding:6px 8px;text-align:center}
        .grid-row{display:flex;align-items:center;margin-bottom:1px;position:relative}
        .depth-bg{position:absolute;top:0;bottom:0;right:0;opacity:.15}
        .margin-warn{animation:warn .8s infinite alternate}
        @keyframes warn{from{opacity:1}to{opacity:.4}}
      `}</style>

      {/* ── OVERLAYS ── */}
      {news && <div style={{position:"fixed",top:10,left:"50%",transform:"translateX(-50%)",background:"#1e1e2e",border:"1px solid #bd93f9",borderRadius:4,padding:"7px 14px",zIndex:999,fontSize:10,color:"#d0aeff",maxWidth:500,textAlign:"center"}}>📰 {news}</div>}
      {trap.active && <div style={{position:"fixed",top:10,right:10,background:"#1e1e2e",border:"1px solid #ffb86c",borderRadius:4,padding:"8px 14px",zIndex:999,fontSize:10,color:"#ffb86c",minWidth:200}}>
        <div style={{marginBottom:4}}>{trap.type === "UPTHRUST" ? "🔺" : "🔻"} {trap.type} IN PROGRESS</div>
        <div className="bar"><div className="bar-fill" style={{width:`${trap.progress}%`,background:"#ffb86c"}}/></div>
      </div>}
      {marginCallFired && <div style={{position:"fixed",top:"50%",left:"50%",transform:"translate(-50%,-50%)",background:"#2d0000",border:"2px solid #ff5555",borderRadius:6,padding:"16px 24px",zIndex:9999,fontSize:14,color:"#ff5555",textAlign:"center",fontWeight:700}} className="margin-warn">
        🚨 MARGIN CALL<div style={{fontSize:10,marginTop:4,fontWeight:400}}>All positions auto-flattened</div>
      </div>}
      {trapConfirm && <div style={{position:"fixed",bottom:60,right:14,background:"#181825",border:"1px solid #ffb86c",borderRadius:5,padding:"10px 14px",zIndex:998,minWidth:220}}>
        <div style={{fontSize:10,color:"#ffb86c",fontWeight:700,marginBottom:5}}>{trapConfirm.msg}</div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:4}}>
          {[{k:"Retail",v:trapConfirm.retail,c:"#ff5555"},{k:"Algos",v:trapConfirm.algo,c:"#8be9fd"},{k:"Rival",v:trapConfirm.rival,c:"#ffb86c"}].map(x=>(
            <div key={x.k} style={{textAlign:"center",background:"#0a0b0f",borderRadius:3,padding:"3px 0"}}>
              <div style={{fontSize:7,color:"#6c7086"}}>{x.k}</div>
              <div style={{fontSize:13,fontWeight:700,color:x.c}}>−{x.v}</div>
            </div>
          ))}
        </div>
        <div style={{textAlign:"center",marginTop:5,fontSize:9,color:"#f1fa8c",fontWeight:600}}>Total trapped: {trapConfirm.total}</div>
      </div>}
      {rivalAction && <div style={{position:"fixed",top:50,right:14,background:"#1e1e2e",border:"1px solid #ffb86c",borderRadius:4,padding:"7px 12px",zIndex:997,fontSize:9,color:"#ffb86c",maxWidth:250}}>{rivalAction}</div>}

      {/* ── MISSION PANEL ── */}
      {missionPanel && <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.8)",zIndex:2000,display:"flex",alignItems:"center",justifyContent:"center"}} onClick={()=>setMissionPanel(false)}>
        <div style={{background:"#1e1e2e",border:"1px solid #89b4fa",borderRadius:8,padding:20,maxWidth:560,width:"90%",maxHeight:"80vh",overflowY:"auto"}} onClick={e=>e.stopPropagation()}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
            <div style={{fontSize:14,fontWeight:700,color:"#89b4fa"}}>🎖️ OPERATOR MISSIONS</div>
            <button className="btn" onClick={()=>setMissionPanel(false)}>✕</button>
          </div>
          <div style={{marginBottom:10,padding:"6px 10px",background:"#0a0b0f",borderRadius:4,fontSize:9,color:"#6c7086"}}>
            Completed: <span style={{color:"#50fa7b",fontWeight:700}}>{completedMissions.length}/{MISSIONS.length}</span> &nbsp;|&nbsp; Bonus: <span style={{color:"#f1fa8c",fontWeight:700}}>+{completedMissions.length*500}</span> pts
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:6}}>
            {MISSIONS.map(m => {
              const done = completedMissions.includes(m.id);
              const active = currentMission === m.id;
              const prog = active ? missionProgress : {};
              return (
                <div key={m.id} style={{background:"#181825",borderRadius:4,padding:"8px 12px",border:`1px solid ${done?"#50fa7b30":active?"#89b4fa30":"#313244"}`,cursor:done?"default":"pointer"}}
                  onClick={()=>{ if(!done){ setCurrentMission(m.id); addLog(`🎯 MISSION: ${m.name}`,"info"); }}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:3}}>
                    <div style={{fontSize:10,fontWeight:600,color:done?"#50fa7b":active?"#89b4fa":"#cdd6f4"}}>{done?"✅":active?"⚡":"○"} {m.name}</div>
                    <span style={{fontSize:8,padding:"1px 5px",borderRadius:2,background:m.difficulty==="EASY"?"#50fa7b20":m.difficulty==="MEDIUM"?"#ffb86c20":m.difficulty==="HARD"?"#ff555520":"#bd93f920",color:m.difficulty==="EASY"?"#50fa7b":m.difficulty==="MEDIUM"?"#ffb86c":m.difficulty==="HARD"?"#ff5555":"#bd93f9"}}>{m.difficulty}</span>
                  </div>
                  <div style={{fontSize:8,color:"#6c7086",marginBottom:4}}>{m.desc}</div>
                  {active && prog.prog !== undefined && <div>
                    <div style={{height:4,background:"#313244",borderRadius:2,overflow:"hidden"}}><div style={{width:`${prog.prog}%`,height:"100%",background:"#89b4fa",transition:"width .5s"}}/></div>
                    <div style={{fontSize:8,color:"#89b4fa",marginTop:2}}>{prog.label}</div>
                  </div>}
                </div>
              );
            })}
          </div>
        </div>
      </div>}

      {/* ══ HEADER ══ */}
      <div style={{background:"#181825",borderBottom:"1px solid #313244",padding:"5px 12px",display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
        <span style={{color:"#89b4fa",fontWeight:700,fontSize:12,letterSpacing:".06em"}}>⚙ OPERATOR TERMINAL <span style={{color:"#6c7086",fontWeight:400,fontSize:10}}>v12</span></span>
        <button className="btn" onClick={()=>setMissionPanel(true)} style={{borderColor:"#f1fa8c",color:"#f1fa8c",fontSize:9,padding:"2px 7px"}}>🎖️ {completedMissions.length}/{MISSIONS.length}</button>
        <button className="btn" onClick={()=>setSoundEnabled(s=>!s)} style={{borderColor:soundEnabled?"#bd93f9":"#45475a",color:soundEnabled?"#bd93f9":"#45475a",fontSize:9,padding:"2px 7px"}}>{soundEnabled?"🔊":"🔇"}</button>
        <button className="btn" onClick={resetSession} style={{borderColor:"#ff5555",color:"#ff5555",fontSize:9,padding:"2px 7px"}}>↺ RESET</button>
        {currentMission && <div style={{fontSize:9,padding:"2px 8px",background:"#89b4fa15",border:"1px solid #89b4fa40",borderRadius:3,color:"#89b4fa"}}>⚡ {MISSIONS.find(m=>m.id===currentMission)?.name} {missionProgress.prog!==undefined?`${missionProgress.prog.toFixed(0)}%`:""}</div>}
        <div style={{display:"flex",gap:3}}>
          {Object.keys(INSTRUMENTS).map(k => (
            <button key={k} className={`btn ${instrument===k?"active":""}`} onClick={()=>setInstrument(k)} style={{borderColor:instrument===k?INSTRUMENTS[k].color:undefined,color:instrument===k?INSTRUMENTS[k].color:undefined,fontSize:10}}>{k}</button>
          ))}
        </div>
        <div style={{display:"flex",gap:3}}>
          {Object.keys(TF_CONFIG).map(tf => (
            <button key={tf} className={`btn ${timeframe===tf?"active":""}`} onClick={()=>{ setTimeframe(tf); setChartOffset(0); }}>{TF_CONFIG[tf].label}</button>
          ))}
        </div>
        <div style={{marginLeft:"auto",display:"flex",gap:12,alignItems:"center"}}>
          {[
            { label:"Equity",    value:fmtK(equity),                          color:equity>=STARTING_CAPITAL?"#50fa7b":"#ff5555" },
            { label:"Unreal.",   value:`${unrealizedPnl>=0?"+":""}$${unrealizedPnl.toFixed(0)}`, color:unrealizedPnl>=0?"#50fa7b":"#ff5555" },
            { label:"Realized",  value:`${realizedPnl>=0?"+":""}$${realizedPnl.toFixed(0)}`,     color:realizedPnl>=0?"#50fa7b":"#ff5555" },
            { label:"Score",     value:score,                                  color:"#f1fa8c" },
            { label:"Stealth",   value:`${stealth.toFixed(0)}%`,              color:stealthColor },
          ].map(m => (
            <div key={m.label} style={{textAlign:"right"}}>
              <div className="lbl">{m.label}</div>
              <div style={{color:m.color,fontWeight:600,fontSize:12}}>{m.value}</div>
            </div>
          ))}
        </div>
      </div>

      {/* ══ CHART ROW ══ */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 160px 140px",borderBottom:"1px solid #313244"}}>

        {/* ── CHART ── */}
        <div style={{padding:"6px 8px",borderRight:"1px solid #313244",minWidth:0}}>
          {/* Chart header */}
          <div style={{display:"flex",alignItems:"baseline",gap:8,marginBottom:4,flexWrap:"wrap"}}>
            <span style={{fontSize:20,fontWeight:700,color:"#cdd6f4"}}>{fmt(currentPrice,instrument)}</span>
            <span style={{fontSize:11,color:priceChange>=0?"#50fa7b":"#ff5555"}}>{priceChange>=0?"▲":"▼"} {Math.abs(priceChange).toFixed(INSTRUMENTS[instrument].decimals)} ({priceChangePct>=0?"+":""}{priceChangePct.toFixed(2)}%)</span>
            <span style={{fontSize:9,color:"#6c7086"}}>{INSTRUMENTS[instrument].name}</span>
            {isPanned && <button className="btn" onClick={()=>setChartOffset(0)} style={{fontSize:8,padding:"1px 5px",borderColor:"#ffb86c",color:"#ffb86c"}}>▶ LIVE</button>}
            <div style={{display:"flex",gap:3,marginLeft:4}}>
              {[["line","📏 Line"],["rect","⬜ Box"]].map(([mode,label]) => (
                <button key={mode} className={`btn ${drawMode===mode?"active":""}`} onClick={()=>setDrawMode(m=>m===mode?null:mode)} style={{fontSize:8,padding:"2px 5px"}}>{label}</button>
              ))}
              <button className={`btn ${showCumDelta?"active":""}`} onClick={()=>setShowCumDelta(s=>!s)} style={{fontSize:8,padding:"2px 5px"}}>Δ Delta</button>
              <button className={`btn ${showFootprint?"active":""}`} onClick={()=>setShowFootprint(s=>!s)} style={{fontSize:8,padding:"2px 5px"}}>FP</button>
              <button className={`btn ${showTpo?"active":""}`} onClick={()=>setShowTpo(s=>!s)} style={{fontSize:8,padding:"2px 5px"}}>TPO</button>
              <button className="btn" onClick={()=>{ const i=candles.length-1; setAnchoredVwap({idx:i}); addLog("⚓ aVWAP anchored","info"); }} style={{fontSize:8,padding:"2px 5px"}}>aVWAP</button>
              <button className={`btn ${showHtfLevels?"active":""}`} onClick={()=>setShowHtfLevels(s=>!s)} style={{fontSize:8,padding:"2px 5px"}}>HTF</button>
              <button className={`btn ${showStructure?"active":""}`} onClick={()=>setShowStructure(s=>!s)} style={{fontSize:8,padding:"2px 5px"}}>MSS</button>
              <button className={`btn ${showFvg?"active":""}`} onClick={()=>setShowFvg(s=>!s)} style={{fontSize:8,padding:"2px 5px"}}>FVG</button>
              <button className={`btn ${showLiqHeatmap?"active":""}`} onClick={()=>setShowLiqHeatmap(s=>!s)} style={{fontSize:8,padding:"2px 5px"}}>LIQ</button>
              <button className={`btn ${showPremDisc?"active":""}`} onClick={()=>setShowPremDisc(s=>!s)} style={{fontSize:8,padding:"2px 5px"}}>P/D</button>
              {drawings.length>0 && <button className="btn" onClick={()=>setDrawings([])} style={{fontSize:8,padding:"2px 5px",color:"#ff5555"}}>✕ Clear</button>}
              <span style={{fontSize:8,color:"#6c7086",alignSelf:"center"}}>🔍 {chartZoom}c</span>
              <span style={{fontSize:8,color:"#45475a",alignSelf:"center"}}>Scroll=Zoom Drag=Pan</span>
            </div>
            {/* Tension */}
            <div style={{display:"flex",alignItems:"center",gap:4,marginLeft:"auto"}}>
              <div style={{fontSize:8,color:"#45475a"}}>TENSION</div>
              <div style={{width:40,height:4,background:"#313244",borderRadius:2,overflow:"hidden"}}>
                <div style={{width:`${tensionLevel}%`,height:"100%",background:tensionLevel>70?"#ff5555":tensionLevel>40?"#ffb86c":"#50fa7b",transition:"width .5s"}}/>
              </div>
            </div>
          </div>

          {/* CHART SVG */}
          <svg
            ref={chartSvgRef}
            width="100%"
            viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
            style={{ display:"block", cursor: drawMode ? "crosshair" : isDragging ? "grabbing" : "crosshair" }}
            onWheel={handleChartWheel}
            onMouseDown={handleChartMouseDown}
            onMouseMove={handleChartMouseMove}
            onMouseUp={handleChartMouseUp}
            onMouseLeave={handleChartMouseLeave}
          >
            {/* Grid lines + price axis */}
            {[0, .25, .5, .75, 1].map(r => (
              <g key={r}>
                <line x1={PAD.l} x2={CANVAS_W - PAD.r} y1={PAD.t + chartH * r} y2={PAD.t + chartH * r} stroke="#1e1e2e" strokeWidth=".5"/>
                <text x={CANVAS_W - PAD.r + 3} y={PAD.t + chartH * r + 3} fontSize="7" fill="#45475a">{fmtS(pMax - (pMax - pMin) * r, instrument)}</text>
              </g>
            ))}

            {/* Liquidity heatmap */}
            {showLiqHeatmap && liquidityNodes.map((node, i) => {
              const ny = pyC(node.price);
              if (ny < PAD.t || ny > CANVAS_H - PAD.b) return null;
              const col = node.type === "buy_stops" ? `rgba(80,250,123,${Math.min(1,node.size/4000)*0.4})` : `rgba(255,85,85,${Math.min(1,node.size/4000)*0.4})`;
              return <g key={i}><rect x={PAD.l} y={ny-1} width={chartW} height={Math.max(2, node.size/500)} fill={col} opacity={.5}/><text x={PAD.l+2} y={ny-2} fontSize="6" fill={node.type==="buy_stops"?"#50fa7b":"#ff5555"} opacity={.7}>{node.type==="buy_stops"?"BS":"SS"} {node.size}</text></g>;
            })}

            {/* HTF levels — correct price, derived from same data source */}
            {showHtfLevels && htfLevels.map((l, i) => {
              const ly = pyC(l.price);
              if (ly < PAD.t - 5 || ly > CANVAS_H - PAD.b + 5) return null;
              return <g key={`htf${i}`}>
                <line x1={PAD.l} x2={CANVAS_W-PAD.r} y1={ly} y2={ly} stroke={l.color} strokeWidth=".8" strokeDasharray="5,4" opacity={.7}/>
                <text x={CANVAS_W-PAD.r+2} y={ly-2} fontSize="7" fill={l.color} fontWeight="700">{l.label}</text>
              </g>;
            })}

            {/* FVG zones */}
            {showFvg && fvgZones.map((g, i) => {
              const gy1 = pyC(g.hi), gy2 = pyC(g.lo);
              if (gy1 > CANVAS_H - PAD.b || gy2 < PAD.t) return null;
              return <rect key={`fvg${i}`} x={PAD.l} y={gy1} width={chartW} height={Math.max(1, gy2 - gy1)} fill={g.bull?"#50fa7b":"#ff5555"} opacity={.07}/>;
            })}

            {/* Premium/discount zone */}
            {showPremDisc && premDiscZone.premium > 0 && (() => {
              const py1 = pyC(premDiscZone.premium), pymid = pyC(premDiscZone.mid), py2 = pyC(premDiscZone.discount);
              return <>
                <rect x={PAD.l} y={py1} width={chartW} height={Math.max(0,pymid-py1)} fill="#ff555506"/>
                <rect x={PAD.l} y={pymid} width={chartW} height={Math.max(0,py2-pymid)} fill="#50fa7b06"/>
                <line x1={PAD.l} x2={CANVAS_W-PAD.r} y1={pymid} y2={pymid} stroke="#f1fa8c" strokeWidth=".4" strokeDasharray="3,5" opacity={.4}/>
              </>;
            })()}

            {/* Stop zones */}
            {stopZones.map((z, i) => {
              const sy = pyC(z.price);
              if (sy < PAD.t || sy > CANVAS_H - PAD.b) return null;
              return <g key={i}>
                <line x1={PAD.l} x2={CANVAS_W-PAD.r} y1={sy} y2={sy} stroke={z.type==="buy_stops"?"#50fa7b":"#ff5555"} strokeWidth="1" strokeDasharray="4,3"/>
                <text x={PAD.l+3} y={sy-2} fontSize="7" fill={z.type==="buy_stops"?"#50fa7b":"#ff5555"}>{z.label}</text>
              </g>;
            })}

            {/* Position entry line */}
            {position.size > 0 && (() => {
              const ly = pyC(position.avgPrice);
              if (ly < PAD.t || ly > CANVAS_H - PAD.b) return null;
              const dir = position.direction > 0;
              return <g>
                <line x1={PAD.l} x2={CANVAS_W-PAD.r} y1={ly} y2={ly} stroke={dir?"#50fa7b":"#ff5555"} strokeWidth="1.2" strokeDasharray="6,3"/>
                <text x={CANVAS_W-PAD.r+2} y={ly+3} fontSize="7" fill={dir?"#50fa7b":"#ff5555"} fontWeight="700">{dir?"L":"S"}{position.size}@{fmtS(position.avgPrice,instrument)}</text>
              </g>;
            })()}

            {/* R:R lines */}
            {rrTarget.active && (() => {
              const tpY = pyC(rrTarget.takeProfit), slY = pyC(rrTarget.stopLoss);
              return <>
                {tpY >= PAD.t && tpY <= CANVAS_H-PAD.b && <><line x1={PAD.l} x2={CANVAS_W-PAD.r} y1={tpY} y2={tpY} stroke="#50fa7b" strokeWidth=".8" strokeDasharray="2,2"/><text x={CANVAS_W-PAD.r+2} y={tpY-1} fontSize="7" fill="#50fa7b">TP</text></>}
                {slY >= PAD.t && slY <= CANVAS_H-PAD.b && <><line x1={PAD.l} x2={CANVAS_W-PAD.r} y1={slY} y2={slY} stroke="#ff5555" strokeWidth=".8" strokeDasharray="2,2"/><text x={CANVAS_W-PAD.r+2} y={slY+8} fontSize="7" fill="#ff5555">SL</text></>}
              </>;
            })()}

            {/* Structure marks */}
            {showStructure && structureMarks.filter(m => {
              // Map structure mark idx to visC idx
              const offset = Math.max(0, candles.length - chartZoom - chartOffset);
              const relIdx = m.idx - offset;
              return relIdx >= 0 && relIdx < visC.length;
            }).map((m, i) => {
              const offset = Math.max(0, candles.length - chartZoom - chartOffset);
              const relIdx = m.idx - offset;
              const col = m.type==="HH"?"#50fa7b":m.type==="HL"?"#8be9fd":m.type==="LH"?"#ffb86c":"#ff5555";
              const isH = m.type==="HH"||m.type==="LH";
              return <text key={i} x={pxC(relIdx)-4} y={pyC(m.price)+(isH?-4:9)} fontSize="7" fill={col} fontWeight="700">{m.type}</text>;
            })}

            {/* CANDLES */}
            {visC.map((c, i) => {
              const x = pxC(i);
              const isBull = c.close >= c.open;
              const col = isBull ? "#26a641" : "#e74c3c";
              const bTop = pyC(Math.max(c.open, c.close));
              const bBot = pyC(Math.min(c.open, c.close));
              const bH  = Math.max(1, bBot - bTop);
              const bvPct = c.buyVol / (c.volume || 1);
              const isHovered = hoveredCandle === c;
              return (
                <g key={i}>
                  {/* Volume delta bg tint */}
<rect x={x-cW/2} y={bTop} width={cW} height={bH} fill={bvPct>.6?"#50fa7b":(bvPct<.4?"#ff5555":"transparent")} opacity={.12}/>
                  {/* Wick */}
                  <line x1={x} x2={x} y1={pyC(c.high)} y2={pyC(c.low)} stroke={col} strokeWidth=".8"/>
                  {/* Body */}
                  <rect x={x-cW/2} y={bTop} width={cW} height={bH} fill={col} opacity={isHovered?1:.82}/>
                  {/* Footprint split */}
                  {showFootprint && bH > 4 && <>
                    <rect x={x-cW/2} y={bTop} width={cW*bvPct} height={bH} fill="#50fa7b" opacity={.25}/>
                    <rect x={x-cW/2+cW*bvPct} y={bTop} width={cW*(1-bvPct)} height={bH} fill="#ff5555" opacity={.25}/>
                  </>}
                </g>
              );
            })}

            {/* Volume histogram at bottom */}
            {(() => {
              const volH = 20, volY = CANVAS_H - PAD.b - volH;
              const maxVol = Math.max(...visC.map(c => c.volume), 1);
              return visC.map((c, i) => {
                const x = pxC(i), h = (c.volume / maxVol) * volH;
                return <rect key={`vol${i}`} x={x-cW/2} y={volY+volH-h} width={cW} height={h} fill={c.close>=c.open?"#26a641":"#e74c3c"} opacity={.35}/>;
              });
            })()}

            {/* Cumulative delta sub-chart */}
            {showCumDelta && cumDeltaData.length > 1 && (() => {
              const offset = Math.max(0, candles.length - chartZoom - chartOffset);
              const cdVis = cumDeltaData.slice(offset, offset + visC.length);
              if (cdVis.length < 2) return null;
              const cdVals = cdVis.map(d => d.cum);
              const cdMin = Math.min(...cdVals), cdMax = Math.max(...cdVals), cdRange = cdMax - cdMin || 1;
              const cdH = 22, cdY = CANVAS_H - PAD.b;
              const cdPts = cdVis.map((d, i) => `${pxC(i)},${cdY + cdH - ((d.cum - cdMin) / cdRange) * cdH}`).join(" ");
              const zeroCross = cdVals[cdVals.length-1] > 0;
              return <g>
                <rect x={PAD.l} y={cdY} width={chartW} height={cdH} fill="#0a0b0f" opacity={.8}/>
                <line x1={PAD.l} x2={CANVAS_W-PAD.r} y1={cdY} y2={cdY} stroke="#313244" strokeWidth=".5"/>
                <polyline points={cdPts} fill="none" stroke={zeroCross?"#50fa7b":"#ff5555"} strokeWidth="1.2"/>
                <text x={PAD.l+2} y={cdY+8} fontSize="6" fill="#45475a">CUM Δ</text>
              </g>;
            })()}

            {/* Anchored VWAP */}
            {anchoredVwap && (() => {
              const startIdx = Math.max(0, anchoredVwap.idx - (candles.length - visC.length - chartOffset));
              if (startIdx >= visC.length) return null;
              let cumPV = 0, cumV = 0;
              const vwapPts = visC.slice(startIdx).map((c, i) => {
                cumPV += (c.high + c.low + c.close) / 3 * c.volume; cumV += c.volume;
                return `${pxC(startIdx + i)},${pyC(cumPV / Math.max(1, cumV))}`;
              });
              return vwapPts.length > 1 ? <polyline points={vwapPts.join(" ")} fill="none" stroke="#bd93f9" strokeWidth="1.2" strokeDasharray="3,2" opacity={.9}/> : null;
            })()}

            {/* TPO Market Profile */}
            {showTpo && (() => {
              const hiP = Math.max(...visC.map(c=>c.high)), loP = Math.min(...visC.map(c=>c.low));
              const bins = 15, step = (hiP - loP) / bins;
              const tpoBins = Array.from({length:bins},(_,i)=>({lo:loP+i*step,hi:loP+(i+1)*step,count:0}));
              visC.forEach(c => tpoBins.forEach(b => { if(c.high>=b.lo&&c.low<=b.hi) b.count++; }));
              const maxT = Math.max(...tpoBins.map(b=>b.count),1);
              const poc = tpoBins.reduce((a,b)=>b.count>a.count?b:a,tpoBins[0]);
              return tpoBins.map((b,i)=>{
                const y1=pyC(b.hi),y2=pyC(b.lo),bh=Math.max(1,y2-y1);
                const w = (b.count/maxT)*20;
                return <rect key={`tpo${i}`} x={CANVAS_W-PAD.r-w} y={y1} width={w} height={bh} fill={b===poc?"#f1fa8c":"#89b4fa"} opacity={b===poc?0.9:0.35}/>;
              });
            })()}

            {/* User drawn annotations */}
            {drawings.map((d, i) => (
              d.type === "line"
                ? <line key={i} x1={d.x1} y1={d.y1} x2={d.x2} y2={d.y2} stroke={d.color} strokeWidth="1.2" strokeDasharray="4,2" opacity={.85}/>
                : <rect key={i} x={Math.min(d.x1,d.x2)} y={Math.min(d.y1,d.y2)} width={Math.abs(d.x2-d.x1)} height={Math.abs(d.y2-d.y1)} fill={d.color+"15"} stroke={d.color} strokeWidth=".8" opacity={.7}/>
            ))}

            {/* Draw preview */}
            {drawMode && drawStart && crosshair && (
              drawMode === "line"
                ? <line x1={drawStart.x} y1={drawStart.y} x2={crosshair.x} y2={crosshair.y} stroke="#89b4fa" strokeWidth="1" strokeDasharray="3,2" opacity={.6}/>
                : <rect x={Math.min(drawStart.x,crosshair.x)} y={Math.min(drawStart.y,crosshair.y)} width={Math.abs(crosshair.x-drawStart.x)} height={Math.abs(crosshair.y-drawStart.y)} fill="#89b4fa10" stroke="#89b4fa" strokeWidth=".8" opacity={.7}/>
            )}

            {/* ── CROSSHAIR ── */}
            {crosshair && <>
              <line x1={crosshair.x} x2={crosshair.x} y1={PAD.t} y2={CANVAS_H-PAD.b} stroke="#45475a" strokeWidth=".6" strokeDasharray="3,3" pointerEvents="none"/>
              <line x1={PAD.l} x2={CANVAS_W-PAD.r} y1={crosshair.y} y2={crosshair.y} stroke="#45475a" strokeWidth=".6" strokeDasharray="3,3" pointerEvents="none"/>
              {/* Price label on Y axis */}
              <rect x={CANVAS_W-PAD.r} y={crosshair.y-7} width={PAD.r-2} height={13} fill="#1e1e2e" rx={2}/>
              <text x={CANVAS_W-PAD.r+3} y={crosshair.y+3} fontSize="7" fill="#cdd6f4" fontWeight="600">{fmtS(crosshair.price,instrument)}</text>
              {/* Tooltip */}
              {crosshair.candle && (() => {
                const c = crosshair.candle;
                const tx = crosshair.x > CANVAS_W/2 ? crosshair.x - 160 : crosshair.x + 6;
                const ty = Math.max(PAD.t, Math.min(crosshair.y - 40, CANVAS_H - PAD.b - 70));
                return <foreignObject x={tx} y={ty} width={155} height={72}>
                  <div style={{background:"rgba(24,24,37,.97)",border:"1px solid #313244",borderRadius:3,padding:"4px 7px",fontSize:8.5,color:"#cdd6f4",lineHeight:1.5}}>
                    <div style={{color:"#6c7086"}}>O:<span style={{color:"#cdd6f4"}}>{fmtS(c.open,instrument)}</span> H:<span style={{color:"#50fa7b"}}>{fmtS(c.high,instrument)}</span></div>
                    <div style={{color:"#6c7086"}}>L:<span style={{color:"#ff5555"}}>{fmtS(c.low,instrument)}</span> C:<span style={{color:"#cdd6f4"}}>{fmtS(c.close,instrument)}</span></div>
                    <div style={{color:"#6c7086"}}>Vol:<span style={{color:"#f1fa8c"}}>{c.volume.toFixed(0)}</span></div>
                    <div style={{display:"flex",gap:4}}>
                      <span style={{color:"#50fa7b"}}>▲{((c.buyVol/c.volume)*100).toFixed(0)}%</span>
                      <span style={{color:"#ff5555"}}>▼{((c.sellVol/c.volume)*100).toFixed(0)}%</span>
                    </div>
                  </div>
                </foreignObject>;
              })()}
            </>}
          </svg>

          {/* Phase bar */}
          <div style={{display:"flex",gap:3,marginTop:3,flexWrap:"wrap",alignItems:"center"}}>
            <div className="lbl" style={{marginBottom:0,marginRight:2}}>PHASE:</div>
            {WYCKOFF_PHASES.map(p => (
              <button key={p.id} className="btn" onClick={()=>setPhase(p.id)} style={{fontSize:8,padding:"1px 5px",borderColor:phase===p.id?p.color:undefined,color:phase===p.id?p.color:undefined,background:phase===p.id?p.color+"15":undefined}}>{p.id}</button>
            ))}
          </div>
          {currentPhase && <div style={{marginTop:3,padding:"3px 7px",background:currentPhase.color+"12",border:`1px solid ${currentPhase.color}30`,borderRadius:3,fontSize:9,color:currentPhase.color}}>◆ {currentPhase.label}: {currentPhase.desc}</div>}
        </div>

        {/* ── ORDER BOOK ── */}
        <div style={{borderRight:"1px solid #313244",padding:"6px 8px"}}>
          <div className="lbl" style={{marginBottom:4}}>Order Book</div>
          {orderBook.asks.slice().reverse().slice(0,8).map((a,i)=>{
            const mx=Math.max(...orderBook.asks.map(x=>x.size));
            return <div key={i} className="grid-row" style={{marginBottom:1}}>
              <div className="depth-bg" style={{width:`${(a.size/mx)*100}%`,background:"#ff5555"}}/>
              <span style={{color:"#ff5555",fontSize:9,flex:1,zIndex:1}}>{fmtS(a.price,instrument)}</span>
              <span style={{color:"#6c7086",fontSize:9,zIndex:1}}>{a.size}</span>
            </div>;
          })}
          <div style={{textAlign:"center",padding:"2px 0",color:"#89b4fa",fontSize:11,fontWeight:700,borderTop:"1px solid #313244",borderBottom:"1px solid #313244",margin:"2px 0"}}>{fmtS(currentPrice,instrument)}</div>
          {orderBook.bids.slice(0,8).map((b,i)=>{
            const mx=Math.max(...orderBook.bids.map(x=>x.size));
            return <div key={i} className="grid-row" style={{marginBottom:1}}>
              <div className="depth-bg" style={{width:`${(b.size/mx)*100}%`,background:"#50fa7b"}}/>
              <span style={{color:"#50fa7b",fontSize:9,flex:1,zIndex:1}}>{fmtS(b.price,instrument)}</span>
              <span style={{color:"#6c7086",fontSize:9,zIndex:1}}>{b.size}</span>
            </div>;
          })}
          <div style={{marginTop:6}}>
            <div className="lbl">Trapped</div>
            <div style={{display:"flex",justifyContent:"space-between",marginTop:2}}>
              <span style={{color:"#50fa7b",fontSize:9}}>🟢 {trapped.buyers}</span>
              <span style={{color:"#ff5555",fontSize:9}}>{trapped.sellers} 🔴</span>
            </div>
          </div>
          {/* Bid/Ask imbalance bar */}
          <div style={{marginTop:6}}>
            <div className="lbl">Buy/Sell Imbalance</div>
            <div style={{height:5,background:"#313244",borderRadius:2,overflow:"hidden",display:"flex",marginTop:3}}>
              <div style={{width:`${imbalanceRatio*100}%`,background:"#50fa7b",transition:"width .3s"}}/>
              <div style={{flex:1,background:"#ff5555"}}/>
            </div>
            <div style={{display:"flex",justifyContent:"space-between",fontSize:8,color:"#6c7086",marginTop:1}}>
              <span style={{color:"#50fa7b"}}>{(imbalanceRatio*100).toFixed(0)}%</span>
              <span style={{color:"#ff5555"}}>{((1-imbalanceRatio)*100).toFixed(0)}%</span>
            </div>
          </div>
        </div>

        {/* ── TIME & SALES ── */}
        <div style={{padding:"6px 8px"}}>
          <div className="lbl" style={{marginBottom:4}}>Time & Sales</div>
          {tickData.slice(0,22).map((t,i)=>(
            <div key={i} style={{display:"flex",justifyContent:"space-between",marginBottom:1,opacity:1-i*0.04}}>
              <span style={{color:t.side==="B"?"#50fa7b":"#ff5555",fontSize:8}}>{t.side}</span>
              <span style={{color:"#cdd6f4",fontSize:8}}>{fmtS(t.price,instrument)}</span>
              <span style={{color:t.size>300?"#f1fa8c":"#6c7086",fontSize:8,fontWeight:t.size>300?700:400}}>{t.size}</span>
            </div>
          ))}
        </div>
      </div>

      {/* ══ BOTTOM PANELS ══ */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr"}}>

        {/* ── LEFT: TABBED PANEL ── */}
        <div style={{borderRight:"1px solid #313244"}}>
          <div style={{display:"flex",borderBottom:"1px solid #313244",background:"#181825",flexWrap:"wrap"}}>
            {[["console","⚙ Console"],["intel","🧠 Intel"],["risk","💰 Risk"],["intent","📋 Intent"],["participants","⚔️ Rivals"],["mtf","📊 MTF"],["macro","📅 Macro"],["darkpool","🌑 Dark Pool"],["terminal","🖥 Terminal"]].map(([id,label])=>(
              <button key={id} className={`tab ${activePanel===id?"on":""}`} onClick={()=>setActivePanel(id)}>{label}</button>
            ))}
          </div>

          {/* Console */}
          {activePanel==="console"&&(
            <div style={{padding:8}}>
              <div style={{display:"flex",gap:6,alignItems:"center",marginBottom:6,flexWrap:"wrap"}}>
                <div><div className="lbl">Exec Method</div><select value={execMethod} onChange={e=>setExecMethod(e.target.value)}><option>TWAP</option><option>VWAP</option><option>ICEBERG</option><option>MARKET</option></select></div>
                <div><div className="lbl">Size</div><input type="number" value={orderSize} min={1} max={1000} onChange={e=>setOrderSize(Number(e.target.value))}/></div>
                <div><div className="lbl">Position</div><div style={{fontSize:9,color:position.size>0?(position.direction>0?"#50fa7b":"#ff5555"):"#6c7086"}}>{position.size>0?`${position.direction>0?"LONG":"SHORT"} ${position.size} @ ${fmtS(position.avgPrice,instrument)}`:"FLAT"}</div></div>
                {position.size>0&&<div><div className="lbl">Unreal. P&L</div><div style={{fontSize:9,fontWeight:700,color:unrealizedPnl>=0?"#50fa7b":"#ff5555"}}>{unrealizedPnl>=0?"+":""}${unrealizedPnl.toFixed(0)}</div></div>}
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:4,marginBottom:5}}>
                <button className="btn buy" onClick={()=>executeAction("BUY")}>🟢 BUY <span className="kbd">B</span></button>
                <button className="btn sell" onClick={()=>executeAction("SELL")}>🔴 SELL <span className="kbd">S</span></button>
                <button className="btn stealth" onClick={()=>executeAction("ICEBERG")}>🧊 ICEBERG <span className="kbd">I</span></button>
              </div>
              {position.size>0&&<div style={{marginBottom:5}}>
                <button className="btn" onClick={()=>flattenPosition("MANUAL_FLAT")} style={{width:"100%",borderColor:"#ff79c6",color:"#ff79c6",fontSize:10,padding:"4px 0",fontWeight:700}}>⚡ FLATTEN {position.direction>0?"LONG":"SHORT"} {position.size} <span className="kbd">F</span></button>
              </div>}
              <div className="lbl" style={{marginBottom:3}}>Trap Operations</div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:3,marginBottom:5}}>
                <button className="btn trap" onClick={()=>executeAction("SPOOF_BID")}>👻 SPOOF BID <span className="kbd">Q</span></button>
                <button className="btn trap" onClick={()=>executeAction("SPOOF_ASK")}>👻 SPOOF ASK <span className="kbd">W</span></button>
                <button className="btn trap" onClick={()=>executeAction("STOP_HUNT_HIGH")}>🎯 HUNT HIGHS <span className="kbd">H</span></button>
                <button className="btn trap" onClick={()=>executeAction("STOP_HUNT_LOW")}>🎯 HUNT LOWS <span className="kbd">L</span></button>
                <button className="btn trap" onClick={()=>executeAction("UPTHRUST")}>🔺 UPTHRUST <span className="kbd">U</span></button>
                <button className="btn trap" onClick={()=>executeAction("SPRING")}>🔻 SPRING <span className="kbd">P</span></button>
              </div>
              <div className="lbl" style={{marginBottom:3}}>Stealth Ops</div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:3}}>
                <button className="btn stealth" onClick={()=>executeAction("ABSORPTION")}>🌊 ABSORB <span className="kbd">A</span></button>
                <button className="btn stealth" onClick={()=>executeAction("TWAP")}>⏱ TWAP EXEC</button>
              </div>
            </div>
          )}

          {/* Intel */}
          {activePanel==="intel"&&(
            <div style={{padding:8,display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              <div>
                <div className="lbl">Volume Delta</div>
                <div style={{marginTop:4}}>
                  <div style={{display:"flex",justifyContent:"space-between",marginBottom:2}}>
                    <span style={{fontSize:9,color:"#50fa7b"}}>BUY {buyVolPct.toFixed(0)}%</span>
                    <span style={{fontSize:9,color:"#ff5555"}}>SELL {(100-buyVolPct).toFixed(0)}%</span>
                  </div>
                  <div style={{height:7,background:"#313244",borderRadius:2,overflow:"hidden",display:"flex"}}>
                    <div style={{width:`${buyVolPct}%`,background:"#50fa7b",transition:"width .4s"}}/>
                    <div style={{flex:1,background:"#ff5555"}}/>
                  </div>
                  <div style={{textAlign:"center",marginTop:2,fontSize:9,color:buyVolPct>55?"#50fa7b":buyVolPct<45?"#ff5555":"#ffb86c",fontWeight:600}}>{buyVolPct>55?"BUYING":buyVolPct<45?"SELLING":"BALANCED"}</div>
                </div>
                <div style={{marginTop:8}}>
                  <div className="lbl">Retail Sentiment</div>
                  <div style={{height:6,background:"#313244",borderRadius:2,overflow:"hidden",marginTop:4}}>
                    <div style={{width:`${sentiment}%`,height:"100%",background:sentColor,transition:"width .5s"}}/>
                  </div>
                  <div style={{textAlign:"center",marginTop:2,fontSize:9,color:sentColor,fontWeight:600}}>{sentiment_label} ({sentiment.toFixed(0)})</div>
                </div>
                <div style={{marginTop:8}}>
                  <div className="lbl">Order Flow Imbalance</div>
                  <div style={{height:5,background:"#313244",borderRadius:2,overflow:"hidden",marginTop:4,display:"flex"}}>
                    <div style={{width:`${imbalanceRatio*100}%`,height:"100%",background:"#89b4fa",transition:"all .3s"}}/>
                  </div>
                  <div style={{textAlign:"center",marginTop:2,fontSize:9,color:"#89b4fa"}}>{imbalanceRatio>.6?"BUYERS AGGRESSIVE":imbalanceRatio<.4?"SELLERS AGGRESSIVE":"BALANCED"}</div>
                </div>
              </div>
              <div>
                <div className="lbl">COT Positioning</div>
                {[{label:"OPERATOR",value:cotData.operator,color:"#f1fa8c"},{label:"RETAIL",value:cotData.retail,color:"#ff5555"},{label:"INSTITUTIONAL",value:cotData.institutional,color:"#8be9fd"}].map(row=>(
                  <div key={row.label} style={{marginTop:7}}>
                    <div style={{display:"flex",justifyContent:"space-between",marginBottom:2}}>
                      <span style={{fontSize:8,color:row.color}}>{row.label}</span>
                      <span style={{fontSize:8,color:row.value>=0?"#50fa7b":"#ff5555",fontWeight:600}}>{row.value>=0?"+":""}{row.value.toFixed(0)}%</span>
                    </div>
                    <div style={{height:5,background:"#313244",borderRadius:2,overflow:"hidden",display:"flex"}}>
                      <div style={{width:"50%",display:"flex",justifyContent:"flex-end"}}>{row.value<0&&<div style={{width:`${Math.min(100,Math.abs(row.value))}%`,background:"#ff5555",transition:"width .5s"}}/>}</div>
                      <div style={{width:"50%"}}>{row.value>=0&&<div style={{width:`${Math.min(100,row.value)}%`,background:row.color,transition:"width .5s"}}/>}</div>
                    </div>
                  </div>
                ))}
                <div style={{marginTop:10}}>
                  <div className="lbl">Market Structure</div>
                  <div style={{marginTop:4,maxHeight:70,overflowY:"auto"}}>
                    {structureMarks.slice(-5).reverse().map((m,i)=>{
                      const col=m.type==="HH"?"#50fa7b":m.type==="HL"?"#8be9fd":m.type==="LH"?"#ffb86c":"#ff5555";
                      return <div key={i} style={{display:"flex",justifyContent:"space-between",marginBottom:2,padding:"1px 4px",border:`1px solid ${col}30`,borderRadius:2}}>
                        <span style={{color:col,fontSize:9,fontWeight:700}}>{m.type}</span>
                        <span style={{color:"#6c7086",fontSize:8}}>{fmtS(m.price,instrument)}</span>
                      </div>;
                    })}
                    {structureMarks.length===0&&<div style={{color:"#45475a",fontSize:9}}>Detecting structure...</div>}
                  </div>
                </div>
              </div>
              <div style={{gridColumn:"1/-1"}}>
                <div className="lbl">Volume Profile (Session)</div>
                <div style={{display:"flex",gap:1,marginTop:4,height:28,alignItems:"flex-end"}}>
                  {volProfile.map((v,i)=>{
                    const h=(v.vol/maxVolP)*26, isPOC=v.vol===maxVolP;
                    return <div key={i} title={`${fmtS(v.price,instrument)}: ${v.vol.toFixed(0)}`} style={{flex:1,height:h,background:isPOC?"#f1fa8c":"#89b4fa44",borderRadius:"1px 1px 0 0",minHeight:1}}/>;
                  })}
                </div>
              </div>
              {trapResults.length>0&&<div style={{gridColumn:"1/-1"}}>
                <div className="lbl" style={{marginBottom:3,marginTop:6}}>Trap Success Ratings</div>
                {trapResults.map((r,i)=>{
                  const pct=Math.round(r.trapped/Math.max(1,r.trapped+r.escaped)*100);
                  return <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"2px 6px",marginBottom:2,background:"#0a0b0f",borderRadius:2,borderLeft:`2px solid ${pct>75?"#50fa7b":pct>50?"#ffb86c":"#ff5555"}`}}>
                    <span style={{fontSize:8,color:"#6c7086",minWidth:60}}>{r.action}</span>
                    <div style={{flex:1,height:4,background:"#313244",borderRadius:2,overflow:"hidden",margin:"0 6px"}}><div style={{width:`${pct}%`,height:"100%",background:pct>75?"#50fa7b":pct>50?"#ffb86c":"#ff5555"}}/></div>
                    <span style={{fontSize:8,color:"#50fa7b",minWidth:22}}>+{r.trapped}</span>
                    <span style={{fontSize:8,color:"#ff5555",minWidth:22}}>-{r.escaped}</span>
                    <span style={{fontSize:9,minWidth:24}}>{r.rating}</span>
                  </div>;
                })}
              </div>}
            </div>
          )}

          {/* Risk */}
          {activePanel==="risk"&&(
            <div style={{padding:8}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
                <div>
                  <div className="lbl" style={{marginBottom:4}}>Leverage</div>
                  <div style={{display:"flex",gap:3,flexWrap:"wrap",marginBottom:8}}>
                    {LEVERAGE_OPTIONS.map(lv=>(
                      <button key={lv} className={`btn lev ${leverage===lv?"active":""}`} onClick={()=>setLeverage(lv)}>{lv}x</button>
                    ))}
                  </div>
                  <div className="lbl">Margin Used</div>
                  <div style={{fontSize:13,fontWeight:700,color:marginRatio<150?"#ff5555":marginRatio<250?"#ffb86c":"#50fa7b",marginBottom:4}}>{fmtK(marginUsed)}</div>
                  <div style={{fontSize:9,color:"#6c7086",marginBottom:6}}>Margin ratio: <span style={{color:marginRatio<150?"#ff5555":"#50fa7b"}}>{isFinite(marginRatio)?marginRatio.toFixed(0):"-"}%</span></div>
                  <div className="lbl">Slippage</div>
                  <div style={{display:"flex",alignItems:"center",gap:6,marginTop:3}}>
                    <div style={{width:28,height:14,background:slippageEnabled?"#89b4fa30":"#313244",borderRadius:7,cursor:"pointer",position:"relative",border:`1px solid ${slippageEnabled?"#89b4fa":"#313244"}`,transition:"all .2s"}} onClick={()=>setSlippageEnabled(s=>!s)}>
                      <div style={{position:"absolute",top:1,left:slippageEnabled?13:1,width:10,height:10,borderRadius:5,background:slippageEnabled?"#89b4fa":"#45475a",transition:"left .2s"}}/>
                    </div>
                    <span style={{fontSize:9,color:slippageEnabled?"#89b4fa":"#45475a"}}>{slippageEnabled?"ON":"OFF"}</span>
                  </div>
                  <div style={{marginTop:8}}>
                    <div className="lbl">Max DD Limit</div>
                    <div style={{display:"flex",alignItems:"center",gap:6,marginTop:3}}>
                      <input type="range" min={5} max={80} value={maxDrawdown} onChange={e=>setMaxDrawdown(Number(e.target.value))} style={{flex:1}}/>
                      <span style={{fontSize:10,color:"#ff5555",fontWeight:600,minWidth:30}}>{maxDrawdown}%</span>
                    </div>
                    <div style={{fontSize:8,color:"#6c7086"}}>Auto-flatten if equity drops {maxDrawdown}% from peak</div>
                  </div>
                </div>
                <div>
                  <div className="lbl" style={{marginBottom:4}}>R:R Calculator</div>
                  {[{label:"Entry",key:"entry"},{label:"Stop Loss",key:"stopLoss"},{label:"Take Profit",key:"takeProfit"}].map(field=>(
                    <div key={field.key} style={{marginBottom:5}}>
                      <div className="lbl">{field.label}</div>
                      <input type="number" step={INSTRUMENTS[instrument].pip} value={rrTarget[field.key]||""} onChange={e=>{ const v=Number(e.target.value); setRrTarget(r=>{ const n={...r,[field.key]:v}; if(n.entry&&n.stopLoss&&n.takeProfit){ const risk=Math.abs(n.entry-n.stopLoss),reward=Math.abs(n.takeProfit-n.entry); n.rr=risk>0?reward/risk:0; } return n; }); }} style={{width:"100%",boxSizing:"border-box"}}/>
                    </div>
                  ))}
                  <div style={{background:"#181825",borderRadius:3,padding:"6px 8px",textAlign:"center",border:`1px solid ${(rrTarget.rr||0)>=2?"#50fa7b":(rrTarget.rr||0)>=1?"#ffb86c":"#ff5555"}40`}}>
                    <div className="lbl">Risk:Reward</div>
                    <div style={{fontSize:18,fontWeight:700,color:(rrTarget.rr||0)>=2?"#50fa7b":(rrTarget.rr||0)>=1?"#ffb86c":"#ff5555"}}>{rrTarget.rr?`${rrTarget.rr.toFixed(2)}:1`:"—"}</div>
                    <div style={{fontSize:8,color:"#6c7086",marginTop:2}}>{(rrTarget.rr||0)>=3?"EXCELLENT":(rrTarget.rr||0)>=2?"GOOD":(rrTarget.rr||0)>=1?"ACCEPTABLE":"UNFAVORABLE"}</div>
                  </div>
                  <div style={{marginTop:6}}>
                    <div className="lbl">Funding Accrued</div>
                    <div style={{fontSize:11,fontWeight:600,color:fundingAccrued>=0?"#50fa7b":"#ff5555",marginTop:2}}>{fundingAccrued>=0?"+":""}${fundingAccrued.toFixed(2)}</div>
                  </div>
                </div>
              </div>
              <div style={{marginTop:8}}>
                <div style={{display:"flex",justifyContent:"space-between",marginBottom:2}}>
                  <div className="lbl">Drawdown from Peak</div>
                  <span style={{fontSize:9,color:drawdownPct>20?"#ff5555":drawdownPct>10?"#ffb86c":"#50fa7b",fontWeight:700}}>{drawdownPct.toFixed(1)}% <span style={{color:"#6c7086",fontWeight:400}}>(max: {maxDrawdownHit.toFixed(1)}%)</span></span>
                </div>
                <div className="bar"><div className="bar-fill" style={{width:`${Math.min(100,drawdownPct)}%`,background:drawdownPct>20?"#ff5555":drawdownPct>10?"#ffb86c":"#50fa7b"}}/></div>
              </div>
            </div>
          )}

          {/* Intent */}
          {activePanel==="intent"&&(
            <div style={{padding:8}}>
              <div className="lbl" style={{marginBottom:6}}>Composite Man Intent Log</div>
              <div style={{height:200,overflowY:"auto"}}>
                {intentLog.map((entry,i)=>(
                  <div key={i} style={{marginBottom:5,padding:"4px 7px",background:"#181825",borderLeft:"2px solid #bd93f9",borderRadius:"0 3px 3px 0",opacity:1-i*0.04}}>
                    <div style={{color:"#45475a",fontSize:8,marginBottom:1}}>{entry.time}</div>
                    <div style={{color:"#d0aeff",fontSize:9,lineHeight:1.4}}>{entry.msg}</div>
                  </div>
                ))}
                {intentLog.length===0&&<div style={{color:"#45475a",fontSize:9}}>Execute actions to reveal operator intent...</div>}
              </div>
            </div>
          )}

          {/* Participants */}
          {activePanel==="participants"&&(
            <div style={{padding:8}}>
              <div className="lbl" style={{marginBottom:6}}>⚔️ Live Participant Positions</div>
              {Object.entries(participants).map(([key,p])=>(
                <div key={key} style={{background:"#181825",borderRadius:3,padding:"6px 9px",border:`1px solid ${p.color}30`,marginBottom:5}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                    <span style={{fontSize:10,color:p.color,fontWeight:600}}>{p.emoji} {p.label}</span>
                    <span style={{fontSize:9,color:p.net>0?"#50fa7b":p.net<0?"#ff5555":"#6c7086",fontWeight:600}}>{p.net>0?"LONG":"SHORT"} {Math.abs(p.net)}</span>
                  </div>
                  <div style={{display:"flex",gap:10,marginBottom:3}}>
                    <div style={{flex:1}}>
                      <div className="lbl">Exposure</div>
                      <div style={{height:5,background:"#313244",borderRadius:2,width:"100%",overflow:"hidden",display:"flex",marginTop:2}}>
                        <div style={{width:"50%",display:"flex",justifyContent:"flex-end"}}>{p.net<0&&<div style={{width:`${Math.min(100,Math.abs(p.net)/4)}%`,background:"#ff5555"}}/>}</div>
                        <div style={{width:"50%"}}>{p.net>=0&&<div style={{width:`${Math.min(100,p.net/4)}%`,background:p.color}}/>}</div>
                      </div>
                    </div>
                    <div>
                      <div className="lbl">Stress</div>
                      <div style={{height:5,background:"#313244",borderRadius:2,width:60,overflow:"hidden",marginTop:2}}>
                        <div style={{width:`${p.stress}%`,height:"100%",background:p.stress>70?"#ff5555":p.stress>40?"#ffb86c":"#50fa7b",transition:"width .5s"}}/>
                      </div>
                      <div style={{fontSize:8,color:p.stress>70?"#ff5555":p.stress>40?"#ffb86c":"#50fa7b"}}>{p.stress.toFixed(0)}%</div>
                    </div>
                    <div><div className="lbl">Stopped</div><div style={{fontSize:11,color:"#ff5555",fontWeight:700}}>{p.stopped}</div></div>
                  </div>
                </div>
              ))}
              <div style={{marginTop:4}}>
                <div className="lbl" style={{marginBottom:4}}>Activity Log</div>
                <div style={{maxHeight:80,overflowY:"auto"}}>
                  {participantLog.map((e,i)=>(
                    <div key={i} style={{padding:"2px 5px",borderLeft:"2px solid #ffb86c",marginBottom:2,fontSize:8,color:"#ffb86c",opacity:1-i*0.08}}>
                      <span style={{color:"#45475a"}}>{e.time} </span>{e.msg}
                    </div>
                  ))}
                  {participantLog.length===0&&<div style={{color:"#45475a",fontSize:9}}>No events yet...</div>}
                </div>
              </div>
            </div>
          )}

          {/* MTF Panel with actual sparklines */}
          {activePanel==="mtf"&&(
            <div style={{padding:8}}>
              <div style={{marginBottom:8}}>
                <div className="lbl" style={{marginBottom:4}}>Multi-Timeframe Charts — Same Price History</div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:4}}>
                  {Object.keys(TF_CONFIG).map(tf=>{
                    const cs = mtfCandles[tf] || [];
                    if (cs.length < 2) return null;
                    const vis = cs.slice(-24);
                    const vals = vis.flatMap(c=>[c.high,c.low]);
                    const mn=Math.min(...vals),mx=Math.max(...vals),rng=mx-mn||1;
                    const w=140,h=44,pd=3;
                    const cw=(w-pd*2)/vis.length;
                    const pyS=p=>h-pd-((p-mn)/rng)*(h-pd*2);
                    const bias=vis[vis.length-1].close>vis[0].close?"BULL":"BEAR";
                    const isCurrent=tf===timeframe;
                    return (
                      <div key={tf} style={{background:"#181825",borderRadius:3,padding:"4px 6px",border:`1px solid ${isCurrent?"#89b4fa40":bias==="BULL"?"#50fa7b20":"#ff555520"}`,cursor:"pointer"}} onClick={()=>{ setTimeframe(tf); setChartOffset(0); }}>
                        <div style={{display:"flex",justifyContent:"space-between",marginBottom:2}}>
                          <span style={{fontSize:8,color:isCurrent?"#89b4fa":"#6c7086",fontWeight:700}}>{TF_CONFIG[tf].label}{isCurrent?" ◀":""}</span>
                          <span style={{fontSize:8,fontWeight:700,color:bias==="BULL"?"#50fa7b":"#ff5555"}}>{bias==="BULL"?"▲":"▼"} {bias}</span>
                        </div>
                        <svg width={w} height={h} style={{display:"block"}}>
                          {vis.map((c,i)=>{
                            const x=pd+i*cw+cw/2,isBull=c.close>=c.open,col=isBull?"#26a641":"#e74c3c";
                            const bt=pyS(Math.max(c.open,c.close)),bb=pyS(Math.min(c.open,c.close)),bh=Math.max(1,bb-bt);
                            return <g key={i}><line x1={x} x2={x} y1={pyS(c.high)} y2={pyS(c.low)} stroke={col} strokeWidth=".6"/><rect x={x-cw/2+.5} y={bt} width={Math.max(1,cw-1)} height={bh} fill={col}/></g>;
                          })}
                        </svg>
                        <div style={{fontSize:7,color:"#45475a",textAlign:"right"}}>{fmtS(vis[vis.length-1].close,instrument)}</div>
                      </div>
                    );
                  })}
                </div>
              </div>
              <div style={{background:"#181825",borderRadius:3,padding:"6px 9px",marginBottom:6}}>
                <div className="lbl" style={{marginBottom:3}}>Bias Alignment</div>
                {(()=>{
                  const biasVals=Object.values(mtfBias);
                  const bulls=biasVals.filter(b=>b==="BULLISH").length;
                  const bears=biasVals.filter(b=>b==="BEARISH").length;
                  const aligned=bulls===3||bears===3;
                  return <div>
                    <div style={{display:"flex",gap:4,marginBottom:4}}>
                      {Object.entries(mtfBias).map(([tf,bias])=>(
                        <div key={tf} style={{flex:1,textAlign:"center"}}>
                          <div style={{fontSize:7,color:"#6c7086"}}>{tf}</div>
                          <div style={{height:6,borderRadius:2,background:bias==="BULLISH"?"#50fa7b":bias==="BEARISH"?"#ff5555":"#ffb86c",marginTop:2}}/>
                        </div>
                      ))}
                    </div>
                    <div style={{fontSize:9,color:aligned?"#f1fa8c":"#6c7086",fontWeight:aligned?700:400}}>{aligned?(bulls===3?"⭐ FULL BULL ALIGNMENT":"⭐ FULL BEAR ALIGNMENT"):`Mixed: ${bulls} bull / ${bears} bear`}</div>
                  </div>;
                })()}
              </div>
              <div style={{marginBottom:6}}>
                <div className="lbl" style={{marginBottom:3}}>HTF Key Levels</div>
                {htfLevels.map((l,i)=>(
                  <div key={i} style={{display:"flex",justifyContent:"space-between",padding:"2px 6px",marginBottom:2,borderLeft:`2px solid ${l.color}`,background:`${l.color}08`,borderRadius:"0 2px 2px 0"}}>
                    <span style={{fontSize:9,color:l.color,fontWeight:600}}>{l.label}</span>
                    <span style={{fontSize:9,color:"#cdd6f4"}}>{fmtS(l.price,instrument)}</span>
                  </div>
                ))}
              </div>
              <div style={{background:"#181825",borderRadius:3,padding:"6px 9px",marginBottom:6}}>
                <div className="lbl" style={{marginBottom:3}}>Premium / Discount</div>
                {premDiscZone.premium>0&&<div>
                  <div style={{display:"flex",justifyContent:"space-between",marginBottom:4}}>
                    <div style={{textAlign:"center"}}><div style={{fontSize:8,color:"#ff5555"}}>PREMIUM</div><div style={{fontSize:10,color:"#ff5555",fontWeight:600}}>{fmtS(premDiscZone.premium,instrument)}</div></div>
                    <div style={{textAlign:"center"}}><div style={{fontSize:8,color:"#f1fa8c"}}>MID</div><div style={{fontSize:10,color:"#f1fa8c",fontWeight:600}}>{fmtS(premDiscZone.mid,instrument)}</div></div>
                    <div style={{textAlign:"center"}}><div style={{fontSize:8,color:"#50fa7b"}}>DISCOUNT</div><div style={{fontSize:10,color:"#50fa7b",fontWeight:600}}>{fmtS(premDiscZone.discount,instrument)}</div></div>
                  </div>
                  {(()=>{
                    const pos=clamp((currentPrice-premDiscZone.discount)/(premDiscZone.premium-premDiscZone.discount||1),0,1);
                    const inPrem=pos>0.5;
                    return <div>
                      <div style={{height:6,background:"linear-gradient(90deg,#50fa7b,#ffb86c,#ff5555)",borderRadius:3,position:"relative"}}>
                        <div style={{position:"absolute",top:-2,left:`${pos*100}%`,transform:"translateX(-50%)",width:4,height:10,background:"#cdd6f4",borderRadius:1}}/>
                      </div>
                      <div style={{textAlign:"center",marginTop:3,fontSize:9,color:inPrem?"#ff5555":"#50fa7b",fontWeight:600}}>{inPrem?"⬆ PREMIUM — sell/short":"⬇ DISCOUNT — buy/long"}</div>
                    </div>;
                  })()}
                </div>}
              </div>
              <div>
                <div className="lbl" style={{marginBottom:3}}>Fair Value Gaps</div>
                {fvgZones.length===0&&<div style={{color:"#45475a",fontSize:9}}>No FVGs detected</div>}
                {fvgZones.slice(-4).map((g,i)=>(
                  <div key={i} style={{display:"flex",justifyContent:"space-between",marginBottom:2,padding:"2px 6px",borderLeft:`2px solid ${g.bull?"#50fa7b":"#ff5555"}`,background:`${g.bull?"#50fa7b":"#ff5555"}08`,borderRadius:"0 2px 2px 0",fontSize:8}}>
                    <span style={{color:g.bull?"#50fa7b":"#ff5555"}}>{g.bull?"BULL FVG":"BEAR FVG"}</span>
                    <span style={{color:"#cdd6f4"}}>{fmtS(g.lo,instrument)} – {fmtS(g.hi,instrument)}</span>
                    <span style={{color:"#6c7086"}}>magnet</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Macro */}
          {activePanel==="macro"&&(
            <div style={{padding:8}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
                <div className="lbl">📅 Macro Calendar</div>
                {nextEvent&&<div style={{fontSize:9,color:nextEvent.color,fontWeight:600}}>NEXT: {nextEvent.name} in {nextEvent.countdown}s</div>}
              </div>
              {nextEvent&&<div style={{marginBottom:8}}>
                <div style={{height:5,background:"#313244",borderRadius:2,overflow:"hidden",marginBottom:3}}>
                  <div style={{width:`${Math.max(0,(1-(nextEvent.countdown/600))*100)}%`,height:"100%",background:nextEvent.color,transition:"width 1s linear"}}/>
                </div>
                <div style={{fontSize:8,color:"#45475a"}}>Impact: <span style={{color:nextEvent.color,fontWeight:600}}>{nextEvent.impact}</span></div>
              </div>}
              <div style={{display:"flex",flexDirection:"column",gap:4}}>
                {macroCalendar.map((ev,i)=>(
                  <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"5px 8px",background:"#181825",borderRadius:3,borderLeft:`2px solid ${ev.color}`}}>
                    <div>
                      <div style={{fontSize:9,color:"#cdd6f4",fontWeight:500}}>{ev.name}</div>
                      <div style={{fontSize:8,color:"#6c7086"}}>{ev.time} | <span style={{color:ev.color}}>{ev.impact}</span></div>
                    </div>
                    <div style={{fontSize:11,color:ev.countdown<30?"#ff5555":"#cdd6f4",fontWeight:700}}>{ev.countdown>0?`${ev.countdown}s`:"🔥 LIVE"}</div>
                  </div>
                ))}
              </div>
              <div style={{marginTop:8}}>
                <div className="lbl" style={{marginBottom:4}}>Session P&L Tracker</div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:4}}>
                  {[{k:"Session",v:sessionPnlTracker.session},{k:"Daily",v:sessionPnlTracker.daily},{k:"Weekly",v:sessionPnlTracker.weekly},{k:"Monthly",v:sessionPnlTracker.monthly}].map(x=>(
                    <div key={x.k} className="stat-box">
                      <div style={{fontSize:7,color:"#6c7086"}}>{x.k}</div>
                      <div style={{fontSize:11,fontWeight:700,color:x.v>=0?"#50fa7b":"#ff5555"}}>{x.v>=0?"+":""}${x.v.toFixed(0)}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Dark Pool */}
          {activePanel==="darkpool"&&(
            <div style={{padding:8}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
                <div className="lbl">🌑 Dark Pool Prints</div>
                <div style={{fontSize:8,color:"#45475a"}}>Delayed 2–8s from execution</div>
              </div>
              <div style={{marginBottom:6,padding:"4px 8px",background:"#181825",borderRadius:3,fontSize:8,color:"#6c7086"}}>
                Large block trades routed off-exchange. Appear in tape with delay and signal institutional intent.
              </div>
              <div style={{maxHeight:140,overflowY:"auto"}}>
                {darkPoolPrints.length===0&&<div style={{color:"#45475a",fontSize:9}}>Monitoring dark pool activity...</div>}
                {darkPoolPrints.map((p,i)=>(
                  <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"3px 7px",marginBottom:2,background:"#0a0b0f",borderRadius:2,borderLeft:`2px solid ${p.side==="BUY"?"#50fa7b":"#ff5555"}`,opacity:1-i*0.05}}>
                    <span style={{fontSize:8,color:p.side==="BUY"?"#50fa7b":"#ff5555",fontWeight:600}}>🌑 {p.side}</span>
                    <span style={{fontSize:9,color:"#cdd6f4",fontWeight:700}}>{p.size.toLocaleString()}</span>
                    <span style={{fontSize:8,color:"#6c7086"}}>{fmtS(p.price,instrument)}</span>
                    <span style={{fontSize:8,color:p.size>25000?"#f1fa8c":"#45475a"}}>{p.size>25000?"⚡ BLOCK":""} +{p.delay}s</span>
                    <span style={{fontSize:7,color:"#45475a"}}>{p.time}</span>
                  </div>
                ))}
              </div>
              <div style={{marginTop:8}}>
                <div className="lbl" style={{marginBottom:4}}>⚖️ Regulatory Monitor</div>
                <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:4}}>
                  <div style={{flex:1}}>
                    <div style={{height:5,background:"#313244",borderRadius:2,overflow:"hidden"}}>
                      <div style={{width:`${Math.min(100,(spoofingWarnings/5)*100)}%`,height:"100%",background:spoofingWarnings>=4?"#ff5555":spoofingWarnings>=2?"#ffb86c":"#50fa7b",transition:"width .5s"}}/>
                    </div>
                    <div style={{display:"flex",justifyContent:"space-between",marginTop:1,fontSize:7,color:"#45475a"}}><span>Safe</span><span style={{color:"#ff5555"}}>Flagged</span></div>
                  </div>
                  <div style={{fontSize:9,color:spoofingWarnings>=5?"#ff5555":"#6c7086",fontWeight:600}}>{spoofingWarnings}/5</div>
                </div>
                {regulatoryAlert&&<div style={{padding:"5px 8px",background:"#2d0000",border:"1px solid #ff5555",borderRadius:3,fontSize:9,color:"#ff5555",fontWeight:700}} className="margin-warn">🚨 REGULATORY FLAG — Spoofing detected</div>}
              </div>
            </div>
          )}

          {/* Terminal */}
          {activePanel==="terminal"&&(
            <div style={{padding:8}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
                <div>
                  <div className="lbl" style={{marginBottom:4}}>🖥 Multi-Instrument Desk</div>
                  {Object.entries(INSTRUMENTS).map(([k,inst])=>{
                    const p=multiPrices[k]||inst.base;
                    const chg=((p-inst.base)/inst.base)*100;
                    const mpos=multiPositions[k];
                    return (
                      <div key={k} style={{display:"flex",alignItems:"center",gap:6,padding:"3px 6px",marginBottom:2,background:"#0a0b0f",borderRadius:2,border:`1px solid ${instrument===k?"#89b4fa40":"#313244"}`,cursor:"pointer"}} onClick={()=>setInstrument(k)}>
                        <span style={{fontSize:8,color:inst.color,fontWeight:700,minWidth:42}}>{k}</span>
                        <span style={{fontSize:9,color:"#cdd6f4",fontWeight:600,minWidth:70}}>{p.toFixed(inst.decimals)}</span>
                        <span style={{fontSize:8,color:chg>=0?"#50fa7b":"#ff5555",minWidth:48}}>{chg>=0?"+":""}{chg.toFixed(2)}%</span>
                        <span style={{fontSize:7,color:mpos.size>0?(mpos.dir>0?"#50fa7b":"#ff5555"):"#45475a"}}>{mpos.size>0?(mpos.dir>0?"▲L":"▼S"):"—"}{mpos.size>0?` ${mpos.size}`:""}</span>
                      </div>
                    );
                  })}
                </div>
                <div>
                  <div className="lbl" style={{marginBottom:4}}>Correlation Matrix</div>
                  {Object.entries(correlationMatrix).map(([pair,corr])=>(
                    <div key={pair} style={{display:"flex",justifyContent:"space-between",padding:"2px 5px",marginBottom:2,background:"#0a0b0f",borderRadius:2}}>
                      <span style={{fontSize:8,color:"#6c7086"}}>{pair}</span>
                      <div style={{display:"flex",alignItems:"center",gap:4}}>
                        <div style={{width:40,height:4,background:"#313244",borderRadius:2,overflow:"hidden",position:"relative"}}>
                          <div style={{position:"absolute",left:`${50+corr*50}%`,transform:"translateX(-50%)",width:Math.abs(corr)*40,height:"100%",background:corr>0?"#50fa7b":"#ff5555",maxWidth:40}}/>
                        </div>
                        <span style={{fontSize:8,color:Math.abs(corr)>.6?(corr>0?"#50fa7b":"#ff5555"):"#ffb86c",fontWeight:600,minWidth:32}}>{corr>=0?"+":""}{corr.toFixed(2)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div style={{marginTop:8}}>
                <div className="lbl" style={{marginBottom:4}}>🏆 Leaderboard</div>
                {leaderboard.map((e,i)=>(
                  <div key={i} style={{display:"flex",gap:6,alignItems:"center",padding:"3px 7px",marginBottom:2,background:e.isPlayer?"#1e3a1e":"#0a0b0f",borderRadius:2,border:`1px solid ${e.isPlayer?"#50fa7b30":"#313244"}`}}>
                    <span style={{fontSize:10,color:e.rank===1?"#f1fa8c":e.rank===2?"#aaa":e.rank===3?"#cd7f32":"#45475a",fontWeight:700,minWidth:18}}>#{e.rank}</span>
                    <span style={{fontSize:9,color:e.isPlayer?"#50fa7b":"#cdd6f4",fontWeight:e.isPlayer?700:400,flex:1}}>{e.name}{e.isPlayer?" (YOU)":""}</span>
                    <span style={{fontSize:8,color:"#f1fa8c",minWidth:50}}>{e.score.toLocaleString()}</span>
                    <span style={{fontSize:7,color:"#8be9fd"}}>{e.stealth}% stealth</span>
                    <span style={{fontSize:7,color:"#ffb86c"}}>{e.trapped.toLocaleString()} trapped</span>
                  </div>
                ))}
              </div>
              <div style={{marginTop:8}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                  <div className="lbl">📓 Operator Journal</div>
                  <button className="btn" onClick={()=>setShowJournal(s=>!s)} style={{fontSize:8,padding:"1px 5px"}}>{showJournal?"Hide":"Show"} <span className="kbd">J</span></button>
                </div>
                {showJournal&&<div style={{maxHeight:120,overflowY:"auto"}}>
                  {journalEntries.length===0&&<div style={{color:"#45475a",fontSize:9}}>No trades journaled yet.</div>}
                  {journalEntries.map((e,i)=>(
                    <div key={i} style={{marginBottom:3,padding:"3px 6px",background:"#0a0b0f",borderRadius:2,borderLeft:`2px solid ${e.pnl>=0?"#50fa7b":"#ff5555"}`,fontSize:8}}>
                      <div style={{display:"flex",gap:6,marginBottom:1}}>
                        <span style={{color:e.direction==="LONG"?"#50fa7b":"#ff5555",fontWeight:600}}>{e.direction}</span>
                        <span style={{color:"#6c7086"}}>{e.instrument}</span>
                        <span style={{color:e.pnl>=0?"#50fa7b":"#ff5555",fontWeight:700}}>{e.pnl>=0?"+":""}${e.pnl.toFixed(0)}</span>
                        <span style={{color:"#45475a",marginLeft:"auto"}}>{e.time}</span>
                      </div>
                      <div style={{color:"#45475a"}}>Phase:{e.phase} | Stealth:{e.stealth?.toFixed(0)}% | Sent:{e.sentiment?.toFixed(0)}</div>
                    </div>
                  ))}
                </div>}
              </div>
            </div>
          )}
        </div>

        {/* ── RIGHT PANEL ── */}
        <div style={{display:"grid",gridTemplateRows:"auto auto 1fr"}}>
          {/* Equity Curve */}
          <div style={{padding:"6px 10px",borderBottom:"1px solid #313244"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
              <div className="lbl">P&L Equity Curve</div>
              <div style={{display:"flex",gap:12,fontSize:9}}>
                <span style={{color:"#6c7086"}}>Start: <span style={{color:"#cdd6f4"}}>$1M</span></span>
                <span style={{color:"#6c7086"}}>Now: <span style={{color:equity>=STARTING_CAPITAL?"#50fa7b":"#ff5555",fontWeight:600}}>{fmtK(equity)}</span></span>
                <span style={{color:"#6c7086"}}>WR: <span style={{color:Number(winRate)>=50?"#50fa7b":"#ff5555"}}>{winRate}%</span></span>
              </div>
            </div>
            <EquityCurve history={equityHistory} w={460} h={68}/>
          </div>

          {/* Operator Log */}
          <div style={{padding:"5px 8px",borderBottom:"1px solid #313244"}}>
            <div className="lbl" style={{marginBottom:3}}>Operator Log</div>
            <div style={{height:90,overflowY:"auto"}}>
              {log.map((entry,i)=>(
                <div key={i} style={{marginBottom:2,padding:"2px 5px",borderLeft:`2px solid ${logColors[entry.type]||"#6c7086"}`,opacity:1-i*0.025}}>
                  <span style={{color:"#45475a",fontSize:8}}>{entry.time} </span>
                  <span style={{color:logColors[entry.type]||"#cdd6f4",fontSize:9}}>{entry.msg}</span>
                </div>
              ))}
              {log.length===0&&<div style={{color:"#45475a",fontSize:9}}>Awaiting operator actions...</div>}
            </div>
          </div>

          {/* Stats + Trade History */}
          <div style={{padding:"5px 8px"}}>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:4,marginBottom:6}}>
              {[
                { label:"Equity",   value:fmtK(equity),                          color:equity>=STARTING_CAPITAL?"#50fa7b":"#ff5555" },
                { label:"Realized", value:`${realizedPnl>=0?"+":""}$${realizedPnl.toFixed(0)}`, color:realizedPnl>=0?"#50fa7b":"#ff5555" },
                { label:"Win Rate", value:`${winRate}%`,                          color:Number(winRate)>=50?"#50fa7b":"#ff5555" },
                { label:"Score",    value:score,                                  color:"#f1fa8c" },
              ].map(m=>(
                <div key={m.label} className="stat-box">
                  <div style={{fontSize:8,color:"#6c7086"}}>{m.label}</div>
                  <div style={{fontSize:13,fontWeight:700,color:m.color}}>{m.value}</div>
                </div>
              ))}
            </div>
            <div className="lbl" style={{marginBottom:3}}>Trade History</div>
            <div style={{maxHeight:80,overflowY:"auto"}}>
              {tradeHistory.length===0&&<div style={{color:"#45475a",fontSize:9}}>No closed trades yet</div>}
              {tradeHistory.map((t,i)=>(
                <div key={i} style={{display:"flex",gap:6,justifyContent:"space-between",marginBottom:2,padding:"2px 5px",background:"#181825",borderRadius:2,borderLeft:`2px solid ${t.pnl>=0?"#50fa7b":"#ff5555"}`,fontSize:8}}>
                  <span style={{color:t.direction==="LONG"?"#50fa7b":"#ff5555"}}>{t.direction}</span>
                  <span style={{color:"#6c7086"}}>{t.instrument}</span>
                  <span style={{color:"#6c7086"}}>{fmtS(t.entry,t.instrument)}→{fmtS(t.exit,t.instrument)}</span>
                  <span style={{color:t.pnl>=0?"#50fa7b":"#ff5555",fontWeight:600}}>{t.pnl>=0?"+":""}${t.pnl.toFixed(0)}</span>
                  <span style={{color:"#45475a"}}>{t.time}</span>
                </div>
              ))}
            </div>
            <div style={{marginTop:6}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:2}}>
                <div className="lbl">Stealth</div>
                <span style={{fontSize:9,color:stealthColor,fontWeight:700}}>{stealth.toFixed(0)}%</span>
              </div>
              <div className="bar"><div className="bar-fill" style={{width:`${stealth}%`,background:stealthColor}}/></div>
              <div style={{display:"flex",justifyContent:"space-between",marginTop:4,fontSize:9}}>
                <span style={{color:"#50fa7b"}}>🟢 Buyers trapped: {trapped.buyers}</span>
                <span style={{color:"#ff5555"}}>Sellers: {trapped.sellers} 🔴</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ══ FOOTER ══ */}
      <div style={{padding:"4px 12px",display:"flex",gap:10,alignItems:"center",flexWrap:"wrap",background:"#181825",borderTop:"1px solid #313244"}}>
        <div style={{fontSize:8,color:"#45475a"}}>KEYS:</div>
        {[["B","Buy"],["S","Sell"],["F","Flatten"],["I","Iceberg"],["Q","Spoof↑"],["W","Spoof↓"],["H","Hunt↑"],["L","Hunt↓"],["U","Upthrust"],["P","Spring"],["A","Absorb"],["M","Sound"],["J","Journal"],["D","Draw"],["R","Rect"],["Esc","Cancel"]].map(([k,v])=>(
          <span key={k} style={{fontSize:8,color:"#6c7086"}}><span className="kbd">{k}</span> {v}</span>
        ))}
        <div style={{marginLeft:"auto",display:"flex",gap:10,fontSize:9}}>
          <span style={{color:"#6c7086"}}>Lev: <span style={{color:"#ff5555",fontWeight:700}}>{leverage}x</span></span>
          <span style={{color:"#6c7086"}}>Slip: <span style={{color:slippageEnabled?"#ffb86c":"#45475a"}}>{slippageEnabled?"ON":"OFF"}</span></span>
          <span style={{color:"#6c7086"}}>TF: <span style={{color:"#89b4fa"}}>{TF_CONFIG[timeframe].label}</span></span>
          <span style={{color:"#6c7086"}}>View: <span style={{color:"#cdd6f4"}}>{chartZoom}c{isPanned?` −${chartOffset}`:""}</span></span>
          {activeAction&&<span style={{color:"#ffb86c",fontWeight:700}}>⚡ {activeAction}...</span>}
        </div>
      </div>
    </div>
  );
}
