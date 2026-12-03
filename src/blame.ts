/** biome-ignore-all lint/suspicious/noAssignInExpressions: makes regex cleaner */

import { format, formatDistanceToNowStrict } from "date-fns";
import { throttle } from "lodash";
import {
	commands,
	type DecorationOptions,
	type Disposable,
	type ExtensionContext,
	MarkdownString,
	ProgressLocation,
	Range,
	type TextEditor,
	type TextEditorDecorationType,
	ThemeColor,
	window,
	workspace,
} from "vscode";
import type { OpenCommitDiffArgs } from "./commands";
import type { Commit, Repository } from "./external/git";
import type { Git } from "./git";
import { truncateAndPad } from "./util";

const UNCOMMITTED = "0000000000000000000000000000000000000000";

// Blame information for a line of text in a file
type LineBlame = {
	hash: string;
	author: string;
	timestamp: number;
	summary: string;
	filename: string;
	previous?: { hash: string; filename: string };
};

// Blame information for a number of contiguous lines
type BlameRange = {
	blame: LineBlame | undefined;
	lines: number;
};

// Output of a git blame operation
type BlameResult = {
	version: number;
	batches: BlameRange[];
	commits: Map<string, Commit>;
};

// Objects related to generation and state of a file blame
type BlameState = {
	result: BlameResult | undefined;
	abort: AbortController | undefined;
	wordWrapDisabled: boolean;
};

export class BlameProvider implements Disposable {
	disposables: Disposable[] = [];
	context: ExtensionContext;
	git: Git;
	decorationType: TextEditorDecorationType;
	highlightType: TextEditorDecorationType;
	blames = new Map<string, BlameState>();

	constructor(context: ExtensionContext, git: Git) {
		this.context = context;
		this.git = git;
		this.decorationType = window.createTextEditorDecorationType({
			before: {
				color: new ThemeColor("editorCodeLens.foreground"),
				fontWeight: "normal",
				fontStyle: "normal",
				margin: "0 4px 0 0",
			},
		});
		this.highlightType = window.createTextEditorDecorationType({
			isWholeLine: true,
			backgroundColor: new ThemeColor("editor.wordHighlightBackground"),
		});
		this.disposables.push(
			this.decorationType,
			this.highlightType,
			window.onDidChangeVisibleTextEditors(() => {
				this.refreshVisibleEditors();
			}),
			window.onDidChangeTextEditorSelection((event) => {
				this.updateHighlight(event.textEditor);
			}),
			workspace.onDidChangeTextDocument(
				throttle((event) => {
					const editor = window.visibleTextEditors.find(
						(e) => e.document.uri.toString() === event.document.uri.toString(),
					);
					if (editor) {
						this.refresh(editor);
					}
				}, 100),
			),
			workspace.onDidCloseTextDocument((doc) => {
				this.blames.get(doc.uri.toString())?.abort?.abort();
				this.blames.delete(doc.uri.toString());
			}),
			git.api.onDidOpenRepository(() => {
				this.refreshVisibleEditors();
			}),
			git.api.onDidCloseRepository(() => {
				this.refreshVisibleEditors();
			}),
		);
		this.refreshVisibleEditors();
	}

	async refreshVisibleEditors() {
		for (const editor of window.visibleTextEditors) {
			await this.refresh(editor);
		}
	}

