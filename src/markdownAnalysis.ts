import * as path from 'path';

export interface MarkdownHeading {
    level: number;
    text: string;
    line: number;
    column: number;
    children: MarkdownHeading[];
}

export interface MarkdownReference {
    text: string;
    target: string;
    line: number;
    column: number;
}

export interface XrefReference {
    uid: string;
    raw: string;
    line: number;
    column: number;
}

export interface ParsedMarkdown {
    uid?: string;
    title?: string;
    metadata: Record<string, string>;
    body: string;
    bodyStartLine: number;
    headings: MarkdownHeading[];
    flatHeadings: MarkdownHeading[];
    links: MarkdownReference[];
    images: MarkdownReference[];
    xrefs: XrefReference[];
}

interface FrontMatterParseResult {
    metadata: Record<string, string>;
    body: string;
    bodyStartLine: number;
}

const headingRegex = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const imageRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;
const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;
const inlineXrefRegex = /<xref:([^>\s]+)>/g;
const frontMatterFieldRegex = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/;
const htmlImgTagRegex = /<img\b[\s\S]*?>/gi;
const htmlImgSrcRegex = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i;

export function analyzeMarkdown(content: string): ParsedMarkdown {
    const frontMatter = parseFrontMatter(content);

    const flatHeadings: MarkdownHeading[] = [];
    const links: MarkdownReference[] = [];
    const images: MarkdownReference[] = [];
    const xrefs: XrefReference[] = [];

    const lines = frontMatter.body.split(/\r?\n/);
    let inCodeFence = false;
    let fenceMarker: '`' | '~' | undefined;

    for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        const absoluteLine = frontMatter.bodyStartLine + i;

        const fenceStartOrEnd = lineText.match(/^\s*(```+|~~~+)/);
        if (fenceStartOrEnd) {
            const currentMarker = fenceStartOrEnd[1][0] as '`' | '~';
            if (!inCodeFence) {
                inCodeFence = true;
                fenceMarker = currentMarker;
            } else if (fenceMarker === currentMarker) {
                inCodeFence = false;
                fenceMarker = undefined;
            }
            continue;
        }

        if (inCodeFence) {
            continue;
        }

        const headingMatch = lineText.match(headingRegex);
        if (headingMatch) {
            const headingMarker = headingMatch[1];
            const headingText = headingMatch[2].trim();
            flatHeadings.push({
                level: headingMarker.length,
                text: headingText,
                line: absoluteLine,
                column: lineText.indexOf(headingMarker),
                children: []
            });
        }

        pushImageReferences(lineText, absoluteLine, images);
        pushLinkAndXrefReferences(lineText, absoluteLine, links, xrefs);
        pushInlineXrefReferences(lineText, absoluteLine, xrefs);
    }
    pushHtmlImageReferences(frontMatter.body, frontMatter.bodyStartLine, images);

    const headings = buildHeadingTree(flatHeadings);
    const uid = pickMetadata(frontMatter.metadata, 'uid');
    const title = pickMetadata(frontMatter.metadata, 'title');

    return {
        uid,
        title,
        metadata: frontMatter.metadata,
        body: frontMatter.body,
        bodyStartLine: frontMatter.bodyStartLine,
        headings,
        flatHeadings,
        links,
        images,
        xrefs
    };
}

export function stripFrontMatter(content: string): string {
    return parseFrontMatter(content).body;
}

export function expandInlineXrefs(markdownBody: string): string {
    return markdownBody.replace(inlineXrefRegex, (_match, uidToken: string) => {
        const uid = cleanXrefUid(uidToken);
        if (!uid) {
            return _match;
        }
        return `[${uid}](xref:${uid})`;
    });
}

export function extractXrefUid(target: string): string | undefined {
    const normalized = normalizeTarget(target);
    if (!normalized.toLowerCase().startsWith('xref:')) {
        return undefined;
    }
    const rawUid = normalized.slice('xref:'.length);
    const uid = cleanXrefUid(rawUid);
    return uid || undefined;
}

export function normalizeTarget(target: string): string {
    let normalized = target.trim();

    if (normalized.startsWith('<') && normalized.endsWith('>')) {
        normalized = normalized.slice(1, -1).trim();
    }

    // Strip optional markdown link title syntax: "path \"Title\""
    const titleSplit = normalized.match(/^(\S+)\s+['"][^'"]*['"]$/);
    if (titleSplit) {
        normalized = titleSplit[1];
    }

    return normalized;
}

export function stripQueryAndFragment(target: string): string {
    const normalized = normalizeTarget(target);
    return normalized.split('#')[0].split('?')[0];
}

export function isExternalTarget(target: string): boolean {
    const normalized = normalizeTarget(target).toLowerCase();
    return normalized.startsWith('http://')
        || normalized.startsWith('https://')
        || normalized.startsWith('mailto:')
        || normalized.startsWith('data:')
        || normalized.startsWith('tel:')
        || normalized.startsWith('vscode:');
}

