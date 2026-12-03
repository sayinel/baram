---
title: "Files, tabs, and saving"
---


## Creating and Opening Files

| Action         | macOS         | Windows/Linux  |
| -------------- | ------------- | -------------- |
| New File       | `Cmd+N`       | `Ctrl+N`       |
| Open File      | `Cmd+O`       | `Ctrl+O`       |
| Save           | `Cmd+S`       | `Ctrl+S`       |
| Save As        | `Cmd+Shift+S` | `Ctrl+Shift+S` |
| Close Tab      | `Cmd+W`       | `Ctrl+W`       |
| Quick Switcher | `Cmd+K`       | `Ctrl+K`       |

You can also open files from the file tree in the left sidebar, or use the **Quick Switcher** (`Cmd+K`) for fast file and heading navigation.

## Importing files by drag and drop

Drag files or folders from Finder or Explorer onto the file tree and Baram copies them into your
vault at the drop target. Folders are copied recursively.

- If a name is already taken, Baram picks a free one rather than overwriting anything.
- Symbolic links are skipped rather than followed, and Baram tells you how many it skipped — a
  count of copied files would otherwise be a true sentence about an incomplete copy.
- Dropping onto empty space below the tree — or onto a top-level row — lands at the vault root.

## Tabs

Baram supports multiple open files via tabs at the top of the editor.

- **Switch tabs** — Click on a tab, or use `Ctrl+Tab` / `Ctrl+Shift+Tab` for MRU (Most Recently Used) tab switching
- **Close tab** — Click the `×` on the tab, or press `Cmd+W`
- **Pin tab** — Right-click a tab and select "Pin Tab". Pinned tabs show as compact icons and can't be accidentally closed
- **Undo history preserved** — Each tab maintains its own undo/redo history, even when switching between tabs

## Quick Switcher

Press `Cmd+K` (macOS) or `Ctrl+K` (Windows/Linux) to open the Quick Switcher. Type to search for:

- **Files** — Quickly open any file in your workspace
- **Headings** — Type `#` to filter by heading, then jump directly to a heading in any file

## Auto-Save

Your documents are automatically saved as you type. A dot indicator on the tab shows unsaved changes — they are saved shortly after you stop typing.

## When a file changes outside Baram

A file open in a tab can change on disk while you work: another program saves it, or Baram writes to
it from somewhere other than that tab. What happens next depends on whether the tab has unsaved edits.

- **No unsaved edits** — the tab reloads the file, and a short notice says so. When the change came
  from Baram itself, the tab updates without the notice.
- **Unsaved edits** — the **File Modified Externally** dialog asks what to do. Until you answer,
  Baram does not auto-save that file, so auto-save cannot write your edits over the other change.
  Saving the tab yourself (`Cmd+S` / `Ctrl+S`) is not held back and does write over it.

| Button                      | What it does                                                                                                               |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **Reload External Changes** | Replaces the tab's text with the file on disk. Your unsaved edits are discarded.                                           |
| **Keep Local Edits**        | Keeps the tab's text and saves it over the file — at once if the tab is active, otherwise the next time that tab is saved. |
| **Merge**                   | Opens the merge view, where you combine the two.                                                                           |

No button has focus when the dialog opens, so pressing `Enter` does not answer it. Click a button,
or press `Tab` to move focus to one. When several files with unsaved edits change, Baram asks about one
file at a time: the others wait until you have answered the one on screen.

In the merge view, lines that only one side changed are taken as they are. Where both sides changed
the same lines, choose **Mine** (the tab's text), **External** (the file on disk) or **Both** (yours,
then the external lines). **Apply Merge** becomes available once every such place has a choice; it
writes the result to the file and shows it in the tab. If the file changed again while the merge view
was open, or the write fails, nothing is written and the dialog asks again. **Cancel** closes the merge
view and brings the dialog back.

A tab torn off into a separate window shows a bar at the top of that window instead, with **Reload**,
**Keep Local** and **Merge**. There, a window without unsaved edits reloads without a notice, and
**Keep Local** does not save at once: your text is written at the window's next save.

## Undo and Redo

| Action | macOS         | Windows/Linux  |
| ------ | ------------- | -------------- |
| Undo   | `Cmd+Z`       | `Ctrl+Z`       |
| Redo   | `Cmd+Shift+Z` | `Ctrl+Shift+Z` |

---
