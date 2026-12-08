#!/usr/bin/env node
import React from 'react';
import fs from 'node:fs';
import { render } from 'ink';
import { App } from './App.js';
import { parseCliArgs, resolveCliSessionIntent } from './core/cliArgs.js';
import { getActiveModel, loadConfig } from './core/config.js';
import { getSupportedEfforts, reconcileEffort } from './core/effort.js';
import { expandTilde, inspectWorkspace } from './core/workspace.js';
import { detectLogoProtocol, } from './ui/logo/capabilities.js';
import { KITTY_CLEAR_IMAGES } from './ui/logo/protocols.js';
import { renderStaticPreview } from './ui/preview.js';
import { createSynchronizedStdout, createTerminalInputBridge, TerminalInputContext, } from './ui/terminalInput.js';
function printHelp() {
    console.log(`Orthogonalis (ortho) — CLI Coding Agent

Usage:
  ortho [options]   (alias: orthogonalis)
  ortho /engineer run <task-file> [--input <directory>] [--output <directory>] [--model <alias>]
  ortho /engineer resume <run-id>
  ortho /engineer serve <submission.yaml> [settings.json]
  ortho /engineer setup|map|search|read|render|inspect|sweep|recalculate   Engineering sources

Options:
  -c, --continue       Resume the most recent chat session for this workspace
  --resume [query]     Open session picker (or resume matching session directly)
  --logo-mode <mode>   Logo renderer: auto | kitty | sixel | iterm2 | braille
  --no-splash          Skip 1.png loading splash and open 3.png fresh session
  --fast               Shorten loading splash duration (600ms)
  --hold-loading       Keep 1.png loading splash visible until Enter/Space
  --preview <view>     Print a static frame (loading|fresh|session|slash|files|effort|workspace|customize|permissions|approval|revert|copy|resume|usage|cost)
  --cols <number>      Override column width for --preview output
  -h, --help           Show this help text`);
}
async function main() {
    if (process.argv[2] === '/engineer') {
        const abort = new AbortController();
        const cancel = () => abort.abort();
        process.once('SIGINT', cancel);
        process.once('SIGTERM', cancel);
        try {
            if (process.argv[3] === 'serve') {
                const { serveConfiguredPle } = await import('./core/engineer/ple.js');
                await serveConfiguredPle(process.argv[4], abort.signal, process.argv[5]);
                return;
            }
            const { runEngineerCommand } = await import('./core/engineer/command.js');
            const output = await runEngineerCommand(process.argv.slice(3), process.cwd(), undefined, abort.signal);
            process.stdout.write(output + '\n');
            if (output.startsWith('{"error":'))
                process.exitCode = 1;
        }
        catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        }
        finally {
            process.removeListener('SIGINT', cancel);
            process.removeListener('SIGTERM', cancel);
        }
        return;
    }
    let opts;
    try {
        opts = parseCliArgs(process.argv.slice(2));
    }
    catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
    if (opts.help) {
        printHelp();
        return;
    }
    const initialConfig = loadConfig();
    let startupPath = process.cwd();
    const remembered = initialConfig.recentWorkspaces[0];
    if (remembered?.kind === 'local') {
        try {
            const rememberedPath = expandTilde(remembered.path);
            if (fs.statSync(rememberedPath).isDirectory())
                startupPath = rememberedPath;
        }
        catch {
            // A removed/unavailable workspace must not prevent startup.
        }
    }
    const workspace = inspectWorkspace(startupPath);
    const protocol = detectLogoProtocol(opts.logoMode);
    const sessionIntent = resolveCliSessionIntent(opts, workspace.displayPath);
    if (opts.preview) {
        const previewCols = opts.cols ?? process.stdout.columns ?? 80;
        const active = getActiveModel(initialConfig);
        const activeProvider = active
            ? initialConfig.providers.find((p) => p.id === active.providerId)
            : undefined;
        const eff = reconcileEffort(initialConfig.effort, getSupportedEfforts(activeProvider?.kind ?? null, active?.modelId ?? null));
        const frame = renderStaticPreview(opts.preview, workspace, previewCols, active ? active.modelId : null, 0, eff);
        process.stdout.write(frame + '\n');
        return;
    }
    const isTTY = Boolean(process.stdout.isTTY && process.stdin.isTTY);
    const bridge = isTTY ? createTerminalInputBridge(process.stdin, process.stdout) : null;
    const syncStdout = isTTY ? createSynchronizedStdout(process.stdout) : process.stdout;
    let restored = false;
    const restoreTerminal = () => {
        if (restored || !isTTY)
            return;
        restored = true;
        try {
            bridge?.dispose();
            if (protocol === 'kitty') {
                process.stdout.write(KITTY_CLEAR_IMAGES);
            }
            process.stdout.write('\x1b[?25h\x1b[?1049l');
        }
        catch {
            // Ignore cleanup errors on shutdown
        }
    };
    if (isTTY) {
        process.stdout.write('\x1b[?1049h\x1b[H');
        bridge?.enableBracketedPaste();
    }
    const onSignal = () => {
        restoreTerminal();
        process.exit(0);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    process.once('exit', restoreTerminal);
    const appTree = React.createElement(App, {
        workspace,
        initialConfig,
        initialLogoMode: opts.logoMode,
        skipSplash: opts.noSplash,
        fast: opts.fast,
        holdLoading: opts.holdLoading,
        initialSessionId: sessionIntent.initialSessionId,
        openResumeScreen: sessionIntent.openResumeScreen,
        initialResumeQuery: sessionIntent.resumeInitialQuery,
    });
    const instance = render(bridge
        ? React.createElement(TerminalInputContext.Provider, { value: bridge }, appTree)
        : appTree, bridge
        ? { stdin: bridge.inkStdin, stdout: syncStdout, exitOnCtrlC: false }
        : { exitOnCtrlC: false });
    await instance.waitUntilExit();
    restoreTerminal();
}
main().catch((err) => {
    console.error(err);
    process.exit(1);
});
