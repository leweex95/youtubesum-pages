-- Archive fingerprint invalidates stale cached knowledge; legacy rows reimport once.
ALTER TABLE summaries ADD COLUMN archive_sha TEXT;
ALTER TABLE summaries ADD COLUMN knowledge_json TEXT CHECK (knowledge_json IS NULL OR json_valid(knowledge_json));
