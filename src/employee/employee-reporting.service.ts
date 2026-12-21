import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, QueryFilter, Types } from 'mongoose';
import { plainToInstance } from 'class-transformer';
import { Employee, EmployeeDocument } from './schemas/employee.schema';
import { QueryCourseReportDto } from './dto/query-employees.dto';
import { PaginatedRo } from './dto/paginated.ro';
import { CourseReportRowRo } from './dto/course-report-row.ro';
import { ProgramStatsRo, CourseStatsRo } from './dto/program-stats.ro';
import { DiscomfortSummaryRo } from './dto/discomfort-summary.ro';
import { ChartAggregationRo } from './dto/chart-aggregation.ro';
import { COMPLETED_STATUSES, Course, IN_PROGRESS_STATUSES } from './constants';
import { Training } from './schemas/training.schema';
import { assessmentResult, normalizeAssessmentLists } from './assessment-lists';
import { assessmentStatusFilter, latestTraining, trainingStatus } from './training-status';

type CourseReportEmployee = Pick<
  Employee,
  'name' | 'email' | 'oldProfileUrl' | 'followUpStatus'
> & {
  _id: Types.ObjectId;
  reportTraining?: Training & { _id: Types.ObjectId };
};

@Injectable()
export class EmployeeReportingService {
  constructor(
    @InjectModel(Employee.name)
    private readonly employeeModel: Model<EmployeeDocument>,
  ) { }

  private applyOrgFilter(
    filter: QueryFilter<EmployeeDocument>,
    orgFilter: string | null,
  ): void {
    if (orgFilter) {
      filter.organization = new Types.ObjectId(orgFilter);
    }
  }

  async getStats(orgFilter: string | null): Promise<ProgramStatsRo> {
    const filter: QueryFilter<EmployeeDocument> = {};
    this.applyOrgFilter(filter, orgFilter);

    const employees = await this.employeeModel.find(filter).exec();
    const totalEmployees = employees.length;

    const courseMap = new Map<
      string,
      {
        enrolled: number;
        completed: number;
        inProgress: number;
        breakdown: Record<string, number>;
      }
    >();

    for (const emp of employees) {
      const seen = new Set<string>();
      for (let i = emp.trainings.length - 1; i >= 0; i--) {
        const t = emp.trainings[i];

        if (seen.has(t.course)) continue;
        seen.add(t.course);

        if (!courseMap.has(t.course)) {
          courseMap.set(t.course, {
            enrolled: 0,
            completed: 0,
            inProgress: 0,
            breakdown: {},
          });
        }

        const stats = courseMap.get(t.course)!;
        const status = trainingStatus(t);
        stats.enrolled++;
        stats.breakdown[status] = (stats.breakdown[status] || 0) + 1;

        if (COMPLETED_STATUSES.includes(status)) {
          stats.completed++;
        } else if (IN_PROGRESS_STATUSES.includes(status)) {
          stats.inProgress++;
        }
      }
    }

    let totalEnrolled = 0;
    let totalCompleted = 0;

    const courses: CourseStatsRo[] = [];
    for (const [course, stats] of courseMap.entries()) {
      totalEnrolled += stats.enrolled;
      totalCompleted += stats.completed;
      courses.push(
        plainToInstance(
          CourseStatsRo,
          {
            course,
            enrolled: stats.enrolled,
            completed: stats.completed,
            inProgress: stats.inProgress,
            statusBreakdown: stats.breakdown,
          },
          { excludeExtraneousValues: true },
        ),
      );
    }

    const completionRate =
      totalEnrolled > 0
        ? Math.round((totalCompleted / totalEnrolled) * 100)
        : 0;

    return plainToInstance(
      ProgramStatsRo,
      { totalEmployees, courses, completionRate },
      { excludeExtraneousValues: true },
    );
  }

