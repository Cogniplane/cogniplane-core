"use client";

import { memo, useCallback, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

// A native file picker may return focus before dispatching change. Preserve
// the actual form while the page checks access, including uncontrolled inputs.
// Only the form lives in the portal. Its host leaves the document with the
// page content. Denial, offline mode and a change of identity drop the form.
const Draft = memo(
  function Draft({ host, children }: { host: HTMLElement; checking: boolean; children: ReactNode }) {
    return createPortal(children, host);
  },
  (_previous, next) => next.checking
);

export function useDraftSlot(checking: boolean, children: ReactNode) {
  const [host] = useState(() => typeof document === "undefined" ? null : document.createElement("div"));
  const attach = useCallback((node: HTMLDivElement | null) => {
    if (!node || !host) return;
    node.appendChild(host);
    return () => host.remove();
  }, [host]);
  return {
    draft: host && <Draft host={host} checking={checking}>{children}</Draft>,
    slot: children ? <div ref={attach} /> : null
  };
}
