import * as cheerio from 'cheerio';
import { normalizeAssessmentOptions } from '../../employee/assessment-options';
import {
  COMPLETED_STATUSES,
  Course,
  IN_PROGRESS_STATUSES,
} from '../../employee/constants';
import { ATTR_ALIASES, BODY_PART_ALIASES } from './constants';
import {
  OrgEditPageData,
  ScrapedEmployee,
  ScrapedTraining,
  TransformedTraining,
} from './types';

const DIAGRAM_PARTS = new Map(
  Object.entries({
    ...BODY_PART_ALIASES,
    'left-eye': 'left-eye',
    'right-eye': 'right-eye',
  }),
);

const DISCOMFORT_AREA_PARTS = new Map([
  ...Object.entries(BODY_PART_ALIASES),
  ['eye', 'eyes'],
  ['left-eye', 'eyes'],
  ['right-eye', 'eyes'],
  ['left-eyes', 'eyes'],
  ['right-eyes', 'eyes'],
  ['left-foot-ankle', 'leftFootOrAnkle'],
  ['right-foot-ankle', 'rightFootOrAnkle'],
]);

export class EwihubScraperParser {
  extractCsrfToken(html: string): string | undefined {
    const $ = cheerio.load(html);
    return $('input[name="_token"]').val() as string | undefined;
  }

  parseOrgEditPage(html: string): OrgEditPageData {
    const $ = cheerio.load(html);

    const csrfToken =
      ($('#form-organization input[name="_token"]').val() as string) || '';
    const name =
      ($('#form-organization input[name="name"]').val() as string) || '';
    const abbreviation =
      ($('#form-organization input[name="abbreviation"]').val() as string) ||
      '';
    const notes =
      ($('#form-organization textarea[name="notes"]').val() as string) || '';
    const active = $('#form-organization input[name="active"]').is(':checked');
    const departmentsEnabled = $(
      '#form-organization input[name="departments_enabled"]',
    ).is(':checked');

    const courses: Record<string, string> = {};
    $(
      '#form-organization input[type="checkbox"][name^="courses"]',
    ).each((_, el) => {
      const $el = $(el);
      if ($el.is(':checked')) {
        courses[$el.attr('name')!] = $el.val() as string;
      }
    });

    const users: OrgEditPageData['users'] = [];
    $('#tbl-users tbody tr').each((_, row) => {
      const $row = $(row);
      const status = $row.attr('data-status') || 'db';
      const id = $row.attr('data-id') || '';
      const userName =
        $row.find('td[data-name="name"]').text().trim() ||
        ($row.find('td').eq(0).text().trim());
      const email =
        $row.find('td[data-name="email"]').text().trim() ||
        ($row.find('td').eq(1).text().trim());
      const password =
        $row.find('td[data-name="password"]').text().trim() || '****';

      if (email) {
        users.push({ status, id, name: userName, email, password });
      }
    });

    return {
      csrfToken,
      name,
      abbreviation,
      notes,
      active,
      departmentsEnabled,
      courses,
      users,
    };
  }

  parseEmployeeLinks(html: string): string[] {
    const $ = cheerio.load(html);
    const links: string[] = [];
    $('#tblReport tbody tr a.employee-link').each((_, el) => {
      const href = $(el).attr('href');
      if (href) {
        links.push(href.startsWith('http') ? href : `https://ewihub.com${href}`);
      }
    });
    return links;
  }

  hasEmployeeDirectory(html: string): boolean {
    return cheerio.load(html)('#tblReport').length > 0;
  }

