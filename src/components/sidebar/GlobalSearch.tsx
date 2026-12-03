// §5.11 Global Search (Cmd+Shift+F) — vault-wide text search panel
import { useCallback, useEffect, useRef, useState } from "react";

import type { SearchResult } from "../../ipc/types";

import {
  CaseSensitive,
  ChevronDown,
  ChevronRight,
  ListFilter,
  Regex,
  Replace,
  WholeWord,
} from "lucide-react";

import { useTranslation } from "../../i18n/useTranslation";
import {
  readFile,
  replaceSearchMatches,
  searchFiles,
  writeFile,
} from "../../ipc/invoke";
import { useContextStore } from "../../stores/context/context";
import { useEditorStore } from "../../stores/editor/editor";
import { useFileStore } from "../../stores/file/file";
import { useUIStore } from "../../stores/ui/ui";
import { requestScroll } from "../../utils/editor/pending-scroll";
import { logger } from "../../utils/logger";
import { syncCleanSurfacesAfterReferrerRewrite } from "../../utils/tasks/sync-open-surfaces";
import { extractFileNameFromPath } from "./backlink-utils";

interface FileGroup {
  fileName: string;
  filePath: string;
  matches: SearchResult[];
}

export function GlobalSearch() {
  const { t } = useTranslation();
  const rootPath = useFileStore((s) => s.rootPath);
  const contexts = useContextStore((s) => s.contexts);

  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [searchScope, setSearchScope] = useState<
    "all" | "all-vaults" | "current"
  >("current");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<null | string>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(new Set());

  const [showReplace, setShowReplace] = useState(false);
  const [replaceText, setReplaceText] = useState("");
  // Why the last replace stopped. Apart from `error`, which replaces the list: after a refused
  // replace the list is searched again and stays on screen.
  const [replaceError, setReplaceError] = useState<null | string>(null);
  const [includeFilter, setIncludeFilter] = useState("");
  const [excludeFilter, setExcludeFilter] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [replacing, setReplacing] = useState(false);

  const debounceRef = useRef<null | ReturnType<typeof setTimeout>>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Ref so the toggle-change effect always reads the latest query without adding
  // it as a dep (adding query would re-run the effect on every keystroke).
  const queryRef = useRef(query);
  queryRef.current = query;

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const doSearch = useCallback(
    async (q: string) => {
      if (!rootPath || !q.trim()) {
        setResults([]);
        setError(null);
        return;
      }

      const searchOptions = {
        caseSensitive,
        wholeWord,
        regex: useRegex,
        maxResults: 1000,
        includeGlob: includeFilter.trim() || undefined,
        excludeGlob: excludeFilter.trim() || undefined,
      };

      setLoading(true);
      setError(null);
      try {
        if (searchScope === "all" || searchScope === "all-vaults") {
          const ctxs = useContextStore.getState().contexts;
          const filtered =
            searchScope === "all-vaults"
              ? ctxs.filter((c) => c.contextType !== "file")
              : ctxs;
          const searchPaths =
            filtered.length > 0 ? filtered.map((c) => c.path) : [rootPath];
          const allResults: SearchResult[] = [];
          for (const path of searchPaths) {
            try {
              const res = await searchFiles(path, q, searchOptions);
              allResults.push(...res);
            } catch {
              // Skip contexts that fail
            }
          }
          setResults(allResults);
        } else {
          const res = await searchFiles(rootPath, q, searchOptions);
          setResults(res);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setResults([]);
      } finally {
        setLoading(false);
      }
    },
    [
      rootPath,
      caseSensitive,
      wholeWord,
      useRegex,
      includeFilter,
      excludeFilter,
      searchScope,
    ],
  );

  // Listen for tag-click search requests from the editor (Cmd/Ctrl+Click on #tag)
  useEffect(() => {
    const handler = (e: CustomEvent<{ query: string }>) => {
      const q = e.detail.query;
      setQuery(q);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => doSearch(q), 0);
      // Focus the input so the user can refine if needed
      setTimeout(() => inputRef.current?.focus(), 50);
    };
    window.addEventListener("baram:search-query", handler as EventListener);
    return () =>
      window.removeEventListener(
        "baram:search-query",
        handler as EventListener,
      );
  }, [doSearch]);

  // Debounced search on query change
  const handleQueryChange = useCallback(
    (value: string) => {
      setQuery(value);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => doSearch(value), 300);
    },
    [doSearch],
  );

  // Re-search when toggle options change. doSearch already captures the toggles
  // in its own deps, so when any toggle changes doSearch gets a new identity and
  // this effect re-runs. queryRef.current holds the latest query without being a dep.
  useEffect(() => {
    if (queryRef.current.trim()) {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => doSearch(queryRef.current), 300);
    }
  }, [doSearch]);

  const toggleCollapse = (filePath: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) {
        next.delete(filePath);
      } else {
        next.add(filePath);
      }
      return next;
    });
  };

  // Navigate to file + line + highlight search term
  const handleResultClick = useCallback(
    (filePath: string, line: number) => {
      requestScroll(filePath, { kind: "line", value: line });
      useUIStore.getState().setPendingSearchHighlight(query);

      const { tabs, openTab, setActiveTab } = useEditorStore.getState();
      const existing = tabs.find((t) => t.filePath === filePath);
      if (existing) {
        setActiveTab(existing.id);
        return;
      }

      (async () => {
        try {
          const content = await readFile(filePath);
          const fileName = extractFileNameFromPath(filePath);
          useFileStore.getState().setFileContent(filePath, content);
          openTab({
            contextId: "",
            id: crypto.randomUUID(),
            filePath,
            title: fileName,
            isDirty: false,
            isPinned: false,
          });
        } catch (err) {
          logger.error("[GlobalSearch] Failed to open file:", err);
        }
      })();
    },
    [query],
  );

  // Replace the match that starts at this line and column in the text being replaced — the
  // list's position for it. The list was searched in the file on disk, maybe a while ago, and an
  // open file is replaced in the file store's copy, which can differ from the disk: when nothing
  // starts there any more nothing is replaced, and when the lines moved, another match can start
  // there and is the one replaced. It is never text the query does not match, and the list is
  // searched again after every replace, whether or not it went through.
  //
  // §3.6 Each file written here, by this and by Replace All, is brought in line on the tabs that
  // show it as a rename's rewrite of a linking note is (`syncCleanSurfacesAfterReferrerRewrite`),
  // right after its write: a tab with nothing unsaved takes the new text. A tab with unsaved edits
  // keeps them, and the watcher's report of the write asks about it in the conflict modal
  // (`judgeChange`), whose Merge brings the two together. The text replaced is the file store's
  // copy. A background tab's copy holds its unsaved edits (leaving a tab writes the copy), so they
  // are written too; the active tab's holds none typed since it was last saved or left. Nothing
  // here holds that tab's saves back — the report does (`shouldDeferSave`), and `writeFile` does
  // not return the mtime it carries — so a save that runs before the report is judged, or with no
  // report at all, writes the tab's text over the replacement, and nothing asks.
  const handleReplace = useCallback(
    async (filePath: string, line: number, column: number) => {
      setReplacing(true);
      setReplaceError(null);
      try {
        // Read from file-store cache (open file) or disk
        const cached = useFileStore.getState().openFiles.get(filePath);
        const content = cached ?? (await readFile(filePath));
        const newContent = await replaceSearchMatches(
          content,
          query,
          { caseSensitive, regex: useRegex, wholeWord },
          replaceText,
          { column, kind: "one", line },
        );
        if (newContent !== content) {
          await writeFile(filePath, newContent);
          syncCleanSurfacesAfterReferrerRewrite(filePath, newContent);
        }
      } catch (err) {
        logger.error("[GlobalSearch] Replace failed:", err);
        setReplaceError(String(err));
      } finally {
        await doSearch(query);
        setReplacing(false);
      }
    },
    [query, replaceText, caseSensitive, wholeWord, useRegex, doSearch],
  );

  // Replace all matches across all files
  const handleReplaceAll = useCallback(async () => {
    if (!query.trim()) return;
    setReplacing(true);
    setReplaceError(null);
    try {
      const groups = groupByFile(results);
      const { openFiles } = useFileStore.getState();

      for (const group of groups) {
        const cached = openFiles.get(group.filePath);
        const content = cached ?? (await readFile(group.filePath));
        // Every match in the file, matched as the search matched the listed ones.
        const newContent = await replaceSearchMatches(
          content,
          query,
          { caseSensitive, regex: useRegex, wholeWord },
          replaceText,
          { kind: "all" },
        );
        if (newContent !== content) {
          await writeFile(group.filePath, newContent);
          syncCleanSurfacesAfterReferrerRewrite(group.filePath, newContent);
        }
      }
    } catch (err) {
      logger.error("[GlobalSearch] Replace All failed:", err);
      setReplaceError(String(err));
    } finally {
      // The files before one that failed are already written, and their tabs followed as above:
      // search again either way.
      await doSearch(query);
      setReplacing(false);
    }
  }, [
    query,
    replaceText,
    caseSensitive,
    wholeWord,
    useRegex,
    results,
    doSearch,
  ]);

  const groups = groupByFile(results);
  const fileCount = groups.length;
  const matchCount = results.length;

  if (!rootPath) {
    return <div className="global-search-empty">Open a folder to search</div>;
  }

  return (
    <div className="global-search">
      <div className="global-search-header">Search</div>

      <div className="global-search-input-row">
        <input
          className="global-search-input"
          onChange={(e) => handleQueryChange(e.target.value)}
          placeholder="Search across files…"
          ref={inputRef}
          spellCheck={false}
          type="text"
          value={query}
        />
      </div>

      {contexts.length > 1 && (
        <div className="global-search-scope">
          <button
            className={`global-search-scope__btn ${searchScope === "current" ? "global-search-scope__btn--active" : ""}`}
            onClick={() => setSearchScope("current")}
            title="Search current vault only"
          >
            Current
          </button>
          <button
            className={`global-search-scope__btn ${searchScope === "all-vaults" ? "global-search-scope__btn--active" : ""}`}
            onClick={() => setSearchScope("all-vaults")}
            title="Search all open vaults (excludes standalone files)"
          >
            Vaults
          </button>
          <button
            className={`global-search-scope__btn ${searchScope === "all" ? "global-search-scope__btn--active" : ""}`}
            onClick={() => setSearchScope("all")}
            title="Search all open contexts including standalone files"
          >
            All
          </button>
        </div>
      )}

      <div className="global-search-toggles">
        <button
          aria-label={t("searchToggle.matchCase")}
          className={`global-search-toggle ${caseSensitive ? "global-search-toggle-active" : ""}`}
          onClick={() => setCaseSensitive(!caseSensitive)}
          title={t("searchToggle.matchCase")}
        >
          <CaseSensitive className="icon-inline" size="1em" />
        </button>
        <button
          aria-label={t("searchToggle.wholeWord")}
          className={`global-search-toggle ${wholeWord ? "global-search-toggle-active" : ""}`}
          onClick={() => setWholeWord(!wholeWord)}
          title={t("searchToggle.wholeWord")}
        >
          <WholeWord className="icon-inline" size="1em" />
        </button>
        <button
          aria-label={t("searchToggle.regex")}
          className={`global-search-toggle ${useRegex ? "global-search-toggle-active" : ""}`}
          onClick={() => setUseRegex(!useRegex)}
          title={t("searchToggle.regex")}
        >
          <Regex className="icon-inline" size="1em" />
        </button>
        <button
          aria-label={t("globalSearch.toggleReplace")}
          className={`global-search-toggle ${showReplace ? "global-search-toggle-active" : ""}`}
          onClick={() => setShowReplace(!showReplace)}
          title={t("globalSearch.toggleReplace")}
        >
          <Replace className="icon-inline" size="1em" />
        </button>
        <button
          aria-label={t("globalSearch.toggleFilters")}
          className={`global-search-toggle ${showFilters ? "global-search-toggle-active" : ""}`}
          onClick={() => setShowFilters(!showFilters)}
          title={t("globalSearch.toggleFilters")}
        >
          <ListFilter className="icon-inline" size="1em" />
        </button>
      </div>

      {showReplace && (
        <div className="global-search-replace-row">
          <input
            className="global-search-input"
            onChange={(e) => setReplaceText(e.target.value)}
            placeholder="Replace with…"
            spellCheck={false}
            type="text"
            value={replaceText}
          />
          <div className="global-search-replace-actions">
            <button
              className="global-search-replace-btn"
              disabled={replacing || !query.trim()}
              onClick={handleReplaceAll}
              title="Replace All (in unopened files)"
            >
              Replace All
            </button>
          </div>
        </div>
      )}
      {showReplace && replaceError && (
        <div className="global-search-error">{replaceError}</div>
      )}

      {showFilters && (
        <div className="global-search-filters">
          <input
            className="global-search-filter-input"
            onChange={(e) => setIncludeFilter(e.target.value)}
            placeholder="Include: *.md, docs/**"
            spellCheck={false}
            type="text"
            value={includeFilter}
          />
          <input
            className="global-search-filter-input"
            onChange={(e) => setExcludeFilter(e.target.value)}
            placeholder="Exclude: drafts/, archive/"
            spellCheck={false}
            type="text"
            value={excludeFilter}
          />
        </div>
      )}

      {error && <div className="global-search-error">{error}</div>}

      {!loading && query.trim() && !error && (
        <div className="global-search-status">
          {matchCount} match{matchCount !== 1 ? "es" : ""} in {fileCount} file
          {fileCount !== 1 ? "s" : ""}
        </div>
      )}

      {loading && <div className="global-search-status">Searching…</div>}

      <div className="global-search-results">
        {groups.map((group) => {
          const collapsed = collapsedFiles.has(group.filePath);
          return (
            <div className="global-search-group" key={group.filePath}>
              <div
                className="global-search-file"
                onClick={() => toggleCollapse(group.filePath)}
              >
                <span className="global-search-chevron">
                  {collapsed ? (
                    <ChevronRight size={10} />
                  ) : (
                    <ChevronDown size={10} />
                  )}
                </span>
                <span className="global-search-file-name text-truncate">
                  {group.fileName}
                </span>
                <span className="global-search-file-count">
                  {group.matches.length}
                </span>
              </div>
              {!collapsed &&
                group.matches.map((match, i) => (
                  <div
                    className="global-search-match"
                    key={i}
                    onClick={() =>
                      handleResultClick(match.filePath, match.line)
                    }
                  >
                    <span className="global-search-line">L{match.line}</span>
                    <span className="global-search-snippet text-truncate">
                      {match.snippet}
                    </span>
                    {showReplace && (
                      <button
                        aria-label={t("globalSearch.replaceOne")}
                        className="global-search-replace-one"
                        disabled={replacing}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleReplace(
                            match.filePath,
                            match.line,
                            match.column,
                          );
                        }}
                        title={t("globalSearch.replaceOne")}
                      >
                        <Replace size={12} />
                      </button>
                    )}
                  </div>
                ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function groupByFile(results: SearchResult[]): FileGroup[] {
  const map = new Map<string, SearchResult[]>();
  for (const r of results) {
    const existing = map.get(r.filePath);
    if (existing) {
      existing.push(r);
    } else {
      map.set(r.filePath, [r]);
    }
  }
  return Array.from(map.entries()).map(([filePath, matches]) => ({
    filePath,
    fileName: extractFileNameFromPath(filePath),
    matches,
  }));
}
