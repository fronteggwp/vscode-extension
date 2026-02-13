import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

export class TocSynchronizer {
    public register(context: vscode.ExtensionContext) {
        // 1. Sync Title on Save
        context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(async (doc) => {
            if (doc.fileName.toLowerCase().endsWith('.md')) {
                this.syncTitle(doc.fileName);
            }
        }));

        // 2. Sync Href on Rename
        context.subscriptions.push(vscode.workspace.onDidRenameFiles(async (e) => {
            for (const file of e.files) {
                if (file.oldUri.fsPath.toLowerCase().endsWith('.md') && file.newUri.fsPath.toLowerCase().endsWith('.md')) {
                     await this.syncHref(file.oldUri.fsPath, file.newUri.fsPath);
                }
            }
        }));
    }

    private syncTitle(filePath: string) {
        try {
            const content = fs.readFileSync(filePath, 'utf8');
            const match = content.match(/^title:\s*(.+)$/m);
            if (!match) return;
            
            const newTitle = match[1].trim().replace(/^['"]|['"]$/g, '');
            const dir = path.dirname(filePath);
            const tocPath = path.join(dir, 'toc.yml');
            const filename = path.basename(filePath);

            if (fs.existsSync(tocPath)) {
                this.updateToc(tocPath, (items) => {
                    const item = items.find((i: any) => i.href === filename);
                    if (item && item.name !== newTitle) {
                        item.name = newTitle;
                        return true; // modified
                    }
                    return false;
                });
            }
        } catch(e) { console.error(e); }
    }

    private async syncHref(oldPath: string, newPath: string) {
        const dir = path.dirname(oldPath);
        const tocPath = path.join(dir, 'toc.yml');
        const oldFilename = path.basename(oldPath);
        const newFilename = path.basename(newPath);

        // Assumption: File stayed in same directory? 
        // VS Code rename usually is same dir. Move is different.
        // If dir changed, we need to remove from old TOC and add to new TOC? 
        // For now handle simple Rename in place.
        if (path.dirname(newPath) === dir && fs.existsSync(tocPath)) {
             this.updateToc(tocPath, (items) => {
                 const item = items.find((i: any) => i.href === oldFilename);
                 if (item) {
                     item.href = newFilename;
                     return true;
                 }
                 return false;
             });
        }
    }

    private updateToc(tocPath: string, modifier: (items: any[]) => boolean) {
        try {
            const tocContent = fs.readFileSync(tocPath, 'utf8');
            let tocData: any = yaml.load(tocContent);
            let items: any[] = [];
            let isWrapped = false;

            if (Array.isArray(tocData)) {
                items = tocData;
            } else if (tocData && (Array.isArray(tocData.items) || tocData.items === null || typeof tocData === 'object')) {
                items = tocData.items || [];
                isWrapped = true;
            }

            if (modifier(items)) {
                let newYaml = '';
                if (isWrapped) {
                    tocData.items = items;
                    newYaml = yaml.dump(tocData);
                } else {
                    newYaml = yaml.dump(items);
                }
                fs.writeFileSync(tocPath, newYaml, 'utf8');
            }
        } catch(e) { console.error('TOC Sync Error:', e); }
    }
}