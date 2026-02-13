import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { UidIndex } from './uidIndex';
import {
    analyzeMarkdown,
    extractXrefUid,
    isExternalTarget,
    resolveLocalTargetPath
} from './markdownAnalysis';

export class PageInspectorProvider implements vscode.TreeDataProvider<PageInspectorItem>, vscode.Disposable {
    private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<PageInspectorItem | undefined | null | void>();
    readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

    private rootItems: PageInspectorItem[] = [];
    private refreshTimer: NodeJS.Timeout | undefined;

    constructor(
        private readonly workspaceRoot: string | undefined,
        private readonly uidIndex: UidIndex
    ) {}

    getTreeItem(element: PageInspectorItem): vscode.TreeItem {
        return element;
    }

    getChildren(element?: PageInspectorItem): Thenable<PageInspectorItem[]> {
        if (!element) {
            return Promise.resolve(this.rootItems);
        }
        return Promise.resolve(element.children);
    }

    public register(context: vscode.ExtensionContext): void {
        context.subscriptions.push(
            vscode.window.onDidChangeActiveTextEditor(editor => this.refreshForEditor(editor)),
            vscode.workspace.onDidChangeTextDocument(event => {
                const activeEditor = vscode.window.activeTextEditor;
                if (!activeEditor) {
                    return;
                }

                if (activeEditor.document.uri.toString() === event.document.uri.toString()) {
                    this.scheduleRefresh();
                }
            }),
            vscode.workspace.onDidSaveTextDocument(document => {
                const activeEditor = vscode.window.activeTextEditor;
                if (!activeEditor) {
                    return;
                }

                if (activeEditor.document.uri.toString() === document.uri.toString()) {
                    this.scheduleRefresh(50);
                }
            })
        );

        this.refreshForEditor(vscode.window.activeTextEditor);
    }

