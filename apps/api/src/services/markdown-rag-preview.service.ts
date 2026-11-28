import mongoose from "mongoose";
import type { ChatResult } from "./ai-client.service.js";
import { isAttendanceDelayQuestion } from "./document-authorization.service.js";

interface MarkdownSource {
  title: string;
  markdownSha256: string;
  pages: { page: number; text: string }[];
}

const stopWords = new Set("toi minh em ban cho co khong dc ko duoc la va ve cua trong theo gi nao tai lieu tim xem nam neu di lam".split(" "));
const fold = (value: string) => value.toLocaleLowerCase("vi").normalize("NFD")
  .replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/[^a-z0-9]+/g, " ").trim();
const termsOf = (value: string) => [...new Set(fold(value).split(" ").filter((word) => word.length > 1 && !stopWords.has(word)))];
const lateArrival = /\b(?:(?:di|den|toi|vao)(?: lam| ca)? (?:tre|muon)|(?:tre|muon) (?:ca|gio lam))\b/;

export function markdownPreviewQuestion(message: string): string | undefined {
  return message.normalize("NFC").match(/^\s*rag\s+(?:mới|moi)\s*:\s*([\s\S]*)$/iu)?.[1].trim();
}

function safeText(text: string) {
  return text.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/https?:\/\/[^\s)\]>]+/giu, "").replace(/[<>]/gu, "").replace(/\s+/gu, " ").trim();
}

function excerpt(text: string, words: string[]) {
  const clean = safeText(text);
  const fragments = clean.match(/\S+(?:\s+\S+){0,34}/g) ?? [];
  const ranked = fragments.map((fragment, index) => {
    const tokens = new Set(termsOf(fragment));
    return { index, score: words.filter((word) => tokens.has(word)).length };
  }).sort((a, b) => b.score - a.score);
  const index = ranked[0]?.index ?? 0;
  return fragments.slice(index, index + 2).join(" ").slice(0, 540);
}

export async function replyFromMarkdownPreview(query: string): Promise<ChatResult> {
  const result: Omit<ChatResult, "reply"> = { citations: [], attachments: [], proposedAction: null, decisionSource: "markdown-preview", abstain: true };
  if (!query) return { ...result, reply: "Hãy nhập câu hỏi sau tiền tố rag mới:." };
  const release = await mongoose.connection.collection<{ _id: string; formatVersion: number; sources: MarkdownSource[] }>("markdown_rag_previews").findOne(
    { _id: "markdown-v1", formatVersion: 1 }, { projection: { sources: 1 }, maxTimeMS: 4_000 },
  );
  if (!release) return { ...result, reply: "Kho Markdown thử chưa khả dụng." };
  const words = termsOf(query).slice(0, 20);
  const years = words.filter((word) => /^20\d{2}$/.test(word));
  const attendance = isAttendanceDelayQuestion(query);
  const candidates = release.sources.flatMap((source) => {
    const titleTerms = new Set(termsOf(source.title));
    return source.pages.flatMap(({ page, text }) => {
      if (attendance && !lateArrival.test(fold(text))) return [];
      const pageTerms = new Set(termsOf(text));
      if (years.some((year) => !titleTerms.has(year) && !pageTerms.has(year))) return [];
      const count = words.filter((word) => pageTerms.has(word) || titleTerms.has(word)).length;
      const minWords = words.length <= 2 ? words.length : Math.ceil(words.length / 2);
      if (!attendance && (!words.length || count < minWords)) return [];
      const score = words.reduce((sum, word) => sum + (pageTerms.has(word) ? 2 : 0) + (titleTerms.has(word) ? 3 : 0), 0);
      return [{ source, page, text, score }];
    });
  }).sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return { ...result, reply: "Bản thử Markdown chưa tìm được đoạn phù hợp trong 53 tài liệu mới." };
  const { source, page, text, score } = best;
  return {
    ...result, abstain: false,
    reply: `Bản thử Markdown · ${safeText(source.title)} · trang ${page}\n\n> ${excerpt(text, words)}`,
    citations: [{ document: source.title, version: source.markdownSha256.slice(0, 12), article: `Trang ${page}`, score: score / Math.max(1, 5 * words.length) }],
  };
}