	async refresh(editor: TextEditor) {
		window.withProgress(
			{
				location: ProgressLocation.Window,
				title: "Generating file blame",
			},
			async (progress, cancel) => {
				const doc = editor.document;
				const repo = this.git.api.getRepository(doc.uri);
				const key = doc.uri.toString();
				const reset = () => {
					editor.setDecorations(this.decorationType, []);
					editor.setDecorations(this.highlightType, []);
				};
				const state = this.blames.get(key);
				if (!["file", "git"].includes(doc.uri.scheme) || !state || !repo) {
					return reset();
				}
				// Interrupt any blame still running for this document
				state.abort?.abort();
				const controller = new AbortController();
				state.abort = controller;
				cancel.onCancellationRequested(() => controller.abort());

				const editorChanged = (version: number) => {
					return (
						window.activeTextEditor !== editor ||
						doc.version !== version ||
						this.blames.get(key) !== state
					);
				};
				const render = ({ batches, commits }: BlameResult) => {
					editor.setDecorations(this.decorationType, [
						...buildGutterDecorations(editor, batches),
						...buildHoverDecorations(editor, batches, commits, repo),
					]);
					editor.setDecorations(
						this.highlightType,
						buildHighlightDecorations(editor, batches),
					);
				};
				try {
					// Calculate blame
					let result: BlameResult;
					if (state.result?.version === doc.version) {
						result = state.result;
					} else {
						const file = doc.uri.fsPath;
						// Capture version before running blame
						const version = doc.version;
						const text = doc.getText();
						// Get ref from git uri, index ("" or "~") and merge stage refs
						// ("~1" to "~3") aren't commits so we blame them like regular files
						let ref: string | undefined;
						if (doc.uri.scheme === "git") {
							const query = JSON.parse(doc.uri.query) as { ref?: string };
							if (query.ref && !query.ref.startsWith("~")) {
								ref = query.ref;
							}
						}
						const root = repo.rootUri.fsPath;
						const stream = this.git.runBlame(
							root,
							file,
							text,
							ref,
							controller.signal,
						);
						let percent = 0;
						result = await parseBlame(
							stream,
							text,
							repo,
							version,
							(partial, done) => {
								const next = Math.floor((done / doc.lineCount) * 100);
								if (next > percent) {
									percent = next;
									progress.report({ message: `${percent}%` });
								}
								// Render decorations as blame streams in
								if (!editorChanged(version)) {
									render(partial);
								}
							},
						);
						// Ensure setting hasn't changed and blame wasn't interrupted
						if (this.blames.get(key) !== state || controller.signal.aborted) {
							return;
						}
						state.result = result;
					}

					if (editorChanged(result.version)) {
						return;
					}
					render(result);
				} catch {
					// Leave decorations to whatever interrupted the blame
					if (!controller.signal.aborted) {
						reset();
					}
				}
			},
		);
	}

	updateHighlight(editor: TextEditor) {
		const doc = editor.document;
		const result = this.blames.get(doc.uri.toString())?.result;
		if (!result || result.version !== doc.version) {
			editor.setDecorations(this.highlightType, []);
			return;
		}
		const highlights = buildHighlightDecorations(editor, result.batches);
		editor.setDecorations(this.highlightType, highlights);
	}

	toggleEditor(editor: TextEditor) {
		const key = editor.document.uri.toString();
		const state = this.blames.get(key);
		if (state) {
			state.abort?.abort();
			this.blames.delete(key);
			editor.setDecorations(this.decorationType, []);
			editor.setDecorations(this.highlightType, []);
			// Restore word wrap state
			if (state.wordWrapDisabled) {
				commands.executeCommand("editor.action.toggleWordWrap");
			}
		} else {
			const wordWrapDisabled =
				workspace
					.getConfiguration("editor", editor.document)
					.get("wordWrap") !== "off";
			this.blames.set(key, {
				result: undefined,
				abort: undefined,
				wordWrapDisabled,
			});
			this.refresh(editor);
			if (wordWrapDisabled) {
				// Disable word wrap when file blame is enabled
				commands.executeCommand("editor.action.toggleWordWrap");
			}
		}
	}

	dispose() {
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
	}
}

