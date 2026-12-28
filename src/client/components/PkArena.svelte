<script lang="ts">
  import { untrack } from 'svelte';
  import type { PkRoundPlayerResult, PkRoundResult } from '../../shared/types';
  import { setPixelFxReducedMotion, triggerPixelShake } from '../lib/pk-pixel-fx';
  import {
    prepareStrike,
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
    spawnKnockout,
    spawnDashTrail,
    stepEffects,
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
    serverNow: number;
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
    serverNow,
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
    leftStrike: ReturnType<typeof prepareStrike>;
    rightStrike: ReturnType<typeof prepareStrike>;
  }

  interface FinishPlan {
    key: string;
    elapsedMs: number;
    strike: ReturnType<typeof prepareStrike>;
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
  let confettiCanvasEl = $state<HTMLCanvasElement | null>(null);
  // canvas-confetti 只做 KO/胜利庆祝（overlay 自有 loop 不与 hitstop 同步，打击特效全走 in-loop 像素层）。
  // 决斗开始预载懒加载 chunk，别等 KO 帧；失败静默降级到 in-loop 像素 confetti。
  type ConfettiFn = (opts: Record<string, unknown>) => Promise<unknown> | null;
  let confettiFn: ConfettiFn | null = null;
  let confettiLoading = false;
  function preloadConfetti() {
    if (confettiFn || confettiLoading || staticMode) return;
    confettiLoading = true;
    import('../lib/vendor/canvas-confetti.js')
      .then((m) => {
        const create = (m as { create?: unknown }).create;
        if (typeof create === 'function' && confettiCanvasEl) {
          confettiFn = (create as (c: HTMLCanvasElement, o: object) => ConfettiFn)(
            confettiCanvasEl,
            { resize: true, useWorker: false }
          );
        }
      })
      .catch(() => {})
      .finally(() => { confettiLoading = false; });
  }
  function fireWinConfetti() {
    preloadConfetti();
    if (!confettiFn) return;
    try {
      void confettiFn({
        particleCount: ko ? 90 : 60,
        spread: 75,
        startVelocity: 32,
        scalar: 0.9,
        shapes: ['square'],
        colors: ['#f5b301', '#e5484d', '#ffffff', '#ff8a00'],
        origin: { x: 0.5, y: 0.65 },
        disableForReducedMotion: true,
      });
    } catch { /* 降级：in-loop 像素 confetti 已触发 */ }
  }

  let palette: ArenaPalette = readArenaPalette(null);
  let isEink = $state(palette.isEink);
  let reducedMotion = $state(typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let staticMode = $derived(isEink || reducedMotion);

  // DOM 驱动的轻量状态：与 60fps Canvas 动画状态分离，避免每帧触发响应式更新。
  let countdownStep = $state<number>(3);
  let roundProgress = $state<number>(1);
  let roundRemainingMs = $state<number>(0);
  let stampVisible = $state(false);
  let finishSkipped = $state(false);
  let finishSettled = $state(false);
  // 服务端在揭晓开始时已扣血。先保留答题时的条长，到接触帧再更新，避免 K.O. 过量伤害反推错血量。
  let roundHp = $state.raw<{ left: number; right: number } | null>(null);
  let hpHit = $state.raw<{ left: boolean; right: boolean } | null>(null);

  // 非响应式动画与物理状态
  let clockOffsetMs = 0;
  let roundDurationKey = '';
  let roundTotalMs = 20000;
  let stageW = 320;
  let stageH = 112;
  let simClockSec = 0;
  let pixelCanvas: HTMLCanvasElement | null = null;
  let rafId: number | null = null;
  let lastRafMs = 0;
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

  let heldHp = $derived(phase === 'reveal' && lastResult && !staticMode && !hpHit ? roundHp : null);
  let leftHpRatio = $derived(hpRatio(heldHp?.left ?? left.hp));
  let rightHpRatio = $derived(hpRatio(heldHp?.right ?? right?.hp ?? 0));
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
    return Date.now() + clockOffsetMs;
  }

  function refreshTimers(): void {
    if (phase === 'countdown' && phaseEndsAt !== null) {
      const rem = Math.max(0, phaseEndsAt - getCalibratedNow());
      const nextStep = rem <= 0 ? 0 : Math.min(3, Math.ceil(rem / 1000));
      if (nextStep !== countdownStep) countdownStep = nextStep;
    }
    if (phase === 'round' && phaseEndsAt !== null) {
      const rem = Math.max(0, phaseEndsAt - getCalibratedNow());
      const nextProg = clamp(rem / Math.max(1000, roundTotalMs), 0, 1);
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
      const { leftRes: lr, rightRes: rr, leftStrike, rightStrike, koFlag } = plan;
      const clash = lr?.correct && rr?.correct;
      const attack = lr?.correct ? lr : rr?.correct ? rr : null;
      const strike = lr?.correct ? leftStrike : rightStrike;
      const dir = lr?.correct ? 1 : -1;
      const heavy = koFlag || (attack?.streakAfter ?? 0) >= 3;
      const impactSec = clash ? Math.max(leftStrike.time, rightStrike.time) : strike.time;
      if (staticMode) {
        plan.elapsedSec = impactSec;
        plan.hitstopSec = 0;
      } else if (plan.hitstopSec > 0) {
        // 只暂停动作。粒子、震屏和闪白仍由同一个 rAF 推进。
        plan.hitstopSec = Math.max(0, plan.hitstopSec - dtSec);
      } else {
        plan.elapsedSec += dtSec;
        // 低帧率也要准确落在拳脚接触的一帧，尤其是快速上升的升龙拳。
        if (!plan.impactFired) plan.elapsedSec = Math.min(plan.elapsedSec, impactSec);
      }
      const t = plan.elapsedSec;
      const sinceHit = t - impactSec;
      const approach = sinceHit < 0 ? (t / impactSec) ** 2 : 1 - clamp((sinceHit - 0.18) / 0.32, 0, 1);
      const targetX = dir === 1 ? rightHomeX : leftHomeX;
      const midX = (leftHomeX + rightHomeX) * 0.5;
      const hitX = clash ? midX : targetX - dir * scale * 0.12;
      const hitY = groundY - scale * (clash ? (leftStrike.height + rightStrike.height) / 2 : strike.height);
      const leftKo = koFlag && lr?.hpAfter === 0;
      const rightKo = koFlag && rr?.hpAfter === 0;

      // 突进距离由实际拳脚的伸展量反推，宽屏下也能打到人。对拼时两招同时抵达中线。
      if (clash) {
        leftX += Math.max(0, span / 2 - scale * leftStrike.reach) * approach;
        rightX -= Math.max(0, span / 2 - scale * rightStrike.reach) * approach;
        if (!staticMode && sinceHit <= 0) {
          leftAction = leftStrike.action;
          rightAction = rightStrike.action;
          leftActionTime = t * leftStrike.time / impactSec;
          rightActionTime = t * rightStrike.time / impactSec;
        } else {
          leftAction = leftKo ? 'ko' : 'block';
          rightAction = rightKo ? 'ko' : 'block';
          leftActionTime = rightActionTime = sinceHit;
        }
      } else if (attack) {
        const shift = Math.max(0, span - scale * (strike.reach + 0.12)) * approach;
        const victim = dir === 1 ? rr : lr;
        let reaction: StickmanAction = 'idle';
        let reactionTime = Math.max(0, sinceHit);
        if (victim?.timedOut && !koFlag) {
          reaction = 'petrify';
          reactionTime = t;
        } else if (sinceHit >= 0) {
          if (koFlag) reaction = 'ko';
          else if (sinceHit < 0.42) reaction = hitActionFor(dir === 1 ? plan.leftSeed : plan.rightSeed, heavy);
          else {
            reaction = 'stagger';
            reactionTime -= 0.42;
          }
        }
        const flash = !staticMode && !koFlag && sinceHit >= 0 && sinceHit < 0.32 ? 1 : 0;
        if (dir === 1) {
          leftX += shift;
          leftAction = strike.action;
          leftActionTime = t;
          rightAction = reaction;
          rightActionTime = reactionTime;
          rightInstant = reaction !== 'stagger';
          rightFlash = flash;
        } else {
          rightX -= shift;
          rightAction = strike.action;
          rightActionTime = t;
          leftAction = reaction;
          leftActionTime = reactionTime;
          leftInstant = reaction !== 'stagger';
          leftFlash = flash;
        }
      } else {
        leftAction = lr?.timedOut ? 'petrify' : 'stagger';
        rightAction = rr?.timedOut ? 'petrify' : 'stagger';
        leftActionTime = rightActionTime = t;
      }

      if (!plan.impactFired && sinceHit >= 0) {
        plan.impactFired = true;
        hpHit = {
          left: !staticMode && (rr?.damage ?? 0) > 0,
          right: !staticMode && (lr?.damage ?? 0) > 0,
        };
        if (attack && !staticMode && !palette.isEink) {
          if (attack.streakAfter >= 2 && !clash) {
            spawnDashTrail(effects, hitX - dir * scale * 0.24, hitY, scale, dir,
              dir === 1 ? leftColor : rightColor, attack.streakAfter);
          }
          if (clash) {
            spawnBlockSparks(effects, hitX, hitY, scale, palette);
          } else {
            spawnImpactBurst(effects, hitX, hitY, scale, palette, {
              dir, angle: strike.angle, streak: attack.streakAfter, ko: koFlag,
              attacker: dir === 1 ? leftColor : rightColor,
              victim: dir === 1 ? rightColor : leftColor,
            });
          }
          if (koFlag) {
            spawnKnockout(effects, leftKo ? leftX : null, rightKo ? rightX : null,
              groundY - scale * 0.6, scale, palette);
          }
          plan.hitstopSec = koFlag ? 0.14 : clash ? 0.06 : heavy ? 0.11 : 0.07;
        }

        // 静态模式也保留两边伤害和连击数字。
        if (clash) {
          if (lr.damage > 0) spawnFloatingText(effects, rightHomeX, groundY - scale * 1.05, `-${lr.damage}`, palette.red, lr.streakAfter >= 3);
          if (rr.damage > 0) spawnFloatingText(effects, leftHomeX, groundY - scale * 1.05, `-${rr.damage}`, palette.red, rr.streakAfter >= 3);
        } else if (attack) {
          const streak = attack.streakAfter;
          if (streak >= 3) {
            const comboX = dir === 1 ? leftHomeX + span * 0.18 : rightHomeX - span * 0.18;
            spawnFloatingText(effects, comboX, groundY - scale * 1.12, `${streak}连击`, palette.amber, true);
          }
          if (attack.damage > 0) {
            const text = streak >= 2 ? `-${attack.damage} · ${streak}连` : `-${attack.damage}`;
            spawnFloatingText(effects, targetX, groundY - scale * 1.06, text, palette.red, heavy);
          }
        }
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
        triggerPixelShake(effects.pixels, ko ? 5.5 : 3.5);
      }
      if (winnerId && ms >= FINISH_CONFETTI_MS && !fp.confettiFired && !staticMode && !palette.isEink) {
        fp.confettiFired = true;
        spawnConfetti(effects, stageW, stageH, palette, stageH < 140 ? 30 : 44);
        fireWinConfetti();
      }
      if (ms >= FINISH_TOTAL_MS && !finishSettled) {
        finishSettled = true;
      }

      const leftWon = winnerId !== null && winnerId === left.id;
      const rightWon = winnerId !== null && right !== null && winnerId === right.id;
      const winPose = pickWinnerFinishPose();

      if (leftWon || rightWon) {
        const winnerIsLeft = leftWon;
        const strike = fp.strike;
        const loserHomeX = winnerIsLeft ? rightHomeX : leftHomeX;

        if (ms < FINISH_FREEZE_MS) {
          // 分镜 1：终结定格瞬间
          freezeFocusX = loserHomeX - (winnerIsLeft ? 1 : -1) * scale * 0.12;
          const shift = Math.max(0, span - scale * (strike.reach + 0.12));
          if (winnerIsLeft) {
            leftX = leftHomeX + shift;
            leftAction = strike.action;
            leftActionTime = strike.time;
            rightAction = hitActionFor(hashSeed(winnerId), ko);
            rightActionTime = 0.05;
          } else {
            rightX = rightHomeX - shift;
            rightAction = strike.action;
            rightActionTime = strike.time;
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
              palette,
              7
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

    // 动作切入时只扬尘一次。受击后延迟抱头、超时石化和双方都错共用这条路径。
    if (!staticMode && !palette.isEink) {
      if (leftBlend.action !== leftAction && (leftAction === 'stagger' || leftAction === 'petrify')) {
        spawnDust(effects, leftX, groundY, palette);
      }
      if (right && rightBlend.action !== rightAction && (rightAction === 'stagger' || rightAction === 'petrify')) {
        spawnDust(effects, rightX, groundY, palette);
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

  // 决斗擂台挂载即预载胜利 confetti chunk（懒加载，不进首包）
  $effect(() => { preloadConfetti(); });

  // 同步服务端时钟偏移与当前回合总时长（同一 phaseEndsAt 不因对手提前作答而重置进度条总长）
  $effect(() => {
    clockOffsetMs = serverNow - Date.now();
    if (phase === 'round' && phaseEndsAt !== null) {
      const key = `${roundIndex}:${phaseEndsAt}`;
      const rem = Math.max(1000, phaseEndsAt - serverNow);
      if (key !== roundDurationKey) {
        roundDurationKey = key;
        roundTotalMs = rem;
      } else if (rem > roundTotalMs) {
        roundTotalMs = rem;
      }
    }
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
        hpHit = null;
        resetEffects(effects, hashSeed(key));
        const lr = res.results.find((r) => r.playerId === leftId) ?? null;
        const rr = rightId ? res.results.find((r) => r.playerId === rightId) ?? null : null;
        const leftSeed = hashSeed(`${res.questionIndex}:${leftId}`);
        const rightSeed = hashSeed(`${res.questionIndex}:${rightId}`);
        revealPlan = {
          key,
          elapsedSec: 0,
          impactFired: false,
          leftRes: lr,
          rightRes: rr,
          koFlag: res.ko,
          hitstopSec: 0,
          leftSeed,
          rightSeed,
          leftStrike: prepareStrike(lr?.streakAfter ?? 1, leftSeed),
          rightStrike: prepareStrike(rr?.streakAfter ?? 1, rightSeed),
        };
      }
      finishPlan = null;
      stampVisible = false;
      finishSkipped = false;
      finishSettled = false;
    } else if (curPhase === 'finished') {
      hpHit = null;
      roundHp = null;
      const key = `${winId ?? 'draw'}:${isKo}:${rIdx}:${left.hp}:${right?.hp ?? 0}`;
      if (!finishPlan || finishPlan.key !== key) {
        resetEffects(effects, hashSeed(key));
        const immediate = staticMode;
        finishPlan = {
          key,
          elapsedMs: immediate ? FINISH_TOTAL_MS : 0,
          strike: prepareStrike(isKo ? 4 : 1, hashSeed(winId ?? 'draw')),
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
      hpHit = null;
      roundHp = curPhase === 'round' ? { left: left.hp, right: right?.hp ?? 0 } : null;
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
      setPixelFxReducedMotion(effects.pixels, staticMode);
      if (staticMode) {
        resetEffects(effects);
        // 保留静态伤害信息，用当前主题颜色重绘；退出静态模式时不补播打击和终局粒子。
        if (revealPlan) revealPlan.impactFired = false;
        if (phase === 'finished' && finishPlan) {
          finishPlan.elapsedMs = FINISH_TOTAL_MS;
          finishPlan.dustFired = finishPlan.stampShakeFired = finishPlan.confettiFired = true;
          stampVisible = true;
          finishSettled = true;
        }
      }
      drawCurrentFrame(0);
    };

    // 初始化绘制会读取分镜状态，不能让这些读操作反复重建监听器、清空静态飘字。
    untrack(syncEnv);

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
          class:is-hit={hpHit?.left && !staticMode}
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
            class:is-hit={hpHit?.right && !staticMode}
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
    <canvas
      bind:this={confettiCanvasEl}
      class="pk-arena-confetti-canvas"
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

<style>
  @layer components {
    @media (prefers-reduced-motion: no-preference) and (forced-colors: none) {
      .pk-arena-hp-track.is-hit {
        --recoil-x: -2px;
        animation: hp-kick 180ms steps(1, end);
      }

      .is-right .pk-arena-hp-track.is-hit {
        --recoil-x: 2px;
      }

      .is-hit .pk-arena-hp-fill {
        transition: transform 130ms var(--ease-out);
      }

      .is-hit .pk-arena-hp-ghost {
        background: var(--red);
        opacity: 0.55;
        transition: transform 420ms steps(8, end) 240ms;
      }
    }

    @keyframes hp-kick {
      0% { transform: translate(var(--recoil-x), -1px); }
      25% { transform: translate(calc(-1 * var(--recoil-x)), 1px); }
      50% { transform: translateX(var(--recoil-x)); }
      75% { transform: translateY(-1px); }
      100% { transform: none; }
    }
  }
</style>
