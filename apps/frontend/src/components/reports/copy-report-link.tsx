"use client";

import { Link2 } from "lucide-react";
import { useState } from "react";
import { reportPath } from "../../lib/reports-api";
import { Button } from "../ui/button";

export function CopyReportLink({ reportId, publicationId }: { reportId: string; publicationId: string }) {
  const [copied, setCopied] = useState<string>();
  const [fallback, setFallback] = useState<string>();
  async function copy() {
    const url = new URL(reportPath(reportId, publicationId), window.location.origin).href;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(publicationId);
      setFallback(undefined);
    } catch {
      setFallback(url);
    }
  }
  return (
    <div className="max-w-full space-y-1">
      <Button variant="outline" onClick={copy}>
        <Link2 aria-hidden />
        Copy period link
      </Button>
      {copied === publicationId && (
        <p role="status" className="text-xs text-on-surface-variant">
          Copied. Only approved readers can open it.
        </p>
      )}
      {fallback && fallback.endsWith(reportPath(reportId, publicationId)) && (
        <input
          aria-label="Period link"
          className="block w-full rounded-md border border-input bg-control p-2 text-sm"
          readOnly
          value={fallback}
          onFocus={(event) => event.target.select()}
        />
      )}
    </div>
  );
}
