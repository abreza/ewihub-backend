import { TransformedTraining } from './types';

export function trainingDate(
  training: Pick<TransformedTraining, 'completedDate' | 'startedDate'>,
): number {
  for (const raw of [training.completedDate, training.startedDate]) {
    const value = raw?.trim();
    if (!value) continue;

    // Legacy and direct LMS dates both represent calendar days.
    const localDate = /^\d{4} [a-z]+ \d{1,2}$|^\d{1,2}\/\d{1,2}\/\d{4}$/i;
    const isoDate = /^\d{4}-\d{2}-\d{2}(?:T.+)?$/;
    const date = localDate.test(value)
      ? Date.parse(`${value} UTC`)
      : isoDate.test(value)
        ? Date.parse(value)
        : NaN;
    if (Number.isFinite(date)) return date;
  }
  return Number.NEGATIVE_INFINITY;
}
