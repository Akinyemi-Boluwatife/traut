export interface KnowledgeDocMatch {
  id: string;
  tenantId: string;
  title: string;
  content: string;
  category: string;
  score: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeRetriever {
  search(
    tenantId: string,
    query: string,
    limit?: number,
  ): Promise<KnowledgeDocMatch[]>;
  getContext(
    tenantId: string,
    query: string,
    limit?: number,
  ): Promise<KnowledgeDocMatch[]>;
}

const SMALL_CORPUS_THRESHOLD_CHARS = 8000;

function sanitizeFtsQuery(raw: string): string | null {
  const tokens = raw
    .match(/[\p{L}\p{N}]+/gu)
    ?.map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (!tokens || tokens.length === 0) return null;
  return tokens.slice(0, 16).map((token) => `"${token}"*`).join(" OR ");
}

interface RawKnowledgeRow {
  id: string;
  tenant_id: string;
  title: string;
  content: string;
  category: string;
  score: number | null;
  created_at: string;
  updated_at: string;
}

function mapRow(row: RawKnowledgeRow): KnowledgeDocMatch {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    title: row.title,
    content: row.content,
    category: row.category,
    score: row.score,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class D1KnowledgeRetriever implements KnowledgeRetriever {
  constructor(private readonly db: D1Database) {}

  async search(
    tenantId: string,
    query: string,
    limit = 5,
  ): Promise<KnowledgeDocMatch[]> {
    const safeLimit = Math.max(1, Math.min(limit, 50));
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) {
      return [];
    }

    const result = await this.db
      .prepare(
        `SELECT kd.id, kd.tenant_id, kd.title, kd.content, kd.category,
                bm25(knowledge_docs_fts) AS score, kd.created_at, kd.updated_at
         FROM knowledge_docs_fts
         INNER JOIN knowledge_docs kd ON kd.rowid = knowledge_docs_fts.rowid
         WHERE knowledge_docs_fts MATCH ? AND kd.tenant_id = ?
         ORDER BY bm25(knowledge_docs_fts) ASC
         LIMIT ?`,
      )
      .bind(ftsQuery, tenantId, safeLimit)
      .all<RawKnowledgeRow>();

    return (result.results ?? []).map(mapRow);
  }

  async getContext(
    tenantId: string,
    query: string,
    limit = 6,
  ): Promise<KnowledgeDocMatch[]> {
    const stats = await this.db
      .prepare(
        `SELECT COALESCE(SUM(LENGTH(title) + LENGTH(content)), 0) AS total_chars
         FROM knowledge_docs
         WHERE tenant_id = ?`,
      )
      .bind(tenantId)
      .first<{ total_chars: number }>();

    const totalChars = Number(stats?.total_chars ?? 0);
    if (totalChars === 0) return [];

    if (totalChars < SMALL_CORPUS_THRESHOLD_CHARS) {
      const allDocs = await this.db
        .prepare(
          `SELECT id, tenant_id, title, content, category,
                  NULL AS score, created_at, updated_at
           FROM knowledge_docs
           WHERE tenant_id = ?
           ORDER BY updated_at DESC`,
        )
        .bind(tenantId)
        .all<RawKnowledgeRow>();
      return (allDocs.results ?? []).map(mapRow);
    }

    return this.search(tenantId, query, limit);
  }
}
