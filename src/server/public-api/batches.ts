/**
 * Batches as job openings, and career-site applications to them. Requests are
 * validated and stored here; src/server/batch-applications.ts turns each stored
 * application into an interview and sends the link.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { z } from "zod";
import {
  applicationStatus,
  careersOf,
  emailKey,
  internationalPhone,
  jobStatus,
  phoneKey,
  toJobOpening,
  type BatchJobRow,
} from "@/lib/batch-careers";
import { ApiProblem, decodeCursor, encodeCursor, likeExact, type ApiCtx } from "./service";
import type { ApplyBody, BulkApplyBody, ListApplicationsQuery, ListBatchesQuery } from "./schemas";

export type UploadedFile = { name: string; type: string; bytes: Uint8Array };

export const MAX_RESUME_BYTES = 10 * 1024 * 1024;

type ApplyInput = Partial<z.output<typeof ApplyBody>>;
type BatchRow = BatchJobRow & { projectId: string; userId: string };

const BATCH_COLUMNS = "id, name, projectId, userId, settings, createdAt, updatedAt";

const notFound = (what: string) => new ApiProblem("NOT_FOUND", `${what} not found`, 404);

async function scopedBatch(ctx: ApiCtx, id: string): Promise<BatchRow> {
  const { data } = await ctx.db.from("interview_batches").select(BATCH_COLUMNS).eq("id", id).maybeSingle();
  if (!data || !ctx.auth.projectIds.includes(data.projectId)) throw notFound("Batch");
  return data as BatchRow;
}

export async function listBatches(ctx: ApiCtx, q: z.output<typeof ListBatchesQuery>) {
  const before = decodeCursor(q.cursor);
  let rows: BatchRow[] = [];
  if (ctx.auth.projectIds.length) {
    let query = ctx.db.from("interview_batches").select(BATCH_COLUMNS).in("projectId", ctx.auth.projectIds);
    if (before) query = query.lt("createdAt", before);
    // An organization has few batches, so settings filters are applied here.
    const { data, error } = await query.order("createdAt", { ascending: false }).limit(1000);
    if (error) throw new ApiProblem("INTERNAL_ERROR", "Could not load batches", 500);
    rows = (data ?? []) as BatchRow[];
  }
  const needle = q.q?.toLowerCase();
  const all = rows
    .map((b) => toJobOpening(b, ctx.origin))
    .filter((o) => !q.status || o.status === q.status)
    .filter((o) => !q.published || String(o.published) === q.published)
    .filter((o) => !needle || [o.name, o.job_title, ...o.skills].some((v) => v.toLowerCase().includes(needle)));
  const data = all.slice(0, q.limit);
  return { data, next_cursor: all.length > q.limit ? encodeCursor(data[data.length - 1].created_at) : null };
}

export async function getBatch(ctx: ApiCtx, id: string) {
  return { data: toJobOpening(await scopedBatch(ctx, id), ctx.origin) };
}

/* ---------------- reading applications ---------------- */

async function serialize(ctx: ApiCtx, rows: Record<string, any>[]) {
  const candidateIds = rows.map((r) => r.candidateId).filter(Boolean);
  const candidates = new Map<string, Record<string, any>>();
  const sessions = new Map<string, string>();
  if (candidateIds.length) {
    const { data } = await ctx.db
      .from("candidates")
      .select("id, interviewId, inviteToken, expiresAt, sessionId, whatsappStatus, whatsappSentAt, emailStatus, emailSentAt")
      .in("id", candidateIds);
    for (const c of data ?? []) candidates.set(c.id, c);
    const sessionIds = [...candidates.values()].map((c) => c.sessionId).filter(Boolean);
    if (sessionIds.length) {
      const { data: found } = await ctx.db.from("sessions").select("id, status").in("id", sessionIds);
      for (const s of found ?? []) sessions.set(s.id, s.status);
    }
  }
  const link = candidates.size ? (await import("@/server/batch-access")).inviteLink : null;
  const delivery = (status: unknown, sentAt: unknown) =>
    status ? { status: String(status), sent_at: (sentAt as string | null) ?? null } : null;

  return rows.map((r) => {
    const c = r.candidateId ? candidates.get(r.candidateId) : undefined;
    return {
      id: r.id as string,
      batch_id: r.batchId as string,
      external_id: (r.externalId as string | null) ?? null,
      name: r.name as string,
      email: r.email as string,
      phone: r.phone as string,
      status: applicationStatus(r.status, c?.sessionId ? sessions.get(c.sessionId) : null),
      candidate_id: (c?.id as string | undefined) ?? null,
      interview_id: (c?.interviewId as string | undefined) ?? null,
      interview_url: c?.inviteToken && link ? link(c.inviteToken) : null,
      interview_expires_at: (c?.expiresAt as string | null | undefined) ?? null,
      whatsapp: delivery(c?.whatsappStatus, c?.whatsappSentAt),
      email_delivery: delivery(c?.emailStatus, c?.emailSentAt),
      error: (r.error as string | null) ?? null,
      created_at: r.createdAt as string,
      updated_at: r.updatedAt as string,
    };
  });
}

