#!/usr/bin/env node
/**
 * scripts/preview-mission-footer.mjs
 *
 * pi-swarm Footer 仿真（Leader 轮次 Generation + SWM 蜂群 Mission 倒计时）
 *   - Mission 倒计时沿用已定稿方案：Active=方案 A（SWM 蜂群），LOCK=LOCK-4（SWM|鎖閘），FINAL=方案 B（SWM|FINAL）
 *   - 新增 4 套「Leader 轮次（G1/G2/G3/末代）」候选设计，真实扣除同行宽度并与 SWM 自动降档联动
 *
 * 用法：
 *   node scripts/preview-mission-footer.mjs                      # 静态全览（4 套轮次方案对比 + 边界 + 宽度实景）
 *   node scripts/preview-mission-footer.mjs --style 2            # 选定方案 G-1/2/3/4 代入实景与动画（默认 4）
 *   node scripts/preview-mission-footer.mjs --no-cap             # 隐藏代次上限分母（默认显示 G2/4 或 G2/∞）
 *   node scripts/preview-mission-footer.mjs --hide-g1            # G1 首轮隐藏，仅 G2+ 显示（默认 G1 也显示）
 *   node scripts/preview-mission-footer.mjs --gen 4              # 指定静态实景演示代次（1..4，默认 2）
 *   node scripts/preview-mission-footer.mjs --live               # 实时动画（演进 G1→G2→G3→G4 与五态倒计时）
 *   node scripts/preview-mission-footer.mjs --live --loop        # 循环播放动画（Ctrl+C 退出）
 *   node scripts/preview-mission-footer.mjs --width 80           # 指定终端列宽（建议测 100 / 80 / 68 / 56）
 *   node scripts/preview-mission-footer.mjs --theme2             # 切换 Tailwind 原版色板（默认 theme1 Linguist）
 */

const ESC = String.fromCharCode(0x1b);
const RESET = `${ESC}[0m`;
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
const ANSI_HEAD_RE = new RegExp(`^${ESC}\\[[0-9;]*m`);

const hexToRgb = (h) => [
  Number.parseInt(h.slice(1, 3), 16),
  Number.parseInt(h.slice(3, 5), 16),
  Number.parseInt(h.slice(5, 7), 16),
];

