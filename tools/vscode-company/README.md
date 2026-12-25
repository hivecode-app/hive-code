# Chat with the company in VS Code

A side panel in VS Code with the same chat the app has with a worker in the company (default: `avital`). Every message goes out with the open file, the selected lines and the repo.

- **Connecting:** once, `החברה: חיבור עם קוד התאמה`, with a code from the app (Settings → Devices). You can also leave a device token in `~/.config/agent-company/vscode-token`: the extension moves it to SecretStorage and deletes the file. It is an ordinary device in hq, and can be disconnected from there.
- **Another worker:** click the name at the top, or set `company.identity` in the settings.
- **Build:** `npx @vscode/vsce package --allow-missing-repository` from this folder. There are no dependencies.
- **Install:** `code --install-extension company-chat-0.1.0.vsix`.
