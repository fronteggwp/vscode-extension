import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

export class DocFxTreeProvider implements vscode.TreeDataProvider<DocItem> {
    private _onDidChangeTreeData: vscode.EventEmitter<DocItem | undefined | null | void> = new vscode.EventEmitter<DocItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<DocItem | undefined | null | void> = this._onDidChangeTreeData.event;

    constructor(private workspaceRoot: string | undefined) {}

    refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    getTreeItem(element: DocItem): vscode.TreeItem {
        return element;
    }

    getChildren(element?: DocItem): Thenable<DocItem[]> {
        if (!this.workspaceRoot) {
            return Promise.resolve([]);
        }

        if (element) {
            // We are inside a subdirectory or a nested TOC
            if (element.isTocFile) {
                return Promise.resolve(this.getDepsInToc(element.resourceUri.fsPath));
            } else {
                return Promise.resolve([]);
            }
        } else {
            // Root - reading docs/toc.yml or ./toc.yml
            const possiblePaths = [
                path.join(this.workspaceRoot, 'docs', 'toc.yml'),
                path.join(this.workspaceRoot, 'toc.yml')
            ];

            const validPath = possiblePaths.find(p => this.pathExists(p));

            if (validPath) {
                return Promise.resolve(this.getDepsInToc(validPath));
            }

            return Promise.resolve([]);
        }
    }

    private getDepsInToc(tocPath: string): DocItem[] {
        if (this.pathExists(tocPath)) {
            const tocContent = fs.readFileSync(tocPath, 'utf8');
            try {
                // Parsing logic might vary depending on whether it's a list or object with items
                let tocData: any = yaml.load(tocContent);
                let items: any[] = [];
                
                if (Array.isArray(tocData)) {
                    items = tocData;
                } else if (tocData && Array.isArray(tocData.items)) {
                    items = tocData.items;
                }

                const docItems: DocItem[] = [];
                const dir = path.dirname(tocPath);

                items.forEach((item: any) => {
                    const label = item.name || 'Unnamed';
                    // href points to relative path of next resource (md or toc)
                    let href = item.href;
                    if (!href) { return; }

                    const absolutePath = path.join(dir, href);
                    const isToc = href.toLowerCase().endsWith('toc.yml') || href.toLowerCase().endsWith('toc.yaml');
                    
                    // Determine state
                    const collapsibleState = isToc 
                        ? vscode.TreeItemCollapsibleState.Collapsed 
                        : vscode.TreeItemCollapsibleState.None;

                    // If it is a toc file, we want to point the item to that file so creating children works
                    // If it is an md file, pointing to it opens it
                    
                    const hasTopic = !!item.topicHref;
                    
                    const docItem = new DocItem(
                        label, 
                        vscode.Uri.file(absolutePath), 
                        collapsibleState, 
                        isToc,
                        tocPath,
                        item,
                        hasTopic
                    );
                    
                    if (!isToc) {
                        docItem.command = {
                            command: 'docfx-manager.openFile',
                            title: 'Open File',
                            arguments: [vscode.Uri.file(absolutePath)]
                        };
                    } else if (hasTopic) {
                         const topicPath = path.join(dir, item.topicHref);
                         docItem.contextValue = 'tocWithTopic';
                         docItem.topicUri = vscode.Uri.file(topicPath);
                         // If it has a topic, clicking it should probably open the topic document
                         // while expanding the tree. VS Code separates expansion (chevron) and click.
                         docItem.command = {
                            command: 'docfx-manager.openFile',
                            title: 'Open Topic',
                            arguments: [vscode.Uri.file(topicPath)]
                         };
                    }

                    docItems.push(docItem);
                });

                return docItems;
            } catch (e) {
                console.error(`Error parsing YAML ${tocPath}:`, e);
                return [];
            }
        }
        return [];
    }
    