async function applicationRow(ctx: ApiCtx, batchId: string, applicationId: string) {
  await scopedBatch(ctx, batchId);
  const { data } = await ctx.db
    .from("batch_applications")
    .select("*")
    .eq("id", applicationId)
    .eq("batchId", batchId)
    .maybeSingle();
  if (!data) throw notFound("Application");
  return data as Record<string, any>;
}

export async function getApplication(ctx: ApiCtx, batchId: string, applicationId: string) {
  const [data] = await serialize(ctx, [await applicationRow(ctx, batchId, applicationId)]);
  return { data };
}

export async function listApplications(ctx: ApiCtx, batchId: string, q: z.output<typeof ListApplicationsQuery>) {
  await scopedBatch(ctx, batchId);
  const before = decodeCursor(q.cursor);
  let query = ctx.db.from("batch_applications").select("*").eq("batchId", batchId);
  if (q.email) query = query.ilike("email", likeExact(q.email));
  if (q.external_id) query = query.eq("externalId", q.external_id);
  if (before) query = query.lt("createdAt", before);
  const { data, error } = await query.order("createdAt", { ascending: false }).limit(q.limit + 1);
  if (error) throw new ApiProblem("INTERNAL_ERROR", "Could not load applications", 500);
  const all = await serialize(ctx, data ?? []);
  const page = all.slice(0, q.limit);
  return { data: page, next_cursor: all.length > q.limit ? encodeCursor(page[page.length - 1].created_at) : null };
}

/* ---------------- applying ---------------- */

type Resume = { fileName: string; bytes: Buffer; contentType: string };

function readResume(input: ApplyInput, file: UploadedFile | undefined, errors: Record<string, string>) {
  let fileName = file?.name;
  let bytes = file ? Buffer.from(file.bytes) : undefined;
  if (!bytes && input.resume) {
    fileName = input.resume.filename;
    const base64 = input.resume.content_base64.replace(/^data:[^,]*,/, "");
    bytes = Buffer.from(base64, "base64");
  }
  if (!bytes) return undefined;
  if (!bytes.length) errors.resume = "The file is empty.";
  else if (bytes.length > MAX_RESUME_BYTES) errors.resume = "The file is larger than 10 MB.";
  return { fileName: fileName!.slice(-200), bytes };
}

/** Accept only real PDF, DOCX, text and image files, judged by content. */
async function checkResumeType(
  resume: { fileName: string; bytes: Buffer },
  errors: Record<string, string>,
): Promise<Resume> {
  const { sniffFileType, normaliseDetected, canonicalMimeForDetected } = await import("@/lib/forms/schema");
  const detected = normaliseDetected(sniffFileType(new Uint8Array(resume.bytes)), resume.fileName);
  if (!detected || !["pdf", "docx", "png", "jpg", "jpeg", "webp", "txt", "md"].includes(detected)) {
    errors.resume = "Use a PDF, DOCX, TXT, PNG, JPG or WEBP file.";
  }
  return { ...resume, contentType: canonicalMimeForDetected(detected) };
}

