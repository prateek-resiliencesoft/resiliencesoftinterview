/**
 * Background processing of career-site applications: build the interview from
 * the resume (same generator as the dashboard), attach the CV, then send the
 * link. The database row is the queue, so work survives restarts.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createLogger } from "@/lib/logger";
import { careersOf, internationalPhone } from "@/lib/batch-careers";
import { FILES_BUCKET } from "@/server/integrations/applications";

const log = createLogger("batch-applications");

const MAX_ATTEMPTS = 3;
const MAX_DELIVERY_ATTEMPTS = 3;
/** Wait before attempt 2, 3 … */
const BACKOFF_MS = [60_000, 5 * 60_000];
/** A lock older than this belongs to a process that died. */
const STALE_LOCK_MS = 10 * 60_000;
const POLL_MS = 15_000;
const PARALLEL = 2;

const retryAt = (attempt: number) => new Date(Date.now() + BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1]).toISOString();

async function admin() {
  return (await import("@/lib/supabase/admin")).supabaseAdmin;
}

export async function storeResume(
  organizationId: string,
  batchId: string,
  applicationId: string,
  resume: { fileName: string; bytes: Buffer; contentType: string },
) {
  const db = await admin();
  const ext = (resume.fileName.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? "bin").toLowerCase();
  const path = `orgs/${organizationId}/batch-applications/${batchId}/${applicationId}.${ext}`;
  const { error } = await db.storage
    .from(FILES_BUCKET)
    .upload(path, resume.bytes, { contentType: resume.contentType, upsert: true });
  if (error) throw new Error(`Could not store the resume: ${error.message}`);
  return { path, fileName: resume.fileName, type: resume.contentType, size: resume.bytes.length };
}