  parseEmployeeProfile(html: string, profileUrl: string): ScrapedEmployee {
    const $ = cheerio.load(html);

    const name = $('.widget-user-username').text().trim() || 'Unknown';
    const email = $('.widget-user-desc').text().trim() || 'Unknown';
    const trainings: ScrapedTraining[] = [];
    const bodyDiagram = this.parseBodyDiagram($, $.root());

    $('.timeline-item').each((_, item) => {
      const card = $(item);
      const courseName = card.find('.timeline-header a').text().trim();
      if (!courseName) return;

      const status = card.find('.ribbon').text().trim() || 'Unknown';
      const attributes: Record<string, string> = {};

      card.find('.timeline-body table tr').each((__, row) => {
        const rawKey = $(row).find('th').text().trim().replace(/:$/, '');
        let val = $(row)
          .find('td')
          .html()
          ?.replace(/<br\s*\/?>/gi, ', ')
          .replace(/<\/?[^>]+(>|$)/g, '')
          .replace(/\s\s+/g, ' ')
          .trim();
        if (val?.endsWith(',')) val = val.slice(0, -1);

        if (rawKey && val) {
          const key = this.normaliseAttrKey(rawKey);
          attributes[key] = val;
        }
      });

      const entry: ScrapedTraining = { course: courseName, status, attributes };
      if (this.isAssessmentResult(entry)) {
        entry.bodyDiagram = this.parseBodyDiagram($, card);
      }
      trainings.push(entry);
    });

    // A page-level diagram cannot be attributed to a specific past attempt.
    const assessments = trainings.filter((entry) =>
      this.isAssessmentResult(entry),
    );
    if (assessments.length === 1 && !assessments[0].bodyDiagram) {
      assessments[0].bodyDiagram = bodyDiagram;
    }

    return { name, email, trainings, bodyDiagram, profileUrl };
  }

  transformScrapedTraining(st: ScrapedTraining): TransformedTraining {
    const a = st.attributes;
    const status = this.mapStatus(st.status);

    const result: TransformedTraining = {
      course: st.course,
      status,
      startedDate: this.attr(a, 'startedOn') || null,
      completedDate: this.attr(a, 'completedOn') || null,
      courseData: null,
    };

    if (this.isAssessmentResult(st)) {
      result.courseData = this.buildSelfAssessmentData(a, st.bodyDiagram);
    }

    return result;
  }

  private isAssessmentResult(training: ScrapedTraining): boolean {
    const status = this.mapStatus(training.status);
    return (
      training.course === Course.SelfAssessment &&
      (COMPLETED_STATUSES.includes(status) ||
        (!IN_PROGRESS_STATUSES.includes(status) &&
          Boolean(this.attr(training.attributes, 'result', 'discomfortAreas'))))
    );
  }

  private parseBodyDiagram(
    $: cheerio.CheerioAPI,
    scope: ReturnType<cheerio.CheerioAPI>,
  ): Record<string, number> | null {
    const paths = new Map<string, number>();
    scope.find('path.body-part, path.eyes').each((_, el) => {
      const classes = ($(el).attr('class') ?? '').split(/\s+/);
      const side = classes.find(
        (name) => name === 'left-eye' || name === 'right-eye',
      );
      const token = side ?? classes.find((name) => DIAGRAM_PARTS.has(name));
      const severity = classes.find((name) => /^spectrum-\d+$/.test(name));
      if (!token || !severity) return;

      const part = DIAGRAM_PARTS.get(token);
      const score = Number(severity.slice('spectrum-'.length));
      paths.set(part, Math.max(paths.get(part) ?? 0, score));
    });

    const labels = new Map<string, number>();
    scope.find('.body-part-text').each((_, el) => {
      const classes = ($(el).attr('class') ?? '').split(/\s+/);
      const partClass = classes.find(
        (name) =>
          name.endsWith('-text') && DIAGRAM_PARTS.has(name.slice(0, -5)),
      );
      const text = $(el).text().trim();
      if (!partClass || !/^\d+$/.test(text)) return;

      const part = DIAGRAM_PARTS.get(partClass.slice(0, -5));
      labels.set(part, Math.max(labels.get(part) ?? 0, Number(text)));
    });

    const parts = new Map([...paths, ...labels]);
    const leftEye = parts.get('left-eye');
    const rightEye = parts.get('right-eye');
    if (leftEye !== undefined || rightEye !== undefined) {
      parts.set(
        'eyes',
        labels.get('eyes') ?? Math.max(leftEye ?? 0, rightEye ?? 0),
      );
      parts.delete('left-eye');
      parts.delete('right-eye');
    }

    return parts.size ? Object.fromEntries(parts) : null;
  }

