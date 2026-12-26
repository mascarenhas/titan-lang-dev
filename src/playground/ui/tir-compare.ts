// Relates the TIR of a module before Titan's optimizer to the TIR after it.
import type { TirBlockInfo, TirOptStat, TirSpan } from "../types";

const place = (span: TirSpan | null) => (span ? `${span.path}:${span.from ?? ""}:${span.to ?? ""}:${span.line}:${span.col}` : "");

/**
 * The block among `blocks` that `block` became. The optimizer numbers blocks anew,
 * so an ID alone can name unrelated code: a match has the same source and the same
 * kind of terminator. Copies made by inlining share both; the nearest ID decides.
 */
export function matchBlock(block: TirBlockInfo, blocks: readonly TirBlockInfo[]): TirBlockInfo | undefined {
  const at = place(block.span);
  const distance = (other: TirBlockInfo) => Math.abs(other.id - block.id);
  return blocks
    .filter((other) => other.term_kind === block.term_kind && place(other.span) === at)
    .reduce<TirBlockInfo | undefined>((best, other) => (best && distance(best) <= distance(other) ? best : other), undefined);
}

/** The rewrites that applied, as a count with a label. A kind without a label shows its own name. */
export function appliedRewrites(stats: readonly TirOptStat[], labels: Readonly<Record<string, string>>): [number, string][] {
  return stats
    .filter(({ count }) => count > 0)
    .map(({ name, count }) => [count, Object.hasOwn(labels, name) ? labels[name] : name.replaceAll("_", " ")]);
}
