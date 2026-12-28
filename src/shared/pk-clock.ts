export interface PkClockSample {
  rttMs: number;
  offsetMs: number;
  uncertaintyMs: number;
}

const MAX_RTT_MS = 10_000;
const WINDOW_SIZE = 12;
const WINDOW_AGE_MS = 45_000;
const MAX_SLEW = 0.25;

/** 从四个墙钟时间戳中扣除服务端处理耗时，避免把它算进网络不确定性。 */
export function samplePkClock(t0: number, t1: number, t2: number, t3: number): PkClockSample | null {
  if (![t0, t1, t2, t3].every(Number.isFinite)) return null;
  const processingMs = t2 - t1;
  const rttMs = (t3 - t0) - processingMs;
  // 分别取一半，避免相加时先溢出。
  const offsetMs = (t1 - t0) / 2 + (t2 - t3) / 2;
  if (processingMs < 0 || !Number.isFinite(rttMs) || rttMs < 0 || rttMs > MAX_RTT_MS ||
      !Number.isFinite(offsetMs)) return null;
  return { rttMs, offsetMs, uncertaintyMs: rttMs / 2 };
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : values[mid - 1] / 2 + values[mid] / 2;
}

export class PkClockEstimator {
  #samples: { sample: PkClockSample; receivedAt: number }[] = [];
  #targetOffsetMs = 0;
  #appliedOffsetMs = 0;
  #lastLocalMs: number | null = null;
  #rttMs: number | null = null;
  #uncertaintyMs: number | null = null;
  #seeded = false;

  /** 样本估出的目标偏移。倒计时用 serverNow() 逐步追上这个值。 */
  get offsetMs(): number { return this.#targetOffsetMs; }
  get rttMs(): number | null { return this.#rttMs; }
  get uncertaintyMs(): number | null { return this.#uncertaintyMs; }
  get sampleCount(): number { return this.#samples.length; }
  get hasSync(): boolean { return this.sampleCount > 0; }

  addSample(t0: number, t1: number, t2: number, t3: number): boolean {
    const sample = samplePkClock(t0, t1, t2, t3);
    if (!sample) return false;
    if (this.#lastLocalMs !== null) this.serverNow(t3);
    this.#samples = this.#samples.filter(({ receivedAt }) => receivedAt >= t3 - WINDOW_AGE_MS);
    this.#samples.push({ sample, receivedAt: t3 });
    if (this.#samples.length > WINDOW_SIZE) this.#samples.shift();

    // 排队抬高 RTT，也会把非对称时延算进偏移。只聚合接近最小 RTT 的样本。
    const minRtt = Math.min(...this.#samples.map(({ sample }) => sample.rttMs));
    const threshold = minRtt + Math.max(10, minRtt * 0.2);
    const fast = this.#samples.map(({ sample }) => sample).filter(({ rttMs }) => rttMs <= threshold);
    this.#targetOffsetMs = median(fast.map(({ offsetMs }) => offsetMs));
    this.#rttMs = median(fast.map(({ rttMs }) => rttMs));
    this.#uncertaintyMs = Math.max(...fast.map(({ uncertaintyMs }) => uncertaintyMs));
    return true;
  }

  seed(serverNowMs: number, localNowMs: number): void {
    const offsetMs = serverNowMs - localNowMs;
    if (this.hasSync || this.#seeded || !Number.isFinite(offsetMs)) return;
    if (this.#lastLocalMs !== null) this.serverNow(localNowMs);
    this.#targetOffsetMs = offsetMs;
    this.#seeded = true;
  }

  /** localNowMs 使用单调推进的墙钟纪元毫秒，与采样用同一个时间基准。 */
  serverNow(localNowMs: number): number {
    if (this.#lastLocalMs === null) {
      // 第一次显示前可直接采用现有估计。之后只改变走速，避免倒数回退或突然跳秒。
      this.#appliedOffsetMs = this.#targetOffsetMs;
      this.#lastLocalMs = localNowMs;
    } else if (localNowMs > this.#lastLocalMs) {
      const maxChange = (localNowMs - this.#lastLocalMs) * MAX_SLEW;
      const change = this.#targetOffsetMs - this.#appliedOffsetMs;
      this.#appliedOffsetMs += Math.min(maxChange, Math.max(-maxChange, change));
      this.#lastLocalMs = localNowMs;
    }
    return this.#lastLocalMs + this.#appliedOffsetMs;
  }

  /** 换房时可清空整个时钟。原房重连是否延用预测，由调用方决定。 */
  reset(): void {
    this.#samples = [];
    this.#targetOffsetMs = 0;
    this.#appliedOffsetMs = 0;
    this.#lastLocalMs = null;
    this.#rttMs = null;
    this.#uncertaintyMs = null;
    this.#seeded = false;
  }
}
