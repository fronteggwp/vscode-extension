import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { DocFxTreeProvider } from './docFxTreeProvider';
import { Validator } from './validator';
import { DocFxDragAndDrop } from './docFxDragAndDrop';
import { UidIndex } from './uidIndex';
import { XrefCompletionProvider } from './completionProvider';
import { TemplateManager } from './templateManager';
import { DocFxDocumentDropEditProvider } from './documentDropEditProvider';
import { TocSynchronizer } from './tocSynchronizer';
import { DocHealthProvider } from './docHealthProvider';
import { PageInspectorProvider } from './pageInspectorProvider';
import { LivePreviewPanel } from './livePreviewPanel';

interface RevealPositionArgs {
    filePath: string;
    line?: number;
    column?: number;
    length?: number;
}

export function activate(context: vscode.ExtensionContext) {
    const rootPath = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
        ? vscode.workspace.workspaceFolders[0].uri.fsPath
        : undefined;

    const registerCommand = <T extends (...args: any[]) => unknown>(command: string, callback: T): void => {
        context.subscriptions.push(vscode.commands.registerCommand(command, callback));
    };

    const uidIndex = new UidIndex(rootPath || '');
    const docFxTreeProvider = new DocFxTreeProvider(rootPath);
    const docHealthProvider = new DocHealthProvider(rootPath, uidIndex);
    const pageInspectorProvider = new PageInspectorProvider(rootPath, uidIndex);
    const livePreviewPanel = new LivePreviewPanel(rootPath, uidIndex);

    const openPath = async (filePath: string): Promise<void> => {
        const lower = filePath.toLowerCase();
        const uri = vscode.Uri.file(filePath);

        if (/\.(png|jpe?g|gif|svg|webp|avif|bmp)$/i.test(lower)) {
            await vscode.commands.executeCommand('vscode.open', uri);
            return;
        }

        const document = await vscode.workspace.openTextDocument(uri);
        if (document.languageId === 'markdown' && livePreviewPanel.isOpen()) {
            await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One });
            return;
        }

        await vscode.window.showTextDocument(document);
    };

    const docsTreeView = vscode.window.createTreeView('docfx-explorer', {
        treeDataProvider: docFxTreeProvider,
        dragAndDropController: new DocFxDragAndDrop(docFxTreeProvider)
    });

    const pageInspectorView = vscode.window.createTreeView('docfx-page-inspector', {
        treeDataProvider: pageInspectorProvider,
        showCollapseAll: true
    });

    const healthView = vscode.window.createTreeView('docfx-health', {
        treeDataProvider: docHealthProvider,
        showCollapseAll: true
    });

    context.subscriptions.push(
        docsTreeView,
        pageInspectorView,
        healthView,
        docHealthProvider,
        pageInspectorProvider,
        livePreviewPanel
    );

    pageInspectorProvider.register(context);

    registerCommand('docfx-manager.refreshEntry', () => {
        docFxTreeProvider.refresh();
        docHealthProvider.scheduleRefresh(100);
    });

    registerCommand('docfx-manager.openFile', async (resource: vscode.Uri | string) => {
        if (resource instanceof vscode.Uri) {
            await openPath(resource.fsPath);
            return;
        }

        if (typeof resource === 'string') {
            await openPath(resource);
        }
    });

    registerCommand('docfx-manager.openPath', async (filePath: string) => {
        await openPath(filePath);
    });

    registerCommand('docfx-manager.revealPosition', async (args: RevealPositionArgs) => {
        await revealPosition(args);
    });

    registerCommand('docfx-manager.openUid', async (uid: string) => {
        if (!uid || typeof uid !== 'string') {
            return;
        }

        const target = uidIndex.getByUid(uid);
        if (!target) {
            vscode.window.showWarningMessage(`UID not found: ${uid}`);
            return;
        }

        await openPath(target.path);
    });

    registerCommand('docfx-manager.renameEntry', async (node) => await docFxTreeProvider.rename(node));
    registerCommand('docfx-manager.deleteEntry', async (node) => await docFxTreeProvider.delete(node));
    registerCommand('docfx-manager.openLivePreview', () => livePreviewPanel.show());
    registerCommand('docfx-manager.health.refresh', () => docHealthProvider.refresh());
    registerCommand('docfx-manager.health.openIssue', async (issue) => docHealthProvider.openIssue(issue));

    registerCommand('docfx-manager.validateDocs', () => {
        if (rootPath) {
            const validator = new Validator(rootPath);
            validator.validate();
        } else {
            vscode.window.showErrorMessage('No workspace open to validate.');
        }
    });

    const completionProvider = vscode.languages.registerCompletionItemProvider(
        'markdown',
        new XrefCompletionProvider(uidIndex),
        '<', ':', '@'
    );
    context.subscriptions.push(completionProvider);

    const templateManager = new TemplateManager(rootPath || '');
    registerCommand('docfx-manager.createFileFromTemplate', (node) => {
        let dir: string | undefined = undefined;
        if (node && node.resourceUri) {
            const selectedPath = node.resourceUri.fsPath;
            if (fs.existsSync(selectedPath) && fs.statSync(selectedPath).isDirectory()) {
                dir = selectedPath;
            } else {
                dir = path.dirname(selectedPath);
            }
        }
        void templateManager.createFile(dir);
    });

    const selector = { language: 'markdown', scheme: 'file' };
    context.subscriptions.push(vscode.languages.registerDocumentDropEditProvider(selector, new DocFxDocumentDropEditProvider()));

    const tocSync = new TocSynchronizer();
    tocSync.register(context);

    registerCommand('docfx-manager.search', async () => {
        try {
            let items = uidIndex.getAll();
            if (items.length === 0) {
                await uidIndex.refresh();
                items = uidIndex.getAll();
            }

            if (items.length === 0) {
                vscode.window.showInformationMessage('No indexed markdown files yet.');
                return;
            }

            const picks = items.map(i => ({
                label: i.title,
                description: i.uid ? `UID: ${i.uid}` : path.basename(i.path),
                detail: vscode.workspace.asRelativePath(i.path),
                path: i.path
            }));

            const selected = await vscode.window.showQuickPick(picks, {
                matchOnDescription: true,
                matchOnDetail: true,
                placeHolder: 'Search by Title, UID, or Filename'
            });

            if (selected) {
                await openPath(selected.path);
            }
        } catch (e) {
            vscode.window.showErrorMessage(`Search failed: ${e}`);
        }
    });

    void uidIndex.refresh()
        .then(() => docHealthProvider.refresh())
        .catch(e => console.error('Initial indexing failed', e));

    if (rootPath) {
        const docsWatcher = vscode.workspace.createFileSystemWatcher('**/*.{yml,md}');
        docsWatcher.onDidChange((uri) => {
            docFxTreeProvider.refresh();
            if (uri.fsPath.toLowerCase().endsWith('.md')) {
                uidIndex.updateFile(uri.fsPath);
            }
            pageInspectorProvider.scheduleRefresh(100);
            docHealthProvider.scheduleRefresh(150);
        });

        docsWatcher.onDidCreate((uri) => {
            docFxTreeProvider.refresh();
            if (uri.fsPath.toLowerCase().endsWith('.md')) {
                uidIndex.updateFile(uri.fsPath);
            }
            docHealthProvider.scheduleRefresh(150);
        });

        docsWatcher.onDidDelete((uri) => {
            docFxTreeProvider.refresh();
            if (uri.fsPath.toLowerCase().endsWith('.md')) {
                uidIndex.removeFile(uri.fsPath);
            }
            docHealthProvider.scheduleRefresh(150);
        });

        const assetsWatcher = vscode.workspace.createFileSystemWatcher('**/*.{png,jpg,jpeg,gif,svg,webp,avif,bmp}');
        assetsWatcher.onDidChange(() => docHealthProvider.scheduleRefresh(200));
        assetsWatcher.onDidCreate(() => docHealthProvider.scheduleRefresh(200));
        assetsWatcher.onDidDelete(() => docHealthProvider.scheduleRefresh(200));

        context.subscriptions.push(docsWatcher, assetsWatcher);
    }

    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('docfx-manager.health.includeExternalXrefs')) {
            docHealthProvider.scheduleRefresh(50);
        }
    }));
}

export function deactivate() {}

async function revealPosition(args: RevealPositionArgs): Promise<void> {
    if (!args || !args.filePath) {
        return;
    }

    const document = await vscode.workspace.openTextDocument(args.filePath);
    const editor = await vscode.window.showTextDocument(document);

    const line = Math.max(args.line ?? 0, 0);
    const column = Math.max(args.column ?? 0, 0);
    const length = Math.max(args.length ?? 1, 1);

    const start = new vscode.Position(line, column);
    const end = new vscode.Position(line, column + length);
    const range = new vscode.Range(start, end);

    editor.selection = new vscode.Selection(start, end);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
}
