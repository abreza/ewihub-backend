import { describe, expect, it, jest } from '@jest/globals';
import { plainToInstance } from 'class-transformer';
import type { Model } from 'mongoose';
import type { OrganizationService } from '../organization/organization.service';
import { model, Types } from 'mongoose';
import { EmployeeLmsService } from './employee-lms.service';
import { EmployeeReportingService } from './employee-reporting.service';
import {
  Employee,
  EmployeeDocument,
  EmployeeSchema,
} from './schemas/employee.schema';
import { EmployeeDetailRo } from './dto/employee-detail.ro';
import { Course } from './constants';

jest.mock('../organization/organization.service', () => ({
  OrganizationService: class {},
}));

const EmployeeModel = model(Employee.name, EmployeeSchema);

describe('LMS self assessment', () => {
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
    const store = {
      findOne: () => ({ exec: async () => employee }),
      aggregate: () => ({
        exec: async () => [
          {
            _id: employee._id,
            reportTraining: employee.toObject().trainings[0],
          },
        ],
      }),
      countDocuments: () => ({ exec: async () => 1 }),
    };
    const employeeStore = store as unknown as Model<EmployeeDocument>;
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
    const detail = plainToInstance(EmployeeDetailRo, employee.toObject(), {
      excludeExtraneousValues: true,
    });
    const report = await new EmployeeReportingService(
      employeeStore,
    ).getCourseReport(Course.SelfAssessment, {}, null);
    return { training: detail.trainings[0], row: report.data[0] };
  }

  it.each([
    [{ Officetype: 'Home', RiskLevel: 'High' }, 'Home', 'High'],
    [{ officeType: 'Company', riskLevel: 'Medium' }, 'Company', 'Medium'],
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
