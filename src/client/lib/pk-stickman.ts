/**
 * 程序化 13 关节点像素格斗小人引擎（零外部素材、纯 Canvas 2D 方块绘制）。
 *
 * 坐标系设计（为何采用局部正向坐标）：
 * - 原点 (0, 0) 位于角色站立中心脚底的地面线；+x 为朝向正前方，+y 为垂直向上（头顶约 1.0）。
 * - 渲染时仅对 x 乘以 `facing (1 | -1)`，保证左右两侧角色招式完全镜像对称、无需维护两套动作数据。
 * - 所有动作按 `samplePose(action, t, staticMode)` 纯函数采样，便于跨动作 `lerpPose` 平滑过渡，
 *   也在 reduced-motion / 墨水屏模式下直接返回定格关键帧。
 */

export type StickmanAction =
  | 'idle'
  | 'enter'
  | 'charge'
  | 'jab'
  | 'cross'
  | 'backfist'
  | 'hook'
  | 'elbow'
  | 'knee'
  | 'kick'
  | 'spinKick'
  | 'sweep'
  | 'uppercut'
  | 'hammer'
  | 'dashPunch'
  | 'block'
  | 'hit'
  | 'hitGut'
  | 'knockback'
  | 'stagger'
  | 'petrify'
  | 'ko'
  | 'win'
  | 'winJump'
  | 'winSpin'
  | 'winFlex'
  | 'bow'
  | 'sit';

export interface Vec2 {
  x: number;
  y: number;
}

/** 13 关节点骨架：头、颈、髋、左肩肘手、右肩肘手、左膝脚、右膝脚。 */
export interface StickmanPose {
  head: Vec2;
  neck: Vec2;
  hip: Vec2;
  lShoulder: Vec2;
  lElbow: Vec2;
  lHand: Vec2;
  rShoulder: Vec2;
  rElbow: Vec2;
  rHand: Vec2;
  lKnee: Vec2;
  lFoot: Vec2;
  rKnee: Vec2;
  rFoot: Vec2;
  /** 局部整体位移（前冲、跃起、击飞弧线） */
  offsetX: number;
  offsetY: number;
  /** 绕髋部旋转弧度（+ 向前倾，- 向后仰倒） */
  tilt: number;
}

export interface ArenaPalette {
  selfInk: string;
  opponentInk: string;
  surface: string;
  surface2: string;
  border: string;
  text2: string;
  text3: string;
  red: string;
  amber: string;
  green: string;
  /** 暖纸色纸屑色板：沿用书架纸面与暖陶土色系，杜绝霓虹与蓝紫渐变 */
  confetti: readonly string[];
  fontUi: string;
  fontSerif: string;
  isEink: boolean;
  isDark: boolean;
}

export type ParticleKind = 'spark' | 'dust' | 'confetti' | 'ring' | 'line' | 'chunk' | 'star' | 'slash';

export interface ArenaParticle {
  kind: ParticleKind;
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  life: number;
  maxLife: number;
  angle: number;
  spin: number;
}

export interface FloatingDamage {
  x: number;
  y: number;
  text: string;
  color: string;
  life: number;
  maxLife: number;
  emphasis: boolean;
}

export interface ArenaEffectsState {
  particles: ArenaParticle[];
  floats: FloatingDamage[];
  shake: number;
  shakeSeed: number;
  /** 所有特效共用确定性状态，保证同一分镜的生成模式跨客户端一致。 */
  rngState: number;
}

export interface FighterRenderInput {
  pose: StickmanPose;
  action: StickmanAction;
  actionTime: number;
  x: number;
  facing: 1 | -1;
  color: string;
  isMe: boolean;
  connected: boolean;
  /** 当前连对数：驱动蓄力气浪圈数与连击残影强度（可选，旧调用方不传即 0） */
  streak?: number;
  /** 受击闪烁强度 0–1：>0 时墨色在原色与红色间高频切换（可选） */
  flash?: number;
  /** 造型轮换种子，未提供时使用 0 号造型。 */
  styleSeed?: number;
}

export interface ArenaFrameInput {
  width: number;
  height: number;
  groundY: number;
  scale: number;
  palette: ArenaPalette;
  left: FighterRenderInput;
  right: FighterRenderInput | null;
  effects: ArenaEffectsState;
  staticMode: boolean;
  /** 结算定格阶段绘制放射速度线 */
  freezeFocusX: number | null;
  /** 像素离屏管线下跳过飘字，主画布会再以全分辨率补画。 */
  skipFloats?: boolean;
}

/** 严格限制粒子总数，保证低端移动端与高分屏下的帧率稳定。 */
export const MAX_PARTICLES = 60;

