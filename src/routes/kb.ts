import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { knowledgeDocs } from "../db/schema.ts";
import { D1KnowledgeRetriever } from "../kb/retriever.ts";
import { createKbSchema, updateKbSchema } from "../schemas.ts";
import type { Env } from "../types.ts";
import { loadTenantOr404, parseJsonBody } from "./helpers.ts";

export const kbRoutes = new Hono<{ Bindings: Env }>();

kbRoutes.get("/", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;

  const orm = drizzle(c.env.DB);
  const docs = await orm
    .select()
    .from(knowledgeDocs)
    .where(eq(knowledgeDocs.tenantId, tenantId))
    .orderBy(desc(knowledgeDocs.updatedAt));
  return c.json({ docs });
});

kbRoutes.post("/", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;

  const body = await parseJsonBody(c, createKbSchema);
  if (!body.ok) return body.response;

  const orm = drizzle(c.env.DB);
  const id = body.data.id ?? crypto.randomUUID();
  if (body.data.id) {
    const conflict = await orm
      .select({ id: knowledgeDocs.id })
      .from(knowledgeDocs)
      .where(eq(knowledgeDocs.id, id))
      .limit(1);
    if (conflict.length > 0) {
      return c.json({ error: "Knowledge document ID already exists" }, 409);
    }
  }

  const now = new Date().toISOString();
  const doc = {
    id,
    tenantId,
    title: body.data.title,
    content: body.data.content,
    category: body.data.category,
    createdAt: now,
    updatedAt: now,
  };

  await orm.insert(knowledgeDocs).values(doc);
  return c.json(doc, 201);
});

kbRoutes.get("/search", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;

  const q = c.req.query("q") ?? "";
  const rawLimit = Number(c.req.query("limit") ?? "5");
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 5;

  const retriever = new D1KnowledgeRetriever(c.env.DB);
  const results = await retriever.search(tenantId, q, limit);
  return c.json({ query: q, results });
});

kbRoutes.patch("/:docId", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const docId = c.req.param("docId");
  const orm = drizzle(c.env.DB);
  const existingRows = await orm
    .select()
    .from(knowledgeDocs)
    .where(and(eq(knowledgeDocs.id, docId), eq(knowledgeDocs.tenantId, tenantId)))
    .limit(1);
  const existing = existingRows[0];
  if (!existing) {
    return c.json({ error: "Knowledge document not found" }, 404);
  }

  const body = await parseJsonBody(c, updateKbSchema);
  if (!body.ok) return body.response;

  const updated = {
    title: body.data.title ?? existing.title,
    content: body.data.content ?? existing.content,
    category: body.data.category ?? existing.category,
    updatedAt: new Date().toISOString(),
  };

  await orm
    .update(knowledgeDocs)
    .set(updated)
    .where(and(eq(knowledgeDocs.id, docId), eq(knowledgeDocs.tenantId, tenantId)));

  return c.json({ ...existing, ...updated });
});

kbRoutes.delete("/:docId", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const docId = c.req.param("docId");
  const orm = drizzle(c.env.DB);
  const existingRows = await orm
    .select({ id: knowledgeDocs.id })
    .from(knowledgeDocs)
    .where(and(eq(knowledgeDocs.id, docId), eq(knowledgeDocs.tenantId, tenantId)))
    .limit(1);
  if (existingRows.length === 0) {
    return c.json({ error: "Knowledge document not found" }, 404);
  }
  await orm
    .delete(knowledgeDocs)
    .where(and(eq(knowledgeDocs.id, docId), eq(knowledgeDocs.tenantId, tenantId)));
  return c.json({ ok: true, id: docId });
});