  async getCourseReport(
    course: string,
    query: QueryCourseReportDto,
    orgFilter: string | null,
  ): Promise<PaginatedRo<CourseReportRowRo>> {
    const filter: QueryFilter<EmployeeDocument> = {
      'trainings.course': course,
    };
    this.applyOrgFilter(filter, orgFilter);

    if (query.search) {
      const regex = new RegExp(query.search, 'i');
      filter.$or = [{ name: regex }, { email: regex }];
    }

    if (query.status && course === Course.SelfAssessment) {
      filter.$expr = assessmentStatusFilter(query.status);
    } else if (query.status) {
      filter['trainings'] = {
        $elemMatch: { course, status: query.status },
      };
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const skip = (page - 1) * limit;

    const selectTraining: PipelineStage.Project = {
      $project: {
        name: 1,
        email: 1,
        oldProfileUrl: 1,
        followUpStatus: 1,
        reportTraining: latestTraining(course),
      },
    };
    const pagination: PipelineStage[] = [{ $skip: skip }, { $limit: limit }];
    const sortField = query.sortBy ?? 'createdAt';
    const sortDirection = query.sortOrder === 'asc' ? 1 : -1;
    const order: PipelineStage[] =
      sortField === 'startedDate' || sortField === 'completedDate'
        ? [
            selectTraining,
            {
              $set: {
                sortDate: this.trainingDateExpression(`$reportTraining.${sortField}`),
              },
            },
            { $set: { missingSortDate: { $eq: ['$sortDate', null] } } },
            { $sort: { missingSortDate: 1, sortDate: sortDirection, _id: 1 } },
            ...pagination,
          ]
        : [{ $sort: { [sortField]: sortDirection, _id: 1 } }, ...pagination, selectTraining];

    const [employees, total] = await Promise.all([
      this.employeeModel
        .aggregate<CourseReportEmployee>([{ $match: filter }, ...order])
        .exec(),
      this.employeeModel.countDocuments(filter).exec(),
    ]);

    const data = employees.map(({ reportTraining: training, ...employee }) => {
      return plainToInstance(
        CourseReportRowRo,
        {
          employeeId: employee._id.toString(),
          name: employee.name,
          email: employee.email,
          oldProfileUrl: employee.oldProfileUrl ?? null,
          course,
          status: training ? trainingStatus(training) : 'not_taken',
          startedDate: training?.startedDate ?? null,
          completedDate: training?.completedDate ?? null,
          result: course === Course.SelfAssessment
            ? assessmentResult(training?.courseData)
            : training?.courseData?.result ?? null,
          officeType: training?.courseData?.officeType ?? null,
          riskLevel: training?.courseData?.riskLevel ?? null,
          followUpStatus: employee.followUpStatus ?? null,
          trainingId: training?._id?.toString() ?? null,
        },
        { excludeExtraneousValues: true },
      );
    });

    return plainToInstance(
      PaginatedRo<CourseReportRowRo>,
      {
        data,
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      },
      { excludeExtraneousValues: true },
    ) as PaginatedRo<CourseReportRowRo>;
  }

  private trainingDateExpression(field: string) {
    // Legacy exports use dates such as "2024 September 3". LMS and manual
    // entries can use slash dates or ISO timestamps.
    return {
      $let: {
        vars: {
          date: {
            $trim: {
              input: { $convert: { input: field, to: 'string', onError: null, onNull: null } },
            },
          },
        },
        in: {
          $ifNull: [
            {
              $dateFromString: {
                dateString: '$$date',
                format: '%Y %B %d',
                onError: null,
                onNull: null,
              },
            },
            { $convert: { input: '$$date', to: 'date', onError: null, onNull: null } },
          ],
        },
      },
    };
  }

  async aggregateBodyPartData(
    course: string,
    dataPath: string,
    orgFilter: string | null,
  ): Promise<DiscomfortSummaryRo> {
    const filter: QueryFilter<EmployeeDocument> = {
      'trainings.course': course,
    };
    this.applyOrgFilter(filter, orgFilter);

    const employees = await this.employeeModel.find(filter).exec();

    const countMap: Record<string, number> = {};
    const sumMap: Record<string, number> = {};

    for (const emp of employees) {
      const training = [...emp.trainings].reverse().find((t) => t.course === course);
      const parts = this.resolvePath(training?.courseData, dataPath);
      if (!Array.isArray(parts)) continue;

      for (const entry of parts) {
        const key = entry?.bodyPart;
        const severity = entry?.severity;
        if (
          typeof key === 'string' &&
          typeof severity === 'number' &&
          severity > 0
        ) {
          countMap[key] = (countMap[key] || 0) + 1;
          sumMap[key] = (sumMap[key] || 0) + severity;
        }
      }
    }

    const countData: Record<string, number> = {};
    const avgData: Record<string, number> = {};
    const details: {
      key: string;
      count: number;
      totalSeverity: number;
      avgSeverity: number;
    }[] = [];

    for (const key of Object.keys(countMap)) {
      const count = countMap[key];
      const total = sumMap[key];
      countData[key] = count;
      avgData[key] = Math.round(total / count);
      details.push({
        key,
        count,
        totalSeverity: total,
        avgSeverity: Math.round(total / count),
      });
    }

    details.sort((a, b) => b.count - a.count);

    return plainToInstance(
      DiscomfortSummaryRo,
      { countData, avgData, details },
      { excludeExtraneousValues: true },
    );
  }

  async aggregateChartData(
    course: string,
    orgFilter: string | null,
  ): Promise<ChartAggregationRo> {
    const filter: QueryFilter<EmployeeDocument> = {
      'trainings.course': course,
    };
    this.applyOrgFilter(filter, orgFilter);

    const employees = await this.employeeModel.find(filter).exec();

    const resultCounts: Record<string, number> = {};
    const issueCounts: Record<string, number> = {};
    const actionCounts: Record<string, number> = {};
    const equipmentCounts: Record<string, number> = {};

    for (const emp of employees) {
      const training = [...emp.trainings].reverse().find((t) => t.course === course);
      if (!training) continue;

      const status = trainingStatus(training);
      const resultLabel = this.mapStatusToResultLabel(course, status);
      if (resultLabel) {
        resultCounts[resultLabel] = (resultCounts[resultLabel] || 0) + 1;
      }

      if (!training.courseData || IN_PROGRESS_STATUSES.includes(status)) continue;
      const cd = course === Course.SelfAssessment
        ? normalizeAssessmentLists(training.courseData)
        : training.courseData;

      const issueLabel = this.buildIssueLabel(cd);
      if (issueLabel) {
        issueCounts[issueLabel] = (issueCounts[issueLabel] || 0) + 1;
      }

      const actions = cd.actions;
      if (Array.isArray(actions)) {
        for (const action of actions) {
          if (typeof action === 'string' && action.trim()) {
            actionCounts[action.trim()] =
              (actionCounts[action.trim()] || 0) + 1;
          }
        }
      }

      const equipment = cd.equipment;
      if (Array.isArray(equipment)) {
        for (const item of equipment) {
          if (typeof item === 'string' && item.trim()) {
            equipmentCounts[item.trim()] =
              (equipmentCounts[item.trim()] || 0) + 1;
          }
        }
      }
    }

    return plainToInstance(
      ChartAggregationRo,
      {
        result: resultCounts,
        issues: issueCounts,
        actions: actionCounts,
        equipment: equipmentCounts,
      },
      { excludeExtraneousValues: true },
    );
  }

  private mapStatusToResultLabel(course: string, status: string): string | null {
    switch (status) {
      case 'pass':
        return 'Pass';
      case 'completed':
      case 'finished':
        return course === Course.SelfAssessment ? null : 'Pass';
      case 'action':
        return 'Action Needed';
      case 'assessment':
        return 'Assessment';
      case 'pending':
      case 'started':
        return 'In Progress';
      default:
        return status || null;
    }
  }

  private buildIssueLabel(cd: Record<string, any>): string | null {
    const issues = cd.issues;

    if (issues?.raw && typeof issues.raw === 'string' && issues.raw.trim()) {
      const raw = issues.raw.trim();
      if (/^no\s*issues?$/i.test(raw)) return 'No issues';
      return raw;
    }

    const parts: string[] = [];

    const recs = issues?.recommendations;
    if (Array.isArray(recs) && recs.length > 0) {
      parts.push('Recommend Equipment:  ' + recs.join(', '));
    }

    const actionItems = issues?.actionItems;
    if (Array.isArray(actionItems) && actionItems.length > 0) {
      parts.push('Action Items:  ' + actionItems.join(', '));
    }

    const suggestions = issues?.suggestions;
    if (Array.isArray(suggestions) && suggestions.length > 0) {
      parts.push('Suggestions:  ' + suggestions.join(', '));
    }

    if (parts.length > 0) {
      return parts.join('  ');
    }

    return 'No issues';
  }

  private resolvePath(obj: any, path: string): any {
    if (!obj) return null;
    return path.split('.').reduce((acc, key) => acc?.[key], obj);
  }
}
