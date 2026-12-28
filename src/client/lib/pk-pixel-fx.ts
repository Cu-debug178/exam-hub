/** 坐标沿用擂台的逻辑像素，时间用秒，角度用弧度。分镜负责时钟、镜头平移和动态偏好。 */
const MAX_PARTICLES = 60;
const MAX_DT = 0.05;
const FIRE = ['#d63926', '#ff6331', '#ffa52e', '#ffda59', '#fff6d9', '#ffffff'];

interface Particle {
  kind: 'spark' | 'shard' | 'trail' | 'slash' | 'wave';
  x: number;
  y: number;
  vx: number;
  vy: number;
  gravity: number;
  color: string;
  size: number;
  age: number;
  life: number;
  angle: number;
  reach: number;
}

export interface PixelFxState {
  particles: Particle[];
  pool: Particle[];
  seed: number;
  reducedMotion: boolean;
  skipTrail: boolean;
  flash: number;
  flashColor: string;
  shake: number;
  phase: number;
  offset: { x: number; y: number };
}

export function createPixelFx(): PixelFxState {
  return {
    particles: [],
    pool: Array.from({ length: MAX_PARTICLES }, (): Particle => ({
      kind: 'spark', x: 0, y: 0, vx: 0, vy: 0, gravity: 0, color: '',
      size: 0, age: 0, life: 0, angle: 0, reach: 0,
    })),
    seed: 1,
    reducedMotion: false,
    skipTrail: false,
    flash: 0,
    flashColor: '#fff',
    shake: 0,
    phase: 0,
    offset: { x: 0, y: 0 },
  };
}

function stopScreenEffects(fx: PixelFxState): void {
  fx.flash = fx.shake = fx.phase = 0;
  fx.offset.x = fx.offset.y = 0;
}

/** 分镜重播可传入相同种子。换轮时保留用户的动态偏好。 */
export function resetPixelFx(fx: PixelFxState, seed = 1): void {
  while (fx.particles.length) fx.pool.push(fx.particles.pop()!);
  fx.seed = seed >>> 0;
  fx.skipTrail = false;
  stopScreenEffects(fx);
}

export function setPixelFxReducedMotion(fx: PixelFxState, on: boolean): void {
  if (fx.reducedMotion === on) return;
  fx.reducedMotion = on;
  fx.skipTrail = false;
  if (!on) return;
  stopScreenEffects(fx);
  // 切换时立即稀疏在场粒子。隔一个取一个，避免只剩半边爆发。
  const live = fx.particles;
  let kept = 0;
  for (let i = 0; i < live.length; i++) {
    if (i % 2) fx.pool.push(live[i]);
    else live[kept++] = live[i];
  }
  live.length = kept;
}

// 随机序列只在生成时推进，确保两端帧率不同或多画一遍都不改变下一击。
function random(fx: PixelFxState): number {
  fx.seed = (Math.imul(1664525, fx.seed) + 1013904223) >>> 0;
  return fx.seed / 0x100000000;
}

function particleCount(fx: PixelFxState, count: number): number {
  // 生成前就截断，避免异常的大 count 在单帧里反复覆盖整个池。
  if (!(count >= 1)) return 0;
  const n = Math.min(MAX_PARTICLES, Math.floor(count));
  return fx.reducedMotion ? Math.ceil(n / 2) : n;
}

function emit(
  fx: PixelFxState, kind: Particle['kind'], x: number, y: number,
  color: string, size: number, life: number
): Particle {
  // 保持生成顺序，满池时让最早的残留效果给新命中让位。整条斩弧或整圈波只占一个槽。
  const limit = fx.reducedMotion ? MAX_PARTICLES / 2 : MAX_PARTICLES;
  const p = fx.particles.length >= limit ? fx.particles.shift()! : fx.pool.pop()!;
  p.kind = kind;
  p.x = x;
  p.y = y;
  p.vx = p.vy = p.gravity = p.angle = p.reach = p.age = 0;
  p.color = color;
  p.size = Math.max(1, Math.round(size));
  p.life = life;
  fx.particles.push(p);
  return p;
}

