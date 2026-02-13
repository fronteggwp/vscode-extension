import * as vscode from 'vscode';
import * as fs from 'fs';

export class DocFxDocumentDropEditProvider implements vscode.DocumentDropEditProvider {
    async provideDocumentDropEdits(document: vscode.TextDocument, position: vscode.Position, dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken): Promise<vscode.DocumentDropEdit | undefined> {
        // Check if the drag comes from our tree view
        const treeItemTransfer = dataTransfer.get('application/vnd.code.tree.docfx-manager');
        if (!treeItemTransfer) {
            return undefined;
        }

        try {
            const items = JSON.parse(await treeItemTransfer.asString());
            const uids: string[] = [];

            for (const item of items) {
                if (item.fsPath && item.fsPath.endsWith('.md')) {
                    if (fs.existsSync(item.fsPath)) {
                        const content = fs.readFileSync(item.fsPath, 'utf8');
                        const match = content.match(/^uid:\s*(.+)$/m);
                        if (match) {
                             uids.push(match[1].trim());
                        } else {
                             // If no UID found, maybe fallback to filename without extension?
                             // Or simply skip.
                        }
                    }
                }
            }

            if (uids.length > 0) {
                // Insert just the UID. 
                // If dragging multiple, join them.
                return new vscode.DocumentDropEdit(uids.join(', '));
            }
        } catch (e) {
            console.error(e);
        }

        return undefined;
    }
}