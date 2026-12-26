/**
 * 程序化 13 关节点火柴小人引擎（零外部素材、纯 Canvas 2D 圆头线条）。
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
  | 'hook'
  | 'elbow'
  | 'kick'
  | 'spinKick'
  | 'uppercut'
  | 'hammer'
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

export type ParticleKind = 'spark' | 'dust' | 'confetti' | 'ring' | 'line';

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
}

/** 严格限制粒子总数，保证低端移动端与高分屏下的帧率稳定。 */
export const MAX_PARTICLES = 60;

const HEAD_RADIUS_RATIO = 0.112;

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
 * 1 直拳/交叉拳，2 摆拳/肘击，3 飞踢/旋风腿，≥4 升龙拳/蓄力重锤/旋风腿。
 * seed 缺省 0 时与旧版映射一致（jab/hook/kick/uppercut），保持向后兼容。
 */
export function attackActionForStreak(streak: number, seed = 0): StickmanAction {
  const pool: readonly StickmanAction[] =
    streak >= 4
      ? ['uppercut', 'hammer', 'spinKick']
      : streak === 3
        ? ['kick', 'spinKick']
        : streak === 2
          ? ['hook', 'elbow']
          : ['jab', 'cross'];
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
 * 胜方终局动作：K.O. 在跳跃欢呼/转圈庆祝间轮换；大比分胜举拳或跳跃；
 * 险胜行抱拳礼致意；平局抱拳。seed 保证两端一致。
 */
export function winActionFor(opts: {
  ko: boolean;
  marginRatio: number;
  seed: number;
}): StickmanAction {
  const pick = Math.abs(Math.trunc(opts.seed)) % 2;
  if (opts.ko) return pick === 0 ? 'winJump' : 'winSpin';
  if (opts.marginRatio >= 0.35) return pick === 0 ? 'win' : 'winJump';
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
  };
}

