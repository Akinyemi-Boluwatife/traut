import type { KnowledgeDocMatch } from "../kb/retriever.ts";

export const HANDOFF_REPLY_DEFAULT =
  "I am transferring you to a human agent who will assist you shortly.";

export function findMatchedHandoffKeyword(
  text: string,
  keywords: string[],
): string | null {
  const lower = text.toLowerCase();
  for (const keyword of keywords) {
    const normalized = keyword.trim().toLowerCase();
    if (normalized.length > 0 && lower.includes(normalized)) {
      return keyword.trim();
    }
  }
  return null;
}

export function buildSystemPrompt(
  tenantName: string,
  businessDescription: string | null,
  systemPrompt: string | null,
  kbDocs: KnowledgeDocMatch[],
): string {
  const sections: string[] = [
    systemPrompt?.trim() ||
      `You are a helpful WhatsApp assistant for ${tenantName}. Keep replies concise and accurate.`,
  ];

  if (businessDescription?.trim()) {
    sections.push(`Business context:\n${businessDescription.trim()}`);
  }

  if (kbDocs.length > 0) {
    const formattedDocs = kbDocs
      .map((doc) => `### ${doc.title} (${doc.category})\n${doc.content}`)
      .join("\n\n");
    sections.push(`Knowledge base:\n${formattedDocs}`);
  }

  return sections.join("\n\n");
}
