/**
 * WebAudio 合成 PK 音效：零音频素材、零外部依赖。
 * 本模块不读取 featureStore 总闸，调用方应统一检查
 * `featureStore.flags.pk_sfx && !isPkMuted()` 后再触发播放。
 */

export type PkSfxEvent =
  | 'question'
  | 'select'
  | 'tick'
  | 'hit'
  | 'combo'
  | 'wrong'
  | 'ko'
  | 'win'
  | 'invite';

const PK_MUTED_KEY = 'examhub_pk_muted';

type AudioContextCtor = typeof AudioContext;

let audioCtx: AudioContext | null = null;
let noiseBuffer: AudioBuffer | null = null;
let unlocked = false;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function ensureContext(): AudioContext | null {
  if (audioCtx) return audioCtx;
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  try {
    audioCtx = new Ctor();
    return audioCtx;
  } catch {
    return null;
  }
}

/** 复用同一份短白噪声缓冲，避免每次命中/滴答重复分配音频内存。 */
function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === ctx.sampleRate) {
    return noiseBuffer;
  }
  const length = Math.max(1, Math.floor(ctx.sampleRate * 0.2));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    channel[i] = Math.random() * 2 - 1;
  }
  noiseBuffer = buffer;
  return buffer;
}

export function isPkMuted(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(PK_MUTED_KEY) === '1';
  } catch {
    return false;
  }
}

export function setPkMuted(muted: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (muted) {
      window.localStorage.setItem(PK_MUTED_KEY, '1');
    } else {
      window.localStorage.removeItem(PK_MUTED_KEY);
    }
  } catch {
    // 隐私模式或配额不足时静默忽略，仅保留当前会话状态。
  }
}

/**
 * 必须在用户手势回调内调用一次，以满足浏览器自动播放策略。
 * 解锁成功后，后续由 WebSocket 状态跃迁触发的音效即可正常出声。
 */
export function unlockPkSfx(): void {
  const ctx = ensureContext();
  if (!ctx) return;
  unlocked = true;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {
      // 某些环境仍可能拒绝 resume，留待下一次手势重试。
    });
  }
}

function playTone(
  ctx: AudioContext,
  opts: {
    type: OscillatorType;
    startFreq: number;
    endFreq?: number;
    startTime: number;
    duration: number;
    gain: number;
    attack?: number;
    filterFreq?: number;
  }
): void {
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  const attack = Math.min(opts.attack ?? 0.005, opts.duration * 0.4);
  const endTime = opts.startTime + opts.duration;

  osc.type = opts.type;
  osc.frequency.setValueAtTime(opts.startFreq, opts.startTime);
  if (opts.endFreq && opts.endFreq !== opts.startFreq) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.endFreq), endTime);
  }

  // 从极小正值起包络，避免 0 -> 正值突变或 exponentialRamp(0) 抛错。
  amp.gain.setValueAtTime(0.0001, opts.startTime);
  amp.gain.linearRampToValueAtTime(opts.gain, opts.startTime + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, endTime);

  if (opts.filterFreq) {
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(opts.filterFreq, opts.startTime);
    osc.connect(filter);
    filter.connect(amp);
  } else {
    osc.connect(amp);
  }

  amp.connect(ctx.destination);
  osc.start(opts.startTime);
  osc.stop(endTime + 0.01);
}

function playNoiseBurst(
  ctx: AudioContext,
  opts: {
    startTime: number;
    duration: number;
    gain: number;
    filterType: BiquadFilterType;
    filterFreq: number;
    q?: number;
  }
): void {
  const src = ctx.createBufferSource();
  src.buffer = getNoiseBuffer(ctx);

  const filter = ctx.createBiquadFilter();
  filter.type = opts.filterType;
  filter.frequency.setValueAtTime(opts.filterFreq, opts.startTime);
  if (opts.q !== undefined) {
    filter.Q.setValueAtTime(opts.q, opts.startTime);
  }

  const amp = ctx.createGain();
  const endTime = opts.startTime + opts.duration;
  amp.gain.setValueAtTime(0.0001, opts.startTime);
  amp.gain.linearRampToValueAtTime(opts.gain, opts.startTime + 0.003);
  amp.gain.exponentialRampToValueAtTime(0.0001, endTime);

  src.connect(filter);
  filter.connect(amp);
  amp.connect(ctx.destination);

  src.start(opts.startTime);
  src.stop(endTime + 0.01);
}

