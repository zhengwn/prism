import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

export function useProcessing() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["processing"],
    queryFn: () => api.processing(),
    staleTime: 1000,
    refetchInterval: 3000,
  });
  const control = useMutation({
    mutationFn: api.controlProcessing,
    onSuccess: (data) => {
      qc.setQueryData(["processing"], data);
      void qc.invalidateQueries({ queryKey: ["processing-tasks"] });
      void qc.invalidateQueries({ queryKey: ["distillPending"] });
    },
  });
  return { status: query.data, unavailable: query.isError, control };
}

export function useProcessingUpdates() {
  const { status, unavailable } = useProcessing();
  const qc = useQueryClient();
  const indexed = status?.embed.done;
  const distilled = status?.distill.done;
  useEffect(() => {
    if (indexed !== undefined) void qc.invalidateQueries({ queryKey: ["search-status"] });
  }, [indexed, qc]);
  useEffect(() => {
    if (distilled === undefined) return;
    for (const key of ["items", "item", "distillPending"]) {
      void qc.invalidateQueries({ queryKey: [key] });
    }
  }, [distilled, qc]);

  return { status, unavailable };
}