export function resetEffects(fx: ArenaEffectsState): void {
  fx.particles.length = 0;
  fx.floats.length = 0;
  fx.shake = 0;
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
    const angle = (Math.PI * 2 * i) / n + (Math.random() - 0.5) * 0.45;
    const speed = 75 + Math.random() * 145;
    pushParticle(fx, {
      kind: 'spark',
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 24,
      size: 4 + Math.random() * 4.5,
      color,
      life: 0,
      maxLife: 0.26 + Math.random() * 0.18,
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
      x: x + (Math.random() - 0.5) * 14,
      y: y - 2 - Math.random() * 4,
      vx: dirX * (25 + Math.random() * 45) + (Math.random() - 0.5) * 40,
      vy: -(14 + Math.random() * 34),
      size: 3 + Math.random() * 4,
      color,
      life: 0,
      maxLife: 0.34 + Math.random() * 0.22,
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
    const angle = (dirX === 1 ? 0 : Math.PI) + spread + (Math.random() - 0.5) * 0.2;
    const speed = 90 + Math.random() * 130;
    pushParticle(fx, {
      kind: 'spark',
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      size: 3.5 + Math.random() * 4,
      color,
      life: 0,
      maxLife: 0.22 + Math.random() * 0.16,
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
      x: x - dirX * (10 + Math.random() * 36),
      y: y + (Math.random() - 0.5) * 52,
      vx: dirX * (260 + Math.random() * 160),
      vy: 0,
      size: 16 + Math.random() * 22,
      color,
      life: 0,
      maxLife: 0.20 + Math.random() * 0.12,
      angle: dirX === 1 ? 0 : Math.PI,
      spin: 0,
    });
  }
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
      x: width * (0.12 + Math.random() * 0.76),
      y: height * (0.04 + Math.random() * 0.28),
      vx: (Math.random() - 0.5) * 78,
      vy: -(30 + Math.random() * 68),
      size: 4.5 + Math.random() * 3.5,
      color,
      life: 0,
      maxLife: 1.65 + Math.random() * 1.15,
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() - 0.5) * 9,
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

function drawLimb(ctx: CanvasRenderingContext2D, a: Vec2, b: Vec2, c?: Vec2): void {
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  if (c) ctx.lineTo(c.x, c.y);
  ctx.stroke();
}

function drawActionAccents(
  ctx: CanvasRenderingContext2D,
  fighter: FighterRenderInput,
  pts: Record<keyof Omit<StickmanPose, 'offsetX' | 'offsetY' | 'tilt'>, Vec2>,
  groundY: number,
  scale: number,
  palette: ArenaPalette,
  staticMode: boolean
): void {
  const { action, actionTime, facing } = fighter;
  const strokeW = Math.max(1.4, scale * 0.024);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (action === 'charge' && !palette.isEink) {
    // 蓄势气浪弧线（环绕肩侧，提示已锁定答案蓄力中）
    const alpha = staticMode ? 0.4 : 0.25 + 0.35 * ((Math.sin(actionTime * 11) + 1) * 0.5);
    ctx.strokeStyle = fighter.color;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = strokeW;
    const cx = pts.hip.x;
    const cy = pts.neck.y + scale * 0.08;
    // 连对越高气浪圈数越多（1–3 圈），蓄力强度一眼可读
    const rings = clamp(Math.trunc(fighter.streak ?? 0), 1, 3);
    for (let i = 0; i < rings; i++) {
      const r = scale * (0.32 + i * 0.11 + (staticMode ? 0.02 : ((actionTime * 0.6 + i * 0.04) % 0.1)));
      ctx.globalAlpha = alpha * (1 - i * 0.28);
      ctx.beginPath();
      ctx.arc(cx, cy, r, -Math.PI * 0.85, -Math.PI * 0.15);
      ctx.stroke();
    }
  } else if (action === 'jab' && (staticMode || (actionTime >= 0.14 && actionTime <= 0.42))) {
    // 直拳速度线
    ctx.strokeStyle = fighter.color;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.48;
    ctx.lineWidth = strokeW;
    for (let i = -1; i <= 1; i++) {
      const y = pts.rHand.y + i * scale * 0.065;
      const x1 = pts.rHand.x - facing * scale * (0.14 + Math.abs(i) * 0.04);
      const x2 = pts.rHand.x - facing * scale * (0.42 + Math.abs(i) * 0.05);
      ctx.beginPath();
      ctx.moveTo(x1, y);
      ctx.lineTo(x2, y);
      ctx.stroke();
    }
  } else if (action === 'hook' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.48))) {
    // 摆拳弧形拳风
    ctx.strokeStyle = fighter.color;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.52;
    ctx.lineWidth = strokeW * 1.25;
    ctx.beginPath();
    const cx = pts.neck.x + facing * scale * 0.14;
    const cy = pts.rHand.y;
    const r = scale * 0.44;
    if (facing === 1) {
      ctx.arc(cx, cy, r, -0.75, 0.42);
    } else {
      ctx.arc(cx, cy, r, Math.PI - 0.42, Math.PI + 0.75);
    }
    ctx.stroke();
  } else if (action === 'kick' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.50))) {
    // 飞踢扫腿风痕
    ctx.strokeStyle = fighter.color;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.5;
    ctx.lineWidth = strokeW * 1.2;
    ctx.beginPath();
    ctx.moveTo(pts.rFoot.x - facing * scale * 0.12, pts.rFoot.y - scale * 0.06);
    ctx.quadraticCurveTo(
      pts.rKnee.x - facing * scale * 0.08,
      pts.rFoot.y + scale * 0.12,
      pts.hip.x - facing * scale * 0.16,
      pts.hip.y + scale * 0.10
    );
    ctx.stroke();
  } else if (action === 'uppercut' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.56))) {
    // 升龙拳上升螺旋气轨
    ctx.strokeStyle = palette.isEink ? '#000000' : palette.amber;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.62;
    ctx.lineWidth = strokeW * 1.3;
    ctx.beginPath();
    const baseY = Math.min(groundY - 4, pts.rHand.y + scale * 0.72);
    ctx.moveTo(pts.rHand.x - facing * scale * 0.14, baseY);
    ctx.bezierCurveTo(
      pts.rHand.x + facing * scale * 0.24,
      baseY - scale * 0.26,
      pts.rHand.x - facing * scale * 0.16,
      pts.rHand.y + scale * 0.26,
      pts.rHand.x + facing * scale * 0.04,
      pts.rHand.y - scale * 0.04
    );
    ctx.stroke();
  } else if (action === 'cross' && (staticMode || (actionTime >= 0.16 && actionTime <= 0.46))) {
    // 交叉拳速度线（比直拳更长、带拧腰斜势）
    ctx.strokeStyle = fighter.color;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.5;
    ctx.lineWidth = strokeW;
    for (let i = -1; i <= 1; i++) {
      const y = pts.rHand.y + i * scale * 0.07;
      ctx.beginPath();
      ctx.moveTo(pts.rHand.x - facing * scale * 0.16, y + i * scale * 0.02);
      ctx.lineTo(pts.rHand.x - facing * scale * (0.52 + Math.abs(i) * 0.06), y - i * scale * 0.03);
      ctx.stroke();
    }
  } else if (action === 'elbow' && (staticMode || (actionTime >= 0.18 && actionTime <= 0.48))) {
    // 肘击尖端冲击星
    ctx.fillStyle = palette.isEink ? '#000000' : palette.amber;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.8;
    drawFourPointStar(ctx, pts.rElbow.x + facing * scale * 0.07, pts.rElbow.y, scale * 0.075);
  } else if (action === 'spinKick' && (staticMode || (actionTime >= 0.20 && actionTime <= 0.54))) {
    // 旋风腿整圈扫弧（双层弧线读出旋转轨迹）
    ctx.strokeStyle = fighter.color;
    ctx.lineWidth = strokeW * 1.2;
    for (let i = 0; i < 2; i++) {
      ctx.globalAlpha = (palette.isEink ? 0.9 : 0.52) * (1 - i * 0.4);
      ctx.beginPath();
      const r = scale * (0.62 - i * 0.14);
      if (facing === 1) ctx.arc(pts.hip.x, pts.hip.y, r, -0.55 - i * 0.3, 0.75 - i * 0.2);
      else ctx.arc(pts.hip.x, pts.hip.y, r, Math.PI - 0.75 + i * 0.2, Math.PI + 0.55 + i * 0.3);
      ctx.stroke();
    }
  } else if (action === 'hammer' && (staticMode || actionTime >= 0.40)) {
    // 重锤砸地：落点两侧地面裂纹短线
    ctx.strokeStyle = palette.isEink ? '#000000' : palette.text3;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.75;
    ctx.lineWidth = Math.max(1.2, strokeW * 0.9);
    const gx = pts.rHand.x;
    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(gx + dir * scale * 0.05, groundY - 1);
      ctx.lineTo(gx + dir * scale * 0.20, groundY - scale * 0.045);
      ctx.lineTo(gx + dir * scale * 0.30, groundY - 1);
      ctx.stroke();
    }
  } else if (action === 'knockback' && !staticMode && actionTime <= 0.42) {
    // 击退拖地滑痕
    ctx.strokeStyle = palette.isEink ? '#000000' : palette.text3;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = Math.max(1.2, strokeW * 0.85);
    for (let i = 0; i < 2; i++) {
      const y = groundY - 2 - i * scale * 0.035;
      ctx.beginPath();
      ctx.moveTo(pts.rFoot.x + facing * scale * 0.06, y);
      ctx.lineTo(pts.rFoot.x + facing * scale * (0.34 - i * 0.08), y);
      ctx.stroke();
    }
  } else if ((action === 'winJump' || action === 'winSpin') && !palette.isEink) {
    // 胜利小星点缀双手（纸屑之外的克制庆祝符号）
    ctx.fillStyle = palette.amber;
    ctx.globalAlpha = staticMode ? 0.85 : 0.55 + 0.35 * Math.sin(actionTime * 6);
    drawFourPointStar(ctx, pts.lHand.x - facing * scale * 0.08, pts.lHand.y - scale * 0.10, scale * 0.05);
    drawFourPointStar(ctx, pts.rHand.x + facing * scale * 0.08, pts.rHand.y - scale * 0.10, scale * 0.05);
  } else if (action === 'enter' && !staticMode && actionTime < 0.52) {
    // 入场疾跑身后速度线
    ctx.strokeStyle = fighter.color;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.42;
    ctx.lineWidth = strokeW;
    for (let i = 0; i < 3; i++) {
      const y = pts.hip.y - scale * (0.05 + i * 0.16);
      ctx.beginPath();
      ctx.moveTo(pts.hip.x - facing * scale * 0.30, y);
      ctx.lineTo(pts.hip.x - facing * scale * (0.58 + i * 0.07), y);
      ctx.stroke();
    }
  } else if (action === 'block') {
    // 格挡十字护盾闪光
    ctx.strokeStyle = palette.isEink ? '#000000' : palette.amber;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.72;
    ctx.lineWidth = strokeW * 1.15;
    const gx = pts.rHand.x + facing * scale * 0.12;
    const gy = (pts.lHand.y + pts.rElbow.y) * 0.5;
    const r = scale * 0.11;
    ctx.beginPath();
    ctx.moveTo(gx, gy - r);
    ctx.lineTo(gx + facing * r * 0.45, gy);
    ctx.lineTo(gx, gy + r);
    ctx.stroke();
    // 格挡护盾弧：罩住双小臂的半圆弧，与锥形火花一起读出「挡住」
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.45;
    ctx.beginPath();
    if (facing === 1) ctx.arc(gx - r * 0.4, gy, r * 1.9, -1.15, 1.15);
    else ctx.arc(gx + r * 0.4, gy, r * 1.9, Math.PI - 1.15, Math.PI + 1.15);
    ctx.stroke();
  } else if (action === 'petrify') {
    // 超时石化：躯干上的石纹裂痕
    ctx.strokeStyle = palette.isEink ? '#000000' : palette.text3;
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = Math.max(1.2, strokeW * 0.85);
    const mx = (pts.neck.x + pts.hip.x) * 0.5;
    const my = (pts.neck.y + pts.hip.y) * 0.5;
    ctx.beginPath();
    ctx.moveTo(mx - scale * 0.06, my - scale * 0.08);
    ctx.lineTo(mx + scale * 0.04, my);
    ctx.lineTo(mx - scale * 0.03, my + scale * 0.09);
    ctx.stroke();
  } else if (action === 'ko' && (staticMode || actionTime >= 0.56)) {
    // 倒地头顶三颗转圈眩晕星
    const orbitCx = pts.head.x;
    const orbitCy = pts.head.y - scale * 0.20;
    const rx = scale * 0.20;
    const ry = scale * 0.065;
    const spin = staticMode ? 0.4 : actionTime * 4.4;
    ctx.strokeStyle = palette.isEink ? '#000000' : palette.amber;
    ctx.fillStyle = palette.isEink ? '#000000' : palette.amber;
    ctx.lineWidth = Math.max(1.1, strokeW * 0.75);
    for (let i = 0; i < 3; i++) {
      const a = spin + (i * Math.PI * 2) / 3;
      const sx = orbitCx + Math.cos(a) * rx;
      const sy = orbitCy + Math.sin(a) * ry;
      const starR = scale * 0.045;
      drawFourPointStar(ctx, sx, sy, starR);
    }
  } else if (action === 'stagger' || action === 'sit') {
    // 懊恼/挠头漫画汗滴或挠头短线
    ctx.strokeStyle = fighter.color;
    ctx.globalAlpha = palette.isEink ? 0.9 : 0.65;
    ctx.lineWidth = Math.max(1.2, strokeW * 0.85);
    const sx = pts.head.x - facing * scale * 0.16;
    const sy = pts.head.y - scale * 0.14;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx - facing * scale * 0.05, sy - scale * 0.07);
    ctx.moveTo(sx + facing * scale * 0.05, sy - scale * 0.03);
    ctx.lineTo(sx + facing * scale * 0.02, sy - scale * 0.10);
    ctx.stroke();
  }

  ctx.restore();
}

function drawFourPointStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r * 0.34, cy - r * 0.34);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx + r * 0.34, cy + r * 0.34);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r * 0.34, cy + r * 0.34);
  ctx.lineTo(cx - r, cy);
  ctx.lineTo(cx - r * 0.34, cy - r * 0.34);
  ctx.closePath();
  ctx.fill();
}

function drawStickmanFigure(
  ctx: CanvasRenderingContext2D,
  fighter: FighterRenderInput,
  groundY: number,
  scale: number,
  palette: ArenaPalette,
  staticMode: boolean,
  ghostShiftPx = 0,
  ghostAlpha = 0
): void {
  const { pose, facing, action, isMe, connected } = fighter;
  const x = fighter.x + ghostShiftPx;
  const isGhost = ghostAlpha > 0;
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

  // 地面接触影：随角色离地高度缩放透明度与宽度，墨水屏关闭灰阶阴影。
  if (!palette.isEink && !isGhost) {
    const airFactor = clamp(1 - pose.offsetY * 1.4, 0.35, 1);
    const shadowX = x + pose.offsetX * facing * scale;
    const shadowRx = scale * (action === 'ko' ? 0.44 : 0.24) * airFactor;
    const shadowRy = Math.max(2, scale * 0.036);
    ctx.save();
    ctx.fillStyle = palette.border;
    ctx.globalAlpha = (connected ? 0.55 : 0.28) * airFactor;
    ctx.beginPath();
    ctx.ellipse(shadowX, groundY + 1, shadowRx, shadowRy, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 受击闪烁：flash>0 时墨色在原色/红色间高频切换（墨水屏与残影不闪，避免残影污染）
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
  const lineW = Math.max(2.3, scale * 0.044);

  ctx.save();
  ctx.strokeStyle = inkColor;
  ctx.lineWidth = lineW;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (isGhost) {
    ctx.globalAlpha = ghostAlpha;
  } else if (!connected && !palette.isEink) {
    ctx.globalAlpha = 0.48;
  }
  if (action === 'petrify' && palette.isEink) {
    ctx.setLineDash([4, 2]);
  }

  // 后侧肢体先画，前侧肢体后画，让交叉招式层次清晰
  drawLimb(ctx, pts.hip, pts.lKnee, pts.lFoot);
  drawLimb(ctx, pts.neck, pts.lShoulder, pts.lElbow);
  drawLimb(ctx, pts.lElbow, pts.lHand);

  // 躯干与领口
  drawLimb(ctx, pts.hip, pts.neck);

  // 前侧腿与前侧臂
  drawLimb(ctx, pts.hip, pts.rKnee, pts.rFoot);
  drawLimb(ctx, pts.neck, pts.rShoulder, pts.rElbow);
  drawLimb(ctx, pts.rElbow, pts.rHand);

  // 头部：实心底色遮盖颈部连接点，再用圆头描边保持墨线利落
  const headR = scale * HEAD_RADIUS_RATIO;
  ctx.beginPath();
  ctx.arc(pts.head.x, pts.head.y, headR, 0, Math.PI * 2);
  ctx.fillStyle = palette.surface;
  ctx.fill();
  ctx.stroke();

  // 我方专属小飘带（极简双笔）：在暗色与黑白墨水屏下都能一眼区分我方与对手。
  if (isMe && !isGhost) {
    const wave = staticMode ? 0 : Math.sin(fighter.actionTime * 7) * scale * 0.03;
    const bx = pts.head.x - facing * headR * 0.85;
    const by = pts.head.y - headR * 0.25;
    ctx.save();
    ctx.setLineDash([]);
    ctx.lineWidth = Math.max(1.7, lineW * 0.65);
    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.quadraticCurveTo(
      bx - facing * scale * 0.10,
      by - scale * 0.03 + wave,
      bx - facing * scale * 0.18,
      by + scale * 0.02 + wave
    );
    ctx.moveTo(bx, by + scale * 0.02);
    ctx.quadraticCurveTo(
      bx - facing * scale * 0.08,
      by + scale * 0.06 - wave * 0.7,
      bx - facing * scale * 0.14,
      by + scale * 0.10 - wave * 0.7
    );
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();

  if (!isGhost) {
    drawActionAccents(ctx, fighter, pts, groundY, scale, palette, staticMode);
  }
}

/** 突进型招式在发力窗口带两层残影（同姿势向身后偏移、逐层变淡），零额外状态。 */
const GHOST_ACTIONS: ReadonlySet<StickmanAction> = new Set([
  'cross',
  'kick',
  'spinKick',
  'uppercut',
  'hammer',
  'enter',
]);

function drawStickman(
  ctx: CanvasRenderingContext2D,
  fighter: FighterRenderInput,
  groundY: number,
  scale: number,
  palette: ArenaPalette,
  staticMode: boolean
): void {
  if (
    !staticMode &&
    !palette.isEink &&
    GHOST_ACTIONS.has(fighter.action) &&
    fighter.actionTime >= 0.14 &&
    fighter.actionTime <= 0.58
  ) {
    drawStickmanFigure(ctx, fighter, groundY, scale, palette, staticMode, -fighter.facing * scale * 0.26, 0.10);
    drawStickmanFigure(ctx, fighter, groundY, scale, palette, staticMode, -fighter.facing * scale * 0.13, 0.18);
  }
  drawStickmanFigure(ctx, fighter, groundY, scale, palette, staticMode);
}

/** 渲染整帧擂台画布：地面线 → 定格速度线 → 双方小人 → 粒子 → 伤害飘字。 */
export function renderArenaFrame(ctx: CanvasRenderingContext2D, input: ArenaFrameInput): void {
  const { width, height, groundY, scale, palette, left, right, effects, staticMode, freezeFocusX } =
    input;

  ctx.clearRect(0, 0, width, height);

  ctx.save();
  // 轻微震屏仅在非静态模式下生效，避免前庭不适与墨水屏残影。
  if (!staticMode && !palette.isEink && effects.shake > 0.1) {
    const sx = Math.sin(effects.shakeSeed * 1.7) * effects.shake;
    const sy = Math.cos(effects.shakeSeed * 2.3) * effects.shake * 0.65;
    ctx.translate(sx, sy);
  }

  // 擂台地平线 + 居中短刻度（单层极简，无多余背景贴图）
  ctx.save();
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = palette.isEink ? 1.5 : 1;
  ctx.beginPath();
  ctx.moveTo(16, groundY + 0.5);
  ctx.lineTo(width - 16, groundY + 0.5);
  ctx.stroke();

  const midX = width * 0.5;
  ctx.beginPath();
  ctx.moveTo(midX, groundY - 3);
  ctx.lineTo(midX, groundY + 4);
  ctx.stroke();

  // 等待对手入场时在右侧地平线上标出虚线空位
  if (!right) {
    const waitX = width * 0.72;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(waitX - scale * 0.28, groundY - 1);
    ctx.lineTo(waitX + scale * 0.28, groundY - 1);
    ctx.stroke();
  }
  ctx.restore();

  // 结算瞬间定格放射线（克制的细线，烘托击中一瞬）
  if (freezeFocusX !== null && !palette.isEink) {
    ctx.save();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1.25;
    const fy = groundY - scale * 0.56;
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2 + 0.2;
      ctx.beginPath();
      ctx.moveTo(freezeFocusX + Math.cos(a) * scale * 0.34, fy + Math.sin(a) * scale * 0.34);
      ctx.lineTo(freezeFocusX + Math.cos(a) * scale * 0.72, fy + Math.sin(a) * scale * 0.72);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 先绘左方、再绘右方
  drawStickman(ctx, left, groundY, scale, palette, staticMode);
  if (right) {
    drawStickman(ctx, right, groundY, scale, palette, staticMode);
  }

  // 粒子渲染（staticMode 或墨水屏下不渲染粒子）
  if (!staticMode && !palette.isEink && effects.particles.length > 0) {
    ctx.save();
    for (const p of effects.particles) {
      const ratio = 1 - p.life / p.maxLife;
      ctx.globalAlpha = clamp(ratio, 0, 1);
      if (p.kind === 'spark') {
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - Math.cos(p.angle) * p.size, p.y - Math.sin(p.angle) * p.size);
        ctx.stroke();
      } else if (p.kind === 'dust') {
        ctx.fillStyle = p.color;
        ctx.globalAlpha = clamp(ratio * 0.38, 0, 0.38);
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'ring') {
        ctx.strokeStyle = p.color;
        ctx.globalAlpha = clamp(ratio * 0.55, 0, 0.55);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.stroke();
      } else if (p.kind === 'line') {
        ctx.strokeStyle = p.color;
        ctx.globalAlpha = clamp(ratio * 0.5, 0, 0.5);
        ctx.lineWidth = 1.8;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - Math.cos(p.angle) * p.size, p.y);
        ctx.stroke();
      } else {
        // 暖纸色纸屑片（长方纸条翻转效果）
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.angle);
        ctx.fillStyle = p.color;
        const flip = Math.max(0.28, Math.abs(Math.cos(p.life * 7 + p.angle)));
        ctx.fillRect(-p.size * 0.65, -p.size * 0.34 * flip, p.size * 1.3, p.size * 0.68 * flip);
        ctx.restore();
      }
    }
    ctx.restore();
  }

  // 伤害飘字（静态模式下固定显示在角色头顶，保证信息不缺失）
  if (effects.floats.length > 0) {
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
      // 细白/深色描边防线条穿插导致数字辨识不清
      ctx.lineWidth = 3;
      ctx.strokeStyle = palette.surface;
      ctx.strokeText(f.text, f.x, drawY);
      ctx.fillStyle = f.color;
      ctx.fillText(f.text, f.x, drawY);
    }
    ctx.restore();
  }

  ctx.restore();
}