const DEFAULT_RNG_SEED = 0x6d2b79f5;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpVec(a: Vec2, b: Vec2, t: number): Vec2 {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function easeOutCubic(t: number): number {
  const c = clamp(t, 0, 1);
  return 1 - (1 - c) ** 3;
}

function easeOutQuad(t: number): number {
  const c = clamp(t, 0, 1);
  return 1 - (1 - c) * (1 - c);
}

/**
 * 确定性种子哈希（FNV-1a）：同一回合双方客户端用「题序 + 玩家 id」算出
 * 完全相同的招式轮换，不依赖 Math.random，避免两端动画不一致。
 */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * 按连对数分档、档内按种子轮换出招：
 * 1 直拳/交叉拳/反手背拳，2 摆拳/肘击/提膝撞，3 飞踢/旋风腿/扫堂腿，
 * ≥4 升龙拳/蓄力重锤/旋风腿/蓄力冲拳。
 * seed 缺省 0 时与旧版映射一致（jab/hook/kick/uppercut），保持向后兼容。
 */
export function attackActionForStreak(streak: number, seed = 0): StickmanAction {
  const pool: readonly StickmanAction[] =
    streak >= 4
      ? ['uppercut', 'hammer', 'spinKick', 'dashPunch']
      : streak === 3
        ? ['kick', 'spinKick', 'sweep']
        : streak === 2
          ? ['hook', 'elbow', 'knee']
          : ['jab', 'cross', 'backfist'];
  return pool[Math.abs(Math.trunc(seed)) % pool.length];
}

/**
 * 受击反馈分档：重击（连击≥3 或终结）击退滑步，轻击在后仰/捂腹间按种子轮换。
 */
export function hitActionFor(seed: number, heavy: boolean): StickmanAction {
  if (heavy) return 'knockback';
  return Math.abs(Math.trunc(seed)) % 2 === 0 ? 'hit' : 'hitGut';
}

/**
 * 胜方终局动作：K.O. 在跳跃欢呼/转圈庆祝/秀肌肉间轮换；大比分胜举拳/跳跃/秀肌肉；
 * 险胜行抱拳礼致意；平局抱拳。seed 保证两端一致。
 */
export function winActionFor(opts: {
  ko: boolean;
  marginRatio: number;
  seed: number;
}): StickmanAction {
  const pick = Math.abs(Math.trunc(opts.seed)) % 3;
  if (opts.ko) return (['winJump', 'winSpin', 'winFlex'] as const)[pick];
  if (opts.marginRatio >= 0.35) return (['win', 'winJump', 'winFlex'] as const)[pick];
  return 'bow';
}

/** 从挂载容器读取实时 CSS 变量，自动适配浅色、暗色与墨水屏。 */
export function readArenaPalette(el: Element | null): ArenaPalette {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const isEink = root?.getAttribute('data-eink') === 'on';
  const isDark = root?.getAttribute('data-theme') === 'dark';

  if (isEink) {
    return {
      selfInk: '#000000',
      opponentInk: '#000000',
      surface: '#ffffff',
      surface2: '#ffffff',
      border: '#000000',
      text2: '#000000',
      text3: '#000000',
      red: '#000000',
      amber: '#000000',
      green: '#000000',
      confetti: ['#000000'],
      fontUi: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
      fontSerif: '"Songti SC", Georgia, serif',
      isEink: true,
      isDark: false,
    };
  }

  const cs = el && typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
  const read = (name: string, fallback: string): string => {
    const val = cs?.getPropertyValue(name).trim();
    return val || fallback;
  };

  // 纸屑选用书架织物与宣纸暖色调，在暗色下保持柔和明度，避免刺眼霓虹。
  const confetti = isDark
    ? ['#e6c79c', '#d88c6a', '#8db59a', '#f2dfc4', '#ff9f0a']
    : ['#d89e57', '#c26b54', '#5c8a6c', '#e6cba3', '#a64b00'];

  return {
    selfInk: read('--text', isDark ? '#f5f5f7' : '#1d1d1f'),
    opponentInk: read('--accent', isDark ? '#ff9f0a' : '#a64b00'),
    surface: read('--surface', isDark ? '#1c1c1e' : '#ffffff'),
    surface2: read('--surface-2', isDark ? '#2c2c2e' : '#efeff4'),
    border: read('--border', isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.09)'),
    text2: read('--text-2', isDark ? '#c7c7cc' : '#424245'),
    text3: read('--text-3', isDark ? '#9a9aa0' : '#5e5e62'),
    red: read('--red', isDark ? '#ff6961' : '#c22525'),
    amber: read('--amber', isDark ? '#ff9f0a' : '#a64b00'),
    green: read('--green', isDark ? '#30d158' : '#1b7333'),
    confetti,
    fontUi: read('--font-ui', '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'),
    fontSerif: read('--font-serif', '"New York", "Songti SC", Georgia, serif'),
    isEink: false,
    isDark,
  };
}

export function lerpPose(a: StickmanPose, b: StickmanPose, rawT: number): StickmanPose {
  const t = clamp(rawT, 0, 1);
  return {
    head: lerpVec(a.head, b.head, t),
    neck: lerpVec(a.neck, b.neck, t),
    hip: lerpVec(a.hip, b.hip, t),
    lShoulder: lerpVec(a.lShoulder, b.lShoulder, t),
    lElbow: lerpVec(a.lElbow, b.lElbow, t),
    lHand: lerpVec(a.lHand, b.lHand, t),
    rShoulder: lerpVec(a.rShoulder, b.rShoulder, t),
    rElbow: lerpVec(a.rElbow, b.rElbow, t),
    rHand: lerpVec(a.rHand, b.rHand, t),
    lKnee: lerpVec(a.lKnee, b.lKnee, t),
    lFoot: lerpVec(a.lFoot, b.lFoot, t),
    rKnee: lerpVec(a.rKnee, b.rKnee, t),
    rFoot: lerpVec(a.rFoot, b.rFoot, t),
    offsetX: lerp(a.offsetX, b.offsetX, t),
    offsetY: lerp(a.offsetY, b.offsetY, t),
    tilt: lerp(a.tilt, b.tilt, t),
  };
}

function baseGuardPose(): StickmanPose {
  return {
    head: { x: 0.03, y: 0.90 },
    neck: { x: 0.02, y: 0.77 },
    hip: { x: -0.02, y: 0.45 },
    lShoulder: { x: -0.04, y: 0.74 },
    lElbow: { x: -0.11, y: 0.58 },
    lHand: { x: 0.07, y: 0.67 },
    rShoulder: { x: 0.08, y: 0.74 },
    rElbow: { x: 0.16, y: 0.59 },
    rHand: { x: 0.27, y: 0.70 },
    lKnee: { x: -0.14, y: 0.23 },
    lFoot: { x: -0.22, y: 0.0 },
    rKnee: { x: 0.14, y: 0.24 },
    rFoot: { x: 0.20, y: 0.0 },
    offsetX: 0,
    offsetY: 0,
    tilt: 0,
  };
}

/**
 * 采样指定动作在 elapsedSec 时刻的 13 关节姿势。
 * `staticMode = true` 时直接返回各动作最具辨识度的定格瞬间，适配 reduced-motion 与墨水屏。
 */
export function samplePose(
  action: StickmanAction,
  elapsedSec: number,
  staticMode: boolean
): StickmanPose {
  const t = Math.max(0, elapsedSec);

  switch (action) {
    case 'idle': {
      const b = staticMode ? 0 : Math.sin(t * 3.4);
      const sway = staticMode ? 0 : Math.sin(t * 1.7) * 0.015;
      const p = baseGuardPose();
      p.head.y += b * 0.018;
      p.head.x += sway;
      p.neck.y += b * 0.016;
      p.neck.x += sway;
      p.hip.y += b * 0.01;
      p.lShoulder.y += b * 0.016;
      p.rShoulder.y += b * 0.016;
      p.lHand.y += b * 0.024;
      p.rHand.y += b * 0.028;
      p.rHand.x += sway * 1.4;
      return p;
    }

    case 'enter': {
      // 入场滑步：自场外疾跑冲入 → 急停下蹲稳住 → 起身架势（x 位移由渲染层同步滑入）
      const guard = baseGuardPose();
      if (staticMode) return guard;
      const run: StickmanPose = {
        head: { x: 0.20, y: 0.84 },
        neck: { x: 0.16, y: 0.72 },
        hip: { x: 0.02, y: 0.46 },
        lShoulder: { x: 0.08, y: 0.70 },
        lElbow: { x: -0.10, y: 0.60 },
        lHand: { x: 0.06, y: 0.52 },
        rShoulder: { x: 0.22, y: 0.70 },
        rElbow: { x: 0.34, y: 0.58 },
        rHand: { x: 0.24, y: 0.72 },
        lKnee: { x: -0.20, y: 0.28 },
        lFoot: { x: -0.38, y: 0.14 },
        rKnee: { x: 0.26, y: 0.30 },
        rFoot: { x: 0.30, y: 0.04 },
        offsetX: 0,
        offsetY: 0.05,
        tilt: 0.08,
      };
      const land: StickmanPose = {
        ...baseGuardPose(),
        head: { x: 0.10, y: 0.76 },
        neck: { x: 0.07, y: 0.64 },
        hip: { x: -0.04, y: 0.35 },
        lKnee: { x: -0.18, y: 0.19 },
        rKnee: { x: 0.18, y: 0.19 },
        offsetX: 0.03,
      };
      if (t < 0.52) {
        const stride = Math.sin(t * 22) * 0.05;
        const pose = lerpPose(run, land, easeOutQuad(clamp((t - 0.34) / 0.18, 0, 1)));
        pose.lFoot.x += stride;
        pose.rFoot.x -= stride;
        pose.offsetY += Math.abs(Math.sin(t * 22)) * 0.03;
        return pose;
      }
      if (t < 0.68) return land;
      return lerpPose(land, guard, easeOutCubic((t - 0.68) / 0.24));
    }

    case 'charge': {
      // 蓄势下蹲：压低重心、双拳收腰、轻微蓄力震颤
      const vib = staticMode ? 0 : Math.sin(t * 34) * 0.009;
      const pulse = staticMode ? 0.5 : (Math.sin(t * 6.5) + 1) * 0.5;
      return {
        head: { x: 0.13 + vib, y: 0.78 - pulse * 0.015 },
        neck: { x: 0.10 + vib, y: 0.66 - pulse * 0.015 },
        hip: { x: -0.05, y: 0.37 },
        lShoulder: { x: 0.04, y: 0.64 },
        lElbow: { x: -0.15, y: 0.53 },
        lHand: { x: -0.05 + vib, y: 0.48 },
        rShoulder: { x: 0.14, y: 0.63 },
        rElbow: { x: 0.02, y: 0.49 },
        rHand: { x: 0.16 + vib, y: 0.52 },
        lKnee: { x: -0.18, y: 0.21 },
        lFoot: { x: -0.27, y: 0.0 },
        rKnee: { x: 0.20, y: 0.22 },
        rFoot: { x: 0.26, y: 0.0 },
        offsetX: 0.04,
        offsetY: 0,
        tilt: 0,
      };
    }

    case 'jab': {
      // 连对 1：快直拳（蓄力 0.12s → 爆发直刺 0.12-0.30s → 收拳）
      const guard = baseGuardPose();
      const windup: StickmanPose = {
        ...baseGuardPose(),
        head: { x: -0.02, y: 0.89 },
        neck: { x: -0.03, y: 0.76 },
        rElbow: { x: -0.04, y: 0.61 },
        rHand: { x: 0.09, y: 0.68 },
        offsetX: -0.04,
      };
      const peak: StickmanPose = {
        head: { x: 0.16, y: 0.88 },
        neck: { x: 0.13, y: 0.76 },
        hip: { x: 0.03, y: 0.45 },
        lShoulder: { x: 0.04, y: 0.74 },
        lElbow: { x: -0.10, y: 0.62 },
        lHand: { x: 0.05, y: 0.71 },
        rShoulder: { x: 0.20, y: 0.75 },
        rElbow: { x: 0.47, y: 0.75 },
        rHand: { x: 0.74, y: 0.76 },
        lKnee: { x: -0.16, y: 0.23 },
        lFoot: { x: -0.28, y: 0.0 },
        rKnee: { x: 0.22, y: 0.24 },
        rFoot: { x: 0.28, y: 0.0 },
        offsetX: 0.16,
        offsetY: 0,
        tilt: 0,
      };
      if (staticMode) return peak;
      if (t < 0.11) return lerpPose(guard, windup, easeOutQuad(t / 0.11));
      if (t < 0.24) return lerpPose(windup, peak, easeOutCubic((t - 0.11) / 0.13));
      if (t < 0.44) return peak;
      return lerpPose(peak, guard, easeOutCubic((t - 0.44) / 0.26));
    }

    case 'cross': {
      // 连对 1 变体：后手交叉拳（拧腰送肩、后脚蹬地，拳程比直拳更长）
      const guard = baseGuardPose();
      const coil: StickmanPose = {
        ...baseGuardPose(),
        head: { x: -0.04, y: 0.88 },
        neck: { x: -0.05, y: 0.76 },
        lShoulder: { x: 0.06, y: 0.74 },
        lHand: { x: 0.24, y: 0.70 },
        rShoulder: { x: -0.12, y: 0.74 },
        rElbow: { x: -0.20, y: 0.60 },
        rHand: { x: -0.08, y: 0.70 },
        offsetX: -0.05,
      };
      const peak: StickmanPose = {
        head: { x: 0.14, y: 0.87 },
        neck: { x: 0.12, y: 0.75 },
        hip: { x: 0.04, y: 0.45 },
        lShoulder: { x: -0.02, y: 0.73 },
        lElbow: { x: -0.16, y: 0.62 },
        lHand: { x: -0.06, y: 0.74 },
        rShoulder: { x: 0.22, y: 0.75 },
        rElbow: { x: 0.52, y: 0.76 },
        rHand: { x: 0.83, y: 0.77 },
        lKnee: { x: -0.12, y: 0.24 },
        lFoot: { x: -0.24, y: 0.05 },
        rKnee: { x: 0.24, y: 0.23 },
        rFoot: { x: 0.30, y: 0.0 },
        offsetX: 0.18,
        offsetY: 0,
        tilt: 0.04,
      };
      if (staticMode) return peak;
      if (t < 0.14) return lerpPose(guard, coil, easeOutQuad(t / 0.14));
      if (t < 0.28) return lerpPose(coil, peak, easeOutCubic((t - 0.14) / 0.14));
      if (t < 0.48) return peak;
      return lerpPose(peak, guard, easeOutCubic((t - 0.48) / 0.28));
    }

    case 'elbow': {
      // 连对 2 变体：上步肘击（贴身短打，肘尖前顶、另一手护脸、提膝助势）
      const guard = baseGuardPose();
      const peak: StickmanPose = {
        head: { x: 0.16, y: 0.86 },
        neck: { x: 0.13, y: 0.74 },
        hip: { x: 0.05, y: 0.44 },
        lShoulder: { x: 0.05, y: 0.72 },
        lElbow: { x: 0.10, y: 0.58 },
        lHand: { x: 0.22, y: 0.80 },
        rShoulder: { x: 0.20, y: 0.74 },
        rElbow: { x: 0.58, y: 0.72 },
        rHand: { x: 0.40, y: 0.58 },
        lKnee: { x: -0.14, y: 0.22 },
        lFoot: { x: -0.26, y: 0.0 },
        rKnee: { x: 0.30, y: 0.34 },
        rFoot: { x: 0.24, y: 0.12 },
        offsetX: 0.26,
        offsetY: 0.02,
        tilt: 0.06,
      };
      if (staticMode) return peak;
      if (t < 0.16) return lerpPose(guard, { ...guard, offsetX: -0.04 }, easeOutQuad(t / 0.16));
      if (t < 0.30) return lerpPose(guard, peak, easeOutCubic((t - 0.16) / 0.14));
      if (t < 0.50) return peak;
      return lerpPose(peak, guard, easeOutCubic((t - 0.50) / 0.28));
    }

    case 'hook': {
      // 连对 2：重摆拳（大幅拧腰转肩，圆弧横扫）
      const guard = baseGuardPose();
      const coil: StickmanPose = {
        head: { x: -0.05, y: 0.86 },
        neck: { x: -0.06, y: 0.74 },
        hip: { x: -0.06, y: 0.43 },
        lShoulder: { x: 0.02, y: 0.72 },
        lElbow: { x: 0.14, y: 0.61 },
        lHand: { x: 0.22, y: 0.71 },
        rShoulder: { x: -0.13, y: 0.72 },
        rElbow: { x: -0.28, y: 0.64 },
        rHand: { x: -0.22, y: 0.73 },
        lKnee: { x: -0.17, y: 0.22 },
        lFoot: { x: -0.26, y: 0.0 },
        rKnee: { x: 0.14, y: 0.22 },
        rFoot: { x: 0.22, y: 0.0 },
        offsetX: -0.06,
        offsetY: 0,
        tilt: 0,
      };
      const swing: StickmanPose = {
        head: { x: 0.18, y: 0.86 },
        neck: { x: 0.15, y: 0.74 },
        hip: { x: 0.06, y: 0.44 },
        lShoulder: { x: 0.04, y: 0.72 },
        lElbow: { x: -0.14, y: 0.61 },
        lHand: { x: -0.04, y: 0.72 },
        rShoulder: { x: 0.24, y: 0.74 },
        rElbow: { x: 0.46, y: 0.79 },
        rHand: { x: 0.68, y: 0.74 },
        lKnee: { x: -0.13, y: 0.23 },
        lFoot: { x: -0.25, y: 0.0 },
        rKnee: { x: 0.25, y: 0.23 },
        rFoot: { x: 0.30, y: 0.0 },
        offsetX: 0.20,
        offsetY: 0.02,
        tilt: 0,
      };
      if (staticMode) return swing;
      if (t < 0.15) return lerpPose(guard, coil, easeOutQuad(t / 0.15));
      if (t < 0.30) return lerpPose(coil, swing, easeOutCubic((t - 0.15) / 0.15));
      if (t < 0.50) return swing;
      return lerpPose(swing, guard, easeOutCubic((t - 0.50) / 0.28));
    }

    case 'kick': {
      // 连对 3：凌空飞踢（屈膝跃起，前腿横踹拉满）
      const guard = baseGuardPose();
      const crouch: StickmanPose = {
        ...baseGuardPose(),
        head: { x: 0.08, y: 0.77 },
        neck: { x: 0.06, y: 0.65 },
        hip: { x: -0.04, y: 0.35 },
        lKnee: { x: -0.16, y: 0.19 },
        rKnee: { x: 0.16, y: 0.19 },
        offsetX: 0.02,
        offsetY: 0,
      };
      const flying: StickmanPose = {
        head: { x: -0.16, y: 0.86 },
        neck: { x: -0.13, y: 0.74 },
        hip: { x: 0.02, y: 0.48 },
        lShoulder: { x: -0.18, y: 0.72 },
        lElbow: { x: -0.32, y: 0.60 },
        lHand: { x: -0.26, y: 0.48 },
        rShoulder: { x: -0.07, y: 0.72 },
        rElbow: { x: 0.08, y: 0.64 },
        rHand: { x: 0.18, y: 0.73 },
        lKnee: { x: -0.12, y: 0.26 },
        lFoot: { x: -0.25, y: 0.18 },
        rKnee: { x: 0.40, y: 0.53 },
        rFoot: { x: 0.79, y: 0.57 },
        offsetX: 0.24,
        offsetY: 0.26,
        tilt: 0,
      };
      if (staticMode) return flying;
      if (t < 0.13) return lerpPose(guard, crouch, easeOutQuad(t / 0.13));
      if (t < 0.29) return lerpPose(crouch, flying, easeOutCubic((t - 0.13) / 0.16));
      if (t < 0.50) return flying;
      return lerpPose(flying, guard, easeOutCubic((t - 0.50) / 0.28));
    }

    case 'uppercut': {
      // 连对 ≥ 4：升龙拳（极低蓄力 → 腾空直冲天际）
      const guard = baseGuardPose();
      const dip: StickmanPose = {
        head: { x: 0.12, y: 0.69 },
        neck: { x: 0.09, y: 0.57 },
        hip: { x: -0.04, y: 0.30 },
        lShoulder: { x: 0.02, y: 0.55 },
        lElbow: { x: -0.12, y: 0.46 },
        lHand: { x: 0.04, y: 0.54 },
        rShoulder: { x: 0.14, y: 0.54 },
        rElbow: { x: 0.12, y: 0.36 },
        rHand: { x: 0.22, y: 0.27 },
        lKnee: { x: -0.18, y: 0.17 },
        lFoot: { x: -0.24, y: 0.0 },
        rKnee: { x: 0.20, y: 0.17 },
        rFoot: { x: 0.24, y: 0.0 },
        offsetX: 0.06,
        offsetY: 0,
        tilt: 0,
      };
      const rise: StickmanPose = {
        head: { x: 0.06, y: 0.94 },
        neck: { x: 0.04, y: 0.81 },
        hip: { x: -0.01, y: 0.49 },
        lShoulder: { x: -0.04, y: 0.78 },
        lElbow: { x: -0.16, y: 0.63 },
        lHand: { x: -0.10, y: 0.51 },
        rShoulder: { x: 0.11, y: 0.82 },
        rElbow: { x: 0.17, y: 1.07 },
        rHand: { x: 0.15, y: 1.32 },
        lKnee: { x: -0.08, y: 0.23 },
        lFoot: { x: -0.10, y: 0.02 },
        rKnee: { x: 0.23, y: 0.50 },
        rFoot: { x: 0.14, y: 0.28 },
        offsetX: 0.20,
        offsetY: 0.36,
        tilt: 0,
      };
      if (staticMode) return rise;
      if (t < 0.15) return lerpPose(guard, dip, easeOutQuad(t / 0.15));
      if (t < 0.34) return lerpPose(dip, rise, easeOutCubic((t - 0.15) / 0.19));
      if (t < 0.56) return rise;
      return lerpPose(rise, guard, easeOutCubic((t - 0.56) / 0.30));
    }

    case 'spinKick': {
      // 连对 3/≥4 变体：旋风腿（腾空拧身、横腿扫出一整圈，靠 tilt + 腿弧读出旋转）
      const guard = baseGuardPose();
      const crouch: StickmanPose = {
        ...baseGuardPose(),
        head: { x: -0.02, y: 0.76 },
        neck: { x: -0.03, y: 0.64 },
        hip: { x: -0.05, y: 0.34 },
        rElbow: { x: -0.16, y: 0.54 },
        rHand: { x: -0.28, y: 0.66 },
        lKnee: { x: -0.18, y: 0.18 },
        rKnee: { x: 0.16, y: 0.18 },
        offsetX: -0.04,
      };
      const sweep: StickmanPose = {
        head: { x: -0.20, y: 0.84 },
        neck: { x: -0.16, y: 0.72 },
        hip: { x: 0.0, y: 0.47 },
        lShoulder: { x: -0.22, y: 0.70 },
        lElbow: { x: -0.38, y: 0.60 },
        lHand: { x: -0.30, y: 0.46 },
        rShoulder: { x: -0.09, y: 0.71 },
        rElbow: { x: 0.10, y: 0.66 },
        rHand: { x: 0.24, y: 0.78 },
        lKnee: { x: -0.10, y: 0.24 },
        lFoot: { x: -0.06, y: 0.06 },
        rKnee: { x: 0.44, y: 0.56 },
        rFoot: { x: 0.86, y: 0.60 },
        offsetX: 0.22,
        offsetY: 0.30,
        tilt: -0.10,
      };
      if (staticMode) return sweep;
      if (t < 0.15) return lerpPose(guard, crouch, easeOutQuad(t / 0.15));
      if (t < 0.34) {
        const pose = lerpPose(crouch, sweep, easeOutCubic((t - 0.15) / 0.19));
        // 旋转中段身体再多拧一截，落地前回正
        pose.tilt -= Math.sin(((t - 0.15) / 0.19) * Math.PI) * 0.16;
        return pose;
      }
      if (t < 0.54) return sweep;
      return lerpPose(sweep, guard, easeOutCubic((t - 0.54) / 0.30));
    }

    case 'hammer': {
      // 连对 ≥4 变体：蓄力重锤（双手抱拳举过头顶腾空下砸，落地深蹲卸力）
      const guard = baseGuardPose();
      const raised: StickmanPose = {
        head: { x: 0.02, y: 0.90 },
        neck: { x: 0.01, y: 0.78 },
        hip: { x: -0.01, y: 0.47 },
        lShoulder: { x: -0.05, y: 0.76 },
        lElbow: { x: 0.02, y: 1.02 },
        lHand: { x: 0.14, y: 1.26 },
        rShoulder: { x: 0.09, y: 0.76 },
        rElbow: { x: 0.14, y: 1.03 },
        rHand: { x: 0.18, y: 1.27 },
        lKnee: { x: -0.12, y: 0.26 },
        lFoot: { x: -0.16, y: 0.06 },
        rKnee: { x: 0.18, y: 0.28 },
        rFoot: { x: 0.20, y: 0.08 },
        offsetX: 0.10,
        offsetY: 0.30,
        tilt: -0.06,
      };
      const slam: StickmanPose = {
        head: { x: 0.20, y: 0.72 },
        neck: { x: 0.16, y: 0.61 },
        hip: { x: -0.02, y: 0.34 },
        lShoulder: { x: 0.10, y: 0.59 },
        lElbow: { x: 0.30, y: 0.42 },
        lHand: { x: 0.52, y: 0.26 },
        rShoulder: { x: 0.18, y: 0.58 },
        rElbow: { x: 0.36, y: 0.40 },
        rHand: { x: 0.56, y: 0.24 },
        lKnee: { x: -0.20, y: 0.18 },
        lFoot: { x: -0.28, y: 0.0 },
        rKnee: { x: 0.22, y: 0.18 },
        rFoot: { x: 0.28, y: 0.0 },
        offsetX: 0.24,
        offsetY: 0,
        tilt: 0.10,
      };
      if (staticMode) return slam;
      if (t < 0.18) return lerpPose(guard, { ...guard, offsetX: 0.02, offsetY: -0.02 }, easeOutQuad(t / 0.18));
      if (t < 0.38) return lerpPose(guard, raised, easeOutCubic((t - 0.18) / 0.20));
      if (t < 0.50) return lerpPose(raised, slam, easeOutCubic((t - 0.38) / 0.12));
      if (t < 0.68) return slam;
      return lerpPose(slam, guard, easeOutCubic((t - 0.68) / 0.30));
    }


    case 'backfist': {
      // 连对 1 变体：反手背拳（拧身蓄势 → 反手横扫，另一手护脸、轻微腾空）
      const guard = baseGuardPose();
      const coil: StickmanPose = {
        ...baseGuardPose(),
        head: { x: -0.05, y: 0.88 },
        neck: { x: -0.06, y: 0.75 },
        rShoulder: { x: -0.10, y: 0.73 },
        rElbow: { x: -0.26, y: 0.64 },
        rHand: { x: -0.34, y: 0.78 },
        offsetX: -0.05,
        tilt: -0.08,
      };
      const peak: StickmanPose = {
        head: { x: 0.12, y: 0.90 },
        neck: { x: 0.10, y: 0.77 },
        hip: { x: 0.02, y: 0.47 },
        lShoulder: { x: 0.02, y: 0.75 },
        lElbow: { x: 0.10, y: 0.60 },
        lHand: { x: 0.24, y: 0.82 },
        rShoulder: { x: 0.18, y: 0.76 },
        rElbow: { x: 0.44, y: 0.78 },
        rHand: { x: 0.70, y: 0.80 },
        lKnee: { x: -0.10, y: 0.26 },
        lFoot: { x: -0.24, y: 0.04 },
        rKnee: { x: 0.20, y: 0.26 },
        rFoot: { x: 0.26, y: 0.02 },
        offsetX: 0.16,
        offsetY: 0.05,
        tilt: 0.06,
      };
      if (staticMode) return peak;
      if (t < 0.14) return lerpPose(guard, coil, easeOutQuad(t / 0.14));
      if (t < 0.28) return lerpPose(coil, peak, easeOutCubic((t - 0.14) / 0.14));
      if (t < 0.48) return peak;
      return lerpPose(peak, guard, easeOutCubic((t - 0.48) / 0.28));
    }

    case 'knee': {
      // 连对 2 变体：提膝撞（双手下拉借力，前膝顶到腰高、身体前压）
      const guard = baseGuardPose();
      const peak: StickmanPose = {
        head: { x: 0.16, y: 0.86 },
        neck: { x: 0.13, y: 0.74 },
        hip: { x: 0.02, y: 0.46 },
        lShoulder: { x: 0.04, y: 0.72 },
        lElbow: { x: -0.14, y: 0.58 },
        lHand: { x: -0.20, y: 0.44 },
        rShoulder: { x: 0.20, y: 0.72 },
        rElbow: { x: 0.34, y: 0.58 },
        rHand: { x: 0.30, y: 0.42 },
        lKnee: { x: -0.06, y: 0.24 },
        lFoot: { x: -0.12, y: 0.0 },
        rKnee: { x: 0.42, y: 0.52 },
        rFoot: { x: 0.32, y: 0.24 },
        offsetX: 0.16,
        offsetY: 0.04,
        tilt: 0.08,
      };
      if (staticMode) return peak;
      if (t < 0.15) return lerpPose(guard, { ...guard, offsetX: -0.04, offsetY: -0.03 }, easeOutQuad(t / 0.15));
      if (t < 0.30) return lerpPose(guard, peak, easeOutCubic((t - 0.15) / 0.15));
      if (t < 0.50) return peak;
      return lerpPose(peak, guard, easeOutCubic((t - 0.50) / 0.28));
    }

    case 'sweep': {
      // 连对 3 变体：扫堂腿（深蹲贴地，一手撑地、前腿沿地面横扫伸直）
      const guard = baseGuardPose();
      const crouch: StickmanPose = {
        ...baseGuardPose(),
        head: { x: 0.04, y: 0.72 },
        neck: { x: 0.02, y: 0.60 },
        hip: { x: -0.06, y: 0.32 },
        lKnee: { x: -0.20, y: 0.16 },
        rKnee: { x: 0.18, y: 0.16 },
        offsetX: -0.04,
      };
      const peak: StickmanPose = {
        head: { x: 0.10, y: 0.62 },
        neck: { x: 0.07, y: 0.52 },
        hip: { x: -0.04, y: 0.27 },
        lShoulder: { x: 0.0, y: 0.50 },
        lElbow: { x: 0.02, y: 0.28 },
        lHand: { x: 0.06, y: 0.05 },
        rShoulder: { x: 0.14, y: 0.50 },
        rElbow: { x: -0.02, y: 0.62 },
        rHand: { x: -0.24, y: 0.70 },
        lKnee: { x: -0.20, y: 0.14 },
        lFoot: { x: -0.32, y: 0.0 },
        rKnee: { x: 0.38, y: 0.10 },
        rFoot: { x: 0.76, y: 0.03 },
        offsetX: 0.12,
        offsetY: 0,
        tilt: 0.10,
      };
      if (staticMode) return peak;
      if (t < 0.15) return lerpPose(guard, crouch, easeOutQuad(t / 0.15));
      if (t < 0.32) return lerpPose(crouch, peak, easeOutCubic((t - 0.15) / 0.17));
      if (t < 0.52) return peak;
      return lerpPose(peak, guard, easeOutCubic((t - 0.52) / 0.30));
    }

    case 'dashPunch': {
      // 连对 ≥4 变体：蓄力冲拳（深蓄力后撤 → 大步突进、直拳拉满、后腿蹬直）
      const guard = baseGuardPose();
      const coil: StickmanPose = {
        head: { x: 0.02, y: 0.78 },
        neck: { x: 0.0, y: 0.66 },
        hip: { x: -0.10, y: 0.38 },
        lShoulder: { x: -0.06, y: 0.64 },
        lElbow: { x: 0.08, y: 0.54 },
        lHand: { x: 0.20, y: 0.68 },
        rShoulder: { x: 0.06, y: 0.63 },
        rElbow: { x: -0.10, y: 0.50 },
        rHand: { x: -0.06, y: 0.44 },
        lKnee: { x: -0.22, y: 0.20 },
        lFoot: { x: -0.34, y: 0.0 },
        rKnee: { x: 0.10, y: 0.18 },
        rFoot: { x: 0.16, y: 0.0 },
        offsetX: -0.12,
        offsetY: 0,
        tilt: -0.06,
      };
      const peak: StickmanPose = {
        head: { x: 0.18, y: 0.86 },
        neck: { x: 0.15, y: 0.74 },
        hip: { x: 0.04, y: 0.45 },
        lShoulder: { x: 0.07, y: 0.72 },
        lElbow: { x: 0.14, y: 0.58 },
        lHand: { x: 0.28, y: 0.80 },
        rShoulder: { x: 0.22, y: 0.73 },
        rElbow: { x: 0.46, y: 0.72 },
        rHand: { x: 0.72, y: 0.72 },
        lKnee: { x: -0.24, y: 0.24 },
        lFoot: { x: -0.44, y: 0.03 },
        rKnee: { x: 0.24, y: 0.22 },
        rFoot: { x: 0.32, y: 0.0 },
        offsetX: 0.26,
        offsetY: 0.02,
        tilt: 0.10,
      };
      if (staticMode) return peak;
      if (t < 0.18) return lerpPose(guard, coil, easeOutQuad(t / 0.18));
      if (t < 0.34) return lerpPose(coil, peak, easeOutCubic((t - 0.18) / 0.16));
      if (t < 0.54) return peak;
      return lerpPose(peak, guard, easeOutCubic((t - 0.54) / 0.30));
    }

    case 'block': {
      // 双方都对互伤格挡：双小臂交叉护头、扎马步顶住冲击
      const recoil = staticMode ? 0 : Math.exp(-t * 8) * -0.09;
      return {
        head: { x: -0.04, y: 0.86 },
        neck: { x: -0.05, y: 0.74 },
        hip: { x: -0.08, y: 0.42 },
        lShoulder: { x: -0.08, y: 0.72 },
        lElbow: { x: 0.11, y: 0.65 },
        lHand: { x: 0.17, y: 0.86 },
        rShoulder: { x: 0.02, y: 0.72 },
        rElbow: { x: 0.18, y: 0.63 },
        rHand: { x: 0.10, y: 0.87 },
        lKnee: { x: -0.20, y: 0.22 },
        lFoot: { x: -0.30, y: 0.0 },
        rKnee: { x: 0.15, y: 0.22 },
        rFoot: { x: 0.22, y: 0.0 },
        offsetX: recoil,
        offsetY: 0,
        tilt: 0,
      };
    }

    case 'hit': {
      // 受击后仰：头颈猛仰、双臂张开失衡、向后退滑
      const decay = staticMode ? 1 : clamp(1 - Math.max(0, t - 0.22) / 0.45, 0.25, 1);
      const push = -0.18 * decay;
      return {
        head: { x: -0.22, y: 0.86 },
        neck: { x: -0.14, y: 0.74 },
        hip: { x: -0.02, y: 0.44 },
        lShoulder: { x: -0.18, y: 0.72 },
        lElbow: { x: -0.33, y: 0.62 },
        lHand: { x: -0.44, y: 0.74 },
        rShoulder: { x: -0.08, y: 0.74 },
        rElbow: { x: 0.08, y: 0.68 },
        rHand: { x: 0.22, y: 0.79 },
        lKnee: { x: -0.16, y: 0.22 },
        lFoot: { x: -0.26, y: 0.0 },
        rKnee: { x: 0.14, y: 0.25 },
        rFoot: { x: 0.22, y: 0.06 },
        offsetX: push,
        offsetY: 0,
        tilt: 0,
      };
    }

    case 'hitGut': {
      // 受击变体（轻击轮换）：捂腹弯腰，头颈前探、双手护住腹部、膝盖发软
      const shudder = staticMode ? 0 : Math.sin(t * 26) * Math.exp(-t * 6) * 0.02;
      return {
        head: { x: 0.24 + shudder, y: 0.70 },
        neck: { x: 0.18, y: 0.59 },
        hip: { x: -0.04, y: 0.40 },
        lShoulder: { x: 0.12, y: 0.57 },
        lElbow: { x: 0.02, y: 0.44 },
        lHand: { x: 0.16, y: 0.42 },
        rShoulder: { x: 0.20, y: 0.56 },
        rElbow: { x: 0.10, y: 0.42 },
        rHand: { x: 0.20, y: 0.40 },
        lKnee: { x: -0.14, y: 0.20 },
        lFoot: { x: -0.22, y: 0.0 },
        rKnee: { x: 0.16, y: 0.20 },
        rFoot: { x: 0.20, y: 0.0 },
        offsetX: -0.12,
        offsetY: 0,
        tilt: 0.05,
      };
    }

    case 'knockback': {
      // 受击变体（重击）：整个人被顶得后仰滑退，双脚拖地、双臂乱摆找平衡
      const slide = staticMode ? 1 : easeOutCubic(clamp(t / 0.30, 0, 1));
      const flail = staticMode ? 0 : Math.sin(t * 16) * Math.exp(-t * 3.5) * 0.07;
      return {
        head: { x: -0.28, y: 0.82 },
        neck: { x: -0.19, y: 0.70 },
        hip: { x: -0.04, y: 0.42 },
        lShoulder: { x: -0.23, y: 0.68 },
        lElbow: { x: -0.40, y: 0.80 + flail },
        lHand: { x: -0.52, y: 0.68 + flail },
        rShoulder: { x: -0.12, y: 0.71 },
        rElbow: { x: 0.06, y: 0.84 - flail },
        rHand: { x: 0.20, y: 0.72 - flail },
        lKnee: { x: -0.10, y: 0.20 },
        lFoot: { x: -0.06, y: 0.02 },
        rKnee: { x: 0.16, y: 0.24 },
        rFoot: { x: 0.30, y: 0.0 },
        offsetX: -0.40 * slide,
        offsetY: 0.03 * slide,
        tilt: -0.14 * slide,
      };
    }

    case 'stagger': {
      // 答错踉跄抱头：左右摇晃、双手抱头懊恼
      const sway = staticMode ? 0.04 : Math.sin(t * 7.5) * 0.065;
      const dip = staticMode ? 0.02 : Math.abs(Math.sin(t * 7.5)) * 0.025;
      return {
        head: { x: 0.08 + sway, y: 0.81 - dip },
        neck: { x: 0.05 + sway * 0.8, y: 0.69 - dip },
        hip: { x: -0.03 + sway * 0.4, y: 0.41 - dip * 0.5 },
        lShoulder: { x: -0.02 + sway * 0.7, y: 0.68 - dip },
        lElbow: { x: -0.14 + sway, y: 0.81 - dip },
        lHand: { x: 0.0 + sway, y: 0.86 - dip },
        rShoulder: { x: 0.11 + sway * 0.7, y: 0.68 - dip },
        rElbow: { x: 0.24 + sway, y: 0.80 - dip },
        rHand: { x: 0.14 + sway, y: 0.86 - dip },
        lKnee: { x: -0.12 + sway * 0.5, y: 0.20 },
        lFoot: { x: -0.18, y: 0.0 },
        rKnee: { x: 0.14 + sway * 0.5, y: 0.20 },
        rFoot: { x: 0.20, y: 0.0 },
        offsetX: -0.04,
        offsetY: 0,
        tilt: 0,
      };
    }

    case 'petrify': {
      // 超时石化：彻底僵直定格、毫无呼吸起伏
      return {
        head: { x: 0.0, y: 0.91 },
        neck: { x: 0.0, y: 0.78 },
        hip: { x: 0.0, y: 0.46 },
        lShoulder: { x: -0.07, y: 0.76 },
        lElbow: { x: -0.16, y: 0.60 },
        lHand: { x: -0.12, y: 0.46 },
        rShoulder: { x: 0.07, y: 0.76 },
        rElbow: { x: 0.17, y: 0.62 },
        rHand: { x: 0.13, y: 0.48 },
        lKnee: { x: -0.06, y: 0.23 },
        lFoot: { x: -0.08, y: 0.0 },
        rKnee: { x: 0.06, y: 0.23 },
        rFoot: { x: 0.08, y: 0.0 },
        offsetX: 0,
        offsetY: 0,
        tilt: 0,
      };
    }

    case 'ko': {
      // 击飞倒地：抛物线后飞 → 落地回弹 → 仰面躺平（头顶星星转圈由渲染器补绘）
      const lying: StickmanPose = {
        head: { x: -0.44, y: 0.13 },
        neck: { x: -0.32, y: 0.10 },
        hip: { x: 0.0, y: 0.09 },
        lShoulder: { x: -0.31, y: 0.12 },
        lElbow: { x: -0.44, y: 0.20 },
        lHand: { x: -0.54, y: 0.11 },
        rShoulder: { x: -0.29, y: 0.09 },
        rElbow: { x: -0.18, y: 0.19 },
        rHand: { x: -0.06, y: 0.08 },
        lKnee: { x: 0.22, y: 0.16 },
        lFoot: { x: 0.40, y: 0.04 },
        rKnee: { x: 0.25, y: 0.11 },
        rFoot: { x: 0.45, y: 0.02 },
        offsetX: -0.55,
        offsetY: 0,
        tilt: 0,
      };
      if (staticMode) return lying;

      const airBase: StickmanPose = {
        head: { x: -0.20, y: 0.85 },
        neck: { x: -0.12, y: 0.74 },
        hip: { x: 0.0, y: 0.46 },
        lShoulder: { x: -0.15, y: 0.72 },
        lElbow: { x: -0.30, y: 0.66 },
        lHand: { x: -0.42, y: 0.78 },
        rShoulder: { x: -0.06, y: 0.73 },
        rElbow: { x: 0.12, y: 0.72 },
        rHand: { x: 0.26, y: 0.84 },
        lKnee: { x: 0.08, y: 0.28 },
        lFoot: { x: 0.24, y: 0.16 },
        rKnee: { x: 0.16, y: 0.34 },
        rFoot: { x: 0.34, y: 0.24 },
        offsetX: 0,
        offsetY: 0,
        tilt: 0,
      };

      if (t < 0.46) {
        const u = t / 0.46;
        const arc = Math.sin(u * Math.PI) * 0.34;
        const p = lerpPose(airBase, lying, easeOutQuad(u));
        p.offsetX = lerp(-0.08, -0.55, easeOutCubic(u));
        p.offsetY = arc;
        p.tilt = -u * 0.22 * (1 - u);
        return p;
      }
      if (t < 0.68) {
        const u = (t - 0.46) / 0.22;
        return {
          ...lying,
          offsetY: Math.sin(u * Math.PI) * 0.08,
        };
      }
      return lying;
    }

    case 'win': {
      // 胜方举拳欢呼：大步站稳、主手高举振臂
      const pump = staticMode ? 0 : Math.sin(t * 5.2) * 0.045;
      return {
        head: { x: 0.02, y: 0.92 + pump * 0.25 },
        neck: { x: 0.01, y: 0.79 + pump * 0.2 },
        hip: { x: 0.0, y: 0.46 },
        lShoulder: { x: -0.06, y: 0.77 },
        lElbow: { x: -0.20, y: 0.62 },
        lHand: { x: -0.08, y: 0.48 },
        rShoulder: { x: 0.08, y: 0.79 },
        rElbow: { x: 0.16, y: 1.01 + pump * 0.6 },
        rHand: { x: 0.12, y: 1.24 + pump },
        lKnee: { x: -0.14, y: 0.23 },
        lFoot: { x: -0.21, y: 0.0 },
        rKnee: { x: 0.14, y: 0.23 },
        rFoot: { x: 0.21, y: 0.0 },
        offsetX: 0,
        offsetY: Math.max(0, pump * 0.5),
        tilt: 0,
      };
    }

    case 'winJump': {
      // 胜利变体：双手高举 V 字连跳，落地分腿缓冲、腾空收腿
      const cycle = staticMode ? 0.5 : (t * 1.5) % 1;
      const air = Math.sin(cycle * Math.PI);
      return {
        head: { x: 0.01, y: 0.92 },
        neck: { x: 0.0, y: 0.79 },
        hip: { x: 0.0, y: 0.47 },
        lShoulder: { x: -0.06, y: 0.77 },
        lElbow: { x: -0.20, y: 0.99 },
        lHand: { x: -0.30, y: 1.20 },
        rShoulder: { x: 0.08, y: 0.77 },
        rElbow: { x: 0.22, y: 0.99 },
        rHand: { x: 0.32, y: 1.20 },
        lKnee: { x: -0.16 + air * 0.06, y: 0.24 + air * 0.08 },
        lFoot: { x: -0.22 + air * 0.10, y: air * 0.14 },
        rKnee: { x: 0.16 - air * 0.04, y: 0.24 + air * 0.10 },
        rFoot: { x: 0.22 - air * 0.06, y: air * 0.18 },
        offsetX: 0,
        offsetY: air * 0.30,
        tilt: 0,
      };
    }

    case 'winSpin': {
      // 胜利变体：张臂转圈——双手水平张开，靠手脚 x 坐标余弦收放读出旋转，
      // 配合小跳与头带飘动；定格帧取张臂正面。
      const angle = staticMode ? 0 : t * (Math.PI * 2 / 1.15);
      const c = Math.cos(angle);
      const hop = staticMode ? 0.06 : Math.abs(Math.sin(angle)) * 0.10;
      return {
        head: { x: c * 0.03, y: 0.91 },
        neck: { x: c * 0.02, y: 0.78 },
        hip: { x: 0.0, y: 0.46 },
        lShoulder: { x: -0.06 * Math.abs(c) - 0.01, y: 0.76 },
        lElbow: { x: -0.28 * c, y: 0.78 },
        lHand: { x: -0.48 * c, y: 0.82 },
        rShoulder: { x: 0.06 * Math.abs(c) + 0.01, y: 0.76 },
        rElbow: { x: 0.28 * c, y: 0.78 },
        rHand: { x: 0.48 * c, y: 0.82 },
        lKnee: { x: -0.10 * c, y: 0.23 },
        lFoot: { x: -0.16 * c, y: 0.02 },
        rKnee: { x: 0.12 * c, y: 0.23 },
        rFoot: { x: 0.18 * c, y: 0.0 },
        offsetX: 0,
        offsetY: hop,
        tilt: 0,
      };
    }


    case 'winFlex': {
      // 胜利变体：秀肌肉（双臂屈肘上举、挺胸大步站稳，轻微弹跳）
      const bounce = staticMode ? 0.02 : Math.abs(Math.sin(t * 4.6)) * 0.045;
      const flex = staticMode ? 1 : 0.85 + Math.sin(t * 4.6) * 0.15;
      return {
        head: { x: 0.01, y: 0.92 },
        neck: { x: 0.0, y: 0.79 },
        hip: { x: 0.0, y: 0.46 },
        lShoulder: { x: -0.08, y: 0.77 },
        lElbow: { x: -0.32 * flex, y: 0.78 },
        lHand: { x: -0.26 * flex, y: 1.04 },
        rShoulder: { x: 0.10, y: 0.77 },
        rElbow: { x: 0.34 * flex, y: 0.78 },
        rHand: { x: 0.28 * flex, y: 1.04 },
        lKnee: { x: -0.18, y: 0.23 },
        lFoot: { x: -0.26, y: 0.0 },
        rKnee: { x: 0.18, y: 0.23 },
        rFoot: { x: 0.26, y: 0.0 },
        offsetX: 0,
        offsetY: bounce,
        tilt: 0,
      };
    }

    case 'bow': {
      // 抱拳礼：微鞠躬、右拳抵左掌于胸前，致敬对手
      const nod = staticMode ? 1 : clamp(Math.sin(Math.min(t, 1.4) * 1.6), 0.55, 1);
      const lean = 0.09 * nod;
      return {
        head: { x: 0.08 + lean, y: 0.87 - lean * 0.28 },
        neck: { x: 0.06 + lean * 0.8, y: 0.75 - lean * 0.2 },
        hip: { x: -0.02, y: 0.45 },
        lShoulder: { x: 0.02 + lean * 0.6, y: 0.73 - lean * 0.18 },
        lElbow: { x: 0.16 + lean * 0.5, y: 0.58 },
        lHand: { x: 0.29 + lean * 0.5, y: 0.67 },
        rShoulder: { x: 0.10 + lean * 0.6, y: 0.73 - lean * 0.18 },
        rElbow: { x: 0.22 + lean * 0.5, y: 0.56 },
        rHand: { x: 0.27 + lean * 0.5, y: 0.67 },
        lKnee: { x: -0.08, y: 0.23 },
        lFoot: { x: -0.12, y: 0.0 },
        rKnee: { x: 0.09, y: 0.23 },
        rFoot: { x: 0.13, y: 0.0 },
        offsetX: 0,
        offsetY: 0,
        tilt: 0,
      };
    }

    case 'sit': {
      // 败方坐起挠头：坐地撑后手、另一手挠后脑勺
      const scratch = staticMode ? 0 : Math.sin(t * 8.5) * 0.035;
      return {
        head: { x: -0.01, y: 0.53 + scratch * 0.18 },
        neck: { x: -0.02, y: 0.41 },
        hip: { x: 0.0, y: 0.09 },
        lShoulder: { x: -0.07, y: 0.39 },
        lElbow: { x: -0.18, y: 0.21 },
        lHand: { x: -0.25, y: 0.02 },
        rShoulder: { x: 0.04, y: 0.40 },
        rElbow: { x: 0.18, y: 0.54 + scratch * 0.5 },
        rHand: { x: 0.06, y: 0.62 + scratch },
        lKnee: { x: 0.22, y: 0.17 },
        lFoot: { x: 0.37, y: 0.02 },
        rKnee: { x: 0.26, y: 0.11 },
        rFoot: { x: 0.44, y: 0.02 },
        offsetX: -0.28,
        offsetY: 0,
        tilt: 0,
      };
    }
  }
}

export function createEffectsState(): ArenaEffectsState {
  return {
    particles: [],
    floats: [],
    shake: 0,
    shakeSeed: 0,
    rngState: DEFAULT_RNG_SEED,
  };
}

/**
 * 重置特效并（可选）以分镜种子重置粒子随机序列：双方客户端在同一分镜
 * 用同一颗种子，粒子生成模式一致，不再依赖 Math.random。
 */
export function resetEffects(fx: ArenaEffectsState, seed?: number): void {
  fx.particles.length = 0;
  fx.floats.length = 0;
  fx.shake = 0;
  fx.rngState = (seed === undefined ? DEFAULT_RNG_SEED : seed >>> 0) || DEFAULT_RNG_SEED;
}

/** mulberry32 确定性 PRNG：零依赖、跨客户端同序列，替代 Math.random。 */
function nextRandom(fx: ArenaEffectsState): number {
  fx.rngState = (fx.rngState + 0x6d2b79f5) >>> 0;
  let t = fx.rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function pushParticle(fx: ArenaEffectsState, p: ArenaParticle): void {
  // 硬顶 60 粒子：超出时替换最老粒子，既不越界也不丢失最新关键打击火花。
  if (fx.particles.length >= MAX_PARTICLES) {
    fx.particles.shift();
  }
  fx.particles.push(p);
}

export function spawnSparks(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  color: string,
  count: number
): void {
  const n = Math.min(count, 18);
  for (let i = 0; i < n; i++) {
    const angle = (Math.PI * 2 * i) / n + (nextRandom(fx) - 0.5) * 0.45;
    const speed = 75 + nextRandom(fx) * 145;
    pushParticle(fx, {
      kind: 'spark',
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 24,
      size: 4 + nextRandom(fx) * 4.5,
      color,
      life: 0,
      maxLife: 0.26 + nextRandom(fx) * 0.18,
      angle,
      spin: 0,
    });
  }
}

export function spawnDust(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  color: string,
  count: number,
  dirX = 0
): void {
  const n = Math.min(count, 10);
  for (let i = 0; i < n; i++) {
    pushParticle(fx, {
      kind: 'dust',
      x: x + (nextRandom(fx) - 0.5) * 14,
      y: y - 2 - nextRandom(fx) * 4,
      vx: dirX * (25 + nextRandom(fx) * 45) + (nextRandom(fx) - 0.5) * 40,
      vy: -(14 + nextRandom(fx) * 34),
      size: 3 + nextRandom(fx) * 4,
      color,
      life: 0,
      maxLife: 0.34 + nextRandom(fx) * 0.22,
      angle: 0,
      spin: 0,
    });
  }
}

/**
 * 格挡火花：沿格挡面法线向外锥形喷溅（dirX 为喷溅方向，-1 向左 / 1 向右），
 * 与命中火花的全向放射区分，一眼读出「挡住了」。
 */
export function spawnBlockSparks(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  color: string,
  dirX: 1 | -1,
  count = 10
): void {
  const n = Math.min(count, 14);
  for (let i = 0; i < n; i++) {
    const spread = (i / Math.max(1, n - 1) - 0.5) * 1.7;
    const angle = (dirX === 1 ? 0 : Math.PI) + spread + (nextRandom(fx) - 0.5) * 0.2;
    const speed = 90 + nextRandom(fx) * 130;
    pushParticle(fx, {
      kind: 'spark',
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      size: 3.5 + nextRandom(fx) * 4,
      color,
      life: 0,
      maxLife: 0.22 + nextRandom(fx) * 0.16,
      angle,
      spin: 0,
    });
  }
}

/** 冲击波圆环：重击/K.O. 命中瞬间扩散的一圈细环（单粒子，极便宜）。 */
export function spawnShockwave(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  color: string,
  heavy = false
): void {
  pushParticle(fx, {
    kind: 'ring',
    x,
    y,
    vx: heavy ? 340 : 250,
    vy: 0,
    size: heavy ? 10 : 7,
    color,
    life: 0,
    maxLife: heavy ? 0.42 : 0.32,
    angle: 0,
    spin: 0,
  });
}

/**
 * 连击速度线：攻击者身后向进攻方向掠过的短线，条数随连击数增加（上限 8）。
 */
export function spawnSpeedLines(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  dirX: 1 | -1,
  color: string,
  streak: number
): void {
  const n = Math.min(3 + streak, 8);
  for (let i = 0; i < n; i++) {
    pushParticle(fx, {
      kind: 'line',
      x: x - dirX * (10 + nextRandom(fx) * 36),
      y: y + (nextRandom(fx) - 0.5) * 52,
      vx: dirX * (260 + nextRandom(fx) * 160),
      vy: 0,
      size: 16 + nextRandom(fx) * 22,
      color,
      life: 0,
      maxLife: 0.20 + nextRandom(fx) * 0.12,
      angle: dirX === 1 ? 0 : Math.PI,
      spin: 0,
    });
  }
}


/** 像素碎块：命中点崩出的方块碎屑，带重力与落地轻弹。 */
function spawnChunks(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  color: string,
  dirX: 1 | -1,
  count: number
): void {
  const n = Math.min(count, 10);
  for (let i = 0; i < n; i++) {
    pushParticle(fx, {
      kind: 'chunk',
      x,
      y,
      vx: dirX * (35 + nextRandom(fx) * 155) + (nextRandom(fx) - 0.5) * 50,
      vy: -(35 + nextRandom(fx) * 155),
      size: 3 + nextRandom(fx) * 3.5,
      color,
      life: 0,
      maxLife: 0.45 + nextRandom(fx) * 0.3,
      angle: nextRandom(fx) * Math.PI,
      spin: (nextRandom(fx) - 0.5) * 14,
    });
  }
}

/** 像素星爆：命中瞬间一颗十字星方块快速放大后消失（单粒子）。 */
function spawnStarBurst(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  color: string,
  heavy: boolean
): void {
  pushParticle(fx, {
    kind: 'star',
    x,
    y,
    vx: heavy ? 170 : 120,
    vy: 0,
    size: 5,
    color,
    life: 0,
    maxLife: 0.26,
    angle: 0,
    spin: 0,
  });
}

/** 像素斩弧：一串方块沿弧扩散，读出横扫/旋风类招式的轨迹（单粒子）。 */
function spawnPixelSlash(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  color: string,
  dirX: 1 | -1
): void {
  pushParticle(fx, {
    kind: 'slash',
    x,
    y,
    vx: 300,
    vy: 0,
    size: 12,
    color,
    life: 0,
    maxLife: 0.3,
    angle: dirX,
    spin: 0,
  });
}

/**
 * 组合打击爆发：火花 + 碎块 + 星爆（重击加冲击波环、横扫类加斩弧）。
 * 数量内控：普通约 13 粒、重击约 21 粒，配合 60 硬顶不会挤掉关键粒子。
 */
export function spawnImpactBurst(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  color: string,
  dirX: 1 | -1,
  opts?: { heavy?: boolean; ko?: boolean; slash?: boolean }
): void {
  const heavy = Boolean(opts?.heavy || opts?.ko);
  spawnSparks(fx, x, y, color, heavy ? 12 : 8);
  spawnChunks(fx, x, y, color, dirX, heavy ? 7 : 4);
  spawnStarBurst(fx, x, y, color, heavy);
  if (opts?.slash) spawnPixelSlash(fx, x, y, color, dirX);
  if (heavy) spawnShockwave(fx, x, y, color, Boolean(opts?.ko));
}

export function spawnConfetti(
  fx: ArenaEffectsState,
  width: number,
  height: number,
  palette: ArenaPalette,
  count = 36
): void {
  const n = Math.min(count, MAX_PARTICLES);
  for (let i = 0; i < n; i++) {
    const color = palette.confetti[i % palette.confetti.length] ?? palette.amber;
    pushParticle(fx, {
      kind: 'confetti',
      x: width * (0.12 + nextRandom(fx) * 0.76),
      y: height * (0.04 + nextRandom(fx) * 0.28),
      vx: (nextRandom(fx) - 0.5) * 78,
      vy: -(30 + nextRandom(fx) * 68),
      size: 4.5 + nextRandom(fx) * 3.5,
      color,
      life: 0,
      maxLife: 1.65 + nextRandom(fx) * 1.15,
      angle: nextRandom(fx) * Math.PI * 2,
      spin: (nextRandom(fx) - 0.5) * 9,
    });
  }
}

export function spawnFloatingText(
  fx: ArenaEffectsState,
  x: number,
  y: number,
  text: string,
  color: string,
  emphasis = false
): void {
  fx.floats.push({
    x,
    y,
    text,
    color,
    life: 0,
    maxLife: emphasis ? 1.25 : 1.05,
    emphasis,
  });
  if (fx.floats.length > 8) fx.floats.shift();
}

export function triggerShake(fx: ArenaEffectsState, intensity: number): void {
  fx.shake = Math.max(fx.shake, intensity);
}

export function stepEffects(fx: ArenaEffectsState, dtSec: number, groundY: number): void {
  const dt = Math.min(dtSec, 0.05);

  if (fx.shake > 0.05) {
    fx.shake = Math.max(0, fx.shake - dt * 26);
    fx.shakeSeed += dt * 75;
  } else {
    fx.shake = 0;
  }

  for (let i = fx.particles.length - 1; i >= 0; i--) {
    const p = fx.particles[i];
    p.life += dt;
    if (p.life >= p.maxLife) {
      fx.particles.splice(i, 1);
      continue;
    }
    if (p.kind === 'spark') {
      p.vx *= 0.92;
      p.vy = p.vy * 0.92 + 190 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.angle = Math.atan2(p.vy, p.vx);
    } else if (p.kind === 'dust') {
      p.vx *= 0.9;
      p.vy *= 0.92;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.size += dt * 4;
    } else if (p.kind === 'ring') {
      // 冲击波：半径匀速扩散后减速，靠渲染端 alpha 淡出
      p.size += p.vx * dt;
      p.vx *= 0.88;
    } else if (p.kind === 'line') {
      p.x += p.vx * dt;
      p.vx *= 0.94;
    } else if (p.kind === 'chunk') {
      // 像素碎块：重力下落，落地轻弹一次后停住
      p.vy += 540 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.angle += p.spin * dt;
      if (p.y > groundY - 3) {
        p.y = groundY - 3;
        p.vy = Math.abs(p.vy) > 70 ? -p.vy * 0.38 : 0;
        p.vx *= 0.68;
        p.spin *= 0.6;
      }
    } else if (p.kind === 'star' || p.kind === 'slash') {
      // 星爆/斩弧：半径快速扩散，靠渲染端 alpha 淡出
      p.size += p.vx * dt;
      p.vx *= 0.86;
    } else {
      // 暖纸色纸屑：空气阻力 + 轻缓飘摆落地
      p.vx *= 0.97;
      p.vy = Math.min(p.vy + 110 * dt, 76);
      p.x += (p.vx + Math.sin(p.life * 6 + p.angle) * 18) * dt;
      p.y += p.vy * dt;
      if (p.y > groundY - 2) {
        p.y = groundY - 2;
        p.vy = 0;
        p.vx *= 0.7;
        p.spin *= 0.7;
      }
      p.angle += p.spin * dt;
    }
  }

  for (let i = fx.floats.length - 1; i >= 0; i--) {
    const f = fx.floats[i];
    f.life += dt;
    if (f.life >= f.maxLife) {
      fx.floats.splice(i, 1);
    }
  }
}

function projectPoint(
  p: Vec2,
  pose: StickmanPose,
  originX: number,
  groundY: number,
  scale: number,
  facing: 1 | -1
): Vec2 {
  let lx = p.x;
  let ly = p.y;
  if (pose.tilt !== 0) {
    const dx = lx - pose.hip.x;
    const dy = ly - pose.hip.y;
    const c = Math.cos(pose.tilt);
    const s = Math.sin(pose.tilt);
    lx = pose.hip.x + dx * c - dy * s;
    ly = pose.hip.y + dx * s + dy * c;
  }
  return {
    x: originX + (lx + pose.offsetX) * facing * scale,
    y: groundY - (ly + pose.offsetY) * scale,
  };
}

/**
 * 像素绘制基础：所有场景元素都由吸附到像素网格的方块拼成。
 * 选型说明：外部 sprite/VFX 包多禁止再分发原始素材（本仓库公开），
 * tsParticles/PixiJS/GSAP/Rive/Spine 或体积过大或授权受限，故零依赖程序化实现。
 */
function pixelUnit(scale: number): number {
  return clamp(Math.round(scale * 0.034), 2, 4);
}

function drawSquare(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  u: number
): void {
  const x = Math.round((cx - size / 2) / u) * u;
  const y = Math.round((cy - size / 2) / u) * u;
  ctx.fillRect(x, y, size, size);
}

/** 沿线段步进排布方块（可虚线），步数设上限保证每帧方块数有界。 */
function drawPixelLine(
  ctx: CanvasRenderingContext2D,
  a: Vec2,
  b: Vec2,
  thickness: number,
  u: number,
  dashed = false
): void {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const steps = clamp(Math.ceil(dist / (u * 0.9)), 1, 40);
  for (let i = 0; i <= steps; i++) {
    if (dashed && i % 3 === 2) continue;
    const t = i / steps;
    drawSquare(ctx, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, thickness, u);
  }
}

/** 沿圆弧步进排布方块，替代平滑弧线。 */
function drawPixelArc(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  start: number,
  end: number,
  thickness: number,
  u: number
): void {
  const steps = clamp(Math.ceil((Math.abs(end - start) * r) / (u * 1.1)), 2, 36);
  for (let i = 0; i <= steps; i++) {
    const a = start + ((end - start) * i) / steps;
    drawSquare(ctx, cx + Math.cos(a) * r, cy + Math.sin(a) * r, thickness, u);
  }
}

/** 像素四角星：中心方块 + 十字臂 + 对角小点。 */
function drawPixelStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  u: number
): void {
  const arm = Math.max(1, Math.round(r / u));
  for (let i = -arm; i <= arm; i++) {
    const shrink = i === 0 ? 1 : 0.72;
    drawSquare(ctx, cx + i * u, cy, u * shrink + u * 0.3, u);
    drawSquare(ctx, cx, cy + i * u, u * shrink + u * 0.3, u);
  }
  const d = Math.max(u, r * 0.45);
  for (const [dx, dy] of [
    [-d, -d],
    [d, -d],
    [-d, d],
    [d, d],
  ] as const) {
    drawSquare(ctx, cx + dx, cy + dy, u * 0.8, u);
  }
}

interface FighterStyle {
  /** 0 刺猬头 / 1 鸭舌帽 / 2 兜帽围巾 / 3 发髻 */
  kind: number;
  accent: string;
}

/**
 * 按种子选造型与强调色（只取 palette 暖色板，墨水屏自动全黑靠形状区分）。
 * avoidKind 用于双方撞造型时把右方顺延一套，左右顺序两端一致故结果确定。
 */
function resolveStyle(
  fighter: FighterRenderInput,
  palette: ArenaPalette,
  avoidKind = -1
): FighterStyle {
  let kind = Math.abs(Math.trunc(fighter.styleSeed ?? 0)) % 4;
  if (kind === avoidKind) kind = (kind + 1) % 4;
  const accent = palette.confetti[kind % palette.confetti.length] ?? palette.amber;
  return { kind, accent };
}

function drawActionAccents(
  ctx: CanvasRenderingContext2D,
  fighter: FighterRenderInput,
  pts: Record<keyof Omit<StickmanPose, 'offsetX' | 'offsetY' | 'tilt'>, Vec2>,
  groundY: number,
  scale: number,
  palette: ArenaPalette,
  staticMode: boolean,
  style: FighterStyle
): void {
  const { action, actionTime, facing } = fighter;
  const u = pixelUnit(scale);
  const thick = Math.max(u, Math.round((scale * 0.026) / u) * u);
  const inkAlpha = palette.isEink ? 0.92 : 0.55;

  ctx.save();
  const setInk = (alpha: number, color = fighter.color) => {
    ctx.fillStyle = color;
    ctx.globalAlpha = alpha;
  };
  const speedLines = (cx: number, cy: number, len: number, rows = 3, gap = 0.065) => {
    for (let i = -(rows >> 1); i <= rows >> 1; i++) {
      const y = cy + i * scale * gap;
      drawPixelLine(
        ctx,
        { x: cx - facing * scale * 0.14, y },
        { x: cx - facing * scale * (0.14 + len + Math.abs(i) * 0.05), y },
        thick,
        u,
        true
      );
    }
  };

  if (action === 'charge' && !palette.isEink) {
    // 蓄势像素气浪环 + 绕身上升的方块（由 actionTime 确定性计算，不占粒子池）
    const alpha = staticMode ? 0.4 : 0.25 + 0.35 * ((Math.sin(actionTime * 11) + 1) * 0.5);
    const cx = pts.hip.x;
    const cy = pts.neck.y + scale * 0.08;
    const rings = clamp(Math.trunc(fighter.streak ?? 0), 1, 3);
    for (let i = 0; i < rings; i++) {
      setInk(alpha * (1 - i * 0.28), style.accent);
      const r = scale * (0.32 + i * 0.11 + (staticMode ? 0.02 : (actionTime * 0.6 + i * 0.04) % 0.1));
      drawPixelArc(ctx, cx, cy, r, -Math.PI * 0.85, -Math.PI * 0.15, thick, u);
    }
    if (!staticMode) {
      setInk(alpha, style.accent);
      for (let i = 0; i < 8; i++) {
        const cycle = (actionTime * 0.9 + i / 8) % 1;
        const x = cx + Math.sin(i * 2.4) * scale * 0.30;
        const y = groundY - cycle * scale * 0.85;
        drawSquare(ctx, x, y, u * (cycle > 0.7 ? 1 : 1.5), u);
      }
    }
  } else if (action === 'jab' && (staticMode || (actionTime >= 0.14 && actionTime <= 0.42))) {
    setInk(inkAlpha);
    speedLines(pts.rHand.x, pts.rHand.y, 0.28);
  } else if (action === 'cross' && (staticMode || (actionTime >= 0.16 && actionTime <= 0.46))) {
    setInk(inkAlpha);
    speedLines(pts.rHand.x, pts.rHand.y, 0.38);
  } else if (action === 'backfist' && (staticMode || (actionTime >= 0.16 && actionTime <= 0.48))) {
    // 反手背拳横扫斩弧
    setInk(palette.isEink ? 0.92 : 0.62, style.accent);
    const cx = pts.neck.x + facing * scale * 0.10;
    if (facing === 1) drawPixelArc(ctx, cx, pts.rHand.y, scale * 0.52, -0.85, 0.35, thick * 1.4, u);
    else drawPixelArc(ctx, cx, pts.rHand.y, scale * 0.52, Math.PI - 0.35, Math.PI + 0.85, thick * 1.4, u);
    setInk(inkAlpha);
    speedLines(pts.rHand.x, pts.rHand.y, 0.22, 3, 0.09);
  } else if (action === 'dashPunch' && (staticMode || (actionTime >= 0.20 && actionTime <= 0.54))) {
    // 蓄力冲拳长速度线 + 拳锋星爆
    setInk(inkAlpha);
    speedLines(pts.rHand.x, pts.rHand.y, 0.52, 5, 0.075);
    setInk(palette.isEink ? 0.92 : 0.85, style.accent);
    drawPixelStar(ctx, pts.rHand.x + facing * scale * 0.10, pts.rHand.y, scale * 0.09, u);
  } else if (action === 'hook' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.48))) {
    setInk(inkAlpha);
    const cx = pts.neck.x + facing * scale * 0.14;
    if (facing === 1) drawPixelArc(ctx, cx, pts.rHand.y, scale * 0.44, -0.75, 0.42, thick * 1.3, u);
    else drawPixelArc(ctx, cx, pts.rHand.y, scale * 0.44, Math.PI - 0.42, Math.PI + 0.75, thick * 1.3, u);
  } else if (action === 'elbow' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.48))) {
    setInk(palette.isEink ? 0.92 : 0.85, palette.amber);
    drawPixelStar(ctx, pts.rElbow.x + facing * scale * 0.08, pts.rElbow.y, scale * 0.08, u);
  } else if (action === 'knee' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.50))) {
    // 提膝撞膝锋星爆 + 上冲速度方块
    setInk(palette.isEink ? 0.92 : 0.85, style.accent);
    drawPixelStar(ctx, pts.rKnee.x + facing * scale * 0.08, pts.rKnee.y, scale * 0.09, u);
    setInk(inkAlpha);
    for (let i = 0; i < 3; i++) {
      drawPixelLine(
        ctx,
        { x: pts.rKnee.x - facing * scale * (0.10 + i * 0.08), y: pts.rKnee.y + scale * 0.16 },
        { x: pts.rKnee.x - facing * scale * (0.10 + i * 0.08), y: pts.rKnee.y - scale * 0.02 },
        thick,
        u,
        true
      );
    }
  } else if (action === 'kick' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.50))) {
    setInk(inkAlpha);
    drawPixelLine(ctx, { x: pts.rFoot.x - facing * scale * 0.10, y: pts.rFoot.y - scale * 0.08 },
      { x: pts.rKnee.x - facing * scale * 0.10, y: pts.rFoot.y + scale * 0.10 }, thick * 1.2, u, true);
    drawPixelLine(ctx, { x: pts.rKnee.x - facing * scale * 0.10, y: pts.rFoot.y + scale * 0.10 },
      { x: pts.hip.x - facing * scale * 0.18, y: pts.hip.y + scale * 0.10 }, thick * 1.2, u, true);
  } else if (action === 'spinKick' && (staticMode || (actionTime >= 0.20 && actionTime <= 0.54))) {
    setInk(inkAlpha);
    for (let i = 0; i < 2; i++) {
      ctx.globalAlpha = inkAlpha * (1 - i * 0.4);
      const r = scale * (0.62 - i * 0.14);
      if (facing === 1) drawPixelArc(ctx, pts.hip.x, pts.hip.y, r, -0.55 - i * 0.3, 0.75 - i * 0.2, thick * 1.2, u);
      else drawPixelArc(ctx, pts.hip.x, pts.hip.y, r, Math.PI - 0.75 + i * 0.2, Math.PI + 0.55 + i * 0.3, thick * 1.2, u);
    }
  } else if (action === 'sweep' && (staticMode || (actionTime >= 0.20 && actionTime <= 0.52))) {
    // 扫堂腿贴地尘弧：沿地面向扫腿方向排布的方块弧
    setInk(palette.isEink ? 0.92 : 0.6, palette.text3);
    drawPixelArc(ctx, pts.hip.x, groundY - scale * 0.02, scale * 0.72,
      facing === 1 ? -0.42 : Math.PI + 0.42, facing === 1 ? 0.05 : Math.PI - 0.05, thick * 1.3, u);
    setInk(inkAlpha);
    speedLines(pts.rFoot.x, pts.rFoot.y - scale * 0.04, 0.30, 3, 0.05);
  } else if (action === 'uppercut' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.56))) {
    // 升龙拳上升像素螺旋：方块沿螺旋轨迹排布
    setInk(palette.isEink ? 0.92 : 0.65, palette.amber);
    const baseY = Math.min(groundY - 4, pts.rHand.y + scale * 0.72);
    const steps = 18;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = pts.rHand.x + Math.sin(t * Math.PI * 2.2) * scale * 0.16 * facing;
      const y = baseY + (pts.rHand.y - baseY) * t;
      drawSquare(ctx, x, y, thick * (1.4 - t * 0.5), u);
    }
  } else if (action === 'hammer' && (staticMode || actionTime >= 0.40)) {
    // 重锤砸地地面裂纹（像素折线）
    setInk(palette.isEink ? 0.92 : 0.75, palette.text3);
    const gx = pts.rHand.x;
    for (const dir of [-1, 1]) {
      drawPixelLine(ctx, { x: gx + dir * scale * 0.05, y: groundY - u },
        { x: gx + dir * scale * 0.20, y: groundY - scale * 0.045 }, thick, u);
      drawPixelLine(ctx, { x: gx + dir * scale * 0.20, y: groundY - scale * 0.045 },
        { x: gx + dir * scale * 0.32, y: groundY - u }, thick, u);
    }
    setInk(palette.isEink ? 0.92 : 0.8, style.accent);
    drawPixelStar(ctx, gx, groundY - scale * 0.06, scale * 0.07, u);
  } else if (action === 'knockback' && !staticMode && actionTime <= 0.42) {
    setInk(0.6, palette.text3);
    for (let i = 0; i < 2; i++) {
      const y = groundY - u - i * scale * 0.035;
      drawPixelLine(ctx, { x: pts.rFoot.x + facing * scale * 0.06, y },
        { x: pts.rFoot.x + facing * scale * (0.34 - i * 0.08), y }, thick, u, true);
    }
  } else if (
    (action === 'winJump' || action === 'winSpin' || action === 'winFlex' || action === 'win') &&
    !palette.isEink
  ) {
    setInk(staticMode ? 0.85 : 0.55 + 0.35 * Math.sin(actionTime * 6), palette.amber);
    drawPixelStar(ctx, pts.lHand.x - facing * scale * 0.08, pts.lHand.y - scale * 0.10, scale * 0.05, u);
    drawPixelStar(ctx, pts.rHand.x + facing * scale * 0.08, pts.rHand.y - scale * 0.10, scale * 0.05, u);
    if (action === 'winFlex') {
      drawPixelStar(ctx, pts.head.x, pts.head.y - scale * 0.30, scale * 0.06, u);
    }
  } else if (action === 'enter' && !staticMode && actionTime < 0.52) {
    setInk(inkAlpha);
    speedLines(pts.hip.x, pts.hip.y - scale * 0.16, 0.34, 3, 0.16);
  } else if (action === 'block') {
    // 格挡像素护盾弧 + 十字闪光
    const gx = pts.rHand.x + facing * scale * 0.14;
    const gy = (pts.lHand.y + pts.rElbow.y) * 0.5;
    const r = scale * 0.24;
    setInk(palette.isEink ? 0.92 : 0.5, palette.amber);
    if (facing === 1) drawPixelArc(ctx, gx - r * 0.5, gy, r, -1.15, 1.15, thick * 1.4, u);
    else drawPixelArc(ctx, gx + r * 0.5, gy, r, Math.PI - 1.15, Math.PI + 1.15, thick * 1.4, u);
    setInk(palette.isEink ? 0.92 : 0.85, palette.amber);
    drawPixelStar(ctx, gx, gy, scale * 0.08, u);
  } else if (action === 'petrify') {
    setInk(0.85, palette.text3);
    const mx = (pts.neck.x + pts.hip.x) * 0.5;
    const my = (pts.neck.y + pts.hip.y) * 0.5;
    drawPixelLine(ctx, { x: mx - scale * 0.06, y: my - scale * 0.08 }, { x: mx + scale * 0.04, y: my }, thick, u);
    drawPixelLine(ctx, { x: mx + scale * 0.04, y: my }, { x: mx - scale * 0.03, y: my + scale * 0.09 }, thick, u);
  } else if (action === 'ko' && (staticMode || actionTime >= 0.56)) {
    // 倒地头顶转圈像素眩晕星
    const orbitCx = pts.head.x;
    const orbitCy = pts.head.y - scale * 0.20;
    const spin = staticMode ? 0.4 : actionTime * 4.4;
    setInk(palette.isEink ? 0.92 : 0.9, palette.amber);
    for (let i = 0; i < 3; i++) {
      const a = spin + (i * Math.PI * 2) / 3;
      drawPixelStar(
        ctx,
        orbitCx + Math.cos(a) * scale * 0.20,
        orbitCy + Math.sin(a) * scale * 0.065,
        scale * 0.04,
        u
      );
    }
  } else if (action === 'stagger' || action === 'sit') {
    // 懊恼像素汗滴
    setInk(palette.isEink ? 0.92 : 0.65, style.accent);
    const sx = pts.head.x - facing * scale * 0.18;
    const sy = pts.head.y - scale * 0.16;
    drawSquare(ctx, sx, sy, u * 1.2, u);
    drawSquare(ctx, sx - facing * u, sy + u * 1.6, u, u);
    drawSquare(ctx, sx + facing * scale * 0.07, sy - u, u, u);
  }

  ctx.restore();
}