    public scheduleRefresh(delayMs: number = 150): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }

        this.refreshTimer = setTimeout(() => {
            this.refreshForEditor(vscode.window.activeTextEditor);
        }, delayMs);
    }

    public refreshForEditor(editor: vscode.TextEditor | undefined): void {
        if (!this.hasDocFxWorkspace()) {
            this.rootItems = [];
            this.onDidChangeTreeDataEmitter.fire();
            return;
        }

        if (!editor || editor.document.languageId !== 'markdown') {
            this.rootItems = [this.createInfoItem('Open a Markdown document to inspect headings and links.')];
            this.onDidChangeTreeDataEmitter.fire();
            return;
        }

        const document = editor.document;
        const parsed = analyzeMarkdown(document.getText());
        const filePath = document.uri.fsPath;

        const docInfo = new PageInspectorItem(
            parsed.title || document.fileName.split(/[\\/]/).pop() || 'Untitled',
            vscode.TreeItemCollapsibleState.None,
            'info'
        );
        docInfo.description = parsed.uid ? `uid: ${parsed.uid}` : 'uid: missing';
        docInfo.iconPath = new vscode.ThemeIcon('file-code');
        docInfo.tooltip = vscode.workspace.asRelativePath(filePath);

        const headingSection = new PageInspectorItem(
            `Headings (${parsed.flatHeadings.length})`,
            parsed.headings.length > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
            'section'
        );
        headingSection.iconPath = new vscode.ThemeIcon('symbol-namespace');
        headingSection.children = this.buildHeadingItems(parsed.headings, filePath);

        const xrefSection = new PageInspectorItem(
            `Xrefs (${parsed.xrefs.length})`,
            parsed.xrefs.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
            'section'
        );
        xrefSection.iconPath = new vscode.ThemeIcon('references');
        xrefSection.children = parsed.xrefs.map(xref => {
            const target = this.uidIndex.getByUid(xref.uid);
            const item = new PageInspectorItem(
                xref.uid,
                vscode.TreeItemCollapsibleState.None,
                'xref'
            );
            if (target) {
                item.description = vscode.workspace.asRelativePath(target.path);
                item.iconPath = new vscode.ThemeIcon('link');
                item.command = {
                    command: 'docfx-manager.openUid',
                    title: 'Open UID',
                    arguments: [xref.uid]
                };
            } else {
                item.description = `line ${xref.line + 1}`;
                item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
                item.command = {
                    command: 'docfx-manager.revealPosition',
                    title: 'Reveal Source',
                    arguments: [{ filePath, line: xref.line, column: xref.column, length: xref.raw.length }]
                };
            }
            item.tooltip = `${xref.raw}\n${vscode.workspace.asRelativePath(filePath)}:${xref.line + 1}`;
            return item;
        });

        const nonXrefLinks = parsed.links.filter(link => !extractXrefUid(link.target));
        const linksSection = new PageInspectorItem(
            `Links (${nonXrefLinks.length})`,
            nonXrefLinks.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
            'section'
        );
        linksSection.iconPath = new vscode.ThemeIcon('link-external');
        linksSection.children = nonXrefLinks.map(link => {
            const item = new PageInspectorItem(
                link.text || link.target,
                vscode.TreeItemCollapsibleState.None,
                'link'
            );
            item.description = link.target;
            item.tooltip = `${link.target}\n${vscode.workspace.asRelativePath(filePath)}:${link.line + 1}`;

            if (isExternalTarget(link.target)) {
                item.iconPath = new vscode.ThemeIcon('globe');
                item.command = {
                    command: 'vscode.open',
                    title: 'Open External Link',
                    arguments: [vscode.Uri.parse(link.target)]
                };
                return item;
            }

            if (this.workspaceRoot) {
                const resolved = resolveLocalTargetPath(this.workspaceRoot, filePath, link.target);
                if (resolved && fs.existsSync(resolved)) {
                    item.iconPath = new vscode.ThemeIcon('file');
                    item.command = {
                        command: 'docfx-manager.openPath',
                        title: 'Open Link Target',
                        arguments: [resolved]
                    };
                    return item;
                }
            }

            item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
            item.command = {
                command: 'docfx-manager.revealPosition',
                title: 'Reveal Source',
                arguments: [{ filePath, line: link.line, column: link.column, length: link.target.length }]
            };
            return item;
        });

        const imageSection = new PageInspectorItem(
            `Images (${parsed.images.length})`,
            parsed.images.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
            'section'
        );
        imageSection.iconPath = new vscode.ThemeIcon('file-media');
        imageSection.children = parsed.images.map(image => {
            const item = new PageInspectorItem(
                image.text || image.target,
                vscode.TreeItemCollapsibleState.None,
                'image'
            );
            item.description = image.target;
            item.tooltip = `${image.target}\n${vscode.workspace.asRelativePath(filePath)}:${image.line + 1}`;

            if (isExternalTarget(image.target)) {
                item.iconPath = new vscode.ThemeIcon('globe');
                item.command = {
                    command: 'vscode.open',
                    title: 'Open External Image',
                    arguments: [vscode.Uri.parse(image.target)]
                };
                return item;
            }

            if (this.workspaceRoot) {
                const resolved = resolveLocalTargetPath(this.workspaceRoot, filePath, image.target);
                if (resolved && fs.existsSync(resolved)) {
                    item.iconPath = new vscode.ThemeIcon('file-media');
                    item.command = {
                        command: 'docfx-manager.openPath',
                        title: 'Open Image',
                        arguments: [resolved]
                    };
                    return item;
                }
            }

            item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
            item.command = {
                command: 'docfx-manager.revealPosition',
                title: 'Reveal Source',
                arguments: [{ filePath, line: image.line, column: image.column, length: image.target.length }]
            };
            return item;
        });

        this.rootItems = [docInfo, headingSection, xrefSection, linksSection, imageSection];
        this.onDidChangeTreeDataEmitter.fire();
    }

    public dispose(): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = undefined;
        }
        this.onDidChangeTreeDataEmitter.dispose();
    }

    private createInfoItem(message: string): PageInspectorItem {
        const item = new PageInspectorItem(message, vscode.TreeItemCollapsibleState.None, 'info');
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
    }

    private buildHeadingItems(headings: Array<{ level: number; text: string; line: number; column: number; children: any[] }>, filePath: string): PageInspectorItem[] {
        return headings.map(heading => {
            const item = new PageInspectorItem(
                heading.text,
                heading.children.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
                'heading'
            );
            item.description = `H${heading.level} · line ${heading.line + 1}`;
            item.iconPath = new vscode.ThemeIcon('symbol-key');
            item.command = {
                command: 'docfx-manager.revealPosition',
                title: 'Reveal Heading',
                arguments: [{ filePath, line: heading.line, column: heading.column, length: heading.text.length }]
            };
            item.children = this.buildHeadingItems(heading.children, filePath);
            return item;
        });
    }

    private hasDocFxWorkspace(): boolean {
        if (!this.workspaceRoot) {
            return false;
        }

        const docsTocPath = path.join(this.workspaceRoot, 'docs', 'toc.yml');
        const rootTocPath = path.join(this.workspaceRoot, 'toc.yml');
        return fs.existsSync(docsTocPath) || fs.existsSync(rootTocPath);
    }
}

export class PageInspectorItem extends vscode.TreeItem {
    children: PageInspectorItem[] = [];

    constructor(
        label: string,
        collapsibleState: vscode.TreeItemCollapsibleState,
        public readonly itemType: 'section' | 'heading' | 'xref' | 'link' | 'image' | 'info'
    ) {
        super(label, collapsibleState);
    }
}
