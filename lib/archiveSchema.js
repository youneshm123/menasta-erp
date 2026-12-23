// Archive permanente : avant de disparaître d'une table, toute ligne supprimée est
// copiée en entier dans deleted_records.
//
// Fait par trigger et non dans les routes : ça couvre toutes les suppressions
// (boutons ✕, suppression d'un poste entier, scripts, futures routes) sans
// pouvoir en oublier une. Si la copie échoue, la suppression échoue aussi.
//
// Idempotent, à lancer à la fin de initDB() pour couvrir les nouvelles tables.
const ARCHIVE_SQL = `
  CREATE TABLE IF NOT EXISTS deleted_records (
    id         SERIAL PRIMARY KEY,
    table_name TEXT NOT NULL,
    record_id  TEXT,
    row_data   JSONB NOT NULL,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_deleted_records_table ON deleted_records(table_name, id DESC);

  CREATE OR REPLACE FUNCTION archive_deleted_row() RETURNS trigger AS $fn$
  BEGIN
    INSERT INTO deleted_records (table_name, record_id, row_data)
    VALUES (TG_TABLE_NAME, to_jsonb(OLD)->>'id', to_jsonb(OLD) - 'password_hash');
    RETURN NULL;
  END
  $fn$ LANGUAGE plpgsql;

  DO $do$
  DECLARE t RECORD;
  BEGIN
    FOR t IN
      SELECT c.oid, c.relname FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        AND c.relname <> 'deleted_records'
        AND NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'trg_archive_deleted')
    LOOP
      EXECUTE format('CREATE TRIGGER trg_archive_deleted AFTER DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION archive_deleted_row()', t.relname);
    END LOOP;
  END
  $do$;
`;

module.exports = { ARCHIVE_SQL };
