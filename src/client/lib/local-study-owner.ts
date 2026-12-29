/** Old, unscoped keys cannot tell us who created their contents. Leave them untouched. */
export function localStudyKey(base: string, ownerId: number): string {
  return base + ':owner:' + ownerId;
}
export const SIGNED_OUT_KEY = 'exam_hub_v3_signed_out';
