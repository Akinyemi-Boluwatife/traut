CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_docs_fts USING fts5(
  title,
  content,
  category,
  content='knowledge_docs',
  content_rowid='rowid'
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS knowledge_docs_ai AFTER INSERT ON knowledge_docs BEGIN
  INSERT INTO knowledge_docs_fts(rowid, title, content, category)
  VALUES (new.rowid, new.title, new.content, new.category);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS knowledge_docs_ad AFTER DELETE ON knowledge_docs BEGIN
  INSERT INTO knowledge_docs_fts(knowledge_docs_fts, rowid, title, content, category)
  VALUES ('delete', old.rowid, old.title, old.content, old.category);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS knowledge_docs_au AFTER UPDATE ON knowledge_docs BEGIN
  INSERT INTO knowledge_docs_fts(knowledge_docs_fts, rowid, title, content, category)
  VALUES ('delete', old.rowid, old.title, old.content, old.category);
  INSERT INTO knowledge_docs_fts(rowid, title, content, category)
  VALUES (new.rowid, new.title, new.content, new.category);
END;
