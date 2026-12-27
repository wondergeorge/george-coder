<p align="center">
  <strong>Your code. Your models. Your keys.</strong><br>
  Agentic development without Cursor, Copilot, or a seat on someone else's platform.
</p>

<p align="center">
  <a href="https://github.com/wondergeorge/george-coder/releases/latest"><strong>Download</strong></a>
  &nbsp;·&nbsp;
  <a href="https://wonder-george.com">Wonder George</a>
</p>

---

George Coder is a desktop coding agent for developers who want the work done on their terms.

You describe the change. The agent reads the project, writes the code, runs it, and checks the result. Use a model running on your own machine, or call an API with a key you already have. There is no subscription to George Coder and no account standing between you and the model.

## Built for people leaving the rented tools

Cursor, Copilot, and the other hosted agents are convenient until the plan changes, the model is chosen for you, or the code has to stay put.

George Coder is the quieter arrangement:

- **Local models.** Run the agent on Ollama, LM Studio, or MLX. The model call never has to leave your computer.
- **Your own API keys.** Prefer a hosted model? Add your key for OpenAI, Anthropic, DeepSeek, Mistral, Google, or Grok. The key stays in the app and is used only to call the provider you picked.
- **Split the job.** One model can talk to you, another can write the code, and a third can check the work.
- **Commercial use is allowed.** Use it for client work and for your own products.

## An agent, not a chat box

Open a project and tell it what you want.

| Mode | What happens |
| --- | --- |
| **Plan** | It reads the project and writes a plan. Nothing is changed. |
| **Develop** | It builds what you asked for, then checks that it works. |
| **Debug** | It finds what is going wrong and fixes it. |

The agent stays inside the project folder. It can read and edit files, run commands, and look at a page it just served. Shell commands wait for your approval, and you can allow the ones you trust so it keeps moving.

## Download

Downloads for macOS and Linux are below. This page distributes the application.

**macOS, Apple Silicon**

[George Coder 0.2.0](https://github.com/wondergeorge/george-coder/releases/download/v0.2.0/George-Coder-0.2.0-mac-arm64.dmg)

Open the disk image and drag George Coder to Applications. macOS will refuse the first launch because the app is not notarized. Right-click it, choose Open, then Open again. If it still says the app is damaged:

```bash
xattr -dr com.apple.quarantine "/Applications/George Coder.app"
```

**Linux, 64-bit**

Linux builds come with the next release; 0.2.0 is macOS only for now.

[George Coder 0.1.3 AppImage](https://github.com/wondergeorge/george-coder/releases/download/v0.1.3/George-Coder-0.1.3-linux-x64.AppImage)

```bash
chmod +x George-Coder-0.1.3-linux-x64.AppImage
./George-Coder-0.1.3-linux-x64.AppImage
```

A local model needs [Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai), or MLX running on the same machine. An API model needs only the key from that provider.

## License

George Coder was developed by [Wonder George](https://wonder-george.com) under the [Wonder George Use License](LICENSE).

You may use it commercially. You may not modify it, and you may not sell or resell it.
