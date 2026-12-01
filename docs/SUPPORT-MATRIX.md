# Support matrix

Every program show-me-the-env knows, by category, most widely known first. ✅ Full: settings and lists are saved, restored and checked against the machine. 🟡 Partial: some of the program's state is saved. 👀 Detected: installed on the reference machine, nothing saved yet. 🗓️ Planned: not on the reference machine or not built yet. Generated from [`support.json`](../support.json) by `node scripts/support-table.mjs --write`.

<!-- support-table:start -->

### Agent CLI

| Program | Support | What is saved |
| --- | --- | --- |
| Claude Code | ✅ Full | CLAUDE.md, settings, plugins and marketplaces, enabled plugin list, skills |
| Codex CLI | ✅ Full | config.toml with MCP servers, agents, rules, LSP runtime, enabled and remote plugin lists, skills |
| Gemini CLI | 🟡 Partial | settings.json with MCP servers |
| GitHub Copilot CLI | 👀 Detected | config.json holds only a first-launch stamp |
| Cursor CLI | 🗓️ Planned | not installed here |
| OpenCode | 🟡 Partial | opencode.json with MCP servers (secret), Antigravity auth plugin settings |
| OpenClaw | 🟡 Partial | skills |
| Aider | 🗓️ Planned | not installed here |
| Amp | 🗓️ Planned | not installed here |
| Devin | 👀 Detected | installed; account state only |
| Qwen Code | 🟡 Partial | skills |
| Kiro CLI | 🟡 Partial | MCP server list, skills |
| Grok CLI | 🟡 Partial | skills; config.toml is empty here |
| Grok Build | 🗓️ Planned | not installed here |
| Factory Droid | 🗓️ Planned | not installed here |
| Goose | 🗓️ Planned | not installed here |
| Crush | 🗓️ Planned | not installed here |
| Kimi CLI | 🗓️ Planned | not installed here |
| Hermes Agent | 🟡 Partial | skills |

### AI desktop app

| Program | Support | What is saved |
| --- | --- | --- |
| ChatGPT desktop app | ✅ Full | Codex inside it shares the Codex config, plugins and the account's remote plugin list |
| Claude desktop app | 👀 Detected | installed; no claude_desktop_config.json yet |
| Perplexity | 🗓️ Planned | not installed here |
| Grok desktop app | 🗓️ Planned | not installed here |
| Muse | 🗓️ Planned | not installed here |
| Pickle | 🗓️ Planned | not installed here |
| Clicky | 🗓️ Planned | not installed here |

### Proxy

| Program | Support | What is saved |
| --- | --- | --- |
| OpenCodex | ✅ Full | config.json with known and disabled models, Codex provider config, npm pin |
| CLIProxyAPI | ✅ Full | config.yaml, auth tokens (secret), hidden service task, launcher |
| LiteLLM | 🗓️ Planned | not installed here |

### Local model runner

| Program | Support | What is saved |
| --- | --- | --- |
| Ollama | 🗓️ Planned | not installed here; would save the `ollama list` model list, OLLAMA_* variables and Modelfiles |
| LM Studio | 🗓️ Planned | not installed here; would save the `lms ls` model list and ~/.lmstudio settings |
| llama.cpp | 🗓️ Planned | not installed here; model sources and server arguments |
| Open WebUI | 🗓️ Planned | chat front end for local models; settings volume and connections |
| vLLM | 🗓️ Planned | Linux or WSL server; model ids and launch arguments |
| GPT4All | 🗓️ Planned | not installed here |
| Jan | 🗓️ Planned | not installed here |
| LocalAI | 🗓️ Planned | not installed here |
| MLX LM | 🗓️ Planned | Apple Silicon only |

### Editor agent extension

| Program | Support | What is saved |
| --- | --- | --- |
| GitHub Copilot for VS Code | 🗓️ Planned | not installed here; would ride the VS Code extension list |
| Codex for VS Code | ✅ Full | in the VS Code extension list |
| Claude Code for VS Code | ✅ Full | in the VS Code extension list |
| Cline | 🗓️ Planned | not installed here; would ride the VS Code extension list |
| Roo Code | 🗓️ Planned | not installed here; would ride the VS Code extension list |
| Continue | 🗓️ Planned | not installed here; would ride the VS Code extension list |
| Kilo Code | 🗓️ Planned | not installed here; would ride the VS Code extension list |

### IDE

| Program | Support | What is saved |
| --- | --- | --- |
| VS Code | ✅ Full | settings, keybindings, extension list |
| Visual Studio | 👀 Detected | installed; workloads not saved yet |
| IntelliJ IDEA | 🗓️ Planned | not installed here |
| Cursor | 🗓️ Planned | not installed here |
| PyCharm | 🗓️ Planned | not installed here |
| Android Studio | 🗓️ Planned | not installed here |
| Xcode | 🗓️ Planned | macOS only |
| Windsurf | 🗓️ Planned | not installed here |
| Zed | 🗓️ Planned | not installed here |
| Antigravity | 👀 Detected | installed; no user settings written yet |
| Kiro | 🗓️ Planned | IDE not installed here; its CLI settings are saved above |
| Trae | 🟡 Partial | skills |

