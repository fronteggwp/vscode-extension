import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

export class TemplateManager {
    constructor(private rootPath: string) {}

    public async createFile(targetDir?: string) {
        // Select Template
        const template = await vscode.window.showQuickPick(
            ['Article', 'Concept', 'Reference', 'How-to'], 
            { placeHolder: 'Select a template for the new file' }
        );
        if (!template) return;

        // File Name
        const nameInput = await vscode.window.showInputBox({
            placeHolder: 'Enter file name (e.g. my-new-article)',
            validateInput: (s) => s && s.trim().length > 0 ? null : 'Name is required'
        });
        if (!nameInput) return;
        
        let fileName = nameInput.endsWith('.md') ? nameInput : `${nameInput}.md`;
        
        // Directory selection if not provided
        let dir = targetDir;
        if (!dir) {
            // Default to docs folder or root
            dir = path.join(this.rootPath, 'docs');
            if (!fs.existsSync(dir)) dir = this.rootPath;
        }

        const filePath = path.join(dir, fileName);
        if (fs.existsSync(filePath)) {
            vscode.window.showErrorMessage(`File ${fileName} already exists.`);
            return;
        }

        // Content Generation
        const title = fileName.replace(/\.md$/i, '').replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
        const uid = `${fileName.replace(/\.md$/i, '')}-${Date.now()}`; // Simple UID generation
        const date = new Date().toISOString().split('T')[0];
        
        let content = `---` +
            `\nuid: ${uid}` +
            `\ntitle: ${title}` +
            `\nauthor: User` +
            `\ndate: ${date}` +
            `\n---` +
            `\n\n# ${title}` +
            `\n\n`;

        if (template === 'How-to') {
            content += `## Pre-requisites\n\n* Requirement 1\n\n## Steps\n\n1. Step one\n2. Step two`;
        } else if (template === 'Reference') {
            content += `## Parameters\n\n| Name | Type | Description |\n|---|---|---|\n| p1 | string | Info |`;
        }

        fs.writeFileSync(filePath, content, 'utf8');
        
        // Open it
        const doc = await vscode.workspace.openTextDocument(filePath);
        await vscode.window.showTextDocument(doc);

        // Automatically add to Nearest TOC
        let currentDir = dir;
        let tocFound = false;
        while (currentDir.length >= this.rootPath.length) {
             const tocPath = path.join(currentDir, 'toc.yml');
             if (fs.existsSync(tocPath)) {
                 // Calculate relative path from TOC dir to the new file
                 let relativeHref = path.relative(currentDir, filePath).replace(/\\/g, '/');
                 this.appendToc(tocPath, relativeHref, title);
                 vscode.window.showInformationMessage(`Added to TOC: ${path.relative(this.rootPath, tocPath)}`);
                 tocFound = true;
                 break;
             }
             const parent = path.dirname(currentDir);
             if (parent === currentDir) break; // Root reached
             currentDir = parent;
        }

        if (!tocFound) {
            vscode.window.showWarningMessage('No accessible toc.yml found to attach this file.');
        }
    }

    private appendToc(tocPath: string, href: string, name: string) {
        try {
             const tocContent = fs.readFileSync(tocPath, 'utf8');
             let tocData: any = yaml.load(tocContent);
             let items: any[] = [];
             let isWrapped = false;

             if (Array.isArray(tocData)) {
                 items = tocData;
             } else if (tocData && (Array.isArray(tocData.items) || tocData.items === null || typeof tocData === 'object')) {
                 // It's likely an object wrapper. If items missing, treat as empty list.
                 items = tocData.items || [];
                 isWrapped = true;
             }

             items.push({ name, href });

             let newYaml = '';
             if (isWrapped) {
                 tocData.items = items;
                 newYaml = yaml.dump(tocData);
             } else {
                 newYaml = yaml.dump(items);
             }
             fs.writeFileSync(tocPath, newYaml, 'utf8');

        } catch(e) {
            vscode.window.showErrorMessage(`Failed to update TOC: ${e}`);
        }
    }
}