import { Migration } from "@mikro-orm/migrations";

/**
 * Persistent inbox (consumer deduplication) and transactional outbox.
 * Both are written in the same SQL transaction as the financial change.
 */
export class Migration20261201000300_inbox_and_outbox extends Migration {
  override name = "Migration20261201000300_inbox_and_outbox";

  override up(): void {
    this.addSql(`
      create table inbox_messages (
        consumer_name  text not null,
        message_id     text not null check (length(message_id) between 1 and 200),
        payload_hash   text not null,
        received_at    timestamptz not null,
        processed_at   timestamptz,
        constraint inbox_messages_pk primary key (consumer_name, message_id)
      );
    `);

    this.addSql(`
      create table outbox_messages (
        id               uuid primary key,
        aggregate_id     text not null,
        event_type       text not null,
        payload          jsonb not null,
        occurred_at      timestamptz not null,
        attempts         integer not null default 0 check (attempts >= 0),
        next_attempt_at  timestamptz,
        published_at     timestamptz,
        last_error       text
      );
    `);
    // Publishers scan only unpublished, due rows (FOR UPDATE SKIP LOCKED).
    this.addSql(`
      create index outbox_pending_due_idx on outbox_messages (next_attempt_at, occurred_at)
        where published_at is null;
    `);
  }

  override down(): void {
    this.addSql(`drop table if exists outbox_messages;`);
    this.addSql(`drop table if exists inbox_messages;`);
  }
}
