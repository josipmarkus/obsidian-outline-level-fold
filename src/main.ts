/**
 * Outline Level Fold — Obsidian plugin v0.3.1.
 *
 * Registers hotkey-bindable commands to fold and unfold the active
 * note's outline to a chosen depth:
 *
 *   - "Fold to level 1" … "Fold to level 6" — fold the note so that
 *     outline levels 1..N stay visible and everything deeper collapses.
 *   - "Unfold all (show every level)" — expand the entire outline.
 *
 * Selection-aware (FR-6..FR-8): with a non-empty selection a command acts
 * only on the selected lines and leaves folds elsewhere untouched; within a
 * selection, depth is the rank of each line's leading indentation, so a
 * portion of an outline folds at a level relative to the selection. Fenced
 * code blocks are skipped in both modes — Obsidian does not render folds
 * inside a code block — and a fold the plugin does not own (a hand-folded
 * code block) is preserved.
 *
 * A status-bar item shows the current outline fold state — "Outline: L2"
 * when the note is uniformly folded to a level (the deepest level still
 * visible), "Outline: Mixed" when folds are uneven (a scoped or partial
 * fold), or "Outline: All" when fully expanded — computed live from the
 * editor's fold state, so it tracks manual gutter folds too. It clears only
 * when the note has no outline structure or no Markdown editor is active.
 *
 * What "outline level" means (FR-3): a list item's indentation level is
 * its depth (a top-level bullet is depth 1), and a heading's level (the
 * count of leading `#`) is its depth. List-indent depth is the primary
 * signal — the owner's documents are pure nested bullet lists indented
 * with tabs — and headings are read on the same numeric scale so a
 * heading-based outline folds too.
 *
 * Mechanism (FR-4): the plugin drives Obsidian's native CodeMirror 6
 * fold state and never edits the note's text. It computes which nodes to
 * fold from the document structure, then dispatches `foldEffect` /
 * `unfoldEffect` (from `@codemirror/language`) on the active editor's
 * `EditorView`. The fold range for each node is taken from Obsidian's own
 * fold service (`foldable`) when available — so a fold is byte-identical
 * to clicking the gutter triangle — and falls back to a structural range
 * (end of the header line → end of the node's block) when the fold
 * service returns nothing.
 *
 * The CM6 fold API shifts across CodeMirror versions, so it was verified
 * against the installed Obsidian 1.12.3 (CM state 6.5.0 / view 6.38.6)
 * and the codemirror/language fold source before this was written:
 *   - foldEffect / unfoldEffect: StateEffect<{from: number, to: number}>.
 *   - foldedRanges(state): DecorationSet, iterated via .between(a, b, cb).
 *   - foldable(state, lineStart, lineEnd): {from, to} | null.
 * The same surface (foldedRanges on cm.state) is used by the
 * MarkianoMMQ/obsidian-smart-fold community plugin.
 *
 * Independent of the Outliner community plugin: it touches none of
 * Outliner's state and uses only core CM6 folding, so it behaves the
 * same whether Outliner is enabled or not. It does require Obsidian's
 * core fold settings to be on (Settings → Editor → "Fold indent" for
 * lists, "Fold heading" for headings) — see the README.
 *
 * Desktop only, matching the sister plugin's target.
 */

import { MarkdownView, Plugin } from "obsidian";
import { foldEffect, unfoldEffect, foldedRanges, foldable } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import type { StateEffect } from "@codemirror/state";

/** Highest outline level the fold commands expose. */
const MAX_LEVEL = 6;

/** Default editor tab width when the vault config does not report one. */
const DEFAULT_TAB_WIDTH = 4;

/** A structural line of the outline: a heading or a list item. */
interface OutlineNode {
	/** 1-based document line number (matches CodeMirror's `doc.line(n)`). */
	line: number;
	/** Outline depth — `#` count for headings, indent level + 1 for lists. */
	depth: number;
}

/** A document line range to collapse, expressed in CodeMirror positions. */
interface FoldRange {
	from: number;
	to: number;
}

