/**
 * Career-site side of a batch: the job opening details kept in
 * `interview_batches.settings.careers`, and the pure rules shared by the API,
 * the worker and the dashboard.
 */
import { z } from "zod";
import { normalizeCandidatePhone } from "@/lib/candidate-duplicates";

export const careersSettings = z.object({
  /** Show this opening on the public careers page. */
  published: z.boolean().default(false),
  jobTitle: z.string().trim().max(160).optional(),
  location: z.string().trim().max(160).optional(),
  employmentType: z.string().trim().max(60).optional(),
  experience: z.string().trim().max(60).optional(),
  skills: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  /** ISO time after which no more applications are accepted. */
  closesAt: z.string().max(40).nullable().optional(),
  /** How long a candidate's interview link stays valid. */
  linkExpiryDays: z.number().int().min(1).max(90).optional(),
  resumeRequired: z.boolean().optional(),
  /** Stop taking applications now, whatever the closing date says. */
  closed: z.boolean().optional(),
});
export type CareersSettings = z.infer<typeof careersSettings>;

export type BatchJobRow = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt?: string | null;
  settings: Record<string, unknown> | null;
};

export type JobStatus = "open" | "closed" | "expired";

export function careersOf(batch: Pick<BatchJobRow, "settings">): Partial<CareersSettings> {
  return ((batch.settings ?? {}) as { careers?: Partial<CareersSettings> }).careers ?? {};
}

export function jobStatus(careers: Partial<CareersSettings>, now = Date.now()): JobStatus {
  if (careers.closed) return "closed";
  const closes = careers.closesAt ? Date.parse(careers.closesAt) : NaN;
  return !Number.isNaN(closes) && closes <= now ? "expired" : "open";
}

/** What a career site gets for one batch. Internal settings are never included. */
export function toJobOpening(batch: BatchJobRow, origin = "", now = Date.now()) {
  const s = (batch.settings ?? {}) as Record<string, unknown>;
  const c = careersOf(batch);
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  return {
    id: batch.id,
    name: batch.name,
    job_title: c.jobTitle || batch.name,
    role: text(s.roleDescription),
    job_description: text(s.jobDescription),
    location: c.location || null,
    employment_type: c.employmentType || null,
    experience: c.experience || null,
    skills: c.skills ?? [],
    interview_type: text(s.interviewType) ?? "technical",
    duration_minutes: typeof s.durationMinutes === "number" ? s.durationMinutes : 20,
    language: text(s.language) ?? "en",
    published: c.published === true,
    status: jobStatus(c, now),
    closes_at: c.closesAt || null,
    link_expiry_days: c.linkExpiryDays ?? 7,
    resume_required: c.resumeRequired !== false,
    apply_url: `${origin}/api/v1/batches/${batch.id}/candidates`,
    created_at: batch.createdAt,
    updated_at: batch.updatedAt ?? null,
  };
}

/**
 * WhatsApp needs a country code. Accepts "+91 98765 43210"; adds the batch's
 * default code to a bare 10-digit number. Null when it cannot be made valid.
 */
export function internationalPhone(raw: string, defaultCountryCode?: string | null): string | null {
  const trimmed = raw.trim();
  const compact = trimmed.replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(compact)) return compact;
  const code = (defaultCountryCode ?? "").replace(/\D/g, "");
  if (code && /^\d{10}$/.test(compact)) return `+${code}${compact}`;
  return null;
}

export const emailKey = (email: string) => email.trim().toLowerCase();
export const phoneKey = (phone: string) => normalizeCandidatePhone(phone) ?? phone;

export type ApplicationStatus = "received" | "interview_created" | "whatsapp_sent" | "failed" | "completed";

/** Stored processing state + interview session → the status the API reports. */
export function applicationStatus(stored: string, sessionStatus?: string | null): ApplicationStatus {
  if (sessionStatus === "COMPLETED" || sessionStatus === "DISQUALIFIED") return "completed";
  if (stored === "WHATSAPP_SENT") return "whatsapp_sent";
  if (stored === "INTERVIEW_CREATED") return "interview_created";
  if (stored === "FAILED") return "failed";
  return "received";
}