/** speed 为初速上限（px/s），gravity 向下为正（px/s²），life 为秒。 */
export function spawnPixelBurst(
  fx: PixelFxState, x: number, y: number,
  opts?: {
    count?: number; colors?: readonly string[]; speed?: number;
    size?: number; gravity?: number; life?: number;
  }
): void {
  const n = particleCount(fx, opts?.count ?? 18);
  const colors = opts?.colors?.length ? opts.colors : FIRE;
  const life = opts?.life;
  if (life !== undefined && (!Number.isFinite(life) || life <= 0)) return;
  for (let i = 0; i < n; i++) {
    // 分扇区抖动，让少量火花也能读出完整的放射形。
    const angle = (i + random(fx)) * 2 * Math.PI / n;
    const speed = (opts?.speed ?? 210) * (0.45 + random(fx) * 0.55);
    const size = opts?.size ?? 2 + random(fx) * 3;
    const p = emit(fx, 'spark', x, y, colors[i % colors.length], size, life ?? 0.22 + random(fx) * 0.16);
    p.vx = Math.cos(angle) * speed;
    p.vy = Math.sin(angle) * speed;
    p.gravity = opts?.gravity ?? 340;
  }
}

export function spawnPixelSlash(
  fx: PixelFxState, x: number, y: number,
  opts?: { angle?: number; length?: number; color?: string; width?: number }
): void {
  const p = emit(fx, 'slash', x, y, opts?.color ?? '#fff2bc', opts?.width ?? 5, 0.18);
  p.angle = opts?.angle ?? -Math.PI / 4;
  p.reach = Math.max(1, opts?.length ?? 62);
}

export function spawnPixelShockwave(
  fx: PixelFxState, x: number, y: number,
  opts?: { color?: string; maxRadius?: number; width?: number }
): void {
  const p = emit(fx, 'wave', x, y, opts?.color ?? '#ffc44a', opts?.width ?? 4, 0.3);
  p.reach = Math.max(1, opts?.maxRadius ?? 46);
}

export function spawnPixelShatter(
  fx: PixelFxState, x: number, y: number, opts?: { count?: number; colors?: readonly string[] }
): void {
  const n = particleCount(fx, opts?.count ?? 48);
  if (!n) return;
  const colors = opts?.colors?.length ? opts.colors : FIRE;
  // KO 从一整片像素砖裂开，外侧碎块飞得更远，重力和落地回弹比普通火花更明显。
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  for (let i = 0; i < n; i++) {
    const col = i % cols - (cols - 1) / 2;
    const row = Math.floor(i / cols) - (rows - 1) / 2;
    const color = colors[Math.floor(random(fx) * colors.length)];
    const size = 4 + random(fx) * 2;
    const p = emit(fx, 'shard', x + col * 5, y + row * 5, color, size, 0.6 + random(fx) * 0.3);
    p.vx = col * 52 + (random(fx) - 0.5) * 105;
    p.vy = row * 40 - 90 - random(fx) * 120;
    p.gravity = 720;
  }
}

export function spawnPixelTrail(
  fx: PixelFxState, x: number, y: number, opts?: { color?: string; size?: number }
): void {
  // 残影按移动采样逐点生成，减弱动态时隔次采样才能真正减半。
  if (fx.reducedMotion) {
    fx.skipTrail = !fx.skipTrail;
    if (!fx.skipTrail) return;
  }
  emit(fx, 'trail', x, y, opts?.color ?? '#ff8738', opts?.size ?? 4, 0.16);
}

/** intensity 对应闪白的初始不透明度（0–1）。 */
export function triggerPixelFlash(fx: PixelFxState, intensity = 0.65, color = '#fff'): void {
  if (fx.reducedMotion || !Number.isFinite(intensity) || intensity <= 0) return;
  fx.flash = Math.min(1, intensity);
  fx.flashColor = color;
}

function updateOffset(fx: PixelFxState): void {
  // 对齐擂台的半分辨率画布，纵向振幅小一些，减少遮挡血条与飘字。
  fx.offset.x = Math.round(Math.cos(fx.phase) * fx.shake / 2) * 2 || 0;
  fx.offset.y = Math.round(Math.sin(fx.phase * 1.35) * fx.shake * 0.32) * 2 || 0;
}

export function triggerPixelShake(fx: PixelFxState, intensity: number): void {
  if (fx.reducedMotion || !Number.isFinite(intensity) || intensity <= 0) return;
  fx.shake = Math.max(fx.shake, intensity);
  fx.phase = 0;
  updateOffset(fx);
}

/** 返回复用的当前帧偏移，供调用方在绘制整个场景前平移一次。 */
export function getPixelShakeOffset(fx: PixelFxState): { x: number; y: number } {
  return fx.offset;
}

