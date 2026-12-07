import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import { SyncResult } from '../ewihub-scraper/types';
import { Organization } from './organization.schema';

export const SYNC_JOB_STATUSES = [
  'queued',
  'running',
  'succeeded',
  'failed',
] as const;
export type SyncJobStatus = (typeof SYNC_JOB_STATUSES)[number];

@Schema({ timestamps: true })
export class EwihubSyncJob {
  @Prop({ type: SchemaTypes.ObjectId, ref: Organization.name, required: true })
  organization: Types.ObjectId;

  @Prop({ type: String, enum: SYNC_JOB_STATUSES, required: true })
  status: SyncJobStatus;

  @Prop({ required: true })
  active: boolean;

  @Prop({ type: String, enum: ['credentials', 'super-admin'], required: true })
  mode: 'credentials' | 'super-admin';

  @Prop({ select: false })
  encryptedCredentials?: string;

  @Prop({ default: 0 })
  attempts: number;

  @Prop()
  claimToken?: string;

  @Prop()
  leaseExpiresAt?: Date;

  @Prop()
  startedAt?: Date;

  @Prop()
  finishedAt?: Date;

  @Prop()
  totalProfiles?: number;

  @Prop()
  processedProfiles?: number;

  @Prop({ type: SchemaTypes.Mixed })
  result?: SyncResult;

  @Prop()
  error?: string;

  createdAt: Date;
}

export type EwihubSyncJobDocument = HydratedDocument<EwihubSyncJob>;
export const EwihubSyncJobSchema = SchemaFactory.createForClass(EwihubSyncJob);

EwihubSyncJobSchema.index(
  { organization: 1, active: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
EwihubSyncJobSchema.index({
  organization: 1,
  active: -1,
  createdAt: -1,
  _id: -1,
});
EwihubSyncJobSchema.index(
  { status: 1, leaseExpiresAt: 1, createdAt: 1 },
  { partialFilterExpression: { active: true } },
);
