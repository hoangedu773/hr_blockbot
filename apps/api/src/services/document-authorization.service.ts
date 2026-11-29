import mongoose from "mongoose";
import type { AuthenticatedUser } from "../middlewares/auth.middleware.js";
import { hasCapability, allowedStoreIds } from "./authorization-scope.service.js";
import { WorkflowError } from "./project-workflow.service.js";
import { digest } from "./project-audit.service.js";
import { z } from "zod";
import { AuthorizationProfileSchema } from "@hr-blockbot/contracts";

const AclSchema = z.object({
  reviewStatus: z.literal("APPROVED"), approvalRef: z.string().trim().min(1).max(200),
  tier: z.enum(["T1_GENERAL", "T2_OPERATIONAL", "T3_HR_SENSITIVE", "T3_TECHNICAL"]),
  classification: z.enum(["operational", "technical"]), allowedProfiles: z.array(AuthorizationProfileSchema).min(1).max(9),
  validFrom: z.string().datetime({ offset: true }), validUntil: z.string().datetime({ offset: true }).nullable(),
  revokedAt: z.string().datetime({ offset: true }).nullable(), scopeKind: z.enum(["global", "stores"]),
  storeIds: z.array(z.string().regex(/^[a-f0-9]{24}$/)).max(500),
}).strict().superRefine((acl, context) => {
  const profiles = new Set(acl.allowedProfiles);
  if (acl.tier === "T1_GENERAL" && profiles.size !== AuthorizationProfileSchema.options.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["allowedProfiles"], message: "T1_GENERAL must allow all nine profiles" });
  }
  if (acl.tier === "T2_OPERATIONAL" && profiles.has("system_admin")) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["allowedProfiles"], message: "T2_OPERATIONAL cannot grant system_admin" });
  }
  if (acl.tier === "T3_HR_SENSITIVE" && (profiles.size !== 1 || !profiles.has("hr"))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["allowedProfiles"], message: "T3_HR_SENSITIVE is restricted to hr" });
  }
  if (acl.tier === "T3_TECHNICAL" && (profiles.size !== 1 || !profiles.has("system_admin"))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["allowedProfiles"], message: "T3_TECHNICAL is restricted to system_admin" });
  }
  if (acl.tier === "T1_GENERAL" && acl.classification !== "operational") {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["classification"], message: "T1_GENERAL must use operational classification" });
  }
  if (acl.tier === "T2_OPERATIONAL" && acl.classification !== "operational") {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["classification"], message: "T2_OPERATIONAL must use operational classification" });
  }
  if (acl.tier === "T3_HR_SENSITIVE" && acl.classification !== "operational") {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["classification"], message: "T3_HR_SENSITIVE must use operational classification" });
  }
  if (acl.tier === "T3_TECHNICAL" && acl.classification !== "technical") {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["classification"], message: "T3_TECHNICAL must use technical classification" });
  }
  if (acl.validUntil !== null && Date.parse(acl.validFrom) >= Date.parse(acl.validUntil)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["validUntil"], message: "validUntil must be after validFrom" });
  }
  if (acl.scopeKind === "global" && acl.storeIds.length !== 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["storeIds"], message: "global ACL cannot carry storeIds" });
  }
  if (acl.scopeKind === "stores" && acl.storeIds.length === 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["storeIds"], message: "store-scoped ACL requires storeIds" });
  }
});

