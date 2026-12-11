import { IsOptional, IsString, IsInt, IsIn, Min, Max } from 'class-validator';
import { ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';

const EMPLOYEE_SORT_FIELDS = ['name', 'email', 'createdAt', 'updatedAt'] as const;
const COURSE_REPORT_SORT_FIELDS = [
  ...EMPLOYEE_SORT_FIELDS,
  'startedDate',
  'completedDate',
] as const;

export class QueryEmployeesDto {
  @ApiPropertyOptional({ description: 'Search by name or email' })
  @IsString()
  @IsOptional()
  search?: string;

  @ApiPropertyOptional({ description: 'Filter by course name' })
  @IsString()
  @IsOptional()
  course?: string;

  @ApiPropertyOptional({ description: 'Filter by training status' })
  @IsString()
  @IsOptional()
  status?: string;

  @ApiPropertyOptional({
    description: 'Sort field',
    default: 'createdAt',
    enum: EMPLOYEE_SORT_FIELDS,
  })
  @IsString()
  @IsIn(EMPLOYEE_SORT_FIELDS)
  @IsOptional()
  sortBy?: string = 'createdAt';

  @ApiPropertyOptional({
    description: 'Sort direction',
    default: 'desc',
    enum: ['asc', 'desc'],
  })
  @IsString()
  @IsIn(['asc', 'desc'])
  @IsOptional()
  sortOrder?: 'asc' | 'desc' = 'desc';

  @ApiPropertyOptional({ description: 'Page number', default: 1, minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page?: number = 1;

  @ApiPropertyOptional({
    description: 'Items per page',
    default: 10,
    minimum: 1,
    maximum: 100,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit?: number = 10;
}

export class QueryCourseReportDto extends OmitType(QueryEmployeesDto, ['sortBy']) {
  @ApiPropertyOptional({
    description: 'Sort field. Training date fields use the displayed attempt.',
    default: 'createdAt',
    enum: COURSE_REPORT_SORT_FIELDS,
  })
  @IsIn(COURSE_REPORT_SORT_FIELDS)
  @IsOptional()
  sortBy?: (typeof COURSE_REPORT_SORT_FIELDS)[number] = 'createdAt';
}
