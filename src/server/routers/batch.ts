import { CANDIDATE_BATCH_PROFILE_PATHS, CANDIDATE_LIST_COLUMNS } from "@/lib/session-list-select";
import { compactListCandidate, listMessageCount } from "@/lib/list-row-compact";
import { assertNotDuplicateCandidate, canOverrideDuplicates } from "../candidate-duplicates";
import { assertCan, getPermissions, permissionDeniedMessage } from "../permissions";
import { publicBatchSettings } from "@/lib/ai/batch-generation";

import { cleanInterviewTitle } from "@/lib/documents/candidate-name";
import { type CandidateProfile } from "@/lib/documents/cv-profile";
import { formatScheduleNotice, type TemplateVars } from "@/lib/messaging/templates";
import { dispatchOutboundWebhook } from "@/lib/messaging/webhooks";
import { completionNotifyMembersSchema } from "@/lib/completion-notify";
import { careersSettings } from "@/lib/batch-careers";
import { generateBatchCandidate } from "../batch-candidate-generation";
import { questionSkipIfSchema } from "@/lib/question-conditions";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  inviteLink,
  resolveDefaultProjectId,
  verifyBatchAccess,
  verifyProjectAccess,
} from "../batch-access";
import { mergeInviteMessages, type InviteMessages } from "@/lib/messaging/invite-messages";
import { deliverEmail, deliverWhatsapp, loadDeliveryConfig } from "../invite-delivery";
import { protectedProcedure, router } from "../trpc";


const batchSettings = z.object({
  roleDescription: z.string().min(1).max(4000),
  jobDescription: z.string().max(20_000).optional(),
  durationMinutes: z.number().int().min(5).max(120).default(20),
  language: z.string().default("en"),
  interviewType: z.enum(["technical", "behavioral", "mixed", "screening"]).default("technical"),
  chatEnabled: z.boolean().default(true),
  voiceEnabled: z.boolean().default(true),
  videoEnabled: z.boolean().default(true),
  aiTone: z.enum(["CASUAL", "PROFESSIONAL", "FORMAL", "FRIENDLY"]).default("FRIENDLY"),
  aiGender: z.enum(["FEMALE", "MALE"]).default("FEMALE"),
  followUpDepth: z.enum(["LIGHT", "MODERATE", "DEEP"]).default("MODERATE"),
  antiCheatingEnabled: z.boolean().default(false),
  headMovementDetectionEnabled: z.boolean().default(false),
  defaultCountryCode: z.string().max(4).optional(),
  premadeQuestions: z
    .array(
      z.object({
        text: z.string(),
        type: z.string().optional(),
        sectionName: z.string().optional(),
        description: z.string().optional(),
        options: z.any().optional(),
        starterCode: z.any().optional(),
        skipIf: questionSkipIfSchema,
      }),
    )
    .max(50)
    .optional(),
  /** Team members to WhatsApp when any candidate in this batch finishes. */
  completionNotifyMembers: completionNotifyMembersSchema.optional(),
  /** Job opening details for the careers API. */
  careers: careersSettings.optional(),
});
export type BatchSettings = z.infer<typeof batchSettings>;

const profileSchema = z.object({
  name: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  location: z.string().nullable(),
  headline: z.string().nullable(),
  totalExperienceYears: z.number().nullable(),
  techStack: z.array(z.string()),
  experience: z.array(z.any()),
  projects: z.array(z.any()),
  education: z.array(z.any()),
  summary: z.string().nullable(),
});

const channelsSchema = z.object({ email: z.boolean(), whatsapp: z.boolean() });

type SessionStatus = "NOT_STARTED" | "IN_PROGRESS" | "COMPLETED" | "ABANDONED" | "DISQUALIFIED";

function candidateStatus(c: { session?: { status?: string } | null }): SessionStatus {
  return (c.session?.status as SessionStatus | undefined) ?? "NOT_STARTED";
}