/**
 * Compute a line's outline depth, or 0 when the line is not a structural
 * node (blank line, paragraph text, table row, etc.).
 *
 *   - A heading (`#`..`######` followed by a space) has depth equal to
 *     the number of leading `#`.
 *   - A list item (`-`, `*`, `+`, or `1.` / `1)` followed by a space) has
 *     depth equal to its indentation level plus one, so a non-indented
 *     bullet is depth 1, a once-indented bullet is depth 2, and so on.
 *
 * Indentation is measured in tab-width columns: a tab advances to the
 * next multiple of `tabWidth`, a space advances one column, and the level
 * is the column count divided by `tabWidth`. Pure-tab indentation (the
 * owner's convention) yields exact integer levels regardless of the
 * configured tab width.
 */
function outlineDepth(text: string, tabWidth: number): number {
	const heading = /^(#{1,6})\s/.exec(text);
	if (heading) return heading[1].length;

	const list = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])\s/.exec(text);
	if (list) {
		const indent = list[1];
		let columns = 0;
		for (const ch of indent) {
			if (ch === "\t") columns += tabWidth - (columns % tabWidth);
			else columns += 1;
		}
		return Math.floor(columns / tabWidth) + 1;
	}

	return 0;
}

/**
 * Flag each line as inside or outside a fenced code block. A bare fence
 * delimiter line (``` or ~~~) is itself flagged, so a fold whose header
 * sits on a code block's opening fence is recognized as a code-block fold.
 * Nesting is not modeled — a fence of the same character closes the block —
 * which matches the simple cases this plugin meets.
 *
 * A fence may open as the content of a list item (`- ```js`), which
 * CommonMark allows. Such a line stays unflagged: the bullet is a real
 * outline node, and only the code it introduces is excluded. A closing
 * fence must be a delimiter alone on its line (per CommonMark, no info
 * string), so a fence-opening line inside a code block never closes it.
 */
function fencedLineFlags(lines: string[]): boolean[] {
	const flags = new Array<boolean>(lines.length).fill(false);
	let inFence = false;
	let fenceChar = "";

	for (let i = 0; i < lines.length; i++) {
		if (inFence) {
			flags[i] = true;
			const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
			if (close && close[1][0] === fenceChar) {
				inFence = false;
				fenceChar = "";
			}
			continue;
		}

		const open = /^[ \t]*((?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/.exec(
			lines[i],
		);
		if (open) {
			flags[i] = !open[1]; // a list-item fence keeps its line as a node
			inFence = true;
			fenceChar = open[2][0];
		}
	}

	return flags;
}

/**
 * Parse the whole note into its ordered list of structural outline nodes
 * (FR-3). Lines inside fenced code blocks are skipped so a `#` comment or a
 * `- ` line inside code is never read as outline structure.
 */
function parseOutlineNodes(lines: string[], tabWidth: number): OutlineNode[] {
	const fenced = fencedLineFlags(lines);
	const nodes: OutlineNode[] = [];

	for (let i = 0; i < lines.length; i++) {
		if (fenced[i]) continue;
		const depth = outlineDepth(lines[i], tabWidth);
		if (depth > 0) nodes.push({ line: i + 1, depth });
	}

	return nodes;
}

/**
 * Parse a selection's lines into structural nodes by leading indentation
 * (FR-7). Every non-blank, non-code line is a node. Fenced code blocks are
 * skipped: Obsidian does not render folds inside a code block, and skipping
 * them also keeps a code block caught inside a wider selection from skewing
 * the indentation ranking of the real outline around it. `fenced` is aligned
 * to `lines` and carries the whole-document fence state, so a fence opened
 * above the selection is still respected.
 *
 * Depth is the rank of a line's indentation among the distinct indentation
 * widths present: the shallowest indentation in the selection is depth 1, the
 * next-wider is depth 2, and so on. Ranking — rather than dividing the column
 * count by the tab width — makes any consistent indent unit (two spaces, four
 * spaces, a tab) fold cleanly, and keeps depth relative to the selection.
 *
 * `startLine` is the 1-based document line number of `lines[0]`, so returned
 * node line numbers are absolute document lines.
 */
function parseIndentNodes(
	lines: string[],
	startLine: number,
	tabWidth: number,
	fenced: boolean[],
): OutlineNode[] {
	const measured: Array<{ line: number; columns: number }> = [];

	for (let i = 0; i < lines.length; i++) {
		if (fenced[i]) continue; // code-block lines are not foldable here
		const text = lines[i];
		if (text.trim() === "") continue; // blank lines are not nodes

		let columns = 0;
		for (const ch of text) {
			if (ch === "\t") columns += tabWidth - (columns % tabWidth);
			else if (ch === " ") columns += 1;
			else break; // first non-whitespace ends the indentation
		}
		measured.push({ line: startLine + i, columns });
	}

	const widths = [...new Set(measured.map((m) => m.columns))].sort(
		(a, b) => a - b,
	);
	const rank = new Map<number, number>();
	widths.forEach((w, index) => rank.set(w, index + 1));

	return measured.map((m) => ({ line: m.line, depth: rank.get(m.columns)! }));
}

/**
 * Decide which nodes to fold so that outline levels 1..`level` stay
 * visible and everything deeper collapses. Returns each fold target as
 * its header line and the last line of its block (1-based).
 *
 * A node X is folded when it is not already inside a chosen fold, it has
 * a child (the next structural node is deeper), and that child's depth is
 * greater than `level` — i.e. X is the shallowest node on its branch
 * whose descendants cross past the requested level. Folding X hides every
 * descendant while leaving X's own line (depth ≤ level) visible.
 *
 * Testing only the immediately-following node's depth is sufficient: in a
 * well-formed outline the next structural line is either X's first child
 * (deeper) or a sibling/ancestor (same-or-shallower). When levels are
 * skipped (a depth-1 node with a direct depth-3 child and no depth-2),
 * the rule folds the depth-1 node, which correctly hides the deeper
 * content because nothing exists at the skipped level to keep visible.
 */
function selectFoldTargets(
	nodes: OutlineNode[],
	totalLines: number,
	level: number,
): Array<{ headerLine: number; endLine: number }> {
	const targets: Array<{ headerLine: number; endLine: number }> = [];
	let coveredLine = 0;

	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i];
		if (node.line <= coveredLine) continue; // inside an already-chosen fold

		const child = nodes[i + 1];
		if (!child || child.depth <= node.depth) continue; // no descendants
		if (child.depth <= level) continue; // descendants still within visible range

		// Block end: the line before the next node at the same depth or
		// shallower, or the last line of the document.
		let endLine = totalLines;
		for (let j = i + 1; j < nodes.length; j++) {
			if (nodes[j].depth <= node.depth) {
				endLine = nodes[j].line - 1;
				break;
			}
		}

		if (endLine > node.line) {
			targets.push({ headerLine: node.line, endLine });
			coveredLine = endLine;
		}
	}

	return targets;
}

