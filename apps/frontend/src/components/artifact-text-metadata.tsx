"use client";

import { useId, useState } from "react";

import { PILL_GRAY } from "../lib/ui-tokens";

/**
 * The description and tags of a file in a list row. A long description shows
 * two lines until the reader expands it.
 */
export function ArtifactTextMetadata(props: { description?: string; tags?: string[] }) {
  const descriptionId = useId();
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const { description, tags } = props;
  const longDescription = description && (description.length > 160 || description.includes("\n"));

  return (
    <>
      {description && (
        <div className="mt-1 text-on-surface-variant">
          <p id={descriptionId} className={`whitespace-pre-line [overflow-wrap:anywhere] ${longDescription && !descriptionExpanded ? "line-clamp-2" : ""}`}>
            {description}
          </p>
          {longDescription && (
            <button type="button" className="text-xs underline" aria-expanded={descriptionExpanded} aria-controls={descriptionId}
              onClick={() => setDescriptionExpanded(expanded => !expanded)}>
              {descriptionExpanded ? "Show less" : "Show full description"}
            </button>
          )}
        </div>
      )}
      {tags && tags.length > 0 && (
        <ul aria-label="Tags" className="mt-1 flex flex-wrap gap-1">
          {tags.map(tag => <li key={tag} className={`${PILL_GRAY} max-w-full [overflow-wrap:anywhere]`}>{tag}</li>)}
        </ul>
      )}
    </>
  );
}
