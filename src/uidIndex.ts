import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

export interface DocMetadata {
    title: string;
    path: string;
    uid?: string;
}

export class UidIndex {
    // Map FilePath -> Metadata
    private index: Map<string, DocMetadata> = new Map();
    // Map UID -> Metadata
    private byUid: Map<string, DocMetadata> = new Map();

    constructor(private rootPath: string) {
        this.refresh().catch(e => {
            console.error('Failed to build UID index', e);
        });
    }

    public async refresh(): Promise<void> {
        const uris = await this.findMarkdownFiles();
        this.index.clear();
        this.byUid.clear();
        uris.forEach(uri => this.scanFile(uri.fsPath));
    }

    public updateFile(fsPath: string) {
        if (!this.hasDocFxWorkspace()) {
            return;
        }

        if (fsPath.endsWith('.md')) {
            this.scanFile(fsPath);
        }
    }
    
    public removeFile(fsPath: string) {
        const previous = this.index.get(fsPath);
        if (previous?.uid) {
            this.byUid.delete(previous.uid);
        }
        this.index.delete(fsPath);
    }

    public getAll(): DocMetadata[] {
        return Array.from(this.index.values());
    }

    public getByUid(uid: string): DocMetadata | undefined {
        return this.byUid.get(uid.trim());
    }

    public hasUid(uid: string): boolean {
        return this.byUid.has(uid.trim());
    }

    public getUidPrefixes(): string[] {
        const prefixes = new Set<string>();
        for (const metadata of this.byUid.values()) {
            if (!metadata.uid) {
                continue;
            }

            const slashIndex = metadata.uid.indexOf('/');
            if (slashIndex > 0) {
                prefixes.add(metadata.uid.slice(0, slashIndex));
            }
        }

        return Array.from(prefixes.values());
    }

    private scanFile(fsPath: string) {
        try {
            const previous = this.index.get(fsPath);
            if (previous?.uid) {
                this.byUid.delete(previous.uid);
            }

            const content = fs.readFileSync(fsPath, 'utf8');
            const uidMatch = content.match(/^uid:\s*(.+)$/m);
            const titleMatch = content.match(/^title:\s*(.+)$/m);
            
            const title = titleMatch ? titleMatch[1].trim().replace(/^['"]|['"]$/g, '') : path.basename(fsPath);
            const uid = uidMatch ? uidMatch[1].trim() : undefined;

            const metadata = { title, path: fsPath, uid };
            this.index.set(fsPath, metadata);

            if (uid) {
                this.byUid.set(uid, metadata);
            }
        } catch (e) { 
            this.index.delete(fsPath);
        }
    }

    private async findMarkdownFiles(): Promise<vscode.Uri[]> {
        if (!this.hasDocFxWorkspace()) {
            return [];
        }

        const docsPath = path.join(this.rootPath, 'docs');
        if (fs.existsSync(docsPath)) {
            return vscode.workspace.findFiles(new vscode.RelativePattern(docsPath, '**/*.md'), '**/node_modules/**');
        }

        return vscode.workspace.findFiles(new vscode.RelativePattern(this.rootPath, '**/*.md'), '**/node_modules/**');
    }

    private hasDocFxWorkspace(): boolean {
        if (!this.rootPath) {
            return false;
        }

        const docsTocPath = path.join(this.rootPath, 'docs', 'toc.yml');
        const rootTocPath = path.join(this.rootPath, 'toc.yml');
        return fs.existsSync(docsTocPath) || fs.existsSync(rootTocPath);
    }
}