### Agent workspace

| Program | Support | What is saved |
| --- | --- | --- |
| Orca | 🗓️ Planned | desktop app that runs several CLI agents side by side, one git worktree each; not installed here |
| Conductor | 🗓️ Planned | parallel agent workspace, macOS only; not installed here |

### Editor

| Program | Support | What is saved |
| --- | --- | --- |
| Notepad++ | 🗓️ Planned | not installed here |
| Vim | 👀 Detected | Git's bundled vim; no vimrc |
| Notepad | 👀 Detected | Windows built-in; nothing to save |
| Neovim | 🗓️ Planned | not installed here |
| nano | 👀 Detected | Git's bundled nano; no nanorc |
| Sublime Text | 🗓️ Planned | not installed here |
| Emacs | 🗓️ Planned | not installed here |
| Helix | 🗓️ Planned | not installed here |

### Terminal

| Program | Support | What is saved |
| --- | --- | --- |
| Windows Terminal | ✅ Full | settings.json with profiles |
| iTerm2 | 🗓️ Planned | macOS only |
| macOS Terminal | 🗓️ Planned | macOS only |
| tmux | 🗓️ Planned | macOS and Linux; .tmux.conf |
| Warp | 🗓️ Planned | not installed here |
| Ghostty | 🗓️ Planned | not installed here |
| WezTerm | 🗓️ Planned | not installed here |
| Alacritty | 🗓️ Planned | not installed here |
| Kitty | 🗓️ Planned | not installed here |
| Zellij | 🗓️ Planned | not installed here |
| cmux | 🗓️ Planned | terminal for parallel coding agents, macOS only |

### Shell and prompt

| Program | Support | What is saved |
| --- | --- | --- |
| PowerShell 7 | ✅ Full | profile script |
| Bash | 🗓️ Planned | Linux default shell, and macOS before Catalina (bash 3.2 still ships); .bashrc and .bash_profile; Git Bash here has none |
| Zsh | 🗓️ Planned | macOS default shell since Catalina; .zshrc |
| Oh My Zsh | 🗓️ Planned | macOS and Linux |
| Starship | 🗓️ Planned | not installed here |
| Oh My Posh | 🗓️ Planned | not installed here |
| fish | 🗓️ Planned | not installed here |
| Nerd Fonts | 🗓️ Planned | terminal and editor fonts |

### Runtime and package manager

| Program | Support | What is saved |
| --- | --- | --- |
| Node.js | 👀 Detected | prerequisite checked by bootstrap |
| npm | ✅ Full | pinned global CLIs both ways, .npmrc (secret) |
| Python (Miniconda) | 👀 Detected | installed; only the base environment and no .condarc here |
| Homebrew | 🗓️ Planned | macOS; would save a Brewfile from brew bundle dump |
| .NET SDK | 🟡 Partial | global tools (dotnet tool list -g); SDK versions come with Visual Studio |
| Go | 👀 Detected | installed |
| Rust (rustup) | ✅ Full | installed toolchains, reinstalled on load |
| pnpm | 👀 Detected | installed; no global packages here |
| Yarn | 👀 Detected | installed; no global state |
| winget | 👀 Detected | installs several language servers |
| Bun | 👀 Detected | installed |
| uv | ✅ Full | installed tools (uv tool list), reinstalled on load |
| Chocolatey | ✅ Full | installed packages, reinstalled on load; none beyond Chocolatey itself here |
| Scoop | 🗓️ Planned | not installed here |
| nvm | 🗓️ Planned | not installed here |
| Poetry | 🗓️ Planned | not installed here |
| pipx | 🗓️ Planned | not installed here |
| pyenv | 🗓️ Planned | not installed here |
| Deno | 🗓️ Planned | not installed here |
| fnm | 🗓️ Planned | not installed here |
| Volta | 🗓️ Planned | not installed here |
| mise | 🗓️ Planned | not installed here |

### Tooling

| Program | Support | What is saved |
| --- | --- | --- |
| Git | ✅ Full | identity, signing config and key (secret) |
| Docker Desktop | 👀 Detected | installed; contexts and settings not saved yet |
| GitHub CLI | ✅ Full | config.yml with aliases and the extension list; login stays account state |
| SSH | 🗓️ Planned | no ~/.ssh/config here; keys would go under secrets |
| WSL | 🟡 Partial | .wslconfig; host networking stays a manual step |
| kubectl | 👀 Detected | installed; kubeconfig holds credentials, so it would go under secrets |
| Terraform | 🗓️ Planned | not installed here |
| rhwp | 👀 Detected | installed; version detected and release installation available |
| ripgrep | 👀 Detected | installed; no RIPGREP_CONFIG_PATH here |
| fzf | 🗓️ Planned | not installed here |
| Podman | 🗓️ Planned | not installed here |
| bat | 🗓️ Planned | not installed here |
| lazygit | 🗓️ Planned | not installed here |
| GnuPG | 👀 Detected | gpg-agent.conf is installed here; agenv save refuses it as a path inside the key store, and the signing keys travel with Git |
| Tailscale | 👀 Detected | installed; nothing saved |
| zoxide | 🗓️ Planned | not installed here |
| delta | 🗓️ Planned | git pager; lives in git config |
| eza | 🗓️ Planned | not installed here |
| k9s | 🗓️ Planned | not installed here |
| direnv | 🗓️ Planned | not installed here |
| Atuin | 🗓️ Planned | shell history sync; history is private |
| chezmoi | 🗓️ Planned | dotfile manager; an alternative to this repository, not a dependency |
| omo (LazyCodex) | 🟡 Partial | omo.jsonc and the pinned marketplace ref; the hourly shim repair task is registered by scripts/repair-omo-shim-task.ps1, not by agenv load |

