ALTER TABLE summaries ADD COLUMN channel_url TEXT;
ALTER TABLE summaries ADD COLUMN reproducibility_json TEXT NOT NULL DEFAULT '{}';
