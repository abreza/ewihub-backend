import { TransformedTraining } from './types';

export function parseTrainingDate(raw: string | null): number | null {
  const value = raw?.trim();
  if (!value) return null;

  // Legacy and direct LMS dates both represent calendar days.
  const localDate = /^\d{4} [a-z]+ \d{1,2}$|^\d{1,2}\/\d{1,2}\/\d{4}$/i;
  const isoDate = /^\d{4}-\d{2}-\d{2}(?:T.+)?$/;
  const date = localDate.test(value)
    ? Date.parse(`${value} UTC`)
    : isoDate.test(value)
      ? Date.parse(value)
      : NaN;
  return Number.isFinite(date) ? date : null;
}

export function trainingDate(
  training: Pick<TransformedTraining, 'completedDate' | 'startedDate'>,
): number {
  return (
    parseTrainingDate(training.completedDate) ??
    parseTrainingDate(training.startedDate) ??
    Number.NEGATIVE_INFINITY
  );
}