### Cloud CLI

| Program | Support | What is saved |
| --- | --- | --- |
| AWS CLI | 🗓️ Planned | not installed here |
| Google Cloud CLI | 🗓️ Planned | not installed here |
| Azure CLI | 🗓️ Planned | not installed here |
| Vercel CLI | 🟡 Partial | pinned version; login is account state |
| Firebase CLI | 🗓️ Planned | not installed here |
| Supabase CLI | 🗓️ Planned | Codex Supabase plugin is installed; the CLI is not |
| Cloudflare Wrangler | 🗓️ Planned | not installed here |
| Netlify CLI | 🗓️ Planned | not installed here |
| Fly CLI | 🗓️ Planned | not installed here |
| Railway CLI | 🗓️ Planned | not installed here |
| Stripe CLI | 🗓️ Planned | not installed here |

### Secret manager

| Program | Support | What is saved |
| --- | --- | --- |
| 1Password CLI | 🗓️ Planned | would record references, never vault contents |
| Bitwarden CLI | 🗓️ Planned | would record server and account settings, never vault contents |

### API and database client

| Program | Support | What is saved |
| --- | --- | --- |
| Postman | 🗓️ Planned | not installed here |
| DBeaver | 🗓️ Planned | not installed here |
| Bruno | 🗓️ Planned | not installed here |
| Insomnia | 🗓️ Planned | not installed here |
| HTTPie | 🗓️ Planned | not installed here |
| Beekeeper Studio | 🗓️ Planned | not installed here |
| TablePlus | 🗓️ Planned | not installed here |

### Browser

| Program | Support | What is saved |
| --- | --- | --- |
| Chrome | 👀 Detected | working browser; extensions not saved yet |
| Safari | 🗓️ Planned | macOS only |
| Edge | 👀 Detected | Windows default browser; not used for work |
| Firefox | 🗓️ Planned | not installed here |
| Brave | 🗓️ Planned | not installed here |
| Arc | 👀 Detected | installed; nothing saved |
| Dia | 🗓️ Planned | not installed here |
| Comet | 🗓️ Planned | not installed here |
| Zen | 🗓️ Planned | not installed here |
| Aside | 👀 Detected | installed; memory and accounts are account state |

### Collaboration

| Program | Support | What is saved |
| --- | --- | --- |
| Slack | 🟡 Partial | Codex Slack plugin and MCP server |
| Notion | 🟡 Partial | Codex Notion plugin |
| Discord | 👀 Detected | installed; nothing saved |
| Linear | 🗓️ Planned | not installed here |
| Obsidian | 🗓️ Planned | not installed here |

### Desktop utility

| Program | Support | What is saved |
| --- | --- | --- |
| PowerToys | 🗓️ Planned | not installed here |
| Raycast | 🗓️ Planned | macOS launcher |
| Wispr Flow | 🗓️ Planned | voice dictation into agents |
| Superwhisper | 🗓️ Planned | voice dictation, macOS |
| Mouse Wheel Accelerator | 👀 Detected | installed; settings not saved yet |
| OBS Studio | 🗓️ Planned | profiles and scenes; stream keys are secret |

### Creative tool

| Program | Support | What is saved |
| --- | --- | --- |
| Figma | 🗓️ Planned | not installed here |
| Adobe Photoshop | 👀 Detected | installed; settings not saved yet |
| Adobe Illustrator | 👀 Detected | installed; settings not saved yet |
| Blender | 🗓️ Planned | not installed here |
| Pencil | 🟡 Partial | MCP server in the Codex config and VS Code extension |

### Game engine

| Program | Support | What is saved |
| --- | --- | --- |
| Unity | 👀 Detected | Unity Editor and Unity Hub installed; editor preferences not saved yet |
| Unreal Engine | 👀 Detected | installed through the Epic Games Launcher; settings not saved yet |
| Godot | 👀 Detected | user data present; editor settings not saved yet |
| GameMaker | 👀 Detected | installed; preferences not saved yet |
| Roblox Studio | 🗓️ Planned | not installed here |
| Cocos Creator | 👀 Detected | Cocos Dashboard installed |

<!-- support-table:end -->
