# Third-party notices

Brain Ripple includes source code copied from the projects below. Each copied file keeps its original
license header.

## CopilotKit/OpenBot

- Source: https://github.com/CopilotKit/OpenBot at commit `d683fd9`
- License: MIT
- Copied (with changes): `app/src/lib/organizations/invitation-link.ts` → `apps/web/src/invitation-link.ts`
  - Changes: the invitation path is `/invite/<id>` (our accept route) and the storage key is renamed.
- Adapted in part, from later versions: `apps/web/src/composer/pasted-text.tsx`
- Not copied: the members, sent-invitation and accept-invitation screens were rewritten from scratch
  (`apps/web/src/members-views.tsx`, `apps/web/src/members-api.ts`); only their interaction flow was used
  as a reference.

```
MIT License

Copyright (c) 2026 CopilotKit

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
