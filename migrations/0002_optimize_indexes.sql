DROP INDEX IF EXISTS idx_notes_is_deleted;
CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes (updated_at);
