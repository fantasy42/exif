import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {dirname, join, relative, sep} from 'node:path';
import {describe, expect, test} from 'vite-plus/test';

const SOURCE_ROOT = join(import.meta.dirname, '..', 'src');
const ENTRY_FILES = ['index.ts', 'images.ts', 'documents.ts'] as const;

type SourceLayer =
  | {kind: 'entry'}
  | {kind: 'version'}
  | {kind: 'core'}
  | {kind: 'codecs'}
  | {kind: 'image'}
  | {kind: 'format'; format: string}
  | {kind: 'manifest'};

function sourceFiles(directory: string): Array<string> {
  const files: Array<string> = [];
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

function sourcePath(file: string): string {
  return relative(SOURCE_ROOT, file).split(sep).join('/');
}

function classify(relativePath: string): SourceLayer {
  if ((ENTRY_FILES as ReadonlyArray<string>).includes(relativePath)) {
    return {kind: 'entry'};
  }
  if (relativePath === 'version.ts') {
    return {kind: 'version'};
  }
  if (relativePath.startsWith('core/')) {
    return {kind: 'core'};
  }
  if (relativePath.startsWith('codecs/')) {
    return {kind: 'codecs'};
  }
  if (relativePath.startsWith('image/')) {
    return {kind: 'image'};
  }
  if (relativePath.startsWith('formats/')) {
    if (
      relativePath === 'formats/image-adapters.ts' ||
      relativePath === 'formats/document-adapters.ts'
    ) {
      return {kind: 'manifest'};
    }
    const parts = relativePath.split('/');
    if (parts.length >= 3 && parts[1]) {
      return {kind: 'format', format: parts[1]};
    }
  }
  throw new Error(`Source file has no architecture layer: ${relativePath}`);
}

function importedFiles(file: string, text: string): Array<string> {
  const result: Array<string> = [];
  const pattern =
    /(?:^|\n)(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of text.matchAll(pattern)) {
    const specifier = match[1]!;
    if (!specifier.startsWith('.')) {
      continue;
    }
    const withoutExtension = join(dirname(file), specifier);
    const target = existsSync(withoutExtension)
      ? withoutExtension
      : existsSync(`${withoutExtension}.ts`)
        ? `${withoutExtension}.ts`
        : undefined;
    if (!target) {
      throw new Error(
        `${sourcePath(file)} imports an unresolved relative path: ${specifier}`
      );
    }
    result.push(target);
  }
  return result;
}

function sourceGraph(): Map<string, Array<string>> {
  const graph = new Map<string, Array<string>>();
  for (const file of sourceFiles(SOURCE_ROOT)) {
    graph.set(file, importedFiles(file, readFileSync(file, 'utf8')));
  }
  return graph;
}

function isAllowed(from: SourceLayer, to: SourceLayer): boolean {
  if (to.kind === 'version') {
    return from.kind === 'core';
  }
  switch (from.kind) {
    case 'core':
      return to.kind === 'core';
    case 'codecs':
      return to.kind === 'codecs' || to.kind === 'core';
    case 'image':
      return to.kind === 'image' || to.kind === 'codecs' || to.kind === 'core';
    case 'format':
      return (
        (to.kind === 'format' && to.format === from.format) ||
        to.kind === 'image' ||
        to.kind === 'codecs' ||
        to.kind === 'core'
      );
    case 'manifest':
      return (
        to.kind === 'manifest' ||
        to.kind === 'format' ||
        to.kind === 'image' ||
        to.kind === 'core'
      );
    case 'entry':
      return (
        to.kind === 'core' || to.kind === 'format' || to.kind === 'manifest'
      );
    case 'version':
      return false;
  }
}

function reachable(
  graph: Map<string, Array<string>>,
  entry: string
): Set<string> {
  const seen = new Set<string>();
  const pending = [join(SOURCE_ROOT, entry)];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    pending.push(...(graph.get(current) ?? []));
  }
  return new Set(Array.from(seen, (file) => sourcePath(file)));
}

function familyOf(relativePath: string): string | undefined {
  const parts = relativePath.split('/');
  if ((parts[0] === 'codecs' || parts[0] === 'image') && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return undefined;
}

function valueImportGraph(): Map<string, Array<string>> {
  const graph = new Map<string, Array<string>>();
  for (const file of sourceFiles(SOURCE_ROOT)) {
    const text = readFileSync(file, 'utf8');
    const withoutTypeOnly = text.replaceAll(
      /(^|\n)(?:import|export)\s+type\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?/g,
      '$1'
    );
    graph.set(file, importedFiles(file, withoutTypeOnly));
  }
  return graph;
}

function importCycle(
  graph: Map<string, Array<string>>
): Array<string> | undefined {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: Array<string> = [];
  const visit = (file: string): Array<string> | undefined => {
    state.set(file, 1);
    stack.push(file);
    for (const target of graph.get(file) ?? []) {
      if (!graph.has(target)) {
        continue;
      }
      const targetState = state.get(target) ?? 0;
      if (targetState === 0) {
        const cycle = visit(target);
        if (cycle) {
          return cycle;
        }
      } else if (targetState === 1) {
        return [...stack.slice(stack.indexOf(target)), target];
      }
    }
    state.set(file, 2);
    stack.pop();
    return undefined;
  };
  for (const file of graph.keys()) {
    if ((state.get(file) ?? 0) === 0) {
      const cycle = visit(file);
      if (cycle) {
        return cycle;
      }
    }
  }
  return undefined;
}

describe('source architecture', () => {
  test('relative imports resolve inside the source tree', () => {
    const graph = sourceGraph();
    const outside = Array.from(graph.values())
      .flat()
      .filter((target) => !target.startsWith(SOURCE_ROOT + sep));
    expect(outside).toEqual([]);
    expect(graph.size).toBeGreaterThan(0);
  });

  test('imports point only across the allowed layer boundaries', () => {
    const graph = sourceGraph();
    const violations: Array<string> = [];
    for (const [file, targets] of graph) {
      for (const target of targets) {
        if (
          !isAllowed(classify(sourcePath(file)), classify(sourcePath(target)))
        ) {
          violations.push(`${sourcePath(file)} -> ${sourcePath(target)}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('value imports form an acyclic graph', () => {
    const cycle = importCycle(valueImportGraph());
    expect(cycle?.map((file) => sourcePath(file)) ?? []).toEqual([]);
  });

  test('other families enter codec and image modules through the family index', () => {
    const graph = sourceGraph();
    const violations: Array<string> = [];
    for (const [file, targets] of graph) {
      const from = sourcePath(file);
      const fromFamily = familyOf(from);
      for (const target of targets) {
        const to = sourcePath(target);
        const parts = to.split('/');
        if (
          (parts[0] === 'codecs' || parts[0] === 'image') &&
          parts.length >= 3 &&
          parts.at(-1) !== 'index.ts'
        ) {
          const toFamily = `${parts[0]}/${parts[1]}`;
          if (fromFamily !== toFamily) {
            violations.push(`${from} -> ${to}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('the image entry does not reach document adapter wiring', () => {
    const graph = sourceGraph();
    expect(
      reachable(graph, 'images.ts').has('formats/document-adapters.ts')
    ).toBe(false);
    expect(
      reachable(graph, 'documents.ts').has('formats/document-adapters.ts')
    ).toBe(true);
    expect(
      reachable(graph, 'documents.ts').has('formats/image-adapters.ts')
    ).toBe(true);
    expect(
      reachable(graph, 'index.ts').has('formats/document-adapters.ts')
    ).toBe(true);
  });
});
