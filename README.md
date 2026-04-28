# Conscious

> An AI-powered autonomous coding agent for Windows, built with Electron.

Conscious gives you a local, chat-based interface to a full suite of AI models — with agentic file system and shell tools so the AI can read, write, and run code directly on your machine.

---

## Features

### AI Models

Switch between a wide range of AI models from the sidebar, including Kimi/Moonshot, Google Gemini, Grok, Claude, and more.

### Agentic Tools

Conscious can operate directly on your project through a set of built-in tools:

- **Read & write files** — view line-numbered file contents, create or overwrite files
- **List directories** — sorted directory listing with file sizes
- **Search code** — grep patterns across your codebase with file-glob filtering
- **Glob file search** — find files by name pattern recursively
- **Run shell commands** — execute one-shot commands or long-running processes with live streaming output
- **Kill processes** — stop any spawned process by ID

### Authentication

Multiple sign-in methods are supported across providers.

### Session Management

- Create unlimited named chat sessions
- Sessions are persisted locally and restored on next launch
- Switch between sessions from the sidebar without losing history

### Autonomous Mode

Toggle **Autonomous Mode** to let the AI act without confirmation prompts — useful for batch tasks where you want it to read, write, and execute without interruption.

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
- Model selector
- Working directory picker (used as the root for all file and shell operations)
- Custom system prompt
- Autonomous mode toggle

---

## Download

Get the latest release from the [Releases](../../releases) page:

| File | Type |
|------|------|
| `Conscious Setup 0.0.2.exe` | Installer (NSIS) — installs to Program Files, creates Start Menu & desktop shortcuts |
| `Conscious 0.0.2.exe` | Portable — run directly, no installation required |

**Requirements:** Windows 10 x64 or later.

---

## Getting Started

1. Download and run the installer or portable executable.
2. On first launch, sign in using your preferred AI provider.
3. Click the folder icon in the sidebar to select your project directory.
4. Start chatting — ask Conscious to read files, write code, run commands, or search your codebase.

---

## Built With

- [Electron](https://www.electronjs.org/) — cross-platform desktop runtime
- [highlight.js](https://highlightjs.org/) — syntax highlighting
- [marked](https://marked.js.org/) — Markdown rendering

---

## License

MIT
