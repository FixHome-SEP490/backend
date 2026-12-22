/**
 * V6 CHAT-01: one read cursor semantics for the chat, the inbox and the case list. The cursor is the pair
 * (last_read_at, last_read_message_id) in the order the thread is listed (created_at, id). A NULL message id means
 * "everything at or before last_read_at" (old rows, older apps). A message is unread when it sorts after the cursor.
 * `m` is the support_case_messages alias, `r` the support_case_chat_reads alias (LEFT JOIN; no row = nothing read).
 */
export const unreadAfterCursor = (m: string, r: string) =>
  `(${r}.last_read_at IS NULL OR ${m}.created_at > ${r}.last_read_at`
  + ` OR (${m}.created_at = ${r}.last_read_at AND ${r}.last_read_message_id IS NOT NULL AND ${m}.id > ${r}.last_read_message_id))`;

/** Sort key of a cursor: a NULL message id ranks after every message of that instant. */
const MAX_UUID = "'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid";
const key = (at: string, id: string) => `(${at}, COALESCE(${id}, ${MAX_UUID}))`;

/**
 * Upsert that only moves the cursor forward. With $5 (a message of this thread) the cursor is set from that row in SQL,
 * so the database timestamp keeps its microseconds (a JavaScript Date would round it down and the message would stay
 * unread). Without it the cursor is $4 (the server clock) with no message id. Params: case, channel, user, at, message.
 */
export const MOVE_READ_CURSOR_SQL = `
  INSERT INTO support_case_chat_reads (case_id, channel, user_id, last_read_at, last_read_message_id)
  SELECT $1::uuid, $2::varchar, $3::uuid, COALESCE(m.created_at, $4::timestamptz), m.id
    FROM (SELECT 1) one
    LEFT JOIN support_case_messages m ON m.id = $5::uuid AND m.case_id = $1::uuid AND m.channel = $2::varchar
  ON CONFLICT (case_id, channel, user_id) DO UPDATE SET
    last_read_at = CASE WHEN ${key('EXCLUDED.last_read_at', 'EXCLUDED.last_read_message_id')}
        > ${key('support_case_chat_reads.last_read_at', 'support_case_chat_reads.last_read_message_id')}
      THEN EXCLUDED.last_read_at ELSE support_case_chat_reads.last_read_at END,
    last_read_message_id = CASE WHEN ${key('EXCLUDED.last_read_at', 'EXCLUDED.last_read_message_id')}
        > ${key('support_case_chat_reads.last_read_at', 'support_case_chat_reads.last_read_message_id')}
      THEN EXCLUDED.last_read_message_id ELSE support_case_chat_reads.last_read_message_id END
  RETURNING last_read_at, last_read_message_id`;
