# Third-Party Notices

FairyGUI Maker redistributes the following frozen browser runtimes for its Viewer and Player iframes:

- LayaAir 3.4.4 — MIT, Copyright (c) 2022 layabox, https://github.com/layabox/LayaAir
- Spine Runtimes 3.7–4.2 (bundled via LayaAir 3.4.4) — Spine Runtimes License Agreement, Copyright (c) 2013-2020 Esoteric Software LLC, https://github.com/EsotericSoftware/spine-runtimes
- FairyGUI for Layabox — MIT, Copyright (c) 2015 fairygui.com, https://github.com/fairygui/FairyGUI-layabox

`laya.core.js`, `laya.webgl_2D.js`, and `laya.spine.js` are minified from the official LayaAir 3.4.4 engine distribution
(`engine/libs/laya.core.js`, `engine/libs/laya.webgl_2D.js`, and `engine/libs/laya.spine.js`) with MIT notices preserved.
`spine-core-3.7.js` through `spine-core-4.2.js` are minified from the official LayaAir 3.4.4 engine distribution
(`engine/libs/spine-core-*.js`) with the Esoteric Software Spine Runtimes License Agreement and copyright notices preserved.
`fairygui.js` is copied byte-for-byte from the prebuilt asset in
[`FairyGUI-Editor-Online` at `7eb13112f97f1ce3881e31490e3c852dc40d6f79`](https://github.com/OpenFairyGUI/FairyGUI-Editor-Online/tree/7eb13112f97f1ce3881e31490e3c852dc40d6f79).
`vendor-runtime.lock.json` records the exact source paths, sizes and SHA-256 values.
Embedded copyright and license notices are retained. Git checkout conversion is
disabled for these assets so Windows and Linux distribute the same bytes.

| Distributed file | Bytes | SHA-256 |
|---|---:|---|
| `public/viewer-runtime/laya.core.js` | 882525 | `f26775fdb56197dd97e503635bcf39ec7a45081ff5bf0afd44892c19e9a90f09` |
| `public/viewer-runtime/laya.webgl_2D.js` | 290572 | `eb06ea6891e11430379e26565b0a3ed8f9d826ba9fdc5d3ba222e4e2ba45228f` |
| `public/viewer-runtime/laya.spine.js` | 135557 | `9439ef1cbaaa20cd2db3a12f3ddc42591d64f0d3730476da6f375ffc61da3a7c` |
| `public/viewer-runtime/spine-core-3.7.js` | 114995 | `9e8e8b7f09b2e58c9272e56951df291282828bdb11c53a2d66310424ebd6ee2d` |
| `public/viewer-runtime/spine-core-3.8.js` | 141120 | `8d4f94caa1033effc1dbbca76968843ccf0b7a9b5f44410386515f423f5de49b` |
| `public/viewer-runtime/spine-core-4.0.js` | 146342 | `6b50f66f6ff822bdfef1f411319322b7d87390220a0ffa7b0f216bc3cad31571` |
| `public/viewer-runtime/spine-core-4.1.js` | 153038 | `e25c8f3f287ebc4e04e9ad61ac2256c6eb870bca675053faa0523256b5fa794e` |
| `public/viewer-runtime/spine-core-4.2.js` | 170643 | `bf7d3e6f868dae5176e795eee2fb1e5b4db7ee864a73b90085cd13be0477b7e0` |
| `public/viewer-runtime/fairygui.js` | 681357 | `ca6ebabaedba26ade51470d74242c14f0a1c1fb5ff57f5eab84e009941202c69` |

`fairygui.js` also retains two third-party easing notices embedded by the upstream bundle:

- Daniele Giardini's easing port, subject to the [DOTween license](https://dotween.demigiant.com/license.php).
- Robert Penner's easing equations, Copyright (c) 2001 Robert Penner, under the BSD terms reproduced in the distributed file.

These notices describe redistributed third-party code only. They do not grant a license to FairyGUI Maker's own source code.

FairyGUI Maker's design import module also uses:

- ag-psd 31.0.2 — MIT, https://github.com/Agamnentzar/ag-psd
- openfig-core 0.4.1 — MIT, https://github.com/OpenFig-org/openfig-core
- @resvg/resvg-js 2.6.2 — MPL-2.0, https://github.com/yisibl/resvg-js

Tracked PSD and FIG regression fixtures retain their upstream bytes. Their exact source commits,
SHA-256 values, and license texts are recorded in `test/fixtures/design-import/README.md`.

## Generated web bundle notices

Every production Web build emits `dist/web/THIRD_PARTY_LICENSES.md` using Vite's dependency-aware license generator. That file is shipped in the npm tarball and contains the package name, version, SPDX expression, copyright notice, and complete license text for JavaScript dependencies that enter the generated bundle.

The generated file is the authoritative notice for those bundled JavaScript dependencies. The release smoke requires representative MIT, Apache-2.0, and ISC entries so a missing or disabled license build fails the release gate.

## Additional bundled assets

The following assets or worker dependencies are distributed by the Web build but are not currently discovered by Vite's JavaScript license generator:

- Geist Variable 5.3.0 — OFL-1.1, Copyright 2024 The Geist Project Authors, https://github.com/vercel/geist-font
- pako 2.2.0 — MIT AND Zlib, Copyright (c) 2014-2017 Vitaly Puzrin and Andrei Tuputcyn; zlib portions Copyright (c) 1995-2013 Jean-loup Gailly and Mark Adler, https://github.com/nodeca/pako
- Tailwind CSS 4.3.3 — MIT, Copyright (c) Tailwind Labs, Inc., https://github.com/tailwindlabs/tailwindcss
- tw-animate-css 1.4.0 — MIT, Copyright (c) 2025 Wombosvideo, https://github.com/Wombosvideo/tw-animate-css
- Floating UI runtime modules — MIT, Copyright (c) 2021-present Floating UI contributors, https://github.com/floating-ui/floating-ui

## Zlib License text

Copyright (c) 1995-2013 Jean-loup Gailly and Mark Adler

This software is provided 'as-is', without any express or implied warranty. In no event will the authors be held liable for any damages arising from the use of this software.

Permission is granted to anyone to use this software for any purpose, including commercial applications, and to alter it and redistribute it freely, subject to the following restrictions:

1. The origin of this software must not be misrepresented; you must not claim that you wrote the original software. If you use this software in a product, an acknowledgment in the product documentation would be appreciated but is not required.
2. Altered source versions must be plainly marked as such, and must not be misrepresented as being the original software.
3. This notice may not be removed or altered from any source distribution.

## SIL Open Font License text

Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font)

SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007

### PREAMBLE

The goals of the Open Font License (OFL) are to stimulate worldwide development of collaborative font projects, to support the font creation efforts of academic and linguistic communities, and to provide a free and open framework in which fonts may be shared and improved in partnership with others.

The OFL allows the licensed fonts to be used, studied, modified and redistributed freely as long as they are not sold by themselves. The fonts, including any derivative works, can be bundled, embedded, redistributed and/or sold with any software provided that any reserved names are not used by derivative works. The fonts and derivatives, however, cannot be released under any other type of license. The requirement for fonts to remain under this license does not apply to any document created using the fonts or their derivatives.

### DEFINITIONS

"Font Software" refers to the set of files released by the Copyright Holder(s) under this license and clearly marked as such. This may include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the copyright statement(s).

"Original Version" refers to the collection of Font Software components as distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting, or substituting -- in part or in whole -- any of the components of the Original Version, by changing formats or by porting the Font Software to a new environment.

"Author" refers to any designer, engineer, programmer, technical writer or other person who contributed to the Font Software.

### PERMISSION & CONDITIONS

Permission is hereby granted, free of charge, to any person obtaining a copy of the Font Software, to use, study, copy, merge, embed, modify, redistribute, and sell modified and unmodified copies of the Font Software, subject to the following conditions:

1. Neither the Font Software nor any of its individual components, in Original or Modified Versions, may be sold by itself.
2. Original or Modified Versions of the Font Software may be bundled, redistributed and/or sold with any software, provided that each copy contains the above copyright notice and this license. These can be included either as stand-alone text files, human-readable headers or in the appropriate machine-readable metadata fields within text or binary files as long as those fields can be easily viewed by the user.
3. No Modified Version of the Font Software may use the Reserved Font Name(s) unless explicit written permission is granted by the corresponding Copyright Holder. This restriction only applies to the primary font name as presented to the users.
4. The name(s) of the Copyright Holder(s) or the Author(s) of the Font Software shall not be used to promote, endorse or advertise any Modified Version, except to acknowledge the contribution(s) of the Copyright Holder(s) and the Author(s) or with their explicit written permission.
5. The Font Software, modified or unmodified, in part or in whole, must be distributed entirely under this license, and must not be distributed under any other license. The requirement for fonts to remain under this license does not apply to any document created using the Font Software.

### TERMINATION

This license becomes null and void if any of the above conditions are not met.

### DISCLAIMER

THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM OTHER DEALINGS IN THE FONT SOFTWARE.

## Spine Runtimes License Agreement text

Spine Runtimes License Agreement
Last updated January 1, 2020. Replaces all prior versions.

Copyright (c) 2013-2020, Esoteric Software LLC

Integration of the Spine Runtimes into software or otherwise creating
derivative works of the Spine Runtimes is permitted under the terms and
conditions of Section 2 of the Spine Editor License Agreement:
http://esotericsoftware.com/spine-editor-license

Otherwise, it is permitted to integrate the Spine Runtimes into software
or otherwise create derivative works of the Spine Runtimes (collectively,
"Products"), provided that each user of the Products must obtain their own
Spine Editor license and redistribution of the Products in any form must
include this license and copyright notice.

THE SPINE RUNTIMES ARE PROVIDED BY ESOTERIC SOFTWARE LLC "AS IS" AND ANY
EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL ESOTERIC SOFTWARE LLC BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES,
BUSINESS INTERRUPTION, OR LOSS OF USE, DATA, OR PROFITS) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF
THE SPINE RUNTIMES, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

## MIT License text

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
