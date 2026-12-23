import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { config } from './config.js';
let instance = null;
const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'mock',
  config_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'disconnected',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  name TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  avatar TEXT,
  note TEXT,
  UNIQUE(account_id, wa_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  wa_chat_id TEXT NOT NULL,
  target_lang TEXT NOT NULL DEFAULT 'zh',
  unread INTEGER NOT NULL DEFAULT 0,
  read_rowid INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  is_group INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER NOT NULL,
  UNIQUE(account_id, wa_chat_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  wa_message_id TEXT,
  direction TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'text',
  text TEXT NOT NULL,
  translation TEXT,
  translated_lang TEXT,
  sender_name TEXT,
  sender_id TEXT,
  status TEXT NOT NULL DEFAULT 'sent',
  created_at INTEGER NOT NULL,
  raw TEXT,
  forwarded INTEGER NOT NULL DEFAULT 0
);CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_wa ON messages(account_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
-- Per-recipient delivery/read state for sent messages (group members and
-- played voice notes). message.ack only carries the aggregate tick; this table
-- keeps "A delivered, B read" available to the receipt sheet.
CREATE TABLE IF NOT EXISTS message_receipts (
  message_id TEXT NOT NULL,
  participant TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, participant)
);
CREATE INDEX IF NOT EXISTS idx_message_receipts_message ON message_receipts(message_id);
CREATE INDEX IF NOT EXISTS idx_conversations_contact ON conversations(contact_id);
CREATE TABLE IF NOT EXISTS ai_configs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  temperature REAL NOT NULL DEFAULT 0.2,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  body_zh TEXT,
  category TEXT NOT NULL DEFAULT '通用',
  lang TEXT NOT NULL DEFAULT 'zh',
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS translate_cache (
  key TEXT PRIMARY KEY,
  translated TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sync_jobs (
  conversation_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deleted_conversations (
  account_id TEXT NOT NULL,
  wa_chat_id TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  PRIMARY KEY(account_id, wa_chat_id)
);
CREATE TABLE IF NOT EXISTS local_labels (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  color INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_local_labels (
  conversation_id TEXT NOT NULL,
  label_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(conversation_id, label_id)
);
CREATE INDEX IF NOT EXISTS idx_local_labels_account ON local_labels(account_id);
CREATE INDEX IF NOT EXISTS idx_conv_local_labels_label ON conversation_local_labels(label_id);

-- 群发：内容 / 变量配置 / 发送记录 / 明细
CREATE TABLE IF NOT EXISTS bulk_contents (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  media_name TEXT,
  media_mime TEXT,
  media_path TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bulk_contents_account ON bulk_contents(account_id);
CREATE TABLE IF NOT EXISTS bulk_variables (
  account_id TEXT PRIMARY KEY,
  letters_len INTEGER NOT NULL DEFAULT 6,
  digits_len INTEGER NOT NULL DEFAULT 6,
  alnum_len INTEGER NOT NULL DEFAULT 8,
  emoji_count INTEGER NOT NULL DEFAULT 1,
  emojis TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bulk_records (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  interval_min INTEGER NOT NULL,
  interval_max INTEGER NOT NULL,
  contents TEXT NOT NULL,
  targets_total INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bulk_records_account ON bulk_records(account_id, started_at);
CREATE TABLE IF NOT EXISTS bulk_record_items (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  wa_chat_id TEXT NOT NULL,
  contact_name TEXT,
  content_index INTEGER NOT NULL DEFAULT 0,
  text_sent TEXT,
  has_media INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  wait INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bulk_record_items_record ON bulk_record_items(record_id, sent_at);
CREATE TABLE IF NOT EXISTS staff_users (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  login_key TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS template_groups (
  name TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  session_id TEXT PRIMARY KEY,
  role TEXT NOT NULL DEFAULT 'admin',
  account_id TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  staff_user_id TEXT,
  created_at INTEGER NOT NULL
);
-- Administrative actions worth keeping after the fact (who changed what,
-- when). Values of secrets are never written here, only their field names.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT,
  role TEXT,
  account_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
CREATE TABLE IF NOT EXISTS staff_settings (
  staff_user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (staff_user_id, key)
);
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
`;
/**
 * Full-text index over message bodies and translations.
 *
 * Uses the `trigram` tokenizer on purpose: the default (unicode61) treats a
 * whole Chinese sentence as one token, so searching a fragment of it returns
 * nothing. Trigram does substring matching and works for CJK, Thai, etc.
 * Created after the tables (`migrate` does it) because it triggers on both
 * `text` and `translation`, which older databases only get via ALTER TABLE.
 */
const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text, translation, content='messages', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text, translation) VALUES (new.rowid, new.text, new.translation);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, translation) VALUES ('delete', old.rowid, old.text, old.translation);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF text, translation ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, translation) VALUES ('delete', old.rowid, old.text, old.translation);
  INSERT INTO messages_fts(rowid, text, translation) VALUES (new.rowid, new.text, new.translation);
END;
`;
/** True once `messages_fts` exists and can be queried. */
let ftsReady = false;
export function hasFts() {
    return ftsReady;
}
export function getDb() {
    if (instance)
        return instance;
    const db = new DatabaseSync(path.join(config.dataDir, 'wa-crm.db'));
    db.exec('PRAGMA busy_timeout = 3000');
    // WAL + NORMAL avoids an fsync on every single autocommit write (each webhook
    // message runs several), while still being crash-safe against an app crash
    // (only an OS/power loss can roll back the last transaction). This noticeably
    // shortens message ingest on cloud disks.
    try {
        db.exec('PRAGMA synchronous = NORMAL');
    }
    catch {
        /* default FULL still works */
    }
    db.exec(SCHEMA);
    migrate(db);
    instance = db;
    seedIfEmpty(db);
    return db;
}
/** Adds columns introduced after the first release (SQLite has no IF NOT EXISTS for columns). */
function migrate(db) {
    const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    const add = (table, column, ddl) => {
        if (!columns(table).includes(column))
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    };
    add('messages', 'sender_name', 'TEXT');
    add('messages', 'sender_id', 'TEXT');
    add('messages', 'reaction', 'TEXT');
    // v0.9.88: per-sender reaction map ({ senderId: emoji }) so several people
    // reacting to one message do not overwrite each other (groups, and 1:1 with
    // both sides reacting).
    add('messages', 'reactions_json', 'TEXT');
    add('messages', 'transcript', 'TEXT');
    add('messages', 'transcript_translation', 'TEXT');
    add('messages', 'starred', 'INTEGER NOT NULL DEFAULT 0');
    add('messages', 'wa_chat_id', 'TEXT');
    add('messages', 'filename', 'TEXT');
    add('messages', 'mimetype', 'TEXT');
    // auth_sessions predates the revoked flag; older installs get the column here.
    add('auth_sessions', 'revoked', 'INTEGER NOT NULL DEFAULT 0');
    add('auth_sessions', 'staff_user_id', 'TEXT');
    // Templates carry an owner: 'admin' or the staff id that created them, so
    // staff-written scripts sync into the admin's view grouped per employee.
    add('templates', 'owner', "TEXT NOT NULL DEFAULT 'admin'");
    // Archived accounts (admin "backup"): data stays until the backup is purged.
    add('accounts', 'archived', 'INTEGER NOT NULL DEFAULT 0');
    add('accounts', 'archived_at', 'INTEGER');
    // Manual backups are full copies of one account under a new archived account
    // row. This column keeps the snapshot options/counts/timestamps; NULL means
    // the legacy "account deleted -> archived" backup.
    add('accounts', 'backup_meta', 'TEXT');
    // One-time repair: OpenWA/Baileys mislabels some documents (PDF, zip…) as
    // voice notes. The giveaway is a document placeholder on an audio-typed row.
    // Real voice notes carry '[语音]' or a transcript instead.
    try {
        db.exec("UPDATE messages SET type = 'document' WHERE type IN ('audio','voice','ptt') AND text = '[文件]'");
        db.exec("UPDATE messages SET type = 'audio' WHERE type = 'document' AND text = '[语音]'");
    }
    catch {
        /* repair is best effort */
    }
    add('conversations', 'is_group', 'INTEGER NOT NULL DEFAULT 0');
    add('conversations', 'draft_lang', 'TEXT');
    add('conversations', 'muted', 'INTEGER NOT NULL DEFAULT 0');
    add('conversations', 'archived', 'INTEGER NOT NULL DEFAULT 0');
    add('conversations', 'sync_status', 'TEXT');
    add('conversations', 'sync_total', 'INTEGER NOT NULL DEFAULT 0');
    add('conversations', 'sync_fetched', 'INTEGER NOT NULL DEFAULT 0');
    add('conversations', 'last_synced_at', 'INTEGER');
    add('conversations', 'mute_expiration', 'INTEGER NOT NULL DEFAULT 0');
    add('conversations', 'chat_updated_at', 'INTEGER NOT NULL DEFAULT 0');
    // v0.9.97: read watermark (highest inbound rowid already read) so background
    // catch-up polls can tell an unread new message from one already read.
    add('conversations', 'read_rowid', 'INTEGER NOT NULL DEFAULT 0');
    try {
        db.exec(`UPDATE conversations
                SET read_rowid = COALESCE((SELECT MAX(m.rowid) FROM messages m
                                           WHERE m.conversation_id = conversations.id AND m.direction = 'in'), 0)
              WHERE read_rowid = 0 AND unread = 0`);
    }
    catch {
        /* migration is best effort */
    }
    add('contacts', 'note', 'TEXT');
    add('contacts', 'verified_name', 'TEXT');
    add('contacts', 'is_business', 'INTEGER NOT NULL DEFAULT 0');
    add('contacts', 'push_name', 'TEXT');
    add('contacts', 'username', 'TEXT');
    add('contacts', 'about', 'TEXT');
    add('contacts', 'is_my_contact', 'INTEGER NOT NULL DEFAULT 0');
    add('contacts', 'lid', 'TEXT');
    // v0.9.86: contact language auto-detection. 'auto' rows follow the language
    // the customer writes in; editing the contact language marks it 'manual'.
    add('contacts', 'language_source', "TEXT NOT NULL DEFAULT 'auto'");
    add('contacts', 'language_checked_at', 'INTEGER');
    try {
        // Contacts that already had a non-default language before this column
        // existed were set by hand; never overwrite those automatically.
        db.exec("UPDATE contacts SET language_source = 'manual' WHERE language IS NOT NULL AND language != '' AND language != 'en'");
    }
    catch {
        /* migration is best effort */
    }
    add('messages', 'sender_phone', 'TEXT');
    add('messages', 'mentions_json', 'TEXT');
    add('messages', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
    add('messages', 'forwarded', 'INTEGER NOT NULL DEFAULT 0');
    // v0.9.72: quoted replies (WhatsApp "reply to"), both inbound and outbound.
    add('messages', 'reply_to_wa_id', 'TEXT');
    add('messages', 'reply_to_text', 'TEXT');
    // v0.9.23: 群发明细补记实际随机的间隔秒数
    add('bulk_record_items', 'wait', 'INTEGER NOT NULL DEFAULT 0');
    // v0.9.27: 话术双语文案（对齐 WhatsApp 插件：英文发送 + 中文对照显示）
    add('templates', 'body_zh', 'TEXT');
    // v0.9.31: settings 补 updated_at（通讯录每日自动刷新的计时用）
    add('settings', 'updated_at', 'INTEGER NOT NULL DEFAULT 0');
    // Indexes on columns added above must be created *after* the ALTER TABLEs,
    // otherwise a fresh database fails with "no such column".
    try {
        db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_lid ON contacts(account_id, lid)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_messages_account_chat ON messages(account_id, wa_chat_id, created_at)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_messages_account_created ON messages(account_id, created_at)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_conversations_account_last ON conversations(account_id, last_message_at)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_templates_owner ON templates(owner)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_staff_users_account ON staff_users(account_id)');
        db.prepare("INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (1, 'baseline+2026-12', ?)").run(Date.now());
    }
    catch {
        /* index creation is best effort */
    }
    // Older builds stored documents that OpenWA mislabelled as voice notes as
    // audio. Repair them once on boot so an XLSX/ZIP stops rendering as a player.
    try {
        const audioExt = /\.(ogg|oga|opus|mp3|m4a|aac|wav|amr|webm|flac|mpeg|mpga)$/i;
        const anyExt = /\.[A-Za-z0-9]{1,8}$/;
        const rows = db
            .prepare("SELECT id, filename, mimetype, text FROM messages WHERE type IN ('audio', 'voice', 'ptt')")
            .all();
        const fix = db.prepare('UPDATE messages SET type = ?, text = ? WHERE id = ?');
        for (const row of rows) {
            const filename = String(row.filename ?? '').trim();
            const mimetype = String(row.mimetype ?? '').trim();
            const caption = String(row.text ?? '').trim();
            // The filename wins: OpenWA reports audio/ogg for XLSX/ZIP too, so the
            // MIME alone must never keep a document classified as a voice note.
            let audio;
            if (filename)
                audio = audioExt.test(filename) || !anyExt.test(filename);
            else if (caption && !/^\[[^\]]{1,12}\]$/.test(caption))
                audio = audioExt.test(caption) || !anyExt.test(caption);
            else
                audio = !mimetype || /^audio\//i.test(mimetype);
            if (!audio) {
                const text = /^\[[^\]]{1,12}\]$/.test(caption) ? '[文件]' : row.text;
                fix.run('document', text, row.id);
            }
        }
    }
    catch {
        /* best effort */
    }
    // Full-text index: built over the final columns, and repaired on every boot
    // if its index is missing or out of sync.
    //
    // IMPORTANT: on an external-content FTS5 table, `SELECT COUNT(*) FROM
    // messages_fts` reads the *content* table, so it reports the message count
    // even when the index itself is empty. The old code used it as the backfill
    // signal, skipped the rebuild, and then the first `UPDATE messages SET
    // translation = ...` made the update trigger ask FTS5 to delete a row that
    // was never indexed — SQLite answered `database disk image is malformed`.
    // The docsize shadow table is index-side and tells the truth.
    try {
        db.exec(FTS_SCHEMA);
        const total = db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
        let indexed = -1;
        try {
            indexed = db.prepare('SELECT COUNT(*) AS n FROM messages_fts_docsize').get().n;
        }
        catch {
            indexed = -1;
        }
        let needRebuild = indexed !== total;
        if (!needRebuild && total > 0) {
            // Detect a populated-but-corrupt index (e.g. the failure mode above).
            try {
                db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
            }
            catch {
                needRebuild = true;
            }
        }
        if (needRebuild)
            db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
        ftsReady = true;
    }
    catch {
        // Never leave the update/delete triggers pointing at a broken index: they
        // would fail every translation or edit. Drop them so LIKE search is used.
        try {
            db.exec('DROP TRIGGER IF EXISTS messages_fts_ai');
            db.exec('DROP TRIGGER IF EXISTS messages_fts_ad');
            db.exec('DROP TRIGGER IF EXISTS messages_fts_au');
        }
        catch {
            /* best effort */
        }
        ftsReady = false;
    }
}
function seedIfEmpty(db) {
    // Demo data (mock account + sample chats + sample scripts) must be opted in:
    // an accidental mock account also enables /api/dev/simulate. Set SEED_DEMO=1
    // for local development/demo only.
    if (process.env.SEED_DEMO !== '1')
        return;
    const row = db.prepare('SELECT COUNT(*) AS n FROM accounts').get();
    if (row.n > 0)
        return;
    const now = Date.now();
    const ins = (sql, ...params) => db.prepare(sql).run(...params);
    ins('INSERT INTO accounts (id, name, provider, config_json, status, created_at) VALUES (?,?,?,?,?,?)', 'acc-demo', '演示账号', 'mock', '{}', 'connected', now);
    const contacts = [
        ['ct-ana', '5511987654321', 'Ana Souza', 'pt'],
        ['ct-mike', '14155550123', 'Mike Brown', 'en'],
        ['ct-lukas', '4915112345678', 'Lukas Weber', 'de'],
        ['ct-rina', '6281234567890', 'Rina Putri', 'id'],
    ];
    for (const [id, wa, name, lang] of contacts) {
        ins('INSERT INTO contacts (id, account_id, wa_id, name, language, avatar) VALUES (?,?,?,?,?,NULL)', id, 'acc-demo', wa, name, lang);
    }
    const convs = [
        ['conv-ana', 'ct-ana', '5511987654321@c.us', 1, 0, now - 4 * 60 * 1000],
        ['conv-mike', 'ct-mike', '14155550123@c.us', 0, 1, now - 42 * 60 * 1000],
        ['conv-lukas', 'ct-lukas', '4915112345678@c.us', 2, 0, now - 3 * 3600 * 1000],
        ['conv-rina', 'ct-rina', '6281234567890@c.us', 0, 0, now - 26 * 3600 * 1000],
    ];
    for (const [id, ct, waChat, unread, pinned, lastAt] of convs) {
        ins('INSERT INTO conversations (id, account_id, contact_id, wa_chat_id, target_lang, unread, pinned, last_message_at) VALUES (?,?,?,?,?,?,?,?)', id, 'acc-demo', ct, waChat, 'zh', unread, pinned, lastAt);
    }
    const msgs = [
        ['m-a1', 'conv-ana', 'in', 'Olá! Vocês têm o produto em estoque?', '您好！你们这个产品有现货吗？', now - 18 * 60 * 1000, 1],
        ['m-a2', 'conv-ana', 'out', 'Temos sim, quantas unidades você precisa?', '有的，您需要多少件？', now - 12 * 60 * 1000, 1],
        ['m-a3', 'conv-ana', 'in', 'Preciso de 200 unidades. Qual o prazo de entrega?', '我需要 200 件，交货期多久？', now - 4 * 60 * 1000, 0],
        ['m-b1', 'conv-mike', 'in', "Hi, what's the lead time for 500 units?", '你好，500 件的交货期是多久？', now - 55 * 60 * 1000, 1],
        ['m-b2', 'conv-mike', 'out', 'About 15 working days after deposit.', '定金后约 15 个工作日。', now - 42 * 60 * 1000, 1],
        ['m-c1', 'conv-lukas', 'in', 'Wie viel kostet der Versand nach Deutschland?', '发到德国的运费是多少？', now - 4 * 3600 * 1000, 1],
        ['m-c2', 'conv-lukas', 'in', 'Und wie lange dauert die Lieferung?', '那交货要多久？', now - 3 * 3600 * 1000, 0],
        ['m-d1', 'conv-rina', 'in', 'Apakah bisa dikirim ke Jakarta minggu ini?', '这周能发到雅加达吗？', now - 26 * 3600 * 1000, 1],
    ];
    for (const [id, convId, dir, text, translation, at, read] of msgs) {
        ins('INSERT INTO messages (id, conversation_id, account_id, wa_message_id, direction, type, text, translation, translated_lang, status, created_at, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)', id, convId, 'acc-demo', null, dir, 'text', text, translation, translation ? 'zh' : null, read ? 'read' : 'delivered', at);
    }
    const templates = [
        ['t1', '问候开场', '您好！我是 {公司} 的 {名字}，很高兴为您服务。请问有什么可以帮您？', '通用'],
        ['t2', '报价回复', '感谢咨询！该产品单价 {价格}，起订量 {数量}，交货期约 {天数} 个工作日。', '销售'],
        ['t3', '催单跟进', '您好，跟进一下之前的订单，您这边考虑得怎么样了？有任何问题随时告诉我。', '跟进'],
        ['t4', '物流告知', '您的订单已发货，运单号 {单号}，预计 {天数} 天送达，请留意查收。', '售后'],
    ];
    let sort = 10;
    for (const [id, title, body, cat] of templates) {
        ins('INSERT INTO templates (id, title, body, category, lang, sort) VALUES (?,?,?,?,?,?)', id, title, body, cat, 'zh', sort);
        sort += 10;
    }
    ins('INSERT INTO settings (key, value) VALUES (?,?)', 'default_lang', 'zh');
    ins('INSERT INTO settings (key, value) VALUES (?,?)', 'auto_translate_inbound', '1');
}
export function uid(prefix) {
    return `${prefix}-${crypto.randomUUID()}`;
}
