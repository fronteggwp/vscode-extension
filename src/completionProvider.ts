import * as vscode from 'vscode';
import { UidIndex } from './uidIndex';

export class XrefCompletionProvider implements vscode.CompletionItemProvider {
    constructor(private index: UidIndex) {}

    provideCompletionItems(document: vscode.TextDocument, position: vscode.Position) {
        // Check text before cursor
        const linePrefix = document.lineAt(position).text.substr(0, position.character);
        
        // Support <xref: and @ (DocFX also supports @uid in some contexts, but mostly <xref:)
        if (!linePrefix.endsWith('<xref:') && !linePrefix.match(/<xref:[^>]*$/) && !linePrefix.endsWith('uid: ')) {
            return undefined;
        }
        
        const completions: vscode.CompletionItem[] = [];
        for (const data of this.index.getAll()) {
            if (!data.uid) continue;
            const item = new vscode.CompletionItem(data.uid, vscode.CompletionItemKind.Reference);
            item.detail = data.title;
            item.documentation = new vscode.MarkdownString(`Path: ${vscode.workspace.asRelativePath(data.path)}`);
            completions.push(item);
        }
        return completions;
    }
}