import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { platform } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type ClipboardTarget = "Windows" | "Wayland" | "X11" | "macOS" | "native Windows" | "Termux" | "OSC 52";

interface CommandResult {
	stdout: string;
	stderr: string;
	code: number | null;
}

interface CopyResult {
	copiedTargets: ClipboardTarget[];
	failedTargets: Array<{ target: ClipboardTarget; error: string }>;
}

const COMMAND_TIMEOUT_MS = 5_000;
const MAX_OSC52_ENCODED_LENGTH = 100_000;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function normalizeWindowsOutput(text: string): string {
	return text.replaceAll("\r", "");
}
function isSubmitKey(data: string): boolean {
	return data === "\r" || data === "\n" || data === "\x1bOM" || /^\x1b\[(?:13|57414);?\d*u$/.test(data);
}

function runCommand(command: string, args: string[], input?: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<CommandResult> {
	return new Promise((resolve, reject) => {
		const proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timeout: NodeJS.Timeout;

		const finish = (error?: Error, code: number | null = null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			if (error) {
				reject(error);
				return;
			}
			resolve({ stdout, stderr, code });
		};

		timeout = setTimeout(() => {
			proc.kill();
			finish(new Error(`${command} timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		proc.stdout.setEncoding("utf8");
		proc.stderr.setEncoding("utf8");
		proc.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		proc.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		proc.on("error", finish);
		proc.on("close", (code) => {
			if (code === 0) {
				finish(undefined, code);
				return;
			}
			finish(new Error(`${command} failed with code ${code ?? "unknown"}${stderr ? `: ${stderr.trim()}` : ""}`), code);
		});
		proc.stdin.on("error", () => {
			// close/error reports the actual command outcome.
		});
		proc.stdin.end(input ?? "");
	});
}
function runInputCommand(command: string, args: string[], input: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<void> {
	return new Promise((resolve, reject) => {
		const proc = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
		let settled = false;
		let timeout: NodeJS.Timeout;

		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			if (error) {
				reject(error);
				return;
			}
			resolve();
		};

		timeout = setTimeout(() => {
			proc.kill();
			finish(new Error(`${command} timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		proc.on("error", finish);
		proc.on("close", (code) => {
			if (code === 0) {
				finish();
				return;
			}
			finish(new Error(`${command} failed with code ${code ?? "unknown"}`));
		});
		proc.stdin.on("error", () => {
			// close/error reports the actual command outcome.
		});
		proc.stdin.end(input);
	});
}

function isWSL(env = process.env): boolean {
	if (env.WSL_DISTRO_NAME || env.WSLENV) {
		return true;
	}
	try {
		return /microsoft|wsl/i.test(readFileSync("/proc/version", "utf8"));
	} catch {
		return false;
	}
}

function isRemoteSession(env = process.env): boolean {
	return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.MOSH_CONNECTION);
}

function isWaylandSession(env = process.env): boolean {
	return Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === "wayland";
}

async function copyToWindowsClipboardFromWSL(text: string): Promise<void> {
	const setScript = [
		"[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)",
		"$text=[Console]::In.ReadToEnd()",
		"Add-Type -AssemblyName System.Windows.Forms",
		"[System.Windows.Forms.Clipboard]::SetText($text)",
	].join("; ");

	await runCommand("powershell.exe", ["-NoProfile", "-STA", "-Command", setScript], text);

	const getScript = [
		"[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
		"Add-Type -AssemblyName System.Windows.Forms",
		"[Console]::Out.Write([System.Windows.Forms.Clipboard]::GetText())",
	].join("; ");
	const result = await runCommand("powershell.exe", ["-NoProfile", "-STA", "-Command", getScript]);
	const actual = normalizeWindowsOutput(result.stdout);
	if (actual !== text) {
		throw new Error(`Windows clipboard verification failed (${actual.length}/${text.length} chars)`);
	}
}

async function copyToWaylandClipboard(text: string): Promise<void> {
	await runInputCommand("wl-copy", [], text);
	const result = await runCommand("wl-paste", ["--no-newline"], undefined, 3_000);
	const actual = normalizeWindowsOutput(result.stdout);
	if (actual !== text) {
		throw new Error(`Wayland clipboard verification failed (${actual.length}/${text.length} chars)`);
	}
}

async function copyToX11Clipboard(text: string): Promise<void> {
	try {
		await runInputCommand("xclip", ["-selection", "clipboard"], text);
		return;
	} catch {
		await runInputCommand("xsel", ["--clipboard", "--input"], text);
	}
}

async function copyToOsc52(text: string): Promise<void> {
	const encoded = Buffer.from(text).toString("base64");
	if (encoded.length > MAX_OSC52_ENCODED_LENGTH) {
		throw new Error("OSC 52 payload too large");
	}
	process.stdout.write(`\x1b]52;c;${encoded}\x07`);
}

async function tryCopyTarget(
	result: CopyResult,
	target: ClipboardTarget,
	copy: () => Promise<void>,
): Promise<void> {
	try {
		await copy();
		result.copiedTargets.push(target);
	} catch (error) {
		result.failedTargets.push({ target, error: errorMessage(error) });
	}
}

export async function copyText(text: string): Promise<CopyResult> {
	const result: CopyResult = { copiedTargets: [], failedTargets: [] };
	const currentPlatform = platform();

	if (currentPlatform === "darwin") {
		await tryCopyTarget(result, "macOS", () => runInputCommand("pbcopy", [], text));
	} else if (currentPlatform === "win32") {
		await tryCopyTarget(result, "native Windows", () => runInputCommand("clip", [], text));
	} else if (process.env.TERMUX_VERSION) {
		await tryCopyTarget(result, "Termux", () => runInputCommand("termux-clipboard-set", [], text));
	} else if (isWSL()) {
		await tryCopyTarget(result, "Windows", () => copyToWindowsClipboardFromWSL(text));
		if (isWaylandSession() && process.env.WAYLAND_DISPLAY) {
			await tryCopyTarget(result, "Wayland", () => copyToWaylandClipboard(text));
		}
		if (process.env.DISPLAY && !result.copiedTargets.includes("Wayland")) {
			await tryCopyTarget(result, "X11", () => copyToX11Clipboard(text));
		}
	} else {
		if (isWaylandSession() && process.env.WAYLAND_DISPLAY) {
			await tryCopyTarget(result, "Wayland", () => copyToWaylandClipboard(text));
		}
		if (process.env.DISPLAY && result.copiedTargets.length === 0) {
			await tryCopyTarget(result, "X11", () => copyToX11Clipboard(text));
		}
	}

	if (isRemoteSession() || result.copiedTargets.length === 0) {
		await tryCopyTarget(result, "OSC 52", () => copyToOsc52(text));
	}

	if (result.copiedTargets.length === 0) {
		const details = result.failedTargets.map(({ target, error }) => `${target}: ${error}`).join("; ");
		throw new Error(details ? `Failed to copy to clipboard (${details})` : "Failed to copy to clipboard");
	}

	return result;
}

function getTextContent(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

export function getLastAssistantText(ctx: ExtensionContext): string | undefined {
	const entries = ctx.sessionManager.getBranch().slice().reverse();
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "assistant") {
			continue;
		}
		if (entry.message.stopReason === "aborted" && entry.message.content.length === 0) {
			continue;
		}
		const text = getTextContent(entry.message.content).trim();
		if (text) {
			return text;
		}
	}
	return undefined;
}

function formatTargets(targets: ClipboardTarget[]): string {
	if (targets.length === 1) {
		return targets[0];
	}
	return `${targets.slice(0, -1).join(", ")} and ${targets.at(-1)}`;
}

async function copyLastAssistantMessage(ctx: ExtensionContext): Promise<void> {
	const text = getLastAssistantText(ctx);
	if (!text) {
		ctx.ui.notify("No agent messages to copy yet.", "error");
		return;
	}

	try {
		const result = await copyText(text);
		const targets = formatTargets(result.copiedTargets);
		const windowsFailed = isWSL() && !result.copiedTargets.includes("Windows");
		if (windowsFailed) {
			ctx.ui.notify(`Copied to ${targets}, but Windows clipboard failed.`, "warning");
			return;
		}
		ctx.ui.notify(`Copied last agent message to ${targets} clipboard.`, "info");
	} catch (error) {
		ctx.ui.notify(errorMessage(error), "error");
	}
}

export default function copyHotfixExtension(pi: ExtensionAPI) {
	pi.registerCommand("copy-hotfix", {
		description: "Copy last agent message with WSL-safe clipboard handling",
		handler: async (_args, ctx) => {
			await copyLastAssistantMessage(ctx);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) {
			return;
		}

		ctx.ui.onTerminalInput((data) => {
			if (!isSubmitKey(data)) {
				return undefined;
			}
			if (ctx.ui.getEditorText().trim() !== "/copy") {
				return undefined;
			}

			ctx.ui.setEditorText("");
			void copyLastAssistantMessage(ctx);
			return { consume: true };
		});
	});
}
