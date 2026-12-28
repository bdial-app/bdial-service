import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { UPLOAD_LIMITS } from '../common/image-processor';
import { CreatePopupAdDto, UpdatePopupAdDto } from './dto/popup-ad.dto';
import { PopupAdsService } from './popup-ads.service';

/** What the app calls. Public: people browse without signing in. */
@ApiTags('Popup Ads')
@Public()
@Controller('popup-ads')
export class PopupAdsController {
  constructor(private readonly service: PopupAdsService) {}

  @Get()
  @ApiOperation({ summary: 'Pop-up ads running today, in rotation order' })
  running() {
    return this.service.getRunning();
  }

  @Post(':id/view')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Count one time an ad was shown' })
  view(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.count(id, 'views');
  }

  @Post(':id/tap')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Count one tap on an ad' })
  tap(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.count(id, 'taps');
  }
}

@ApiTags('Admin - Popup Ads')
@ApiBearerAuth()
@Roles('admin')
@Controller('admin/popup-ads')
export class AdminPopupAdsController {
  constructor(private readonly service: PopupAdsService) {}

  @Get()
  @ApiOperation({ summary: 'Every pop-up ad with its views and taps' })
  list() {
    return this.service.list();
  }

  @Post()
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Add a pop-up ad' })
  @UseInterceptors(
    FileInterceptor('image', {
      storage: memoryStorage(),
      limits: UPLOAD_LIMITS,
    }),
  )
  create(
    @Body() dto: CreatePopupAdDto,
    @UploadedFile() image?: Express.Multer.File,
  ) {
    return this.service.create(dto, image);
  }

  @Patch(':id')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Change a pop-up ad' })
  @UseInterceptors(
    FileInterceptor('image', {
      storage: memoryStorage(),
      limits: UPLOAD_LIMITS,
    }),
  )
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePopupAdDto,
    @UploadedFile() image?: Express.Multer.File,
  ) {
    return this.service.update(id, dto, image);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a pop-up ad and its image' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(id);
  }
}
