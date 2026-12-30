-- Career-site applications sent to a batch through the public API.
-- One row per applicant per batch; the app turns it into a candidate + interview
-- in the background and records delivery. Idempotent: safe to re-run.
CREATE TABLE IF NOT EXISTS public.batch_applications (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organizationId"   uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  "batchId"          uuid NOT NULL REFERENCES public.interview_batches(id) ON DELETE CASCADE,
  "candidateId"      uuid NULL REFERENCES public.candidates(id) ON DELETE CASCADE,
  "apiKeyId"         uuid NULL,
  "externalId"       text NULL,
  name               text NOT NULL,
  email              text NOT NULL,
  phone              text NOT NULL,
  -- Normalised contact values used to refuse a second application to the same batch.
  "emailKey"         text NOT NULL,
  "phoneKey"         text NOT NULL,
  "experienceYears"  numeric NULL,
  "coverNote"        text NULL,
  resume             jsonb NULL,
  status             text NOT NULL DEFAULT 'RECEIVED'
                     CHECK (status IN ('RECEIVED', 'PROCESSING', 'INTERVIEW_CREATED', 'WHATSAPP_SENT', 'FAILED')),
  attempts           int NOT NULL DEFAULT 0,
  "deliveryAttempts" int NOT NULL DEFAULT 0,
  "nextAttemptAt"    timestamptz NULL DEFAULT now(),
  "lockedAt"         timestamptz NULL,
  error              text NULL,
  "createdAt"        timestamptz NOT NULL DEFAULT now(),
  "updatedAt"        timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS batch_applications_email_uq ON public.batch_applications ("batchId", "emailKey");
CREATE UNIQUE INDEX IF NOT EXISTS batch_applications_phone_uq ON public.batch_applications ("batchId", "phoneKey");
CREATE INDEX IF NOT EXISTS batch_applications_queue_idx
  ON public.batch_applications ("nextAttemptAt") WHERE "nextAttemptAt" IS NOT NULL;
CREATE INDEX IF NOT EXISTS batch_applications_batch_idx ON public.batch_applications ("batchId", "createdAt" DESC);

DROP TRIGGER IF EXISTS batch_applications_updated_at ON public.batch_applications;
CREATE TRIGGER batch_applications_updated_at BEFORE UPDATE ON public.batch_applications
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

ALTER TABLE public.batch_applications ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.batch_applications TO service_role;

NOTIFY pgrst, 'reload schema';