async function submit(ctx: ApiCtx, batch: BatchRow, input: ApplyInput, file?: UploadedFile) {
  const careers = careersOf(batch);
  if (jobStatus(careers) !== "open") {
    throw new ApiProblem("JOB_CLOSED", "This job is no longer accepting applications.", 409);
  }

  const errors: Record<string, string> = {};
  const name = input.name?.trim().replace(/\s+/g, " ") ?? "";
  const email = input.email?.trim().toLowerCase() ?? "";
  const settings = (batch.settings ?? {}) as { defaultCountryCode?: string };
  const phone = internationalPhone(input.phone ?? "", settings.defaultCountryCode);
  if (name.length < 2 || !/\p{L}{2}/u.test(name)) errors.name = "Enter the candidate's full name.";
  if (!/^[^\s@,()"]+@[^\s@,()"]+\.[^\s@,()"]+$/.test(email)) errors.email = "Enter a valid email address.";
  if (!phone) errors.phone = "Include the country code, e.g. +919876543210.";

  const raw = readResume(input, file, errors);
  if (!raw && careers.resumeRequired !== false) errors.resume = "A resume file is required.";
  const resume = raw && !errors.resume ? await checkResumeType(raw, errors) : undefined;

  if (Object.keys(errors).length) {
    throw new ApiProblem("BAD_REQUEST", "Some fields are not valid", 400, errors);
  }

  const keys = { emailKey: emailKey(email), phoneKey: phoneKey(phone!) };
  const duplicate = (id?: string) =>
    new ApiProblem(
      "DUPLICATE_APPLICATION",
      "This email or phone has already applied for this job.",
      409,
      id ? { application_id: id } : undefined,
    );

  const findExisting = async (column: "emailKey" | "phoneKey") =>
    (
      await ctx.db
        .from("batch_applications")
        .select("id, status, candidateId, resume")
        .eq("batchId", batch.id)
        .eq(column, keys[column])
        .maybeSingle()
    ).data as Record<string, any> | null;
  const byEmail = await findExisting("emailKey");
  const byPhone = await findExisting("phoneKey");
  const previous = byEmail ?? byPhone;
  // Only a failed attempt by the same single application may be replaced.
  if (previous && (previous.status !== "FAILED" || (byEmail && byPhone && byEmail.id !== byPhone.id))) {
    throw duplicate(previous.id);
  }
  if (!previous) {
    const { findCandidateDuplicates } = await import("@/server/candidate-duplicates");
    const [match] = await findCandidateDuplicates(ctx.db as never, ctx.auth.organizationId, [{ email, phone }], {
      batchId: batch.id,
    });
    if (match?.sameList) throw duplicate();
  }

  const id = (previous?.id as string | undefined) ?? crypto.randomUUID();
  let storedResume: { path: string; fileName: string; type: string; size: number } | null = previous?.resume ?? null;
  if (resume) {
    const { storeResume } = await import("@/server/batch-applications");
    storedResume = await storeResume(ctx.auth.organizationId, batch.id, id, resume);
  }

  const row = {
    name,
    email,
    phone: phone!,
    ...keys,
    externalId: input.external_id ?? null,
    experienceYears: input.experience_years ?? null,
    coverNote: input.cover_note?.trim() || null,
    resume: storedResume,
    apiKeyId: ctx.auth.apiKeyId ?? null,
    status: "RECEIVED",
    attempts: 0,
    deliveryAttempts: 0,
    nextAttemptAt: new Date().toISOString(),
    lockedAt: null,
    error: null,
  };
  const write = previous
    ? ctx.db.from("batch_applications").update(row).eq("id", id)
    : ctx.db
        .from("batch_applications")
        .insert({ id, organizationId: ctx.auth.organizationId, batchId: batch.id, ...row });
  const { data: saved, error } = await write.select("*").single();
  if (error || !saved) {
    // Unique index: the same person applied twice at once.
    if (error?.code === "23505") throw duplicate();
    throw new ApiProblem("INTERNAL_ERROR", "Could not save the application", 500);
  }
  const [data] = await serialize(ctx, [saved]);
  return data;
}

async function kickWorker() {
  const { kickApplicationWorker } = await import("@/server/batch-applications");
  kickApplicationWorker();
}

export async function applyToBatch(ctx: ApiCtx, batchId: string, body: ApplyInput, file?: UploadedFile) {
  const data = await submit(ctx, await scopedBatch(ctx, batchId), body, file);
  await kickWorker();
  return { data };
}

export async function applyToBatchBulk(ctx: ApiCtx, batchId: string, body: z.output<typeof BulkApplyBody>) {
  const batch = await scopedBatch(ctx, batchId);
  const results = [];
  for (const [index, item] of body.candidates.entries()) {
    try {
      results.push({ index, ok: true, application: await submit(ctx, batch, item), error: null });
    } catch (err) {
      if (!(err instanceof ApiProblem)) console.error("[api/v1] bulk item failed", err);
      const problem = err instanceof ApiProblem ? err : new ApiProblem("INTERNAL_ERROR", "Unexpected server error", 500);
      results.push({
        index,
        ok: false,
        application: null,
        error: {
          code: problem.code,
          message: problem.message,
          ...(problem.details ? { details: problem.details } : {}),
        },
      });
    }
  }
  const accepted = results.filter((r) => r.ok).length;
  if (accepted) await kickWorker();
  return { data: results, accepted, rejected: results.length - accepted };
}

export async function retryApplication(ctx: ApiCtx, batchId: string, applicationId: string) {
  const row = await applicationRow(ctx, batchId, applicationId);
  if (row.status !== "FAILED" && row.status !== "INTERVIEW_CREATED") {
    throw new ApiProblem("NOTHING_TO_RETRY", "This application has nothing to retry.", 409);
  }
  const { data, error } = await ctx.db
    .from("batch_applications")
    .update({
      status: row.candidateId ? "INTERVIEW_CREATED" : "RECEIVED",
      attempts: 0,
      deliveryAttempts: 0,
      nextAttemptAt: new Date().toISOString(),
      lockedAt: null,
      error: null,
    })
    .eq("id", applicationId)
    .select("*")
    .single();
  if (error || !data) throw new ApiProblem("INTERNAL_ERROR", "Could not queue the retry", 500);
  await kickWorker();
  const [out] = await serialize(ctx, [data]);
  return { data: out };
}
