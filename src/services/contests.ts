import type { Contest } from "@prisma/client";

export type ContestPhase = "draft" | "upcoming" | "open" | "judging" | "completed" | "cancelled";

export function phaseOf(contest: Pick<Contest, "status" | "opensAt" | "closesAt">, now = new Date()): ContestPhase {
  if (contest.status === "draft") return "draft";
  if (contest.status === "cancelled") return "cancelled";
  if (contest.status === "completed") return "completed";
  if (contest.opensAt > now) return "upcoming";
  if (contest.closesAt > now) return "open";
  return "judging";
}