/** 像素方头位图（7x7 切角方头），# 为墨色轮廓、. 为面部底色。 */
const HEAD_BITMAP = [
  '.#####.',
  '#.....#',
  '#.....#',
  '#.....#',
  '#.....#',
  '#.....#',
  '.#####.',
] as const;

function drawStickmanFigure(
  ctx: CanvasRenderingContext2D,
  fighter: FighterRenderInput,
  groundY: number,
  scale: number,
  palette: ArenaPalette,
  staticMode: boolean,
  style: FighterStyle,
  ghostShiftPx = 0,
  ghostAlpha = 0
): void {
  const { pose, facing, action, isMe, connected } = fighter;
  const x = fighter.x + ghostShiftPx;
  const isGhost = ghostAlpha > 0;
  const u = pixelUnit(scale);
  const project = (p: Vec2) => projectPoint(p, pose, x, groundY, scale, facing);

  const pts = {
    head: project(pose.head),
    neck: project(pose.neck),
    hip: project(pose.hip),
    lShoulder: project(pose.lShoulder),
    lElbow: project(pose.lElbow),
    lHand: project(pose.lHand),
    rShoulder: project(pose.rShoulder),
    rElbow: project(pose.rElbow),
    rHand: project(pose.rHand),
    lKnee: project(pose.lKnee),
    lFoot: project(pose.lFoot),
    rKnee: project(pose.rKnee),
    rFoot: project(pose.rFoot),
  };

  // 地面像素接触影：三行方块随离地高度收窄，墨水屏关闭。
  if (!palette.isEink && !isGhost) {
    const airFactor = clamp(1 - pose.offsetY * 1.4, 0.35, 1);
    const shadowX = x + pose.offsetX * facing * scale;
    const halfW = scale * (action === 'ko' ? 0.42 : 0.23) * airFactor;
    ctx.save();
    ctx.fillStyle = palette.border;
    ctx.globalAlpha = (connected ? 0.85 : 0.45) * airFactor;
    for (let row = 0; row < 2; row++) {
      const w = halfW * (1 - row * 0.35);
      const y = groundY + u * (0.8 + row * 1.1);
      for (let sx = -w; sx <= w; sx += u * 2) {
        drawSquare(ctx, shadowX + sx, y, u * 1.6, u);
      }
    }
    ctx.restore();
  }

  // 受击闪烁：flash>0 时墨色在原色/红色间高频切换（墨水屏与残影不闪）
  const flashing =
    !isGhost &&
    !palette.isEink &&
    (fighter.flash ?? 0) > 0 &&
    Math.floor(fighter.actionTime * 18) % 2 === 0;
  const inkColor = flashing
    ? palette.red
    : action === 'petrify' && !palette.isEink
      ? palette.text3
      : fighter.color;
  const accent = flashing ? palette.red : style.accent;
  const baseAlpha = isGhost ? ghostAlpha : !connected && !palette.isEink ? 0.48 : 1;
  const limb = Math.max(u * 2, Math.round((scale * 0.062) / u) * u);
  const dashed = action === 'petrify' && palette.isEink;

  ctx.save();
  const setPart = (alphaMul: number, color = inkColor) => {
    ctx.fillStyle = color;
    ctx.globalAlpha = baseAlpha * alphaMul;
  };

  // 后侧肢体先画且略淡，前侧肢体后画，交叉招式层次清晰
  setPart(0.55);
  drawPixelLine(ctx, pts.hip, pts.lKnee, limb, u, dashed);
  drawPixelLine(ctx, pts.lKnee, pts.lFoot, limb, u, dashed);
  drawPixelLine(ctx, pts.neck, pts.lShoulder, limb, u, dashed);
  drawPixelLine(ctx, pts.lShoulder, pts.lElbow, limb, u, dashed);
  drawPixelLine(ctx, pts.lElbow, pts.lHand, limb, u, dashed);

  // 躯干（更粗）+ 道服 V 领 + 腰带
  setPart(1);
  drawPixelLine(ctx, pts.hip, pts.neck, limb * 1.55, u, dashed);
  const torsoMid = {
    x: pts.hip.x + (pts.neck.x - pts.hip.x) * 0.45,
    y: pts.hip.y + (pts.neck.y - pts.hip.y) * 0.45,
  };
  setPart(1, accent);
  drawPixelLine(ctx, { x: pts.neck.x - scale * 0.07, y: pts.neck.y + u }, torsoMid, u * 1.2, u);
  drawPixelLine(ctx, { x: pts.neck.x + scale * 0.07, y: pts.neck.y + u }, torsoMid, u * 1.2, u);
  const torsoDx = pts.neck.x - pts.hip.x;
  const torsoDy = pts.neck.y - pts.hip.y;
  const torsoLen = Math.max(1, Math.hypot(torsoDx, torsoDy));
  const perp = { x: -torsoDy / torsoLen, y: torsoDx / torsoLen };
  drawPixelLine(
    ctx,
    { x: pts.hip.x - perp.x * scale * 0.11, y: pts.hip.y - perp.y * scale * 0.11 },
    { x: pts.hip.x + perp.x * scale * 0.11, y: pts.hip.y + perp.y * scale * 0.11 },
    u * 1.7,
    u
  );

  // 前侧腿与前侧臂
  setPart(1);
  drawPixelLine(ctx, pts.hip, pts.rKnee, limb, u, dashed);
  drawPixelLine(ctx, pts.rKnee, pts.rFoot, limb, u, dashed);
  drawPixelLine(ctx, pts.neck, pts.rShoulder, limb, u, dashed);
  drawPixelLine(ctx, pts.rShoulder, pts.rElbow, limb, u, dashed);
  drawPixelLine(ctx, pts.rElbow, pts.rHand, limb, u, dashed);

  // 拳套与鞋：强调色大方块，一眼读出拳脚落点
  setPart(0.75, accent);
  drawSquare(ctx, pts.lHand.x, pts.lHand.y, limb * 1.55, u);
  drawSquare(ctx, pts.lFoot.x + facing * u * 0.6, pts.lFoot.y - u * 0.4, limb * 1.45, u);
  setPart(1, accent);
  drawSquare(ctx, pts.rHand.x, pts.rHand.y, limb * 1.7, u);
  drawSquare(ctx, pts.rFoot.x + facing * u * 0.6, pts.rFoot.y - u * 0.4, limb * 1.55, u);

  // 像素方头：位图轮廓 + 面部底色
  const headHalf = scale * 0.118;
  const cell = (headHalf * 2) / 7;
  const headLeft = pts.head.x - headHalf;
  const headTop = pts.head.y - headHalf;
  setPart(1, palette.surface);
  ctx.fillRect(
    Math.round(headLeft / u) * u,
    Math.round(headTop / u) * u,
    headHalf * 2,
    headHalf * 2
  );
  setPart(1);
  for (let row = 0; row < 7; row++) {
    const line = HEAD_BITMAP[row];
    for (let col = 0; col < 7; col++) {
      if (line[col] === '#') {
        ctx.fillRect(headLeft + col * cell, headTop + row * cell, cell + 0.5, cell + 0.5);
      }
    }
  }

  // 表情像素：眼睛朝 facing 一侧，动作决定眼型与嘴型
  const eyeX = pts.head.x + facing * cell * 1.35;
  const eyeY = pts.head.y - cell * 0.35;
  const mouthX = pts.head.x + facing * cell * 1.1;
  const mouthY = pts.head.y + cell * 1.55;
  setPart(1);
  if (action === 'ko' || action === 'hit' || action === 'hitGut' || action === 'knockback') {
    // X 眼
    for (const [dx, dy] of [
      [-1, -1],
      [0, 0],
      [1, 1],
      [1, -1],
      [-1, 1],
    ] as const) {
      drawSquare(ctx, eyeX + dx * cell * 0.62, eyeY + dy * cell * 0.62, cell * 0.72, u);
    }
    drawSquare(ctx, mouthX, mouthY, cell * 0.9, u);
  } else if (
    action === 'win' ||
    action === 'winJump' ||
    action === 'winSpin' ||
    action === 'winFlex' ||
    action === 'bow'
  ) {
    // 笑眼（上弧三点）+ 张嘴
    drawSquare(ctx, eyeX - cell * 0.7, eyeY + cell * 0.2, cell * 0.7, u);
    drawSquare(ctx, eyeX, eyeY - cell * 0.35, cell * 0.7, u);
    drawSquare(ctx, eyeX + cell * 0.7, eyeY + cell * 0.2, cell * 0.7, u);
    drawSquare(ctx, mouthX, mouthY, cell * 1.05, u);
  } else if (action === 'charge' || action === 'petrify') {
    // 怒眉 + 眼
    drawPixelLine(
      ctx,
      { x: eyeX - facing * cell * 0.9, y: eyeY - cell * 1.05 },
      { x: eyeX + facing * cell * 0.7, y: eyeY - cell * 0.55 },
      cell * 0.62,
      u
    );
    drawSquare(ctx, eyeX, eyeY, cell * 0.85, u);
    drawPixelLine(
      ctx,
      { x: mouthX - cell * 0.6, y: mouthY },
      { x: mouthX + cell * 0.6, y: mouthY },
      cell * 0.55,
      u
    );
  } else {
    drawSquare(ctx, eyeX, eyeY, cell * 0.85, u);
    drawPixelLine(
      ctx,
      { x: mouthX - cell * 0.5, y: mouthY },
      { x: mouthX + cell * 0.5, y: mouthY },
      cell * 0.55,
      u
    );
  }

  // 造型配件（种子轮换四套，墨水屏靠形状区分）
  setPart(1, accent);
  if (style.kind === 0) {
    // 刺猬头：三簇尖发方块
    for (const off of [-1.9, 0, 1.9]) {
      const bx = pts.head.x + off * cell * 0.95;
      drawSquare(ctx, bx, headTop - cell * 0.55, cell * 1.15, u);
      drawSquare(ctx, bx + off * cell * 0.22, headTop - cell * 1.55, cell * 0.85, u);
    }
  } else if (style.kind === 1) {
    // 鸭舌帽：帽顶行 + 朝前帽檐
    drawPixelLine(
      ctx,
      { x: headLeft + cell * 0.4, y: headTop - cell * 0.35 },
      { x: headLeft + headHalf * 2 - cell * 0.4, y: headTop - cell * 0.35 },
      cell * 1.05,
      u
    );
    drawPixelLine(
      ctx,
      { x: pts.head.x + facing * headHalf * 0.55, y: headTop + cell * 0.35 },
      { x: pts.head.x + facing * (headHalf + cell * 1.5), y: headTop + cell * 0.35 },
      cell * 0.8,
      u
    );
  } else if (style.kind === 2) {
    // 兜帽 + 围巾：头两侧垂边与颈部围巾行
    drawPixelLine(
      ctx,
      { x: headLeft - cell * 0.35, y: headTop + cell * 0.6 },
      { x: headLeft - cell * 0.35, y: pts.head.y + headHalf + cell * 0.7 },
      cell * 0.95,
      u
    );
    drawPixelLine(
      ctx,
      { x: headLeft + headHalf * 2 + cell * 0.35, y: headTop + cell * 0.6 },
      { x: headLeft + headHalf * 2 + cell * 0.35, y: pts.head.y + headHalf + cell * 0.7 },
      cell * 0.95,
      u
    );
    drawPixelLine(
      ctx,
      { x: pts.neck.x - scale * 0.10, y: pts.neck.y + cell * 0.5 },
      { x: pts.neck.x + scale * 0.10, y: pts.neck.y + cell * 0.5 },
      cell * 1.0,
      u
    );
  } else {
    // 发髻：头顶后侧方块发髻 + 发簪
    const bunX = pts.head.x - facing * cell * 0.9;
    drawSquare(ctx, bunX, headTop - cell * 0.85, cell * 1.7, u);
    drawPixelLine(
      ctx,
      { x: bunX - cell * 1.5, y: headTop - cell * 1.25 },
      { x: bunX + cell * 1.5, y: headTop - cell * 0.5 },
      cell * 0.5,
      u
    );
  }

  // 我方专属头带双飘带（像素方块）：暗色与黑白墨水屏下都能辨认我方
  if (isMe && !isGhost) {
    const wave = staticMode ? 0 : Math.sin(fighter.actionTime * 7) * scale * 0.03;
    const bx = pts.head.x - facing * headHalf * 0.95;
    const by = pts.head.y - headHalf * 0.3;
    setPart(1, accent);
    for (let i = 1; i <= 4; i++) {
      drawSquare(ctx, bx - facing * i * u * 1.7, by - i * u * 0.35 + wave * (i / 4), u * 1.35, u);
      drawSquare(
        ctx,
        bx - facing * i * u * 1.45,
        by + u * 1.5 + i * u * 0.45 - wave * 0.7 * (i / 4),
        u * 1.2,
        u
      );
    }
  }

  ctx.restore();

  if (!isGhost) {
    drawActionAccents(ctx, fighter, pts, groundY, scale, palette, staticMode, style);
  }
}

