import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { NotificationDispatchService } from '../notifications/notification-dispatch.service';
import { NotificationTemplateService } from '../notifications/notification-template.service';

const IST = { timeZone: 'Asia/Kolkata' } as const;

/** The later reminders, and the template each one sends. */
const DAY_REMINDERS = {
  day1: 'chat_unanswered_day1',
  day2: 'chat_unanswered_day2',
} as const;

const SIGN_OFF_WORDS = new Set(
  (
    'ok okay okie k thanks thank you u thx ty so very much a lot alot shukran shukriya ' +
    'jazak jazakallah jazakallahu allah khair khairan noted great perfect bye'
  ).split(' '),
);
/** "Ok thanks", "Shukran 🙏", "👍": ends the chat, nobody is waiting on an answer. */
const isSignOff = (text: string | null) =>
  !!text &&
  !/[?\d]/.test(text) &&
  (text.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).every((w) =>
    SIGN_OFF_WORDS.has(w),
  );

/**
 * A customer is waiting for a reply: remind the owner after 2+ hours, again
 * after a day, and a last time after two days. Not for a muted or blocked
 * chat, and daytime only.
 */
@Injectable()
export class ChatPushService {
  private readonly logger = new Logger(ChatPushService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly dispatch: NotificationDispatchService,
    private readonly templates: NotificationTemplateService,
  ) {}

  @Cron('15,45 9-21 * * *', IST)
  async remind(): Promise<void> {
    // Days first: each reminder holds off the 2-hour one for the same chat.
    await this.unansweredForDays();
    await this.unansweredForHours();
  }

  /**
   * One day and two days without a reply, once each. Counted from the first
   * message the owner hasn't answered, so a customer who asks again doesn't
   * start the clock over.
   */
  async unansweredForDays(): Promise<void> {
    const rows: {
      id: string;
      owner_id: string;
      customer_name: string | null;
      preview: string | null;
      texts: (string | null)[];
      replied_before: boolean;
      stage: keyof typeof DAY_REMINDERS;
    }[] = await this.dataSource.query(
      `WITH waiting AS (
         SELECT c.id, o.user_id AS owner_id, u.name AS customer_name,
                CASE WHEN last.deleted_at IS NULL THEN c.last_message_preview END AS preview,
                w.since, w.texts, r.at IS NOT NULL AS replied_before,
                CASE WHEN w.since > now() - interval '48 hours' THEN 'day1' ELSE 'day2' END AS stage
           FROM conversations c
           JOIN conversation_participants o
             ON o.conversation_id = c.id AND o.role = 'provider'
            AND o.is_active = true AND o.is_muted = false AND o.blocked_at IS NULL
           JOIN conversation_participants cu
             ON cu.conversation_id = c.id AND cu.role = 'customer' AND cu.blocked_at IS NULL
            AND cu.user_id = c.last_message_sender_id
           JOIN users u ON u.id = cu.user_id AND u.status = 'active'
           JOIN users ou ON ou.id = o.user_id AND ou.status = 'active'
           JOIN providers p
             ON p.user_id = o.user_id AND p.deleted_at IS NULL AND p.status IN ('active', 'unverified')
          CROSS JOIN LATERAL (
            SELECT max(m.created_at) AS at FROM messages m
             WHERE m.conversation_id = c.id AND m.sender_id = o.user_id
          ) r
          CROSS JOIN LATERAL (
            SELECT min(m.created_at) AS since, array_agg(m.content) AS texts FROM messages m
             WHERE m.conversation_id = c.id AND m.sender_id = cu.user_id AND m.deleted_at IS NULL
               AND (r.at IS NULL OR m.created_at > r.at)
          ) w
          CROSS JOIN LATERAL (
            SELECT m.deleted_at FROM messages m
             WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1
          ) last
          WHERE c.status = 'active'
            AND c.last_message_at > now() - interval '72 hours'
            AND w.since <= now() - interval '24 hours'
            AND w.since > now() - interval '72 hours'
       )
       SELECT id, owner_id, customer_name, preview, texts, replied_before, stage
         FROM waiting
        WHERE NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.user_id = waiting.owner_id AND n.data->>'slug' = 'chat_unanswered'
             AND n.data->>'conversationId' = waiting.id::text
             AND (n.created_at > now() - interval '12 hours'
                  OR (n.data->>'stage' = waiting.stage AND n.created_at > waiting.since))
        )
        LIMIT 300`,
    );
    let sent = 0;
    for (const r of rows) {
      if (r.replied_before && r.texts.every(isSignOff)) continue;
      const result = await this.dispatch
        .deliverTemplated(
          r.owner_id,
          DAY_REMINDERS[r.stage],
          {
            name: r.customer_name?.split(' ')[0] || 'A customer',
            excerpt:
              r.preview?.trim().slice(0, 80) ||
              'Open the chat to read their message',
          },
          {
            // Shared with the 2-hour and admin reminders, so none pile up.
            slug: 'chat_unanswered',
            stage: r.stage,
            conversationId: r.id,
            params: { conversationId: r.id },
          },
          'provider',
        )
        .catch(() => 'failed' as const);
      if (result === 'pushed' || result === 'inbox') sent++;
    }
    if (sent) this.logger.log(`Unanswered for 1-2 days, reminders: ${sent}`);
  }

  /** A few hours without a reply: once per chat, per day. */
  async unansweredForHours(): Promise<void> {
    if (!(await this.templates.isEnabled('chat_unanswered'))) return;
    const rows: {
      id: string;
      owner_id: string;
      customer_name: string;
      preview: string | null;
      last_at: Date;
    }[] = await this.dataSource.query(
      `SELECT c.id, o.user_id AS owner_id, u.name AS customer_name,
                c.last_message_preview AS preview, c.last_message_at AS last_at
           FROM conversations c
           JOIN conversation_participants o
             ON o.conversation_id = c.id AND o.role = 'provider'
            AND o.is_active = true AND o.is_muted = false AND o.blocked_at IS NULL
           JOIN conversation_participants cu
             ON cu.conversation_id = c.id AND cu.role = 'customer' AND cu.user_id = c.last_message_sender_id
           JOIN users u ON u.id = cu.user_id
          WHERE c.status = 'active'
            AND c.last_message_at < now() - interval '2 hours'
            AND c.last_message_at > now() - interval '24 hours'
            AND NOT EXISTS (
              SELECT 1 FROM notifications n
               WHERE n.user_id = o.user_id AND n.data->>'slug' = 'chat_unanswered'
                 AND n.data->>'conversationId' = c.id::text AND n.created_at > now() - interval '20 hours'
            )
          LIMIT 300`,
    );
    for (const r of rows) {
      const hours = Math.max(
        2,
        Math.round((Date.now() - new Date(r.last_at).getTime()) / 3_600_000),
      );
      await this.dispatch
        .sendTemplated(
          r.owner_id,
          'chat_unanswered',
          {
            name: r.customer_name?.split(' ')[0] || 'A customer',
            excerpt: (r.preview || '').slice(0, 80),
            ago: `${hours} hours`,
          },
          {
            slug: 'chat_unanswered',
            conversationId: r.id,
            params: { conversationId: r.id },
          },
          'provider',
        )
        .catch(() => false);
    }
    if (rows.length)
      this.logger.log(`Unanswered chat reminders: ${rows.length}`);
  }
}
