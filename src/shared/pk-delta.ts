import type { PkLobbyDelta, PkLobbyEntry, PkLobbyStatus, PkRaceDelta, PkRoomStatePayload } from './types';

/** 返回原对象表示重复帧，null 表示缺少基线或中间帧，必须重新取个人快照。 */
export function mergeRaceDelta(state: PkRoomStatePayload | null, delta: PkRaceDelta): PkRoomStatePayload | null {
  if (!state || state.mode !== 'race' || state.status !== 'playing' ||
      state.startedAt !== delta.startedAt || state.seq === undefined || !Number.isSafeInteger(delta.seq)) return null;
  if (delta.seq <= state.seq) return state;
  const { answered, correct, score, totalTimeMs, myAnswer } = delta;
  const from = state.players.findIndex((p) => p.id === delta.playerId);
  if (delta.seq !== state.seq + 1 || from < 0 || !Number.isInteger(delta.rank) ||
      delta.rank < 1 || delta.rank > state.players.length ||
      answered !== state.players[from].answered + 1 || answered > state.questionCount ||
      (delta.playerId === state.youId) !== Boolean(myAnswer)) return null;
  if (myAnswer && (!Number.isInteger(myAnswer.questionIndex) || myAnswer.questionIndex < 0 ||
      myAnswer.questionIndex >= state.questionCount || state.myAnswers.some((a) => a.questionIndex === myAnswer.questionIndex))) {
    return null;
  }

  // 其余玩家的相对次序不变。直接采用服务端名次，重连后的榜单也无需猜测入座顺序。
  const players = state.players.slice();
  const [player] = players.splice(from, 1);
  players.splice(delta.rank - 1, 0, { ...player, answered, correct, score, totalTimeMs });
  const myAnswers = myAnswer
    ? [...state.myAnswers, myAnswer].sort((a, b) => a.questionIndex - b.questionIndex)
    : state.myAnswers;
  return { ...state, seq: delta.seq, players, myAnswers };
}

const statusOrder: Record<PkLobbyStatus, number> = { waiting: 0, idle: 1, playing: 2 };

export function compareLobbyEntries(a: PkLobbyEntry, b: PkLobbyEntry): number {
  return statusOrder[a.status] - statusOrder[b.status] || a.name.localeCompare(b.name, 'zh-CN') ||
    (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0);
}

export function mergeLobbyDelta(entries: PkLobbyEntry[], delta: PkLobbyDelta): PkLobbyEntry[] {
  const id = delta.op === 'leave' ? delta.playerId : delta.entry.playerId;
  const next = entries.filter((e) => e.playerId !== id);
  if (delta.op !== 'leave') {
    const at = next.findIndex((e) => compareLobbyEntries(delta.entry, e) < 0);
    next.splice(at < 0 ? next.length : at, 0, delta.entry);
  }
  return next;
}
