/**
 * Outline Level Fold — Obsidian plugin v0.2.5.
 *
 * Registers hotkey-bindable commands to fold and unfold the active
 * note's outline to a chosen depth:
 *
 *   - "Fold to level 1" … "Fold to level 6" — fold the note so that
 *     outline levels 1..N stay visible and everything deeper collapses.
 *   - "Unfold all (show every level)" — expand the entire outline.
 *
 * A status-bar item shows the current outline fold depth — "Outline: L2"
 * when folded to a level (the deepest level still visible), or "Outline:
 * All" when fully expanded — computed live from the editor's fold state,
 * so it tracks manual gutter folds too. It clears only when the note has
 * no outline structure or no Markdown editor is active.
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
 * Parse a note (as an array of line strings) into its ordered list of
 * structural outline nodes. Lines inside fenced code blocks (``` or ~~~)
 * are skipped so a `#` comment or a `- ` line inside code is never read
 * as outline structure.
 */
function parseOutlineNodes(lines: string[], tabWidth: number): OutlineNode[] {
	const nodes: OutlineNode[] = [];
	let inFence = false;
	let fenceChar = "";

	for (let i = 0; i < lines.length; i++) {
		const text = lines[i];
		const fence = /^\s*(`{3,}|~{3,})/.exec(text);
		if (fence) {
			const ch = fence[1][0];
			if (!inFence) {
				inFence = true;
				fenceChar = ch;
			} else if (ch === fenceChar) {
				inFence = false;
				fenceChar = "";
			}
			continue;
		}
		if (inFence) continue;

		const depth = outlineDepth(text, tabWidth);
		if (depth > 0) nodes.push({ line: i + 1, depth });
	}

	return nodes;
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
	 * Fold the active note so outline levels 1..`level` stay visible and
	 * everything deeper collapses. No-op (never throws) when there is
	 * nothing to act on or no foldable structure (FR-5).
	 */
	private foldToLevel(level: number): void {
		try {
			const view = this.getEditorView();
			if (!view) return;

			const state = view.state;
			const lineCount = state.doc.lines;
			const lines: string[] = [];
			for (let i = 1; i <= lineCount; i++) lines.push(state.doc.line(i).text);

			const nodes = parseOutlineNodes(lines, this.getTabWidth());
			const targets = selectFoldTargets(nodes, lineCount, level);

			const folds: FoldRange[] = [];
			for (const target of targets) {
				const range = this.foldRangeFor(view, target.headerLine, target.endLine);
				if (range) folds.push(range);
			}

			this.applyFolds(view, folds);
		} catch {
			// Degrade gracefully — never surface a fold error to the user.
		}
	}

	/** Expand the entire outline (FR-2). No-op when nothing is folded. */
	private unfoldEverything(): void {
		try {
			const view = this.getEditorView();
			if (!view) return;
			this.applyFolds(view, []);
		} catch {
			// Degrade gracefully.
		}
	}

	/**
	 * Resolve the CodeMirror fold range for a node. Prefers Obsidian's own
	 * fold service (`foldable`) so the collapse matches a gutter-triangle
	 * fold exactly; falls back to a structural range from the end of the
	 * header line to the end of the node's block when the service returns
	 * nothing (e.g. the relevant core fold setting is off).
	 */
	private foldRangeFor(
		view: EditorView,
		headerLine: number,
		endLine: number,
	): FoldRange | null {
		const state = view.state;
		const header = state.doc.line(headerLine);

		const native = foldable(state, header.from, header.to);
		if (native && native.to > native.from) return native;

		const end = state.doc.line(endLine);
		return end.to > header.to ? { from: header.to, to: end.to } : null;
	}

	/**
	 * Replace the editor's current fold state with `folds`: unfold every
	 * currently-folded range, then fold each requested range, in a single
	 * transaction. Passing an empty `folds` array simply unfolds all.
	 */
	private applyFolds(view: EditorView, folds: FoldRange[]): void {
		const effects: StateEffect<{ from: number; to: number }>[] = [];

		const docLength = view.state.doc.length;
		foldedRanges(view.state).between(0, docLength, (from, to) => {
			effects.push(unfoldEffect.of({ from, to }));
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
			this.statusBarEl.setText(
				summary.folded ? `Outline: L${summary.deepest}` : "Outline: All",
			);
		} catch {
			this.statusBarEl.setText("");
		}
	}

	/**
	 * Summarize the active editor's fold state: whether anything is folded
	 * and the deepest outline level still visible. Returns null when the
	 * note has no outline structure. A node counts as hidden when its line
	 * start falls inside a folded range.
	 */
	private outlineFoldState(
		view: EditorView,
	): { folded: boolean; deepest: number } | null {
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

		let deepest = 0;
		for (const node of nodes) {
			const lineFrom = editorState.doc.line(node.line).from;
			const hidden = ranges.some((r) => lineFrom > r.from && lineFrom <= r.to);
			if (!hidden) deepest = Math.max(deepest, node.depth);
		}
		return { folded: ranges.length > 0, deepest };
	}
}