  private buildSelfAssessmentData(
    a: Record<string, string>,
    bodyDiagramRaw: Record<string, number> | null | undefined,
  ): Record<string, any> {
    const demographic = this.parseDemographic(a);
    const discomforts = this.parseDiscomforts(a);
    const actions = this.parseActions(a);
    const equipment = this.parseEquipment(a);
    const issues = this.parseIssues(a);
    const result = this.attr(a, 'result') || null;

    const writtenRatings = new Map<string, number>();
    for (const { area, severity } of discomforts) {
      const key = area
        .toLowerCase()
        .normalize('NFKC')
        .replace(/[\s/-]+/g, '-');
      const part = DISCOMFORT_AREA_PARTS.get(key);
      if (part && severity !== null) {
        writtenRatings.set(
          part,
          Math.max(writtenRatings.get(part) ?? 0, severity),
        );
      }
    }
    // The written ratings belong to this specific attempt and list its affected parts.
    const ratings = writtenRatings.size
      ? Array.from(writtenRatings)
      : bodyDiagramRaw && Object.entries(bodyDiagramRaw);
    const bodyPartsDiscomfort = ratings
      ?.filter(([, severity]) => severity > 0)
      .map(([bodyPart, severity]) => ({ bodyPart, severity }));

    return {
      ...normalizeAssessmentOptions(a),
      demographic:
        demographic && Object.keys(demographic).length > 0 ? demographic : null,
      discomforts,
      actions,
      equipment,
      issues,
      result,
      bodyPartsDiscomfort,
    };
  }

  private parseDemographic(
    a: Record<string, string>,
  ): Record<string, any> | null {
    const demo: Record<string, any> = {};

    const age = this.attr(a, 'age');
    if (age) demo.age = age;

    const heightRaw = this.attr(a, 'height');
    if (heightRaw) {
      demo.heightRaw = heightRaw;
      demo.heightInches = this.parseHeight(heightRaw);
    }

    const hand = this.attr(a, 'dominantHand');
    if (hand) demo.handedness = /left/i.test(hand) ? 'left' : 'right';

    const bifocals = this.attr(a, 'bifocals');
    if (bifocals != null) demo.wearsBifocals = this.toBool(bifocals);

    const visualIssue = this.attr(a, 'visualIssue');
    if (visualIssue != null) demo.visualIssue = visualIssue;

    const computerTime = this.attr(a, 'computerTime');
    if (computerTime != null) demo.computerTime = computerTime;

    const dualMon = this.attr(a, 'dualMonitor');
    if (dualMon != null) demo.dualMonitors = this.toBool(dualMon);

    const laptop = this.attr(a, 'laptop');
    if (laptop != null) demo.usesLaptop = this.toBool(laptop);

    const sitToStand = this.attr(a, 'sitToStand');
    if (sitToStand != null) demo.sitToStand = sitToStand;

    const compositeRaw = this.attr(a, 'demographic');
    if (compositeRaw) {
      const parsed = this.parseDemographicString(compositeRaw);
      for (const [k, v] of Object.entries(parsed)) {
        if (demo[k] === undefined) demo[k] = v;
      }
    }

    if (demo.dualMonitors === undefined) demo.dualMonitors = false;
    if (demo.usesLaptop === undefined) demo.usesLaptop = false;
    if (demo.wearsBifocals === undefined) demo.wearsBifocals = false;

    return Object.keys(demo).length > 3 ? demo : null;
  }

  private parseDemographicString(raw: string): Record<string, any> {
    if (!raw || raw === '-') return {};
    const demo: Record<string, any> = {};
    const parts = raw
      .split(/\s*,\s*/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const part of parts) {
      const ageMatch = part.match(/^Age:\s*(.+)/i);
      if (ageMatch) {
        demo.age = ageMatch[1].trim();
        continue;
      }

      const heightMatch = part.match(/^Height:\s*(.+)/i);
      if (heightMatch) {
        demo.heightRaw = heightMatch[1].trim();
        demo.heightInches = this.parseHeight(heightMatch[1].trim());
        continue;
      }

      if (/left.?handed/i.test(part)) {
        demo.handedness = 'left';
        continue;
      }
      if (/right.?handed/i.test(part)) {
        demo.handedness = 'right';
        continue;
      }
      if (/has dual monitors/i.test(part)) {
        demo.dualMonitors = true;
        continue;
      }
      if (/uses laptop/i.test(part)) {
        demo.usesLaptop = true;
        continue;
      }
      if (/wears bifocals/i.test(part)) {
        demo.wearsBifocals = true;
        continue;
      }
      if (/chair height is adjustable/i.test(part)) {
        demo.chairAdjustable = true;
        continue;
      }
      if (/chair height is not adjustable/i.test(part)) {
        demo.chairAdjustable = false;
        continue;
      }

      const sitStandMatch = part.match(/sit to stand desk:\s*(.+)/i);
      if (sitStandMatch) {
        demo.sitToStand = sitStandMatch[1].trim();
        continue;
      }

      const compTimeMatch = part.match(/computer time:\s*(.+)/i);
      if (compTimeMatch) {
        demo.computerTime = compTimeMatch[1].trim();
        continue;
      }
    }

    return demo;
  }

