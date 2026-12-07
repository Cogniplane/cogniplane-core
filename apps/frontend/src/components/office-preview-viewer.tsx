"use client";

import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import type { OfficeDocumentBlock, OfficePreview, OfficeSheet } from "@cogniplane/shared-types";

import { Button } from "./ui/button";
import {
  columnName,
  describeOfficePreviewError,
  groupDocumentBlocks,
  OFFICE_PREVIEW_FIDELITY_NOTE,
  type OfficePreviewProblem,
  type OfficePreviewSource
} from "../lib/office-preview";
import { isAbortError } from "../lib/pdf-page-preview";

const NOTICE = "text-sm text-on-surface-variant";
const TABLE_FRAME =
  "max-h-[calc(85dvh-18rem)] min-h-24 overflow-auto rounded-md border border-outline-variant outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50";
const CELL = "max-w-80 px-3 py-1.5 align-top whitespace-pre-wrap text-on-surface-variant [overflow-wrap:anywhere]";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; preview: OfficePreview }
  | { status: "error"; problem: OfficePreviewProblem };

/**
 * Shows the read-only preview of a DOCX or XLSX file that the backend
 * extracts: the text, headings, lists and tables of a document, or the cell
 * values of each worksheet. All content shows as text in React elements; no
 * markup of the file reaches the page.
 *
 * Mount it with `key={source.key}`, so each file loads again.
 */
export function OfficePreviewViewer(props: {
  source: OfficePreviewSource;
  /** The file name, for the accessible names of the tables. */
  name: string;
  onDownload?: () => void;
}) {
  const { source, name, onDownload } = props;
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    source.load(controller.signal).then(
      (preview) => {
        if (!controller.signal.aborted) setState({ status: "ready", preview });
      },
      (error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) return;
        setState({ status: "error", problem: describeOfficePreviewError(error) });
      }
    );
    return () => controller.abort();
  }, [source, attempt]);

  const retry = () => {
    setState({ status: "loading" });
    setAttempt((value) => value + 1);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <p className={`${NOTICE} min-w-0 flex-1`}>{OFFICE_PREVIEW_FIDELITY_NOTE}</p>
        {onDownload ? (
          <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={onDownload}>
            <Download aria-hidden="true" />
            Download
          </Button>
        ) : null}
      </div>

      {state.status === "loading" ? (
        <p role="status" className={NOTICE}>Loading preview…</p>
      ) : state.status === "error" ? (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-danger">{state.problem.message}</p>
          {state.problem.kind === "retry" ? (
            <Button type="button" size="sm" variant="outline" onClick={retry}>Try again</Button>
          ) : null}
        </div>
      ) : state.preview.kind === "document" ? (
        <DocumentPreview blocks={state.preview.blocks} truncated={state.preview.truncated} name={name} />
      ) : (
        <SpreadsheetPreview sheets={state.preview.sheets} truncated={state.preview.truncated} name={name} />
      )}
    </div>
  );
}

function TruncatedNotice(props: { what: string }) {
  return (
    <p role="status" className={NOTICE}>
      This preview shows only the first part of the {props.what}. Download the file to see all of it.
    </p>
  );
}

