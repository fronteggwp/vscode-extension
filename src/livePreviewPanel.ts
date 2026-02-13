import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import MarkdownIt from 'markdown-it';
import { UidIndex } from './uidIndex';
import {
    analyzeMarkdown,
    expandInlineXrefs,
    extractXrefUid,
    isExternalTarget,
    normalizeTarget,
    resolveLocalTargetPath
} from './markdownAnalysis';

interface RenderEnv {
    sourceFile: string;
    webview: vscode.Webview;
}

interface LinkRoute {
    href: string;
    kind: 'anchor' | 'xrefResolved' | 'xrefUnresolved' | 'external' | 'doc' | 'file' | 'missing';
    uid?: string;
    path?: string;
    target?: string;
    cssClass: string;
}

export class LivePreviewPanel implements vscode.Disposable {
    private panel: vscode.WebviewPanel | undefined;
    private refreshTimer: NodeJS.Timeout | undefined;
    private readonly markdown: MarkdownIt;
    private readonly disposables: vscode.Disposable[] = [];
    private lastMarkdownDocumentUri: vscode.Uri | undefined;

    constructor(
        private readonly workspaceRoot: string | undefined,
        private readonly uidIndex: UidIndex
    ) {
        this.markdown = new MarkdownIt({
            html: true,
            linkify: true,
            typographer: true
        });

        this.configureMarkdownRenderer();

        this.disposables.push(
            vscode.window.onDidChangeActiveTextEditor(editor => {
                if (!editor || editor.document.languageId !== 'markdown') {
                    return;
                }

                this.lastMarkdownDocumentUri = editor.document.uri;
                this.scheduleRender(50);
            }),
            vscode.workspace.onDidChangeTextDocument(event => {
                if (!this.panel || !this.lastMarkdownDocumentUri) {
                    return;
                }

                if (event.document.uri.toString() === this.lastMarkdownDocumentUri.toString()) {
                    this.scheduleRender(120);
                }
            }),
            vscode.workspace.onDidSaveTextDocument(doc => {
                if (!this.lastMarkdownDocumentUri || doc.languageId !== 'markdown') {
                    return;
                }

                if (doc.uri.toString() === this.lastMarkdownDocumentUri.toString()) {
                    this.scheduleRender(60);
                }
            })
        );
    }

    public show(): void {
        const preferredEditor = this.resolvePreferredMarkdownEditor();
        if (preferredEditor) {
            this.lastMarkdownDocumentUri = preferredEditor.document.uri;
        }

        if (this.panel) {
            this.panel.reveal(vscode.ViewColumn.Beside);
            this.scheduleRender(0);
            return;
        }

        const localResourceRoots = this.workspaceRoot ? [vscode.Uri.file(this.workspaceRoot)] : undefined;
        this.panel = vscode.window.createWebviewPanel(
            'docfx-live-preview',
            'DocFX Live Preview',
            vscode.ViewColumn.Beside,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots
            }
        );

        this.panel.onDidDispose(() => {
            this.panel = undefined;
        }, null, this.disposables);

        this.panel.webview.onDidReceiveMessage(message => {
            this.handleWebviewMessage(message).catch(e => console.error('Live preview message handling failed', e));
        }, null, this.disposables);

