/**
 * Runs one registry endpoint as a Next.js route handler: API key auth, scope
 * check, rate limit (in validateApiKey), zod validation, usage logging and
 * consistent JSON errors.
 */
import { apiError, withApiKey, type ApiKeyAuth } from "@/lib/api-key-auth";
import { isCareersKey } from "@/lib/api-scopes";
import { supabaseAdmin } from "@/lib/supabase/admin";
import type { z } from "zod";
import { endpointById, type EndpointDef, type EndpointId } from "./endpoints";
import * as service from "./service";
import * as batches from "./batches";
import type { UploadedFile } from "./batches";
import { readBodyCapped, SubmissionError } from "@/server/integrations/applications";
import { ApiProblem, type ApiCtx } from "./service";
import { publicOrigin } from "./origin";
import { isBrowserEndpoint, isCrossOrigin, withCors } from "./cors";

type Input = { params?: Record<string, string>; query?: unknown; body?: unknown; file?: UploadedFile };

/** JSON bodies with base64 resumes, or multipart with one resume file. */
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;

async function readUpload(request: Request): Promise<{ raw: unknown; file?: UploadedFile }> {
  const type = request.headers.get("content-type") ?? "";
  const bytes = await readBodyCapped(request, MAX_UPLOAD_BYTES, "Request body exceeds 30 MB");
  if (!type.includes("multipart/form-data")) {
    try {
      return { raw: JSON.parse(new TextDecoder().decode(bytes)) };
    } catch {
      throw new ApiProblem("BAD_REQUEST", "Body must be JSON or multipart/form-data", 400);
    }
  }
  let form: FormData;
  try {
    form = await new Response(bytes, { headers: { "content-type": type } }).formData();
  } catch {
    throw new ApiProblem("BAD_REQUEST", "Could not parse the multipart body", 400);
  }
  const raw: Record<string, string> = {};
  let file: UploadedFile | undefined;
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      // Empty form inputs count as "not provided".
      if (value !== "") raw[key] = value;
    } else if (key === "resume" && value.size > 0) {
      file = { name: value.name || "resume", type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) };
    }
  }
  return { raw, file };
}

/** Map an endpoint to its service function. Shared with the MCP tools. */
export async function runEndpoint(e: EndpointDef, ctx: ApiCtx, input: Input): Promise<unknown> {
  const p = input.params as { id: string; applicationId: string } | undefined;
  switch (e.id) {
    case "listSessions":
      return service.listSessions(ctx, input.query as never);
    case "getSession":
      return service.getSession(ctx, p!.id);
    case "getResult":
      return service.getResult(ctx, p!.id);
    case "getTranscript":
      return service.getTranscript(ctx, p!.id);
    case "listInterviews":
      return service.listInterviews(ctx, input.query as never);
    case "listCandidates":
      return service.listCandidates(ctx, input.query as never);
    case "createInvite":
      return service.createInvite(ctx, input.body as never);
    case "listBatches":
      return batches.listBatches(ctx, input.query as never);
    case "getBatch":
      return batches.getBatch(ctx, p!.id);
    case "applyToBatch":
      return batches.applyToBatch(ctx, p!.id, input.body as never, input.file);
    case "applyToBatchBulk":
      return batches.applyToBatchBulk(ctx, p!.id, input.body as never);
    case "listBatchCandidates":
      return batches.listApplications(ctx, p!.id, input.query as never);
    case "getBatchCandidate":
      return batches.getApplication(ctx, p!.id, p!.applicationId);
    case "retryBatchCandidate":
      return batches.retryApplication(ctx, p!.id, p!.applicationId);
  }
}

export function zodDetails(error: z.ZodError) {
  const out: Record<string, string> = {};
  for (const issue of error.issues) out[issue.path.join(".") || "(root)"] = issue.message;
  return out;
}

export function problemResponse(err: unknown): Response {
  if (err instanceof ApiProblem) return apiError(err.code, err.message, err.status, err.details ? { details: err.details } : undefined);
  if (err instanceof SubmissionError) return apiError(err.code, err.message, err.status);
  console.error("[api/v1] unhandled error", err);
  return apiError("INTERNAL_ERROR", "Unexpected server error", 500);
}

export function ctxFor(auth: ApiKeyAuth, request: Request): ApiCtx {
  return {
    db: supabaseAdmin,
    auth: { organizationId: auth.organizationId, projectIds: auth.projectIds, scopes: auth.scopes, apiKeyId: auth.apiKeyId },
    origin: publicOrigin(request),
  };
}

/** Build a Next.js handler for one endpoint. */
export function routeHandler(id: EndpointId) {
  const e = endpointById(id);
  return async (request: Request, route?: { params?: Promise<Record<string, string>> | Record<string, string> }) => {
    const res = await withApiKey(request, e.scope, async (auth) => {
      if (isBrowserEndpoint(id) && isCrossOrigin(request) && !isCareersKey(auth.scopes)) {
        return apiError(
          "FORBIDDEN",
          `Browser code exposes the API key. Use a key with only "batches:read" and "applications:write" (the "Careers page key" choice). This key has: ${(auth.scopes ?? []).join(", ")}.`,
          403,
        );
      }
      const rawParams = (await route?.params) ?? {};
      const params = e.params ? e.params.safeParse(rawParams) : null;
      if (params && !params.success) return apiError("NOT_FOUND", "Not found", 404);

      let query: unknown;
      if (e.query) {
        const url = new URL(request.url);
        const parsed = e.query.safeParse(Object.fromEntries(url.searchParams));
        if (!parsed.success) return apiError("BAD_REQUEST", "Invalid query parameters", 400, { details: zodDetails(parsed.error) });
        query = parsed.data;
      }

      let body: unknown;
      let file: UploadedFile | undefined;
      if (e.body) {
        let raw: unknown;
        try {
          if (e.upload || e.id === "applyToBatchBulk") ({ raw, file } = await readUpload(request));
          else raw = await request.json();
        } catch (err) {
          if (err instanceof ApiProblem || err instanceof SubmissionError) return problemResponse(err);
          return apiError("BAD_REQUEST", "Body must be JSON", 400);
        }
        const parsed = e.body.safeParse(raw);
        if (!parsed.success) return apiError("BAD_REQUEST", "Invalid request body", 400, { details: zodDetails(parsed.error) });
        body = parsed.data;
      }

      try {
        const out = await runEndpoint(e, ctxFor(auth, request), { params: params?.data as Record<string, string> | undefined, query, body, file });
        return Response.json(out, { status: e.successStatus, headers: { "Cache-Control": "no-store" } });
      } catch (err) {
        return problemResponse(err);
      }
    });
    return isBrowserEndpoint(id) ? withCors(res) : res;
  };
}
