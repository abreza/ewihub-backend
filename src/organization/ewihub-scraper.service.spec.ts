import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { Course } from '../employee/constants';
import { EwihubScraperService } from './ewihub-scraper.service';
import { HttpSession } from './ewihub-scraper/http-session';
import { EwihubScraperParser } from './ewihub-scraper/parser';
import { TransformedTraining } from './ewihub-scraper/types';

jest.mock('./schemas/organization.schema', () => ({
  Organization: class Organization {},
}));

const profileUrl = 'https://ewihub.com/employees/example';

function assessment(
  status: string,
  date: string,
  ratings = '',
  chart = '',
  extraRows = '',
): string {
  const dateLabel = status === 'Pending' ? 'Started' : 'Completed';
  return `<article class="timeline-item">
    <h2 class="timeline-header"><a>Self Assessment</a></h2>
    <div class="ribbon">${status}</div>
    <div class="timeline-body"><table>
      <tr><th>${dateLabel}</th><td>${date}</td></tr>
      <tr><th>Discomforts</th><td>${ratings}</td></tr>
      ${extraRows}
    </table>${chart}</div>
  </article>`;
}

function profile(cards: string, chart = ''): string {
  return `<span class="widget-user-username">Example Person</span>
    <span class="widget-user-desc">person@example.test</span>${cards}${chart}`;
}