function summarize(candidates: { session?: { status?: string } | null }[]) {
  const counts = { total: candidates.length, completed: 0, inProgress: 0, notStarted: 0, abandoned: 0, disqualified: 0 };
  for (const c of candidates) {
    const s = candidateStatus(c);
    if (s === "COMPLETED") counts.completed++;
    else if (s === "IN_PROGRESS") counts.inProgress++;
    else if (s === "ABANDONED") counts.abandoned++;
    else if (s === "DISQUALIFIED") counts.disqualified++;
    else counts.notStarted++;
  }
  return counts;
}

export const batchRouter = router({
  create: protectedProcedure
    .input(z.object({ projectId: z.string().optional(), name: z.string().min(1).max(160), settings: batchSettings }))
    .mutation(async ({ ctx, input }) => {
      const projectId = input.projectId ?? (await resolveDefaultProjectId(ctx.supabase, ctx.user.id));
      const { role, organizationId } = await verifyProjectAccess(ctx.supabase, projectId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);

      const { data, error } = await ctx.supabase
        .from("interview_batches")
        .insert({ name: input.name, projectId, userId: ctx.user.id, settings: input.settings })
        .select("*")
        .single();
      if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
      return data as { id: string; name: string; createdAt: string };
    }),

  list: protectedProcedure
    .input(z.object({ projectId: z.string().optional() }))
    .query(async ({ ctx, input }) => {
      const projectId = input.projectId ?? (await resolveDefaultProjectId(ctx.supabase, ctx.user.id));
      const access = await verifyProjectAccess(ctx.supabase, projectId, ctx.user.id);
      await assertCan(ctx.supabase, access.organizationId, ctx.user.id, "batches.view", access.role);
      const perms = await getPermissions(ctx.supabase, access.organizationId, ctx.user.id, access.role);

      const { data: batches, error } = await ctx.supabase
        .from("interview_batches")
        .select("id, name, createdAt, settings, candidates(id, emailStatus, whatsappStatus, session:sessions!candidates_sessionId_fkey(status))")
        .eq("projectId", projectId)
        .order("createdAt", { ascending: false });
      if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (batches ?? []).map((b: any) => {
        const settings = (b.settings ?? {}) as BatchSettings;
        return {
          id: b.id as string,
          name: b.name as string,
          createdAt: b.createdAt as string,
          roleDescription: settings.roleDescription ?? "",
          settings: {
            roleDescription: settings.roleDescription,
            jobDescription: settings.jobDescription,
            durationMinutes: settings.durationMinutes,
            language: settings.language,
            interviewType: settings.interviewType,
            chatEnabled: settings.chatEnabled,
            voiceEnabled: settings.voiceEnabled,
            videoEnabled: settings.videoEnabled,
            aiTone: settings.aiTone,
            aiGender: settings.aiGender,
            followUpDepth: settings.followUpDepth,
            antiCheatingEnabled: settings.antiCheatingEnabled,
            headMovementDetectionEnabled: settings.headMovementDetectionEnabled,
          },
          canEdit: perms.has("batches.manage"),
          canDelete: perms.has("batches.delete"),
          counts: summarize(b.candidates ?? []),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          invited: (b.candidates ?? []).filter((c: any) => c.emailStatus === "sent" || c.whatsappStatus === "sent").length,
        };
      });
    }),

  getById: protectedProcedure.input(z.object({ id: z.string() })).query(async ({ ctx, input }) => {
    const { batch, role, organizationId } = await verifyBatchAccess(ctx.supabase, input.id, ctx.user.id);
    const perms = await getPermissions(ctx.supabase, organizationId, ctx.user.id, role);
    if (!perms.has("batches.view")) {
      throw new TRPCError({ code: "FORBIDDEN", message: permissionDeniedMessage("batches.view") });
    }

    const { data: candidates, error } = await ctx.supabase
      .from("candidates")
      .select(
        // Slim columns: no full profile (CV text) or AI report; question count only.
        `${CANDIDATE_LIST_COLUMNS}, ${CANDIDATE_BATCH_PROFILE_PATHS}, session:sessions!candidates_sessionId_fkey(id, status, reportStatus, startedAt, completedAt, createdAt, interviewBeganAt, lastHeartbeatAt, lastActivityAt, totalDurationSeconds, endReason, preflightStep), interview:interviews(id, title, questions(count))`,
      )
      .eq("batchId", input.id)
      .order("createdAt", { ascending: true });
    if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = (candidates ?? []).map((raw: any) => compactListCandidate(raw)).map((c: any) => ({
      id: c.id as string,
      name: c.name as string,
      email: (c.email as string | null) ?? null,
      phone: (c.phone as string | null) ?? null,
      scheduledAt: (c.scheduledAt as string | null) ?? null,
      expiresAt: (c.expiresAt as string | null) ?? null,
      inviteToken: c.inviteToken as string,
      inviteLink: inviteLink(c.inviteToken),
      profile: (c.profile ?? null) as
        | (CandidateProfile & { reviewFlags?: { field: string; reason: string }[]; fileName?: string; extractionMethod?: string })
        | null,
      emailStatus: (c.emailStatus as string | null) ?? null,
      emailSentAt: (c.emailSentAt as string | null) ?? null,
      whatsappStatus: (c.whatsappStatus as string | null) ?? null,
      whatsappSentAt: (c.whatsappSentAt as string | null) ?? null,
      emailProvider: (c.emailProvider as string | null) ?? null,
      whatsappProvider: (c.whatsappProvider as string | null) ?? null,
      lastSendError: (c.lastSendError as string | null) ?? null,
      followupSentAt: (c.followupSentAt as string | null) ?? null,
      followupSentToken: (c.followupSentToken as string | null) ?? null,
      followupError: (c.followupError as string | null) ?? null,
      decisionStatus: (c.decisionStatus as string | null) ?? "none",
      status: candidateStatus(c),
      sessionId: (c.session?.id as string | undefined) ?? null,
      session: c.session
        ? {
            id: (c.session.id as string | undefined) ?? null,
            status: (c.session.status as string | undefined) ?? "NOT_STARTED",
            reportStatus: (c.session.reportStatus as string | undefined) ?? null,
            startedAt: (c.session.startedAt as string | undefined) ?? null,
            createdAt: (c.session.createdAt as string | undefined) ?? null,
            completedAt: (c.session.completedAt as string | undefined) ?? null,
            interviewBeganAt: (c.session.interviewBeganAt as string | undefined) ?? null,
            lastHeartbeatAt: (c.session.lastHeartbeatAt as string | undefined) ?? null,
            lastActivityAt: (c.session.lastActivityAt as string | undefined) ?? null,
            endReason: (c.session.endReason as string | undefined) ?? null,
            preflightStep: (c.session.preflightStep as string | undefined) ?? null,
          }
        : null,
      startedAt: (c.session?.startedAt as string | undefined) ?? null,
      completedAt: (c.session?.completedAt as string | undefined) ?? null,
      durationSeconds: (c.session?.totalDurationSeconds as number | undefined) ?? null,
      interviewId: c.interview?.id as string,
      interviewTitle: cleanInterviewTitle((c.interview?.title as string | undefined) ?? ""),
      questionCount: listMessageCount(c.interview?.questions),
    }));

    const { data: batchIv } = await ctx.supabase
      .from("interviews")
      .select("autoLeftFollowup")
      .eq("batchId", input.id)
      .limit(1)
      .maybeSingle();

    return {
      id: batch.id as string,
      name: batch.name as string,
      createdAt: batch.createdAt as string,
      // Private generation cache (generationTemplate) stays server-side.
      settings: publicBatchSettings(batch.settings as BatchSettings),
      canEdit: perms.has("batches.manage"),
      canDelete: perms.has("batches.delete"),
      canRemoveCandidates: perms.has("candidates.delete"),
      autoLeftFollowup: !!(batchIv as { autoLeftFollowup?: boolean } | null)?.autoLeftFollowup,
      counts: summarize(rows.map((r) => ({ session: { status: r.status === "NOT_STARTED" ? undefined : r.status } }))),
      candidates: rows,
    };
  }),

  /** Toggle auto incomplete follow-up for every interview in this batch (default off). */
  setAutoLeftFollowup: protectedProcedure
    .input(z.object({ batchId: z.string(), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const { role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      const { error } = await ctx.supabase
        .from("interviews")
        .update({ autoLeftFollowup: input.enabled })
        .eq("batchId", input.batchId);
      if (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: /autoLeftFollowup|42703|PGRST204/.test(`${error.code} ${error.message}`)
            ? "Apply db/init/42-auto-followup-decision-status.sql first."
            : error.message,
        });
      }
      return { ok: true, enabled: input.enabled };
    }),

  /** Generates one CV-tailored interview + candidate invite inside a batch. */
  generateCandidate: protectedProcedure
    .input(
      z.object({
        batchId: z.string(),
        fileName: z.string().max(260),
        extractionMethod: z.string().max(30),
        resumeMarkdown: z.string().max(60_000),
        profile: profileSchema,
        reviewFlags: z.array(z.object({ field: z.string(), reason: z.string() })).max(40),
        contact: z.object({
          name: z.string().min(1).max(120),
          email: z.string().email().nullable(),
          phone: z.string().max(20).nullable(),
        }),
        /** Owner/Admin only: add even though the email/phone already exists in the org. */
        allowDuplicate: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { batch, role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      // Refuse a CV whose email/phone is already a candidate in this org (before any AI work).
      if (!(input.allowDuplicate && canOverrideDuplicates(role))) {
        await assertNotDuplicateCandidate(ctx.supabase, organizationId, input.contact, { batchId: input.batchId });
      }
      // Interview creation is shared with career-site applications (public API).
      return generateBatchCandidate(ctx.supabase, {
        batch: { ...batch, userId: ctx.user.id },
        organizationId,
        input,
      });
    }),

  /**
   * Rename a batch and/or patch settings after creation.
   * Settings changes apply to future candidate generation; existing interviews stay as-is.
   */
  update: protectedProcedure
    .input(
      z
        .object({
          batchId: z.string(),
          name: z.string().trim().min(1).max(160).optional(),
          settings: batchSettings.partial().optional(),
        })
        .refine((v) => v.name !== undefined || (v.settings && Object.keys(v.settings).length > 0), {
          message: "Provide a name and/or settings to update",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      const { batch, role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      const patch: Record<string, unknown> = {};
      if (input.name !== undefined) patch.name = input.name;
      if (input.settings && Object.keys(input.settings).length > 0) {
        const prev = (batch.settings ?? {}) as BatchSettings;
        patch.settings = { ...prev, ...input.settings };
      }
      const { error } = await ctx.supabase.from("interview_batches").update(patch).eq("id", input.batchId);
      if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
      return { success: true, name: (patch.name as string | undefined) ?? (batch.name as string) };
    }),

  /** Update premade (and related) settings for future candidate generation. */
  updateSettings: protectedProcedure
    .input(
      z.object({
        batchId: z.string(),
        premadeQuestions: batchSettings.shape.premadeQuestions,
        roleDescription: z.string().max(4000).optional(),
        jobDescription: z.string().max(20_000).optional(),
        completionNotifyMembers: completionNotifyMembersSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { batch, role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      const prev = (batch.settings ?? {}) as BatchSettings;
      const next: BatchSettings = {
        ...prev,
        ...(input.premadeQuestions !== undefined ? { premadeQuestions: input.premadeQuestions } : {}),
        ...(input.roleDescription !== undefined ? { roleDescription: input.roleDescription } : {}),
        ...(input.jobDescription !== undefined ? { jobDescription: input.jobDescription } : {}),
        ...(input.completionNotifyMembers !== undefined
          ? { completionNotifyMembers: input.completionNotifyMembers }
          : {}),
      };
      const { error } = await ctx.supabase
        .from("interview_batches")
        .update({ settings: next })
        .eq("id", input.batchId);
      if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
      return { success: true };
    }),

  updateContact: protectedProcedure
    .input(
      z.object({
        candidateId: z.string(),
        name: z.string().min(1).max(120),
        email: z.string().email().nullable(),
        phone: z.string().max(20).nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { data: c } = await ctx.supabase.from("candidates").select("batchId").eq("id", input.candidateId).single();
      if (!c?.batchId) throw new TRPCError({ code: "NOT_FOUND", message: "Candidate not found" });
      const { role, organizationId } = await verifyBatchAccess(ctx.supabase, c.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      const { error } = await ctx.supabase
        .from("candidates")
        .update({ name: input.name, email: input.email?.toLowerCase() ?? null, phone: input.phone, updatedAt: new Date().toISOString() })
        .eq("id", input.candidateId);
      if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
      return { ok: true };
    }),

  /**
   * Remove a candidate from a batch only when they have not started the interview.
   * Deletes the per-candidate interview (cascades questions / sessions / candidate).
   */
  removeCandidate: protectedProcedure
    .input(z.object({ batchId: z.string(), candidateId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "candidates.delete", role);

      const { data: c, error: loadErr } = await ctx.supabase
        .from("candidates")
        .select("id, batchId, interviewId, session:sessions!candidates_sessionId_fkey(id, status, interviewBeganAt)")
        .eq("id", input.candidateId)
        .maybeSingle();
      if (loadErr) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: loadErr.message });
      }
      if (!c || c.batchId !== input.batchId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Candidate not found in this batch" });
      }

      const session = c.session as
        | { id?: string; status?: string; interviewBeganAt?: string | null }
        | null
        | undefined;
      const status = candidateStatus({ session });
      const began = !!session?.interviewBeganAt;
      if (status !== "NOT_STARTED" || began) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Can only remove candidates who have not started the interview",
        });
      }

      if (c.interviewId) {
        const { error } = await ctx.supabase.from("interviews").delete().eq("id", c.interviewId);
        if (error) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
        }
      } else {
        const { error } = await ctx.supabase.from("candidates").delete().eq("id", input.candidateId);
        if (error) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
        }
      }
      return { ok: true };
    }),

  /** Bulk remove not-started candidates from a batch. */
  removeCandidates: protectedProcedure
    .input(z.object({ batchId: z.string(), candidateIds: z.array(z.string()).min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const { role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "candidates.delete", role);

      const { data: rows, error: loadErr } = await ctx.supabase
        .from("candidates")
        .select("id, batchId, interviewId, session:sessions!candidates_sessionId_fkey(id, status, interviewBeganAt)")
        .eq("batchId", input.batchId)
        .in("id", input.candidateIds);
      if (loadErr) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: loadErr.message });
      }

      const removable: { id: string; interviewId: string | null }[] = [];
      const blocked: string[] = [];
      for (const c of rows ?? []) {
        const session = c.session as
          | { status?: string; interviewBeganAt?: string | null }
          | null
          | undefined;
        const status = candidateStatus({ session });
        if (status !== "NOT_STARTED" || session?.interviewBeganAt) {
          blocked.push(c.id as string);
          continue;
        }
        removable.push({
          id: c.id as string,
          interviewId: (c.interviewId as string | null) ?? null,
        });
      }

      if (!removable.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: blocked.length
            ? "Selected candidates have already started — none removed"
            : "No matching candidates to remove",
        });
      }

      const interviewIds = removable.map((r) => r.interviewId).filter(Boolean) as string[];
      const orphanIds = removable.filter((r) => !r.interviewId).map((r) => r.id);

      if (interviewIds.length) {
        const { error } = await ctx.supabase.from("interviews").delete().in("id", interviewIds);
        if (error) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
        }
      }
      if (orphanIds.length) {
        const { error } = await ctx.supabase.from("candidates").delete().in("id", orphanIds);
        if (error) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
        }
      }

      return { removed: removable.length, blocked: blocked.length };
    }),

  updateSchedule: protectedProcedure
    .input(
      z.object({
        candidateId: z.string(),
        scheduledAt: z.string().nullable().optional(),
        expiresAt: z.string().nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { data: c } = await ctx.supabase.from("candidates").select("batchId").eq("id", input.candidateId).single();
      if (!c?.batchId) throw new TRPCError({ code: "NOT_FOUND", message: "Candidate not found" });
      const { role, organizationId } = await verifyBatchAccess(ctx.supabase, c.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
      if (input.scheduledAt !== undefined) patch.scheduledAt = input.scheduledAt || null;
      if (input.expiresAt !== undefined) patch.expiresAt = input.expiresAt || null;
      const { error } = await ctx.supabase.from("candidates").update(patch).eq("id", input.candidateId);
      if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
      return { ok: true };
    }),

  /**
   * Send the "you left your interview" WhatsApp follow-up to every left-early candidate in the
   * batch it has not reached (optionally limited to candidateIds). Sequential: each send is
   * deduped and reports its own reason when skipped or failed.
   */
  sendLeftFollowups: protectedProcedure
    .input(z.object({ batchId: z.string(), candidateIds: z.array(z.string()).max(500).optional() }))
    .mutation(async ({ ctx, input }) => {
      const { role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      let q = ctx.supabase
        .from("candidates")
        .select("id, sessionId, session:sessions!candidates_sessionId_fkey(status)")
        .eq("batchId", input.batchId);
      if (input.candidateIds?.length) q = q.in("id", input.candidateIds);
      const { data, error } = await q;
      if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });

      const { sendLeftInterviewFollowup } = await import("../left-interview-followup");
      const out = { sent: 0, failed: 0, skipped: 0, firstError: null as string | null };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const row of (data ?? []) as any[]) {
        const session = Array.isArray(row.session) ? row.session[0] : row.session;
        if (!row.sessionId || session?.status !== "ABANDONED") continue;
        const r = await sendLeftInterviewFollowup(String(row.sessionId), { manual: true });
        out[r.status]++;
        if (r.status !== "sent" && r.error && !out.firstError) out.firstError = r.error;
      }
      return out;
    }),

  /** Sends invite links. Omit candidateIds to send to the whole batch. */
  sendInvites: protectedProcedure
    .input(
      z.object({
        batchId: z.string(),
        candidateIds: z.array(z.string()).max(1000).optional(),
        channels: channelsSchema,
        emailProvider: z.enum(["resend", "brevo"]).optional(),
        whatsappProvider: z.enum(["resilio"]).optional(),
        onlyUnsent: z.boolean().default(false),
        defaultScheduledAt: z.string().nullable().optional(),
        defaultExpiresAt: z.string().nullable().optional(),
        candidateSchedules: z
          .array(
            z.object({
              candidateId: z.string(),
              scheduledAt: z.string().nullable().optional(),
              expiresAt: z.string().nullable().optional(),
            }),
          )
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { batch, role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      if (!input.channels.email && !input.channels.whatsapp) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Choose at least one channel" });
      }

      const cfg = await loadDeliveryConfig(ctx.supabase, organizationId);
      const hasEmail = !!cfg.resend || !!cfg.brevo;
      if (input.channels.email && !hasEmail) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No email provider (Resend or Brevo) is configured. Go to Settings → Integrations." });
      }
      if (input.channels.whatsapp && !cfg.resilio) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "WhatsApp (ResilioHub) is not configured. Go to Settings → Integrations." });
      }

      let query = ctx.supabase
        .from("candidates")
        .select(
          "id, name, email, phone, inviteToken, emailStatus, whatsappStatus, scheduledAt, expiresAt, inviteMessages, interview:interviews(title)",
        )
        .eq("batchId", batch.id);
      if (input.candidateIds?.length) query = query.in("id", input.candidateIds);
      const { data: candidates, error } = await query;
      if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });

      const settings = batch.settings as BatchSettings;
      const results: { candidateId: string; email?: string; whatsapp?: string; error?: string }[] = [];

      // Small concurrency keeps provider rate limits happy (Resend: 2 req/s default).
      const queue = [...(candidates ?? [])];
      const worker = async () => {
        for (let c = queue.shift(); c; c = queue.shift()) {
          const override = input.candidateSchedules?.find((s) => s.candidateId === c.id);
          const scheduledAt = override?.scheduledAt !== undefined ? override.scheduledAt : input.defaultScheduledAt;
          const expiresAt = override?.expiresAt !== undefined ? override.expiresAt : input.defaultExpiresAt;

          const effectiveScheduledAt = scheduledAt !== undefined ? scheduledAt : (c.scheduledAt as string | null);
          const effectiveExpiresAt = expiresAt !== undefined ? expiresAt : (c.expiresAt as string | null);
          const scheduleNotice = formatScheduleNotice(effectiveScheduledAt, effectiveExpiresAt);

          const vars: TemplateVars = {
            name: c.name,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            interviewTitle: ((c.interview as any)?.title as string | undefined)?.split(" · ")[0] ?? batch.name,
            organization: cfg.organizationName,
            link: inviteLink(c.inviteToken),
            duration: `${settings.durationMinutes ?? 20} minutes`,
            batchName: batch.name,
            scheduledAt: effectiveScheduledAt ?? undefined,
            expiresAt: effectiveExpiresAt ?? undefined,
            scheduleNotice,
          };
          const update: Record<string, unknown> = {};
          if (scheduledAt !== undefined) update.scheduledAt = scheduledAt || null;
          if (expiresAt !== undefined) update.expiresAt = expiresAt || null;

          const errors: string[] = [];
          const row: (typeof results)[number] = { candidateId: c.id };

          const messagePatch: InviteMessages = {};
          if (input.channels.email && !(input.onlyUnsent && c.emailStatus === "sent")) {
            const r = await deliverEmail(cfg, c.email, vars, undefined, input.emailProvider);
            row.email = r.status;
            update.emailStatus = r.status;
            update.emailProvider = r.provider;
            if (r.status === "sent") {
              const sentAt = new Date().toISOString();
              update.emailSentAt = sentAt;
              messagePatch.email = {
                subject: r.subject,
                text: r.text,
                sentAt,
                provider: r.provider,
                to: String(c.email ?? ""),
              };
            }
            if (r.error) errors.push(`Email (${r.provider}): ${r.error}`);
          }
          if (input.channels.whatsapp && !(input.onlyUnsent && c.whatsappStatus === "sent")) {
            const phone = (c.phone as string | null)?.replace(/[\s()-]/g, "") || null;
            const r = await deliverWhatsapp(cfg, phone, vars);
            row.whatsapp = r.status;
            update.whatsappStatus = r.status;
            update.whatsappProvider = r.provider;
            if (r.status === "sent") {
              const sentAt = new Date().toISOString();
              update.whatsappSentAt = sentAt;
              messagePatch.whatsapp = {
                text: r.text,
                sentAt,
                provider: r.provider ?? "resilio",
                to: phone ?? "",
                templateName: r.templateName,
              };
            }
            if (r.error) errors.push(`WhatsApp: ${r.error}`);
          }
          if (Object.keys(messagePatch).length) {
            update.inviteMessages = mergeInviteMessages(c.inviteMessages, messagePatch);
          }
          if (Object.keys(update).length) {
            update.lastSendError = errors.length ? errors.join(" · ").slice(0, 500) : null;
            await ctx.supabase.from("candidates").update(update).eq("id", c.id);
          }
          if (errors.length) row.error = errors.join(" · ");
          results.push(row);

          // Dispatch outbound webhook if configured
          if (cfg.outboundWebhook && (update.emailStatus === "sent" || update.whatsappStatus === "sent")) {
            void dispatchOutboundWebhook({
              url: cfg.outboundWebhook.url,
              secret: cfg.outboundWebhook.secret,
              event: "candidate.invited",
              organizationId,
              subscribedEvents: cfg.outboundWebhook.events,
              data: {
                candidateId: c.id,
                name: c.name,
                email: c.email,
                phone: c.phone,
                batchId: batch.id,
                batchName: batch.name,
                interviewTitle: vars.interviewTitle,
                inviteLink: vars.link,
                scheduledAt: vars.scheduledAt,
                expiresAt: vars.expiresAt,
                emailStatus: update.emailStatus,
                emailProvider: update.emailProvider,
                whatsappStatus: update.whatsappStatus,
                whatsappProvider: update.whatsappProvider,
              },
            });
          }

          await new Promise((r) => setTimeout(r, 300));
        }
      };
      await Promise.all([worker(), worker()]);

      return {
        results,
        emailSent: results.filter((r) => r.email === "sent").length,
        whatsappSent: results.filter((r) => r.whatsapp === "sent").length,
        failed: results.filter((r) => r.error).length,
      };
    }),

  /** Career-site applications that still need attention: being prepared, failed, or not sent. */
  applications: protectedProcedure.input(z.object({ batchId: z.string() })).query(async ({ ctx, input }) => {
    const { role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id);
    await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.view", role);
    const { data, error } = await ctx.supabase
      .from("batch_applications")
      .select("id, name, email, phone, status, error, candidateId, nextAttemptAt, createdAt")
      .eq("batchId", input.batchId)
      .neq("status", "WHATSAPP_SENT")
      .order("createdAt", { ascending: false })
      .limit(100);
    if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
    return (data ?? []) as {
      id: string;
      name: string;
      email: string;
      phone: string;
      status: "RECEIVED" | "PROCESSING" | "INTERVIEW_CREATED" | "FAILED";
      error: string | null;
      candidateId: string | null;
      nextAttemptAt: string | null;
      createdAt: string;
    }[];
  }),

  retryApplication: protectedProcedure
    .input(z.object({ batchId: z.string(), applicationId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { role, organizationId } = await verifyBatchAccess(ctx.supabase, input.batchId, ctx.user.id, { write: true });
      await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.manage", role);
      const { retryApplication } = await import("../public-api/batches");
      const { data: batch } = await ctx.supabase
        .from("interview_batches")
        .select("projectId")
        .eq("id", input.batchId)
        .single();
      try {
        await retryApplication(
          { db: ctx.supabase, auth: { organizationId, projectIds: [batch!.projectId as string] } },
          input.batchId,
          input.applicationId,
        );
      } catch (err) {
        throw new TRPCError({ code: "BAD_REQUEST", message: err instanceof Error ? err.message : "Retry failed" });
      }
      return { ok: true };
    }),

  delete: protectedProcedure.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    const { role, organizationId } = await verifyBatchAccess(ctx.supabase, input.id, ctx.user.id, { write: true });
    await assertCan(ctx.supabase, organizationId, ctx.user.id, "batches.delete", role);
    // Resumes of career-site applications that never became candidates.
    const { data: applications } = await ctx.supabase
      .from("batch_applications")
      .select("resume")
      .eq("batchId", input.id);
    const resumes = (applications ?? [])
      .map((a) => (a.resume as { path?: string } | null)?.path)
      .filter((path): path is string => !!path);
    if (resumes.length) {
      const { storage } = await import("@/lib/storage");
      await storage.from("applications").remove(resumes);
    }
    // Interviews cascade to their candidates, questions and sessions.
    await ctx.supabase.from("interviews").delete().eq("batchId", input.id);
    const { error } = await ctx.supabase.from("interview_batches").delete().eq("id", input.id);
    if (error) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error.message });
    return { ok: true };
  }),
});
