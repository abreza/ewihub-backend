function splitLines(value: string | string[]): string[] {
  const entries = Array.isArray(value) ? value : [value];
  return entries
    .flatMap((entry) => String(entry ?? '').split(/<br\s*\/?>|[\r\n]+/i))
    .map((line) => line.trim())
    .filter(Boolean);
}

// QuizDetail can be used as the result when the course omits QuizResult.
export function assessmentResult(data?: Record<string, any> | null): string | null {
  const result = data?.result ?? data?.issues?.result;
  return typeof result === 'string' ? splitLines(result).join(' ') || null : null;
}

// Stored items can contain commas, e.g. "Chair, adjustable". Only the
// incoming LMS string parser treats punctuation as list separators.
function normalizeFields(data: Record<string, unknown>, keys: string[]) {
  if (typeof data.result === 'string') data.result = assessmentResult(data);
  for (const key of keys) {
    const value = data[key];
    if (Array.isArray(value) || typeof value === 'string') {
      data[key] = splitLines(value);
    }
  }
}

export function normalizeAssessmentLists<T extends Record<string, any>>(data: T): T {
  if (!data) return data;
  const normalized = { ...data };
  normalizeFields(normalized, ['actions', 'equipment']);
  if (!data.issues) return normalized;

  const issues = { ...data.issues };
  normalizeFields(issues, ['recommendations', 'actionItems', 'suggestions', 'other']);
  if (typeof issues.raw === 'string') {
    issues.raw = splitLines(issues.raw).join('\n');
  }
  return { ...normalized, issues };
}
