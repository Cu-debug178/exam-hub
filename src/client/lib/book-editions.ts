import type { StudyMode } from '../../shared/types';

export type BookPlateId =
  | 'cloud'
  | 'coa'
  | 'javaee'
  | 'maogai'
  | 'sqt'
  | 'arch'
  | 'prism'
  | 'fan';

export interface BookEdition {
  cloth: string;
  ink: string;
  foil: string;
  spot: string;
  plate: BookPlateId;
}

export interface SubjectResumeAnchor {
  examId: string;
  mode: StudyMode;
  qid: string | null;
}

export interface SpineDimensions {
  widthPx: number;
  heightPx: number;
}

const KNOWN_EDITIONS: Readonly<Record<string, BookEdition>> = {
  cloud: {
    cloth: '#153d43',
    ink: '#fff2cf',
    foil: '#e7c185',
    spot: '#ff8750',
    plate: 'cloud',
  },
  coa: {
    cloth: '#ede4ce',
    ink: '#162e40',
    foil: '#254664',
    spot: '#cb492b',
    plate: 'coa',
  },
  javaee: {
    cloth: '#314464',
    ink: '#ffefd6',
    foil: '#b6dbea',
    spot: '#f2b85a',
    plate: 'javaee',
  },
  maogai: {
    cloth: '#763432',
    ink: '#fff1ce',
    foil: '#f1cb8d',
    spot: '#ffb355',
    plate: 'maogai',
  },
  sqt: {
    cloth: '#c65830',
    ink: '#fff5da',
    foil: '#ffe1ab',
    spot: '#332d26',
    plate: 'sqt',
  },
};

// Museum-grade archival clothbound fallbacks for key-activated or newly added subjects.
const FALLBACK_EDITIONS: readonly BookEdition[] = [
  {
    cloth: '#223c33',
    ink: '#f8eed5',
    foil: '#d9c496',
    spot: '#d97a4a',
    plate: 'arch',
  },
  {
    cloth: '#493852',
    ink: '#f9eed9',
    foil: '#e3c5a8',
    spot: '#e28f5b',
    plate: 'prism',
  },
  {
    cloth: '#3d342b',
    ink: '#faf0d8',
    foil: '#dfc08d',
    spot: '#c9683e',
    plate: 'fan',
  },
];

function fnv1a32(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Resolves the deep clothbound edition & woodcut plate for a subject ID.
 * Known core subjects use exact codex cloth editions; any future or key-activated
 * subject deterministically hashes onto 3 archival fallback editions so its binding
 * stays stable regardless of shelf sort order.
 */
export function getBookEdition(subjectId: string, index = 0): BookEdition {
  const normalized = subjectId.trim().toLowerCase();
  const known = KNOWN_EDITIONS[normalized];
  if (known) return known;

  if (!normalized) {
    const safeIdx = Number.isFinite(index) ? Math.abs(Math.trunc(index)) : 0;
    return FALLBACK_EDITIONS[safeIdx % FALLBACK_EDITIONS.length];
  }

  return FALLBACK_EDITIONS[fnv1a32(normalized) % FALLBACK_EDITIONS.length];
}

export function editionStyleVars(edition: BookEdition): string {
  return `--cloth:${edition.cloth};--ink:${edition.ink};--foil:${edition.foil};--spot:${edition.spot}`;
}

/**
 * Computes organic standing-spine thickness and height from question count so thicker
 * banks read physically heavier on the library shelf while staying >= 54px touchable.
 */
export function computeSpineDimensions(totalQuestions: number, index: number): SpineDimensions {
  const safeTotal = Number.isFinite(totalQuestions) && totalQuestions > 0 ? totalQuestions : 0;
  // Normalize 0..700 questions onto [0, 1] with a gentle square-root curve.
  const weight = Math.min(1, Math.sqrt(safeTotal / 680));
  const widthPx = Math.round(56 + weight * 22);
  // Subtle height rhythm across neighboring volumes so the skyline reads like bound editions.
  const rhythm = [0, 10, -6, 14, -2][Math.abs(Math.trunc(index)) % 5];
  const heightPx = Math.round(238 + weight * 22 + rhythm);
  return { widthPx, heightPx };
}
