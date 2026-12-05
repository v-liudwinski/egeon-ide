# Egeon

Desktop coding agent (Claude Code style) built on Tauri v2, running Ollama cloud models.

- Agent with tools: list/read/search/write/edit files and run shell commands in the open folder, with Allow/Deny approvals
- Semantic layer: workspace index (chunks + BM25 + symbol outline, optional embeddings fused with RRF), auto-retrieved context each turn, `semantic_search` / `outline` tools, plan tracking, per-project memory
- File panel on the right: files the agent writes open automatically; click any file name, tab between files, Preview/Code for Markdown and HTML
- Frameless window with its own title bar
- Attach PDF, DOCX, text files and images (button, paste, or drag and drop); images go to vision models
- Voice input via Groq `whisper-large-v3-turbo` (multilingual, free tier)
- Chat history saved locally, grouped by folder
- Releases: one portable `.exe` on Windows, `.AppImage` on Linux, `.dmg` on macOS

## Develop

Needs Node 22+ and Rust.

```powershell
npm install
npm run tauri dev
```

Embeddings (optional): pull an embedding model in local Ollama (`ollama pull embeddinggemma`) or set another one in Settings; without one, search is keyword + symbols.

API keys: open **Settings** in the app, or set `OLLAMA_API_KEY` / `GROQ_API_KEY`. Saved to the app config dir, never exposed to the webview.
Create them at https://ollama.com/settings/keys and https://console.groq.com/keys.

Tests: `npm test` (markdown renderer) and `cargo test` in `src-tauri` (path sandbox, edits, DOCX text, tokenizer, chunking, symbols, BM25).

## Release

Push a tag: `git tag v0.1.0; git push origin v0.1.0`. `.github/workflows/release.yml` builds Windows, Linux and macOS and publishes a GitHub release.

## Layout

- `src-tauri/src/lib.rs`: Ollama streaming, agent tools, Groq speech-to-text, PDF/DOCX text, chat storage (`<app data>/chats/*.json`)
- `src-tauri/src/semantic.rs`: index, hybrid search, embeddings cache (`<app data>/semantic`), outline, memory (`<app data>/memory`)
- `src/main.ts`: UI and agent loop; `src/panel.ts`: file panel; `src/icons.ts`: icons and logo; `src/md.ts`: HTML-safe markdown rendering