function buildGutterDecorations(
	editor: TextEditor,
	batches: BlameRange[],
): DecorationOptions[] {
	const decorations: DecorationOptions[] = [];
	let longestAuthor = 0;
	let longestSummary = 0;
	for (const { blame } of batches) {
		longestAuthor = Math.max(blame?.author.length ?? 0, longestAuthor);
		longestSummary = Math.max(blame?.summary.length ?? 0, longestSummary);
	}
	const authorCut = Math.min(longestAuthor, 16);
	const summaryCut = Math.min(longestSummary, 40);
	// Use the widest annotation until a commit has been blamed
	const loading = "Loading...".padEnd(
		longestAuthor ? authorCut + summaryCut + 6 : 62,
		"\xa0",
	);

	const entries = batches.map(({ blame, lines }) => ({
		annotation: blame
			? formatAnnotation(blame, authorCut, summaryCut)
			: loading,
		lines,
	}));
	// Pad lines git doesn't blame, like the empty line after a trailing newline
	const blamed = batches.reduce((sum, { lines }) => sum + lines, 0);
	entries.push({
		annotation: "\xa0".repeat(entries.at(-1)?.annotation.length ?? 0),
		lines: editor.document.lineCount - blamed,
	});

	let start = 0;
	for (const { annotation, lines } of entries) {
		// Set annotation on each line in range
		for (let i = start; i < start + lines; i++) {
			// Only the first line renders annotation text
			const contentText =
				i === start ? annotation : "\xa0".repeat(annotation.length);
			const borderWidth = i === start + lines - 1 ? "0 0 1px 0" : "0 0 0 0";
			decorations.push({
				range: editor.document.lineAt(i).range,
				renderOptions: {
					before: {
						contentText,
						backgroundColor: "#fff1",
						height: "100%",
						// Inject styles via textDecoration
						textDecoration: `none;border-color:#0000;border-style:solid;border-width:${borderWidth}`,
					},
				},
			});
		}
		start += lines;
	}
	return decorations;
}

function buildHighlightDecorations(editor: TextEditor, batches: BlameRange[]) {
	const cursorLines = new Set(editor.selections.map((s) => s.active.line));
	const hashes = new Set<string>();
	let start = 0;
	for (const { blame, lines } of batches) {
		for (const line of cursorLines) {
			if (blame && line >= start && line < start + lines) {
				hashes.add(blame.hash);
			}
		}
		start += lines;
	}
	const ranges: Range[] = [];
	start = 0;
	for (const { blame, lines } of batches) {
		if (blame && hashes.has(blame.hash)) {
			ranges.push(
				new Range(
					editor.document.lineAt(start).range.start,
					editor.document.lineAt(start + lines - 1).range.end,
				),
			);
		}
		start += lines;
	}
	return ranges;
}

function buildHoverDecorations(
	editor: TextEditor,
	batches: BlameRange[],
	commits: Map<string, Commit>,
	repo: Repository,
): DecorationOptions[] {
	const githubUrl = getGithubUrl(repo);
	const decorations: DecorationOptions[] = [];
	let start = 0;
	for (const { blame, lines } of batches) {
		const commit = blame && commits.get(blame.hash);
		// Skip lines still being blamed or whose commit is still being fetched
		if (!blame || (!commit && blame.hash !== UNCOMMITTED)) {
			start += lines;
			continue;
		}
		const hoverMessage = formatHover(
			blame,
			commit,
			repo.rootUri.fsPath,
			githubUrl,
		);
		// Attach to start of line (the gutter annotation)
		for (let i = start; i < start + lines; i++) {
			decorations.push({
				range: editor.document.validateRange(new Range(i, 0, i, 0)),
				hoverMessage,
			});
		}
		start += lines;
	}
	return decorations;
}

// Given a repository, find the github url from remote origin
function getGithubUrl(repo: Repository): string | undefined {
	const origin = repo.state.remotes.find((remote) => remote.name === "origin");
	const url = origin?.fetchUrl ?? origin?.pushUrl;
	const match = url?.match(
		/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/,
	);
	return match ? `https://github.com/${match[1]}` : undefined;
}

