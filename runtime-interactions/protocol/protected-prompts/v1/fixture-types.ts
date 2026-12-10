// Generated shape checks. Semantic validators enforce limits.
import type { ProtectedPrompt } from './ProtectedPrompt.js';
import type { ProtectedReply } from './ProtectedReply.js';
import type { ProtectedSnapshot } from './ProtectedSnapshot.js';
export const prompts = [
  {
    "kind": "secret",
    "maxBytes": 64,
    "message": "Synthetic exact operation",
    "timeoutMs": 1000,
    "title": "Protected entry"
  },
  {
    "kind": "choice",
    "message": "Synthetic exact operation",
    "options": [
      {
        "id": "allow_once",
        "label": "Allow once"
      },
      {
        "id": "deny",
        "label": "Deny"
      }
    ],
    "timeoutMs": 1000,
    "title": "Approve"
  }
] satisfies ProtectedPrompt[];
export const reply = {version:1,generation:'g',requestId:'r',presentationId:'p',answer:{kind:'cancel'}} satisfies ProtectedReply;
export const snapshot = {version:1,availability:'ready',generation:'g',requests:[]} satisfies ProtectedSnapshot;
