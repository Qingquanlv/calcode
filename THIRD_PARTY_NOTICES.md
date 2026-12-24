# CalCode third-party notices

## Software

CalCode uses React, React DOM, Zustand, Lucide React and Streamdown.
The renderer also includes Tailwind CSS styles and Rolldown runtime helpers.
Lucide’s license includes a separate MIT notice for icons derived from Feather.

The macOS app carries these files in `CalCode.app/Contents/Resources/`.

- `THIRD_PARTY_NOTICES.txt` lists the npm packages, versions and license texts.
- `LICENSE.electron.txt` contains Electron’s license.
- `LICENSES.chromium.html` contains the notices supplied with Chromium.

To regenerate the text file offline after installing the locked dependencies,
run `node scripts/third-party-notices.mjs`. It includes the production dependency
tree and the build packages whose styles or helpers ship in the renderer.
Packages with identical license text share an entry. The macOS packager
retains the other two files from the Electron distribution.

## Provider artwork

CalCode uses the SVGs in `src/renderer/src/assets/provider-logos/` to identify
providers. Commit `52ba327` credits OpenChamber and models.dev. Each link
below points to a public file with the same Git blob ID as the CalCode SVG.
The linked revisions are verified matches. The original download revision
was not recorded.

| File in CalCode | Matching upstream files |
| --- | --- |
| `anthropic.svg` | [OpenChamber](https://github.com/openchamber/openchamber/blob/1232eeb7bb6fdd94586e4e48bf7f669e33e10e0e/packages/ui/src/assets/provider-logos/anthropic.svg) |
| `antigravity.svg` | Google Antigravity brand mark (bundled locally for nominative tool identification; see [TRADEMARK.md](TRADEMARK.md)) |
| `bailian-coding-plan.svg` | [OpenChamber](https://github.com/openchamber/openchamber/blob/1232eeb7bb6fdd94586e4e48bf7f669e33e10e0e/packages/ui/src/assets/provider-logos/bailian-coding-plan.svg) |
| `deepseek.svg` | [models.dev](https://github.com/anomalyco/models.dev/blob/ebc10a64a520e50320ef00413dfbdf38a9ecde99/providers/deepseek/logo.svg) |
| `kimi-for-coding.svg` | [OpenChamber](https://github.com/openchamber/openchamber/blob/1232eeb7bb6fdd94586e4e48bf7f669e33e10e0e/packages/ui/src/assets/provider-logos/kimi-for-coding.svg) |
| `minimax-coding-plan.svg` | [OpenChamber](https://github.com/openchamber/openchamber/blob/1232eeb7bb6fdd94586e4e48bf7f669e33e10e0e/packages/ui/src/assets/provider-logos/minimax-coding-plan.svg), [models.dev](https://github.com/anomalyco/models.dev/blob/ebc10a64a520e50320ef00413dfbdf38a9ecde99/providers/minimax-coding-plan/logo.svg) |
| `openai.svg` | [OpenChamber](https://github.com/openchamber/openchamber/blob/1232eeb7bb6fdd94586e4e48bf7f669e33e10e0e/packages/ui/src/assets/provider-logos/openai.svg), [models.dev](https://github.com/anomalyco/models.dev/blob/ebc10a64a520e50320ef00413dfbdf38a9ecde99/providers/openai/logo.svg) |
| `opencode.svg` | [models.dev](https://github.com/anomalyco/models.dev/blob/ebc10a64a520e50320ef00413dfbdf38a9ecde99/providers/opencode/logo.svg) |
| `openrouter.svg` | [OpenChamber](https://github.com/openchamber/openchamber/blob/1232eeb7bb6fdd94586e4e48bf7f669e33e10e0e/packages/ui/src/assets/provider-logos/openrouter.svg) |
| `volcengine.svg` | [models.dev](https://github.com/anomalyco/models.dev/blob/ebc10a64a520e50320ef00413dfbdf38a9ecde99/providers/volcengine/logo.svg) |
| `zhipuai-coding-plan.svg` | [OpenChamber](https://github.com/openchamber/openchamber/blob/1232eeb7bb6fdd94586e4e48bf7f669e33e10e0e/packages/ui/src/assets/provider-logos/zhipuai-coding-plan.svg), [models.dev](https://github.com/anomalyco/models.dev/blob/ebc10a64a520e50320ef00413dfbdf38a9ecde99/providers/zhipuai-coding-plan/logo.svg) |

**Nominative identification notice.** All third-party product names and marks
belong to their respective owners and are bundled locally solely to identify
user-configured tools and providers offline without implying endorsement,
sponsorship, or affiliation. Upstream MIT repository licenses cover code and
distribution records only and grant no trademark rights. See
[TRADEMARK.md](TRADEMARK.md) for brand ownership and removal/update requests.

### Upstream repository notices

[OpenChamber at `1232eeb`](https://github.com/openchamber/openchamber/blob/1232eeb7bb6fdd94586e4e48bf7f669e33e10e0e/LICENSE)
and [models.dev at `ebc10a6`](https://github.com/anomalyco/models.dev/blob/ebc10a64a520e50320ef00413dfbdf38a9ecde99/LICENSE)
publish the same MIT license terms with the following copyright notices.

```text
MIT License

Copyright (c) 2025 Bohdan Triapitsyn
Copyright (c) 2025 models.dev

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
