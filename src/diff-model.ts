export type StructuredDiffLineKind = 'context' | 'addition' | 'deletion' | 'meta';

export interface StructuredDiffLine {
  kind: StructuredDiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface StructuredDiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: StructuredDiffLine[];
}

export interface StructuredDiffFile {
  oldPath: string;
  newPath: string;
  header: string[];
  hunks: StructuredDiffHunk[];
}

function pathFromHeader(value: string): string {
  const raw = value.replace(/^[ab]\//, '').split('\t')[0];
  return raw === '/dev/null' ? '' : raw;
}

/** Small, display-oriented unified-diff parser; Git remains the source of truth. */
export function parseUnifiedDiff(text: string): StructuredDiffFile[] {
  const files: StructuredDiffFile[] = [];
  let file: StructuredDiffFile | null = null;
  let hunk: StructuredDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureFile = (): StructuredDiffFile => {
    if (!file) {
      file = { oldPath: '', newPath: '', header: [], hunks: [] };
      files.push(file);
    }
    return file;
  };

  for (const line of text.replace(/\r/g, '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.*?) b\/(.*)$/.exec(line);
      file = {
        oldPath: match?.[1] ?? '',
        newPath: match?.[2] ?? '',
        header: [line],
        hunks: []
      };
      files.push(file);
      hunk = null;
      continue;
    }
    const current = ensureFile();
    if (line.startsWith('--- ')) { current.oldPath = pathFromHeader(line.slice(4)); current.header.push(line); continue; }
    if (line.startsWith('+++ ')) { current.newPath = pathFromHeader(line.slice(4)); current.header.push(line); continue; }
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      hunk = { header: line, oldStart: oldLine, newStart: newLine, lines: [] };
      current.hunks.push(hunk);
      continue;
    }
    if (!hunk) { if (line) current.header.push(line); continue; }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      hunk.lines.push({ kind: 'addition', text: line.slice(1), oldLine: null, newLine });
      newLine += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      hunk.lines.push({ kind: 'deletion', text: line.slice(1), oldLine, newLine: null });
      oldLine += 1;
    } else if (line.startsWith(' ')) {
      hunk.lines.push({ kind: 'context', text: line.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    } else if (line) {
      hunk.lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
    }
  }
  return files.filter((candidate) => candidate.oldPath || candidate.newPath || candidate.hunks.length);
}