describe('legacy assessment imports', () => {
  const parser = new EwihubScraperParser();
  const current = assessment(
    'Assessment',
    '2026 December 2',
    'Eyes: 7<br>Right-Wrist: 4',
  );
  const older = assessment(
    'Pass',
    '2026 November 20',
    'Eyes: 2<br>Lower-Back: 3',
  );
  const pending = assessment('Pending', '2026 December 8');
  const pageChart = `<svg>
    <text class="eyes-text body-part-text">2</text>
    <text class="lower-back-text body-part-text">3</text>
  </svg>`;

  function employeeWith(
    trainings: (TransformedTraining & { _id: string })[] = [],
  ) {
    return { trainings, save: jest.fn() };
  }

  async function importProfile(html: string, employee = employeeWith()) {
    jest
      .spyOn(HttpSession.prototype, 'fetch')
      .mockImplementation(async (url) => {
        if (url.endsWith('/login')) {
          return new Response(
            '<form><input name="_token" value="example"></form>',
          );
        }
        if (url.includes('?length=')) {
          return new Response(`<table id="tblReport">
          <tr><td><a class="employee-link" href="${profileUrl}">Example</a></td></tr>
        </table>`);
        }
        return new Response(url === profileUrl ? html : '');
      });
    const employeeModel = {
      findOne: jest.fn().mockReturnValue({ exec: async () => employee }),
    };
    const service = new EwihubScraperService(
      new ConfigService(),
      employeeModel as never,
      null,
    );
    const result = await service.scrapeAndSyncWithCredentials(
      new Types.ObjectId().toHexString(),
      'legacy@example.test',
      'example',
    );
    expect(result).toMatchObject({ updated: 1, errors: [] });
    return employee.trainings;
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const reportDate = '2026 December 22';

  it.each([
    ['Office Type', 'Risk Level'],
    ['Officetype', 'RiskLevel'],
  ])('imports %s and %s alongside the assessment result', (office, risk) => {
    const result = 'Assessment/Coaching Recommended';
    const rows = `<tr><th>Result</th><td>${result}</td></tr>
      <tr><th>${office}:</th><td> home </td></tr>
      <tr><th>${risk}:</th><td>HIGH</td></tr>`;
    const card = assessment('Assessment', reportDate, '', '', rows);
    const parsed = parser.parseEmployeeProfile(profile(card), profileUrl);
    const attempt = parser.transformScrapedTraining(parsed.trainings[0]);
    expect(attempt.courseData).toMatchObject({
      result,
      officeType: 'Home',
      riskLevel: 'High',
    });
  });

  it.each([
    ['12/22/2026', reportDate, 'company', '%RiskLevel%', 'Company', 'High'],
    ['12/22/2026', reportDate, '', 'low', 'Home', 'Low'],
    ['12/22/2026', '2026 December 23', '-', 'Unknown', null, null],
    [null, '', '', '', null, null],
  ])(
    'only fills missing options on a known reimport (%s to %s, office %s, risk %s)',
    async (completedDate, incoming, office, risk, officeType, riskLevel) => {
      const employee = employeeWith([
        {
          _id: 'existing-assessment',
          course: Course.SelfAssessment,
          status: 'assessment',
          startedDate: null,
          completedDate,
          courseData: { officeType: 'Home', riskLevel: 'High' },
        },
      ]);
      const rows = `<tr><th>Office Type</th><td>${office}</td></tr>
        <tr><th>Risk Level</th><td>${risk}</td></tr>`;
      const card = assessment('Assessment', incoming, 'Eyes: 7', '', rows);
      const [attempt] = await importProfile(profile(card), employee);
      expect(attempt.courseData).toMatchObject({ officeType, riskLevel });
    },
  );

  it('does not carry office or risk across different starts on the same completion day', async () => {
    const employee = employeeWith([
      {
        _id: 'earlier-attempt',
        course: Course.SelfAssessment,
        status: 'assessment',
        startedDate: '12/21/2026',
        completedDate: '12/22/2026',
        courseData: { officeType: 'Home', riskLevel: 'High' },
      },
    ]);
    const rows = `<tr><th>Started</th><td>${reportDate}</td></tr>`;
    const card = assessment('Assessment', reportDate, '', '', rows);
    const [attempt] = await importProfile(profile(card), employee);
    expect(attempt.courseData).toMatchObject({
      officeType: null,
      riskLevel: null,
    });
  });

  it('uses each attempt’s written ratings and ignores an unrelated page-level chart', () => {
    const { trainings } = parser.parseEmployeeProfile(
      profile(current + older, pageChart),
      profileUrl,
    );
    expect(
      trainings.map(
        (attempt) =>
          parser.transformScrapedTraining(attempt).courseData
            ?.bodyPartsDiscomfort,
      ),
    ).toEqual([
      [
        { bodyPart: 'eyes', severity: 7 },
        { bodyPart: 'rightWrist', severity: 4 },
      ],
      [
        { bodyPart: 'eyes', severity: 2 },
        { bodyPart: 'lowerBack', severity: 3 },
      ],
    ]);
  });

  it('merges chart labels with paths for a single assessment and preserves explicit zeros', () => {
    const chart = `<svg>
      <text class="body-part-text right-shoulder-text">0</text>
      <text class="body-part-text extra right-wrist-text">3</text>
      <path class="body-part spectrum-7 right-wrist"></path>
      <path class="body-part spectrum-5 left-eye eyes"></path>
      <path class="right-eye eyes body-part spectrum-8"></path>
      <path class="body-part right-shoulder spectrum-8"></path>
      <path class="spectrum-4 upper-back body-part"></path>
    </svg>`;
    const { trainings } = parser.parseEmployeeProfile(
      profile(assessment('Assessment', '2026 December 2'), chart),
      profileUrl,
    );
    expect(
      parser.transformScrapedTraining(trainings[0]).courseData
        ?.bodyPartsDiscomfort,
    ).toEqual(
      expect.arrayContaining([
        { bodyPart: 'eyes', severity: 8 },
        { bodyPart: 'rightWrist', severity: 3 },
        { bodyPart: 'upperBack', severity: 4 },
      ]),
    );
    expect(
      parser.transformScrapedTraining(trainings[0]).courseData
        ?.bodyPartsDiscomfort,
    ).toHaveLength(3);
  });

  it.each([
    ['newest first', current + pending + older],
    ['oldest first', older + pending + current],
  ])(
    'updates the same training with the newest completed assessment with %s',
    async (_order, cards) => {
      const employee = employeeWith([
        {
          _id: 'existing-assessment',
          course: Course.SelfAssessment,
          status: 'pass',
          startedDate: '2026 November 18',
          completedDate: '2026 November 20',
          courseData: {
            bodyPartsDiscomfort: [{ bodyPart: 'eyes', severity: 2 }],
          },
        },
      ]);
      const expected = [
        {
          _id: 'existing-assessment',
          course: Course.SelfAssessment,
          status: 'assessment',
          startedDate: null,
          completedDate: '2026 December 2',
          courseData: expect.objectContaining({
            bodyPartsDiscomfort: [
              { bodyPart: 'eyes', severity: 7 },
              { bodyPart: 'rightWrist', severity: 4 },
            ],
          }),
        },
      ];
      expect(await importProfile(profile(cards, pageChart), employee)).toEqual(
        expected,
      );
      expect(await importProfile(profile(cards, pageChart), employee)).toEqual(
        expected,
      );
    },
  );

  it('leaves both historical and newer direct LMS attempts intact', async () => {
    const direct = [
      {
        _id: 'earlier-assessment',
        course: Course.SelfAssessment,
        status: 'pass',
        startedDate: '2026-11-18',
        completedDate: '2026-11-20',
        courseData: {
          bodyPartsDiscomfort: [{ bodyPart: 'eyes', severity: 1 }],
        },
      },
      {
        _id: 'direct-assessment',
        course: Course.SelfAssessment,
        status: 'assessment',
        startedDate: '12/9/2026',
        completedDate: '12/10/2026',
        courseData: {
          bodyPartsDiscomfort: [{ bodyPart: 'eyes', severity: 9 }],
        },
      },
    ];
    const employee = employeeWith(structuredClone(direct));
    expect(await importProfile(profile(older + current), employee)).toEqual(
      direct,
    );
  });

  it('preserves a known rating if a reimport cannot attribute the page diagram', async () => {
    const bodyPartsDiscomfort = [{ bodyPart: 'eyes', severity: 7 }];
    const employee = employeeWith([
      {
        _id: 'existing-assessment',
        course: Course.SelfAssessment,
        status: 'assessment',
        startedDate: null,
        completedDate: '2026 December 2',
        courseData: { bodyPartsDiscomfort },
      },
    ]);
    const incomplete = assessment('Assessment', '2026 December 2');
    const unknown = assessment('Unknown', '2026 December 15');
    const attempts = await importProfile(
      profile(unknown + incomplete + older, pageChart),
      employee,
    );
    expect(attempts[0]).toMatchObject({
      _id: 'existing-assessment',
      status: 'assessment',
      completedDate: '2026 December 2',
      courseData: { bodyPartsDiscomfort },
    });
  });
});