async function parseBlame(
	output: AsyncIterable<string>,
	docText: string,
	repo: Repository,
	version: number,
	onUpdate: (partial: BlameResult, done: number) => void,
): Promise<BlameResult> {
	const reset: LineBlame = {
		hash: "",
		author: "",
		timestamp: 0,
		summary: "",
		filename: "",
	};
	// Commit headers are only emitted the first time a commit is seen
	const headers = new Map<string, LineBlame>();
	// Fetch commit info in parallel with the blame
	const commits = new Map<string, Commit>();
	const fetches: Promise<void>[] = [];
	// Git doesn't blame the empty line after a trailing newline
	const lines = new Array<LineBlame | undefined>(
		docText.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 0,
	);
	let commit: LineBlame | undefined;
	let previous: LineBlame["previous"];
	let start = 0;
	let count = 0;
	let done = 0;
	const gatherResult = (): BlameResult => {
		const batches: BlameRange[] = [];
		for (const blame of lines) {
			const prev = batches.at(-1);
			if (prev && prev.blame?.hash === blame?.hash) {
				prev.lines++;
			} else {
				batches.push({ blame, lines: 1 });
			}
		}
		return { version, batches, commits };
	};
	const update = throttle(() => onUpdate(gatherResult(), done), 100, {
		leading: false,
	});
	try {
		for await (const line of output) {
			let match: RegExpMatchArray | null;
			if ((match = line.match(/^([0-9a-f]{40}) \d+ (\d+) (\d+)$/))) {
				const hash = match[1] ?? "";
				commit = headers.get(hash);
				if (!commit) {
					commit = { ...reset, hash };
					headers.set(hash, commit);
					if (hash !== UNCOMMITTED) {
						// Begin fetching commit in parallel
						const promise = repo.getCommit(hash).then((c) => {
							commits.set(hash, c);
							update();
						});
						// Avoid unhandled rejections, errors surface when awaited
						promise.catch(() => {});
						fetches.push(promise);
					}
				}
				start = Number.parseInt(match[2] ?? "1", 10) - 1;
				count = Number.parseInt(match[3] ?? "0", 10);
				previous = undefined;
			} else if (!commit) {
				window.showErrorMessage("Missing SHA for blame entry");
				throw new Error("Missing SHA for blame entry");
			} else if ((match = line.match(/^author (.+)$/))) {
				commit.author = match[1] ?? "???";
			} else if ((match = line.match(/^author-time (.+)$/))) {
				commit.timestamp = Number.parseInt(match[1] ?? "0", 10);
			} else if ((match = line.match(/^summary (.+)$/))) {
				commit.summary = match[1] ?? "???";
			} else if ((match = line.match(/^previous ([0-9a-f]{40}) (.+)$/))) {
				previous = { hash: match[1] ?? "", filename: match[2] ?? "" };
			} else if ((match = line.match(/^filename (.+)$/))) {
				// Filename terminates an entry
				const blame =
					commit.hash === UNCOMMITTED
						? { ...reset, hash: UNCOMMITTED }
						: {
								...commit,
								filename: match[1] ?? "",
								...(previous && { previous }),
							};
				lines.length = Math.max(lines.length, start + count);
				lines.fill(blame, start, start + count);
				done += count;
				update();
			}
		}
		await Promise.all(fetches);
	} catch (err) {
		// If file doesn't exist at ref, entire file is uncommitted
		if (
			err instanceof Error &&
			err.message.match(/fatal: no such path .+ in .+/)
		) {
			lines.fill({ ...reset, hash: UNCOMMITTED });
			return gatherResult();
		}
		throw err;
	} finally {
		update.cancel();
	}
	return gatherResult();
}

