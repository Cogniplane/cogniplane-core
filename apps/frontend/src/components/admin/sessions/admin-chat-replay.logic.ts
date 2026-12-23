/**
 * Map a backend message status to the visual class fragment used by the
 * card. Live chat normalizes to: pending | streaming | completed | error.
 * Anything else (`failed` from older shapes; truly unknown values) is
 * coerced to `completed` so the layout doesn't break.
 */
export function chatReplayStatusClass(status: string): string {
  if (status === "failed") return "error";
  if (
    status === "pending" ||
    status === "streaming" ||
    status === "completed" ||
    status === "error"
  ) {
    return status;
  }
  return "completed";
}