// An approved ACL envelope must be maintained outside model/prompt authority.
export function documentAllowed(user: AuthenticatedUser, document: any, capability: "policies.read" | "attachments.read" = "policies.read"): boolean {
  const parsed = AclSchema.safeParse(document.acl);
  if (!hasCapability(user, capability) || !parsed.success) return false;
  const acl = parsed.data;
  if (!user.authorization || !acl.allowedProfiles.includes(user.authorization.profile)) return false;
  if (Date.parse(acl.validFrom) > Date.now() || acl.validUntil && Date.parse(acl.validUntil) <= Date.now() || acl.revokedAt) return false;
  if (acl.scopeKind === "global") return true;
  if (acl.scopeKind !== "stores" || !Array.isArray(acl.storeIds)) return false;
  const stores = allowedStoreIds(user, capability);
  return acl.storeIds.some((id: unknown) => stores.includes(String(id)));
}
export function documentReceipt(document: any) {
  return { documentId: String(document._id), digest: digest({ acl: document.acl, title: document.title, version: document.version,
    content: document.content, chunks: document.chunks, attachments: document.attachments }) };
}
const STOPWORDS = new Set(("la cua va cho voi thi ma nhu de den tu trong mot cac nhung hay khi nao vi sao the nao toi ban minh chung em anh chi o cai gi co khong duoc lam ra vao ra se da dang can phai nen roi cung rat qua moi nay do day hom thang nam").split(" "));
const SYNONYMS: Array<[RegExp, string[]]> = [
  [/nghỉ\s*phép|phép\s*năm|annual\s*leave/i, ["phép", "nghỉ", "leave"]],
  [/lương|thu\s*nhập|salary|payroll/i, ["lương", "thu nhập", "salary", "bảng lương"]],
  [/chấm\s*công|điểm\s*danh|giờ\s*công/i, ["chấm công", "điểm danh", "giờ công"]],
  [/kỷ\s*luật|nội\s*quy|vi\s*phạm/i, ["kỷ luật", "nội quy", "vi phạm"]],
  [/đồng\s*phục|trang\s*phục/i, ["đồng phục", "trang phục"]],
  [/tăng\s*ca|làm\s*thêm|overtime/i, ["tăng ca", "làm thêm", "overtime"]],
  [/nghỉ\s*việc|thôi\s*việc|resign/i, ["nghỉ việc", "thôi việc", "resign"]],
  [/đào\s*tạo|huấn\s*luyện|training/i, ["đào tạo", "huấn luyện", "training"]],
];
function normalizeText(value: unknown): string {
  return String(value ?? "").normalize("NFC").toLocaleLowerCase("vi")
    .replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}
function termsOf(normalized: string): Set<string> {
  const terms = new Set<string>();
  for (const term of normalized.split(" ")) {
    if (term.length > 1 && !STOPWORDS.has(term)) terms.add(term);
    if (terms.size === 40) break;
  }
  return terms;
}
function expand(query: string): string[] {
  const base = termsOf(normalizeText(query));
  const extra: string[] = [];
  for (const [pattern, words] of SYNONYMS) {
    if (pattern.test(query)) extra.push(...words.flatMap((word) => [...termsOf(normalizeText(word))]));
  }
  return [...new Set([...base, ...extra])].slice(0, 60);
}
function scoreText(queryTerms: string[], normalizedPhrase: string, title: string, text: string): number {
  if (!queryTerms.length) return 0;
  const normalizedBody = normalizeText(text);
  const titleTerms = termsOf(normalizeText(title));
  const bodyTerms = termsOf(normalizedBody);
  let score = 0, matched = 0;
  for (const term of queryTerms) {
    const inTitle = titleTerms.has(term), inBody = bodyTerms.has(term);
    if (inTitle || inBody) matched += 1;
    score += (inTitle ? 3 : 0) + (inBody ? 1 : 0);
  }
  const coverage = matched / queryTerms.length;
  score += coverage * 2;
  if (normalizedPhrase.length > 3 && normalizedBody.includes(normalizedPhrase)) score += 5;
  return score;
}
function bestChunks(queryTerms: string[], content: unknown, chunks: unknown): string {
  return bestChunkMeta(queryTerms, content, chunks).text;
}

/** Chọn chunk tốt nhất kèm article + score để citation chỉ đúng điều khoản. */
function bestChunkMeta(queryTerms: string[], content: unknown, chunks: unknown): { text: string; article: string | null; score: number | null } {
  const pool: { text: string; article: string | null }[] = [];
  if (typeof content === "string" && content.trim()) pool.push({ text: content.trim(), article: null });
  if (Array.isArray(chunks)) for (const chunk of chunks) {
    const text = typeof chunk === "string" ? chunk : typeof chunk?.text === "string" ? chunk.text : "";
    const article = typeof chunk === "object" && chunk !== null && typeof chunk?.article === "string" ? chunk.article : null;
    if (text.trim()) pool.push({ text: text.trim(), article });
  }
  if (!pool.length) return { text: "", article: null, score: null };
  if (pool.length === 1) return { text: pool[0].text.slice(0, 6000), article: pool[0].article, score: null };
  const ranked = pool.map((item) => ({ ...item, score: scoreText(queryTerms, "", "", item.text) }))
    .sort((a, b) => b.score - a.score).filter((row) => row.score > 0).slice(0, 2);
  const selected = (ranked.length ? ranked : pool.slice(0, 1).map((item) => ({ ...item, score: 0 })));
  return {
    text: selected.map((row) => row.text).join(String.fromCharCode(10, 10)).slice(0, 6000),
    article: selected[0].article,
    score: selected[0].score > 0 ? selected[0].score : null,
  };
}

