# Cotalkie

<img src="public/cotalkie-icon.svg" width="64" height="64" alt="">

Talk to Codex from your phone or Mac. Tap **TALK** to go hands-free, or hold it like a walkie-talkie. Choose **PIP** to keep the latest words on screen while you switch apps.

## On your phone

<p align="center">
  <a href="docs/screenshots/cotalkie-phone.png"><img src="docs/screenshots/cotalkie-phone.png" width="40%" alt="Cotalkie listening hands-free with the live transcript and End Call button"></a>
  &nbsp;
  <a href="docs/screenshots/cotalkie-pip.png"><img src="docs/screenshots/cotalkie-pip.png" width="40%" alt="The Cotalkie waveform and latest reply floating over game design notes"></a>
</p>

You can leave the microphone open while you take notes. The floating window shows who is speaking and the latest line of the conversation. For a Bluetooth speaker, choose it as your phone’s audio output. Routing and Picture in Picture support vary by browser and device.

## On your Mac

Recent transcript lines appear beside the controls. Pause a reply when you need a moment, then resume where you left off.

![Cotalkie on desktop with a conversation about designing a lighthouse game](docs/screenshots/cotalkie-desktop.png)

*These screenshots use a fictional conversation and simulated audio levels. The Picture in Picture example shows Cotalkie’s video feed over sample notes.*

## Get started

You need a Mac, Node.js 22.12 or later and a signed-in Codex installation with realtime voice support. Cotalkie runs a local bridge to the experimental Codex app server. The browser sends and receives audio over WebRTC. Voice processing uses the Codex service.

```sh
git clone https://github.com/chris-j20/cotalkie.git
cd cotalkie
npm ci
npm run build
npm start
```

Open [Cotalkie on your Mac](http://127.0.0.1:4342/), tap **TALK** and allow microphone access. Keep the bridge running while you use it.

### Connect your phone

Cotalkie is designed for one person. It has no separate login. Anyone who can reach the bridge can potentially use your signed-in Codex session, see live transcript updates or take over the call. Keep it off the public internet.

1. Connect your phone and Mac to the same tailnet. Restrict access to your own devices before sharing the port.
2. Leave Cotalkie on loopback. On the Mac, use [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) to give the browser a private HTTPS address. Choose an unused port.

   ```sh
   tailscale serve --bg --https=8799 http://127.0.0.1:4342
   ```

3. Create `~/Library/Application Support/Cotalkie/tailnet.json` on the Mac. Replace the example with the exact HTTPS origin printed by Serve, including the port and omitting the trailing slash.

   ```json
   { "origin": "https://your-mac.your-tailnet.ts.net:8799" }
   ```

4. Restart Cotalkie, then open the HTTPS link on your phone and allow microphone access.

Without this file the bridge accepts only local browser origins. The origin check limits which pages can open the voice connection. Your tailnet access rules decide who can reach the bridge.

## During a call

- Tap **TALK** for hands-free listening. Tap again to close the microphone.
- Hold **TALK** or the space bar to speak, then release to stop transmitting.
- Choose **PIP** to follow the conversation while using another app.
- **PAUSE** buffers the rest of the reply until you choose **RESUME**. **MUTE** silences playback while the conversation continues.
- **End call** disconnects voice, releases the microphone, stops buffered playback and exits Picture in Picture. The transcript stays on screen.
- Tap **TALK** to continue the saved thread or **+** to start a fresh one. New threads start in the Cotalkie folder.

Reloading clears buffered audio. The browser saves the thread ID and up to 24 recent transcript entries locally. Starting a new thread clears the displayed transcript. Codex keeps its own conversation history.

## Development

Run `npm run dev` and open the local Vite URL. For configuration options, see [`.env.example`](.env.example). Set environment variables in your shell before starting the bridge.

The bridge checks the ChatGPT and Codex app bundles, then looks for `codex` on your `PATH`. Set `CODEX_BIN` to the executable path to override discovery.

The realtime protocol may change with Codex updates. This release was tested with Node.js 22.23.4 and Codex CLI 0.174.0. Run `npm test` and `npm run build`, then try a voice conversation.

## Cosuite

<img src="docs/cosuite.svg" width="48" height="48" alt="Cosuite icon">

Cosuite is a collection of local tools for working with AI agents.

- <a href="https://github.com/chris-j20/coside"><img src="https://raw.githubusercontent.com/chris-j20/coside/main/src/favicon.svg" width="24" height="24" alt="">&nbsp;Coside</a> — Find and resume AI chats, read transcripts side by side, and see activity in a calendar.
- <a href="https://github.com/chris-j20/coop"><img src="https://raw.githubusercontent.com/chris-j20/coop/main/public/coop.svg" width="24" height="24" alt="">&nbsp;Coop</a> — Review messages and commitments, draft replies, and approve agent handoffs from a local inbox.
- <a href="https://github.com/chris-j20/cospeak"><img src="https://raw.githubusercontent.com/chris-j20/cospeak/main/static/cospeak-32.png" width="24" height="24" alt="">&nbsp;Cospeak</a> — Record live dictation, transcribe audio, and generate speech with custom voices on your Mac.
- <a href="https://github.com/chris-j20/codash"><img src="https://raw.githubusercontent.com/chris-j20/codash/main/web/mark.svg" width="24" height="24" alt="">&nbsp;Codash</a> — Monitor local services, open their Tailnet or local links, and start or stop configured macOS services.
- <a href="https://github.com/chris-j20/coskill"><img src="https://raw.githubusercontent.com/chris-j20/coskill/main/public/coskill.svg" width="24" height="24" alt="">&nbsp;Coskill</a> — Find, search, and read local agent skills in a Markdown library.
