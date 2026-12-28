import { MigrationInterface, QueryRunner } from 'typeorm';

/** Paid pop-up ads: one new table, nothing else is touched. */
export class PopupAds1783100000000 implements MigrationInterface {
  name = 'PopupAds1783100000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "popup_ads" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "advertiser" varchar(120) NOT NULL,
        "image_url" varchar(500) NOT NULL,
        "link_url" varchar(500),
        "is_active" boolean NOT NULL DEFAULT true,
        "starts_on" date,
        "ends_on" date,
        "views" int NOT NULL DEFAULT 0,
        "taps" int NOT NULL DEFAULT 0,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "popup_ads"`);
  }
}
