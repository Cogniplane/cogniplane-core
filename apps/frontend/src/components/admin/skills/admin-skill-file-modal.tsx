"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { SafeMarkdown } from "../../safe-markdown";

// react-syntax-highlighter's default export eagerly bundles every highlight.js
// grammar (100KB+). next/dynamic splits components, not the style object, so
// both static imports live inside ArtifactCodeBlock and this splits that —
// the same shape ArtifactPreviewModal uses.
const CodeBlock = dynamic(() => import("../../artifact-code-block"), { ssr: false });

import { getSkillRevisionFile, type SkillRevisionFilePreview } from "../../../lib/admin-api";
import { getPreviewLanguage, isCsvArtifact, isImageArtifact } from "../../../lib/artifact-preview";
import { CsvTablePreview } from "../../csv-table-preview";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Props = {
  skillId: string;
  skillRevisionId: number;
  path: string;
  onClose: () => void;
};

type LoadState =
  | { status: "loading" }
  | { status: "ready"; file: SkillRevisionFilePreview }
  | { status: "error"; message: string };

export function AdminSkillFileModal({ skillId, skillRevisionId, path, onClose }: Props) {
  const [state, setState] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    // Async fetch-on-mount; loading state is the start of the external sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState({ status: "loading" });
    getSkillRevisionFile({ skillId, skillRevisionId, path })
      .then((result) => {
        if (cancelled) return;
        setState({ status: "ready", file: result.file });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : "Failed to load file.";
        setState({ status: "error", message });
      });
    return () => {
      cancelled = true;
    };
  }, [skillId, skillRevisionId, path]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent scrollBody={false} className="flex max-h-[85vh] flex-col gap-0 p-0 sm:max-w-[min(56rem,calc(100%-2rem))]">
        <DialogHeader className="flex shrink-0 flex-row items-center justify-between border-b border-outline-variant px-6 py-4 pr-14">
          <DialogTitle className="truncate text-base">{path}</DialogTitle>
          <DialogDescription className="sr-only">Viewing the contents of {path}.</DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-auto p-6">
          {state.status === "loading" ? (
            <p className="text-sm text-on-surface-variant">Loading…</p>
          ) : state.status === "error" ? (
            <p className="text-sm text-danger">{state.message}</p>
          ) : (
            <FileBody file={state.file} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function FileBody({ file }: { file: SkillRevisionFilePreview }) {
  const { contentType, encoding, content } = file;

  if (encoding === "base64" && isImageArtifact(contentType)) {
    return (
      // next/image cannot optimize data: URIs; the image is already inlined as base64.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={`data:${contentType};base64,${content}`}
        alt={file.path}
        className="mx-auto max-h-full max-w-full"
      />
    );
  }

  if (encoding === "base64") {
    return (
      <p className="text-sm text-danger">
        Binary file ({contentType}, {file.sizeBytes} bytes). Preview not available.
      </p>
    );
  }

  if (isCsvArtifact(contentType)) {
    // The key gives each file its own Table or Text view.
    return <CsvTablePreview key={file.path} content={content} name={file.path} />;
  }

  if (contentType === "text/markdown") {
    return (
      <div className="prose prose-sm max-w-none">
        <SafeMarkdown>{content}</SafeMarkdown>
      </div>
    );
  }

  return <CodeBlock language={getPreviewLanguage(contentType)} code={content} />;
}
