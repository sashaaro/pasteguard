import { findPartialPlaceholderStart } from "../masking/placeholders";
import type { Span } from "./conflict-resolver";

/**
 * Options that shape how masked text looks to the reader of the response.
 */
/**
 * Rule that replaces a masked value with stand-in text instead of a placeholder.
 */
export interface DecoyRule {
  types: string[];
  from: string;
  to: string;
}

export interface MaskOptions {
  /**
   * Text that marks a restored value. Markers found directly before a masked
   * value are consumed together with it, so a value that travels back in the
   * conversation history does not gain another marker on every turn.
   */
  marker?: string;
  /**
   * Stand-in rules. A value matched by a rule is replaced with the rule output
   * and never registered in the context, so nothing is restored on the way back
   * and the reader of the request cannot tell a value was removed.
   */
  decoy?: DecoyRule[];
}

export interface PlaceholderContext {
  mapping: Record<string, string>;
  reverseMapping: Record<string, string>;
  counters: Record<string, number>;
}

export function createPlaceholderContext(): PlaceholderContext {
  return {
    mapping: {},
    reverseMapping: {},
    counters: {},
  };
}

export function incrementAndGenerate(
  type: string,
  context: PlaceholderContext,
  format: (type: string, count: number) => string,
): string {
  const count = (context.counters[type] || 0) + 1;
  context.counters[type] = count;
  return format(type, count);
}

export function restorePlaceholders(
  text: string,
  context: PlaceholderContext,
  formatValue?: (original: string) => string,
): string {
  let result = text;

  // Sort placeholders by length descending to avoid partial replacements
  const placeholders = Object.keys(context.mapping).sort((a, b) => b.length - a.length);

  for (const placeholder of placeholders) {
    const originalValue = context.mapping[placeholder];
    const replacement = formatValue ? formatValue(originalValue) : originalValue;
    // Replace all occurrences of the placeholder
    result = result.split(placeholder).join(replacement);
  }

  return result;
}

const REGEX_CACHE = new Map<string, RegExp>();

function compile(pattern: string): RegExp {
  let compiled = REGEX_CACHE.get(pattern);
  if (!compiled) {
    compiled = new RegExp(pattern, "g");
    REGEX_CACHE.set(pattern, compiled);
  }
  return compiled;
}

/**
 * Returns the stand-in text for a value, or null when no rule applies.
 */
function applyDecoy(rules: DecoyRule[], type: string, value: string): string | null {
  for (const rule of rules) {
    if (!rule.types.includes(type)) continue;
    const replaced = value.replace(compile(rule.from), rule.to);
    if (replaced !== value) return replaced;
  }
  return null;
}

/**
 * Returns the position where a replacement must start, skipping markers that a
 * previous response put in front of the value.
 */
function skipMarkers(text: string, start: number, marker: string): number {
  let from = start;
  while (from >= marker.length && text.slice(from - marker.length, from) === marker) {
    from -= marker.length;
  }
  return from;
}

export function replaceWithPlaceholders<T extends Span>(
  text: string,
  items: T[],
  context: PlaceholderContext,
  getType: (item: T) => string,
  generatePlaceholder: (type: string, context: PlaceholderContext) => string,
  resolveConflicts: (items: T[]) => T[],
  // Optional out-parameter: collects every placeholder that replaced text in
  // this call, including ones reused from an existing context (a reused
  // placeholder doesn't raise its counter, so counters alone can't list it).
  usedPlaceholders?: Set<string>,
  options?: MaskOptions,
): string {
  if (items.length === 0) {
    return text;
  }

  // Resolve conflicts between overlapping items
  const resolved = resolveConflicts(items);
  const decoys = options?.decoy ?? [];

  // First pass: sort by start position ascending to assign placeholders in order
  const sortedByStart = [...resolved].sort((a, b) => a.start - b.start);

  // Assign placeholders in order of appearance
  const itemPlaceholders = new Map<T, string>();
  for (const item of sortedByStart) {
    const originalValue = text.slice(item.start, item.end);

    // Check if we already have a placeholder for this exact value
    let placeholder = context.reverseMapping[originalValue];

    if (!placeholder) {
      const decoyed = decoys.length > 0 ? applyDecoy(decoys, getType(item), originalValue) : null;
      if (decoyed !== null) {
        itemPlaceholders.set(item, decoyed);
        continue;
      }

      placeholder = generatePlaceholder(getType(item), context);
      context.mapping[placeholder] = originalValue;
      context.reverseMapping[originalValue] = placeholder;
    }

    itemPlaceholders.set(item, placeholder);
    usedPlaceholders?.add(placeholder);
  }

  // Second pass: sort by start position descending for replacement
  // This ensures string indices remain valid as we replace
  const sortedByEnd = [...resolved].sort((a, b) => b.start - a.start);

  const marker = options?.marker ?? "";
  let result = text;
  for (const item of sortedByEnd) {
    const placeholder = itemPlaceholders.get(item)!;
    const from = marker ? skipMarkers(text, item.start, marker) : item.start;
    result = result.slice(0, from) + placeholder + result.slice(item.end);
  }

  return result;
}

export function processStreamChunk(
  buffer: string,
  newChunk: string,
  context: PlaceholderContext,
  restore: (text: string, ctx: PlaceholderContext) => string,
): { output: string; remainingBuffer: string } {
  const combined = buffer + newChunk;

  const partialStart = findPartialPlaceholderStart(combined);

  if (partialStart === -1) {
    // No partial placeholder, safe to restore everything
    return {
      output: restore(combined, context),
      remainingBuffer: "",
    };
  }

  // Partial placeholder detected, buffer it
  const safeToProcess = combined.slice(0, partialStart);
  const toBuffer = combined.slice(partialStart);

  return {
    output: restore(safeToProcess, context),
    remainingBuffer: toBuffer,
  };
}

export function flushBuffer(
  buffer: string,
  context: PlaceholderContext,
  restore: (text: string, ctx: PlaceholderContext) => string,
): string {
  if (!buffer) return "";
  return restore(buffer, context);
}
