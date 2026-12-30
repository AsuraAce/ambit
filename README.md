<div align="center">

<img width="112" height="112" alt="Ambit logo" src="public/branding/ambit-mark.svg" />

# Ambit

**Find any AI image you made, and see how you made it.**

Ambit is a free desktop app for people with thousands of AI-generated images.<br />
It reads the prompts, models and workflows inside your files and makes them searchable, on your own computer.

[![Latest release](https://img.shields.io/github/v/release/AsuraAce/ambit?label=release&color=6f8f4e)](https://github.com/AsuraAce/ambit/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/AsuraAce/ambit/total?color=6f8f4e)](https://github.com/AsuraAce/ambit/releases)
[![License: GPL-3.0](https://img.shields.io/github/license/AsuraAce/ambit?color=6f8f4e)](LICENSE)

**[Download for Windows](https://github.com/AsuraAce/ambit/releases/latest)** &nbsp;·&nbsp; [User manual](docs/manual/index.md) &nbsp;·&nbsp; [What's new](CHANGELOG.md) &nbsp;·&nbsp; [Report a bug](https://github.com/AsuraAce/ambit/issues/new/choose)

</div>

<p align="center">
  <img alt="The Ambit gallery with pinned images on top and collections at the side" src="docs/assets/showcase/ambit-gallery-dark.webp" />
</p>

- **Your files stay where they are.** Ambit catalogs your folders. It does not move, rename or change your images.
- **Your library stays private.** No account and no telemetry. Search and browsing work offline.
- **Made for big libraries.** Ambit is tested with libraries of 100,000 images and more.

## Works with

| Tool                               | What Ambit does                                                                                                  |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **ComfyUI**                        | Watches your output folder, reads prompts, models and LoRAs from the workflow, and draws the workflow as a graph |
| **InvokeAI**                       | Imports from the InvokeAI database, with boards, starred images and separate owners                              |
| **A1111, Forge, SD.Next, Anapnoe** | Finds the output folders of your installation and reads the generation parameters                                |
| **Any other folder**               | Imports PNG, JPEG and WebP images, camera photos, and MP4, WebM, MOV, M4V and MKV videos                         |

## What you can do

### Find an image by what made it

Search the prompt, or be precise about the model, LoRA, sampler, seed, size or date:

```text
"dark forest" OR ocean
model:sdxl lora:detail -blurry
steps:>30 cfg:<7 w:>1024
after:2026-03 tool:comfy
```

Save a search as a **smart collection**, and new images that match appear in it by themselves. Filters for models, LoRAs, embeddings, ControlNet and IP-Adapter show what you really used. [Search guide](docs/manual/search-filters-collections.md)

![Ambit in the light theme, searching for "coffee OR train" since June 2026](docs/assets/showcase/ambit-gallery-light.webp)

### See how an image was made

Open an image to read its prompt, settings, models and LoRAs.

![An open image with its prompt, model and settings at the side](docs/assets/showcase/ambit-viewer-dark.webp)

For ComfyUI files, Ambit also draws the full workflow as a graph, without starting ComfyUI. Search the nodes, follow the wires, open subgraphs, and copy or download the workflow. [Viewer guide](docs/manual/viewer-and-metadata.md)

![A ComfyUI workflow drawn as a graph in Ambit](docs/assets/showcase/ambit-workflow-graph.webp)

### Browse and organize

Browse a fast grid or a timeline. Pin and favorite images, add notes, drag images into collections, and export a collection as a ZIP file. With **Live Watch**, new images appear while your generator is running. [Browsing guide](docs/manual/browsing-library.md)

![The Ambit timeline, grouped by month](docs/assets/showcase/ambit-timeline-dark.webp)

### Clean up safely

Find exact duplicates, missing files, and images without a prompt. Removing an image takes it out of the Ambit library and keeps the file. Deleting the file is a separate step that uses the recycle bin. [Maintenance guide](docs/manual/maintenance.md)

### Hide what others should not see

Blur or hide images by prompt keyword, or mask single images by hand. [Privacy settings](docs/manual/settings-and-privacy.md#privacy-controls)

## Install

Ambit is in **public beta** and runs on **Windows**. macOS and Linux are being tested and have no official builds yet.

1. Open the [latest release](https://github.com/AsuraAce/ambit/releases/latest) and download the file that ends in `-setup.exe`.
2. Run it and start Ambit.
3. Connect your generator or add a folder. The setup guide helps you on the first start.

The installer has no Windows code-signing certificate yet, so Windows may show "Windows protected your PC". If you downloaded it from the release page above, choose **More info**, then **Run anyway**.

New to Ambit? Start with [Getting Started](docs/manual/getting-started.md). If something does not work, see [Troubleshooting](docs/manual/troubleshooting.md).

## Privacy and Network Behavior

Browsing, search, metadata, thumbnails and maintenance all work on your own computer. Ambit has no telemetry. It uses the internet only for these things:

| When                                                     | What is sent                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------------- |
| Update check, if it is turned on                         | A request to GitHub Releases. An update installs only after you confirm it. |
| You run a Gemini AI action or verify your key (optional) | The prompt or image for that action, to Google, with your own API key       |
| You confirm **Resolve Online** (optional)                | Hashes of unknown models, to CivitAI. Never your images.                    |
| You click a link                                         | The page opens in your browser                                              |

The optional Gemini tools can suggest a prompt for an image, analyze a prompt, write variations, and turn a plain sentence into a search. They are off until you add a key.

## Help and feedback

Bug reports, ideas and corrections to the documentation are very welcome in [GitHub Issues](https://github.com/AsuraAce/ambit/issues/new/choose). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

Ambit is free and open source. Support is optional and helps fund development time. Donations do not unlock features or priority support. You can support Ambit through [GitHub Sponsors](https://github.com/sponsors/AsuraAce) or [Ko-fi](https://ko-fi.com/astraoriondev).

## Build from source

Ambit is built with Tauri 2, Rust, SQLite, React and TypeScript. You need Node.js 24 or newer, pnpm 11.5.3, Rust 1.96.0, and the [Tauri requirements for Windows](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/AsuraAce/ambit.git
cd ambit
pnpm install
pnpm run app:dev
```

The project does not accept code contributions during the public beta. [CONTRIBUTING.md](CONTRIBUTING.md) explains the policy, the checks and the development setup. [docs/architecture.md](docs/architecture.md) explains how the app is built.

## License

[GNU General Public License v3.0 only](LICENSE)
