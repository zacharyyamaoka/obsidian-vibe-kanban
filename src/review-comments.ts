export interface ReviewComment {
  id: string;
  issuePath: string;
  filePath: string;
  line: number;
  side: 'old' | 'new';
  body: string;
  created: string;
  resolved: boolean;
}

export interface ReviewCommentAdapter {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
}

function safeKey(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function buildReviewPrompt(comments: ReviewComment[]): string {
  const open = comments.filter((comment) => !comment.resolved && comment.body.trim());
  if (!open.length) return '';
  const rows = open
    .sort((a, b) => a.filePath.localeCompare(b.filePath) || a.line - b.line || a.created.localeCompare(b.created))
    .map((comment, index) => `${index + 1}. ${comment.filePath}:${comment.line} (${comment.side})\n   ${comment.body.trim().replace(/\n/g, '\n   ')}`);
  return [
    'Address these inline review comments from the local diff review:',
    '',
    ...rows,
    '',
    'Preserve unrelated user changes. After editing, report each comment as addressed or explain why it should remain open.'
  ].join('\n');
}

/** Per-card comment persistence under the plugin directory, outside the note graph. */
export class ReviewCommentStore {
  constructor(
    private readonly adapter: ReviewCommentAdapter,
    private readonly dir: string,
    private readonly now: () => string = () => new Date().toISOString()
  ) {}

  private path(issuePath: string): string {
    return `${this.dir}/${safeKey(issuePath)}.json`;
  }

  async list(issuePath: string): Promise<ReviewComment[]> {
    try {
      const path = this.path(issuePath);
      if (!(await this.adapter.exists(path))) return [];
      const parsed = JSON.parse(await this.adapter.read(path)) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is ReviewComment => {
        if (!item || typeof item !== 'object') return false;
        const row = item as Partial<ReviewComment>;
        return typeof row.id === 'string' && typeof row.issuePath === 'string'
          && typeof row.filePath === 'string' && typeof row.line === 'number'
          && (row.side === 'old' || row.side === 'new') && typeof row.body === 'string';
      });
    } catch {
      return [];
    }
  }

  async add(input: Omit<ReviewComment, 'id' | 'created' | 'resolved'>): Promise<ReviewComment> {
    const comments = await this.list(input.issuePath);
    const created = this.now();
    const comment: ReviewComment = {
      ...input,
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      created,
      resolved: false
    };
    comments.push(comment);
    await this.write(input.issuePath, comments);
    return comment;
  }

  async update(issuePath: string, id: string, patch: Partial<Pick<ReviewComment, 'body' | 'resolved'>>): Promise<ReviewComment[]> {
    const comments = (await this.list(issuePath)).map((comment) => comment.id === id ? { ...comment, ...patch } : comment);
    await this.write(issuePath, comments);
    return comments;
  }

  async remove(issuePath: string, id: string): Promise<ReviewComment[]> {
    const comments = (await this.list(issuePath)).filter((comment) => comment.id !== id);
    await this.write(issuePath, comments);
    return comments;
  }

  private async write(issuePath: string, comments: ReviewComment[]): Promise<void> {
    if (!(await this.adapter.exists(this.dir))) {
      try { await this.adapter.mkdir(this.dir); } catch { /* created concurrently */ }
    }
    await this.adapter.write(this.path(issuePath), JSON.stringify(comments, null, 2));
  }
}
