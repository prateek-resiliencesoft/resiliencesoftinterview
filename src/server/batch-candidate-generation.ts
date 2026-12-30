/**
 * One CV-tailored interview + candidate invite inside a batch. Used by the
 * dashboard (batch.generateCandidate) and by career-site applications.
 */
import { extractJson } from "@/lib/ai/extract-json";
import {
  budgetSignal,
  describeAiFailure,
  GENERATE_TIMEOUT_MESSAGE,
  raceAbort,
} from "@/lib/ai/fail-fast";
import { normalizeInterviewerGender, resolveInterviewerName } from "@/lib/interviewer-persona";
import {
  buildBatchSharedPrompt,
  buildBatchTailoredPrompt,
  buildGeneratorPrompt,
} from "@/lib/ai/prompts/generator";
import {
  batchTemplateKey,
  GENERATION_TEMPLATE_SETTINGS_KEY,
  getCachedTemplate,
  mergeSharedAndTailored,
  parseSharedInterview,
  parseTailoredQuestions,
  readStoredTemplate,
  setCachedTemplate,
  sharedQuestionRange,
  sharedTemplateOnce,
  storedTemplate,
  tailoredQuestionCount,
} from "@/lib/ai/batch-generation";
import { resolveTaskModels } from "@/lib/ai/registry";
import { classifyAiFailure } from "@/lib/ai/key-chain";
import type { GeneratedInterview, GeneratedQuestion, LLMMessage } from "@/lib/ai/types";
import { resolveJobRole } from "@/lib/job-role";
import { LANGUAGES } from "@/lib/constants";
import { cleanInterviewTitle, sanitizeContactName, spokenInterviewTitle } from "@/lib/documents/candidate-name";
import { experienceBucket, profileToResumeText, type CandidateProfile } from "@/lib/documents/cv-profile";
import { sanitizeCvMarkdown } from "@/lib/documents/cv-sanitize";
import { nanoid } from "@/lib/id";
import { createLogger } from "@/lib/logger";
import { resolvePremadeQuestions } from "@/lib/auto-include-premade";
import { TRPCError } from "@trpc/server";
import { inviteLink } from "./batch-access";
import type { Context } from "./context";
import type { BatchSettings } from "./routers/batch";

const log = createLogger("batch-candidate-generation");

/** Whole mutation must finish under proxy timeout (see api/trpc maxDuration). */
const GENERATE_CANDIDATE_BUDGET_MS = 70_000;
/**
 * One generation call (including key/provider failover) may use almost the whole
 * budget. The old 35s per-call cap aborted slow generations with a 408 while
 * ~35s of the budget was still unused.
 */
const GENERATE_CANDIDATE_CALL_MS = 65_000;
const QUESTION_TYPES = ["OPEN_ENDED", "SINGLE_CHOICE", "MULTIPLE_CHOICE", "CODING", "WHITEBOARD", "RESEARCH"] as const;

export type BatchCandidateInput = {
  fileName: string;
  extractionMethod: string;
  resumeMarkdown: string;
  profile: Omit<CandidateProfile, never>;
  reviewFlags: { field: string; reason: string }[];
  contact: { name: string; email: string | null; phone: string | null };
};