export function resolveLocalTargetPath(workspaceRoot: string, sourceFile: string, target: string): string | undefined {
    const normalized = stripQueryAndFragment(target);
    if (!normalized || normalized.startsWith('#') || isExternalTarget(normalized)) {
        return undefined;
    }

    if (normalized.startsWith('~/') || normalized.startsWith('~\\')) {
        const workspaceRelative = normalized.slice(2).replace(/^[/\\]+/, '');
        return path.normalize(path.join(workspaceRoot, workspaceRelative));
    }

    if (/^[A-Za-z]:[\\/]/.test(normalized) || normalized.startsWith('\\\\')) {
        return path.normalize(normalized);
    }

    if (normalized.startsWith('/') || normalized.startsWith('\\')) {
        const workspaceRelative = normalized.replace(/^[/\\]+/, '');
        return path.normalize(path.join(workspaceRoot, workspaceRelative));
    }

    if (path.isAbsolute(normalized)) {
        return path.normalize(normalized);
    }

    const sourceDir = path.dirname(sourceFile);
    return path.normalize(path.resolve(sourceDir, normalized));
}

function parseFrontMatter(content: string): FrontMatterParseResult {
    const metadata: Record<string, string> = {};
    const lines = content.split(/\r?\n/);

    if (lines.length === 0 || lines[0].trim() !== '---') {
        return {
            metadata,
            body: content,
            bodyStartLine: 0
        };
    }

    let frontMatterEnd = -1;
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line === '---' || line === '...') {
            frontMatterEnd = i;
            break;
        }
    }

    if (frontMatterEnd === -1) {
        return {
            metadata,
            body: content,
            bodyStartLine: 0
        };
    }

    for (let i = 1; i < frontMatterEnd; i++) {
        const fieldMatch = lines[i].match(frontMatterFieldRegex);
        if (!fieldMatch) {
            continue;
        }

        const key = fieldMatch[1].trim();
        const value = stripQuoteWrapping(fieldMatch[2].trim());
        metadata[key] = value;
    }

    const body = lines.slice(frontMatterEnd + 1).join('\n');
    return {
        metadata,
        body,
        bodyStartLine: frontMatterEnd + 1
    };
}

function stripQuoteWrapping(value: string): string {
    if (value.length > 1) {
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
            return value.slice(1, -1);
        }
    }
    return value;
}

function pickMetadata(metadata: Record<string, string>, key: string): string | undefined {
    const foundKey = Object.keys(metadata).find(k => k.toLowerCase() === key.toLowerCase());
    return foundKey ? metadata[foundKey] : undefined;
}

function buildHeadingTree(flatHeadings: MarkdownHeading[]): MarkdownHeading[] {
    const roots: MarkdownHeading[] = [];
    const stack: MarkdownHeading[] = [];

    for (const heading of flatHeadings) {
        while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) {
            stack.pop();
        }

        if (stack.length === 0) {
            roots.push(heading);
        } else {
            stack[stack.length - 1].children.push(heading);
        }

        stack.push(heading);
    }

    return roots;
}

function pushImageReferences(lineText: string, absoluteLine: number, images: MarkdownReference[]): void {
    imageRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = imageRegex.exec(lineText)) !== null) {
        const target = normalizeTarget(match[2]);
        if (!target) {
            continue;
        }

        images.push({
            text: match[1],
            target,
            line: absoluteLine,
            column: match.index
        });
    }
}

function pushLinkAndXrefReferences(
    lineText: string,
    absoluteLine: number,
    links: MarkdownReference[],
    xrefs: XrefReference[]
): void {
    linkRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(lineText)) !== null) {
        if (match.index > 0 && lineText[match.index - 1] === '!') {
            continue;
        }

        const target = normalizeTarget(match[2]);
        if (!target) {
            continue;
        }

        const link: MarkdownReference = {
            text: match[1],
            target,
            line: absoluteLine,
            column: match.index
        };
        links.push(link);

        const uid = extractXrefUid(target);
        if (uid) {
            xrefs.push({
                uid,
                raw: match[0],
                line: absoluteLine,
                column: match.index
            });
        }
    }
}

function pushInlineXrefReferences(lineText: string, absoluteLine: number, xrefs: XrefReference[]): void {
    inlineXrefRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = inlineXrefRegex.exec(lineText)) !== null) {
        const uid = cleanXrefUid(match[1]);
        if (!uid) {
            continue;
        }

        xrefs.push({
            uid,
            raw: match[0],
            line: absoluteLine,
            column: match.index
        });
    }
}

function pushHtmlImageReferences(body: string, bodyStartLine: number, images: MarkdownReference[]): void {
    htmlImgTagRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = htmlImgTagRegex.exec(body)) !== null) {
        const tag = match[0];
        const srcMatch = tag.match(htmlImgSrcRegex);
        if (!srcMatch) {
            continue;
        }

        const target = normalizeTarget(srcMatch[1] || srcMatch[2] || '');
        if (!target) {
            continue;
        }

        const position = getLineAndColumnByOffset(body, match.index, bodyStartLine);
        images.push({
            text: 'img',
            target,
            line: position.line,
            column: position.column
        });
    }
}

function getLineAndColumnByOffset(content: string, offset: number, baseLine: number): { line: number; column: number } {
    const slice = content.slice(0, Math.max(offset, 0));
    const lines = slice.split('\n');
    return {
        line: baseLine + lines.length - 1,
        column: lines[lines.length - 1].length
    };
}

function cleanXrefUid(rawUid: string): string {
    let uid = rawUid.trim();
    uid = uid.split('?')[0].split('#')[0].trim();
    return uid;
}