function synthEvent(ctx: AudioContext, event: PkSfxEvent, step?: number): void {
  const now = ctx.currentTime;

  switch (event) {
    case 'question': {
      // 出题木鱼：800Hz 主音短促衰减 + 轻泛音模拟木腔共鸣。
      playTone(ctx, {
        type: 'sine',
        startFreq: 820,
        endFreq: 740,
        startTime: now,
        duration: 0.095,
        gain: 0.16,
        attack: 0.004,
      });
      playTone(ctx, {
        type: 'triangle',
        startFreq: 1640,
        endFreq: 1480,
        startTime: now,
        duration: 0.038,
        gain: 0.045,
        attack: 0.002,
      });
      break;
    }

    case 'select': {
      // 选中选项：短促轻 click，低通削掉高频毛刺。
      playTone(ctx, {
        type: 'square',
        startFreq: 1200,
        endFreq: 980,
        startTime: now,
        duration: 0.03,
        gain: 0.075,
        attack: 0.002,
        filterFreq: 2600,
      });
      break;
    }

    case 'tick': {
      // 倒计时最后 3 秒滴答：step=3/2/1 逐秒抬高音高，制造收尾紧迫感。
      const urgency = step === 1 ? 2 : step === 2 ? 1 : 0;
      const hpFreq = 1900 + urgency * 550;
      const pingFreq = 780 + urgency * 190;
      playNoiseBurst(ctx, {
        startTime: now,
        duration: 0.026,
        gain: 0.1,
        filterType: 'highpass',
        filterFreq: hpFreq,
      });
      playTone(ctx, {
        type: 'sine',
        startFreq: pingFreq,
        startTime: now,
        duration: 0.04,
        gain: 0.075,
        attack: 0.002,
      });
      break;
    }

    case 'hit': {
      // 命中重击：低频 90->50Hz thump + 带通噪声爆点。
      playTone(ctx, {
        type: 'sine',
        startFreq: 95,
        endFreq: 48,
        startTime: now,
        duration: 0.15,
        gain: 0.28,
        attack: 0.004,
      });
      playNoiseBurst(ctx, {
        startTime: now,
        duration: 0.048,
        gain: 0.14,
        filterType: 'bandpass',
        filterFreq: 1150,
        q: 1.2,
      });
      break;
    }

    case 'combo': {
      // 连招命中：在标准 thump 基础上叠加一层上行滑音与五度泛音。
      playTone(ctx, {
        type: 'sine',
        startFreq: 100,
        endFreq: 48,
        startTime: now,
        duration: 0.16,
        gain: 0.28,
        attack: 0.004,
      });
      playNoiseBurst(ctx, {
        startTime: now,
        duration: 0.052,
        gain: 0.15,
        filterType: 'bandpass',
        filterFreq: 1350,
        q: 1.1,
      });
      playTone(ctx, {
        type: 'triangle',
        startFreq: 440,
        endFreq: 880,
        startTime: now + 0.02,
        duration: 0.18,
        gain: 0.13,
        attack: 0.008,
        filterFreq: 2400,
      });
      playTone(ctx, {
        type: 'sine',
        startFreq: 660,
        endFreq: 1320,
        startTime: now + 0.04,
        duration: 0.16,
        gain: 0.07,
        attack: 0.008,
      });
      break;
    }

    case 'wrong': {
      // 答错下行两音（E4 -> C4 三角波），克制不刺耳。
      playTone(ctx, {
        type: 'triangle',
        startFreq: 330,
        endFreq: 318,
        startTime: now,
        duration: 0.11,
        gain: 0.13,
        attack: 0.006,
        filterFreq: 1500,
      });
      playTone(ctx, {
        type: 'triangle',
        startFreq: 262,
        endFreq: 248,
        startTime: now + 0.1,
        duration: 0.16,
        gain: 0.13,
        attack: 0.006,
        filterFreq: 1400,
      });
      break;
    }

    case 'ko': {
      // KO：重击低频 + 摩擦噪声 + 落章闷响。
      playTone(ctx, {
        type: 'sine',
        startFreq: 112,
        endFreq: 36,
        startTime: now,
        duration: 0.26,
        gain: 0.3,
        attack: 0.004,
      });
      playNoiseBurst(ctx, {
        startTime: now,
        duration: 0.085,
        gain: 0.18,
        filterType: 'bandpass',
        filterFreq: 920,
        q: 0.9,
      });
      playTone(ctx, {
        type: 'sine',
        startFreq: 78,
        endFreq: 34,
        startTime: now + 0.19,
        duration: 0.22,
        gain: 0.26,
        attack: 0.005,
      });
      break;
    }

    case 'win': {
      // 决胜：轻鼓点 + 五声音阶上行琶音（C5 D5 E5 G5 A5 C6）。
      playTone(ctx, {
        type: 'sine',
        startFreq: 105,
        endFreq: 50,
        startTime: now,
        duration: 0.15,
        gain: 0.22,
        attack: 0.004,
      });
      const notes = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5];
      notes.forEach((freq, idx) => {
        const start = now + 0.05 + idx * 0.072;
        const isLast = idx === notes.length - 1;
        playTone(ctx, {
          type: 'triangle',
          startFreq: freq,
          startTime: start,
          duration: isLast ? 0.36 : 0.16,
          gain: isLast ? 0.15 : 0.11,
          attack: 0.006,
          filterFreq: 2800,
        });
      });
      break;
    }

    case 'invite': {
      // 再来一局邀请：双音清脆叮咚（G5 -> C6）。
      playTone(ctx, {
        type: 'sine',
        startFreq: 783.99,
        startTime: now,
        duration: 0.17,
        gain: 0.13,
        attack: 0.004,
      });
      playTone(ctx, {
        type: 'sine',
        startFreq: 1046.5,
        startTime: now + 0.11,
        duration: 0.25,
        gain: 0.14,
        attack: 0.004,
      });
      break;
    }
  }
}

export function playPkSfx(event: PkSfxEvent, opts?: { step?: number }): void {
  if (typeof window === 'undefined') return;
  const ctx = ensureContext();
  if (!ctx) return;

  if (ctx.state === 'suspended') {
    if (!unlocked) return;
    void ctx
      .resume()
      .then(() => {
        if (ctx.state === 'running') synthEvent(ctx, event, opts?.step);
      })
      .catch(() => {
        // 自动播放策略受限时静默放弃本次播放。
      });
    return;
  }

  try {
    synthEvent(ctx, event, opts?.step);
  } catch {
    // 避免音频节点异常影响对战主流程。
  }
}
