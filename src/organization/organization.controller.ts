import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  Header,
  HttpCode,
  HttpStatus,
  FileTypeValidator,
  MaxFileSizeValidator,
  ParseFilePipe,
  UploadedFile,
  UseInterceptors,
  SetMetadata,
  ForbiddenException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
  ApiProperty,
  ApiBody,
  ApiConsumes,
} from '@nestjs/swagger';
import { OrganizationService } from './organization.service';
import { EwihubSyncJobsService } from './ewihub-sync-jobs.service';
import { CreateOrganizationDto } from './dto/create-organization.dto';
import { UpdateOrganizationDto } from './dto/update-organization.dto';
import { AddOrgUserDto, UpdateOrgUserDto } from './dto/org-user.dto';
import { SyncEwihubDto } from './dto/sync-ewihub.dto';
import {
  OrganizationDetailRo,
  OrganizationListItemRo,
} from './dto/organization.ro';
import { SyncJobRo } from './dto/sync-job.ro';
import { UserRo } from '../user/dto/user.ro';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../auth/guards/admin.guard';
import { OrgMemberGuard } from '../auth/guards/org-member.guard';
import { SKIP_ADMIN_GUARD_KEY } from '../auth/guards/admin.guard';
import { IdDto } from '../common/dto/id.dto';
import { IsMongoId } from 'class-validator';
import { FileInterceptor } from '@nestjs/platform-express';
import { SeedResultRo } from './dto/seed-result.ro';
import { OrganizationSeedService } from './seed/organization-seed.service';
import { CurrentUser, CurrentUserType } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../user/schemas/user.schema';

class EwihubSyncJobParams extends IdDto {
  @ApiProperty()
  @IsMongoId()
  jobId: string;
}

@ApiTags('Organizations')
@ApiBearerAuth()
@Controller('organizations')
@UseGuards(JwtAuthGuard, AdminGuard)
export class OrganizationController {
  constructor(
    private readonly organizationService: OrganizationService,
    private readonly ewihubSyncJobsService: EwihubSyncJobsService,
    private readonly seedService: OrganizationSeedService,
  ) { }

  @Post()
  @ApiOperation({ summary: 'Create a new organization' })
  @ApiResponse({ status: 201, type: OrganizationDetailRo })
  @ApiResponse({ status: 409, description: 'Abbreviation already exists' })
  async create(
    @Body() dto: CreateOrganizationDto,
  ): Promise<OrganizationDetailRo> {
    return this.organizationService.create(dto);
  }

  @Get()
  @ApiOperation({ summary: 'List all organizations' })
  @ApiResponse({ status: 200, type: [OrganizationListItemRo] })
  async findAll(): Promise<OrganizationListItemRo[]> {
    return this.organizationService.findAll();
  }

