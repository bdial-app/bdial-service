import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Query,
  Body,
  Request,
  ParseUUIDPipe,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseFilePipe,
  MaxFileSizeValidator,
  FileTypeValidator,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiOperation,
  ApiTags,
  ApiBearerAuth,
  ApiConsumes,
  ApiBody,
} from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ProductsService } from './products.service';
import { CatalogService } from './catalog.service';
import { BoostTrialService } from './boost-trial.service';
import { CreateProductDto, UpdateProductDto } from './dto/product.dto';
import { CatalogBrowseDto, CatalogShelvesDto, SimilarProductsDto } from './dto/catalog.dto';
import { Public } from '../common/decorators/public.decorator';
import { memoryStorage } from 'multer';
import { MAX_UPLOAD_BYTES, UPLOAD_LIMITS } from '../common/image-processor';

/** Lets guests through; signed-in callers get `req.user` for personalisation. */
class OptionalJwtGuard extends AuthGuard('jwt') {
  handleRequest(err: any, user: any) {
    return user || null;
  }
}

@ApiTags('Products')
@Controller('products')
export class ProductsController {
  constructor(
    private readonly productsService: ProductsService,
    private readonly catalogService: CatalogService,
    private readonly boostTrial: BoostTrialService,
  ) {}

  // Catalog routes are declared before `:id` so they never reach the UUID pipe.

  @Get('catalog/shelves')
  @Public()
  @UseGuards(OptionalJwtGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Storefront for products or services: category chips and curated shelves' })
  getCatalogShelves(@Query() dto: CatalogShelvesDto, @Request() req) {
    return this.catalogService.getShelves(dto, req.user?.id ?? null);
  }

  @Get('catalog/browse')
  @Public()
  @ApiOperation({ summary: 'Paginated product or service grid with sort and filters' })
  browseCatalog(@Query() dto: CatalogBrowseDto) {
    return this.catalogService.browse(dto);
  }

  @Get('catalog/seller/:providerId')
  @Public()
  @ApiOperation({ summary: "One business's whole catalogue — products and services, grouped by category" })
  getSellerCatalogue(@Param('providerId', ParseUUIDPipe) providerId: string) {
    return this.catalogService.getSellerCatalogue(providerId);
  }

  // Before ':id', which would otherwise take "mine" as a product id.
  @Get('mine')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary:
      "The signed-in owner's whole catalogue, hidden items included (the public page shows only visible ones)",
  })
  findMine(@Request() req: { user: { id: string } }) {
    return this.productsService.findMine(req.user.id);
  }

  @Get('mine/boost-trial')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary:
      "The free first boost earned by listing priced items: whether it's on offer, progress towards it, and the trial once earned",
  })
  boostTrialStatus(@Request() req: { user: { id: string } }) {
    return this.boostTrial.statusForUser(req.user.id);
  }

  @Post('mine/boost-trial/claim')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({
    summary:
      'Start the free first boost for an owner who already qualifies (it also starts by itself on the catalogue save that qualifies)',
  })
  claimBoostTrial(@Request() req: { user: { id: string } }) {
    return this.boostTrial.claimForUser(req.user.id);
  }

  @Get(':id/similar')
  @Public()
  @ApiOperation({ summary: 'Similar items of the same type from other businesses' })
  getSimilar(@Param('id', ParseUUIDPipe) id: string, @Query() dto: SimilarProductsDto) {
    return this.catalogService.getSimilar(id, dto);
  }

  @Get(':id')
  @Public()
  @ApiOperation({ summary: 'Get product detail' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.findOne(id);
  }

  @Post('upload-image')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Upload a product image (max 25 MB, auto-compressed to WebP)' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
      },
    },
  })
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: UPLOAD_LIMITS }))
  uploadImage(
    @Request() req,
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: MAX_UPLOAD_BYTES }), // the server shrinks it
          new FileTypeValidator({ fileType: /^image\/(jpeg|jpg|png|webp)$/ }),
        ],
      }),
    )
    file: Express.Multer.File,
  ) {
    return this.productsService.uploadImage(req.user.id, file);
  }

  @Post()
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Create a product for a listing' })
  create(@Request() req, @Body() dto: CreateProductDto) {
    return this.productsService.create(req.user.id, dto);
  }

  @Patch(':id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Update a product' })
  update(
    @Request() req,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.productsService.update(req.user.id, id, dto);
  }

  @Delete(':id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Delete a product' })
  remove(@Request() req, @Param('id', ParseUUIDPipe) id: string) {
    return this.productsService.remove(req.user.id, id);
  }
}