  private parseDiscomforts(
    a: Record<string, string>,
  ): { area: string; severity: number | null }[] {
    const areas: { area: string; severity: number | null }[] = [];
    const seen = new Set<string>();

    const areasRaw = this.attr(a, 'discomfortAreas');
    if (areasRaw) {
      for (const entry of this.splitList(areasRaw)) {
        const m = entry.match(/^(.+?):\s*(\d+)$/);
        const area = m ? m[1].trim() : entry;
        const severity = m ? parseInt(m[2], 10) : null;
        if (!seen.has(area.toLowerCase())) {
          seen.add(area.toLowerCase());
          areas.push({ area, severity });
        }
      }
    }

    const discomfortRaw = this.attr(a, 'discomfort');
    if (discomfortRaw && !seen.has(discomfortRaw.toLowerCase())) {
      areas.push({ area: discomfortRaw, severity: null });
    }

    return areas;
  }

  private parseEquipment(a: Record<string, string>): string[] {
    return this.splitList(this.attr(a, 'equipmentNeeded') || '');
  }

  private parseActions(a: Record<string, string>): string[] {
    return this.splitList(this.attr(a, 'actionNeeded') || '');
  }

  private parseIssues(a: Record<string, string>): Record<string, any> {
    const adjustmentResult = this.attr(a, 'adjustmentResult');
    const result = this.attr(a, 'result');

    const parsed: Record<string, any> = {
      recommendations: [],
      actionItems: [],
      suggestions: [],
      result: result || null,
      raw: adjustmentResult || null,
      other: [],
    };

    const raw = adjustmentResult || '';
    if (!raw || raw === '-' || /^no issues$/i.test(raw.trim())) return parsed;

    const equipMatch = raw.match(
      /Recommend Equipment:\s*([^A-Z]*?)(?=Action Items:|Suggestions:|$)/i,
    );
    if (equipMatch) parsed.recommendations = this.splitList(equipMatch[1]);

    const actionMatch = raw.match(
      /Action Items:\s*(.+?)(?=Recommend Equipment:|Suggestions:|$)/i,
    );
    if (actionMatch) parsed.actionItems = this.splitList(actionMatch[1]);

    const suggestMatch = raw.match(/Suggestions:\s*(.+)/i);
    if (suggestMatch) parsed.suggestions = [suggestMatch[1].trim()];

    if (
      parsed.recommendations.length === 0 &&
      parsed.actionItems.length === 0 &&
      parsed.suggestions.length === 0
    ) {
      parsed.other = this.splitList(raw);
    }

    return parsed;
  }

  private normaliseAttrKey(raw: string): string {
    const lower = raw
      .toLowerCase()
      .replace(/[_\-]+/g, ' ')
      .trim();
    return ATTR_ALIASES[lower] || lower;
  }

  private attr(
    attributes: Record<string, string>,
    ...keys: string[]
  ): string | null {
    for (const k of keys) {
      if (
        attributes[k] != null &&
        attributes[k] !== '' &&
        attributes[k] !== '-'
      ) {
        return attributes[k];
      }
    }
    return null;
  }

  private mapStatus(raw: string): string {
    const statusMap: Record<string, string> = {
      pass: 'pass',
      action: 'action',
      assessment: 'assessment',
      completed: 'completed',
      finished: 'finished',
      started: 'started',
      pending: 'pending',
    };
    return statusMap[raw.toLowerCase()] || raw.toLowerCase();
  }

  private toBool(val: any): boolean {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      return ['true', 'yes', '1', 'on'].includes(val.trim().toLowerCase());
    }
    return !!val;
  }

  private parseHeight(raw: string): number | null {
    if (!raw) return null;
    const m = raw.match(/(\d+)'\s*-?\s*(\d+(?:\.\d+)?)/);
    if (!m) return null;
    return parseInt(m[1], 10) * 12 + parseFloat(m[2]);
  }

  private splitList(raw: string): string[] {
    if (!raw || raw === '-') return [];
    return raw
      .split(/\s*,\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
}