/** 突进型招式在发力窗口带两层像素残影（同姿势向身后偏移、逐层变淡）。 */
const GHOST_ACTIONS: ReadonlySet<StickmanAction> = new Set([
  'cross',
  'kick',
  'spinKick',
  'uppercut',
  'hammer',
  'dashPunch',
  'sweep',
  'enter',
]);

function drawStickman(
  ctx: CanvasRenderingContext2D,
  fighter: FighterRenderInput,
  groundY: number,
  scale: number,
  palette: ArenaPalette,
  staticMode: boolean,
  style: FighterStyle
): void {
  if (
    !staticMode &&
    !palette.isEink &&
    GHOST_ACTIONS.has(fighter.action) &&
    fighter.actionTime >= 0.14 &&
    fighter.actionTime <= 0.58
  ) {
    drawStickmanFigure(ctx, fighter, groundY, scale, palette, staticMode, style, -fighter.facing * scale * 0.26, 0.10);
    drawStickmanFigure(ctx, fighter, groundY, scale, palette, staticMode, style, -fighter.facing * scale * 0.13, 0.18);
  }
  drawStickmanFigure(ctx, fighter, groundY, scale, palette, staticMode, style);
}

/**
 * 伤害飘字单独导出：像素离屏管线下场景低分辨率放大、飘字在主画布全分辨率补画，
 * 保证数字与「连击」文字始终清晰。静态模式固定显示在头顶，信息不缺失。
 */