    // Delete functionality
    async delete(node: DocItem) {
        if (!node.parentTocPath) return;
        const tocPath = node.parentTocPath;
        
        const confirm = await vscode.window.showWarningMessage(
            `Are you sure you want to remove '${node.label}' from TOC?`,
            { modal: true },
            'Remove from TOC Only', 'Remove and Delete File'
        );

        if (!confirm) return;

        // 1. Update TOC
        try {
            const tocContent = fs.readFileSync(tocPath, 'utf8');
            let tocData: any = yaml.load(tocContent);
            let items: any[] = [];
            let isWrapped = false;

            if (Array.isArray(tocData)) {
                items = tocData;
            } else if (tocData && Array.isArray(tocData.items)) {
                items = tocData.items;
                isWrapped = true;
            }

            const nodeHref = node.originalItem.href;
            const idx = items.findIndex((i: any) => i.href === nodeHref);
            if (idx > -1) {
                items.splice(idx, 1);
                
                let newYaml = '';
                if (isWrapped) {
                    tocData.items = items;
                    newYaml = yaml.dump(tocData);
                } else {
                    newYaml = yaml.dump(items);
                }
                fs.writeFileSync(tocPath, newYaml, 'utf8');
            }
        } catch (e) {
            vscode.window.showErrorMessage(`Failed to update TOC: ${e}`);
            return;
        }

        // 2. Delete File if requested
        if (confirm === 'Remove and Delete File') {
            try {
                // The node.resourceUri points to the file (usually)
                if (fs.existsSync(node.resourceUri.fsPath)) {
                     // If it's a directory (TOC link), deleting it might be dangerous unless empty or user really knows.
                     // Usually node points to .md file or .yml file.
                     // If it is a folder reference (isTocFile), we might not want to recursive delete easily.
                     if (node.isTocFile) {
                         vscode.window.showWarningMessage('Deleting folders recursively is restricted. Only TOC entry removed.');
                     } else {
                         fs.unlinkSync(node.resourceUri.fsPath);
                     }
                }
            } catch (e) {
                vscode.window.showErrorMessage(`Failed to delete file: ${e}`);
            }
        }

        this.refresh();
    }

    // Rename functionality
    async rename(node: DocItem) {
        const newName = await vscode.window.showInputBox({ 
            placeHolder: 'Enter new name',
            value: node.label as string
        });
        
        if (newName && node.parentTocPath) {
             const tocPath = node.parentTocPath;
             const tocContent = fs.readFileSync(tocPath, 'utf8');
             // This is a naive replacement using parsing.
             // For safety in this environment, let's load, modify in object, dump.
             try {
                let tocData: any = yaml.load(tocContent);
                let items: any[] = [];
                let isWrapped = false;

                if (Array.isArray(tocData)) {
                    items = tocData;
                } else if (tocData && Array.isArray(tocData.items)) {
                    items = tocData.items;
                    isWrapped = true;
                }
                
                // Find the item to update. 
                // We rely on 'href' being unique enough in the context of this TOC level 
                // OR matching the 'name' AND 'href'.
                const nodeHref = vscode.workspace.asRelativePath(node.resourceUri, false);
                // The Href in yaml is relative to toc location
                const tocDir = path.dirname(tocPath);
                const relativeHref = path.relative(tocDir, node.resourceUri.fsPath).replace(/\\/g, '/');

                const itemToUpdate = items.find((i: any) => {
                    return (i.href === relativeHref) || (i.name === node.label);
                });

                if (itemToUpdate) {
                    itemToUpdate.name = newName;
                    
                    let newYaml = '';
                    if (isWrapped) {
                        tocData.items = items;
                        newYaml = yaml.dump(tocData);
                    } else {
                        newYaml = yaml.dump(items);
                    }
                    
                    fs.writeFileSync(tocPath, newYaml, 'utf8');
                    this.refresh();
                } else {
                    vscode.window.showErrorMessage('Could not find item in YAML to rename.');
                }

             } catch (e) {
                 console.error(e);
                 vscode.window.showErrorMessage('Failed to update.');
             }
        }
    }


    private pathExists(p: string): boolean {
        try {
            fs.accessSync(p);
            return true;
        } catch (err) {
            return false;
        }
    }
}

export class DocItem extends vscode.TreeItem {
    public topicUri?: vscode.Uri;

    constructor(
        public readonly label: string,
        public readonly resourceUri: vscode.Uri,
        public readonly collapsibleState: vscode.TreeItemCollapsibleState,
        public readonly isTocFile: boolean,
        public readonly parentTocPath: string,
        public readonly originalItem: any,
        hasTopic: boolean = false
    ) {
        super(label, collapsibleState);
        
        const fileName = path.basename(this.resourceUri.fsPath);
        this.tooltip = `${this.label}\nFile: ${fileName}`;
        
        // Set nice description (grey text)
        // Don't show redundant description if it matches filename roughly or it's just 'toc.yml'
        if (this.isTocFile) {
             this.description = ''; // Cleaner look for folders
        } else {
             this.description = fileName;
        }

        this.contextValue = 'docItem';

        // Super Beautiful Icons logic
        if (this.isTocFile) {
            if (hasTopic) {
                 // It's a folder but acts as a page too
                 this.iconPath = new vscode.ThemeIcon('notebook');
            } else {
                 // Pure container
                 this.iconPath = new vscode.ThemeIcon('repo'); // or 'book'
            }
        } else {
            // It is an endpoint file
            if (fileName.endsWith('.md')) {
                this.iconPath = new vscode.ThemeIcon('markdown');
            } else {
                this.iconPath = vscode.ThemeIcon.File;
            }
        }
    }
}