        this.scheduleRender(0);
    }

    public isOpen(): boolean {
        return !!this.panel;
    }

    public dispose(): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = undefined;
        }

        if (this.panel) {
            this.panel.dispose();
            this.panel = undefined;
        }

        for (const disposable of this.disposables) {
            disposable.dispose();
        }
    }

    private scheduleRender(delayMs: number): void {
        if (!this.panel) {
            return;
        }

        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }

        this.refreshTimer = setTimeout(() => {
            void this.renderActiveDocument();
        }, delayMs);
    }

    private async renderActiveDocument(): Promise<void> {
        if (!this.panel) {
            return;
        }

        const document = await this.resolvePreviewDocument();
        if (!document) {
            this.panel.webview.html = this.buildEmptyHtml('Open a Markdown file to start live preview.');
            return;
        }

        const parsed = analyzeMarkdown(document.getText());
        const preparedMarkdown = expandInlineXrefs(parsed.body);
        const env: RenderEnv = {
            sourceFile: document.uri.fsPath,
            webview: this.panel.webview
        };

        let renderedBody = this.markdown.render(preparedMarkdown, env as any);
        renderedBody = this.rewriteHtmlImageSources(renderedBody, env);
        const title = parsed.title || path.basename(document.uri.fsPath);
        const relativePath = vscode.workspace.asRelativePath(document.uri);
        const uidBadge = parsed.uid
            ? `<span class="chip chip-good">uid: ${escapeHtml(parsed.uid)}</span>`
            : `<span class="chip chip-warn">uid missing</span>`;

        this.panel.title = `Preview: ${title}`;
        this.panel.webview.html = this.buildHtml({
            title,
            relativePath,
            uidBadge,
            content: renderedBody
        });
    }

    private async handleWebviewMessage(message: any): Promise<void> {
        if (!message || typeof message.type !== 'string') {
            return;
        }

        switch (message.type) {
            case 'openUid':
                if (typeof message.uid === 'string') {
                    await vscode.commands.executeCommand('docfx-manager.openUid', message.uid);
                }
                break;
            case 'openPath':
                if (typeof message.path === 'string') {
                    await vscode.commands.executeCommand('docfx-manager.openPath', message.path);
                }
                break;
            case 'openExternal':
                if (typeof message.href === 'string') {
                    await vscode.env.openExternal(vscode.Uri.parse(message.href));
                }
                break;
            case 'missingXref':
                if (typeof message.uid === 'string') {
                    vscode.window.showWarningMessage(`UID not found in workspace: ${message.uid}`);
                }
                break;
            case 'missingLink':
                if (typeof message.target === 'string') {
                    vscode.window.showWarningMessage(`Link target not found: ${message.target}`);
                }
                break;
            default:
                break;
        }
    }

    private configureMarkdownRenderer(): void {
        const defaultLinkRenderer =
            this.markdown.renderer.rules.link_open
            || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

        this.markdown.renderer.rules.link_open = (tokens, idx, options, env, self) => {
            const token = tokens[idx];
            const hrefIndex = token.attrIndex('href');
            if (hrefIndex >= 0) {
                const href = token.attrs?.[hrefIndex]?.[1] || '';
                const routing = this.routeLink(href, env as RenderEnv);

                token.attrs![hrefIndex][1] = routing.href;
                token.attrSet('data-kind', routing.kind);
                token.attrSet('class', `docfx-link ${routing.cssClass}`);

                if (routing.uid) {
                    token.attrSet('data-uid', routing.uid);
                }
                if (routing.path) {
                    token.attrSet('data-path', routing.path);
                }
                if (routing.target) {
                    token.attrSet('data-target', routing.target);
                }
            }
            return defaultLinkRenderer(tokens, idx, options, env, self);
        };

        const defaultImageRenderer =
            this.markdown.renderer.rules.image
            || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

        this.markdown.renderer.rules.image = (tokens, idx, options, env, self) => {
            const token = tokens[idx];
            const srcIndex = token.attrIndex('src');
            if (srcIndex >= 0) {
                const originalSrc = token.attrs?.[srcIndex]?.[1] || '';
                const mapped = this.routeImage(originalSrc, env as RenderEnv);
                token.attrs![srcIndex][1] = mapped.src;
                token.attrJoin('class', mapped.cssClass);
                if (mapped.title) {
                    token.attrSet('title', mapped.title);
                }
            }
            return defaultImageRenderer(tokens, idx, options, env, self);
        };
    }

    private routeLink(rawHref: string, env: RenderEnv): LinkRoute {
        const normalized = normalizeTarget(rawHref);
        if (normalized.startsWith('#')) {
            return {
                href: normalized,
                kind: 'anchor',
                cssClass: 'is-anchor'
            };
        }

        const xrefUid = extractXrefUid(normalized);
        if (xrefUid) {
            const target = this.uidIndex.getByUid(xrefUid);
            if (target) {
                return {
                    href: '#',
                    kind: 'xrefResolved',
                    uid: xrefUid,
                    cssClass: 'is-xref-resolved'
                };
            }

            return {
                href: '#',
                kind: 'xrefUnresolved',
                uid: xrefUid,
                cssClass: 'is-xref-unresolved'
            };
        }

        if (isExternalTarget(normalized)) {
            return {
                href: '#',
                kind: 'external',
                target: normalized,
                cssClass: 'is-external'
            };
        }

        if (this.workspaceRoot) {
            const resolvedPath = resolveLocalTargetPath(this.workspaceRoot, env.sourceFile, normalized);
            if (resolvedPath && fs.existsSync(resolvedPath)) {
                const extension = path.extname(resolvedPath).toLowerCase();
                return {
                    href: '#',
                    kind: extension === '.md' ? 'doc' : 'file',
                    path: resolvedPath,
                    cssClass: extension === '.md' ? 'is-doc' : 'is-file'
                };
            }
        }

        return {
            href: '#',
            kind: 'missing',
            target: normalized,
            cssClass: 'is-missing'
        };
    }

    private routeImage(rawSrc: string, env: RenderEnv): { src: string; cssClass: string; title?: string } {
        const normalized = normalizeTarget(rawSrc);
        if (isExternalTarget(normalized)) {
            return { src: normalized, cssClass: 'docfx-image is-external' };
        }

        if (!this.workspaceRoot) {
            return { src: normalized, cssClass: 'docfx-image' };
        }

        const resolvedPath = resolveLocalTargetPath(this.workspaceRoot, env.sourceFile, normalized);
        if (!resolvedPath || !fs.existsSync(resolvedPath) || !this.panel) {
            return {
                src: normalized,
                cssClass: 'docfx-image is-missing',
                title: `Missing asset: ${normalized}`
            };
        }

        return {
            src: env.webview.asWebviewUri(vscode.Uri.file(resolvedPath)).toString(),
            cssClass: 'docfx-image'
        };
    }

    private resolvePreferredMarkdownEditor(): vscode.TextEditor | undefined {
        const activeEditor = vscode.window.activeTextEditor;
        if (activeEditor && activeEditor.document.languageId === 'markdown') {
            return activeEditor;
        }

        return vscode.window.visibleTextEditors.find(editor => editor.document.languageId === 'markdown');
    }

    private async resolvePreviewDocument(): Promise<vscode.TextDocument | undefined> {
        const preferredEditor = this.resolvePreferredMarkdownEditor();
        if (preferredEditor) {
            this.lastMarkdownDocumentUri = preferredEditor.document.uri;
            return preferredEditor.document;
        }

        if (!this.lastMarkdownDocumentUri) {
            return undefined;
        }

        const opened = vscode.workspace.textDocuments.find(doc =>
            doc.uri.toString() === this.lastMarkdownDocumentUri!.toString()
            && doc.languageId === 'markdown'
        );
        if (opened) {
            return opened;
        }

        try {
            const document = await vscode.workspace.openTextDocument(this.lastMarkdownDocumentUri);
            if (document.languageId === 'markdown') {
                return document;
            }
        } catch (error) {
            console.error('Failed to resolve preview document', error);
        }

        return undefined;
    }

    private rewriteHtmlImageSources(renderedHtml: string, env: RenderEnv): string {
        return renderedHtml.replace(/<img\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1[^>]*>/gi, (tag, quote: string, rawSrc: string) => {
            const mapped = this.routeImage(rawSrc, env);

            let nextTag = tag.replace(rawSrc, mapped.src);
            const classMatch = nextTag.match(/\bclass\s*=\s*(["'])(.*?)\1/i);
            if (classMatch) {
                const combined = `${classMatch[2]} ${mapped.cssClass}`.trim();
                nextTag = nextTag.replace(classMatch[0], `class=${classMatch[1]}${combined}${classMatch[1]}`);
            } else {
                nextTag = nextTag.replace('<img', `<img class=${quote}${mapped.cssClass}${quote}`);
            }

            if (mapped.title && !/\btitle\s*=/.test(nextTag)) {
                nextTag = nextTag.replace(/>$/, ` title=${quote}${escapeHtml(mapped.title)}${quote}>`);
            }

            return nextTag;
        });
    }

    private buildEmptyHtml(message: string): string {
        const nonce = createNonce();
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    body {
      margin: 0;
      font-family: var(--vscode-font-family);
      background: linear-gradient(150deg, rgba(0, 128, 96, 0.16), rgba(232, 143, 12, 0.16));
      min-height: 100vh;
      display: grid;
      place-items: center;
      color: var(--vscode-foreground);
    }
    .empty {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 12px;
      padding: 18px 22px;
      background: color-mix(in srgb, var(--vscode-editor-background) 88%, #ffffff 12%);
    }
  </style>
</head>
<body>
  <div class="empty">${escapeHtml(message)}</div>
</body>
</html>`;
    }

    private buildHtml(model: { title: string; relativePath: string; uidBadge: string; content: string }): string {
        const nonce = createNonce();
        return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${this.panel?.webview.cspSource} https: data:; style-src ${this.panel?.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'">
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(model.title)}</title>
  <style>
    :root {
      --bg-soft-a: rgba(0, 138, 107, 0.2);
      --bg-soft-b: rgba(228, 131, 12, 0.14);
      --card-bg: color-mix(in srgb, var(--vscode-editor-background) 92%, #ffffff 8%);
      --card-border: color-mix(in srgb, var(--vscode-editor-foreground) 20%, transparent);
      --accent: #0aa37a;
      --accent-warn: #c67b0b;
      --accent-danger: #d44e4e;
    }

    body {
      margin: 0;
      color: var(--vscode-editor-foreground);
      background:
        radial-gradient(circle at 12% 8%, var(--bg-soft-a), transparent 36%),
        radial-gradient(circle at 88% 14%, var(--bg-soft-b), transparent 34%),
        var(--vscode-editor-background);
      font-family: "Segoe UI", "Inter", system-ui, sans-serif;
      line-height: 1.6;
      animation: fadein .22s ease-out;
    }

    @keyframes fadein {
      from { opacity: 0; transform: translateY(4px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .frame {
      max-width: 980px;
      margin: 14px auto 40px;
      padding: 0 14px;
    }

    .hero {
      border: 1px solid var(--card-border);
      background: var(--card-bg);
      border-radius: 16px;
      padding: 14px 16px;
      box-shadow: 0 16px 32px rgba(0, 0, 0, 0.12);
      backdrop-filter: blur(4px);
      position: sticky;
      top: 8px;
      z-index: 15;
    }

    .hero h1 {
      margin: 0;
      font-size: 18px;
      line-height: 1.3;
      font-weight: 700;
    }

    .meta {
      margin-top: 8px;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    .chip {
      display: inline-flex;
      align-items: center;
      border-radius: 999px;
      padding: 2px 10px;
      font-size: 12px;
      font-weight: 600;
      border: 1px solid transparent;
      background: color-mix(in srgb, var(--vscode-editor-background) 85%, #ffffff 15%);
    }

    .chip-good {
      border-color: color-mix(in srgb, var(--accent) 45%, transparent);
      color: var(--accent);
    }

    .chip-warn {
      border-color: color-mix(in srgb, var(--accent-warn) 55%, transparent);
      color: var(--accent-warn);
    }

    .content {
      margin-top: 16px;
      border: 1px solid var(--card-border);
      border-radius: 16px;
      background: color-mix(in srgb, var(--vscode-editor-background) 94%, #ffffff 6%);
      padding: 18px 22px 36px;
      overflow-x: auto;
    }

    .content h1,
    .content h2,
    .content h3,
    .content h4 {
      line-height: 1.25;
      margin-top: 1.35em;
      margin-bottom: 0.5em;
    }

    .content code {
      font-family: "Cascadia Code", "Consolas", monospace;
      background: color-mix(in srgb, var(--vscode-editor-background) 82%, #ffffff 18%);
      padding: 0.1em 0.35em;
      border-radius: 6px;
    }

    .content pre code {
      display: block;
      padding: 12px;
      overflow-x: auto;
      border-radius: 10px;
    }

    .content blockquote {
      border-left: 3px solid color-mix(in srgb, var(--accent) 50%, transparent);
      margin-left: 0;
      padding-left: 12px;
      color: color-mix(in srgb, var(--vscode-editor-foreground) 86%, #888 14%);
    }

    .content table {
      border-collapse: collapse;
      width: 100%;
      margin: 1em 0;
    }

    .content table th,
    .content table td {
      border: 1px solid var(--card-border);
      padding: 6px 8px;
    }

    .docfx-link {
      text-decoration: none;
      border-bottom: 1px solid currentColor;
      transition: color .12s ease, border-color .12s ease;
      cursor: pointer;
    }

    .docfx-link.is-xref-resolved,
    .docfx-link.is-doc,
    .docfx-link.is-file {
      color: var(--accent);
    }

    .docfx-link.is-external {
      color: var(--vscode-textLink-foreground);
    }

    .docfx-link.is-xref-unresolved,
    .docfx-link.is-missing {
      color: var(--accent-danger);
      border-color: color-mix(in srgb, var(--accent-danger) 65%, transparent);
      background: color-mix(in srgb, var(--accent-danger) 12%, transparent);
      border-radius: 4px;
      padding: 0 2px;
    }

    .docfx-image {
      max-width: min(100%, 900px);
      border-radius: 10px;
      border: 1px solid var(--card-border);
      margin: 8px 0;
    }

    .docfx-image.is-missing {
      outline: 2px dashed var(--accent-danger);
      opacity: 0.6;
    }
  </style>
</head>
<body>
  <div class="frame">
    <header class="hero">
      <h1>${escapeHtml(model.title)}</h1>
      <div class="meta">
        <span class="chip">${escapeHtml(model.relativePath)}</span>
        ${model.uidBadge}
        <span class="chip">live preview</span>
      </div>
    </header>
    <main class="content">${model.content}</main>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.addEventListener('click', (event) => {
      const anchor = event.target && event.target.closest ? event.target.closest('a') : null;
      if (!anchor) return;
      const kind = anchor.dataset.kind;
      if (!kind || kind === 'anchor') return;

      event.preventDefault();

      if (kind === 'xrefResolved') {
        vscode.postMessage({ type: 'openUid', uid: anchor.dataset.uid });
        return;
      }

      if (kind === 'xrefUnresolved') {
        vscode.postMessage({ type: 'missingXref', uid: anchor.dataset.uid });
        return;
      }

      if (kind === 'external') {
        vscode.postMessage({ type: 'openExternal', href: anchor.dataset.target });
        return;
      }

      if (kind === 'doc' || kind === 'file') {
        vscode.postMessage({ type: 'openPath', path: anchor.dataset.path });
        return;
      }

      if (kind === 'missing') {
        vscode.postMessage({ type: 'missingLink', target: anchor.dataset.target });
      }
    });
  </script>
</body>
</html>`;
    }
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function createNonce(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let nonce = '';
    for (let i = 0; i < 24; i++) {
        nonce += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return nonce;
}
