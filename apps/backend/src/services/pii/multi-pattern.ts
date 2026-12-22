type TrieNode = {
  next: Map<string, number>;
  fail: number;
  outputs: number[];
};

export type MultiPatternAutomaton = {
  patterns: string[];
  nodes: TrieNode[];
};

/**
 * Builds an Aho-Corasick automaton over literal patterns so multi-pattern
 * matching and redaction execute in O(sum(pattern.length) + text.length).
 */
export function buildMultiPatternAutomaton(patterns: readonly string[]): MultiPatternAutomaton {
  const unique = [...new Set(patterns.filter((p) => p.length > 0))];
  const nodes: TrieNode[] = [{ next: new Map(), fail: 0, outputs: [] }];

  for (let pIdx = 0; pIdx < unique.length; pIdx += 1) {
    const pat = unique[pIdx]!;
    let state = 0;
    for (let i = 0; i < pat.length; i += 1) {
      const ch = pat[i]!;
      let nextState = nodes[state]!.next.get(ch);
      if (nextState === undefined) {
        nextState = nodes.length;
        nodes.push({ next: new Map(), fail: 0, outputs: [] });
        nodes[state]!.next.set(ch, nextState);
      }
      state = nextState;
    }
    nodes[state]!.outputs.push(pIdx);
  }

  const queue: number[] = [];
  for (const child of nodes[0]!.next.values()) {
    nodes[child]!.fail = 0;
    queue.push(child);
  }

  for (let qHead = 0; qHead < queue.length; qHead += 1) {
    const state = queue[qHead]!;
    for (const [ch, child] of nodes[state]!.next.entries()) {
      let fallback = nodes[state]!.fail;
      while (fallback !== 0 && !nodes[fallback]!.next.has(ch)) {
        fallback = nodes[fallback]!.fail;
      }
      const nextFail = nodes[fallback]!.next.get(ch) ?? 0;
      nodes[child]!.fail = nextFail;
      if (nodes[nextFail]!.outputs.length > 0) {
        nodes[child]!.outputs.push(...nodes[nextFail]!.outputs);
      }
      queue.push(child);
    }
  }

  return { patterns: unique, nodes };
}

/** Returns true iff `text` contains at least one literal pattern from `automaton`. */
export function containsAnyPattern(automaton: MultiPatternAutomaton, text: string): boolean {
  if (automaton.patterns.length === 0 || text.length === 0) return false;
  const { nodes } = automaton;
  let state = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    while (state !== 0 && !nodes[state]!.next.has(ch)) {
      state = nodes[state]!.fail;
    }
    state = nodes[state]!.next.get(ch) ?? 0;
    if (nodes[state]!.outputs.length > 0) return true;
  }
  return false;
}

/**
 * Replaces every literal finding value in `text` in linear O(text.length + matches log matches)
 * time, preferring longer patterns at the same start offset without nested rescanning.
 * `searchText` is a same-length view of `text` to match against, for example
 * a CSV with its cell breaks masked, so that no match spans two cells.
 */
export function replacePatternsLinear(
  text: string,
  findings: ReadonlyArray<{ entityType: string; value: string }>,
  searchText: string = text
): string {
  if (!text || findings.length === 0) return text;
  const replacementByValue = new Map<string, string>();
  const entityByValue = new Map<string, string>();
  for (const f of findings) {
    if (!f.value || replacementByValue.has(f.value)) continue;
    replacementByValue.set(f.value, `[REDACTED:${f.entityType}]`);
    entityByValue.set(f.value, f.entityType);
  }
  if (replacementByValue.size === 0) return text;

  const automaton = buildMultiPatternAutomaton([...replacementByValue.keys()]);
  const { nodes, patterns } = automaton;
  const hits: Array<{ start: number; end: number; patIdx: number }> = [];
  let state = 0;

  for (let i = 0; i < searchText.length; i += 1) {
    const ch = searchText[i]!;
    while (state !== 0 && !nodes[state]!.next.has(ch)) {
      state = nodes[state]!.fail;
    }
    state = nodes[state]!.next.get(ch) ?? 0;
    const outs = nodes[state]!.outputs;
    if (outs.length > 0) {
      let bestIdx = outs[0]!;
      let bestLen = patterns[bestIdx]!.length;
      for (let j = 1; j < outs.length; j += 1) {
        const idx = outs[j]!;
        const len = patterns[idx]!.length;
        if (len > bestLen) {
          bestLen = len;
          bestIdx = idx;
        }
      }
      hits.push({ start: i - bestLen + 1, end: i + 1, patIdx: bestIdx });
    }
  }

  if (hits.length === 0) return text;
  hits.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

  // Merge overlapping PII spans so neither match leaves an unredacted tail (M5).
  const merged: Array<{ start: number; end: number; entityType: string }> = [];
  for (const hit of hits) {
    const entityType = entityByValue.get(patterns[hit.patIdx]!)!;
    const prev = merged[merged.length - 1];
    if (prev && hit.start < prev.end) {
      if (hit.end > prev.end) {
        prev.end = hit.end;
      }
      continue;
    }
    merged.push({ start: hit.start, end: hit.end, entityType });
  }

  const chunks: string[] = [];
  let cursor = 0;
  for (const span of merged) {
    if (span.start > cursor) chunks.push(text.slice(cursor, span.start));
    chunks.push(`[REDACTED:${span.entityType}]`);
    cursor = span.end;
  }
  if (cursor < text.length) chunks.push(text.slice(cursor));
  return chunks.join("");
}