/** Text and structured profile of the CV. Never throws: the form fields are enough to continue. */
async function readCv(db: any, app: any, defaultCountryCode: string | undefined) {
  const { heuristicCandidateProfile, extractCandidateProfile } = await import("@/lib/documents/cv-profile");
  const stated = [
    `# ${app.name}`,
    app.experienceYears != null ? `Total experience: ${app.experienceYears} years` : "",
    app.coverNote ? `Note from the candidate:\n${app.coverNote}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  let markdown = "";
  let method = "application-form";
  if (app.resume?.path) {
    try {
      const { data, error } = await db.storage.from(FILES_BUCKET).download(app.resume.path);
      if (error || !data) throw new Error(error?.message ?? "Resume file is missing");
      const { extractDocument } = await import("@/lib/documents/extract");
      const doc = await extractDocument(Buffer.from(await data.arrayBuffer()), app.resume.fileName, app.resume.type, {
        organizationId: app.organizationId,
        signal: AbortSignal.timeout(60_000),
      });
      markdown = doc.markdown;
      method = doc.method;
    } catch (err) {
      log.warn(`Application ${app.id}: could not read the resume`, err);
    }
  }
  const source = [markdown, stated].filter(Boolean).join("\n\n");
  let found: Awaited<ReturnType<typeof extractCandidateProfile>> | null = null;
  try {
    if (markdown) {
      found = await extractCandidateProfile(markdown, {
        defaultCountryCode,
        organizationId: app.organizationId,
        signal: AbortSignal.timeout(45_000),
        fileName: app.resume.fileName,
      });
    }
  } catch (err) {
    log.warn(`Application ${app.id}: could not profile the resume`, err);
  }
  const { profile, reviewFlags } = found ?? heuristicCandidateProfile(source, defaultCountryCode);
  return {
    markdown: source,
    method,
    profile: {
      ...profile,
      totalExperienceYears:
        app.experienceYears != null ? Number(app.experienceYears) : profile.totalExperienceYears,
    },
    reviewFlags,
  };
}

async function createInterviewFor(db: any, app: any) {
  const { data: batch } = await db.from("interview_batches").select("*").eq("id", app.batchId).single();
  if (!batch) throw new Error("The batch no longer exists");

  // A crash after creating the candidate must not create a second interview.
  const { data: existing } = await db
    .from("candidates")
    .select("id")
    .eq("batchId", app.batchId)
    .eq("email", app.email)
    .limit(1)
    .maybeSingle();
  if (existing) return { candidateId: existing.id as string, batch };

  const defaultCountryCode = (batch.settings as { defaultCountryCode?: string } | null)?.defaultCountryCode;
  const cv = await readCv(db, app, defaultCountryCode);
  const { generateBatchCandidate } = await import("@/server/batch-candidate-generation");
  const created = await generateBatchCandidate(db, {
    batch,
    organizationId: app.organizationId,
    input: {
      fileName: app.resume?.fileName ?? "application",
      extractionMethod: cv.method,
      resumeMarkdown: cv.markdown,
      profile: cv.profile,
      reviewFlags: cv.reviewFlags,
      contact: {
        name: app.name,
        email: app.email,
        phone: internationalPhone(app.phone, defaultCountryCode) ?? app.phone,
      },
    },
  });
  return { candidateId: created.candidateId, batch };
}

/** Move the CV next to the candidate's other media and set the link expiry. */
async function finishCandidate(db: any, app: any, candidateId: string, batch: any) {
  const days = careersOf(batch).linkExpiryDays ?? 7;
  const update: Record<string, unknown> = { expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() };
  if (app.resume?.path) {
    try {
      const { data: c } = await db.from("candidates").select("name, email, profile").eq("id", candidateId).single();
      const { cvObjectName, mediaObjectKey } = await import("@/lib/storage-paths");
      const path = mediaObjectKey({
        orgId: app.organizationId,
        projectId: batch.projectId,
        candidateId,
        candidateName: c.name,
        candidateEmail: c.email,
        kind: "CV",
        fileName: cvObjectName(candidateId, app.resume.fileName),
      });
      const { data: file, error } = await db.storage.from(FILES_BUCKET).download(app.resume.path);
      if (error || !file) throw new Error(error?.message ?? "Resume file is missing");
      const uploaded = await db.storage
        .from(FILES_BUCKET)
        .upload(path, Buffer.from(await file.arrayBuffer()), { contentType: app.resume.type, upsert: true });
      if (uploaded.error) throw new Error(uploaded.error.message);
      update.profile = { ...(c.profile ?? {}), fileName: app.resume.fileName, cvPath: path, cvType: app.resume.type, cvSize: app.resume.size };
      await db.storage.from(FILES_BUCKET).remove([app.resume.path]);
    } catch (err) {
      log.warn(`Application ${app.id}: could not attach the CV to the candidate`, err);
    }
  }
  await db.from("candidates").update(update).eq("id", candidateId);
}

/** Returns the row update describing how sending went. */
async function deliver(db: any, app: any, candidateId: string) {
  const { loadDeliveryConfig, sendCandidateInvite } = await import("@/server/invite-delivery");
  const cfg = await loadDeliveryConfig(db, app.organizationId);
  const emailReady = !!cfg[cfg.defaultEmailProvider];
  // Email goes once; only WhatsApp is retried.
  const sent = await sendCandidateInvite(db, app.organizationId, candidateId, {
    email: emailReady && app.deliveryAttempts === 0,
    whatsapp: true,
  });
  if (sent.whatsapp?.status === "sent") {
    return { status: "WHATSAPP_SENT", nextAttemptAt: null, error: null };
  }
  const attempt = app.deliveryAttempts + 1;
  const retry = !!cfg.resilio && sent.whatsapp?.status === "failed" && attempt < MAX_DELIVERY_ATTEMPTS;
  return {
    status: "INTERVIEW_CREATED",
    deliveryAttempts: attempt,
    nextAttemptAt: retry ? retryAt(attempt) : null,
    error: `WhatsApp: ${sent.whatsapp?.error ?? "not sent"}`.slice(0, 500),
  };
}

/**
 * Take the lock: a free row, or one whose holder died. Two plain updates on purpose:
 * PostgREST re-applies an `or` filter to the updated row, so `lockedAt.is.null` in
 * one would never match the row it just locked.
 */
async function claim(db: any, id: string) {
  const now = new Date().toISOString();
  const stale = new Date(Date.now() - STALE_LOCK_MS).toISOString();
  const update = () => db.from("batch_applications").update({ lockedAt: now }).eq("id", id).lte("nextAttemptAt", now);
  const free = await update().is("lockedAt", null).select("*").maybeSingle();
  if (free.data || free.error) return free;
  return update().lt("lockedAt", stale).select("*").maybeSingle();
}

/** Process one application if it is due and no one else holds it. */
export async function processApplication(id: string): Promise<void> {
  const db: any = await admin();
  const { data: app, error: claimError } = await claim(db, id);
  if (claimError) log.error(`Application ${id}: could not claim`, claimError.message);
  if (!app) return;

  const save = async (patch: Record<string, unknown>) => {
    const { error } = await db.from("batch_applications").update(patch).eq("id", id);
    if (error) log.error(`Application ${id}: could not save progress`, error.message);
  };

  let candidateId = app.candidateId as string | null;
  try {
    if (!candidateId) {
      await save({ status: "PROCESSING" });
      const created = await createInterviewFor(db, app);
      await finishCandidate(db, app, created.candidateId, created.batch);
      candidateId = created.candidateId;
      await save({ candidateId, status: "INTERVIEW_CREATED", error: null });
    }
    await save({ ...(await deliver(db, app, candidateId)), lockedAt: null });
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    log.error(`Application ${id} failed`, message);
    if (candidateId) {
      const attempt = app.deliveryAttempts + 1;
      await save({
        status: "INTERVIEW_CREATED",
        deliveryAttempts: attempt,
        nextAttemptAt: attempt < MAX_DELIVERY_ATTEMPTS ? retryAt(attempt) : null,
        error: message,
        lockedAt: null,
      });
      return;
    }
    const attempt = app.attempts + 1;
    const final = attempt >= MAX_ATTEMPTS;
    await save({
      status: final ? "FAILED" : "RECEIVED",
      attempts: attempt,
      nextAttemptAt: final ? null : retryAt(attempt),
      error: message,
      lockedAt: null,
    });
  }
}

let draining: Promise<void> | null = null;
let again = false;

async function drain() {
  const db: any = await admin();
  do {
    again = false;
    // A row that stays due (claim or save failed) is left for the next tick, not retried in a tight loop.
    const seen = new Set<string>();
    for (;;) {
      const now = new Date().toISOString();
      const stale = new Date(Date.now() - STALE_LOCK_MS).toISOString();
      const { data, error } = await db
        .from("batch_applications")
        .select("id")
        .lte("nextAttemptAt", now)
        .or(`lockedAt.is.null,lockedAt.lt."${stale}"`)
        .order("nextAttemptAt", { ascending: true })
        .limit(PARALLEL + seen.size);
      // Table missing (migration not applied yet) or DB down: try again on the next tick.
      if (error) log.error("Could not read due applications", error.message);
      const due = ((data ?? []) as { id: string }[]).filter((r) => !seen.has(r.id)).slice(0, PARALLEL);
      if (!due.length) break;
      due.forEach((r) => seen.add(r.id));
      await Promise.all(due.map((r) => processApplication(r.id)));
    }
  } while (again);
}

/** Start processing now (safe to call often). */
export function kickApplicationWorker(): void {
  if (draining) {
    again = true;
    return;
  }
  draining = drain()
    .catch((err) => log.error("Application worker failed", err))
    .finally(() => {
      draining = null;
    });
}

let started = false;

export function startApplicationWorker(): void {
  if (started) return;
  started = true;
  setInterval(kickApplicationWorker, POLL_MS).unref?.();
}
