import { describe, expect, it, jest } from '@jest/globals';
import type { Model } from 'mongoose';
import type { OrganizationService } from '../organization/organization.service';
import { model, Types } from 'mongoose';
import { EmployeeLmsService } from './employee-lms.service';
import { EmployeeReportingService } from './employee-reporting.service';
import { EmployeeService } from './employee.service';
import {
  Employee,
  EmployeeDocument,
  EmployeeSchema,
} from './schemas/employee.schema';
import { normalizeAssessmentLists } from './assessment-lists';
import { Course } from './constants';

jest.mock('../organization/organization.service', () => ({
  OrganizationService: class {},
}));

const EmployeeModel = model(Employee.name, EmployeeSchema);

describe('LMS self assessment', () => {
  function storeFor(employee: InstanceType<typeof EmployeeModel>) {
    return {
      findOne: () => ({ exec: async () => employee }),
      findById: () => ({ exec: async () => employee }),
      find: () => ({ exec: async () => [employee] }),
      aggregate: () => ({
        exec: async () => {
          const { _id, trainings } = employee.toObject();
          return [{ _id, reportTraining: trainings[trainings.length - 1] }];
        },
      }),
      countDocuments: () => ({ exec: async () => 1 }),
    } as unknown as Model<EmployeeDocument>;
  }

  async function receive(data: Record<string, unknown>) {
    const employee = new EmployeeModel({
      email: 'test@example.test',
      name: 'Test',
      organization: new Types.ObjectId(),
      trainings: [{ course: Course.SelfAssessment, status: 'started' }],
    });
    employee.save = async () => {
      await employee.validate();
      return employee;
    };
    const employeeStore = storeFor(employee);
    const service = new EmployeeLmsService(employeeStore, {
      findByApiKey: async () => ({
        _id: employee.organization,
        abbreviation: 'TEST',
        courses: [],
      }),
    } as unknown as OrganizationService);
    await service.receiveLmsData({
      apiKey: 'test',
      name: employee.name,
      email: employee.email,
      department: 'Default',
      course: 'self-assessment',
      status: 'finished',
      data,
    });
    const detail = await new EmployeeService(employeeStore).findOne(employee.id, null);
    const report = await new EmployeeReportingService(
      employeeStore,
    ).getCourseReport(Course.SelfAssessment, {}, null);
    return {
      training: detail.trainings[0],
      row: report.data[0],
      stored: employee.trainings[0],
    };
  }

  it.each([
    ['Success', 'pass'],
    ['Action Recommended', 'action'],
    ['Assessment/Coaching Recommended', 'assessment'],
  ])('stores the outcome of a finished assessment with result %s', async (result, status) => {
    const { training, row, stored } = await receive({
      TMISresult: result,
      result: 'Workstation details',
    });
    expect(stored.status).toBe(status);
    expect(training.status).toBe(status);
    expect(row).toMatchObject({ status, result });
  });

  it('uses an existing finished assessment consistently in details, reports and charts', async () => {
    const course = Course.SelfAssessment;
    const result = 'Assessment/Coaching Recommended';
    const employee = new EmployeeModel({
      email: 'example@example.test',
      name: 'Example',
      trainings: [
        { course, status: 'pass' },
        {
          course, status: 'finished',
          courseData: {
            result,
            actions: ['Raise desk<br>Vision Issue<br>'],
            equipment: ['Holder<br />'],
            issues: { actionItems: ['Raise desk<br>Vision Issue<br>'], raw: 'A<br>B' },
          },
        },
      ],
    });
    const store = storeFor(employee);
    const reports = new EmployeeReportingService(store);
    const detail = await new EmployeeService(store).findOne(employee.id, null);
    expect(detail.trainings[1]).toMatchObject({
      status: 'assessment',
      courseData: {
        actions: ['Raise desk', 'Vision Issue'],
        equipment: ['Holder'],
        issues: { actionItems: ['Raise desk', 'Vision Issue'], raw: 'A\nB' },
      },
    });
    const report = await reports.getCourseReport(course, {}, null);
    expect(report.data[0]).toMatchObject({ status: 'assessment', result });
    const stats = await reports.getStats(null);
    expect(stats.courses[0].statusBreakdown).toEqual({ assessment: 1 });
    expect(await reports.aggregateChartData(course, null)).toMatchObject({
      result: { Assessment: 1 },
      actions: { 'Raise desk': 1, 'Vision Issue': 1 },
      equipment: { Holder: 1 },
      issues: { 'A\nB': 1 },
    });
    expect(employee.trainings[1].status).toBe('finished');
    expect(employee.trainings[1].courseData.actions).toEqual(['Raise desk<br>Vision Issue<br>']);
  });

  it('does not infer a pass from completion alone or change other courses', async () => {
    const employee = new EmployeeModel({
      trainings: [
        { course: Course.SelfAssessment, status: 'finished' },
        { course: Course.OfficeErgonomics, status: 'completed', courseData: { result: 'Success' } },
      ],
    });
    const reports = new EmployeeReportingService(storeFor(employee));
    const stats = await reports.getStats(null);
    expect(stats.courses).toEqual(expect.arrayContaining([
      expect.objectContaining({ course: Course.SelfAssessment, statusBreakdown: { finished: 1 } }),
      expect.objectContaining({ course: Course.OfficeErgonomics, statusBreakdown: { completed: 1 } }),
    ]));
    expect((await reports.aggregateChartData(Course.SelfAssessment, null)).result).toEqual({});
  });

  it.each([
    [{ Officetype: 'Home', RiskLevel: 'High' }, 'Home', 'High'],
    [{ officeType: 'Company', riskLevel: 'Medium' }, 'Company', 'Medium'],
    [{ officetype: 'Home', risklevel: 'High' }, 'Home', 'High'],
    [{ OfficeType: ' home ', riskLevel: 'low' }, 'Home', 'Low'],
  ] as const)(
    'retains office and risk in employee and report responses for %j',
    async (fields, officeType, riskLevel) => {
      const raw = 'Work surface issue, desk too low (not adjustable)';
      const { training, row } = await receive({
        ...fields,
        result: raw,
        adjustmentResult: 'Assessment Recommended',
      });
      expect(training.courseData).toMatchObject({
        officeType,
        riskLevel,
        issues: { raw },
      });
      expect(row).toMatchObject({ officeType, riskLevel });
    },
  );

  it('splits Storyline line breaks in assessment lists and preserves free text', async () => {
    const { stored, row } = await receive({
      actionNeeded: 'Seat-pan issue<br>Vision Issue<BR/>Raise desk;Tilt screen|Move mouse,Rest feet',
      equipmentNeeded: ['Document Holder<br />', 'Chair, adjustable\r\nFootrest'],
      adjustmentResult: 'Assessment Recommended<br>',
      result: 'Armrest issue<br>Desk too low, not adjustable<br />',
    });
    const actions = [
      'Seat-pan issue', 'Vision Issue', 'Raise desk', 'Tilt screen', 'Move mouse', 'Rest feet',
    ];
    const result = 'Armrest issue Desk too low, not adjustable';
    expect(row.result).toBe(result);
    expect(stored.courseData).toMatchObject({
      actions,
      result,
      equipment: ['Document Holder', 'Chair, adjustable', 'Footrest'],
      issues: {
        result,
        actionItems: actions,
        suggestions: ['Assessment Recommended'],
        raw: 'Armrest issue\nDesk too low, not adjustable',
      },
    });
  });

  it('normalizes stored lists without changing the record or interpreting other tags', () => {
    const data = {
      actions: ['Raise desk<br/>Use footrest'],
      equipment: ['Chair, adjustable<br>'],
      issues: {
        recommendations: ['Chair, adjustable<BR />'],
        actionItems: ['Raise desk\nUse footrest'],
        suggestions: ['<b>Higher</b><br>Lower'],
        other: ['A<br><br>B'],
        raw: 'A<br>B',
      },
    };
    const normalized = normalizeAssessmentLists(data);
    expect(normalized).toEqual({
      actions: ['Raise desk', 'Use footrest'],
      equipment: ['Chair, adjustable'],
      issues: {
        recommendations: ['Chair, adjustable'],
        actionItems: ['Raise desk', 'Use footrest'],
        suggestions: ['<b>Higher</b>', 'Lower'],
        other: ['A', 'B'],
        raw: 'A\nB',
      },
    });
    expect(data.actions).toEqual(['Raise desk<br/>Use footrest']);
    expect(data.issues.raw).toBe('A<br>B');
    expect(normalizeAssessmentLists(normalized)).toEqual(normalized);
  });

  it('accepts older payloads and ignores unrecognized optional values', async () => {
    for (const fields of [
      {},
      { officeType: 'Unknown', riskLevel: '%RiskLevel%' },
    ]) {
      const { training, row } = await receive(fields);
      expect(training.status).toBe('finished');
      expect(row).toMatchObject({ officeType: null, riskLevel: null });
    }
  });
});
