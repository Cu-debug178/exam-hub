<script lang="ts">
  import type { PkRoundPlayerResult, PkRoundResult } from '../../shared/types';
  import {
    attackActionForStreak,
    createEffectsState,
    hashSeed,
    hitActionFor,
    lerpPose,
    readArenaPalette,
    renderArenaFloats,
    renderArenaFrame,
    resetEffects,
    samplePose,
    spawnBlockSparks,
    spawnConfetti,
    spawnDust,
    spawnFloatingText,
    spawnImpactBurst,
    spawnShockwave,
    spawnSpeedLines,
    stepEffects,
    triggerShake,
    winActionFor,
    type ArenaPalette,
    type FighterRenderInput,
    type StickmanAction,
    type StickmanPose,
  } from '../lib/pk-stickman';

  export interface ArenaFighter {
    id: string;
    name: string;
    hp: number;
    streak: number;
    connected: boolean;
    answered: boolean;
  }

  interface Props {
    left: ArenaFighter;
    right: ArenaFighter | null;
    maxHp: number;
    phase: 'lobby' | 'countdown' | 'round' | 'reveal' | 'finished';
    phaseEndsAt: number | null;
    getClockOffsetMs: (localNowMs: number) => number;
    roundLimitMs: number;
    roundIndex: number;
    questionCount: number;
    lastResult: PkRoundResult | null;
    winnerId: string | null;
    ko: boolean;
    youId: string;
    muted: boolean;
    onToggleMute: () => void;
  }

  let {
    left,
    right,
    maxHp,
    phase,
    phaseEndsAt,
    getClockOffsetMs,
    roundLimitMs,
    roundIndex,
    questionCount,
    lastResult,
    winnerId,
    ko,
    youId,
    muted,
    onToggleMute,
  }: Props = $props();

  interface BlendTracker {
    action: StickmanAction;
    fromPose: StickmanPose | null;
    blendStartSec: number;
    lastPose: StickmanPose;
  }

  interface RevealPlan {
    key: string;
    elapsedSec: number;
    impactFired: boolean;
    leftRes: PkRoundPlayerResult | null;
    rightRes: PkRoundPlayerResult | null;
    koFlag: boolean;
    /** hitstop 打击停顿剩余秒数：命中瞬间冻结双方动作、粒子照常推进 */
    hitstopSec: number;
    /** 题序+玩家 id 的确定性种子：招式/受击轮换两端一致 */
    leftSeed: number;
    rightSeed: number;
  }

  interface FinishPlan {
    key: string;
    elapsedMs: number;
    dustFired: boolean;
    stampShakeFired: boolean;
    confettiFired: boolean;
  }

  const FINISH_TOTAL_MS = 3000;
  const FINISH_FREEZE_MS = 380;
  const FINISH_STAMP_MS = 1150;
  const FINISH_EPILOGUE_MS = 1750;
  const FINISH_CONFETTI_MS = 2050;
  const BLEND_DURATION_SEC = 0.11;

  let rootEl = $state<HTMLElement | null>(null);
  let stageEl = $state<HTMLElement | null>(null);
  let canvasEl = $state<HTMLCanvasElement | null>(null);

  let isEink = $state(false);
  let reducedMotion = $state(false);
  let staticMode = $derived(isEink || reducedMotion);

  // DOM 驱动的轻量状态：与 60fps Canvas 动画状态分离，避免每帧触发响应式更新。
  let countdownStep = $state<number>(3);
  let roundProgress = $state<number>(1);
  let roundRemainingMs = $state<number>(0);
  let stampVisible = $state(false);
  let finishSkipped = $state(false);
  let finishSettled = $state(false);

  // 非响应式动画与物理状态
  let timerDeadline: number | null = null;
  let lastCalibratedNow = 0;
  let roundTotalMs = 20_000;
  let stageW = 320;
  let stageH = 112;
  let simClockSec = 0;
  let pixelCanvas: HTMLCanvasElement | null = null;
  let rafId: number | null = null;
  let lastRafMs = 0;
  let palette: ArenaPalette = readArenaPalette(null);
  const effects = createEffectsState();

  let leftBlend: BlendTracker = {
    action: 'idle',
    fromPose: null,
    blendStartSec: 0,
    lastPose: samplePose('idle', 0, true),
  };
  let rightBlend: BlendTracker = {
    action: 'idle',
    fromPose: null,
    blendStartSec: 0,
    lastPose: samplePose('idle', 0, true),
  };

  let revealPlan: RevealPlan | null = null;
  let finishPlan: FinishPlan | null = null;

  // 入场动画计时（simClockSec 时刻）：首次出现与每局倒计时开始时自场外滑入
  let leftEnterStartSec = 0;
  let rightEnterStartSec = -10;
  let seenRightId = '';
  let seenCountdownKey = '';

  function clamp(v: number, min: number, max: number): number {
    return v < min ? min : v > max ? max : v;
  }

  function hpRatio(hp: number): number {
    return clamp(hp / Math.max(1, maxHp), 0, 1);
  }

  function hpTone(ratio: number): 'high' | 'mid' | 'low' {
    if (ratio > 0.5) return 'high';
    if (ratio > 0.25) return 'mid';
    return 'low';
  }

  let leftHpRatio = $derived(hpRatio(left.hp));
  let rightHpRatio = $derived(right ? hpRatio(right.hp) : 0);
  let leftHpTone = $derived(hpTone(leftHpRatio));
  let rightHpTone = $derived(hpTone(rightHpRatio));

  let isLeftMe = $derived(left.id === youId);
  let isRightMe = $derived(Boolean(right && right.id === youId));

  let roundUrgent = $derived(
    phase === 'round' && phaseEndsAt !== null && roundRemainingMs > 0 && roundRemainingMs <= 3000
  );

  let phaseBadge = $derived.by(() => {
    switch (phase) {
      case 'lobby':
        return '备战';
      case 'countdown':
        return '准备';
      case 'round':
      case 'reveal':
        return `R${roundIndex + 1}/${questionCount}`;
      case 'finished':
        return '终局';
    }
  });

  let stampText = $derived(ko ? 'K.O.' : winnerId ? '决胜' : '平局');
  let canSkipFinish = $derived(
    phase === 'finished' && !staticMode && !finishSkipped && !finishSettled
  );

  function getCalibratedNow(): number {
    const localNow = performance.timeOrigin + performance.now();
    const now = localNow + getClockOffsetMs(localNow);
    // 同一截止时间只向前走。服务端给出新截止时间时，允许按新值重算剩余进度。
    if (timerDeadline !== phaseEndsAt) {
      timerDeadline = phaseEndsAt;
      lastCalibratedNow = now;
      if (phase === 'round') roundTotalMs = Math.max(1000, roundLimitMs);
    } else {
      lastCalibratedNow = Math.max(lastCalibratedNow, now);
    }
    return lastCalibratedNow;
  }

  function refreshTimers(): void {
    if (phase === 'countdown' && phaseEndsAt !== null) {
      const rem = Math.max(0, phaseEndsAt - getCalibratedNow());
      const nextStep = rem <= 0 ? 0 : Math.min(3, Math.ceil(rem / 1000));
      if (nextStep !== countdownStep) countdownStep = nextStep;
    }
    if (phase === 'round' && phaseEndsAt !== null) {
      const rem = Math.max(0, phaseEndsAt - getCalibratedNow());
      const nextProg = clamp(rem / roundTotalMs, 0, 1);
      roundRemainingMs = rem;
      roundProgress = nextProg;
    } else if (phase !== 'round') {
      roundRemainingMs = 0;
      roundProgress = 0;
    }
  }

  function pickWinnerFinishPose(): StickmanAction {
    if (!winnerId || !right) return 'bow';
    // K.O. 跳跃/转圈庆祝、大比分举拳或跳跃、险胜抱拳致意，按胜者种子确定性轮换。
    const winHp = winnerId === left.id ? left.hp : right.hp;
    const loseHp = winnerId === left.id ? right.hp : left.hp;
    return winActionFor({
      ko,
      marginRatio: (winHp - loseHp) / Math.max(1, maxHp),
      seed: hashSeed(winnerId),
    });
  }

  function getLayoutMetrics(): {
    groundY: number;
    scale: number;
    leftHomeX: number;
    rightHomeX: number;
    span: number;
  } {
    const groundY = Math.round(stageH * 0.85);
    // 站立高度占画布约 58%，为升龙拳腾空与伤害飘字保留上方余量。
    const scale = Math.max(42, Math.min(96, stageH * 0.56));
    const margin = Math.min(stageW * 0.25, Math.max(54, scale * 1.05));
    const leftHomeX = margin;
    const rightHomeX = stageW - margin;
    return {
      groundY,
      scale,
      leftHomeX,
      rightHomeX,
      span: Math.max(60, rightHomeX - leftHomeX),
    };
  }

  function resolvePoseWithBlend(
    tracker: BlendTracker,
    nextAction: StickmanAction,
    actionTime: number,
    instant: boolean
  ): StickmanPose {
    const target = samplePose(nextAction, actionTime, staticMode);
    if (tracker.action !== nextAction) {
      tracker.fromPose = instant || staticMode ? null : tracker.lastPose;
      tracker.action = nextAction;
      tracker.blendStartSec = simClockSec;
    }
    let out = target;
    if (!staticMode && tracker.fromPose) {
      const u = (simClockSec - tracker.blendStartSec) / BLEND_DURATION_SEC;
      if (u < 1) {
        out = lerpPose(tracker.fromPose, target, 1 - (1 - clamp(u, 0, 1)) ** 2);
      } else {
        tracker.fromPose = null;
      }
    }
    tracker.lastPose = out;
    return out;
  }

  function computeFighterStates(
    dtSec: number
  ): {
    leftInput: FighterRenderInput;
    rightInput: FighterRenderInput | null;
    freezeFocusX: number | null;
  } {
    const { groundY, scale, leftHomeX, rightHomeX, span } = getLayoutMetrics();
    const leftColor = isLeftMe ? palette.selfInk : palette.opponentInk;
    const rightColor = isRightMe ? palette.selfInk : palette.opponentInk;

    let leftAction: StickmanAction = 'idle';
    let rightAction: StickmanAction = 'idle';
    let leftActionTime = simClockSec;
    let rightActionTime = simClockSec;
    let leftX = leftHomeX;
    let rightX = rightHomeX;
    let leftInstant = false;
    let rightInstant = false;
    let leftFlash = 0;
    let rightFlash = 0;
    let freezeFocusX: number | null = null;

    if (phase === 'lobby' || phase === 'countdown') {
      // 入场滑步：自场外疾跑冲入站定（静态模式直接站定，不滑入）
      const leftEnterT = simClockSec - leftEnterStartSec;
      if (!staticMode && leftEnterT >= 0 && leftEnterT < 0.92) {
        leftAction = 'enter';
        leftActionTime = leftEnterT;
        leftX = leftHomeX - span * 0.24 * (1 - clamp(leftEnterT / 0.52, 0, 1)) ** 2;
      }
      const rightEnterT = simClockSec - rightEnterStartSec;
      if (right && !staticMode && rightEnterT >= 0 && rightEnterT < 0.92) {
        rightAction = 'enter';
        rightActionTime = rightEnterT;
        rightX = rightHomeX + span * 0.24 * (1 - clamp(rightEnterT / 0.52, 0, 1)) ** 2;
      }
    } else if (phase === 'round') {
      leftAction = left.answered ? 'charge' : 'idle';
      rightAction = right?.answered ? 'charge' : 'idle';
    } else if (phase === 'reveal' && revealPlan) {
      const plan = revealPlan;
      if (!staticMode) {
        // hitstop：命中瞬间短暂冻结双方动作（粒子/震屏在 stepEffects 照常推进），
        // 打击重量感来自这一停；静态模式本就定格，不叠加。
        if (plan.hitstopSec > 0) {
          plan.hitstopSec = Math.max(0, plan.hitstopSec - dtSec);
        } else {
          plan.elapsedSec += dtSec;
        }
      }
      // 静态模式下定格在招式发力顶点，让受击、格挡与伤害数字清晰可见。
      const t = staticMode ? 0.34 : plan.elapsedSec;
      const lr = plan.leftRes;
      const rr = plan.rightRes;
      const lHit = Boolean(lr?.correct);
      const rHit = Boolean(rr?.correct);

      // 在命中瞬间一次性触发火花、震屏与伤害飘字（静态模式仅保留伤害文字，不生粒子不震屏）
      if (!plan.impactFired && (staticMode || t >= 0.22)) {
        plan.impactFired = true;
        const midX = (leftHomeX + rightHomeX) * 0.5;
        const hitY = groundY - scale * 0.62;
        if (lHit && rHit) {
          if (!staticMode && !palette.isEink) {
            // 对拼格挡：双向锥形火花 + 中场冲击波，读出「互相挡住」
            spawnBlockSparks(effects, midX - scale * 0.10, hitY, palette.amber, -1, 7);
            spawnBlockSparks(effects, midX + scale * 0.10, hitY, palette.amber, 1, 7);
            spawnShockwave(effects, midX, hitY, palette.amber);
            triggerShake(effects, 4.2);
            plan.hitstopSec = 0.06;
          }
          if (lr && lr.damage > 0) {
            spawnFloatingText(effects, rightHomeX, groundY - scale * 1.05, `-${lr.damage}`, palette.red, lr.streakAfter >= 3);
          }
          if (rr && rr.damage > 0) {
            spawnFloatingText(effects, leftHomeX, groundY - scale * 1.05, `-${rr.damage}`, palette.red, rr.streakAfter >= 3);
          }
        } else if (lHit && lr) {
          const heavy = plan.koFlag || lr.streakAfter >= 3;
          if (!staticMode && !palette.isEink) {
            spawnImpactBurst(effects, rightHomeX - scale * 0.12, hitY, leftColor, 1, {
              heavy,
              ko: plan.koFlag,
              slash: lr.streakAfter >= 3,
            });
            spawnDust(effects, leftHomeX + span * 0.2, groundY, palette.text3, 5, -1);
            if (lr.streakAfter >= 2) spawnSpeedLines(effects, leftHomeX + span * 0.3, hitY, 1, leftColor, lr.streakAfter);
            if (heavy) spawnDust(effects, rightHomeX, groundY, palette.text3, 6, 1);
            triggerShake(effects, plan.koFlag ? 6 : heavy ? 4.5 : 3);
            plan.hitstopSec = plan.koFlag ? 0.14 : heavy ? 0.11 : 0.07;
          }
          if (lr.streakAfter >= 3) {
            spawnFloatingText(effects, leftHomeX + span * 0.18, groundY - scale * 1.12, `${lr.streakAfter}连击`, palette.amber, true);
          }
          if (lr.damage > 0) {
            spawnFloatingText(
              effects,
              rightHomeX,
              groundY - scale * 1.06,
              lr.streakAfter >= 2 ? `-${lr.damage} · ${lr.streakAfter}连` : `-${lr.damage}`,
              palette.red,
              heavy
            );
          }
        } else if (rHit && rr) {
          const heavy = plan.koFlag || rr.streakAfter >= 3;
          if (!staticMode && !palette.isEink) {
            spawnImpactBurst(effects, leftHomeX + scale * 0.12, hitY, rightColor, -1, {
              heavy,
              ko: plan.koFlag,
              slash: rr.streakAfter >= 3,
            });
            spawnDust(effects, rightHomeX - span * 0.2, groundY, palette.text3, 5, 1);
            if (rr.streakAfter >= 2) spawnSpeedLines(effects, rightHomeX - span * 0.3, hitY, -1, rightColor, rr.streakAfter);
            if (heavy) spawnDust(effects, leftHomeX, groundY, palette.text3, 6, -1);
            triggerShake(effects, plan.koFlag ? 6 : heavy ? 4.5 : 3);
            plan.hitstopSec = plan.koFlag ? 0.14 : heavy ? 0.11 : 0.07;
          }
          if (rr.streakAfter >= 3) {
            spawnFloatingText(effects, rightHomeX - span * 0.18, groundY - scale * 1.12, `${rr.streakAfter}连击`, palette.amber, true);
          }
          if (rr.damage > 0) {
            spawnFloatingText(
              effects,
              leftHomeX,
              groundY - scale * 1.06,
              rr.streakAfter >= 2 ? `-${rr.damage} · ${rr.streakAfter}连` : `-${rr.damage}`,
              palette.red,
              heavy
            );
          }
        }
      }

      if (lHit && rHit) {
        // 双方都对：中场对拼出招 → 互伤格挡
        const lunge = t < 0.44 ? clamp(t / 0.18, 0, 1) : clamp(1 - (t - 0.44) / 0.26, 0, 1);
        const shift = span * 0.18 * lunge;
        leftX = leftHomeX + shift;
        rightX = rightHomeX - shift;
        if (staticMode) {
          leftAction = plan.koFlag && lr && lr.hpAfter <= 0 ? 'ko' : 'block';
          rightAction = plan.koFlag && rr && rr.hpAfter <= 0 ? 'ko' : 'block';
        } else if (t < 0.42) {
          leftAction = attackActionForStreak(lr?.streakAfter ?? 1, plan.leftSeed);
          rightAction = attackActionForStreak(rr?.streakAfter ?? 1, plan.rightSeed);
          leftActionTime = t;
          rightActionTime = t;
        } else {
          leftAction = plan.koFlag && lr && lr.hpAfter <= 0 ? 'ko' : 'block';
          rightAction = plan.koFlag && rr && rr.hpAfter <= 0 ? 'ko' : 'block';
          leftActionTime = t - 0.42;
          rightActionTime = t - 0.42;
        }
      } else if (lHit) {
        const approach = t < 0.54 ? clamp(t / 0.18, 0, 1) : clamp(1 - (t - 0.54) / 0.28, 0, 1);
        leftX = leftHomeX + span * 0.36 * approach;
        leftAction = attackActionForStreak(lr?.streakAfter ?? 1, plan.leftSeed);
        leftActionTime = t;

        if (plan.koFlag && rr && rr.hpAfter <= 0) {
          rightAction = t < 0.20 && !staticMode ? 'idle' : 'ko';
          rightActionTime = Math.max(0, t - 0.20);
          rightInstant = true;
        } else if (rr?.timedOut) {
          rightAction = 'petrify';
          rightActionTime = t;
        } else if (!staticMode && t < 0.20) {
          rightAction = 'idle';
        } else if (staticMode || t < 0.62) {
          rightAction = hitActionFor(plan.leftSeed, (lr?.streakAfter ?? 1) >= 3);
          rightActionTime = Math.max(0, t - 0.20);
          rightInstant = true;
          if (!staticMode && rightActionTime < 0.32) rightFlash = 1;
        } else {
          rightAction = 'stagger';
          rightActionTime = t - 0.62;
        }
      } else if (rHit) {
        const approach = t < 0.54 ? clamp(t / 0.18, 0, 1) : clamp(1 - (t - 0.54) / 0.28, 0, 1);
        rightX = rightHomeX - span * 0.36 * approach;
        rightAction = attackActionForStreak(rr?.streakAfter ?? 1, plan.rightSeed);
        rightActionTime = t;

        if (plan.koFlag && lr && lr.hpAfter <= 0) {
          leftAction = t < 0.20 && !staticMode ? 'idle' : 'ko';
          leftActionTime = Math.max(0, t - 0.20);
          leftInstant = true;
        } else if (lr?.timedOut) {
          leftAction = 'petrify';
          leftActionTime = t;
        } else if (!staticMode && t < 0.20) {
          leftAction = 'idle';
        } else if (staticMode || t < 0.62) {
          leftAction = hitActionFor(plan.rightSeed, (rr?.streakAfter ?? 1) >= 3);
          leftActionTime = Math.max(0, t - 0.20);
          leftInstant = true;
          if (!staticMode && leftActionTime < 0.32) leftFlash = 1;
        } else {
          leftAction = 'stagger';
          leftActionTime = t - 0.62;
        }
      } else {
        // 都错或超时：双双踉跄抱头（超时方呈现石化）
        leftAction = lr?.timedOut ? 'petrify' : 'stagger';
        rightAction = rr?.timedOut ? 'petrify' : 'stagger';
        leftActionTime = t;
        rightActionTime = t;
      }
    } else if (phase === 'finished' && finishPlan) {
      const fp = finishPlan;
      if (staticMode) {
        fp.elapsedMs = FINISH_TOTAL_MS;
        if (!stampVisible) stampVisible = true;
        if (!finishSettled) finishSettled = true;
      } else {
        if (finishSkipped && fp.elapsedMs < FINISH_TOTAL_MS) {
          fp.elapsedMs = FINISH_TOTAL_MS;
        } else {
          // 超过 3s 后继续累加，让胜方举拳/抱拳礼与败方挠头循环平滑衔接不跳帧。
          fp.elapsedMs += dtSec * 1000;
        }
      }

      const ms = fp.elapsedMs;
      if (ms >= FINISH_STAMP_MS && !stampVisible) {
        stampVisible = true;
      }
      if (ms >= FINISH_STAMP_MS && !fp.stampShakeFired && !staticMode && !palette.isEink) {
        fp.stampShakeFired = true;
        triggerShake(effects, ko ? 5.5 : 3.5);
      }
      if (ms >= FINISH_CONFETTI_MS && !fp.confettiFired && !staticMode && !palette.isEink) {
        fp.confettiFired = true;
        spawnConfetti(effects, stageW, stageH, palette, 36);
      }
      if (ms >= FINISH_TOTAL_MS && !finishSettled) {
        finishSettled = true;
      }

      const leftWon = winnerId !== null && winnerId === left.id;
      const rightWon = winnerId !== null && right !== null && winnerId === right.id;
      const winPose = pickWinnerFinishPose();

      if (leftWon || rightWon) {
        const winnerIsLeft = leftWon;
        const strikePose: StickmanAction = attackActionForStreak(ko ? 4 : 1, hashSeed(winnerId));
        const loserHomeX = winnerIsLeft ? rightHomeX : leftHomeX;

        if (ms < FINISH_FREEZE_MS) {
          // 分镜 1：终结定格瞬间
          freezeFocusX = (leftHomeX + rightHomeX) * 0.5;
          if (winnerIsLeft) {
            leftX = leftHomeX + span * 0.24;
            leftAction = strikePose;
            leftActionTime = 0.30;
            rightAction = hitActionFor(hashSeed(winnerId), ko);
            rightActionTime = 0.05;
          } else {
            rightX = rightHomeX - span * 0.24;
            rightAction = strikePose;
            rightActionTime = 0.30;
            leftAction = hitActionFor(hashSeed(winnerId), ko);
            leftActionTime = 0.05;
          }
          leftInstant = true;
          rightInstant = true;
        } else if (ms < FINISH_EPILOGUE_MS) {
          // 分镜 2：败方击飞倒地 + 头顶转圈星星 + 印章盖下
          const koSec = (ms - FINISH_FREEZE_MS) / 1000;
          if (!fp.dustFired && koSec >= 0.45 && !staticMode && !palette.isEink) {
            fp.dustFired = true;
            spawnDust(
              effects,
              loserHomeX + (winnerIsLeft ? scale * 0.35 : -scale * 0.35),
              groundY,
              palette.text3,
              7,
              winnerIsLeft ? 1 : -1
            );
          }
          if (winnerIsLeft) {
            leftAction = 'idle';
            leftActionTime = simClockSec;
            rightAction = 'ko';
            rightActionTime = koSec;
          } else {
            rightAction = 'idle';
            rightActionTime = simClockSec;
            leftAction = 'ko';
            leftActionTime = koSec;
          }
        } else {
          // 分镜 3：胜方举拳或抱拳礼、败方坐起挠头
          const epSec = Math.max(0, (ms - FINISH_EPILOGUE_MS) / 1000);
          if (winnerIsLeft) {
            leftAction = winPose;
            leftActionTime = epSec;
            rightAction = 'sit';
            rightActionTime = epSec;
          } else {
            rightAction = winPose;
            rightActionTime = epSec;
            leftAction = 'sit';
            leftActionTime = epSec;
          }
        }
      } else {
        // 平局分镜：僵持定格 → 双双抱拳礼
        if (ms < FINISH_FREEZE_MS) {
          freezeFocusX = (leftHomeX + rightHomeX) * 0.5;
          leftAction = 'block';
          rightAction = 'block';
          leftInstant = true;
          rightInstant = true;
        } else if (ms < FINISH_EPILOGUE_MS) {
          leftAction = 'stagger';
          rightAction = 'stagger';
          leftActionTime = (ms - FINISH_FREEZE_MS) / 1000;
          rightActionTime = leftActionTime;
        } else {
          leftAction = 'bow';
          rightAction = 'bow';
          leftActionTime = simClockSec;
          rightActionTime = simClockSec;
        }
      }
    }

    const leftPose = resolvePoseWithBlend(leftBlend, leftAction, leftActionTime, leftInstant);
    const leftInput: FighterRenderInput = {
      pose: leftPose,
      action: leftAction,
      actionTime: leftActionTime,
      x: leftX,
      facing: 1,
      color: leftColor,
      isMe: isLeftMe,
      connected: left.connected,
      streak: left.streak,
      flash: leftFlash,
      styleSeed: hashSeed(left.id),
    };

    const rightInput: FighterRenderInput | null = right
      ? {
          pose: resolvePoseWithBlend(rightBlend, rightAction, rightActionTime, rightInstant),
          action: rightAction,
          actionTime: rightActionTime,
          x: rightX,
          facing: -1,
          color: rightColor,
          isMe: isRightMe,
          connected: right.connected,
          streak: right.streak,
          flash: rightFlash,
          styleSeed: hashSeed(right.id),
        }
      : null;

    return { leftInput, rightInput, freezeFocusX };
  }

  function drawCurrentFrame(dtSec: number): void {
    const canvas = canvasEl;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (!staticMode && !palette.isEink) {
      stepEffects(effects, dtSec, getLayoutMetrics().groundY);
    }

    const { leftInput, rightInput, freezeFocusX } = computeFighterStates(dtSec);
    const { groundY, scale } = getLayoutMetrics();

    const frameInput = {
      width: stageW,
      height: stageH,
      groundY,
      scale,
      palette,
      left: leftInput,
      right: rightInput,
      effects,
      staticMode,
      freezeFocusX,
    };

    // 像素管线（电脑/平板主场景）：场景先画到 1/2 分辨率离屏画布再无平滑放大，
    // 得到硬像素边缘；飘字在主画布全分辨率补画保持清晰。静态/墨水屏/小舞台直绘定格。
    const usePixelPipeline = !staticMode && !palette.isEink && stageH >= 140;
    if (usePixelPipeline) {
      if (!pixelCanvas) pixelCanvas = document.createElement('canvas');
      const pixelW = Math.max(1, Math.ceil(stageW / 2));
      const pixelH = Math.max(1, Math.ceil(stageH / 2));
      if (pixelCanvas.width !== pixelW || pixelCanvas.height !== pixelH) {
        pixelCanvas.width = pixelW;
        pixelCanvas.height = pixelH;
      }
      const pixelCtx = pixelCanvas.getContext('2d');
      if (pixelCtx) {
        pixelCtx.setTransform(0.5, 0, 0, 0.5, 0, 0);
        renderArenaFrame(pixelCtx, { ...frameInput, skipFloats: true });
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, stageW, stageH);
        ctx.drawImage(pixelCanvas, 0, 0, stageW, stageH);
        renderArenaFloats(ctx, frameInput);
        return;
      }
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    renderArenaFrame(ctx, frameInput);
  }

  function resizeCanvas(): void {
    const stage = stageEl;
    const canvas = canvasEl;
    if (!stage || !canvas) return;
    const rect = stage.getBoundingClientRect();
    const w = Math.max(200, Math.round(rect.width));
    const h = Math.max(96, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    stageW = w;
    stageH = h;
    const backingW = Math.round(w * dpr);
    const backingH = Math.round(h * dpr);
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }
    drawCurrentFrame(0);
  }

  function skipFinishStoryboard(): void {
    if (phase !== 'finished' || !finishPlan) return;
    finishSkipped = true;
    finishSettled = true;
    stampVisible = true;
    finishPlan.elapsedMs = FINISH_TOTAL_MS;
    finishPlan.dustFired = true;
    finishPlan.stampShakeFired = true;
    finishPlan.confettiFired = true;
    // 跳过分镜时清掉半空中的过渡粒子，直接落定到清爽终局画面。
    resetEffects(effects);
    drawCurrentFrame(0);
  }

  // 阶段或截止时间变更时立即刷新。回合总时长用服务端时限，避免以快照生成时间推算总长。
  $effect(() => {
    refreshTimers();
  });

  // 阶段切换与揭晓/结算剧本初始化
  $effect(() => {
    const curPhase = phase;
    const res = lastResult;
    const leftId = left.id;
    const rightId = right?.id ?? '';
    const winId = winnerId;
    const isKo = ko;
    const rIdx = roundIndex;

    if (curPhase === 'reveal' && res) {
      const key = `${res.questionIndex}:${res.ko}:${res.results
        .map((r) => `${r.playerId}:${r.damage}:${r.hpAfter}`)
        .join(',')}`;
      if (!revealPlan || revealPlan.key !== key) {
        resetEffects(effects, hashSeed(key));
        const lr = res.results.find((r) => r.playerId === leftId) ?? null;
        const rr = rightId ? res.results.find((r) => r.playerId === rightId) ?? null : null;
        revealPlan = {
          key,
          elapsedSec: 0,
          impactFired: false,
          leftRes: lr,
          rightRes: rr,
          koFlag: res.ko,
          hitstopSec: 0,
          leftSeed: hashSeed(`${res.questionIndex}:${leftId}`),
          rightSeed: hashSeed(`${res.questionIndex}:${rightId}`),
        };
      }
      finishPlan = null;
      stampVisible = false;
      finishSkipped = false;
      finishSettled = false;
    } else if (curPhase === 'finished') {
      const key = `${winId ?? 'draw'}:${isKo}:${rIdx}:${left.hp}:${right?.hp ?? 0}`;
      if (!finishPlan || finishPlan.key !== key) {
        resetEffects(effects, hashSeed(key));
        const immediate = staticMode;
        finishPlan = {
          key,
          elapsedMs: immediate ? FINISH_TOTAL_MS : 0,
          dustFired: immediate,
          stampShakeFired: immediate,
          confettiFired: immediate,
        };
        stampVisible = immediate;
        finishSkipped = false;
        finishSettled = immediate;
      }
      revealPlan = null;
    } else {
      revealPlan = null;
      finishPlan = null;
      stampVisible = false;
      finishSkipped = false;
      finishSettled = false;
      resetEffects(effects);
    }

    drawCurrentFrame(0);
  });

  // 入场触发：对手首次出现、或新一局倒计时开始时，双方自场外滑入
  $effect(() => {
    const rid = right?.id ?? '';
    if (rid && rid !== seenRightId) {
      seenRightId = rid;
      rightEnterStartSec = simClockSec;
    }
    if (phase === 'countdown' && phaseEndsAt !== null) {
      const key = `${roundIndex}:${phaseEndsAt}`;
      if (key !== seenCountdownKey) {
        seenCountdownKey = key;
        leftEnterStartSec = simClockSec;
        if (rid) rightEnterStartSec = simClockSec;
      }
    }
  });

  // 响应 answered / connected / hp / staticMode 变化时立即重绘（确保静态模式也同步更新）
  $effect(() => {
    void left.answered;
    void left.connected;
    void right?.answered;
    void right?.connected;
    void staticMode;
    drawCurrentFrame(0);
  });

  // 监听主题、墨水屏与减少动态效果偏好变化，动态重读 CSS 变量
  $effect(() => {
    const el = rootEl;
    if (typeof window === 'undefined' || !el) return;

    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncEnv = () => {
      reducedMotion = mq.matches;
      isEink = document.documentElement.getAttribute('data-eink') === 'on';
      palette = readArenaPalette(el);
      if (reducedMotion || isEink) {
        resetEffects(effects);
        if (phase === 'finished' && finishPlan) {
          finishPlan.elapsedMs = FINISH_TOTAL_MS;
          stampVisible = true;
          finishSettled = true;
        }
      }
      drawCurrentFrame(0);
    };

    syncEnv();

    const mo = new MutationObserver(syncEnv);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-eink'],
    });
    mq.addEventListener('change', syncEnv);

    return () => {
      mo.disconnect();
      mq.removeEventListener('change', syncEnv);
    };
  });

  // 画布尺寸观察
  $effect(() => {
    const stage = stageEl;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    resizeCanvas();
    const ro = new ResizeObserver(() => resizeCanvas());
    ro.observe(stage);
    return () => ro.disconnect();
  });

  // rAF 驱动（页面隐藏自动暂停；reduced-motion / 墨水屏不跑 60fps 循环，仅用低频计时器更新倒计时条）
  $effect(() => {
    if (typeof window === 'undefined') return;

    if (staticMode) {
      drawCurrentFrame(0);
      if (phase === 'countdown' || phase === 'round') {
        refreshTimers();
        const timer = window.setInterval(refreshTimers, 100);
        return () => window.clearInterval(timer);
      }
      return;
    }

    let disposed = false;

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = (nowMs: number) => {
      if (disposed || document.hidden) {
        rafId = null;
        return;
      }
      const dtSec = lastRafMs > 0 ? Math.min(0.05, Math.max(0, (nowMs - lastRafMs) / 1000)) : 0;
      lastRafMs = nowMs;
      simClockSec += dtSec;

      refreshTimers();
      drawCurrentFrame(dtSec);

      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (disposed || document.hidden || rafId !== null) return;
      lastRafMs = performance.now();
      rafId = window.requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    startLoop();

    return () => {
      disposed = true;
      stopLoop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });
</script>

<section class="pk-arena" bind:this={rootEl} aria-label="PK 决斗擂台">
  <header class="pk-arena-hud">
    <!-- 左方选手信息与血条 -->
    <div class="pk-arena-fighter is-left" class:is-me={isLeftMe} class:is-offline={!left.connected}>
      <div class="pk-arena-name-row">
        <span class="pk-arena-side-mark" aria-hidden="true"></span>
        <span class="pk-arena-name">{left.name}</span>
        {#if isLeftMe}
          <span class="pk-arena-badge is-me">我</span>
        {/if}
        {#if left.streak >= 2}
          <span class="pk-arena-badge is-streak" class:is-hot={left.streak >= 4}>
            {left.streak}连
          </span>
        {/if}
        {#if phase === 'round' && left.answered}
          <span class="pk-arena-badge is-answered">已答</span>
        {/if}
        {#if !left.connected}
          <span class="pk-arena-badge is-offline">离线</span>
        {/if}
      </div>
      <div class="pk-arena-hp-row">
        <div
          class="pk-arena-hp-track"
          role="progressbar"
          aria-label={`${left.name} 血量`}
          aria-valuemin={0}
          aria-valuemax={maxHp}
          aria-valuenow={left.hp}
        >
          <span
            class="pk-arena-hp-ghost"
            style:transform={`scaleX(${leftHpRatio})`}
          ></span>
          <span
            class="pk-arena-hp-fill"
            data-tone={leftHpTone}
            style:transform={`scaleX(${leftHpRatio})`}
          ></span>
        </div>
        <span class="pk-arena-hp-num">{left.hp}</span>
      </div>
    </div>

    <!-- 中央回合标与静音按钮 -->
    <div class="pk-arena-center">
      <span class="pk-arena-round-label">{phaseBadge}</span>
      <button
        type="button"
        class="pk-arena-mute"
        aria-label={muted ? '开启音效' : '静音'}
        aria-pressed={muted}
        title={muted ? '开启音效' : '静音'}
        onclick={onToggleMute}
      >
        {#if muted}
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.5 7.5h3l4-3.5v12l-4-3.5h-3z" />
            <path d="M13.5 7.5l3.5 5M17 7.5l-3.5 5" />
          </svg>
        {:else}
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3.5 7.5h3l4-3.5v12l-4-3.5h-3z" />
            <path d="M13.3 7.2a4 4 0 0 1 0 5.6" />
            <path d="M15.6 4.9a7.2 7.2 0 0 1 0 10.2" />
          </svg>
        {/if}
      </button>
    </div>

    <!-- 右方选手信息与血条 -->
    {#if right}
      <div class="pk-arena-fighter is-right" class:is-me={isRightMe} class:is-offline={!right.connected}>
        <div class="pk-arena-name-row">
          {#if !right.connected}
            <span class="pk-arena-badge is-offline">离线</span>
          {/if}
          {#if phase === 'round' && right.answered}
            <span class="pk-arena-badge is-answered">已答</span>
          {/if}
          {#if right.streak >= 2}
            <span class="pk-arena-badge is-streak" class:is-hot={right.streak >= 4}>
              {right.streak}连
            </span>
          {/if}
          {#if isRightMe}
            <span class="pk-arena-badge is-me">我</span>
          {/if}
          <span class="pk-arena-name">{right.name}</span>
          <span class="pk-arena-side-mark" aria-hidden="true"></span>
        </div>
        <div class="pk-arena-hp-row">
          <span class="pk-arena-hp-num">{right.hp}</span>
          <div
            class="pk-arena-hp-track"
            role="progressbar"
            aria-label={`${right.name} 血量`}
            aria-valuemin={0}
            aria-valuemax={maxHp}
            aria-valuenow={right.hp}
          >
            <span
              class="pk-arena-hp-ghost"
              style:transform={`scaleX(${rightHpRatio})`}
            ></span>
            <span
              class="pk-arena-hp-fill"
              data-tone={rightHpTone}
              style:transform={`scaleX(${rightHpRatio})`}
            ></span>
          </div>
        </div>
      </div>
    {:else}
      <div class="pk-arena-fighter is-right is-empty">
        <div class="pk-arena-name-row">
          <span class="pk-arena-name is-waiting">等待对手…</span>
        </div>
        <div class="pk-arena-hp-row">
          <span class="pk-arena-hp-num">—</span>
          <div class="pk-arena-hp-track" aria-hidden="true"></div>
        </div>
      </div>
    {/if}
  </header>

  <!-- 回合倒计时进度条：始终保留 4px 槽位防阶段切换抖动，最后 3 秒切红呼吸 -->
  <div class="pk-arena-timer-track" aria-hidden="true">
    <span
      class="pk-arena-timer-fill"
      class:is-active={phase === 'round' && phaseEndsAt !== null}
      class:is-urgent={roundUrgent}
      style:transform={`scaleX(${phase === 'round' ? roundProgress : 0})`}
    ></span>
  </div>

  <!-- 擂台画布与阶段浮层 -->
  <div class="pk-arena-stage" bind:this={stageEl}>
    <canvas
      bind:this={canvasEl}
      class="pk-arena-canvas"
      style="image-rendering: pixelated"
      aria-hidden="true"
    ></canvas>

    {#if phase === 'countdown'}
      <div class="pk-arena-countdown" role="status" aria-live="polite">
        <div class="pk-arena-vs-row">
          <span class="pk-arena-vs-name">{left.name}</span>
          <span class="pk-arena-vs-mark">VS</span>
          <span class="pk-arena-vs-name">{right?.name ?? '对手'}</span>
        </div>
        {#key countdownStep}
          <span class="pk-arena-cd-num">
            {countdownStep > 0 ? countdownStep : '开战'}
          </span>
        {/key}
      </div>
    {/if}

    {#if phase === 'finished' && stampVisible}
      <div
        class="pk-arena-stamp"
        class:is-settled={staticMode || finishSkipped}
        role="status"
        aria-live="polite"
      >
        <span class="pk-arena-stamp-text">{stampText}</span>
      </div>
    {/if}

    {#if canSkipFinish}
      <button
        type="button"
        class="pk-arena-skip-btn"
        aria-label="点击擂台跳过结算动画"
        onclick={skipFinishStoryboard}
      ></button>
    {/if}
  </div>
</section>