export default class OutlineLevelFoldPlugin extends Plugin {
	/** Status-bar element showing the deepest currently-visible level. */
	private statusBarEl: HTMLElement | null = null;

	async onload() {
		for (let level = 1; level <= MAX_LEVEL; level++) {
			this.addCommand({
				id: `fold-to-level-${level}`,
				name: `Fold to level ${level}`,
				editorCallback: () => this.foldToLevel(level),
			});
		}

		this.addCommand({
			id: "unfold-all",
			name: "Unfold all (show every level)",
			editorCallback: () => this.unfoldEverything(),
		});

		// Status-bar level indicator. Recompute from the live fold state
		// whenever folds change (the editor update carries a fold/unfold
		// effect, whether this plugin dispatched it or the user folded via
		// the gutter) and whenever the active note, the open file, or the
		// editor's view mode changes.
		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.setAttribute(
			"aria-label",
			"Deepest outline level currently visible",
		);

		this.registerEditorExtension(
			EditorView.updateListener.of((update) => {
				const foldsChanged = update.transactions.some((tr) =>
					tr.effects.some((e) => e.is(foldEffect) || e.is(unfoldEffect)),
				);
				if (foldsChanged) this.updateStatusBar();
			}),
		);

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => this.updateStatusBar()),
		);
		this.registerEvent(
			this.app.workspace.on("layout-change", () => this.updateStatusBar()),
		);
		this.registerEvent(
			this.app.workspace.on("file-open", () => this.updateStatusBar()),
		);

		this.app.workspace.onLayoutReady(() => this.updateStatusBar());
	}

	/**
	 * Resolve the active note's CodeMirror EditorView, or null when there
	 * is no Markdown editor to act on (FR-4 / FR-5): no active Markdown
	 * view, the view is in reading mode (`getMode() !== "source"`), or the
	 * editor does not expose a CM6 view.
	 */
	private getEditorView(): EditorView | null {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view) return null;
		if (view.getMode() !== "source") return null; // edit / live-preview only
		const cm = (view.editor as unknown as { cm?: EditorView }).cm;
		return cm ?? null;
	}

	/** Editor tab width from the vault config, falling back to a default. */
	private getTabWidth(): number {
		const raw = (this.app.vault as unknown as {
			getConfig?: (key: string) => unknown;
		}).getConfig?.("tabSize");
		return typeof raw === "number" && raw > 0 ? raw : DEFAULT_TAB_WIDTH;
	}

	/**
	 * The 1-based line range the current selection covers, or null when the
	 * selection is empty. Switches every command between whole-note and
	 * selection-scoped behavior (FR-6).
	 */
	private selectionScope(
		view: EditorView,
	): { fromLine: number; toLine: number } | null {
		const sel = view.state.selection.main;
		if (sel.empty) return null;
		const fromLine = view.state.doc.lineAt(sel.from).number;
		const toLine = view.state.doc.lineAt(sel.to).number;
		return { fromLine, toLine };
	}

	/**
	 * Fold so outline levels 1..`level` stay visible and everything deeper
	 * collapses. With a selection, acts only on the selected lines using
	 * indentation depth (FR-6, FR-7); otherwise acts on the whole note using
	 * list-and-heading depth. Releases only the folds it owns (FR-8). No-op,
	 * never throws, when there is nothing to act on (FR-5).
	 */
	private foldToLevel(level: number): void {
		try {
			const view = this.getEditorView();
			if (!view) return;

			const state = view.state;
			const lineCount = state.doc.lines;
			const lines: string[] = [];
			for (let i = 1; i <= lineCount; i++) lines.push(state.doc.line(i).text);

			const tabWidth = this.getTabWidth();
			const fenced = fencedLineFlags(lines);
			const scope = this.selectionScope(view);

			let nodes: OutlineNode[];
			let boundLine: number;
			let useNativeRanges: boolean;
			let shouldUnfold: (from: number) => boolean;

			if (scope) {
				const slice = lines.slice(scope.fromLine - 1, scope.toLine);
				const sliceFenced = fenced.slice(scope.fromLine - 1, scope.toLine);
				nodes = parseIndentNodes(slice, scope.fromLine, tabWidth, sliceFenced);
				boundLine = scope.toLine;
				useNativeRanges = false; // structural ranges stay inside the selection
				shouldUnfold = (from) => {
					const lineNo = state.doc.lineAt(from).number;
					return lineNo >= scope.fromLine && lineNo <= scope.toLine;
				};
			} else {
				nodes = parseOutlineNodes(lines, tabWidth);
				boundLine = lineCount;
				useNativeRanges = true; // match gutter folds where the note allows
				shouldUnfold = (from) => !fenced[state.doc.lineAt(from).number - 1];
			}

			const targets = selectFoldTargets(nodes, boundLine, level);

			const folds: FoldRange[] = [];
			for (const target of targets) {
				const range = this.foldRangeFor(
					view,
					target.headerLine,
					target.endLine,
					useNativeRanges,
				);
				if (range) folds.push(range);
			}

			this.applyFolds(view, folds, shouldUnfold);
		} catch {
			// Degrade gracefully — never surface a fold error to the user.
		}
	}

	/**
	 * Expand the outline (FR-2). With a selection, unfolds only within it;
	 * otherwise unfolds the note's outline folds while leaving hand-folded
	 * code blocks intact (FR-8). No-op when nothing in scope is folded.
	 */
	private unfoldEverything(): void {
		try {
			const view = this.getEditorView();
			if (!view) return;

			const state = view.state;
			const scope = this.selectionScope(view);

			let shouldUnfold: (from: number) => boolean;
			if (scope) {
				shouldUnfold = (from) => {
					const lineNo = state.doc.lineAt(from).number;
					return lineNo >= scope.fromLine && lineNo <= scope.toLine;
				};
			} else {
				const lineCount = state.doc.lines;
				const lines: string[] = [];
				for (let i = 1; i <= lineCount; i++) lines.push(state.doc.line(i).text);
				const fenced = fencedLineFlags(lines);
				shouldUnfold = (from) => !fenced[state.doc.lineAt(from).number - 1];
			}

			this.applyFolds(view, [], shouldUnfold);
		} catch {
			// Degrade gracefully.
		}
	}

	/**
	 * Resolve the CodeMirror fold range for a node. When `useNative` is set,
	 * prefers Obsidian's own fold service (`foldable`) so the collapse matches
	 * a gutter-triangle fold exactly; otherwise — and whenever the service
	 * returns nothing — falls back to a structural range from the end of the
	 * header line to the end of the node's block. Selection-scoped folds pass
	 * `useNative` false so a range never spills past the selection.
	 */
	private foldRangeFor(
		view: EditorView,
		headerLine: number,
		endLine: number,
		useNative: boolean,
	): FoldRange | null {
		const state = view.state;
		const header = state.doc.line(headerLine);

		if (useNative) {
			const native = foldable(state, header.from, header.to);
			if (native && native.to > native.from) return native;
		}

		const end = state.doc.line(endLine);
		return end.to > header.to ? { from: header.to, to: end.to } : null;
	}

	/**
	 * Apply `folds` in a single transaction: first release every currently
	 * folded range for which `shouldUnfold` returns true — the plugin's own
	 * in-scope folds — then fold each requested range. Ranges the predicate
	 * rejects are left untouched (FR-8). An empty `folds` array simply unfolds
	 * the in-scope ranges.
	 */
	private applyFolds(
		view: EditorView,
		folds: FoldRange[],
		shouldUnfold: (from: number, to: number) => boolean,
	): void {
		const effects: StateEffect<{ from: number; to: number }>[] = [];

		const docLength = view.state.doc.length;
		foldedRanges(view.state).between(0, docLength, (from, to) => {
			if (shouldUnfold(from, to)) effects.push(unfoldEffect.of({ from, to }));
		});

		for (const range of folds) effects.push(foldEffect.of(range));

		if (effects.length > 0) view.dispatch({ effects });
	}

	/**
	 * Recompute and render the status-bar indicator from the active
	 * editor's live fold state. Shows "Outline: L{n}" when folded (n the
	 * deepest level still visible) and "Outline: All" when fully expanded.
	 * Clears only when the note has no outline structure or there is no
	 * active Markdown editor (e.g. reading mode).
	 */
	private updateStatusBar(): void {
		if (!this.statusBarEl) return;
		try {
			const view = this.getEditorView();
			if (!view) {
				this.statusBarEl.setText("");
				return;
			}
			const summary = this.outlineFoldState(view);
			if (summary === null) {
				this.statusBarEl.setText(""); // no outline structure to report
				return;
			}
			if (!summary.folded) {
				this.statusBarEl.setText("Outline: All");
			} else if (summary.mixed) {
				this.statusBarEl.setText("Outline: Mixed");
			} else {
				this.statusBarEl.setText(`Outline: L${summary.deepest}`);
			}
		} catch {
			this.statusBarEl.setText("");
		}
	}

	/**
	 * Summarize the active editor's fold state: whether anything is folded,
	 * whether the fold is uneven (Mixed), and the deepest outline level still
	 * visible. Returns null when the note has no outline structure. A node
	 * counts as hidden when its line start falls inside a folded range.
	 */
	private outlineFoldState(
		view: EditorView,
	): { folded: boolean; mixed: boolean; deepest: number } | null {
		const editorState = view.state;
		const lineCount = editorState.doc.lines;
		const lines: string[] = [];
		for (let i = 1; i <= lineCount; i++) lines.push(editorState.doc.line(i).text);

		const nodes = parseOutlineNodes(lines, this.getTabWidth());
		if (nodes.length === 0) return null;

		const ranges: Array<{ from: number; to: number }> = [];
		foldedRanges(editorState).between(0, editorState.doc.length, (from, to) => {
			ranges.push({ from, to });
		});

		const hidden = nodes.map((node) => {
			const lineFrom = editorState.doc.line(node.line).from;
			return ranges.some((r) => lineFrom > r.from && lineFrom <= r.to);
		});

		let deepest = 0;
		nodes.forEach((node, i) => {
			if (!hidden[i]) deepest = Math.max(deepest, node.depth);
		});

		// The fold is "uniform" — equivalent to a whole-note fold to `deepest`
		// — only when every hidden node sits deeper than the deepest visible
		// one. A scoped or uneven fold hides a node at or above that depth and
		// reads as Mixed.
		const uniform = nodes.every((node, i) => !hidden[i] || node.depth > deepest);
		const folded = ranges.length > 0;
		return { folded, mixed: folded && !uniform, deepest };
	}
}
