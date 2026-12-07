import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  SYNC_JOB_STATUSES,
  SyncJobStatus,
} from '../schemas/ewihub-sync-job.schema';
import { SyncResultRo } from './sync-result.ro';

export class SyncJobRo {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: [...SYNC_JOB_STATUSES] })
  status: SyncJobStatus;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt: string;

  @ApiPropertyOptional({ type: String, format: 'date-time' })
  startedAt?: string;

  @ApiPropertyOptional({ type: String, format: 'date-time' })
  finishedAt?: string;

  @ApiPropertyOptional({ type: Number })
  totalProfiles?: number;

  @ApiPropertyOptional({ type: Number })
  processedProfiles?: number;

  @ApiPropertyOptional({ type: SyncResultRo })
  result?: SyncResultRo;

  @ApiPropertyOptional({ type: String })
  error?: string;
}
