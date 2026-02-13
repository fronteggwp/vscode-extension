import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { UidIndex } from './uidIndex';
import {
    analyzeMarkdown,
    isExternalTarget,
    resolveLocalTargetPath
} from './markdownAnalysis';

type DocHealthIssueKind = 'missingUid' | 'unresolvedXref' | 'missingAsset';

interface DocHealthIssue {
    kind: DocHealthIssueKind;
    filePath: string;
    message: string;
    line: number;
    column: number;
    length: number;
    target?: string;
}

export class DocHealthProvider implements vscode.TreeDataProvider<DocHealthItem>, vscode.Disposable {
    private readonly diagnosticCollection: vscode.DiagnosticCollection;
    private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<DocHealthItem | undefined | null | void>();
    readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

    private rootItems: DocHealthItem[] = [];
    private refreshTimer: NodeJS.Timeout | undefined;

    constructor(
        private readonly workspaceRoot: string | undefined,
        private readonly uidIndex: UidIndex
    ) {
        this.diagnosticCollection = vscode.languages.createDiagnosticCollection('docfx-health');
    }

    getTreeItem(element: DocHealthItem): vscode.TreeItem {
        return element;
    }

    getChildren(element?: DocHealthItem): Thenable<DocHealthItem[]> {
        if (!element) {
            return Promise.resolve(this.rootItems);
        }
        return Promise.resolve(element.children);
    }

