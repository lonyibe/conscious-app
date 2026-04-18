# Kimi Code

> A native Windows desktop AI coding assistant powered by [Moonshot AI](https://platform.kimi.ai), built with Electron.

Kimi Code gives you a local, chat-based interface to the full suite of Kimi/Moonshot AI models — with agentic file system and shell tools so the AI can read, write, and run code directly on your machine.

---

## Features

### AI Models

Switch between the complete Moonshot AI model lineup from the sidebar:

| Model | Description |
|-------|-------------|
| `k2.6-code-preview` | Flagship code model — default |
| `kimi-k2.5` | Newest multimodal model, 256K context, vision |
| `kimi-k2-0905-preview` / `kimi-k2-0711-preview` | Kimi K2 base models |
| `kimi-k2-turbo-preview` | Fast inference variant |
| `kimi-k2-thinking` | Extended chain-of-thought reasoning |
| `kimi-k2-thinking-turbo` | Fast extended thinking |
| `moonshot-v1-8k/32k/128k` | Moonshot V1 — 8K, 32K, 128K context |
| `moonshot-v1-*-vision-preview` | Vision-capable variants |

### Agentic Tools

Kimi Code can operate directly on your project through a set of built-in tools:

- **Read & write files** — view line-numbered file contents, create or overwrite files
- **List directories** — sorted directory listing with file sizes
- **Search code** — grep patterns across your codebase with file-glob filtering
- **Glob file search** — find files by name pattern recursively
- **Run shell commands** — execute one-shot commands or long-running processes with live streaming output
- **Kill processes** — stop any spawned process by ID

### Authentication

Multiple sign-in methods are supported:

- **Kimi Code API Key** *(recommended)* — paste your key from `kimi.com/code/console`
- **Kimi Pro Device Code OAuth** — browser-based device authorization for Kimi Pro subscribers
- **Moonshot Platform OAuth** — embedded browser login that auto-extracts your API key
- **Manual API Key** — paste any `sk-...` key from `platform.kimi.ai`

### Session Management

- Create unlimited named chat sessions
- Sessions are persisted locally and restored on next launch
- Switch between sessions from the sidebar without losing history

### Autonomous Mode

Toggle **Autonomous Mode** to let Kimi act without confirmation prompts — useful for batch tasks where you want the AI to read, write, and execute without interruption. Disable it when you want to review each action before it runs.

### Input & UX

- **Slash commands** — type `/` to trigger built-in command shortcuts
- **@file mentions** — reference files in your project inline
- **Drag & drop** — drop files onto the input area to attach them
- **Live token counter** — see prompt token usage in real time
- **Streaming responses** — tokens and tool calls stream to the UI as they arrive
- **Thinking trace** — extended reasoning models surface their chain-of-thought in a collapsible block
- **Syntax highlighting** — responses rendered as Markdown with GitHub Dark code highlighting (bundled, no CDN)

### Settings

Accessible via the sidebar settings button:

- API key management with show/hide toggle and live connection test
- Model selector with on-demand fetch of your account's available models
- Working directory picker (used as the root for all file and shell operations)
- Custom system prompt
- Autonomous mode toggle

---

## Download

Get the latest release from the [Releases](../../releases) page:

| File | Type |
|------|------|
| `Kimi.Code.Setup.0.0.1.exe` | Installer (NSIS) — installs to Program Files, creates Start Menu & desktop shortcuts |
| `Kimi.Code.0.0.1.exe` | Portable — run directly, no installation required |

**Requirements:** Windows 10 x64 or later.

---

## Getting Started

1. Download and run the installer or portable executable.
2. On first launch, sign in using one of the supported authentication methods.
3. Click the folder icon in the sidebar to select your project directory.
4. Start chatting — ask Kimi to read files, write code, run commands, or search your codebase.

---

## Built With

- [Electron](https://www.electronjs.org/) — cross-platform desktop runtime
- [Moonshot AI API](https://platform.kimi.ai) — underlying AI models
- [highlight.js](https://highlightjs.org/) — syntax highlighting
- [marked](https://marked.js.org/) — Markdown rendering

---

## License

MIT
