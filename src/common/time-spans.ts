/** From `from` up to, and not including, `to`. */
export type Span = { from: Date; to: Date };

/** The same time covered by as few spans as possible, oldest first. */
export const joined = (spans: readonly Span[]): Span[] => {
  const result: Span[] = [];
  for (const { from, to } of [...spans].sort((a, b) => a.from.getTime() - b.from.getTime())) {
    const last = result.at(-1);
    if (to <= from) {
      continue;
    }
    if (last && from <= last.to) {
      last.to = to > last.to ? to : last.to;
    } else {
      result.push({ from, to });
    }
  }
  return result;
};

/** The parts of `within` that none of the spans cover. */
export const between = (spans: readonly Span[], within: Span): Span[] => {
  const result: Span[] = [];
  let at = within.from;
  for (const { from, to } of joined(spans)) {
    if (from > at) {
      result.push({ from: at, to: from < within.to ? from : within.to });
    }
    at = to > at ? to : at;
  }
  return joined([...result, { from: at, to: within.to }]);
};

/** The parts of the spans that lie in `within`. */
export const clipped = (spans: readonly Span[], within: Span): Span[] =>
  joined(
    spans.map(({ from, to }) => ({
      from: from > within.from ? from : within.from,
      to: to < within.to ? to : within.to,
    })),
  );

/** What every one of these lists covers. None at all cover nothing. */
export const common = ([first = [], ...others]: readonly (readonly Span[])[]): Span[] =>
  others.reduce<Span[]>(
    (shared, spans) => joined(shared.flatMap((span) => clipped(spans, span))),
    joined(first),
  );
