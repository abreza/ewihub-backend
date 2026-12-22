import {
  Injectable,
  Logger,
  BadRequestException,
  BadGatewayException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import { Course, IN_PROGRESS_STATUSES } from '../employee/constants';
import {
  Employee,
  EmployeeDocument,
} from '../employee/schemas/employee.schema';
import {
  Organization,
  OrganizationDocument,
} from './schemas/organization.schema';
import { CONCURRENCY, humanSleep } from './ewihub-scraper/constants';
import { HttpSession } from './ewihub-scraper/http-session';
import { EwihubScraperParser } from './ewihub-scraper/parser';
import {
  parseTrainingDate,
  trainingDate,
} from './ewihub-scraper/training-date';
import {
  OrgEditPageData,
  ScrapedEmployee,
  SyncResult,
  TransformedTraining,
} from './ewihub-scraper/types';

export type { SyncResult } from './ewihub-scraper/types';

export interface ScrapeSyncOptions {
  jobId?: string;
  signal?: AbortSignal;
  onProgress?: (progress: {
    totalProfiles: number;
    processedProfiles: number;
  }) => Promise<void>;
}

@Injectable()
export class EwihubScraperService {
  private readonly logger = new Logger(EwihubScraperService.name);
  private readonly parser = new EwihubScraperParser();

  constructor(
    private readonly configService: ConfigService,
    @InjectModel(Employee.name)
    private readonly employeeModel: Model<EmployeeDocument>,
    @InjectModel(Organization.name)
    private readonly orgModel: Model<OrganizationDocument>,
  ) {}

  async scrapeAndSync(
    orgId: string,
    options: ScrapeSyncOptions = {},
  ): Promise<SyncResult> {
    const { jobId, signal } = options;
    signal?.throwIfAborted();
    const adminEmail = this.configService.get<string>('EWIHUB_ADMIN_EMAIL');
    const adminPassword = this.configService.get<string>(
      'EWIHUB_ADMIN_PASSWORD',
    );
    if (!adminEmail || !adminPassword) {
      throw new BadRequestException(
        'EWIHUB_ADMIN_EMAIL and EWIHUB_ADMIN_PASSWORD must be set in environment',
      );
    }

    const org = await this.orgModel.findById(orgId).exec();
    if (!org) {
      throw new BadRequestException(`Organization ${orgId} not found`);
    }
    const orgAbbreviation = org.abbreviation.toLowerCase();

    const adminSession = new HttpSession();

    this.logger.log('Warming up session (visiting homepage)...');
    const homepage = await adminSession.fetch('https://ewihub.com', { signal });
    await homepage.body?.cancel();

    this.logger.log('Logging in to ewihub.com as admin...');
    await this.login(adminSession, adminEmail, adminPassword, signal);
    this.logger.log('Admin login successful');

    const jobKey = jobId
      ? crypto.createHash('sha256').update(jobId).digest('hex').slice(0, 20)
      : crypto.randomBytes(10).toString('hex');
    const tempEmail = `_sync_${jobKey}@ewihub-temp.io`;
    const tempNamePrefix = `_SyncBot_${jobKey}_`;
    const tempName = tempNamePrefix + crypto.randomBytes(6).toString('hex');
    const tempPassword = crypto.randomBytes(16).toString('base64url');

    let pageData = await this.fetchOrgEditPage(
      adminSession,
      orgAbbreviation,
      signal,
    );
    const previousAttempt = pageData.users.find(
      (user) => user.email === tempEmail,
    );
    if (previousAttempt) {
      const ownerName = new RegExp(`^${tempNamePrefix}[0-9a-f]{12}$`);
      if (!ownerName.test(previousAttempt.name)) {
        throw new BadGatewayException(
          'The temporary legacy EWI Hub account name is already in use',
        );
      }

      pageData = await this.deleteTempUser(
        adminSession,
        orgAbbreviation,
        pageData,
        previousAttempt,
        signal,
      );
    }

    let syncSucceeded = false;
    try {
      this.logger.log('Creating temporary legacy EWI Hub account');
      await this.submitOrgForm(
        adminSession,
        orgAbbreviation,
        pageData,
        {
          action: 'add',
          name: tempName,
          email: tempEmail,
          password: tempPassword,
        },
        signal,
      );
      await humanSleep(signal);
      const result = await this.scrapeAndSyncWithCredentials(
        orgId,
        tempEmail,
        tempPassword,
        options,
      );
      syncSucceeded = true;
      return result;
    } finally {
      try {
        const cleanupSignal = AbortSignal.timeout(30_000);
        const currentPage = await this.fetchOrgEditPage(
          adminSession,
          orgAbbreviation,
          cleanupSignal,
        );
        const currentAttempt = currentPage.users.find(
          (user) => user.email === tempEmail && user.name === tempName,
        );
        if (currentAttempt) {
          await this.deleteTempUser(
            adminSession,
            orgAbbreviation,
            currentPage,
            currentAttempt,
            cleanupSignal,
          );
          this.logger.log('Temporary legacy EWI Hub account removed');
        }
      } catch {
        this.logger.error(
          'Could not remove the temporary legacy EWI Hub account',
        );
        if (syncSucceeded) {
          throw new BadGatewayException(
            'Employee data was saved, but the temporary legacy EWI Hub account could not be removed',
          );
        }
      }
    }
  }

  async scrapeAndSyncWithCredentials(
    orgId: string,
    email: string,
    password: string,
    { onProgress, signal }: ScrapeSyncOptions = {},
  ): Promise<SyncResult> {
    const session = new HttpSession();

    this.logger.log('Warming up session...');
    const homepage = await session.fetch('https://ewihub.com', { signal });
    await homepage.body?.cancel();

    this.logger.log('Logging in to ewihub.com...');
    await this.login(session, email, password, signal);
    this.logger.log('Login successful');

    this.logger.log('Fetching employee directory...');
    const links = await this.fetchEmployeeLinks(session, signal);
    await onProgress?.({ totalProfiles: links.length, processedProfiles: 0 });
    this.logger.log(`Found ${links.length} employee link(s)`);

    if (links.length === 0) {
      return {
        success: true,
        message: 'No employees found on ewihub.com for this account',
        totalScraped: 0,
        created: 0,
        updated: 0,
        errors: [],
      };
    }

    this.logger.log(
      `Scraping ${links.length} profiles (concurrency=${CONCURRENCY})...`,
    );
    const { scraped, errors } = await this.scrapeProfiles(session, links, {
      onProgress,
      signal,
    });
    this.logger.log(`Scraped ${scraped.length} employee profiles`);
    if (scraped.length === 0) {
      throw new BadGatewayException(
        'Could not read any employee profiles on legacy EWI Hub',
      );
    }

    const result = await this.upsertEmployees(orgId, scraped, signal);
    result.errors = [...errors, ...result.errors];
    if (result.created + result.updated === 0) {
      throw new BadGatewayException(
        'Legacy employee profiles were read but none could be saved',
      );
    }
    this.logger.log(
      `Sync complete: created=${result.created} updated=${result.updated} errors=${result.errors.length}`,
    );

    return result;
  }

  private async fetchOrgEditPage(
    session: HttpSession,
    orgAbbreviation: string,
    signal?: AbortSignal,
  ): Promise<OrgEditPageData> {
    const res = await session.fetch(
      `https://ewihub.com/organizations/${orgAbbreviation}/edit`,
      { signal },
    );
    const html = await this.readAuthenticatedPage(
      res,
      'the organization settings',
    );
    const pageData = this.parser.parseOrgEditPage(html);
    if (!pageData.csrfToken) {
      throw new BadGatewayException(
        'Could not read legacy EWI Hub organization settings',
      );
    }
    return pageData;
  }

  private async deleteTempUser(
    session: HttpSession,
    orgAbbreviation: string,
    pageData: OrgEditPageData,
    user: OrgEditPageData['users'][number],
    signal?: AbortSignal,
  ): Promise<OrgEditPageData> {
    if (!user.id) {
      throw new BadGatewayException(
        'Could not identify the temporary legacy EWI Hub account',
      );
    }
    await this.submitOrgForm(
      session,
      orgAbbreviation,
      pageData,
      { ...user, action: 'delete' },
      signal,
    );
    const updatedPage = await this.fetchOrgEditPage(
      session,
      orgAbbreviation,
      signal,
    );
    if (updatedPage.users.some((candidate) => candidate.id === user.id)) {
      throw new BadGatewayException(
        'Could not remove the temporary legacy EWI Hub account',
      );
    }
    return updatedPage;
  }

  private async submitOrgForm(
    session: HttpSession,
    orgAbbreviation: string,
    pageData: OrgEditPageData,
    userOp:
      | { action: 'add'; name: string; email: string; password: string }
      | {
          action: 'delete';
          id: string;
          name: string;
          email: string;
          password: string;
        },
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const boundary = `----WebKitFormBoundary${crypto.randomBytes(8).toString('hex')}`;

    const parts: string[] = [];

    const addField = (name: string, value: string) => {
      parts.push(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`,
      );
    };

    addField('_token', pageData.csrfToken);
    addField('_method', 'PUT');

    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="logo"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );

    addField('name', pageData.name);
    addField('abbreviation', pageData.abbreviation);
    addField('notes', pageData.notes);

    if (pageData.active) {
      addField('active', 'active');
    }

    if (pageData.departmentsEnabled) {
      addField('departments_enabled', 'departments_enabled');
    }

    for (const [courseName, courseValue] of Object.entries(pageData.courses)) {
      addField(courseName, courseValue);
    }

    addField('submit', '');

    for (const user of pageData.users) {
      if (userOp.action === 'delete' && user.id === userOp.id) {
        addField(
          'users[]',
          `deleted|||${user.id}|||${user.name}|||${user.email}|||${user.password}|||`,
        );
      } else {
        addField(
          'users[]',
          `${user.status}|||${user.id}|||${user.name}|||${user.email}|||${user.password}|||`,
        );
      }
    }

    if (userOp.action === 'add') {
      addField(
        'users[]',
        `created||||||${userOp.name}|||${userOp.email}|||${userOp.password}|||`,
      );
    }

    const body = parts.join('\r\n') + `\r\n--${boundary}--\r\n`;

    const res = await session.fetch(
      `https://ewihub.com/organizations/${orgAbbreviation}`,
      {
        signal,
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
      },
    );

    await this.readAuthenticatedPage(res, 'the organization settings update');
  }

  private async login(
    session: HttpSession,
    email: string,
    password: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const loginPageRes = await session.fetch('https://ewihub.com/login', {
      signal,
    });
    if (!loginPageRes.ok) {
      await loginPageRes.body?.cancel();
      throw new BadGatewayException(
        `Legacy EWI Hub login page returned HTTP ${loginPageRes.status}`,
      );
    }
    const loginPageHtml = await loginPageRes.text();
    const token = this.parser.extractCsrfToken(loginPageHtml);

    if (!token) {
      throw new BadGatewayException(
        'Could not retrieve CSRF token from ewihub.com login page',
      );
    }

    const loginRes = await session.fetch('https://ewihub.com/login', {
      signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _token: token,
        email,
        password,
        remember: 'on',
      }).toString(),
    });

    const postLoginHtml = await loginRes.text();
    if (
      loginRes.status === 401 ||
      postLoginHtml.includes('These credentials do not match')
    ) {
      throw new UnauthorizedException(
        'Legacy EWI Hub rejected the login credentials',
      );
    }
    if (!loginRes.ok) {
      throw new BadGatewayException(
        `Legacy EWI Hub login returned HTTP ${loginRes.status}`,
      );
    }
    if (this.isLoginPage(loginRes)) {
      throw new UnauthorizedException(
        'Legacy EWI Hub did not accept the login',
      );
    }
  }

  private isLoginPage(res: Response): boolean {
    return !!res.url && /^\/login\/?$/.test(new URL(res.url).pathname);
  }

  private async readAuthenticatedPage(
    res: Response,
    description: string,
  ): Promise<string> {
    if (res.status === 401 || this.isLoginPage(res)) {
      await res.body?.cancel();
      throw new UnauthorizedException(
        'Legacy EWI Hub no longer accepts the current login',
      );
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new BadGatewayException(
        `Legacy EWI Hub returned HTTP ${res.status} for ${description}`,
      );
    }
    return res.text();
  }

  private async fetchEmployeeLinks(
    session: HttpSession,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const res = await session.fetch('https://ewihub.com/employees?length=-1', {
      signal,
    });
    let links: string[] = [];
    if (res.ok) {
      const html = await this.readAuthenticatedPage(
        res,
        'the employee directory',
      );
      links = this.parser.parseEmployeeLinks(html);
    } else {
      await res.body?.cancel();
    }

    if (links.length === 0) {
      const fallbackRes = await session.fetch('https://ewihub.com/employees', {
        signal,
      });
      const fallbackHtml = await this.readAuthenticatedPage(
        fallbackRes,
        'the employee directory',
      );
      links = this.parser.parseEmployeeLinks(fallbackHtml);
      if (
        links.length === 0 &&
        !this.parser.hasEmployeeDirectory(fallbackHtml)
      ) {
        throw new BadGatewayException(
          'Could not read the legacy EWI Hub employee directory',
        );
      }
    }

    for (let i = links.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [links[i], links[j]] = [links[j], links[i]];
    }

    return links;
  }

  private async scrapeProfiles(
    session: HttpSession,
    links: string[],
    { onProgress, signal }: ScrapeSyncOptions,
  ): Promise<{ scraped: ScrapedEmployee[]; errors: string[] }> {
    const results: ScrapedEmployee[] = [];
    const errors: string[] = [];
    let index = 0;
    let processedProfiles = 0;

    const worker = async () => {
      while (index < links.length) {
        signal?.throwIfAborted();
        const i = index++;
        try {
          const link = links[i];
          if (new URL(link).origin !== 'https://ewihub.com') {
            throw new BadGatewayException(
              'Unexpected legacy EWI Hub profile address',
            );
          }
          const res = await session.fetch(link, { signal });
          const html = await this.readAuthenticatedPage(
            res,
            'an employee profile',
          );
          const profile = this.parser.parseEmployeeProfile(html, link);
          if (profile.email === 'Unknown') {
            throw new BadGatewayException(
              'Could not read the employee email address',
            );
          }
          results[i] = profile;
        } catch (err) {
          signal?.throwIfAborted();
          if (err instanceof UnauthorizedException) throw err;
          this.logger.warn(`Could not read legacy EWI Hub profile ${i + 1}`);
          errors.push(`Could not read legacy employee profile ${i + 1}`);
        }
        processedProfiles++;
        await onProgress?.({ totalProfiles: links.length, processedProfiles });
        await humanSleep(signal);
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, links.length) }, () =>
        worker(),
      ),
    );

    return { scraped: results.filter(Boolean), errors };
  }

  private async upsertEmployees(
    orgId: string,
    employees: ScrapedEmployee[],
    signal?: AbortSignal,
  ): Promise<SyncResult> {
    let created = 0;
    let updated = 0;
    const errors: string[] = [];

    const organization = new Types.ObjectId(orgId);
    for (const [index, scraped] of employees.entries()) {
      signal?.throwIfAborted();
      try {
        let employee = await this.employeeModel
          .findOne({
            email: scraped.email,
            organization,
          })
          .exec();

        const isNew = !employee;
        if (isNew) {
          employee = new this.employeeModel({
            name: scraped.name,
            email: scraped.email,
            oldProfileUrl: scraped.profileUrl || null,
            organization,
            trainings: [],
          });
        } else {
          if (scraped.name && scraped.name !== employee.name) {
            employee.name = scraped.name;
          }
          if (scraped.profileUrl) {
            employee.oldProfileUrl = scraped.profileUrl;
          }
        }

        this.mergeTrainings(employee, scraped);
        signal?.throwIfAborted();
        await employee.save();
        if (isNew) created++;
        else updated++;
      } catch {
        signal?.throwIfAborted();
        const msg = `Could not save legacy employee profile ${index + 1}`;
        this.logger.warn(msg);
        errors.push(msg);
      }
    }

    return {
      success: true,
      message: `Synced ${created + updated} employees from ewihub.com`,
      totalScraped: employees.length,
      created,
      updated,
      errors,
    };
  }

  private mergeTrainings(
    employee: EmployeeDocument,
    scraped: ScrapedEmployee,
  ): void {
    const latest = new Map<string, TransformedTraining>();
    for (const st of scraped.trainings) {
      const parsed = this.parser.transformScrapedTraining(st);
      const selected = latest.get(parsed.course);
      if (!selected || this.isPreferredLegacyAttempt(parsed, selected)) {
        latest.set(parsed.course, parsed);
      }
    }

    for (const parsed of latest.values()) {
      const stored = employee.trainings.filter(
        (training) => training.course === parsed.course,
      );
      const existing = stored[stored.length - 1];
      if (!existing) {
        employee.trainings.push(parsed);
        continue;
      }

      const incomingDate = trainingDate(parsed);
      if (stored.some((training) => trainingDate(training) > incomingDate))
        continue;
      if (
        parsed.course === Course.SelfAssessment &&
        !parsed.courseData &&
        !IN_PROGRESS_STATUSES.includes(existing.status)
      )
        continue;

      existing.status = parsed.status;
      if (parsed.courseData && trainingDate(existing) === incomingDate) {
        const previous = existing.courseData;
        parsed.courseData.bodyPartsDiscomfort ??= previous?.bodyPartsDiscomfort;
        // Legacy profiles may omit the start, but conflicting starts identify separate attempts.
        const previousStart = parseTrainingDate(existing.startedDate);
        const incomingStart = parseTrainingDate(parsed.startedDate);
        if (
          Number.isFinite(incomingDate) &&
          (previousStart === null ||
            incomingStart === null ||
            previousStart === incomingStart)
        ) {
          parsed.courseData.officeType ??= previous?.officeType ?? null;
          parsed.courseData.riskLevel ??= previous?.riskLevel ?? null;
        }
      }
      existing.startedDate = parsed.startedDate;
      existing.completedDate = parsed.completedDate;
      if (parsed.courseData) existing.courseData = parsed.courseData;
    }
  }

  private isPreferredLegacyAttempt(
    candidate: TransformedTraining,
    selected: TransformedTraining,
  ): boolean {
    if (
      candidate.course === Course.SelfAssessment &&
      !!candidate.courseData !== !!selected.courseData
    ) {
      return !!candidate.courseData;
    }
    return trainingDate(candidate) > trainingDate(selected);
  }
}
