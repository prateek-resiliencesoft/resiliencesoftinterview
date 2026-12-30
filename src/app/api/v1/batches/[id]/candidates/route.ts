import { routeHandler } from "@/server/public-api/handler";

export const dynamic = "force-dynamic";
export const GET = routeHandler("listBatchCandidates");
export const POST = routeHandler("applyToBatch");
