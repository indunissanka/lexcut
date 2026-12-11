# LexCut

A video editor that runs in your browser on a Mac, with AI voice, subtitles and effects built in. Everything runs on your own computer. A small Python server serves the editor on `localhost`, and your project autosaves in the browser.

> LexCut is a separate project. It is **not** related to [OpenCut](https://github.com/OpenCut-app/OpenCut) and shares no code with it.

## Features

**Editing**
- Multi-track timeline: trim, split, merge, layers you can drag to reorder, undo/redo
- Keyframe animation, speed ramps, stabilization
- 13 transitions, including circle reveal, spin, 3D flip and whip pan
- Picture in picture, masks (shapes, soft edge, invert), green screen key, LUT import (.cube), motion tracking
- Export as MP4, MOV, WebM, AVI, MKV, GIF, MP3 or WAV, plus SRT/VTT captions
- **Upload to YouTube and TikTok** from the editor, with your own accounts

**Text, titles and effects**
- Text animations (fade, slide, pop, typewriter, word by word…), animated titles and lower thirds, custom fonts
- Effect clips: particles (snow, rain, confetti…), lens flares, light leaks, film grain, glitch, letterbox, graphics. You can save your own presets.
- OBD2 gauges: speed, RPM, gear, coolant, fuel and route from a Car Scanner CSV log, drawn live over the video and kept in sync when you cut it. Six layouts, including a full-screen HUD, a map with an instrument panel and a touring car race dash, with panel transparency and colours. GPS files (GPX, KML, TCX, NMEA, CSV) work on their own or together with a car log. One button lines up the GPS with the car log, another lines up the gauges with the video

**Audio**
- Per-clip EQ, rumble filter, compressor, noise removal and voice enhancement
- Mixer (volume, pan, mute, solo, meters), background music with automatic ducking, sync by sound

**AI, local and free**
- Automatic subtitles with local Whisper (large-v3), plus subtitle translation
- **Sinhala transcription** with a Whisper model trained on Sinhala ([SinhaSpeech/whisper-small-sinhala](https://huggingface.co/SinhaSpeech/whisper-small-sinhala-run12-best)). Large-v3 loops on Sinhala; this model does not. Claude can then fix misheard words.
- Speaker labels (Person 1, Person 2…) with voice matching
- **AI Voice Studio:** clone a voice from samples, text-to-speech in 19 languages, styles, pronunciation fixes, insert narration into the timeline. Ready-made macOS system voices are also included.
- **Sinhala voice in your own voice:** a [Piper Sinhala voice](https://huggingface.co/chan4lk/piper-tts-sinhala) speaks the text, then OpenVoice v2 converts it to sound like your cloned voice. 18 languages use Coqui XTTS-v2.
- Smart tools: scene detection, silence removal, highlight detection

**AI with Claude** (uses your Claude Code login, no API key)
- Chat assistant that edits the timeline, grammar and style fixes for captions, speaker checks
- **Claude connector (MCP):** Claude Code or Claude Desktop can read and edit the open project

**Paid cloud tools (optional, Replicate)**
- Video generation, background removal, face enhancement, eye contact, voice isolation, lip sync, speech to speech

## Requirements

- macOS 14 or later on Apple Silicon (M1 or later) with [Homebrew](https://brew.sh), or Windows 10/11 for the editor, export and subtitles (see [Windows](#windows))
- Chrome
- About 6 GB of disk space for everything (about 3 GB without the voice features)
- Optional: [Claude Code](https://claude.com/claude-code) for the Claude features, and a [Replicate](https://replicate.com) key for the cloud tools

## Install

### Mac

1. Install [Homebrew](https://brew.sh) if you do not have it. Copy the command from its website into Terminal, then run the "Next steps" commands it prints at the end. This also installs `git`.
2. In Terminal, run:

```bash
git clone https://github.com/indunissanka/lexcut.git
cd lexcut
./install.sh
```

3. Open `LexCut` in the `Applications` folder inside your home folder. The editor opens at http://localhost:8765/; use Chrome. `Stop LexCut` in the same folder stops it.

To leave out the voice features and save about 2 GB, run `./install.sh --no-voice` instead. If you see "permission denied", run `bash install.sh`. The first subtitle run downloads the Whisper model (about 3 GB).

The script installs Python 3.11 and ffmpeg (with Homebrew), the transcription environment (`.venv`), the voice environment (`~/.opencut/venv-tts`), and the `LexCut.app` and `Stop LexCut.app` launchers in `~/Applications`. You can run it again at any time; it only adds what is missing.

| Option | What it does |
|---|---|
| `--no-voice` | Skip the ~2 GB voice environment (also turns off the Sinhala voice and Sinhala transcription) |
| `--no-launcher` | Do not create the launcher apps |
| `--download-models` | Download the Whisper models (~4 GB) and OpenVoice now instead of on first use |
| `--mcp` | Register the Claude connector |

### Windows

`install.sh` is for macOS only. On Windows, run these in PowerShell. They set up the editor, export and automatic subtitles, but not the voice features (Voice Studio, speaker labels, Sinhala).

```powershell
winget install --id Git.Git -e
winget install --id Python.Python.3.11 -e
winget install --id Gyan.FFmpeg -e
```

Skip the ones you already have, then open a new PowerShell window:

```powershell
git clone https://github.com/indunissanka/lexcut.git
cd lexcut
py -3.11 -m venv .venv
.venv\Scripts\python.exe -m pip install faster-whisper==1.2.1
.venv\Scripts\python.exe server.py 8765
```

Open http://localhost:8765/ in Chrome. Keep the PowerShell window open while you edit; Ctrl+C stops LexCut. The first subtitle run downloads the Whisper model (about 3 GB).

### Update

In the `lexcut` folder, run `git pull`. On a Mac, then run `./install.sh` again (with the same options as before); it updates the packages and keeps your models, voices and projects. Stop LexCut and start it again, then reload the page in Chrome.

## Install with an AI agent

Claude Code, Codex, Gemini CLI, Cursor or any other AI agent that can run commands on your computer can install LexCut for you. A chat website that cannot run commands can only tell you the steps.

**Prompt:** copy this and paste it into the agent.

```text
Install LexCut, a video editor that runs in my browser, on this computer.

Repository: https://github.com/indunissanka/lexcut
Read README.md in that repository first and follow the section
"Instructions for AI agents".

Ask me before you install system programs, and ask me whether I want the
voice features (macOS only, about 2 GB). When it is running, check that it
works, then tell me in simple words how to open it, how to stop it, and
anything that did not work.
```

### Instructions for AI agents

1. **Check the system.** macOS 14 or later on Apple Silicon (`uname -m` prints `arm64`): use `install.sh` as under [Mac](#mac). Windows 10/11: use the commands under [Windows](#windows). Anything else is not supported; tell the user and stop.
2. **Ask first.** Tell the user what you will install and the disk space it needs (see [Requirements](#requirements)). Wait for a yes before installing system programs (Homebrew, Python, ffmpeg).
3. **Choose the folder.** Clone into the user's home folder unless they name another place. If a `lexcut` folder is already there, do not delete or overwrite it: run `git status`, and update with `git pull --ff-only` only if there are no local changes.
4. **Install.**
   - macOS: `./install.sh`, or `./install.sh --no-voice` if the user does not want the voice features. It is safe to run again if it stops halfway. Homebrew asks for the Mac password, so let the user install it themselves in Terminal. The "Summary" at the end shows what is installed; report every line marked `[ ]`.
   - Windows: run the commands one at a time. If `ffmpeg` or `py` is not found right after installing, open a new terminal.
5. **Start it in the background**, because the server keeps running and does not return: `open ~/Applications/LexCut.app` on macOS (or `python3 server.py 8765`), `.venv\Scripts\python.exe server.py 8765` on Windows. If port 8765 is taken, check whether LexCut is already running there before you choose another port.
6. **Check it.** `http://localhost:8765/api/status` must answer with `"whisper": true`, `http://localhost:8765/` must return the editor page, and `ffmpeg -version` must work. `"speakers"` and `"sinhala"` are `false` without the voice features; that is normal.
7. **Connect yourself (optional, ask first).** Add the [connector](#claude-connector-mcp) so you can edit the open project. Use the full path to `opencut_mcp.py`. On Windows, use the full path to `.venv\Scripts\python.exe` instead of `python3`.
8. **Report.** Give the user the address, how to start and stop LexCut, and any step that failed, with its error message.

Do not change LexCut's code to get past an install error, do not make the server reachable from other computers, do not ask for API keys (they are optional and the user enters them in the app), and do not accept model licences for the user.

## Run

Open `~/Applications/LexCut.app`, or run:

```bash
python3 server.py 8765
```

Then open http://localhost:8765/ in Chrome. To stop it, open `Stop LexCut.app`. On Windows, use the last command under [Windows](#windows).

## Upload to YouTube and TikTok

Click **Upload…** in the top bar. You sign in on Google's and TikTok's own pages, so LexCut never sees your password. App secrets and sign-ins stay in `~/.opencut/social.json` (mode 600) and never reach the browser.

Each person uses their own developer app (one-time setup; the steps are also shown in the app):

- **YouTube:** in [Google Cloud Console](https://console.cloud.google.com/), create a project, turn on **YouTube Data API v3**, set up the consent screen as *External* and add your Google account as a test user, then create an **OAuth client ID** of type **Desktop app**. Paste its client ID and secret in LexCut.
- **TikTok:** in [TikTok for Developers](https://developers.tiktok.com/apps), create an app with **Login Kit** (Desktop platform) and the **Content Posting API** (Direct Post on), add the scopes `user.info.basic`, `video.upload` and `video.publish`, and add the redirect URI LexCut shows (`http://localhost:8765/api/social/tiktok/callback/`). Paste the client key and secret in LexCut.

Limits until each app is reviewed:

- YouTube locks videos uploaded by an unreviewed Google Cloud project as **private**. Apply for the YouTube API audit to post public videos.
- TikTok only lets an unreviewed app post to **private** TikTok accounts, and to at most 5 accounts a day. **Send to TikTok drafts** works on any account; you finish the post in the TikTok app.

## Claude connector (MCP)

```bash
claude mcp add opencut -- python3 /path/to/lexcut/opencut_mcp.py
```

Keep the editor open in a browser tab. Claude then gets the tools `opencut_get_state`, `opencut_edit`, `opencut_screenshot`, `opencut_undo`, `opencut_redo` and `opencut_help`. (The connector keeps its original `opencut` name so existing setups keep working.)

### Gemini and ChatGPT (Codex)

The connector is a standard MCP server, so the same script works with other MCP clients that start local programs:

```bash
gemini mcp add opencut python3 /path/to/lexcut/opencut_mcp.py     # Gemini CLI
codex mcp add opencut -- python3 /path/to/lexcut/opencut_mcp.py   # OpenAI Codex CLI (ChatGPT login)
```

The ChatGPT website and app only connect to MCP servers on a public HTTPS address, so they cannot use this local connector.

## Where your data lives

- Your project: in the browser (IndexedDB). Use File → Save project for a file copy.
- Voices, generated audio, settings and YouTube/TikTok sign-ins: `~/.opencut/`. API keys are stored there with mode 600 and are never sent to the browser.
- Downloaded models: `models/` in this folder.

## Licences

The LexCut code is under the [MIT licence](LICENSE). The models it downloads have their own licences:

- **Coqui XTTS-v2** uses the Coqui Public Model License, which is **non-commercial**. The app asks you to accept it before the first voice is created.
- Whisper large-v3 uses the MIT licence. The Sinhala Whisper model uses Apache-2.0.
- The Piper Sinhala voice uses the MIT licence (trained on OpenSLR 30, CC BY-SA 4.0). OpenVoice v2 uses the MIT licence.
- Each Replicate model has its own licence. Check it on the model's page.

Only clone voices you have permission to use. The app asks for the voice owner's consent and keeps an audit log.

More technical detail is in [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md).
