// canvas-confetti 1.9.4 vendored（ISC，见 canvas-confetti.LICENSE）。
// 只声明本项目用到的 create 入口，动态 import 懒加载，不进首包。
export declare function create(
  canvas: HTMLCanvasElement,
  options?: { resize?: boolean; useWorker?: boolean }
): (opts: Record<string, unknown>) => Promise<unknown> | null;
declare const confetti: unknown;
export default confetti;