  @Get(':id')
  @SetMetadata(SKIP_ADMIN_GUARD_KEY, true)
  @UseGuards(OrgMemberGuard)
  @ApiOperation({ summary: 'Get organization detail by ID' })
  @ApiResponse({ status: 200, type: OrganizationDetailRo })
  @ApiResponse({ status: 404, description: 'Organization not found' })
  async findOne(
    @Param() { id }: IdDto,
    @CurrentUser() user: CurrentUserType,
  ): Promise<OrganizationDetailRo> {
    if (user.role === UserRole.OrgUser && user.organizationId !== id) {
      throw new ForbiddenException('You can only access your own organization');
    }

    return this.organizationService.findOne(id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update organization' })
  @ApiResponse({ status: 200, type: OrganizationDetailRo })
  @ApiResponse({ status: 404, description: 'Organization not found' })
  async update(
    @Param() { id }: IdDto,
    @Body() dto: UpdateOrganizationDto,
  ): Promise<OrganizationDetailRo> {
    return this.organizationService.update(id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete organization' })
  @ApiResponse({ status: 200, description: 'Organization deleted' })
  @ApiResponse({ status: 404, description: 'Organization not found' })
  async remove(@Param() { id }: IdDto): Promise<void> {
    return this.organizationService.remove(id);
  }

  @Post(':id/regenerate-api-key')
  @ApiOperation({ summary: 'Regenerate API key for organization' })
  @ApiResponse({ status: 200, type: OrganizationDetailRo })
  async regenerateApiKey(
    @Param() { id }: IdDto,
  ): Promise<OrganizationDetailRo> {
    return this.organizationService.regenerateApiKey(id);
  }

  @Get(':id/users')
  @ApiOperation({ summary: 'List users of an organization' })
  @ApiResponse({ status: 200, type: [UserRo] })
  async getUsers(@Param() { id }: IdDto): Promise<UserRo[]> {
    return this.organizationService.getOrgUsers(id);
  }

  @Post(':id/users')
  @ApiOperation({ summary: 'Add a user to organization' })
  @ApiResponse({ status: 201, type: UserRo })
  @ApiResponse({ status: 409, description: 'Email or username already exists' })
  async addUser(
    @Param() { id }: IdDto,
    @Body() dto: AddOrgUserDto,
  ): Promise<UserRo> {
    return this.organizationService.addUser(id, dto);
  }

  @Patch(':id/users/:userId')
  @ApiOperation({ summary: 'Update an organization user' })
  @ApiParam({ name: 'userId' })
  @ApiResponse({ status: 200, type: UserRo })
  async updateUser(
    @Param() { id }: IdDto,
    @Param('userId') userId: string,
    @Body() dto: UpdateOrgUserDto,
  ): Promise<UserRo> {
    return this.organizationService.updateUser(id, userId, dto);
  }

  @Delete(':id/users/:userId')
  @ApiOperation({ summary: 'Remove an organization user' })
  @ApiParam({ name: 'userId' })
  @ApiResponse({ status: 200, description: 'User removed' })
  async removeUser(
    @Param() { id }: IdDto,
    @Param('userId') userId: string,
  ): Promise<void> {
    return this.organizationService.removeUser(id, userId);
  }

  @Post(':id/sync-ewihub-super-admin')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Queue an employee sync from ewihub.com using the configured admin account',
    description:
      'The background job uses a temporary organization user. Returns an existing job if a sync is already active.',
  })
  @ApiResponse({ status: 202, type: SyncJobRo })
  @ApiResponse({ status: 400, description: 'Admin credentials not configured' })
  @ApiResponse({ status: 404, description: 'Organization not found' })
  async syncFromEwihubSuperAdmin(
    @Param() { id }: IdDto,
  ): Promise<SyncJobRo> {
    return this.ewihubSyncJobsService.enqueue(id);
  }

  @Post(':id/sync-ewihub')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Queue an employee sync from ewihub.com',
    description:
      'The background job uses the supplied organization user credentials. Returns an existing job if a sync is already active.',
  })
  @ApiResponse({ status: 202, type: SyncJobRo })
  @ApiResponse({ status: 404, description: 'Organization not found' })
  async syncFromEwihub(
    @Param() { id }: IdDto,
    @Body() dto: SyncEwihubDto,
  ): Promise<SyncJobRo> {
    return this.ewihubSyncJobsService.enqueue(id, dto);
  }

  @Get(':id/sync-ewihub/latest')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Get the active or most recent EWI Hub sync for an organization' })
  @ApiResponse({ status: 200, type: SyncJobRo })
  @ApiResponse({ status: 404, description: 'EWI Hub sync job not found' })
  getLatestEwihubSync(@Param() { id }: IdDto): Promise<SyncJobRo> {
    return this.ewihubSyncJobsService.getLatest(id);
  }

  @Get(':id/sync-ewihub/:jobId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Get the progress and result of an EWI Hub sync job' })
  @ApiResponse({ status: 200, type: SyncJobRo })
  @ApiResponse({ status: 404, description: 'EWI Hub sync job not found' })
  getEwihubSync(@Param() params: EwihubSyncJobParams): Promise<SyncJobRo> {
    return this.ewihubSyncJobsService.getJob(params.id, params.jobId);
  }

  @Post('seed')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file'))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Seed organizations from a JSON file upload' })
  @ApiBody({
    description: 'JSON file containing an array of organization seed objects',
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
        },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 200, type: SeedResultRo })
  @ApiResponse({ status: 400, description: 'Invalid JSON or missing file' })
  async seedFromFile(
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: 5 * 1024 * 1024 }), // 5 MB
          new FileTypeValidator({
            fileType: 'application/json', skipMagicNumbersValidation: true,
          }),
        ],
      }),
    )
    file: Express.Multer.File,
  ): Promise<SeedResultRo> {
    const data = JSON.parse(file.buffer.toString('utf-8'));
    return this.seedService.seedFromData(data);
  }
}
