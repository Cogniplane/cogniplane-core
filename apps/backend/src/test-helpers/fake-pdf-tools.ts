import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { RunBinary } from "../services/pii/pdf-ocr.js";

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The bytes that the fake `pdftoppm` writes for a page. */
export function fakePageImage(page: number, fill = 0): Buffer {
  return Buffer.concat([PNG_SIGNATURE, Buffer.from(`page-${page}`), Buffer.alloc(fill)]);
}

export type FakePdfToolCall = { file: string; args: string[]; tool: string; toolArgs: string[] };

/**
 * A fake Poppler toolset for the PDF page previewer: `pdfinfo` reports
 * `pageCount` pages and `pdftoppm` writes one image file per call, or fails
 * for a page that the document does not have. A call through `prlimit` is
 * unwrapped, so the hooks see the tool.
 */
export function fakePdfTools(options: {
  pageCount?: number;
  info?: string;
  /** Extra bytes in each page image. */
  imageFill?: number;
  /** The image bytes; the default is `fakePageImage`. */
  image?: (page: number) => Buffer;
  /** Runs before each tool. Throw to fail the tool; wait to make it slow. */
  onTool?: (tool: string, args: string[], signal: AbortSignal) => Promise<void> | void;
} = {}) {
  const calls: FakePdfToolCall[] = [];
  const inputPaths = new Set<string>();
  let active = 0;
  let maxActive = 0;
  const pageCount = options.pageCount ?? 1;

  const runBinary: RunBinary = async (file, args, { signal }) => {
    const wrapped = path.basename(file) === "prlimit";
    const tool = wrapped ? args[args.indexOf("--") + 1]! : file;
    const toolArgs = wrapped ? args.slice(args.indexOf("--") + 2) : args;
    calls.push({ file, args, tool, toolArgs });
    active += 1;
    maxActive = Math.max(maxActive, active);
    // Recorded before the hook: a test of a failed or stopped tool can then
    // check that the directory of the call is gone.
    inputPaths.add(tool === "pdfinfo" ? toolArgs[0]! : toolArgs.at(-2)!);
    try {
      await options.onTool?.(tool, toolArgs, signal);
      signal.throwIfAborted();
      if (tool === "pdfinfo") {
        return options.info ?? `Title:          x\nPages:          ${pageCount}\n`;
      }
      const page = Number(toolArgs[toolArgs.indexOf("-f") + 1]);
      if (page > pageCount) throw new Error("pdftoppm exited with code 99");
      await writeFile(`${toolArgs.at(-1)}.png`, options.image?.(page) ?? fakePageImage(page, options.imageFill));
      return "";
    } finally {
      active -= 1;
    }
  };

  return { runBinary, calls, inputPaths, maxActive: () => maxActive };
}