function DocumentPreview(props: { blocks: OfficeDocumentBlock[]; truncated: boolean; name: string }) {
  const { blocks, truncated, name } = props;
  if (blocks.length === 0) return <p className={NOTICE}>This document has no text to show.</p>;
  return (
    <>
      {truncated ? <TruncatedNotice what="document" /> : null}
      {/* Focusable, so the keyboard can scroll a long document. */}
      <article tabIndex={0} aria-label={`Preview of ${name}`}
        className="max-h-[calc(85dvh-16rem)] min-h-24 space-y-3 overflow-auto rounded-md border border-outline-variant bg-surface-container-lowest p-4 text-sm text-on-surface outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
        {groupDocumentBlocks(blocks).map((section, index) => {
          if (section.type === "list") {
            return (
              <ul key={index} className="list-disc space-y-1 pl-5">
                {section.items.map((item, itemIndex) => (
                  <li key={itemIndex} className="whitespace-pre-wrap [overflow-wrap:anywhere]"
                    style={{ marginInlineStart: `${item.level * 1.25}rem` }}>
                    {item.text}
                  </li>
                ))}
              </ul>
            );
          }
          const { block } = section;
          if (block.type === "heading") {
            // The dialog title is the top heading, so document levels start one lower.
            const level = Math.min(block.level + 1, 6);
            return (
              <p key={index} role="heading" aria-level={level}
                className={`font-semibold whitespace-pre-wrap text-on-surface [overflow-wrap:anywhere] ${block.level <= 1 ? "text-lg" : block.level === 2 ? "text-base" : "text-sm"}`}>
                {block.text}
              </p>
            );
          }
          if (block.type === "table") {
            return (
              <div key={index} className="overflow-auto rounded-md border border-outline-variant">
                <table className="w-max min-w-full border-collapse text-xs">
                  <tbody>
                    {block.rows.map((row, rowIndex) => (
                      <tr key={rowIndex} className="border-b border-outline-variant last:border-b-0">
                        {row.map((cell, cellIndex) => (
                          <td key={cellIndex} className={`${CELL} border-r border-outline-variant last:border-r-0`}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }
          return <p key={index} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{block.text}</p>;
        })}
      </article>
    </>
  );
}

function SpreadsheetPreview(props: { sheets: OfficeSheet[]; truncated: boolean; name: string }) {
  const { sheets, truncated, name } = props;
  const [selected, setSelected] = useState(0);
  if (sheets.length === 0) return <p className={NOTICE}>This workbook has no worksheets to show.</p>;
  const sheet = sheets[Math.min(selected, sheets.length - 1)]!;
  const width = Math.max(0, ...sheet.rows.map((row) => row.length));
  const columns = Array.from({ length: width }, (_, index) => index);
  return (
    <>
      {sheets.length > 1 ? (
        <div role="group" aria-label="Worksheets" className="flex flex-wrap gap-1">
          {sheets.map((item, index) => (
            <Button key={index} type="button" size="sm" variant={index === selected ? "secondary" : "ghost"}
              aria-pressed={index === selected} onClick={() => setSelected(index)}>
              {item.name}{item.hidden ? " (hidden)" : ""}
            </Button>
          ))}
        </div>
      ) : null}
      {truncated || sheet.truncated ? <TruncatedNotice what={sheet.truncated ? "worksheet" : "workbook"} /> : null}
      {width === 0 ? (
        <p className={NOTICE}>This worksheet is empty.</p>
      ) : (
        // Focusable, so the keyboard can scroll a sheet that is wider or longer than the viewer.
        <div tabIndex={0} role="region" aria-label={`Worksheet ${sheet.name} of ${name}`} className={TABLE_FRAME}>
          <table className="w-max min-w-full border-collapse text-xs">
            <caption className="sr-only">{`${sheet.name}, ${name}`}</caption>
            <thead className="sticky top-0 bg-surface-container-low">
              <tr>
                <th scope="col" className="border-b border-r border-outline-variant px-2 py-1.5 text-on-surface-variant">
                  <span className="sr-only">Row</span>
                </th>
                {columns.map((index) => (
                  <th key={index} scope="col"
                    className="border-b border-outline-variant px-3 py-1.5 text-center font-semibold text-on-surface-variant">
                    {columnName(index)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-b border-outline-variant last:border-b-0">
                  <th scope="row" className="border-r border-outline-variant px-2 py-1.5 text-right font-normal tabular-nums text-on-surface-variant">
                    {rowIndex + 1}
                  </th>
                  {columns.map((index) => (
                    <td key={index} className={`${CELL} tabular-nums`}>{row[index] ?? ""}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
