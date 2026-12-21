import { ApiExtraModels, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Transform, Type } from 'class-transformer';
import { Course } from '../constants';
import { normalizeAssessmentLists } from '../assessment-lists';
import { trainingStatus } from '../training-status';
import { SelfAssessmentCourseDataRo } from './course-data/self-assessment-course-data.ro';
import { OfficeErgonomicsCourseDataRo } from './course-data/office-ergonomics-course-data.ro';

export type CourseDataRo =
  | SelfAssessmentCourseDataRo
  | OfficeErgonomicsCourseDataRo
  | null;

@ApiExtraModels(SelfAssessmentCourseDataRo, OfficeErgonomicsCourseDataRo)
export class TrainingRo {
  @Expose()
  @ApiProperty({ description: 'Training ID' })
  @Transform(({ obj }) => obj._id?.toString() ?? obj.id)
  id: string;

  @Expose()
  @ApiProperty({ description: 'Course name' })
  course: string;

  @Expose()
  @ApiProperty({ description: 'Training status' })
  @Transform(({ obj }) => trainingStatus(obj), { toClassOnly: true })
  status: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Start date' })
  startedDate: string | null;

  @Expose()
  @ApiPropertyOptional({ description: 'Completion date' })
  completedDate: string | null;

  @Expose()
  @ApiPropertyOptional({
    description: 'Course-specific data',
    oneOf: [
      { $ref: '#/components/schemas/SelfAssessmentCourseDataRo' },
      { $ref: '#/components/schemas/OfficeErgonomicsCourseDataRo' },
    ],
  })
  @Transform(({ value, obj }) =>
    obj.course === Course.SelfAssessment ? normalizeAssessmentLists(value) : value,
    { toClassOnly: true },
  )
  @Type((obj) => {
    switch (obj?.object?.course) {
      case Course.SelfAssessment:
        return SelfAssessmentCourseDataRo;
      case Course.OfficeErgonomics:
        return OfficeErgonomicsCourseDataRo;
      default:
        return SelfAssessmentCourseDataRo;
    }
  })
  courseData: CourseDataRo;
}
