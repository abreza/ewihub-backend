import { OFFICE_TYPES, RISK_LEVELS } from './constants';

function courseOption(
  value: unknown,
  options: readonly string[],
): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return options.find((option) => option.toLowerCase() === normalized) ?? null;
}

export function normalizeAssessmentOptions(raw: Record<string, unknown>) {
  return {
    officeType: courseOption(
      raw.officeType ?? raw.Officetype ?? raw.OfficeType ?? raw.officetype,
      OFFICE_TYPES,
    ),
    riskLevel: courseOption(
      raw.riskLevel ?? raw.RiskLevel ?? raw.risklevel,
      RISK_LEVELS,
    ),
  };
}