export function renderArenaFloats(
  ctx: CanvasRenderingContext2D,
  input: Pick<ArenaFrameInput, 'scale' | 'palette' | 'effects' | 'staticMode'>
): void {
  const { scale, palette, effects, staticMode } = input;
  if (effects.floats.length === 0) return;
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const f of effects.floats) {
    const progress = staticMode ? 0.35 : clamp(f.life / f.maxLife, 0, 1);
    const lift = easeOutCubic(progress) * scale * 0.42;
    const alpha = staticMode
      ? 1
      : progress > 0.68
        ? clamp((1 - progress) / 0.32, 0, 1)
        : 1;
    const fontSize = Math.round(Math.max(12, scale * (f.emphasis ? 0.24 : 0.20)));
    ctx.globalAlpha = alpha;
    ctx.font = `700 ${fontSize}px ${palette.fontUi}`;
    const drawY = Math.max(fontSize * 0.7, f.y - lift);
    ctx.lineWidth = 3;
    ctx.strokeStyle = palette.surface;
    ctx.strokeText(f.text, f.x, drawY);
    ctx.fillStyle = f.color;
    ctx.fillText(f.text, f.x, drawY);
  }
  ctx.restore();
}

/** 渲染整帧像素擂台：像素地面 → 定格放射线 → 双方像素小人 → 像素粒子 → 飘字。 */
export function renderArenaFrame(ctx: CanvasRenderingContext2D, input: ArenaFrameInput): void {
  const { width, height, groundY, scale, palette, left, right, effects, staticMode, freezeFocusX } =
    input;
  const u = pixelUnit(scale);

  ctx.clearRect(0, 0, width, height);

  ctx.save();
  // 震屏位移量化到 2px 网格形成像素抖动；静态/墨水屏无震屏防前庭不适与残影
  if (!staticMode && !palette.isEink && effects.shake > 0.1) {
    const sx = Math.round((Math.sin(effects.shakeSeed * 1.7) * effects.shake) / 2) * 2;
    const sy = Math.round((Math.cos(effects.shakeSeed * 2.3) * effects.shake * 0.65) / 2) * 2;
    ctx.translate(sx, sy);
  }

  // 像素地面带：顶线 + 交替方块地砖 + 中线像素菱形
  ctx.save();
  ctx.fillStyle = palette.border;
  ctx.globalAlpha = palette.isEink ? 1 : 0.9;
  drawPixelLine(ctx, { x: 16, y: groundY }, { x: width - 16, y: groundY }, u * 0.8, u);
  for (let gx = 16; gx <= width - 16; gx += u * 3) {
    ctx.globalAlpha = ((gx / (u * 3)) | 0) % 2 === 0 ? 0.5 : 0.22;
    if (palette.isEink) ctx.globalAlpha = ((gx / (u * 3)) | 0) % 2 === 0 ? 1 : 0.35;
    drawSquare(ctx, gx, groundY + u * 1.7, u * 1.5, u);
  }
  ctx.globalAlpha = palette.isEink ? 1 : 0.9;
  const midX = width * 0.5;
  drawSquare(ctx, midX, groundY - u * 1.4, u * 1.3, u);
  drawSquare(ctx, midX - u * 1.4, groundY, u * 1.3, u);
  drawSquare(ctx, midX + u * 1.4, groundY, u * 1.3, u);
  drawSquare(ctx, midX, groundY + u * 1.4, u * 1.3, u);
  // 等待对手入场时在右侧地面标出像素虚线空位
  if (!right) {
    const waitX = width * 0.72;
    drawPixelLine(
      ctx,
      { x: waitX - scale * 0.28, y: groundY - u },
      { x: waitX + scale * 0.28, y: groundY - u },
      u,
      u,
      true
    );
  }
  ctx.restore();

  // 结算瞬间定格像素放射线
  if (freezeFocusX !== null && !palette.isEink) {
    ctx.save();
    ctx.fillStyle = palette.border;
    ctx.globalAlpha = 0.9;
    const fy = groundY - scale * 0.56;
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2 + 0.2;
      drawPixelLine(
        ctx,
        { x: freezeFocusX + Math.cos(a) * scale * 0.34, y: fy + Math.sin(a) * scale * 0.34 },
        { x: freezeFocusX + Math.cos(a) * scale * 0.72, y: fy + Math.sin(a) * scale * 0.72 },
        u,
        u,
        true
      );
    }
    ctx.restore();
  }

  // 双方造型种子轮换，撞造型时右方顺延（确定性，两端一致）
  const leftStyle = resolveStyle(left, palette);
  const rightStyle = right ? resolveStyle(right, palette, leftStyle.kind) : null;
  drawStickman(ctx, left, groundY, scale, palette, staticMode, leftStyle);
  if (right && rightStyle) {
    drawStickman(ctx, right, groundY, scale, palette, staticMode, rightStyle);
  }

  // 像素粒子渲染（staticMode 或墨水屏下不渲染）
  if (!staticMode && !palette.isEink && effects.particles.length > 0) {
    ctx.save();
    for (const p of effects.particles) {
      const ratio = clamp(1 - p.life / p.maxLife, 0, 1);
      ctx.fillStyle = p.color;
      if (p.kind === 'spark') {
        // 方块火花拖尾：沿速度方向三颗递减方块
        ctx.globalAlpha = ratio;
        for (let i = 0; i < 3; i++) {
          drawSquare(
            ctx,
            p.x - Math.cos(p.angle) * i * u * 1.5,
            p.y - Math.sin(p.angle) * i * u * 1.5,
            u * (1.5 - i * 0.35),
            u
          );
        }
      } else if (p.kind === 'dust') {
        ctx.globalAlpha = ratio * 0.38;
        drawSquare(ctx, p.x, p.y, Math.max(u, Math.round(p.size / u) * u), u);
      } else if (p.kind === 'ring') {
        // 冲击波方块环：沿圆周排布，方块数设上限
        ctx.globalAlpha = ratio * 0.6;
        const count = clamp(Math.round((2 * Math.PI * p.size) / (u * 2.4)), 10, 32);
        for (let i = 0; i < count; i++) {
          const a = (i / count) * Math.PI * 2;
          drawSquare(ctx, p.x + Math.cos(a) * p.size, p.y + Math.sin(a) * p.size, u * 1.3, u);
        }
      } else if (p.kind === 'line') {
        // 分段方块速度线
        ctx.globalAlpha = ratio * 0.55;
        const dir = Math.cos(p.angle) >= 0 ? 1 : -1;
        drawPixelLine(ctx, { x: p.x, y: p.y }, { x: p.x - dir * p.size, y: p.y }, u * 1.1, u, true);
      } else if (p.kind === 'chunk') {
        ctx.globalAlpha = ratio;
        ctx.save();
        ctx.translate(Math.round(p.x / u) * u, Math.round(p.y / u) * u);
        ctx.rotate(p.angle);
        const size = Math.max(u, Math.round(p.size / u) * u);
        ctx.fillRect(-size / 2, -size / 2, size, size);
        ctx.restore();
      } else if (p.kind === 'star') {
        ctx.globalAlpha = ratio;
        drawPixelStar(ctx, p.x, p.y, p.size, u);
      } else if (p.kind === 'slash') {
        // 斩弧方块串：沿朝向弧线扩散
        ctx.globalAlpha = ratio * 0.8;
        const center = p.angle >= 0 ? 0 : Math.PI;
        drawPixelArc(ctx, p.x, p.y, p.size, center - 1.0, center + 1.0, u * 1.5, u);
        drawPixelArc(ctx, p.x, p.y, p.size * 0.72, center - 0.8, center + 0.8, u * 1.1, u);
      } else {
        // 暖纸色像素纸屑
        ctx.globalAlpha = ratio;
        ctx.save();
        ctx.translate(Math.round(p.x / u) * u, Math.round(p.y / u) * u);
        ctx.rotate(p.angle);
        const flip = Math.max(0.28, Math.abs(Math.cos(p.life * 7 + p.angle)));
        const size = Math.max(u * 1.4, Math.round(p.size / u) * u);
        ctx.fillRect(-size * 0.65, -size * 0.34 * flip, size * 1.3, size * 0.68 * flip);
        ctx.restore();
      }
    }
    ctx.restore();
  }

  if (!input.skipFloats) {
    renderArenaFloats(ctx, input);
  }

  ctx.restore();
}
