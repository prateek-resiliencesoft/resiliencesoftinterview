"use client";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { formatInstantDdMm } from "@/lib/date-time-picker";
import { trpc } from "@/lib/trpc/client";
import { useEffect, useRef } from "react";

const LABELS = {
  RECEIVED: "Waiting",
  PROCESSING: "Creating interview",
  INTERVIEW_CREATED: "Not sent on WhatsApp",
  FAILED: "Failed",
} as const;

/** Batch ID for the career site, plus applications from it that still need attention. */
export function CareerApplications({ batchId, canEdit }: { batchId: string; canEdit: boolean }) {
  const { toast } = useToast();
  const utils = trpc.useUtils();
  const applications = trpc.batch.applications.useQuery(
    { batchId },
    { refetchInterval: (rows) => (rows?.some((r) => r.nextAttemptAt) ? 10_000 : 60_000) },
  );
  const rows = applications.data ?? [];

  // A new interview appeared: refresh the candidate table above.
  const created = rows.filter((r) => !r.candidateId).length;
  const previous = useRef(created);
  useEffect(() => {
    if (created < previous.current) void utils.batch.getById.invalidate({ id: batchId });
    previous.current = created;
  }, [created, batchId, utils]);

  const retry = trpc.batch.retryApplication.useMutation({
    onSuccess: () => void utils.batch.applications.invalidate({ batchId }),
    onError: (e) => toast({ title: "Could not retry", description: e.message, variant: "destructive" }),
  });

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Career site applications</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Batch ID for the API: <code className="select-all rounded bg-muted px-1.5 py-0.5 text-foreground">{batchId}</code>
        </p>
        {rows.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-3 border-t pt-3">
            <div className="min-w-[200px] flex-1">
              <p className="font-medium">{r.name}</p>
              <p className="text-xs text-muted-foreground">
                {r.email} · {r.phone} · {formatInstantDdMm(r.createdAt)}
              </p>
              {r.error && <p className="mt-1 text-xs text-destructive">{r.error}</p>}
            </div>
            <Badge variant={r.status === "FAILED" ? "destructive" : "secondary"}>{LABELS[r.status]}</Badge>
            {canEdit && (r.status === "FAILED" || (r.status === "INTERVIEW_CREATED" && !r.nextAttemptAt)) && (
              <Button
                size="sm"
                variant="outline"
                disabled={retry.isLoading}
                onClick={() => retry.mutate({ batchId, applicationId: r.id })}
              >
                Retry
              </Button>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