function formatAnnotation(
	info: LineBlame,
	authorCut: number,
	summaryCut: number,
): string {
	function shortRelativeDate(timestamp: number): string {
		const secs = Math.floor(Date.now() / 1000 - timestamp);
		if (secs < 60) {
			return "now";
		}
		const units = new Map([
			["y", 365 * 24 * 60 * 60],
			["mo", 30 * 24 * 60 * 60],
			["d", 24 * 60 * 60],
			["h", 60 * 60],
			["m", 60],
		]);
		for (const [label, cutoff] of units) {
			const value = Math.floor(secs / cutoff);
			if (value >= 1) {
				return `${value}${label}`;
			}
		}
		return "????";
	}
	const nbsp = "\xa0";
	const dateCut = 4;
	if (info.hash === UNCOMMITTED) {
		const author = "You".padEnd(authorCut, nbsp);
		const summary = "Uncommited changes".padEnd(summaryCut + dateCut + 1, nbsp);
		return `${author}${nbsp}${summary}`;
	}
	const author = truncateAndPad(info.author, authorCut, nbsp);
	const date = truncateAndPad(shortRelativeDate(info.timestamp), dateCut, nbsp);
	const summary = truncateAndPad(info.summary, summaryCut, nbsp);
	return `${author}${nbsp}${summary}${nbsp}${date}`;
}

function formatHover(
	blame: LineBlame,
	commit: Commit | undefined,
	repoRoot: string,
	githubUrl: string | undefined,
): MarkdownString {
	const { timestamp, hash, filename, previous, author } = blame;
	const md = new MarkdownString();
	md.supportHtml = true;
	md.supportThemeIcons = true;
	md.isTrusted = {
		enabledCommands: [
			"thesilican.gitUtils.openCommitDiff",
			"thesilican.gitUtils.copyToClipboard",
		],
	};
	if (!commit) {
		const dateText = format(new Date(), "MMM d, yyyy h:mm a");
		md.appendMarkdown(`**You** just now (${dateText})\n\n`);
		md.appendText("Uncommitted changes");
		return md;
	}
	const blameDate = new Date(timestamp * 1000);
	const ago = formatDistanceToNowStrict(blameDate, { addSuffix: true });
	const date = format(blameDate, "MMM d, yyyy h:mm a");
	function makeHref<T>(command: string, args: T) {
		return `command:${command}?${encodeURIComponent(JSON.stringify([args]))}`;
	}
	const commitHref = makeHref<OpenCommitDiffArgs>(
		"thesilican.gitUtils.openCommitDiff",
		{ repoRoot, ref: hash },
	);
	const fileHref = makeHref<OpenCommitDiffArgs>(
		"thesilican.gitUtils.openCommitDiff",
		{ repoRoot, ref: hash, filename, ...(previous && { previous }) },
	);
	const hashShort = hash.slice(0, 8);
	const copyHref = makeHref<string>(
		"thesilican.gitUtils.copyToClipboard",
		hashShort,
	);
	md.appendMarkdown(`**${author}** ${ago} (${date})\n\n`);
	let links =
		`[$(copy)${hashShort}](${copyHref} "Copy to clipboard") &middot;` +
		` [File](${fileHref}) &middot;` +
		` [Commit](${commitHref})`;
	if (githubUrl) {
		const title = commit.message.split("\n")[0] ?? "";
		const pr = title.match(/\(#(\d+)\)\s*$/)?.[1];
		links += pr
			? ` &middot; [GitHub PR](${githubUrl}/pull/${pr} "Open PR on GitHub")`
			: ` &middot; [GitHub Commit](${githubUrl}/commit/${hash} "Open commit on GitHub")`;
	}
	if (commit.shortStat) {
		const { files, insertions, deletions } = commit.shortStat;
		links +=
			` (${files} ${files === 1 ? "file" : "files"}, ` +
			`<span style="color:#3fb950;">+${insertions}</span> ` +
			`<span style="color:#f85149;">-${deletions}</span>)`;
	}
	md.appendMarkdown(`${links}\n\n`);
	md.appendMarkdown(`---\n\n`);
	md.appendCodeblock(commit.message.trim(), "text");
	return md;
}
