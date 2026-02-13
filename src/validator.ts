import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

export class Validator {
    private diagnosticCollection: vscode.DiagnosticCollection;

    constructor(private workspaceRoot: string) {
        this.diagnosticCollection = vscode.languages.createDiagnosticCollection('docfx-validation');
    }

    validate() {
        this.diagnosticCollection.clear();
        
        vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: "Validating DocFX Documentation",
            cancellable: false
        }, async (progress) => {
            let docsPath = path.join(this.workspaceRoot, 'docs');
            if (!fs.existsSync(docsPath)) {
                // Try checking if workspace root is the docs folder itself
                if (fs.existsSync(path.join(this.workspaceRoot, 'toc.yml'))) {
                    docsPath = this.workspaceRoot;
                } else {
                     vscode.window.showErrorMessage('Docs folder or toc.yml not found.');
                     return;
                }
            }
            
            const files = this.getAllFiles(docsPath, []);
            
            for (const file of files) {
                if (file.endsWith('.md')) {
                    this.validateMarkdown(file);
                } else if (file.endsWith('.yml')) {
                    this.validateYaml(file);
                }
            }
        });
    }

    private getAllFiles(dirPath: string, arrayOfFiles: string[]) {
        const files = fs.readdirSync(dirPath);

        files.forEach((file) => {
            if (fs.statSync(dirPath + "/" + file).isDirectory()) {
                arrayOfFiles = this.getAllFiles(dirPath + "/" + file, arrayOfFiles);
            } else {
                arrayOfFiles.push(path.join(dirPath, "/", file));
            }
        });

        return arrayOfFiles;
    }

    private validateMarkdown(filePath: string) {
        const content = fs.readFileSync(filePath, 'utf8');
        const diagnostics: vscode.Diagnostic[] = [];
        const uri = vscode.Uri.file(filePath);

        // 1. Check for basic Markdown Link syntax correctness
        const linkRegex = /\[([^\]]+)\]\(([^\)]+)\)/g;
        let match;
        while ((match = linkRegex.exec(content)) !== null) {
            const linkTarget = match[2];
            if (!linkTarget.startsWith('http') && !linkTarget.startsWith('#') && !linkTarget.startsWith('mailto')) {
                // Local file check
                const absolutePath = path.resolve(path.dirname(filePath), linkTarget.split('#')[0]);
                if (!fs.existsSync(absolutePath)) {
                    const startPos = this.getPosition(content, match.index);
                    const endPos = this.getPosition(content, match.index + match[0].length);
                    diagnostics.push(new vscode.Diagnostic(
                        new vscode.Range(startPos, endPos),
                        `Broken link: ${linkTarget}`,
                        vscode.DiagnosticSeverity.Warning
                    ));
                }
            }
        }

        // 2. Check for Metadata headers
        if (!content.startsWith('---')) {
             diagnostics.push(new vscode.Diagnostic(
                new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 1)),
                'File missing YAML front matter (metadata)',
                vscode.DiagnosticSeverity.Information
            ));
        }

        if (diagnostics.length > 0) {
            this.diagnosticCollection.set(uri, diagnostics);
        }
    }

    private validateYaml(filePath: string) {
        // Basic YAML validation is handled by parsing generally, but we can add specific checks
        // For TOC files, check if hrefs exist
        if (path.basename(filePath) === 'toc.yml') {
             // Logic similar to TreeProvider, verifying paths
        }
    }

    private getPosition(content: string, index: number): vscode.Position {
        const substring = content.substring(0, index);
        const lines = substring.split('\n');
        return new vscode.Position(lines.length - 1, lines[lines.length - 1].length);
    }
}