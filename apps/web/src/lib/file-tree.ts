export type TreeNode = { name: string; path: string; /** Null for a file. */ children: TreeNode[] | null; files: number };

/** Folders and files from the sorted paths of a scan. Folders come first. */
export function fileTree(paths: readonly string[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [], files: 0 };
  const folders = new Map<string, TreeNode>([['', root]]);
  for (const path of paths) {
    const parts = path.split('/');
    const name = parts.pop()!;
    let parent = root;
    root.files++;
    for (const part of parts) {
      const folderPath = parent.path ? `${parent.path}/${part}` : part;
      let folder = folders.get(folderPath);
      if (!folder) {
        folder = { name: part, path: folderPath, children: [], files: 0 };
        folders.set(folderPath, folder);
        parent.children!.push(folder);
      }
      folder.files++;
      parent = folder;
    }
    parent.children!.push({ name, path, children: null, files: 1 });
  }
  for (const { children } of folders.values()) {
    children!.sort((a, b) => Number(a.children === null) - Number(b.children === null) || (a.name < b.name ? -1 : 1));
  }
  return root.children!;
}
