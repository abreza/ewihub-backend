import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ConfigModule } from '@nestjs/config';
import { Organization, OrganizationSchema } from './schemas/organization.schema';
import { Employee, EmployeeSchema } from '../employee/schemas/employee.schema';
import { OrganizationService } from './organization.service';
import { OrganizationController } from './organization.controller';
import { OrganizationSeedService } from './seed/organization-seed.service';
import { EwihubScraperService } from './ewihub-scraper.service';
import { EwihubSyncJobsService } from './ewihub-sync-jobs.service';
import { EwihubSyncJob, EwihubSyncJobSchema } from './schemas/ewihub-sync-job.schema';
import { UserModule } from '../user/user.module';

@Module({
  imports: [
    ConfigModule,
    UserModule,
    MongooseModule.forFeature([
      { name: Organization.name, schema: OrganizationSchema },
      { name: Employee.name, schema: EmployeeSchema },
      { name: EwihubSyncJob.name, schema: EwihubSyncJobSchema },
    ]),
  ],
  controllers: [OrganizationController],
  providers: [OrganizationService, OrganizationSeedService, EwihubScraperService, EwihubSyncJobsService],
  exports: [OrganizationService],
})
export class OrganizationModule { }