const retrievalFields = { title: 1, version: 1, content: 1, chunks: 1, acl: 1, attachments: 1 } as const;
const candidateBatchSize = 32;
const candidateParallelism = 4;
const attendanceDelayEvidence = /(?:^|[^\p{L}\p{N}])(?:(?:đi|di|đến|den|tới|toi|vào|vao)(?:\s+(?:làm|lam|ca))?\s+(?:trễ|muộn|tre|muon)(?:(?![\p{L}\p{N}])|(?=và\s+về\s*sớm(?![\p{L}\p{N}])))|(?:trễ|muộn|tre|muon)\s+(?:ca|giờ\s+làm|gio\s+lam)(?![\p{L}\p{N}]))/iu;

function attendanceExcerpt(text: string) {
  const clean = text.normalize("NFC").replace(/https?:\/\/[^\s)\]>]+/giu, "").replace(/\s+/gu, " ").trim();
  const match = attendanceDelayEvidence.exec(clean);
  if (!match) return "";
  const start = Math.max(0, match.index - 110);
  const end = Math.min(clean.length, match.index + 240);
  return `${start ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

function bestAttendanceChunk(content: unknown, chunks: unknown) {
  const items = Array.isArray(chunks) ? [...chunks, content] : [content];
  for (const chunk of items) {
    const raw = typeof chunk === "string" ? chunk : chunk?.text;
    if (typeof raw !== "string") continue;
    const text = attendanceExcerpt(raw);
    if (text) return { text, article: typeof chunk?.article === "string" ? chunk.article : null, score: null };
  }
  return null;
}

export function isAttendanceDelayQuestion(query: string): boolean {
  const folded = normalizeText(query).normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d")
    .replace(/ (?:k|ko|ko+ng+|kho+ng+|hong|hok|khum)$/u, " khong");
  return /^(?:cho (?:toi|minh|em) hoi )?(?:neu )?(?:(?:toi|minh|em) )?(?:di|den|toi) (?:lam )?(?:tre|muon)(?: \d{1,3}\s*(?:phut|p))?(?: (?:thi sao|co sao khong|(?:co )?duoc khong|dc khong|xu ly the nao|phai lam sao|(?:co )?bi (?:gi|phat) khong))?$/.test(folded)
    || /^quy dinh (?:ve )?di (?:lam )?(?:tre|muon)(?: (?:(?:qua |tu )?\d{1,3} phut|duoc neu o dau))?$/.test(folded)
    || /^tai lieu cham cong nhan vien app guta cafe(?: pdf)? noi gi ve di (?:lam )?(?:tre|muon)(?: tra loi ngan gon)?$/.test(folded);
}

function retrievalSnapshot(document: Record<string, any>) {
  return {
    ...document,
    ...(Array.isArray(document.chunks) && { chunks: document.chunks.map((chunk: unknown) => {
      if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) return chunk;
      const { embedding: _embedding, ...evidence } = chunk as Record<string, unknown>;
      return evidence;
    }) }),
  };
}

const policyTitleStopwords = new Set(["về", "của", "và", "theo", "hiện", "hành", "tại", "guta", "xử", "lý", "gì", "nào", "không"]);

export function policyLookupSubject(query: string): string | undefined {
  return normalizeText(query)
    .match(/^(?:(?:(?:xin )?chào(?: bạn| bot| guta ai)?|hi|hello) )?(?:cho (?:tôi|minh|mình|em) hỏi |tra cứu |xem |tìm |có )?(?:quy định|quy chế|quy trình|hướng dẫn|tài liệu)\s+(.+)$/u)?.[1];
}

export function policyReplyExcerpt(text: string, subject: string): string {
  const clean = text.normalize("NFC").replace(/\s+/gu, " ").trim();
  const excerptLength = 720;
  if (clean.length <= excerptLength) return clean;

  const terms = [...termsOf(subject)].filter((term) => !policyTitleStopwords.has(term));
  const lower = clean.toLocaleLowerCase("vi");
  let bestStart = 0;
  let bestScore = 0;
  const anchors = [0, ...terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0)];
  for (const anchor of anchors) {
    const start = Math.max(0, anchor - 100);
    const candidate = lower.slice(start, start + excerptLength);
    const score = terms.filter((term) => candidate.includes(term)).length;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  const end = bestStart + excerptLength;
  return `${bestStart ? "…" : ""}${clean.slice(bestStart, end)}${end < clean.length ? "…" : ""}`;
}

function matchingPolicyTitles<T extends { title?: string }>(documents: T[], words: string[], phrases: string[]): T[] {
  const keywords = [...new Set(words)];
  if (keywords.length < 2) return [];

  const minimumOverlap = Math.max(2, Math.ceil(keywords.length / 2));
  const titles = documents.flatMap((document) => {
    // Imported titles can include the source folder after the actual PDF name.
    const title = normalizeText(String(document.title ?? "").split(/\s+\((?=[^)]*[/\\])/u, 1)[0]);
    const titleTerms = new Set(title.split(" "));
    const overlap = keywords.filter((term) => titleTerms.has(term)).length;
    if (overlap < minimumOverlap) return [];
    const paddedTitle = ` ${title} `;
    const phraseCount = phrases.filter((phrase) => paddedTitle.includes(` ${phrase} `)).length;
    return phraseCount ? [{ document, score: overlap + 2 * phraseCount }] : [];
  });
  titles.sort((a, b) => b.score - a.score);
  const minimumScore = (titles[0]?.score ?? 0) * 0.7;
  return titles.filter(({ score }) => score >= minimumScore).slice(0, 3).map(({ document }) => document);
}

function policyPhraseFilter(phrases: string[]): Record<string, unknown> {
  const patterns = phrases.map((phrase) => phrase.split(" ").map((word) => {
    const decomposed = word.normalize("NFD");
    return decomposed === word ? word : `(?:${word}|${decomposed})`;
  }).join("[^\\p{L}\\p{N}]{1,24}"));
  const expression = `(?<![\\p{L}\\p{N}])(?:${patterns.join("|")})(?![\\p{L}\\p{N}])`;
  return { $or: ["content", "chunks", "chunks.text"].map((field) => ({ [field]: { $regex: expression, $options: "i" } })) };
}

export async function approvedDocuments(user: AuthenticatedUser, query = "", onStage?: (name: string) => void) {
  if (!hasCapability(user, "policies.read")) return [];
  const policies = mongoose.connection.collection("policies");
  onStage?.("policy_acl_read");
  const metadata = await policies.find<{ _id: mongoose.Types.ObjectId; acl?: unknown; title?: string }>({
    "acl.reviewStatus": "APPROVED", "acl.allowedProfiles": user.authorization!.profile,
    "acl.classification": { $in: ["operational", "technical"] },
  }, { projection: { acl: 1, title: 1 } }).limit(500).toArray();
  const permitted = metadata.filter((document) => documentAllowed(user, document));
  if (!permitted.length) return [];
  const attendanceTerms = isAttendanceDelayQuestion(query) ? ["trễ", "muộn", "tre", "muon"] : [];
  const attendanceFilter = attendanceTerms.length ? {
    $or: ["title", "content", "chunks", "chunks.text"].map((field) => ({
      [field]: { $regex: attendanceDelayEvidence.source, $options: "i" },
    })),
  } : {};
  // Only ACL-approved IDs are allowed into content retrieval. Recheck the ACL
  // from the content snapshot as well, in case it changed between the two reads.
  onStage?.("policy_candidate_read");
  const subject = attendanceTerms.length ? undefined : policyLookupSubject(query);
  const subjectWords = subject?.split(" ")
    .filter((word) => word.length > 1 && !STOPWORDS.has(word) && !policyTitleStopwords.has(word)).slice(0, 24) ?? [];
  const subjectPhrases = [...new Set(subjectWords.slice(1).map((word, index) => `${subjectWords[index]} ${word}`))];
  const titleMatches = subjectPhrases.length ? matchingPolicyTitles(permitted, subjectWords, subjectPhrases) : [];
  const candidateFilter = attendanceTerms.length ? attendanceFilter
    : !titleMatches.length && subjectPhrases.length ? policyPhraseFilter(subjectPhrases) : {};
  const ids = (titleMatches.length ? titleMatches : permitted).map((document) => document._id);
  const readBatch = (batch: typeof ids) => policies.aggregate([
    { $match: { _id: { $in: batch }, ...candidateFilter } },
    { $project: retrievalFields },
    { $unset: "chunks.embedding" },
  ]).toArray();
  const candidates = [];
  const batchSize = attendanceTerms.length ? ids.length : candidateBatchSize;
  for (let offset = 0; offset < ids.length; offset += batchSize * candidateParallelism) {
    const wave = ids.slice(offset, offset + batchSize * candidateParallelism);
    const batches = await Promise.all(Array.from({ length: Math.ceil(wave.length / batchSize) }, (_, index) =>
      readBatch(wave.slice(index * batchSize, (index + 1) * batchSize))));
    candidates.push(...batches.flat());
  }
  // Filter BEFORE text scoring/projection/context/provider. Missing ACL never means public.
  const queryTerms = attendanceTerms.length ? attendanceTerms
    : subject ? expand(subject).filter((term) => !policyTitleStopwords.has(term)) : expand(query);
  const phrase = subject ?? normalizeText(query);
  const allowed = candidates.filter((document) => documentAllowed(user, document));
  onStage?.("policy_ranking");
  const scored = allowed.flatMap((document: any) => {
    const best = attendanceTerms.length ? bestAttendanceChunk(document.content, document.chunks)
      : bestChunkMeta(queryTerms, document.content, document.chunks);
    if (!best) return [];
    const enriched = { ...document, __bestArticle: best.article ?? null, __bestScore: best.score ?? null };
    const score = scoreText(queryTerms, phrase, String(document.title ?? ""), best.text);
    return [{ document: enriched, text: best.text, score: attendanceTerms.length ? Math.max(1, score) : score, article: best.article }];
  });
  const positive = queryTerms.length ? scored.filter((row) => row.score > 0).sort((a, b) => b.score - a.score) : scored;
  const floor = Math.max(1, (positive[0]?.score ?? 0) * 0.3);
  const ranked = (queryTerms.length ? positive.filter((row) => row.score >= floor) : positive).slice(0, 5);
  if (!ranked.length) return [];
  // Load complete data only for the documents we will cite, preserving existing
  // receipt digests. A concurrent edit or ACL change invalidates the candidate.
  onStage?.("policy_receipt_read");
  const full = await Promise.all(ranked.map(({ document }) => policies.findOne<{
    _id: mongoose.Types.ObjectId;
    title?: unknown;
    version?: unknown;
  }>({ _id: document._id }, { projection: retrievalFields })));
  return ranked.flatMap((row, index) => {
    const current = full[index];
    if (!current || !documentAllowed(user, current)
      || documentReceipt(retrievalSnapshot(current)).digest !== documentReceipt(row.document).digest) return [];
    return [{ ...row, document: { ...current, __bestArticle: row.article, __bestScore: row.document.__bestScore } }];
  });
}
export async function authorizeAttachment(user: AuthenticatedUser, category: string, filename: string): Promise<void> {
  const candidates = await mongoose.connection.collection("policies").find({ "attachments": { $elemMatch: { category, filename } }, "acl.reviewStatus": "APPROVED" },
    { projection: { acl: 1 } }).limit(20).toArray();
  if (!candidates.some((document) => documentAllowed(user, document, "attachments.read"))) throw new WorkflowError(404, "RESOURCE_NOT_FOUND", "Không tìm thấy tài liệu được phép truy cập.");
}
