import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { marked } from 'marked';
import { ICONS } from './icons.js';

export interface OutlineHeading {
  level: number;
  text: string;
  line: number;
}

export interface FrontmatterField {
  key: string;
  value: string;
}

const editorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--bg-1)',
    color: 'var(--fg-1)',
    height: '100%',
  },
  '.cm-content': {
    fontFamily: 'var(--mono)',
    lineHeight: '1.62',
    padding: '16px 8px',
    caretColor: 'var(--fg-1)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-2)',
    color: 'var(--fg-3)',
    borderRight: '1px solid var(--bd-1)',
    paddingRight: '4px',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(128, 128, 128, 0.07)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--bg-3)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
});

const mdHighlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '700', color: 'var(--syn-heading)' },
  { tag: tags.strong, fontWeight: '700', color: 'var(--syn-strong)' },
  { tag: tags.emphasis, fontStyle: 'italic', color: 'var(--fg-1)' },
  { tag: tags.link, color: 'var(--syn-link)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--fg-3)' },
  { tag: tags.monospace, color: 'var(--syn-code)', fontFamily: 'var(--mono)' },
  { tag: tags.quote, color: 'var(--syn-quote)', fontStyle: 'italic' },
  { tag: tags.list, color: 'var(--syn-heading)' },
  { tag: tags.meta, color: 'var(--syn-meta)' },
  { tag: tags.comment, color: 'var(--syn-meta)' },
]);

export interface MarkdownEditorHandle {
  setContent: (text: string) => void;
  getContent: () => string;
  setReadOnly: (readOnly: boolean) => void;
  scrollToLine: (line: number) => void;
  destroy: () => void;
}

export function createMarkdownEditor(
  parent: HTMLElement,
  opts: { onChange: (text: string) => void; onSave: () => void }
): MarkdownEditorHandle {
  const readOnlyComp = new Compartment();
  let suppressChange = false;

  const state = EditorState.create({
    doc: '',
    extensions: [
      lineNumbers(),
      highlightActiveLine(),
      history(),
      search(),
      markdown(),
      syntaxHighlighting(mdHighlight),
      editorTheme,
      EditorView.lineWrapping,
      readOnlyComp.of(EditorState.readOnly.of(false)),
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            opts.onSave();
            return true;
          },
        },
        indentWithTab,
        ...searchKeymap,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (!suppressChange && update.docChanged) {
          opts.onChange(update.state.doc.toString());
        }
      }),
    ],
  });

  const view = new EditorView({ state, parent });

  return {
    setContent(text: string) {
      suppressChange = true;
      try {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
        });
      } finally {
        suppressChange = false;
      }
    },
    getContent() {
      return view.state.doc.toString();
    },
    setReadOnly(readOnly: boolean) {
      view.dispatch({
        effects: readOnlyComp.reconfigure(EditorState.readOnly.of(readOnly)),
      });
    },
    scrollToLine(line: number) {
      const clamped = Math.max(1, Math.min(line, view.state.doc.lines));
      const lineInfo = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: lineInfo.from },
        effects: EditorView.scrollIntoView(lineInfo.from, { y: 'start', yMargin: 24 }),
      });
    },
    destroy() {
      view.destroy();
    },
  };
}

export function extractFrontmatterClient(text: string): FrontmatterField[] {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return [];
  const fields: FrontmatterField[] = [];
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (kv) fields.push({ key: kv[1], value: kv[2].trim() });
  }
  return fields;
}

export function extractOutlineClient(text: string): OutlineHeading[] {
  const lines = text.split('\n');
  const out: OutlineHeading[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (m) out.push({ level: m[1].length, text: m[2], line: i + 1 });
  }
  return out;
}

function escapeHtmlAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeHtml(rawHtml: string): string {
  const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
  const forbiddenTags = new Set(['SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'STYLE', 'LINK', 'META', 'BASE', 'FORM']);
  const walk = (node: Element) => {
    const children = Array.from(node.children);
    for (const child of children) {
      if (forbiddenTags.has(child.tagName)) {
        child.remove();
        continue;
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim().toLowerCase();
        if (name.startsWith('on')) {
          child.removeAttribute(attr.name);
        } else if ((name === 'href' || name === 'src') && val.startsWith('javascript:')) {
          child.removeAttribute(attr.name);
        }
      }
      walk(child);
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

export function renderMarkdownPreview(
  container: HTMLElement,
  markdownText: string,
  handlers: {
    onWikilink: (target: string) => void;
    onExternalLink: (url: string) => void;
  }
): void {
  // Strip leading YAML frontmatter from preview body
  let body = markdownText.replace(/^---\n[\s\S]*?\n---\n?/, '');

  // Render <!-- t HH:MM --> and <!-- m ... --> comments into visible compact badges
  body = body.replace(/<!--\s*t\s+(\d{1,2}:\d{2})\s*-->/g, (_, t) => `<span class="mv-meta-badge">${ICONS.clock} ${escapeHtmlAttr(t)}</span>`);
  body = body.replace(/<!--\s*m\s+([^>]+?)\s*-->/g, (_, m) => `<span class="mv-meta-badge">${escapeHtmlAttr(m.trim())}</span>`);

  // Convert Obsidian [[target|alias]] or [[target]] outside code blocks
  body = body.replace(/\[\[([^\]\n]+)\]\]/g, (_, inner) => {
    const parts = inner.split('|');
    const target = parts[0].trim();
    const alias = (parts[1] || parts[0]).trim();
    return `<a href="#" class="mv-wikilink" data-wikilink="${escapeHtmlAttr(target)}">${escapeHtmlAttr(alias)}</a>`;
  });

  const parsed = marked.parse(body, { async: false, gfm: true, breaks: false }) as string;
  container.innerHTML = `<div class="mv-preview-inner">${sanitizeHtml(parsed)}</div>`;

  container.onclick = (e) => {
    const anchor = (e.target as HTMLElement | null)?.closest('a');
    if (!anchor) return;
    const wiki = anchor.getAttribute('data-wikilink');
    if (wiki) {
      e.preventDefault();
      handlers.onWikilink(wiki);
      return;
    }
    const href = anchor.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      handlers.onExternalLink(href);
    }
  };
}
