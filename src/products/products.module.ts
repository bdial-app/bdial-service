import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { CatalogService } from './catalog.service';
import { Product, Provider, Review, Photo, ProviderCategory, ProviderOffer, SponsoredListing, SystemSetting } from '../entities';
import { BoostTrialService } from './boost-trial.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { AuthModule } from '../auth/auth.module';
import { UsersModule } from '../users/users.module';

@Module({
  imports: [AuthModule, UsersModule, NotificationsModule, TypeOrmModule.forFeature([Product, Provider, Review, Photo, ProviderCategory, ProviderOffer, SponsoredListing, SystemSetting])],
  controllers: [ProductsController],
  providers: [ProductsService, CatalogService, BoostTrialService],
  exports: [ProductsService, CatalogService, BoostTrialService],
})
export class ProductsModule {}
