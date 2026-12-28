import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PopupAd } from '../entities/popup-ad.entity';
import {
  AdminPopupAdsController,
  PopupAdsController,
} from './popup-ads.controller';
import { PopupAdsService } from './popup-ads.service';

@Module({
  imports: [TypeOrmModule.forFeature([PopupAd])],
  controllers: [PopupAdsController, AdminPopupAdsController],
  providers: [PopupAdsService],
})
export class PopupAdsModule {}