    public scheduleRefresh(delayMs: number = 250): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }

        this.refreshTimer = setTimeout(() => {
            this.refresh().catch(e => console.error('Doc health refresh failed', e));
        }, delayMs);
    }

    public async refresh(): Promise<void> {
        const docsRoot = this.resolveDocsRoot();
        if (!docsRoot) {
            this.diagnosticCollection.clear();
            this.rootItems = [];
            this.onDidChangeTreeDataEmitter.fire();
            return;
        }

        const includeExternalXrefs = vscode.workspace
            .getConfiguration('docfx-manager')
            .get<boolean>('health.includeExternalXrefs', false);

        const uidPrefixes = this.uidIndex.getUidPrefixes();
        const files = await vscode.workspace.findFiles(new vscode.RelativePattern(docsRoot, '**/*.md'), '**/node_modules/**');

        const missingUidIssues: DocHealthIssue[] = [];
        const unresolvedXrefIssues: DocHealthIssue[] = [];
        const missingAssetIssues: DocHealthIssue[] = [];

        const diagnosticsByFile = new Map<string, vscode.Diagnostic[]>();

        for (const fileUri of files) {
            const filePath = fileUri.fsPath;
            let content = '';
            try {
                content = fs.readFileSync(filePath, 'utf8');
            } catch {
                continue;
            }

            const parsed = analyzeMarkdown(content);
            if (!parsed.uid) {
                missingUidIssues.push({
                    kind: 'missingUid',
                    filePath,
                    message: 'Missing `uid` in front matter',
                    line: 0,
                    column: 0,
                    length: 1
                });
            }

            for (const xref of parsed.xrefs) {
                const uid = xref.uid.trim();
                const isLocalByPrefix = uidPrefixes.some(prefix => uid.startsWith(`${prefix}/`));
                const shouldCheck = includeExternalXrefs || isLocalByPrefix || this.uidIndex.hasUid(uid);
                if (!shouldCheck) {
                    continue;
                }

                if (!this.uidIndex.hasUid(uid)) {
                    unresolvedXrefIssues.push({
                        kind: 'unresolvedXref',
                        filePath,
                        message: `Unresolved xref UID: ${uid}`,
                        line: xref.line,
                        column: xref.column,
                        length: xref.raw.length,
                        target: uid
                    });
                }
            }

            for (const image of parsed.images) {
                if (isExternalTarget(image.target) || !this.workspaceRoot) {
                    continue;
                }

                const resolvedPath = resolveLocalTargetPath(this.workspaceRoot, filePath, image.target);
                if (!resolvedPath || fs.existsSync(resolvedPath)) {
                    continue;
                }

                missingAssetIssues.push({
                    kind: 'missingAsset',
                    filePath,
                    message: `Missing asset: ${image.target}`,
                    line: image.line,
                    column: image.column,
                    length: Math.max(image.target.length, 1),
                    target: image.target
                });
            }
        }

        this.pushDiagnostics(missingUidIssues, diagnosticsByFile, vscode.DiagnosticSeverity.Warning, 'missing-uid');
        this.pushDiagnostics(unresolvedXrefIssues, diagnosticsByFile, vscode.DiagnosticSeverity.Warning, 'unresolved-xref');
        this.pushDiagnostics(missingAssetIssues, diagnosticsByFile, vscode.DiagnosticSeverity.Warning, 'missing-asset');

        this.diagnosticCollection.clear();
        for (const [filePath, diagnostics] of diagnosticsByFile) {
            this.diagnosticCollection.set(vscode.Uri.file(filePath), diagnostics);
        }

        this.rootItems = [
            this.buildGroupItem('Missing UID', missingUidIssues, 'missingUid'),
            this.buildGroupItem('Unresolved Local Xrefs', unresolvedXrefIssues, 'unresolvedXref'),
            this.buildGroupItem('Missing Assets', missingAssetIssues, 'missingAsset')
        ];

        this.onDidChangeTreeDataEmitter.fire();
    }

    public async openIssue(issue: DocHealthIssue): Promise<void> {
        const document = await vscode.workspace.openTextDocument(issue.filePath);
        const editor = await vscode.window.showTextDocument(document);
        const start = new vscode.Position(issue.line, issue.column);
        const end = new vscode.Position(issue.line, issue.column + Math.max(issue.length, 1));
        editor.selection = new vscode.Selection(start, end);
        editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenter);
    }

    public dispose(): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = undefined;
        }
        this.diagnosticCollection.dispose();
        this.onDidChangeTreeDataEmitter.dispose();
    }

    private buildGroupItem(label: string, issues: DocHealthIssue[], kind: DocHealthIssueKind): DocHealthItem {
        const children = issues.map(issue => this.buildIssueItem(issue));
        const item = new DocHealthItem(
            `${label} (${issues.length})`,
            issues.length > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
            'group'
        );
        item.iconPath = issues.length > 0
            ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'))
            : new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'));
        item.children = children;
        item.contextValue = `docHealthGroup:${kind}`;
        return item;
    }

    private buildIssueItem(issue: DocHealthIssue): DocHealthItem {
        const relativePath = this.workspaceRoot
            ? vscode.workspace.asRelativePath(issue.filePath)
            : issue.filePath;

        const issueLabel = issue.kind === 'unresolvedXref'
            ? `${issue.target ?? 'xref'}`
            : issue.kind === 'missingAsset'
                ? `${issue.target ?? 'asset'}`
                : path.basename(issue.filePath);

        const item = new DocHealthItem(issueLabel, vscode.TreeItemCollapsibleState.None, 'issue');
        item.description = `${relativePath}:${issue.line + 1}`;
        item.tooltip = `${issue.message}\n${relativePath}:${issue.line + 1}`;
        item.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('problemsErrorIcon.foreground'));
        item.command = {
            command: 'docfx-manager.health.openIssue',
            title: 'Open Issue',
            arguments: [issue]
        };
        item.contextValue = `docHealthIssue:${issue.kind}`;
        return item;
    }

    private pushDiagnostics(
        issues: DocHealthIssue[],
        diagnosticsByFile: Map<string, vscode.Diagnostic[]>,
        severity: vscode.DiagnosticSeverity,
        code: string
    ): void {
        for (const issue of issues) {
            const fileDiagnostics = diagnosticsByFile.get(issue.filePath) || [];
            const range = new vscode.Range(
                new vscode.Position(issue.line, issue.column),
                new vscode.Position(issue.line, issue.column + Math.max(issue.length, 1))
            );
            const diagnostic = new vscode.Diagnostic(range, issue.message, severity);
            diagnostic.code = code;
            diagnostic.source = 'docfx-manager';
            fileDiagnostics.push(diagnostic);
            diagnosticsByFile.set(issue.filePath, fileDiagnostics);
        }
    }

    private resolveDocsRoot(): string | undefined {
        if (!this.workspaceRoot) {
            return undefined;
        }

        const docsPath = path.join(this.workspaceRoot, 'docs');
        if (fs.existsSync(docsPath)) {
            return docsPath;
        }

        if (fs.existsSync(path.join(this.workspaceRoot, 'toc.yml'))) {
            return this.workspaceRoot;
        }

        return undefined;
    }
}

export class DocHealthItem extends vscode.TreeItem {
    children: DocHealthItem[] = [];

    constructor(
        label: string,
        collapsibleState: vscode.TreeItemCollapsibleState,
        public readonly itemType: 'group' | 'issue'
    ) {
        super(label, collapsibleState);
    }
}