export function stepPixelFx(fx: PixelFxState, dtSec: number, groundY?: number): void {
  if (!Number.isFinite(dtSec) || dtSec <= 0) return;
  // 后台切回时只走一小步，避免碎块穿过地面或直接跳过打击帧。
  const dt = Math.min(dtSec, MAX_DT);
  // 擂台先推进再绘制。按比例衰减，低帧率下轻击也能保留第一帧，低于一级色阶即停。
  if (fx.flash > 0) {
    fx.flash *= Math.exp(-22 * dt);
    if (fx.flash < 1 / 255) fx.flash = 0;
  }
  if (fx.shake > 0) {
    fx.shake = Math.max(0, fx.shake - 28 * dt);
    fx.phase += dt * 120;
    updateOffset(fx);
  }

  // 原地压紧存活区，避免大量碎片同时到期时逐个 splice 或每帧创建新数组。
  const live = fx.particles;
  let kept = 0;
  for (let i = 0; i < live.length; i++) {
    const p = live[i];
    p.age += dt;
    if (p.age >= p.life) {
      fx.pool.push(p);
      continue;
    }
    if (p.kind === 'spark' || p.kind === 'shard') {
      p.x += p.vx * dt;
      p.y += (p.vy + 0.5 * p.gravity * dt) * dt;
      p.vy += p.gravity * dt;
      if (groundY !== undefined && p.y + p.size / 2 >= groundY) {
        p.y = groundY - p.size / 2;
        if (p.vy > 0) {
          p.vy = p.kind === 'shard' && p.vy > 70 ? -p.vy * 0.35 : 0;
          p.vx *= p.vy < 0 ? 0.65 : 0;
        }
      }
    }
    live[kept++] = p;
  }
  live.length = kept;
}

function square(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
  const side = Math.max(1, Math.round(size));
  ctx.fillRect(Math.round(x - side / 2), Math.round(y - side / 2), side, side);
}

function drawSlash(ctx: CanvasRenderingContext2D, p: Particle, t: number): void {
  const dx = Math.cos(p.angle);
  const dy = Math.sin(p.angle);
  const length = p.reach * Math.min(1, 0.55 + t * 1.8);
  const steps = Math.min(48, Math.ceil(2 * length / p.size));
  // 沿切线铺方块，法线方向加二次弯曲，两端削尖；旋转画布会把像素边缘画虚。
  for (let i = 0; i <= steps; i++) {
    const u = 2 * i / steps - 1;
    const along = u * length / 2;
    const bend = u * u * length * 0.14;
    square(ctx, p.x + dx * along - dy * bend, p.y + dy * along + dx * bend,
      p.size * (1 - 0.75 * u * u) * (1 - 0.55 * t));
  }
}

function drawWave(ctx: CanvasRenderingContext2D, p: Particle, t: number): void {
  const inner = Math.min(p.reach, p.size * 2);
  const radius = p.reach - (p.reach - inner) * (1 - t) ** 2;
  // 只算 1/8 圆再镜像拼环。大半径拉开格距，限制单圈绘制次数，轴线和对角线不重复叠色。
  const cells = Math.min(12, Math.max(1, Math.round(radius / p.size)));
  const pitch = radius / cells;
  for (let i = 0; i <= cells; i++) {
    const j = Math.round(Math.sqrt(cells * cells - i * i));
    if (i > j) break;
    let x = j * pitch;
    let y = i * pitch;
    for (let k = 0; k < 4; k++) {
      square(ctx, p.x + x, p.y + y, p.size);
      if (i && i !== j) square(ctx, p.x + y, p.y + x, p.size);
      const prevX = x;
      x = -y;
      y = prevX;
    }
  }
}

export function renderPixelFx(ctx: CanvasRenderingContext2D, fx: PixelFxState): void {
  if (!fx.particles.length && !fx.flash) return;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  const alpha = ctx.globalAlpha;
  for (let i = 0; i < fx.particles.length; i++) {
    const p = fx.particles[i];
    const t = p.age / p.life;
    ctx.fillStyle = p.color;
    ctx.globalAlpha = alpha * (1 - t) * (p.kind === 'trail' ? 0.55 : 1);
    if (p.kind === 'slash') drawSlash(ctx, p, t);
    else if (p.kind === 'wave') drawWave(ctx, p, t);
    else square(ctx, p.x, p.y, p.size * (1 - t * t));
  }
  if (fx.flash > 0) {
    // 闪白是最后一层，按实际画布尺寸覆盖，避免震屏平移或离屏缩放露出边条。
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = alpha * fx.flash;
    ctx.fillStyle = fx.flashColor;
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }
  ctx.restore();
}
