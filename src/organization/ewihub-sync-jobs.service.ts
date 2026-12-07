import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { Model, Types, mongo } from 'mongoose';
import { SyncEwihubDto } from './dto/sync-ewihub.dto';
import { SyncJobRo } from './dto/sync-job.ro';
import {
  EwihubScraperService,
  ScrapeSyncOptions,
} from './ewihub-scraper.service';
import { SyncResult } from './ewihub-scraper/types';
import {
  EwihubSyncJob,
  EwihubSyncJobDocument,
} from './schemas/ewihub-sync-job.schema';
import { Organization } from './schemas/organization.schema';

const POLL_INTERVAL_MS = 2_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const LEASE_DURATION_MS = 90_000;
const PROGRESS_INTERVAL_MS = 2_000;
const MAX_ATTEMPTS = 3;

@Injectable()
export class EwihubSyncJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EwihubSyncJobsService.name);
  private pollTimer?: NodeJS.Timeout;
  private currentWork?: Promise<void>;
  private currentAttempt?: AbortController;
  private stopping = false;

  constructor(
    @InjectModel(EwihubSyncJob.name)
    private readonly jobs: Model<EwihubSyncJob>,
    @InjectModel(Organization.name)
    private readonly organizations: Model<Organization>,
    private readonly scraper: EwihubScraperService,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    // Dedupe must be enforced by MongoDB before accepting requests.
    await this.jobs.createIndexes();
    this.pollTimer = setInterval(() => this.poll(), POLL_INTERVAL_MS);
    this.pollTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearInterval(this.pollTimer);
    this.currentAttempt?.abort();
    await this.currentWork;
  }

  async enqueue(
    orgId: string,
    credentials?: SyncEwihubDto,
  ): Promise<SyncJobRo> {
    if (!(await this.organizations.exists({ _id: orgId }))) {
      throw new NotFoundException('Organization not found');
    }

    const activeJobFilter = {
      organization: new Types.ObjectId(orgId),
      active: true,
    };
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const active = await this.jobs.findOne(activeJobFilter).exec();
      if (active) return this.toResponse(active);

      if (
        !credentials &&
        (!this.config.get('EWIHUB_ADMIN_EMAIL') ||
          !this.config.get('EWIHUB_ADMIN_PASSWORD'))
      ) {
        throw new BadRequestException(
          'EWI Hub admin credentials are not configured',
        );
      }

      const job = new this.jobs({
        ...activeJobFilter,
        status: 'queued',
        mode: credentials ? 'credentials' : 'super-admin',
      });
      if (credentials)
        job.encryptedCredentials = this.encryptCredentials(job, credentials);

      try {
        return this.toResponse(await job.save());
      } catch (error) {
        // A concurrent request may have won the unique active-job index.
        if (!(error instanceof mongo.MongoServerError) || error.code !== 11000)
          throw error;
      }
    }

    throw new ServiceUnavailableException(
      'Could not queue the sync. Try again.',
    );
  }

  async getLatest(orgId: string): Promise<SyncJobRo> {
    const job = await this.jobs
      .findOne({ organization: orgId })
      .sort({ active: -1, createdAt: -1, _id: -1 })
      .exec();
    if (!job) throw new NotFoundException('EWI Hub sync job not found');
    return this.toResponse(job);
  }

  async getJob(orgId: string, jobId: string): Promise<SyncJobRo> {
    if (!Types.ObjectId.isValid(jobId))
      throw new NotFoundException('EWI Hub sync job not found');
    const job = await this.jobs
      .findOne({ _id: jobId, organization: orgId })
      .exec();
    if (!job) throw new NotFoundException('EWI Hub sync job not found');
    return this.toResponse(job);
  }

  private poll(): void {
    if (this.stopping || this.currentWork) return;
    this.currentWork = this.processNext()
      .catch((error: unknown) =>
        this.logger.error(
          'EWI Hub sync worker failed',
          error instanceof Error ? error.name : undefined,
        ),
      )
      .finally(() => {
        this.currentWork = undefined;
      });
  }

  private async processNext(): Promise<void> {
    const now = new Date();
    const job = await this.jobs
      .findOneAndUpdate(
        {
          active: true,
          $or: [
            { status: 'queued' },
            { status: 'running', leaseExpiresAt: { $lte: now } },
          ],
        },
        {
          $set: {
            status: 'running',
            claimToken: randomUUID(),
            leaseExpiresAt: new Date(now.getTime() + LEASE_DURATION_MS),
            startedAt: now,
          },
          $inc: { attempts: 1 },
          $unset: { totalProfiles: 1, processedProfiles: 1 },
        },
        { sort: { createdAt: 1 }, returnDocument: 'after' },
      )
      .select('+encryptedCredentials')
      .exec();

    if (!job || this.stopping) return;
    if (job.attempts > MAX_ATTEMPTS) {
      await this.finish(
        job,
        undefined,
        'The sync was interrupted repeatedly. Start a new sync.',
      );
      return;
    }

    const controller = new AbortController();
    this.currentAttempt = controller;
    let renewal: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (renewal || controller.signal.aborted) return;
      renewal = this.renewLease(job, controller).finally(() => {
        renewal = undefined;
      });
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    let result: SyncResult | undefined;
    let errorMessage: string | undefined;
    try {
      result = await this.run(job, controller);
    } catch (error) {
      errorMessage =
        error instanceof HttpException
          ? error.message
          : 'The sync failed. Start a new sync to try again.';
      if (!controller.signal.aborted) {
        this.logger.warn(
          `EWI Hub sync job ${job.id} failed (${error instanceof Error ? error.name : 'unknown error'})`,
        );
      }
    } finally {
      clearInterval(heartbeat);
      await renewal;
      this.currentAttempt = undefined;
    }

    // An interrupted claim can be recovered after its lease expires.
    if (controller.signal.aborted) return;
    await this.finish(
      job,
      result,
      errorMessage ?? (result?.success ? undefined : result?.message),
    );
  }

  private async run(
    job: EwihubSyncJobDocument,
    controller: AbortController,
  ): Promise<SyncResult> {
    const orgId = job.organization.toHexString();
    if (!(await this.organizations.exists({ _id: orgId })))
      throw new NotFoundException('Organization not found');
    controller.signal.throwIfAborted();

    let lastProgressUpdate = 0;
    const options: ScrapeSyncOptions = {
      jobId: job.id,
      signal: controller.signal,
      onProgress: async ({ totalProfiles, processedProfiles }) => {
        controller.signal.throwIfAborted();
        const now = Date.now();
        if (
          processedProfiles !== totalProfiles &&
          now - lastProgressUpdate < PROGRESS_INTERVAL_MS
        )
          return;

        const update = await this.jobs
          .updateOne(this.liveClaim(job), {
            $set: { totalProfiles, processedProfiles },
          })
          .exec();
        if (!update.matchedCount) controller.abort();
        controller.signal.throwIfAborted();
        lastProgressUpdate = now;
      },
    };

    if (job.mode === 'super-admin')
      return this.scraper.scrapeAndSync(orgId, options);
    const credentials = this.decryptCredentials(job);
    return this.scraper.scrapeAndSyncWithCredentials(
      orgId,
      credentials.email,
      credentials.password,
      options,
    );
  }

  private async renewLease(
    job: EwihubSyncJobDocument,
    controller: AbortController,
  ): Promise<void> {
    try {
      const update = await this.jobs
        .updateOne(this.liveClaim(job), {
          $set: { leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS) },
        })
        .exec();
      if (!update.matchedCount) controller.abort();
    } catch {
      this.logger.warn(
        `Could not renew the lease for EWI Hub sync job ${job.id}`,
      );
      controller.abort();
    }
  }

  private liveClaim(job: EwihubSyncJobDocument) {
    return {
      _id: job._id,
      active: true,
      claimToken: job.claimToken,
      leaseExpiresAt: { $gt: new Date() },
    };
  }

  private async finish(
    job: EwihubSyncJobDocument,
    result?: SyncResult,
    error?: string,
  ): Promise<void> {
    await this.jobs
      .updateOne(this.liveClaim(job), {
        $set: {
          status: result?.success ? 'succeeded' : 'failed',
          active: false,
          finishedAt: new Date(),
          result,
          error,
        },
        $unset: { encryptedCredentials: 1, claimToken: 1, leaseExpiresAt: 1 },
      })
      .exec();
  }

  private encryptionKey(): Buffer {
    const secret =
      this.config.get<string>('EWIHUB_SYNC_ENCRYPTION_KEY') ||
      this.config.get<string>('JWT_SECRET');
    if (!secret || secret === 'default-secret') {
      throw new ServiceUnavailableException(
        'EWI Hub sync credential encryption is not configured',
      );
    }
    return createHmac('sha256', secret)
      .update('ewihub:sync-credentials:v1')
      .digest();
  }

  private encryptCredentials(
    job: EwihubSyncJobDocument,
    credentials: SyncEwihubDto,
  ): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey(), iv);
    cipher.setAAD(Buffer.from(`${job.organization}:${job.id}`));
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(credentials), 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
      'base64url',
    );
  }

  private decryptCredentials(job: EwihubSyncJobDocument): SyncEwihubDto {
    try {
      const encrypted = Buffer.from(job.encryptedCredentials, 'base64url');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.encryptionKey(),
        encrypted.subarray(0, 12),
      );
      decipher.setAAD(Buffer.from(`${job.organization}:${job.id}`));
      decipher.setAuthTag(encrypted.subarray(12, 28));
      const bytes = Buffer.concat([
        decipher.update(encrypted.subarray(28)),
        decipher.final(),
      ]);
      return JSON.parse(bytes.toString('utf8')) as SyncEwihubDto;
    } catch {
      throw new ServiceUnavailableException(
        'Could not read the legacy credentials. Start a new sync and enter them again.',
      );
    }
  }

  private toResponse(job: EwihubSyncJobDocument): SyncJobRo {
    return {
      id: job.id,
      status: job.status,
      createdAt: job.createdAt.toISOString(),
      startedAt: job.startedAt?.toISOString(),
      finishedAt: job.finishedAt?.toISOString(),
      totalProfiles: job.totalProfiles,
      processedProfiles: job.processedProfiles,
      result: job.result,
      error: job.error,
    };
  }
}
