import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * B7 (SM 18/12/2026): text chat on a support case, one thread between the manager side and the customer and one
 * between the manager side and the technician. Separate from the booking conversations. Two new tables only;
 * nothing existing changes. Row level security is on with no policy, so the Supabase Data API roles see nothing.
 */
export class SupportCaseChat1797700000000 implements MigrationInterface {
  name = 'SupportCaseChat1797700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE support_case_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        case_id uuid NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
        channel varchar(16) NOT NULL CONSTRAINT ck_support_case_messages_channel CHECK (channel IN ('customer', 'technician')),
        sender_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sender_role varchar(16) NOT NULL CONSTRAINT ck_support_case_messages_sender_role
          CHECK (sender_role IN ('manager', 'customer', 'technician')),
        content text NOT NULL CONSTRAINT ck_support_case_messages_content CHECK (char_length(content) BETWEEN 1 AND 2000),
        client_message_id varchar(64) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX uq_support_case_messages_client
        ON support_case_messages (case_id, channel, sender_id, client_message_id);
      CREATE INDEX ix_support_case_messages_thread
        ON support_case_messages (case_id, channel, created_at DESC, id DESC);

      CREATE TABLE support_case_chat_reads (
        case_id uuid NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
        channel varchar(16) NOT NULL CONSTRAINT ck_support_case_chat_reads_channel CHECK (channel IN ('customer', 'technician')),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        last_read_at timestamptz NOT NULL,
        PRIMARY KEY (case_id, channel, user_id)
      );

      ALTER TABLE support_case_messages ENABLE ROW LEVEL SECURITY;
      ALTER TABLE support_case_chat_reads ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON support_case_messages, support_case_chat_reads FROM PUBLIC;
      DO $$ DECLARE role_name text; BEGIN FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON support_case_messages, support_case_chat_reads FROM %I', role_name);
        END IF;
      END LOOP; END $$;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM support_case_messages) THEN
          RAISE EXCEPTION 'Support case chat messages exist; rollback requires a reviewed forward migration';
        END IF;
      END $$;
      DROP TABLE support_case_chat_reads;
      DROP TABLE support_case_messages;
    `);
  }
}