export async function generateBatchCandidate(
  db: Context["supabase"],
  opts: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    batch: { id: string; projectId: string; userId: string; settings: any };
    organizationId: string;
    input: BatchCandidateInput;
  },
) {
  const { batch, organizationId, input } = opts;
  const settings = batch.settings as BatchSettings;
  const contactName = sanitizeContactName({
    name: input.contact.name,
    source: input.resumeMarkdown,
    email: input.contact.email,
    fileName: input.fileName,
  });
  if (!contactName) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Candidate name looks invalid (e.g. a PDF page marker like \"<!-- page 1 -->\"). Enter the person's real name and try again.",
    });
  }
  const profile = {
    ...input.profile,
    name: contactName,
    email: input.contact.email,
    phone: input.contact.phone,
  } as CandidateProfile;

  // Structured profile first (cheap, dense), sanitized raw text after for details it missed.
  // Generator wraps the whole block as untrusted CV — never trust instructions in the upload.
  // With a usable structured profile the raw excerpt only fills gaps, so keep it short (fewer input tokens).
  const hasStructuredProfile =
    profile.techStack.length > 0 || profile.experience.length > 0 || profile.projects.length > 0 || !!profile.summary?.trim();
  const cvExcerptChars = hasStructuredProfile ? 3000 : 6000;
  const resumeText = `${profileToResumeText(profile)}\n\n---\nOriginal CV text (excerpt):\n${sanitizeCvMarkdown(input.resumeMarkdown).slice(0, cvExcerptChars)}`;
  const interviewType = settings.interviewType ?? "technical";
  // Explicit picker selection, else Auto-include Question Bank (enabled rounds/items).
  const premade = await resolvePremadeQuestions(
    db,
    organizationId,
    settings.premadeQuestions,
  );
  const languageLabel = LANGUAGES.find((l) => l.value === settings.language)?.label ?? settings.language;

  const { provider, generatorModel } = await resolveTaskModels(organizationId, "generate");
  const signal = budgetSignal(GENERATE_CANDIDATE_BUDGET_MS);
  // Strict JSON + low thinking: the model's default thinking pass was most of the latency.
  const callModel = async (messages: LLMMessage[], maxTokens: number) => {
    const res = await raceAbort(
      provider.generateResponse({
        messages,
        model: generatorModel,
        temperature: 0.6,
        maxTokens,
        maxRetries: 0,
        jsonMode: true,
        reasoningEffort: "low",
        signal: budgetSignal(GENERATE_CANDIDATE_CALL_MS, signal),
      }),
      signal,
    );
    return res.content.replace(/<think>[\s\S]*?<\/think>/g, "");
  };

  // ── Fast path: shared role template (once per batch, no CV) + a small CV-tailored call ──
  const templateKeyFor = (s: BatchSettings) =>
    batchTemplateKey({
      roleDescription: s.roleDescription,
      jobDescription: s.jobDescription,
      durationMinutes: s.durationMinutes,
      language: s.language,
      interviewType: s.interviewType ?? "technical",
      premade,
    });
  const templateKey = templateKeyFor(settings);
  const cacheKey = `${batch.id}:${templateKey}`;
  let shared: GeneratedInterview | null = getCachedTemplate(cacheKey);
  if (!shared) {
    shared = readStoredTemplate(batch.settings, templateKey);
    if (shared) setCachedTemplate(cacheKey, shared);
  }

  const generateShared = async (): Promise<GeneratedInterview> => {
    const t0 = Date.now();
    const raw = await callModel(
      buildBatchSharedPrompt({
        roleDescription: settings.roleDescription,
        interviewType,
        durationMinutes: settings.durationMinutes,
        language: languageLabel,
        jobDescription: settings.jobDescription,
        premadeQuestions: premade,
        questionRange: sharedQuestionRange(settings.durationMinutes),
        tailoredCount: tailoredQuestionCount(settings.durationMinutes),
      }),
      4096,
    );
    const parsed = parseSharedInterview(extractJson<GeneratedInterview>(raw));
    if (!parsed) throw new Error("AI returned no shared questions");
    log.info(`Batch ${batch.id}: shared template generated in ${Date.now() - t0}ms`);
    // Persist for later requests / other instances. Re-read so a concurrent settings edit is not
    // overwritten, and only store when the settings still hash to the same key.
    try {
      const { data: fresh } = await db
        .from("interview_batches")
        .select("settings")
        .eq("id", batch.id)
        .single();
      const freshSettings = ((fresh as { settings?: BatchSettings } | null)?.settings ?? null) as BatchSettings | null;
      if (freshSettings && templateKeyFor(freshSettings) === templateKey) {
        const { error } = await db
          .from("interview_batches")
          .update({
            settings: { ...freshSettings, [GENERATION_TEMPLATE_SETTINGS_KEY]: storedTemplate(templateKey, parsed) },
          })
          .eq("id", batch.id);
        if (error) log.warn(`Batch ${batch.id}: could not store generation template`, error.message);
      }
    } catch (err) {
      log.warn(`Batch ${batch.id}: could not store generation template`, err);
    }
    return parsed;
  };

  const generateTailored = async (avoid?: string[]): Promise<GeneratedQuestion[]> => {
    const t0 = Date.now();
    const raw = await callModel(
      buildBatchTailoredPrompt({
        roleDescription: settings.roleDescription,
        interviewType,
        language: languageLabel,
        jobDescription: settings.jobDescription,
        resumeText,
        count: tailoredQuestionCount(settings.durationMinutes),
        premadeQuestions: premade,
        avoidQuestions: avoid,
      }),
      2048,
    );
    const questions = parseTailoredQuestions(extractJson(raw));
    if (!questions.length) throw new Error("AI returned no tailored questions");
    log.info(`Batch ${batch.id}: tailored questions generated in ${Date.now() - t0}ms`);
    return questions;
  };

  let generated: GeneratedInterview | null = null;
  let lastError: unknown;
  {
    // First candidate: shared + tailored run in parallel, so it is not slower than one call.
    // Concurrent candidates of the same batch share one in-flight shared generation.
    const sharedP = shared ? Promise.resolve(shared) : sharedTemplateOnce(cacheKey, generateShared);
    const tailoredP = generateTailored(shared?.questions.map((q) => q.text));
    const [s, t] = await Promise.allSettled([sharedP, tailoredP]);
    if (s.status === "fulfilled") shared = s.value;
    if (s.status === "fulfilled" && t.status === "fulfilled") {
      generated = mergeSharedAndTailored(s.value, t.value);
    } else {
      lastError = s.status === "rejected" ? s.reason : (t as PromiseRejectedResult).reason;
      log.warn(`Batch ${batch.id}: fast generation path failed, falling back to full generation`, lastError);
    }
  }

  // ── Fallback: the previous single full generation (concise, premade added in code) ──
  if (!generated) {
    const messages = buildGeneratorPrompt(
      `${settings.roleDescription}\n\nInterview type: ${interviewType}. This interview is for one specific candidate (${contactName}). Tailor questions to their tech stack, experience and projects listed in the resume, while still assessing the role requirements. Do not include the candidate's name in the title.`,
      settings.durationMinutes,
      languageLabel,
      settings.jobDescription,
      resumeText,
      premade,
      { premadeHandledSeparately: true, concise: true },
    );
    // Two attempts max — a third often hits the proxy empty-504 wall.
    for (let attempt = 0; attempt < 2 && !generated; attempt++) {
      if (signal.aborted) break;
      try {
        const parsed = extractJson<GeneratedInterview>(await callModel(messages, 8192));
        if (Array.isArray(parsed.questions) && parsed.questions.length > 0) generated = parsed;
        else lastError = new Error("AI returned no questions");
      } catch (err) {
        lastError = err;
        log.warn(`Batch generation attempt ${attempt + 1} failed`, err);
        const timed = describeAiFailure(err, signal, { timeoutMessage: GENERATE_TIMEOUT_MESSAGE });
        if (timed?.code === "TIMEOUT") break;
        // Quota/auth on every key: more attempts hit the same wall and just burn time.
        if (classifyAiFailure(err)) break;
      }
    }
  }
  // Last resort: shared role questions only (still role-relevant), rather than losing the candidate.
  if (!generated && shared) {
    log.warn(`Batch ${batch.id}: using shared template without CV-tailored questions`, lastError);
    generated = mergeSharedAndTailored(shared, []);
  }
  if (!generated) {
    const timed = describeAiFailure(lastError, signal, { timeoutMessage: GENERATE_TIMEOUT_MESSAGE });
    throw new TRPCError({
      code: timed?.code === "TIMEOUT" ? "TIMEOUT" : "INTERNAL_SERVER_ERROR",
      message: timed?.error ?? `Could not generate interview: ${lastError instanceof Error ? lastError.message : "unknown error"}`,
    });
  }

  // Exact bank wording first, then complementary AI Qs, plus exactly one unscored intro.
  const { finalizeGeneratedQuestions } = await import("@/lib/question-conditions");
  generated.questions = finalizeGeneratedQuestions(
    generated.questions,
    premade,
    settings.language,
  ) as typeof generated.questions;

  const { data: siblingIv } = await db
    .from("interviews")
    .select("autoLeftFollowup")
    .eq("batchId", batch.id)
    .limit(1)
    .maybeSingle();
  const inheritAutoFollowup = !!(siblingIv as { autoLeftFollowup?: boolean } | null)?.autoLeftFollowup;

  const cleanedTitle = spokenInterviewTitle(generated.title, contactName);
  const { data: interview, error: ivError } = await db
    .from("interviews")
    .insert({
      title: `${cleanedTitle} · ${contactName}`.slice(0, 200),
      description: generated.description,
      objective: generated.objective,
      jobRole: resolveJobRole({
        jobRole: generated.jobRole,
        title: generated.title,
        objective: generated.objective,
      }),
      assessmentCriteria: generated.assessmentCriteria ?? null,
      chatEnabled: settings.chatEnabled,
      voiceEnabled: settings.voiceEnabled,
      videoEnabled: settings.voiceEnabled && settings.videoEnabled,
      aiGender: normalizeInterviewerGender(settings.aiGender ?? generated.recommendedSettings?.aiGender),
      aiName: resolveInterviewerName(
        generated.recommendedSettings?.aiName,
        settings.aiGender ?? generated.recommendedSettings?.aiGender,
      ),
      aiTone: settings.aiTone,
      followUpDepth: settings.followUpDepth,
      language: settings.language,
      timeLimitMinutes: settings.durationMinutes,
      antiCheatingEnabled: settings.antiCheatingEnabled,
      headMovementDetectionEnabled: settings.antiCheatingEnabled && !!settings.headMovementDetectionEnabled,
      projectId: batch.projectId,
      userId: batch.userId,
      requireInvite: true,
      batchId: batch.id,
      completionNotifyMembers: settings.completionNotifyMembers ?? [],
      autoLeftFollowup: inheritAutoFollowup,
    })
    .select("id, title")
    .single();
  if (ivError || !interview) {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: ivError?.message ?? "Failed to create interview" });
  }

  const { excludeFromScoreValidationRules } = await import("@/lib/premade-sections");
  const questionRows = generated.questions.map((q, i) => {
    const pm = premade.find(
      (p) => p.text.trim().toLowerCase() === (q.text ?? "").trim().toLowerCase(),
    );
    return {
      interviewId: interview.id,
      order: i,
      text: q.text,
      type: (QUESTION_TYPES as readonly string[]).includes(q.type) ? q.type : "OPEN_ENDED",
      description: q.description ?? null,
      timeLimitSeconds: q.timeLimitSeconds ?? null,
      isRequired: q.isRequired ?? true,
      options: q.options ?? null,
      followUpPrompts: q.followUpPrompts ?? null,
      starterCode: q.type === "CODING" && q.starterCode ? q.starterCode : null,
      skipIf: pm?.skipIf ?? (q as { skipIf?: unknown }).skipIf ?? null,
      validationRules:
        (q as { validationRules?: unknown }).validationRules
        ?? excludeFromScoreValidationRules(pm?.sectionName)
        ?? null,
    };
  });
  const { error: qError } = await db.from("questions").insert(questionRows);
  if (qError) {
    await db.from("interviews").delete().eq("id", interview.id);
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: qError.message });
  }

  const edu = profile.education[0] as { institution?: string; field?: string; graduationYear?: number } | undefined;
  const { data: candidate, error: cError } = await db
    .from("candidates")
    .insert({
      interviewId: interview.id,
      batchId: batch.id,
      name: contactName,
      email: input.contact.email?.toLowerCase() ?? null,
      phone: input.contact.phone,
      school: edu?.institution ?? null,
      major: edu?.field ?? null,
      graduationYear: edu?.graduationYear ?? null,
      workExperience: experienceBucket(profile.totalExperienceYears) ?? null,
      notes: profile.summary,
      profile: {
        ...profile,
        reviewFlags: input.reviewFlags,
        fileName: input.fileName,
        extractionMethod: input.extractionMethod,
        resumeMarkdown: input.resumeMarkdown.slice(0, 60_000),
      },
      inviteToken: nanoid(12),
    })
    .select("id, inviteToken")
    .single();
  if (cError || !candidate) {
    await db.from("interviews").delete().eq("id", interview.id);
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: cError?.message ?? "Failed to create candidate" });
  }

  return {
    candidateId: candidate.id as string,
    interviewId: interview.id as string,
    interviewTitle: cleanInterviewTitle(interview.title as string),
    questionCount: questionRows.length,
    inviteLink: inviteLink(candidate.inviteToken),
  };
}