const rgbToHex = (r, g, b) =>
  `#${[r, g, b]
    .map((v) =>
      Math.round(Math.max(0, Math.min(255, v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

const style = (text, fgHex, bgHex) => {
  const fg = `${ESC}[38;2;${hexToRgb(fgHex).join(";")}m`;
  const bg = bgHex ? `${ESC}[48;2;${hexToRgb(bgHex).join(";")}m` : "";
  return `${fg}${bg}${text}${RESET}`;
};

function contrastFg(bgHex) {
  const [r, g, b] = hexToRgb(bgHex);
  const ch = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  return (lum + 0.05) / 0.05 >= 1.05 / (lum + 0.05) ? "#000000" : "#ffffff";
}

function hexToHsl(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l * 100];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s * 100, l * 100];
}

function hslToHex(h, s, l) {
  const hue = ((h % 360) + 360) % 360;
  const sat = s / 100;
  const lig = l / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) {
    r = c;
    g = x;
  } else if (hue < 120) {
    r = x;
    g = c;
  } else if (hue < 180) {
    g = c;
    b = x;
  } else if (hue < 240) {
    g = x;
    b = c;
  } else if (hue < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

const shiftLightness = (hex, dl) => {
  const [h, s, l] = hexToHsl(hex);
  return hslToHex(h, s, Math.max(0, Math.min(100, l + dl)));
};

const derivePhase = (main) => ({
  main,
  hi: shiftLightness(main, 18),
  sub: shiftLightness(main, -18),
  tick: shiftLightness(main, -9),
});

function mute(hex, sMul, lMul) {
  const [h, s, l] = hexToHsl(hex);
  return hslToHex(h, s * sMul, Math.max(0, Math.min(100, l * lMul)));
}

/** 精确终端可见格宽（ASCII=1，CJK/全角=2） */
function vwidth(str) {
  const plain = str.replace(ANSI_RE, "");
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (
      cp >= 0x1100 &&
      (cp <= 0x115f ||
        cp === 0x2329 ||
        cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe4f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x20000 && cp <= 0x3fffd))
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function truncateAnsi(str, maxW) {
  if (vwidth(str) <= maxW) return str;
  let out = "";
  let w = 0;
  let i = 0;
  while (i < str.length) {
    if (str[i] === ESC) {
      const m = ANSI_HEAD_RE.exec(str.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const cw = vwidth(ch);
    if (w + cw > maxW - 1) {
      out += `…${RESET}`;
      return out;
    }
    out += ch;
    w += cw;
    i += ch.length;
  }
  return out + RESET;
}

// ═══════════════════════════════════════════════════════════════════════════
// 调色板（对齐 packages/pi-agent-swarm/src/color.ts + mission-badge.ts）
// ═══════════════════════════════════════════════════════════════════════════
const THEMES = {
  theme1: {
    id: "theme1",
    label: "theme1 · Linguist 品牌色（pi-swarm & FACC 默认）",
    green: derivePhase("#41b883"),
    yellow: derivePhase("#ffc85a"),
    orange: derivePhase("#dea584"),
    red: derivePhase("#c22d40"),
    dangerBg: shiftLightness("#c22d40", -18),
    pulseGreen: shiftLightness("#41b883", 18),
    roleBg: "#ffc85a",
    soloBg: "#94a3b8",
    // Leader 代次色阶：正常暗琥珀、临近上限暗铜橙、达上限暗绯红
    genNormalBg: "#3d3118",
    genNormalFg: "#ffc85a",
    genWarmBg: "#6e3819",
    genWarmFg: "#ffd7b5",
    genMaxBg: "#8a1c2b",
    genMaxFg: "#ffffff",
    genSubOnYellow: "#6e4e00",
    genIndigoBg: "#3b3566",
    genIndigoFg: "#e0dcff",
  },
  theme2: {
    id: "theme2",
    label: "theme2 · Tailwind 原版色阶",
    green: { main: "#22c55e", hi: "#4ade80", sub: "#15803d", tick: "#16a34a" },
    yellow: { main: "#eab308", hi: "#facc15", sub: "#a16207", tick: "#ca8a04" },
    orange: { main: "#f97316", hi: "#fb923c", sub: "#c2410c", tick: "#ea580c" },
    red: { main: "#ef4444", hi: "#f87171", sub: "#b91c1c", tick: "#dc2626" },
    dangerBg: "#b91c1c",
    pulseGreen: "#86efac",
    roleBg: "#facc15",
    soloBg: "#94a3b8",
    genNormalBg: "#423308",
    genNormalFg: "#facc15",
    genWarmBg: "#7c2d12",
    genWarmFg: "#fed7aa",
    genMaxBg: "#991b1b",
    genMaxFg: "#ffffff",
    genSubOnYellow: "#713f12",
    genIndigoBg: "#3730a3",
    genIndigoFg: "#e0e7ff",
  },
};

// ═══════════════════════════════════════════════════════════════════════════
// 四套「Leader 轮次」候选方案元数据
// ═══════════════════════════════════════════════════════════════════════════
const GEN_STYLES = {
  1: {
    id: 1,
    name: "G-1｜无缝双联角色牌 [LEADER][G2]（推荐）",
    desc: "贴合 LEADER 徽章右侧反相咬合（暗琥珀底亮金字，临近上限升温，末代绯红）；+4格（配额版+6格），无 mission 时亦常驻",
  },
  2: {
    id: 2,
    name: "G-2｜内嵌单块角色牌 [LEADER·G2]（最省宽度）",
    desc: "直接内嵌进 LEADER 黄牌（·G2 用深棕次级色，与 54m/60m 副文同法）；仅 +3 格，最大限度保住 SWM 倒计时宽度",
  },
  3: {
    id: 3,
    name: "G-3｜独立双语代次牌 [LEADER] [第2代 G2]",
    desc: "保留独立 swarm-leader-gen key 但升级为真彩 FACC 徽章（窄窗自动缩为 [G2]）；语义最直观，但多占 7~11 格",
  },
  4: {
    id: 4,
    name: "G-4｜SWM 头标双联 [SWM 蜂群][G2]（无 mission 时回退）",
    desc: "把代次挂在 SWM 倒计时头标（与 SWM|鎖閘 同构）；注意无 mission 时需回退到 LEADER 旁，否则空窗期不可见",
  },
};

/** 代次热度：normal（充裕）| warm（倒数第二轮）| max（已达上限，不可再自动换代） */
function genHeat(gen, maxGen) {
  if (maxGen && gen >= maxGen) return "max";
  if (maxGen && maxGen >= 3 && gen === maxGen - 1) return "warm";
  return "normal";
}

function genPalette(gen, maxGen, T) {
  const heat = genHeat(gen, maxGen);
  if (heat === "max") return { bg: T.genMaxBg, fg: T.genMaxFg, heat };
  if (heat === "warm") return { bg: T.genWarmBg, fg: T.genWarmFg, heat };
  return { bg: T.genNormalBg, fg: T.genNormalFg, heat };
}

function formatGenTag(gen, maxGen, showCap) {
  if (showCap) {
    return maxGen ? `G${gen}/${maxGen}` : `G${gen}/∞`;
  }
  return `G${gen}`;
}

function shouldShowGen(role, gen, hideG1) {
  if (role !== "LEADER") return false;
  if (!Number.isInteger(gen) || gen < 1) return false;
  if (hideG1 && gen <= 1) return false;
  return true;
}

// ═══════════════════════════════════════════════════════════════════════════
// Roster + Leader 轮次渲染（完全按 footer.ts 55% 宽度预算与三档降级模拟）
// ═══════════════════════════════════════════════════════════════════════════
function buildRosterAndGen({
  name = "MANAGER-a1b2",
  sessionId = "a1b2c3d4-99f0-7000-8000-0123456789ab",
  color = "#4298b8",
  role = "LEADER",
  gen = 2,
  maxGen = 4,
  columns = 100,
  genStyle = 1,
  showCap = false,
  hideG1 = false,
  hasMission = true,
  T,
}) {
  const showGen = shouldShowGen(role, gen, hideG1);
  const tag = formatGenTag(gen, maxGen, showCap);
  const gp = genPalette(gen, maxGen, T);
  const roleBg = role === "SOLO" ? T.soloBg : T.roleBg;

  let rolePart = style(` ${role} `, "#000000", roleBg);
  let standaloneGen = "";
  let missionGenTag = null;

  if (showGen) {
    if (genStyle === 1) {
      // 无缝双联：[ LEADER ][ G2 ]
      const genLabel = gp.heat === "max" && !showCap ? ` ${tag}! ` : ` ${tag} `;
      rolePart += style(genLabel, gp.fg, gp.bg);
    } else if (genStyle === 2) {
      // 内嵌单块：[ LEADER·G2 ]；达末代上限时后半段反白绯红告警
      if (gp.heat === "max") {
        rolePart = style(` ${role} `, "#000000", roleBg) + style(` ${tag}! `, gp.fg, gp.bg);
      } else {
        rolePart = style(` ${role}`, "#000000", roleBg) + style(`·${tag} `, T.genSubOnYellow, roleBg);
      }
    } else if (genStyle === 3) {
      // 独立双语徽章（窄窗 < 76 列自动缩为 [ G2 ]）
      const compact = columns < 76;
      const bg = gp.heat === "normal" ? T.genIndigoBg : gp.bg;
      const fg = gp.heat === "normal" ? T.genIndigoFg : gp.fg;
      const label = compact ? ` ${tag} ` : ` 第${gen}代 ${tag} `;
      standaloneGen = style(label, fg, bg);
    } else if (genStyle === 4) {
      if (hasMission) {
        missionGenTag = { tag, gp, gen, maxGen };
      } else {
        // 无 mission 时回退到 LEADER 旁，防止空窗期丢掉轮次
        rolePart += style(` ${tag} `, gp.fg, gp.bg);
      }
    }
  }

  const nameBadge = (v) => style(v ? ` ● ${v} ` : " ● ", contrastFg(color), color);
  const available = Math.max(0, Math.floor(columns * 0.55));
  const full = `${nameBadge(name)}${style(` ${sessionId} `, "#000000", "#ffffff")}${rolePart}`;
  let roster;
  if (vwidth(full) <= available) {
    roster = full;
  } else {
    const shortIdBadge = style(` ${sessionId.slice(0, 8)} `, "#000000", "#ffffff");
    const nameBudget = available - vwidth(rolePart) - vwidth(shortIdBadge) - 4;
    if (nameBudget >= 8) {
      const truncName = vwidth(name) > nameBudget ? truncateAnsi(name, nameBudget) : name;
      roster = `${nameBadge(truncName)}${shortIdBadge}${rolePart}`;
    } else {
      roster = `${nameBadge("")}${rolePart}`;
    }
  }

  const leftText = standaloneGen ? `${roster} ${standaloneGen}` : roster;
  return { roster, standaloneGen, leftText, missionGenTag };
}

// ═══════════════════════════════════════════════════════════════════════════
// Mission 倒计时定稿渲染器（Active=方案 A / LOCK=LOCK-4 / FINAL=方案 B）
// ═══════════════════════════════════════════════════════════════════════════
const TIER_THRESHOLDS = [
  { id: "full", minW: 51 },
  { id: "L1", minW: 40 },
  { id: "L2", minW: 27 },
  { id: "L3", minW: 18 },
  { id: "L4", minW: 13 },
];

function pickTier(availW, extraW = 0) {
  for (const t of TIER_THRESHOLDS) {
    if (availW >= t.minW + extraW) return t.id;
  }
  return "L4";
}

function missionStage(snap) {
  if (snap.state === "final_wrap_up") return "final";
  if (snap.state === "converging") return "converging";
  const frac = Math.max(0, Math.min(1, snap.remainMs / snap.budgetMs));
  if (frac <= 0.25 || (snap.budgetMs > 5 * 60_000 && snap.remainMs <= 5 * 60_000)) return "closing";
  if (frac <= 0.5) return "mid";
  return "healthy";
}

function useSecMode(snap) {
  if (snap.state !== "active") return true;
  if (snap.budgetMs <= 3 * 60_000) return true;
  return Math.ceil(snap.remainMs / 1000) < 120;
}

function fmtMissionTime(snap) {
  const sec = Math.max(0, Math.ceil(snap.remainMs / 1000));
  if (useSecMode(snap)) {
    const mm = String(Math.floor(sec / 60)).padStart(2, "0");
    const ss = String(sec % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }
  return `${Math.ceil(snap.remainMs / 60_000)}m`;
}

function flashBadge(text, P, T, nowMs) {
  const on = Math.floor(nowMs / 400) % 2 === 0;
  return on ? style(text, "#ffffff", T.dangerBg) : style(text, T.dangerBg, P.hi);
}

function buildMissionBadge(snap, T, nowMs, tier, missionGenTag = null) {
  const st = missionStage(snap);
  const mainTime = fmtMissionTime(snap);
  const genTail = missionGenTag ? style(` ${missionGenTag.tag} `, missionGenTag.gp.fg, missionGenTag.gp.bg) : "";

  if (st === "final") {
    const P = T.red;
    const blink = Math.floor(nowMs / 400) % 2 === 0;
    const xBar = (n) => style("╳".repeat(n), blink ? P.hi : T.dangerBg);
    if (tier === "L4") return flashBadge(` FINAL ${mainTime} `, P, T, nowMs);
    if (tier === "L3")
      return `${flashBadge(" FINAL ", P, T, nowMs)} ${xBar(2)} ${style(` ${mainTime} `, "#ffffff", T.dangerBg)}`;
    if (tier === "L2") {
      const head = style(" SWM ", "#ffffff", P.main) + flashBadge(" FINAL ", P, T, nowMs) + genTail;
      return `${head} ${xBar(4)} ${style(` ${mainTime} `, "#ffffff", T.dangerBg)}`;
    }
    const head = style(" SWM ", "#ffffff", P.main) + flashBadge(" FINAL ", P, T, nowMs) + genTail;
    return `${head} ${xBar(6)} ${style(` ${mainTime} `, "#ffffff", T.dangerBg)} ${flashBadge(" AUTO ", P, T, nowMs)}`;
  }

  if (st === "converging") {
    const orangeFg = contrastFg(T.orange.main);
    const graceFrac = Math.max(0, Math.min(1, snap.remainMs / snap.graceTotalMs));
    const renderBar = (cells) => {
      const left = Math.max(1, Math.round(graceFrac * cells));
      let s = "";
      for (let i = 0; i < cells; i += 1) {
        s += style(i < left ? "╱" : "┄", i < left ? T.red.hi : T.red.sub);
      }
      return s;
    };
    if (tier === "L4") return style(" 鎖閘 ", "#ffffff", T.dangerBg) + style(` ${mainTime} `, "#ffffff", T.red.main);
    if (tier === "L3") {
      return `${style(" 鎖閘 ", "#ffffff", T.dangerBg)} ${renderBar(2)} ${style(` ${mainTime} `, "#ffffff", T.red.main)}`;
    }
    if (tier === "L2") {
      const head = style(" SWM ", orangeFg, T.orange.main) + style(" 鎖閘 ", "#ffffff", T.dangerBg) + genTail;
      return `${head} ${renderBar(4)} ${style(` ${mainTime} `, "#ffffff", T.red.main)}`;
    }
    if (tier === "L1") {
      const head = style(" SWM ", orangeFg, T.orange.main) + style(" 鎖閘 ", "#ffffff", T.dangerBg) + genTail;
      return `${head} ${renderBar(6)} ${style("⊘", T.red.hi)} ${style(` ${mainTime} `, "#ffffff", T.red.main)} ${style(" 収斂 ", "#ffffff", T.dangerBg)}`;
    }
    const head = style(" SWM ", orangeFg, T.orange.main) + style(" 鎖閘 ", "#ffffff", T.dangerBg) + genTail;
    return `${head} ${renderBar(10)} ${style("⊘", T.red.hi)} ${style(` ${mainTime} `, "#ffffff", T.red.main)} ${style(" 収斂 WRAP ", "#ffffff", T.dangerBg)}`;
  }

  // Active（方案 A）
  const P = st === "healthy" ? T.green : st === "mid" ? T.yellow : T.orange;
  const fg = contrastFg(P.main);
  const secMode = useSecMode(snap);
  const frac = Math.max(0, Math.min(1, snap.remainMs / snap.budgetMs));
  if (tier === "L4") {
    return style(` SWM ${mainTime} `, fg, P.main);
  }
  const cells = { full: 10, L1: 6, L2: 4, L3: 2 }[tier];
  const filled = Math.max(1, Math.round(frac * cells));
  let bar = "";
  for (let i = 0; i < cells; i += 1) {
    bar += style(i < filled ? "▰" : "▱", i < filled ? P.main : P.sub);
  }
  const sym = style("▸", P.hi);
  const STATUS_FULL = { healthy: " 推進 ACTIVE ", mid: " 巡航 CRUISE ", closing: " 収束 CLOSE " };
  const STATUS_ZH = { healthy: " 推進 ", mid: " 巡航 ", closing: " 収束 " };

  if (tier === "L3") {
    return `${style(" SWM ", fg, P.main)}${genTail} ${bar} ${sym} ${style(` ${mainTime} `, fg, P.main)}`;
  }
  if (tier === "L2") {
    return `${style(" SWM ", fg, P.main)}${genTail} ${bar} ${sym} ${style(` ${mainTime} `, fg, P.main)} ${style(STATUS_ZH[st], fg, P.main)}`;
  }
  if (tier === "L1") {
    return `${style(" SWM ", fg, P.main)}${genTail} ${bar} ${sym} ${style(` ${mainTime} `, fg, P.main)} ${style(STATUS_FULL[st], fg, P.main)}`;
  }
  const head = style(" SWM 蜂群 ", fg, P.main) + genTail;
  const budgetMin = Math.max(1, Math.round(snap.budgetMs / 60_000));
  const timeBadge = secMode
    ? style(` ${mainTime} `, fg, P.main)
    : style(` ${mainTime}`, fg, P.main) + style(`/${budgetMin}m `, P.sub, P.main);
  return `${head} ${bar} ${sym} ${timeBadge} ${style(STATUS_FULL[st], fg, P.main)}`;
}

// ═══════════════════════════════════════════════════════════════════════════
// 同屏环境（pi-slim-footer 主行 + CACHE 限界）
// ═══════════════════════════════════════════════════════════════════════════
function buildSlimFooterLine(width, ctxPct = 36, tps = 46.2) {
  const b = (t, hex) => {
    const bg = mute(hex, 0.3, 0.72);
    return style(` ${t} `, contrastFg(bg), bg);
  };
  const perm = b("AUTO", "#f59e0b");
  const model = style(" gemini-4-neon high ", "#e2e8f0", "#334155");
  const ctxColor = ctxPct >= 80 ? "#ef4444" : ctxPct >= 60 ? "#f97316" : ctxPct >= 40 ? "#eab308" : "#22c55e";
  const filled = Math.round((ctxPct / 100) * 8);
  const bar = style("⣿".repeat(filled) + "⣀".repeat(8 - filled), mute(ctxColor, 0.4, 1));
  const ctx = `${b("CTX", ctxColor)} ${bar} ${b(`${ctxPct}%·1M`, ctxColor)}`;
  const git = b("⎇ main", "#a855f7");
  const speed = b(`${tps.toFixed(1)} tps`, "#22c55e");
  const cwd = style("~/code/pi-swarm", "#64748b");
  const parts = [perm, model, ctx, git, speed];
  let left = parts[0];
  for (let i = 1; i < parts.length; i += 1) {
    if (vwidth(left) + 1 + vwidth(parts[i]) <= width) left += ` ${parts[i]}`;
  }
  const gap = width - vwidth(left) - vwidth(cwd);
  return gap >= 2 ? left + " ".repeat(gap) + cwd : truncateAnsi(left, width);
}

function buildFaccLine(remainMs, totalMs, nowMs, T, width) {
  const tier = width >= 66 ? "full" : width >= 54 ? "L1" : width >= 43 ? "L2" : "L3";
  const cells = { full: 20, L1: 10, L2: 4, L3: 2 }[tier];
  const withTick = tier === "full";
  const totalSec = totalMs / 1000;
  const sec = Math.floor(Math.max(0, remainMs) / 1000);
  const centi = Math.floor((Math.max(0, remainMs) % 1000) / 10);
  const b = totalSec / 5;
  const e = sec > 4 * b ? 0 : sec > 3 * b ? 1 : sec > 2 * b ? 2 : sec > b ? 3 : 4;
  const P = [T.green, T.yellow, T.orange, T.red, T.red][e];

  const title = style(tier === "L3" ? " CACHE " : " CACHE 限界 ", contrastFg(P.main), P.main);
  const LEVELS = ["⣀", "⣤", "⣶", "⣿"];
  const units = Math.round((Math.min(sec, totalSec) / totalSec) * cells * 3);
  let bar = "";
  for (let i = 0; i < cells; i += 1) {
    const lv = Math.max(0, Math.min(3, units - (cells - 1 - i) * 3));
    bar += style(LEVELS[lv], P.main);
    if (withTick && i === cells / 2 - 1) bar += style("│", P.tick);
  }
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  const cc = String(centi).padStart(2, "0");
  const fg = contrastFg(P.main);
  const timeBadge =
    tier === "L3"
      ? style(` ${mm}:${ss} `, fg, P.main)
      : style(` ${mm}:${ss}:${cc[0]}`, fg, P.main) + style(cc[1], P.sub, P.main) + style(" ", fg, P.main);
  const pulse = Math.floor(nowMs / 90) % 2 === 0 ? style("●", T.pulseGreen) : " ";
  const STATUS = {
    full: [" NORMAL ", " 注 CAUTION 意 ", " 危 DANGER 険 ", " 緊 EMERGENCY 急 ", " 緊 EMERGENCY 急 "],
    L1: [" NORMAL ", " 注 CAUTION 意 ", " 危 DANGER 険 ", " 緊 EMERGENCY 急 ", " 緊 EMERGENCY 急 "],
    L2: [" NORM ", " 注 CAUT 意 ", " 危 DANG 険 ", " 緊 EMER 急 ", " 緊 EMER 急 "],
    L3: [" 常 ", " 注 ", " 危 ", " 緊 ", " 緊 "],
  }[tier];
  const status =
    e <= 2
      ? style(STATUS[e], contrastFg(P.main), P.main)
      : e === 3
        ? style(STATUS[e], "#ffffff", T.dangerBg)
        : flashBadge(STATUS[e], P, T, nowMs);
  return truncateAnsi(`${title} ${bar} ${pulse} ${timeBadge} ${status}`, width);
}

/** 合成完整 swarm 同行（roster + gen + 可选 mission），严格按真实剩余宽度选档 */
function composeSwarmLine({ width, role, gen, maxGen, snap, nowMs, genStyle, showCap, hideG1, T }) {
  const hasMission = Boolean(snap);
  const built = buildRosterAndGen({
    name: role === "SOLO" ? "SOLO-a1b2" : "MANAGER-a1b2",
    role,
    gen,
    maxGen,
    columns: width,
    genStyle,
    showCap,
    hideG1,
    hasMission,
    T,
  });
  if (!snap) {
    return { line: truncateAnsi(built.leftText, width), tier: "none", leftW: vwidth(built.leftText), avail: 0 };
  }
  const leftW = vwidth(built.leftText);
  const avail = Math.max(0, width - leftW - 1);
  const extraW = built.missionGenTag ? vwidth(` ${built.missionGenTag.tag} `) : 0;
  const tier = pickTier(avail, extraW);
  const mission = buildMissionBadge(snap, T, nowMs, tier, built.missionGenTag);
  const line = truncateAnsi(`${built.leftText} ${mission}`, width);
  return { line, tier, leftW, avail };
}

// ═══════════════════════════════════════════════════════════════════════════
// 样本定义与输出辅助
// ═══════════════════════════════════════════════════════════════════════════
const BUDGET_60M = 60 * 60_000;
const GRACE_5M = 5 * 60_000;
const FINAL_2M = 2 * 60_000;

const SNAP_HEALTHY = { state: "active", budgetMs: BUDGET_60M, remainMs: 54 * 60_000, graceTotalMs: GRACE_5M };
const SNAP_MID = { state: "active", budgetMs: BUDGET_60M, remainMs: 24 * 60_000, graceTotalMs: GRACE_5M };
const SNAP_CLOSING = { state: "active", budgetMs: BUDGET_60M, remainMs: 105_000, graceTotalMs: GRACE_5M };
const SNAP_LOCK = { state: "converging", budgetMs: BUDGET_60M, remainMs: 252_000, graceTotalMs: GRACE_5M };
const SNAP_FINAL = { state: "final_wrap_up", budgetMs: BUDGET_60M, remainMs: 100_000, graceTotalMs: GRACE_5M };

const dim = (s) => style(s, "#64748b");
const hiTitle = (s) => style(s, "#93c5fd");
const padTo = (ansi, col) => {
  const w = vwidth(ansi);
  return w >= col ? ansi : ansi + " ".repeat(col - w);
};

function printStatic(opts) {
  const T = THEMES[opts.theme];
  const S = opts.style;
  const maxGen = 4;

  console.log();
  console.log(
    style(" pi-swarm Footer 仿真 · Leader 轮次 (Generation) × SWM 蜂群倒计时 ", "#ffffff", "#334155") +
      dim(`  ${T.label}`),
  );
  console.log(
    dim(
      `  当前参数：--style ${S}  ${opts.showCap ? "--cap (显示上限分母 Gx/4)" : "简洁标签 (Gx，可加 --cap 对比 Gx/4)"}  ${opts.hideG1 ? "--hide-g1 (仅G2+)" : "G1 也显示"}`,
    ),
  );
  console.log();

  // 1. 四套方案在 100 列下的正面对比（G1 / G2 / G3 / G4末代 + 无 mission）
  console.log(hiTitle("══ 1. 四套「Leader 轮次」候选方案正面对比（100 列同行 · 对比宽度与视觉融合度）══"));
  const baseline = composeSwarmLine({
    width: 100,
    role: "LEADER",
    gen: 0,
    maxGen,
    snap: SNAP_HEALTHY,
    nowMs: 0,
    genStyle: 1,
    showCap: false,
    hideG1: true,
    T,
  });
  console.log(`  ${dim("现状对照(无轮次)")}  ${baseline.line}`);
  console.log(
    dim(`                    └─ 左侧 ${baseline.leftW}格 → SWM 剩余 ${baseline.avail}格 → 命中 [${baseline.tier}]`),
  );
  console.log();

  for (const id of [1, 2, 3, 4]) {
    const info = GEN_STYLES[id];
    const mark = id === S ? style(" ★ ", "#000000", "#facc15") : dim(` ${id} `);
    console.log(`  ${mark} ${hiTitle(info.name)}`);
    console.log(`      ${dim(info.desc)}`);
    for (const row of [
      { label: "G1 首轮 (无mission)", gen: 1, snap: null },
      { label: "G2 接续 + Active   ", gen: 2, snap: SNAP_HEALTHY },
      { label: "G3 临近上限 + LOCK ", gen: 3, snap: SNAP_LOCK },
      { label: "G4 末代上限 + FINAL", gen: 4, snap: SNAP_FINAL },
    ]) {
      const r = composeSwarmLine({
        width: 100,
        role: "LEADER",
        gen: row.gen,
        maxGen,
        snap: row.snap,
        nowMs: 0,
        genStyle: id,
        showCap: opts.showCap,
        hideG1: opts.hideG1,
        T,
      });
      const meta = row.snap ? dim(`左${r.leftW}格 · SWM[${r.tier}]`) : dim(`左${r.leftW}格 · 无mission`);
      console.log(`      ${dim(row.label)}  ${padTo(r.line, 92)}  ${meta}`);
    }
    console.log();
  }

  // 2. 边界与变体对比：SOLO / G1 显示与否 / G2 vs G2/4
  console.log(hiTitle(`══ 2. 轮次标签变体对比（当前方案 G-${S} · 帮定夺：G1 要不要显 / 要不要带 /4 上限）══`));
  const variants = [
    { label: "SOLO 独立会话（不显轮次）", role: "SOLO", gen: 1, maxGen: 4, showCap: true, hideG1: false },
    { label: "G1 首轮 · 配额版 [G1/4]  ", role: "LEADER", gen: 1, maxGen: 4, showCap: true, hideG1: false },
    { label: "G1 首轮 · 无配额 [G1/∞]  ", role: "LEADER", gen: 1, maxGen: 0, showCap: true, hideG1: false },
    { label: "G2 接续 · 配额版 [G2/4]  ", role: "LEADER", gen: 2, maxGen: 4, showCap: true, hideG1: false },
    { label: "G3 临近 · 配额版 [G3/4]  ", role: "LEADER", gen: 3, maxGen: 4, showCap: true, hideG1: false },
    { label: "G4 末代 · 配额版 [G4/4]  ", role: "LEADER", gen: 4, maxGen: 4, showCap: true, hideG1: false },
    { label: "G2 接续 · 无配额 [G2/∞]  ", role: "LEADER", gen: 2, maxGen: 0, showCap: true, hideG1: false },
    { label: "G1 首轮 · 仅 G2+ 隐藏    ", role: "LEADER", gen: 1, maxGen: 4, showCap: true, hideG1: true },
  ];
  for (const v of variants) {
    const r = composeSwarmLine({
      width: 100,
      role: v.role,
      gen: v.gen,
      maxGen: v.maxGen,
      snap: v.role === "SOLO" ? null : SNAP_HEALTHY,
      nowMs: 0,
      genStyle: S,
      showCap: v.showCap,
      hideG1: v.hideG1,
      T,
    });
    console.log(`  ${dim(v.label)}  ${r.line}`);
  }
  console.log();

  // 3. 多终端宽度同屏实景（完整三行 Footer）
  const testWidths = opts.widthExplicit ? [opts.width] : [100, 80, 68, 56];
  console.log(
    hiTitle(`══ 3. 多终端宽度三行同屏实景（方案 G-${S} · 当前展示 G${opts.gen}/${maxGen} · 同行自动选档）══`),
  );
  for (const W of testWidths) {
    const rNone = composeSwarmLine({
      width: W,
      role: "LEADER",
      gen: opts.gen,
      maxGen,
      snap: null,
      nowMs: 0,
      genStyle: S,
      showCap: opts.showCap,
      hideG1: opts.hideG1,
      T,
    });
    const rAct = composeSwarmLine({
      width: W,
      role: "LEADER",
      gen: opts.gen,
      maxGen,
      snap: SNAP_HEALTHY,
      nowMs: 0,
      genStyle: S,
      showCap: opts.showCap,
      hideG1: opts.hideG1,
      T,
    });
    const rMid = composeSwarmLine({
      width: W,
      role: "LEADER",
      gen: opts.gen,
      maxGen,
      snap: SNAP_MID,
      nowMs: 0,
      genStyle: S,
      showCap: opts.showCap,
      hideG1: opts.hideG1,
      T,
    });
    const rClose = composeSwarmLine({
      width: W,
      role: "LEADER",
      gen: opts.gen,
      maxGen,
      snap: SNAP_CLOSING,
      nowMs: 0,
      genStyle: S,
      showCap: opts.showCap,
      hideG1: opts.hideG1,
      T,
    });
    const rLock = composeSwarmLine({
      width: W,
      role: "LEADER",
      gen: opts.gen,
      maxGen,
      snap: SNAP_LOCK,
      nowMs: 0,
      genStyle: S,
      showCap: opts.showCap,
      hideG1: opts.hideG1,
      T,
    });
    const rFinal = composeSwarmLine({
      width: W,
      role: "LEADER",
      gen: opts.gen,
      maxGen,
      snap: SNAP_FINAL,
      nowMs: 0,
      genStyle: S,
      showCap: opts.showCap,
      hideG1: opts.hideG1,
      T,
    });

    console.log(dim(`  ── 终端 ${W} 列（左侧占 ${rAct.leftW} 格 → SWM 剩余 ${rAct.avail} 格 → 命中 [${rAct.tier}]）`));
    console.log(`  ${"─".repeat(W)}`);
    console.log(`  ${buildSlimFooterLine(W, 42, 46.2)}`);
    console.log(`  ${buildFaccLine(4 * 60_000 + 28_500, 5 * 60_000, 0, T, W)}`);
    console.log(`  ${rNone.line}  ${dim("← 无 mission")}`);
    console.log(`  ${rAct.line}  ${dim("← active 充裕")}`);
    console.log(`  ${rMid.line}  ${dim("← active 过半")}`);
    console.log(`  ${rClose.line}  ${dim("← active 临近切秒")}`);
    console.log(`  ${rLock.line}  ${dim("← converging LOCK-4")}`);
    console.log(`  ${rFinal.line}  ${dim("← final_wrap_up")}`);
    console.log(`  ${"─".repeat(W)}`);
    console.log();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 实时动画仿真（--live）：演进 G1 → G2 → G3 → G4(末代) 与全阶段倒计时
// ═══════════════════════════════════════════════════════════════════════════
function liveFrameAt(tSec) {
  if (tSec < 4.5) {
    const p = tSec / 4.5;
    return {
      gen: 1,
      desc: "第 1 轮 Leader (G1/4) · active 预算推进 (58m → 22m)",
      snap: {
        state: "active",
        budgetMs: BUDGET_60M,
        remainMs: Math.round((58 - p * 36) * 60_000),
        graceTotalMs: GRACE_5M,
      },
    };
  }
  if (tSec < 9.0) {
    const p = (tSec - 4.5) / 4.5;
    return {
      gen: 2,
      desc: "已交接 → 第 2 轮 Leader (G2/4) · active 末 2 分钟切秒",
      snap: {
        state: "active",
        budgetMs: BUDGET_60M,
        remainMs: Math.max(1000, Math.round((1 - p) * 120_000)),
        graceTotalMs: GRACE_5M,
      },
    };
  }
  if (tSec < 13.5) {
    const p = (tSec - 9.0) / 4.5;
    return {
      gen: 3,
      desc: "临近上限 → 第 3 轮 Leader (G3/4) · converging LOCK-4 锁闸宽限",
      snap: {
        state: "converging",
        budgetMs: BUDGET_60M,
        remainMs: Math.max(1000, Math.round((1 - p) * GRACE_5M)),
        graceTotalMs: GRACE_5M,
      },
    };
  }
  const p = Math.min(1, (tSec - 13.5) / 4.5);
  return {
    gen: 4,
    desc: "末代 Leader (G4/4 达换代上限) · final_wrap_up 400ms 反相闪烁",
    snap: {
      state: "final_wrap_up",
      budgetMs: BUDGET_60M,
      remainMs: Math.max(0, Math.round((1 - p) * FINAL_2M)),
      graceTotalMs: GRACE_5M,
    },
  };
}

function runLive(opts) {
  const T = THEMES[opts.theme];
  const W = opts.width;
  const maxGen = 4;
  const TOTAL_SEC = 18.0;
  const startWall = Date.now();
  let drawn = 0;

  process.stdout.write(`${ESC}[?25l`);
  const cleanup = () => {
    process.stdout.write(`${ESC}[?25h\n`);
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  const renderFrame = () => {
    const nowMs = Date.now();
    const rawSec = ((nowMs - startWall) / 1000) * opts.speed;
    if (!opts.loop && rawSec >= TOTAL_SEC) {
      clearInterval(timer);
      process.stdout.write(`${ESC}[?25h\n`);
      console.log(dim("  仿真播放完毕（--style 1|2|3|4 切换方案，--cap 显示分母，--loop 循环）。"));
      return;
    }
    const tSec = rawSec % TOTAL_SEC;
    const frame = liveFrameAt(tSec);
    const cacheTotal = 5 * 60_000;
    const cacheRemain = cacheTotal - (((nowMs - startWall) * 12) % cacheTotal);

    const lines = [
      style(
        ` LIVE 实时仿真 · 方案 G-${opts.style} · width=${W} · ${opts.showCap ? "Gx/4" : "Gx"} `,
        "#ffffff",
        "#334155",
      ) + dim(`  ${tSec.toFixed(1)}s/${TOTAL_SEC.toFixed(0)}s  ${opts.loop ? "[循环 Ctrl+C 退出]" : ""}`),
      dim(`  ${frame.desc}`),
      "",
      `  ${"─".repeat(W)}`,
      `  ${buildSlimFooterLine(W, Math.min(88, Math.round(24 + (tSec / TOTAL_SEC) * 60)), 44.5)}`,
      `  ${buildFaccLine(cacheRemain, cacheTotal, nowMs, T, W)}`,
      `  ${
        composeSwarmLine({
          width: W,
          role: "LEADER",
          gen: frame.gen,
          maxGen,
          snap: frame.snap,
          nowMs,
          genStyle: opts.style,
          showCap: opts.showCap,
          hideG1: opts.hideG1,
          T,
        }).line
      }`,
      `  ${"─".repeat(W)}`,
      "",
      dim("  [4 套方案同帧对比]"),
      ...[1, 2, 3, 4].map((id) => {
        const r = composeSwarmLine({
          width: W,
          role: "LEADER",
          gen: frame.gen,
          maxGen,
          snap: frame.snap,
          nowMs,
          genStyle: id,
          showCap: opts.showCap,
          hideG1: opts.hideG1,
          T,
        });
        return `  ${dim(`G-${id}`)}  ${r.line}`;
      }),
    ];

    if (drawn > 0) process.stdout.write(`${ESC}[${drawn}A`);
    for (const ln of lines) process.stdout.write(`${ESC}[2K${ln}\n`);
    drawn = lines.length;
  };

  renderFrame();
  const timer = setInterval(renderFrame, 83);
}

// ═══════════════════════════════════════════════════════════════════════════
// CLI 参数解析
// ═══════════════════════════════════════════════════════════════════════════
function parseArgs(argv) {
  const opts = {
    live: false,
    loop: false,
    style: 4,
    showCap: true,
    hideG1: false,
    gen: 2,
    theme: "theme1",
    width: Math.min(100, Math.max(56, process.stdout.columns || 100)),
    widthExplicit: false,
    speed: 1,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--live") opts.live = true;
    else if (a === "--loop") opts.loop = true;
    else if (a === "--cap") opts.showCap = true;
    else if (a === "--no-cap") opts.showCap = false;
    else if (a === "--hide-g1") opts.hideG1 = true;
    else if (a === "--theme2") opts.theme = "theme2";
    else if (a === "--style" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (n >= 1 && n <= 4) opts.style = n;
    } else if (a === "--gen" && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (n >= 1 && n <= 4) opts.gen = n;
    } else if (a === "--width" && argv[i + 1]) {
      const w = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(w) && w >= 40) {
        opts.width = w;
        opts.widthExplicit = true;
      }
    } else if (a === "--speed" && argv[i + 1]) {
      const s = Number.parseFloat(argv[++i]);
      if (Number.isFinite(s) && s > 0) opts.speed = s;
    } else if (a === "-h" || a === "--help") {
      console.log(`
用法：
  node scripts/preview-mission-footer.mjs                 静态全览（4 套 Leader 轮次方案对比 + 变体 + 多宽实景）
  node scripts/preview-mission-footer.mjs --style 1..4    指定方案 G-1/2/3/4（默认 4）
  node scripts/preview-mission-footer.mjs --no-cap        隐藏上限分母（默认显示 G2/4 或 G2/∞）
  node scripts/preview-mission-footer.mjs --hide-g1       隐藏 G1，仅 G2+ 显示
  node scripts/preview-mission-footer.mjs --gen 1..4      指定静态实景的代次（默认 2）
  node scripts/preview-mission-footer.mjs --live          实时动画（演进 G1→G2→G3→G4 与五态倒计时）
  node scripts/preview-mission-footer.mjs --live --loop   循环播放动画（Ctrl+C 退出）
  node scripts/preview-mission-footer.mjs --width 80      指定终端宽度（建议 100 / 80 / 68 / 56）
  node scripts/preview-mission-footer.mjs --theme2        切换 Tailwind 色板
`);
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.live) runLive(opts);
else printStatic(opts);
